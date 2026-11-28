import asyncio
import logging
import os
import time
import yaml
import uvicorn

from core.database import AuditDatabase
from core.depth_manager import DepthCacheEngine
from core.executor import OrderLifecycleManager
from core.order_identity import build_client_order_id
from core.protections import PairLock, ProtectionManager, ProtectionsConfig
from core.state import system_state
from core.trailing_engine import DynamicTrailingEngine
from core.validation import validate_config, validate_non_loopback_bind
from core.ws_client import SpeedExecutionEngine
from server import app as server_module
from server.auth import configure_auth
from server.telegram_rpc import TelegramRpcBot
from strategy.indicators import HistoricalIndicatorEngine
from strategy.scanner import VolatilityDetector

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(name)s: %(message)s")
logger = logging.getLogger("EngineMain")


def load_yaml(path: str) -> dict:
    with open(path, "r", encoding="utf-8") as fh:
        return yaml.safe_load(fh) or {}


async def main() -> None:
    cfg = load_yaml("config/config.yaml")
    creds_path = "config/creds.yaml"
    if not os.path.exists(creds_path):
        raise FileNotFoundError("Salin config/creds.yaml.example ke config/creds.yaml lalu chmod 600.")
    creds = load_yaml(creds_path)

    # Strict startup validation (config + non-loopback bind guard)
    sec = creds.get("security", {})
    srv_cfg = cfg["server"]
    config_issues = validate_config(cfg) + validate_non_loopback_bind(
        host=str(srv_cfg.get("host", "127.0.0.1")),
        allow_remote_bind=bool(srv_cfg.get("allow_remote_bind", False)),
        operator_passcode=str(sec.get("operator_passcode", "")),
    )
    if config_issues:
        details = "; ".join(f"{i['field']}: {i['message']}" for i in config_issues)
        raise ValueError(f"Konfigurasi tidak valid saat startup: {details}")

    configure_auth(
        jwt_secret=sec.get("jwt_secret", ""),
        operator_passcode=sec.get("operator_passcode", ""),
    )

    exch_cfg = cfg["exchange"]
    strat_cfg = cfg["strategy"]
    risk_cfg = cfg["risk_guardrails"]
    prot_raw = cfg.get("protections", {})

    api_key = creds["binance"]["api_key"]
    api_secret = creds["binance"]["api_secret"]
    testnet = bool(exch_cfg.get("testnet", True))
    symbols = [s.upper() for s in exch_cfg.get("pairs", ["BTCUSDT", "ETHUSDT", "SOLUSDT"])]
    blacklist = {s.upper() for s in exch_cfg.get("pair_blacklist", [])}

    speed_engine = SpeedExecutionEngine(api_key=api_key, api_secret=api_secret, testnet=testnet)
    depth = DepthCacheEngine(exchange="binance.com-testnet" if testnet else "binance.com")
    executor = OrderLifecycleManager(speed_engine, default_timeout=float(strat_cfg["orphan_timeout_seconds"]))
    trailing = DynamicTrailingEngine(
        trailing_pct=float(strat_cfg["trailing_stop_pct"]),
        fee_rate_pct=float(strat_cfg["fee_rate_pct"]),
    )
    protections = ProtectionManager(
        ProtectionsConfig(
            cooldown_enabled=bool(prot_raw.get("cooldown_enabled", True)),
            cooldown_minutes=int(prot_raw.get("cooldown_minutes", 10)),
            stoploss_guard_enabled=bool(prot_raw.get("stoploss_guard_enabled", True)),
            stoploss_lookback_minutes=int(prot_raw.get("stoploss_lookback_minutes", 60)),
            stoploss_trade_limit=int(prot_raw.get("stoploss_trade_limit", 3)),
            stoploss_lock_minutes=int(prot_raw.get("stoploss_lock_minutes", 30)),
            max_drawdown_enabled=bool(prot_raw.get("max_drawdown_enabled", True)),
            max_drawdown_pct=float(prot_raw.get("max_drawdown_pct", 5.0)),
            max_drawdown_lock_minutes=int(prot_raw.get("max_drawdown_lock_minutes", 60)),
        )
    )
    screener = VolatilityDetector(
        gain_threshold=float(strat_cfg["gain_threshold_pct"]),
        interval_seconds=int(strat_cfg["rolling_window_seconds"]),
        cooldown_seconds=int(strat_cfg["cooldown_seconds"]),
    )
    indicators = HistoricalIndicatorEngine(api_key=api_key, api_secret=api_secret, testnet=testnet)
    db = AuditDatabase(cfg["database"]["sqlite_path"])

    # Restore open positions & active pair locks on service restart
    for saved in db.load_open_positions():
        trailing.open_position(
            symbol=saved["symbol"],
            entry_price=saved["entry_price"],
            quantity=saved["quantity"],
            take_profit_price=saved["take_profit_price"],
            take_profit_order_id=saved["take_profit_order_id"],
        )

    restored_locks = [
        PairLock(
            id=row["id"],
            symbol=row["symbol"],
            reason=row["reason"],
            guard=row["guard"],
            locked_at=float(row["locked_at"]),
            locked_until=float(row["locked_until"]),
        )
        for row in db.load_pair_locks()
    ]
    protections.load_locks(restored_locks)
    starting_equity = max(1000.0, float(system_state.balance_usdt or 1000.0))

    def persist_protections() -> None:
        locks_raw = [
            {
                "id": lk.id,
                "symbol": lk.symbol,
                "reason": lk.reason,
                "guard": lk.guard,
                "locked_at": lk.locked_at,
                "locked_until": lk.locked_until,
            }
            for lk in protections.get_active_locks()
        ]
        db.save_pair_locks(locks_raw)
        system_state.protections = protections.get_snapshot(system_state.daily_drawdown_pct)

    def compute_drawdown_pct() -> float:
        if system_state.daily_pnl >= 0 or starting_equity <= 0:
            return 0.0
        return round((abs(system_state.daily_pnl) / starting_equity) * 100.0, 2)

    def lock_pair_cb(symbol: str, duration_minutes: float, reason: str) -> dict:
        lk = protections.lock_pair(symbol, duration_minutes, reason, guard="Manual")
        persist_protections()
        system_state.log(f"[PROTEKSI] Pair {lk.symbol} dikunci {duration_minutes:.0f}m: {lk.reason}")
        return lk.to_dict()

    def unlock_pair_cb(lock_id: str) -> bool:
        removed = protections.unlock_by_id(lock_id)
        if removed:
            persist_protections()
            system_state.log(f"[PROTEKSI] Kunci {lock_id} dibuka oleh operator.")
        return removed

    async def execute_panic_exit() -> str:
        system_state.is_running = False
        canceled = executor.cancel_all_open_orders()
        closed = 0
        for sym, pos in list(trailing.positions.items()):
            try:
                cid = build_client_order_id("pnc_", sym)
                res = speed_engine.place_fast_market_sell(sym, pos.quantity, new_client_order_id=cid)
                oid, qty, avg_p = speed_engine.parse_fill(res, pos.entry_price)
                pnl = trailing.compute_net_pnl(pos, avg_p)
                system_state.daily_pnl += pnl
                system_state.daily_drawdown_pct = compute_drawdown_pct()
                db.record_order(oid, sym, "SELL", avg_p, qty, "PANIC_EXIT", pnl_usdt=pnl, client_order_id=cid)
                db.remove_position(sym)
                trailing.positions.pop(sym, None)
                protections.on_trade_closed(sym, pnl, pnl < 0, system_state.daily_drawdown_pct)
                closed += 1
            except Exception as err:
                logger.error("Gagal panic sell %s: %s", sym, err)
        persist_protections()
        summary = f"PANIC EXIT selesai: {canceled} order dibatalkan, {closed} posisi dilikuidasi."
        system_state.log(summary)
        return summary

    server_module.panic_exit_callback = execute_panic_exit
    server_module.lock_pair_callback = lock_pair_cb
    server_module.unlock_pair_callback = unlock_pair_cb
    server_module.get_protections_callback = lambda: protections.get_snapshot(system_state.daily_drawdown_pct)
    persist_protections()

    async def cmd_status(_args):
        locks_count = len(protections.get_active_locks())
        return (
            f"Status: {'AKTIF' if system_state.is_running else 'DIJEDA'}\n"
            f"Saldo USDT: {system_state.balance_usdt:.2f}\n"
            f"Daily PnL: {system_state.daily_pnl:+.2f} USDT (DD: {system_state.daily_drawdown_pct:.2f}%)\n"
            f"Posisi Aktif: {len(trailing.positions)} | Open Orders: {len(executor.orders)} | Kunci: {locks_count}"
        )

    async def cmd_locks(_args):
        locks = protections.get_active_locks()
        if not locks:
            return "Tidak ada pair yang sedang dikunci oleh Protection Guards."
        lines = ["Daftar Pair Lock Aktif:"]
        now = time.time()
        for lk in locks:
            rem_min = max(1, int((lk.locked_until - now) / 60))
            lines.append(f"- {lk.symbol} [{lk.guard}] sisa ~{rem_min}m: {lk.reason}")
        return "\n".join(lines)

    async def cmd_lock(args):
        if not args:
            return "Format: /lock <PAIR|*> [menit] [alasan]"
        sym = args[0].upper()
        mins = float(args[1]) if len(args) > 1 and args[1].isdigit() else 30.0
        reason = " ".join(args[2:]) if len(args) > 2 else "Kunci manual via Telegram RPC"
        lk = lock_pair_cb(sym, mins, reason)
        return f"Pair {lk['symbol']} dikunci selama {mins:.0f} menit ({reason})."

    async def cmd_unlock(args):
        if not args:
            return "Format: /unlock <PAIR|*>"
        sym = args[0].upper()
        count = protections.unlock_symbol(sym)
        persist_protections()
        return f"Berhasil membuka {count} kunci aktif untuk {sym}." if count else f"Tidak ada kunci aktif untuk {sym}."

    async def cmd_pause(_args):
        system_state.is_running = False
        return "Engine DIJEDA via Telegram RPC."

    async def cmd_resume(_args):
        system_state.circuit_breaker_tripped = False
        system_state.is_running = True
        return "Engine AKTIF kembali via Telegram RPC."

    async def cmd_panic(_args):
        return await execute_panic_exit()

    async def cmd_help(_args):
        return (
            "Perintah Telegram RPC:\n"
            "/status, /locks, /lock <PAIR|*> [menit], /unlock <PAIR|*>, /pause, /resume, /panic, /help"
        )

    tg_cfg = creds.get("telegram", {})
    tg_bot = TelegramRpcBot(
        bot_token=tg_cfg.get("bot_token", "") if tg_cfg.get("enabled") else "",
        allowed_chat_id=tg_cfg.get("allowed_chat_id", ""),
        command_handlers={
            "/status": cmd_status,
            "/locks": cmd_locks,
            "/lock": cmd_lock,
            "/unlock": cmd_unlock,
            "/pause": cmd_pause,
            "/resume": cmd_resume,
            "/panic": cmd_panic,
            "/help": cmd_help,
        },
    )

    # Start depth streams for configured pairs AND retained open-position pairs
    initial_universe = list(dict.fromkeys(symbols + list(trailing.positions.keys())))
    for sym in initial_universe:
        depth.start_depth(sym)

    async def trading_loop() -> None:
        while True:
            try:
                system_state.daily_drawdown_pct = compute_drawdown_pct()
                system_state.protections = protections.get_snapshot(system_state.daily_drawdown_pct)

                if system_state.daily_pnl <= -abs(float(risk_cfg["max_daily_loss_usdt"])):
                    system_state.circuit_breaker_tripped = True
                    system_state.is_running = False

                executor.process_orphan_cleanup()

                # Retained Pairs: always continue monitoring active open positions even if blacklisted/removed
                active_universe = list(dict.fromkeys(symbols + list(trailing.positions.keys())))

                for sym in active_universe:
                    bids, asks = depth.get_orderbook(sym, limit=5)
                    if not bids or not asks:
                        continue
                    best_bid, best_ask = float(bids[0][0]), float(asks[0][0])
                    mid = (best_bid + best_ask) / 2.0
                    system_state.active_depth = {"symbol": sym, "bids": bids, "asks": asks}
                    system_state.record_sparkline(sym, mid)

                    # Monitor trailing stop & take profit
                    exit_trigger = trailing.update_price(sym, best_bid)
                    if exit_trigger and sym in trailing.positions:
                        pos = trailing.positions[sym]
                        if pos.take_profit_order_id and exit_trigger == "TRAILING_STOP":
                            speed_engine.cancel_order(sym, pos.take_profit_order_id)
                            executor.mark_order_terminal(pos.take_profit_order_id, "CANCELED")
                        sell_cid = build_client_order_id("sl_" if exit_trigger == "TRAILING_STOP" else "tp_", sym)
                        sell_res = speed_engine.place_fast_market_sell(sym, pos.quantity, new_client_order_id=sell_cid)
                        oid, qty, avg_p = speed_engine.parse_fill(sell_res, best_bid)
                        pnl = trailing.compute_net_pnl(pos, avg_p)
                        system_state.daily_pnl += pnl
                        system_state.daily_drawdown_pct = compute_drawdown_pct()
                        db.record_order(
                            oid, sym, "SELL", avg_p, qty, exit_trigger, pnl_usdt=pnl, client_order_id=sell_cid
                        )
                        db.remove_position(sym)
                        trailing.positions.pop(sym, None)
                        protections.on_trade_closed(
                            sym,
                            pnl,
                            is_stop_loss=(exit_trigger == "TRAILING_STOP" and pnl < 0),
                            daily_drawdown_pct=system_state.daily_drawdown_pct,
                        )
                        persist_protections()
                        await tg_bot.send_message(f"EXIT {sym} ({exit_trigger}) PnL: {pnl:+.2f} USDT")
                        continue

                    # Screen new entries when active (skip blacklisted & locked pairs)
                    if not system_state.is_running or sym in trailing.positions or sym in blacklist:
                        continue
                    locked, lock_reason = protections.is_locked(sym)
                    if locked:
                        continue
                    if len(trailing.positions) >= int(risk_cfg["max_concurrent_positions"]):
                        continue
                    if depth.estimate_spread_bps(sym) > float(risk_cfg["max_spread_bps"]):
                        continue

                    if screener.register_price_tick(sym, mid):
                        ind = indicators.get_indicators(sym)
                        if ind["rsi14"] > float(risk_cfg["max_rsi_entry"]):
                            system_state.log(f"[RISK] Skip {sym}: RSI overbought ({ind['rsi14']})")
                            continue

                        quote_usdt = float(strat_cfg["quote_order_usdt"])
                        system_state.in_flight_notional_usdt += quote_usdt
                        try:
                            buy_cid = build_client_order_id("vol_", sym)
                            buy_res = speed_engine.place_fast_market_buy(
                                sym, quote_usdt, new_client_order_id=buy_cid
                            )
                            buy_oid, exec_qty, avg_fill = speed_engine.parse_fill(buy_res, mid)
                        finally:
                            system_state.in_flight_notional_usdt = max(
                                0.0, system_state.in_flight_notional_usdt - quote_usdt
                            )

                        if exec_qty <= 0:
                            continue

                        db.record_order(
                            buy_oid, sym, "BUY", avg_fill, exec_qty, "FILLED", client_order_id=buy_cid
                        )
                        tp_price = avg_fill * (1.0 + float(strat_cfg["take_profit_pct"]) / 100.0)
                        tp_cid = build_client_order_id("tp_", sym)
                        tp_res = speed_engine.place_fast_limit_sell(
                            sym, exec_qty, tp_price, new_client_order_id=tp_cid
                        )
                        tp_oid = int(tp_res.get("orderId", 0))
                        executor.register_order(tp_res, sym, "SELL", tp_price, exec_qty, client_order_id=tp_cid)
                        pos = trailing.open_position(sym, avg_fill, exec_qty, tp_price, tp_oid)
                        db.upsert_position(sym, avg_fill, exec_qty, avg_fill, pos.stop_price, tp_price, tp_oid)
                        await tg_bot.send_message(
                            f"ENTRY {sym} qty={exec_qty} @ {avg_fill:.4f} | TP={tp_price:.4f} | CID={buy_cid}"
                        )

                await asyncio.sleep(0.5)
            except Exception as err:
                logger.error("Engine loop error: %s", err)
                await asyncio.sleep(2.0)

    asyncio.create_task(trading_loop())
    asyncio.create_task(tg_bot.poll_forever())

    uvicorn_cfg = uvicorn.Config(
        app=server_module.app,
        host=str(srv_cfg.get("host", "127.0.0.1")),
        port=int(srv_cfg.get("port", 8000)),
        log_level="warning",
    )
    await uvicorn.Server(uvicorn_cfg).serve()


if __name__ == "__main__":
    asyncio.run(main())
