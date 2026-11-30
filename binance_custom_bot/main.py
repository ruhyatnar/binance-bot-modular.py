import asyncio
import contextlib
import json
import logging
import math
import os
from pathlib import Path
import time
from typing import Optional, Tuple
import yaml
import uvicorn

from core.analytics import compute_performance_analytics, trades_to_csv
from core.backtester import run_backtest, run_backtest_comparison
from core.balance_cache import BalanceCache
from core.database import AuditDatabase
from core.depth_manager import DepthCacheEngine
from core.execution_strategies import (
    DEFAULT_GRID_SELL_STEPS,
    TrailingBuyTracker,
    evaluate_grid_take_profit,
    resolve_effective_symbol_config,
    validate_symbol_override,
)
from core.executor import OrderLifecycleManager
from core.hardening import SymbolExecutionQueue, classify_exchange_error
from core.instance_lock import InstanceLockError, ModeScopedInstanceLock, resolve_lock_scope
from core.metrics import format_prometheus_metrics
from core.ops_readiness import evaluate_production_readiness
from core.order_identity import build_client_order_id
from core.protections import PairLock, ProtectionManager, ProtectionsConfig
from core.reconciler import ExchangeReconciler
from core.state import system_state
from core.trailing_engine import DynamicTrailingEngine
from core.user_stream import UserDataStreamClient
from core.validation import validate_config, validate_non_loopback_bind
from core.ws_client import SpeedExecutionEngine
from server import app as server_module
from server.auth import configure_auth
from server.telegram_rpc import TelegramRpcBot
from strategy.indicators import (
    HistoricalIndicatorEngine,
    compute_adaptive_order_quote,
    evaluate_strategy_signal,
)
from strategy.market_screening import (
    classify_market_regime,
    compute_volume_z_score,
    evaluate_portfolio_correlation,
)
from strategy.scanner import VolatilityDetector


class _JsonLogFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        return json.dumps(
            {
                "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(record.created)),
                "level": record.levelname,
                "module": record.name,
                "msg": record.getMessage(),
            }
        )


_handler = logging.StreamHandler()
if os.environ.get("LOG_FORMAT", "").lower() == "json":
    _handler.setFormatter(_JsonLogFormatter())
else:
    _handler.setFormatter(logging.Formatter("%(asctime)s [%(levelname)s] %(name)s: %(message)s"))
logging.basicConfig(level=logging.INFO, handlers=[_handler])
logger = logging.getLogger("EngineMain")


BASE_DIR = Path(__file__).resolve().parent


def load_yaml(path: str) -> dict:
    with open(path, "r", encoding="utf-8") as fh:
        return yaml.safe_load(fh) or {}


def _resolve_path(raw_path: str) -> str:
    if raw_path == ":memory:" or os.path.isabs(raw_path):
        return raw_path
    return str(BASE_DIR / raw_path)


def _pos_float(val) -> float:
    try:
        parsed = float(val)
        return parsed if math.isfinite(parsed) and parsed > 0 else 0.0
    except (TypeError, ValueError):
        return 0.0


async def main() -> None:
    cfg = load_yaml(str(BASE_DIR / "config" / "config.yaml"))
    creds_path = BASE_DIR / "config" / "creds.yaml"
    if not creds_path.exists():
        raise FileNotFoundError("Salin config/creds.yaml.example ke config/creds.yaml lalu chmod 600.")
    creds = load_yaml(str(creds_path))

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
    lock_scope = resolve_lock_scope(testnet=testnet)
    instance_lock = ModeScopedInstanceLock(scope=lock_scope)
    instance_lock.acquire()
    logger.info("Mode-scoped single-instance lock acquired: scope=%s (%s)", lock_scope, instance_lock.lock_path)
    symbols = [s.upper() for s in exch_cfg.get("pairs", ["BTCUSDT", "ETHUSDT", "SOLUSDT"])]
    blacklist = {s.upper() for s in exch_cfg.get("pair_blacklist", [])}

    api_weight_limit_pct = float(risk_cfg.get("api_weight_limit_pct", 80))
    post_confirm_cooldown_sec = float(risk_cfg.get("post_confirm_cooldown_seconds", 5))
    fee_rate = max(0.0, float(strat_cfg.get("fee_rate_pct", 0.1))) / 100.0
    server_module.ws_broadcast_interval_sec = max(0.1, float(srv_cfg.get("ws_broadcast_interval_sec", 0.3)))

    speed_engine = SpeedExecutionEngine(api_key=api_key, api_secret=api_secret, testnet=testnet)
    speed_engine.fallback_rest.weight_guard.limit_pct = api_weight_limit_pct
    symbol_queue = SymbolExecutionQueue()
    error_stats = {
        "transient_count": 0,
        "fatal_count": 0,
        "last_code": None,
        "last_severity": None,
        "last_error_code": None,
        "last_error_message": None,
    }

    def record_engine_error(err: Exception):
        classified = classify_exchange_error(err)
        error_stats["last_code"] = classified.code
        error_stats["last_severity"] = classified.severity
        error_stats["last_error_code"] = classified.code
        error_stats["last_error_message"] = classified.message
        if classified.severity == "TRANSIENT":
            error_stats["transient_count"] += 1
        else:
            error_stats["fatal_count"] += 1
        return classified
    be_cfg = strat_cfg.get("breakeven_lock") if isinstance(strat_cfg.get("breakeven_lock"), dict) else {}
    breakeven_lock_enabled = bool(be_cfg.get("enabled", True))
    breakeven_trigger_pct = float(be_cfg.get("trigger_pct", 1.2))
    breakeven_offset_pct = float(be_cfg.get("offset_pct", 0.25))
    max_hold_minutes = float(strat_cfg.get("max_hold_minutes", 0.0))
    max_portfolio_correlation = float(risk_cfg.get("max_portfolio_correlation", 0.85))
    balance_cache = BalanceCache(ttl_seconds=60.0)

    depth = DepthCacheEngine(exchange="binance.com-testnet" if testnet else "binance.com")
    executor = OrderLifecycleManager(speed_engine, default_timeout=float(strat_cfg["orphan_timeout_seconds"]))
    trailing = DynamicTrailingEngine(
        trailing_pct=float(strat_cfg["trailing_stop_pct"]),
        fee_rate_pct=float(strat_cfg["fee_rate_pct"]),
        breakeven_lock_enabled=breakeven_lock_enabled,
        breakeven_trigger_pct=breakeven_trigger_pct,
        breakeven_offset_pct=breakeven_offset_pct,
        max_hold_minutes=max_hold_minutes,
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
    db = AuditDatabase(_resolve_path(str(cfg["database"]["sqlite_path"])))
    trailing_buy_tracker = TrailingBuyTracker()

    strat_cfg.setdefault("symbol_overrides", {})
    # Merge persisted SQLite overrides on top of config.yaml defaults so runtime overrides survive restarts
    for ov_sym, ov_cfg in db.load_symbol_overrides().items():
        strat_cfg["symbol_overrides"][ov_sym] = ov_cfg
    tb_cfg = strat_cfg.setdefault("trailing_buy", {"enabled": False, "rebound_pct": 0.35, "timeout_seconds": 120})
    gtp_cfg = strat_cfg.setdefault("grid_take_profit", {"enabled": False, "steps": list(DEFAULT_GRID_SELL_STEPS)})

    def sync_phase5_state() -> None:
        system_state.trailing_buy_enabled = bool(tb_cfg.get("enabled", False))
        system_state.trailing_buy_rebound_pct = float(tb_cfg.get("rebound_pct", 0.35))
        system_state.trailing_buy_timeout_sec = int(tb_cfg.get("timeout_seconds", 120))
        system_state.trailing_buy_watches = trailing_buy_tracker.list_watches()
        system_state.grid_take_profit_enabled = bool(gtp_cfg.get("enabled", False))
        system_state.grid_sell_steps = list(gtp_cfg.get("steps") or DEFAULT_GRID_SELL_STEPS)
        system_state.symbol_overrides = {
            k: dict(v) for k, v in (strat_cfg.get("symbol_overrides") or {}).items()
        }
        system_state.active_positions = {
            sym: {
                "symbol": p.symbol,
                "entry_price": p.entry_price,
                "quantity": p.quantity,
                "initial_quantity": p.initial_quantity,
                "highest_price": p.highest_price,
                "stop_price": round(p.stop_price, 6),
                "breakeven_locked": bool(p.breakeven_locked),
                "take_profit_price": p.take_profit_price,
                "executed_grid_steps": list(p.executed_grid_steps),
                "realized_partial_pnl_usdt": round(p.realized_partial_pnl_usdt, 4),
            }
            for sym, p in trailing.positions.items()
        }

    # Sync initial USDT balance from exchange so equity & sizing are accurate at startup
    balance_state = {"synced": False}
    try:
        balances = speed_engine.fallback_rest.get_account_balances()
        rest_entries = []
        for asset_key, raw_val in balances.items():
            if isinstance(raw_val, dict):
                rest_entries.append(
                    {
                        "asset": asset_key,
                        "free": float(raw_val.get("free", 0.0)),
                        "locked": float(raw_val.get("locked", 0.0)),
                    }
                )
            else:
                rest_entries.append({"asset": asset_key, "free": float(raw_val), "locked": 0.0})
        if rest_entries:
            balance_cache.update_from_rest(rest_entries)
        if "USDT" in balances:
            raw_usdt = balances["USDT"]
            usdt_free = float(raw_usdt["free"]) if isinstance(raw_usdt, dict) else float(raw_usdt)
            if math.isfinite(usdt_free) and usdt_free >= 0:
                system_state.balance_usdt = usdt_free
                balance_state["synced"] = True
    except Exception as bal_err:
        logger.warning("Gagal sinkronisasi saldo awal USDT: %s", bal_err)

    # Restore open positions & active pair locks on service restart (preserve trailed high-water mark)
    for saved in db.load_open_positions():
        eff = resolve_effective_symbol_config(cfg, saved["symbol"])
        trailing.open_position(
            symbol=saved["symbol"],
            entry_price=saved["entry_price"],
            quantity=saved["quantity"],
            take_profit_price=saved["take_profit_price"],
            take_profit_order_id=saved["take_profit_order_id"],
            trailing_pct=eff["trailing_stop_pct"],
            highest_price=saved.get("highest_price"),
            initial_quantity=saved.get("initial_quantity"),
            executed_grid_steps=saved.get("executed_grid_steps"),
            realized_partial_pnl_usdt=float(saved.get("realized_partial_pnl_usdt", 0.0)),
            trade_group_id=saved.get("trade_group_id"),
            breakeven_locked=bool(saved.get("breakeven_locked", False)),
            opened_at=saved.get("opened_at"),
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
    cb_state = {"baseline_pnl": 0.0}

    def set_engine_running(running: bool, source: str = "Operator") -> dict:
        system_state.is_running = bool(running)
        if system_state.is_running:
            max_daily_loss = abs(float(risk_cfg["max_daily_loss_usdt"]))
            if system_state.circuit_breaker_tripped or (
                system_state.daily_pnl - cb_state["baseline_pnl"]
            ) <= -max_daily_loss:
                cb_state["baseline_pnl"] = system_state.daily_pnl
            system_state.circuit_breaker_tripped = False
        label = "BERJALAN" if system_state.is_running else "DIJEDA"
        system_state.log(f"[KONTROL] Status engine dialihkan oleh {source}: {label}")
        return {"is_running": system_state.is_running}

    def toggle_control_cb() -> dict:
        return set_engine_running(not system_state.is_running, source="Operator")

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

    def settle_resting_tp_fill(
        sym: str,
        pos,
        order_id: int,
        cid: str,
        fill_p: float,
        exec_q: float,
        status_tag: str,
    ) -> Tuple[float, float]:
        pnl = trailing.compute_net_pnl(pos, fill_p, sell_quantity=exec_q)
        fee_usdt = round(fill_p * exec_q * fee_rate, 6)
        system_state.daily_pnl += pnl
        system_state.daily_drawdown_pct = compute_drawdown_pct()
        db.record_order(
            order_id,
            sym,
            "SELL",
            fill_p,
            exec_q,
            status_tag,
            fee_usdt=fee_usdt,
            pnl_usdt=pnl,
            client_order_id=cid,
            trade_group_id=getattr(pos, "trade_group_id", None),
            exit_reason=status_tag,
            is_partial=False,
        )
        db.remove_position(sym)
        trailing.positions.pop(sym, None)
        total_trade_pnl = pos.realized_partial_pnl_usdt + pnl
        protections.on_trade_closed(
            sym,
            total_trade_pnl,
            is_stop_loss=(total_trade_pnl < 0),
            daily_drawdown_pct=system_state.daily_drawdown_pct,
        )
        persist_protections()
        sync_phase5_state()
        return pnl, total_trade_pnl

    def try_cancel_or_settle_tp(sym: str, pos) -> Tuple[bool, Optional[Tuple[float, float]]]:
        """
        Cancels any resting limit TP order before submitting a market exit.
        If cancellation fails because the limit TP already filled on Binance, settles that fill cleanly
        and returns (True, (pnl, total_trade_pnl)) so we never double-sell.
        """
        if not pos.take_profit_order_id:
            return False, None
        tp_oid = pos.take_profit_order_id
        try:
            speed_engine.cancel_order(sym, tp_oid)
            executor.mark_order_terminal(tp_oid, "CANCELED")
            pos.take_profit_order_id = None
            return False, None
        except Exception as cancel_err:
            logger.warning("Cancel TP #%s (%s) gagal (%s); memverifikasi status order...", tp_oid, sym, cancel_err)
            order_info = None
            try:
                order_info = speed_engine.fallback_rest.get_order(sym, tp_oid)
            except Exception as query_err:
                logger.warning("Query status TP #%s (%s) gagal: %s", tp_oid, sym, query_err)
            if isinstance(order_info, dict):
                remote_status = str(order_info.get("status", "")).upper()
                tp_cid = str(order_info.get("clientOrderId") or "")
                if remote_status == "FILLED":
                    _, exec_q, fill_p = speed_engine.parse_fill(order_info, pos.take_profit_price)
                    if exec_q <= 0:
                        exec_q = pos.quantity
                    executor.mark_order_terminal(tp_oid, "FILLED", client_order_id=tp_cid)
                    pnl_pair = settle_resting_tp_fill(
                        sym, pos, tp_oid, tp_cid, fill_p, exec_q, "TAKE_PROFIT_FILLED_REST"
                    )
                    symbol_queue.mark_order_confirmed(sym, post_confirm_cooldown_sec)
                    return True, pnl_pair
                if remote_status in ("CANCELED", "EXPIRED", "REJECTED"):
                    executor.mark_order_terminal(tp_oid, remote_status, client_order_id=tp_cid)
                    pos.take_profit_order_id = None
                    return False, None
            raise cancel_err

    async def execute_panic_exit() -> str:
        system_state.is_running = False
        trailing_buy_tracker.clear_all()
        canceled = executor.cancel_all_open_orders()
        closed = 0
        for sym, pos in list(trailing.positions.items()):
            async with symbol_queue.lock(sym):
                if sym not in trailing.positions:
                    continue
                try:
                    already_settled, _ = try_cancel_or_settle_tp(sym, pos)
                    if already_settled:
                        closed += 1
                        continue
                    cid = build_client_order_id("pnc_", sym)
                    res = speed_engine.place_fast_market_sell(sym, pos.quantity, new_client_order_id=cid)
                    oid, qty, avg_p = speed_engine.parse_fill(res, pos.entry_price)
                    if qty <= 0:
                        logger.error("Panic sell %s mengembalikan qty=0, posisi dipertahankan.", sym)
                        continue
                    pnl = trailing.compute_net_pnl(pos, avg_p, sell_quantity=qty)
                    fee_usdt = round(avg_p * qty * fee_rate, 6)
                    system_state.daily_pnl += pnl
                    system_state.daily_drawdown_pct = compute_drawdown_pct()
                    db.record_order(
                        oid,
                        sym,
                        "SELL",
                        avg_p,
                        qty,
                        "PANIC_EXIT",
                        fee_usdt=fee_usdt,
                        pnl_usdt=pnl,
                        client_order_id=cid,
                        trade_group_id=getattr(pos, "trade_group_id", None),
                        exit_reason="PANIC_EXIT",
                        is_partial=False,
                    )
                    db.remove_position(sym)
                    trailing.positions.pop(sym, None)
                    total_trade_pnl = pos.realized_partial_pnl_usdt + pnl
                    protections.on_trade_closed(
                        sym, total_trade_pnl, total_trade_pnl < 0, system_state.daily_drawdown_pct
                    )
                    symbol_queue.mark_order_confirmed(sym, post_confirm_cooldown_sec)
                    closed += 1
                except Exception as err:
                    classified = record_engine_error(err)
                    logger.error("Gagal panic sell %s [%s]: %s", sym, classified.code, err)
        persist_protections()
        sync_phase5_state()
        summary = f"PANIC EXIT selesai: {canceled} order dibatalkan, {closed} posisi dilikuidasi."
        system_state.log(summary)
        return summary

    reconciler = ExchangeReconciler(speed_engine.fallback_rest, executor)
    runtime_mode = {
        "preset": str(strat_cfg.get("preset", "VOLATILITY_BREAKOUT")).upper(),
        "sizing": str(strat_cfg.get("position_sizing_mode", "FIXED_QUOTE")).upper(),
    }
    system_state.strategy_preset = runtime_mode["preset"]
    system_state.position_sizing_mode = runtime_mode["sizing"]
    risk_per_trade_pct = float(strat_cfg.get("risk_per_trade_pct", 1.0))
    atr_stop_multiplier = float(strat_cfg.get("atr_stop_multiplier", 2.0))

    def get_analytics_cb() -> dict:
        perf = compute_performance_analytics(db.recent_trades(200), starting_equity)
        system_state.analytics = perf
        return perf

    def run_reconcile_cb(initiator: str = "Operator") -> dict:
        universe = list(dict.fromkeys(symbols + list(trailing.positions.keys())))
        report = reconciler.reconcile(universe, initiator=initiator)
        system_state.last_reconciliation = report
        system_state.log(
            f"[RECONCILER] ({initiator}) {report['status']} · {report['pruned_stale_orders']} stale dibersihkan."
        )
        return report

    def run_backtest_cb(params: dict) -> dict:
        sym = str(params.get("symbol", symbols[0])).upper()
        interval = str(params.get("interval", "5m"))
        limit = max(40, min(500, int(params.get("limit", 240))))
        candles = indicators.fetch_candles(sym, interval=interval, limit=limit)
        return run_backtest(
            candles=candles,
            symbol=sym,
            interval=interval,
            preset=str(params.get("preset", runtime_mode["preset"])),
            initial_capital_usdt=float(params.get("initialCapitalUsdt", 10000.0)),
            quote_order_usdt=float(params.get("quoteOrderUsdt", strat_cfg["quote_order_usdt"])),
            take_profit_pct=float(params.get("takeProfitPct", strat_cfg["take_profit_pct"])),
            trailing_stop_pct=float(params.get("trailingStopPct", strat_cfg["trailing_stop_pct"])),
            gain_threshold_pct=float(params.get("gainThresholdPct", strat_cfg["gain_threshold_pct"])),
            max_rsi_entry=float(params.get("maxRsiEntry", risk_cfg["max_rsi_entry"])),
            fee_rate_pct=float(params.get("feeRatePct", strat_cfg["fee_rate_pct"])),
            slippage_bps=float(params.get("slippageBps", 5.0)),
            enable_protections=bool(params.get("enableProtections", True)),
            protections_config=protections.config,
            breakeven_lock_enabled=bool(params.get("breakevenLockEnabled", breakeven_lock_enabled)),
            breakeven_trigger_pct=float(params.get("breakevenTriggerPct", breakeven_trigger_pct)),
            breakeven_offset_pct=float(params.get("breakevenOffsetPct", breakeven_offset_pct)),
            max_hold_minutes=float(params.get("maxHoldMinutes", max_hold_minutes)),
        )

    def run_backtest_compare_cb(params: dict) -> dict:
        sym = str(params.get("symbol", symbols[0])).upper()
        interval = str(params.get("interval", "5m"))
        limit = max(40, min(500, int(params.get("limit", 240))))
        candles = indicators.fetch_candles(sym, interval=interval, limit=limit)
        return run_backtest_comparison(
            candles=candles,
            symbol=sym,
            interval=interval,
            initial_capital_usdt=float(params.get("initialCapitalUsdt", 10000.0)),
            quote_order_usdt=float(params.get("quoteOrderUsdt", strat_cfg["quote_order_usdt"])),
            take_profit_pct=float(params.get("takeProfitPct", strat_cfg["take_profit_pct"])),
            trailing_stop_pct=float(params.get("trailingStopPct", strat_cfg["trailing_stop_pct"])),
            gain_threshold_pct=float(params.get("gainThresholdPct", strat_cfg["gain_threshold_pct"])),
            max_rsi_entry=float(params.get("maxRsiEntry", risk_cfg["max_rsi_entry"])),
            fee_rate_pct=float(params.get("feeRatePct", strat_cfg["fee_rate_pct"])),
            slippage_bps=float(params.get("slippageBps", 5.0)),
            enable_protections=bool(params.get("enableProtections", True)),
            protections_config=protections.config,
            breakeven_lock_enabled=bool(params.get("breakevenLockEnabled", breakeven_lock_enabled)),
            breakeven_trigger_pct=float(params.get("breakevenTriggerPct", breakeven_trigger_pct)),
            breakeven_offset_pct=float(params.get("breakevenOffsetPct", breakeven_offset_pct)),
            max_hold_minutes=float(params.get("maxHoldMinutes", max_hold_minutes)),
        )

    def set_preset_cb(preset: str, sizing: str | None) -> dict:
        runtime_mode["preset"] = preset
        system_state.strategy_preset = preset
        if sizing:
            runtime_mode["sizing"] = sizing
            system_state.position_sizing_mode = sizing
        system_state.log(f"[STRATEGI] Preset diubah -> {runtime_mode['preset']} | Sizing -> {runtime_mode['sizing']}")
        return {"preset": runtime_mode["preset"], "positionSizingMode": runtime_mode["sizing"]}

    def metrics_cb(ws_clients: int) -> str:
        snap = system_state.get_snapshot()
        return format_prometheus_metrics(
            snap,
            uptime_sec=int(snap.get("uptime_sec", 0)),
            ws_clients=ws_clients,
            mode="TESTNET" if testnet else "MAINNET",
            preset=runtime_mode["preset"],
            sizing=runtime_mode["sizing"],
        )

    def sync_hardening_state() -> dict:
        universe = list(dict.fromkeys(symbols + list(trailing.positions.keys())))
        snap = {
            "api_weight": speed_engine.fallback_rest.weight_guard.get_status(),
            "exchange_filters": speed_engine.fallback_rest.filter_cache.get_snapshot(universe),
            "post_confirm_cooldown_sec": post_confirm_cooldown_sec,
            "active_cooldowns": [
                {"symbol": sym, "remaining_sec": rem} for sym, rem in symbol_queue.active_cooldowns()
            ],
            "balance_cache": balance_cache.get_snapshot(),
            "error_stats": dict(error_stats),
        }
        system_state.hardening = snap
        return snap

    def refresh_filters_cb() -> dict:
        universe = list(dict.fromkeys(symbols + list(trailing.positions.keys())))
        updated = speed_engine.fallback_rest.refresh_exchange_filters(universe, force=True)
        h = sync_hardening_state()
        return {"updated": updated, "snapshot": h["exchange_filters"]}

    def health_cb(ws_clients: int) -> dict:
        h = sync_hardening_state()
        snap = system_state.get_snapshot()
        throttled = bool(h["api_weight"].get("throttled"))
        return {
            "status": "degraded" if (snap.get("circuit_breaker_tripped") or throttled) else "ok",
            "uptimeSec": snap.get("uptime_sec", 0),
            "executionMode": "TESTNET" if testnet else "MAINNET",
            "isRunning": snap.get("is_running", False),
            "userDataStreamConnected": snap.get("user_data_stream_connected", False),
            "strategyPreset": runtime_mode["preset"],
            "positionSizingMode": runtime_mode["sizing"],
            "activePositions": len(trailing.positions),
            "trackedOrders": len(executor.orders),
            "activeLocks": len(protections.get_active_locks()),
            "apiWeightUsed1m": h["api_weight"].get("used_weight_1m", 0),
            "apiWeightThrottled": throttled,
            "exchangeFiltersCached": h["exchange_filters"].get("cached_symbols_count", 0),
            "wsClients": ws_clients,
        }

    async def handle_user_stream_event(msg: dict) -> None:
        ev = msg.get("e")
        if ev == "outboundAccountPosition":
            for bal in msg.get("B", []):
                if isinstance(bal, dict) and bal.get("a"):
                    try:
                        asset_sym = str(bal.get("a")).strip().upper()
                        free_val = float(bal.get("f", 0.0))
                        locked_val = float(bal.get("l", 0.0))
                        if math.isfinite(free_val) and free_val >= 0:
                            balance_cache.update_from_user_stream(asset_sym, free_val, locked_val)
                            if asset_sym == "USDT":
                                system_state.balance_usdt = free_val
                                balance_state["synced"] = True
                    except (TypeError, ValueError):
                        pass
            return
        if ev == "executionReport":
            try:
                order_id = int(msg.get("i") or 0)
            except (TypeError, ValueError):
                order_id = 0
            cid = str(msg.get("c") or "")
            sym = str(msg.get("s") or "").strip().upper()
            if not sym:
                return
            status_val = str(msg.get("X") or "").upper()
            async with symbol_queue.lock(sym):
                if status_val in ("FILLED", "CANCELED", "EXPIRED", "REJECTED"):
                    if order_id > 0:
                        executor.mark_order_terminal(order_id, status_val, client_order_id=cid)
                    pos = trailing.positions.get(sym)
                    if status_val == "FILLED" and pos and order_id > 0 and pos.take_profit_order_id == order_id:
                        cum_qty = _pos_float(msg.get("z"))
                        cum_quote = _pos_float(msg.get("Z"))
                        last_p = _pos_float(msg.get("L"))
                        order_p = _pos_float(msg.get("p"))
                        exec_q = cum_qty if cum_qty > 0 else pos.quantity
                        if cum_quote > 0 and cum_qty > 0:
                            fill_p = cum_quote / cum_qty
                        elif last_p > 0:
                            fill_p = last_p
                        elif order_p > 0:
                            fill_p = order_p
                        else:
                            fill_p = pos.take_profit_price
                        pnl, total_trade_pnl = settle_resting_tp_fill(
                            sym, pos, order_id, cid, fill_p, exec_q, "TAKE_PROFIT_FILLED_WS"
                        )
                        system_state.log(
                            f"[USER_STREAM] TP #{order_id} ({sym}) FILLED @ {fill_p:.4f} | PnL {pnl:+.2f} USDT"
                        )
                        await tg_bot.send_message(
                            f"EXIT {sym} (TAKE_PROFIT_WS) @ {fill_p:.4f} | PnL Total: {total_trade_pnl:+.2f} USDT"
                        )
                    else:
                        system_state.log(f"[USER_STREAM] Order #{order_id} ({sym}) -> {status_val}")
                    symbol_queue.mark_order_confirmed(sym, post_confirm_cooldown_sec)

    user_stream = UserDataStreamClient(
        api_key=api_key,
        api_secret=api_secret,
        testnet=testnet,
        on_event=handle_user_stream_event,
        on_status_change=lambda ok: setattr(system_state, "user_data_stream_connected", ok),
    )

    def upsert_symbol_override_cb(symbol: str, payload: dict) -> dict:
        sym = symbol.strip().upper()
        cleaned, issues = validate_symbol_override(sym, payload, cfg)
        if issues:
            return {"ok": False, "issues": issues}
        overrides_map = strat_cfg.setdefault("symbol_overrides", {})
        overrides_map[sym] = cleaned
        db.upsert_symbol_override(sym, cleaned)
        sync_phase5_state()
        system_state.log(f"[OVERRIDE] Konfigurasi khusus {sym} diperbarui & disimpan ke SQLite.")
        return {"ok": True, "symbol": sym, "override": cleaned}

    def delete_symbol_override_cb(symbol: str) -> bool:
        sym = symbol.strip().upper()
        overrides_map = strat_cfg.get("symbol_overrides") or {}
        if sym not in overrides_map:
            return False
        overrides_map.pop(sym, None)
        db.delete_symbol_override(sym)
        sync_phase5_state()
        system_state.log(f"[OVERRIDE] Konfigurasi khusus {sym} dihapus dari SQLite (kembali ke global).")
        return True

    def cancel_trailing_buy_cb(symbol: str) -> bool:
        sym = symbol.strip().upper()
        canceled = trailing_buy_tracker.cancel(sym)
        if canceled:
            sync_phase5_state()
            system_state.log(f"[TRAILING_BUY] Watch {sym} dibatalkan oleh operator.")
        return canceled

    tg_cfg = creds.get("telegram", {})
    tg_configured = bool(tg_cfg.get("enabled") and tg_cfg.get("bot_token") and tg_cfg.get("allowed_chat_id"))

    def readiness_cb() -> dict:
        h = sync_hardening_state()
        return evaluate_production_readiness(
            execution_mode="TESTNET" if testnet else "MAINNET",
            operator_auth_configured=bool(str(sec.get("operator_passcode", "")).strip()),
            binance_credentials_configured=bool(str(api_key).strip() and str(api_secret).strip()),
            protections_enabled=bool(
                protections.config.cooldown_enabled
                or protections.config.stoploss_guard_enabled
                or protections.config.max_drawdown_enabled
            ),
            max_daily_loss_usdt=float(risk_cfg.get("max_daily_loss_usdt", 0)),
            api_weight_throttled=bool(h["api_weight"].get("throttled")),
            api_weight_utilization_pct=float(h["api_weight"].get("utilization_pct", 0.0)),
            exchange_filters_source=str(h["exchange_filters"].get("source", "DEFAULT_FALLBACK")),
            exchange_filters_cached=int(h["exchange_filters"].get("cached_symbols_count", 0)),
            telegram_configured=tg_configured,
            backups=db.list_backups(),
            db_ok=db.is_healthy(),
            circuit_breaker_tripped=bool(system_state.circuit_breaker_tripped),
        )

    def create_backup_cb() -> dict:
        res = db.create_backup(max_keep=7)
        kb = max(1, int(round(res["created"]["size_bytes"] / 1024.0)))
        system_state.log(f"[OPS_BACKUP] Snapshot SQLite WAL dibuat: {res['created']['filename']} ({kb} KB).")
        res["readiness"] = readiness_cb()
        return res

    server_module.toggle_control_callback = toggle_control_cb
    server_module.panic_exit_callback = execute_panic_exit
    server_module.lock_pair_callback = lock_pair_cb
    server_module.unlock_pair_callback = unlock_pair_cb
    server_module.get_protections_callback = lambda: protections.get_snapshot(system_state.daily_drawdown_pct)
    server_module.get_analytics_callback = get_analytics_cb
    server_module.export_csv_callback = lambda: trades_to_csv(db.recent_trades(500))
    server_module.backtest_callback = run_backtest_cb
    server_module.backtest_compare_callback = run_backtest_compare_cb
    server_module.reconcile_callback = run_reconcile_cb
    server_module.set_preset_callback = set_preset_cb
    server_module.metrics_callback = metrics_cb
    server_module.health_callback = health_cb
    server_module.refresh_filters_callback = refresh_filters_cb
    server_module.upsert_symbol_override_callback = upsert_symbol_override_cb
    server_module.delete_symbol_override_callback = delete_symbol_override_cb
    server_module.cancel_trailing_buy_callback = cancel_trailing_buy_cb
    server_module.readiness_callback = readiness_cb
    server_module.create_backup_callback = create_backup_cb
    sync_phase5_state()
    refresh_filters_cb()
    persist_protections()
    get_analytics_cb()
    run_reconcile_cb("StartupSync")

    async def cmd_status(_args):
        locks_count = len(protections.get_active_locks())
        return (
            f"Status: {'AKTIF' if system_state.is_running else 'DIJEDA'} | Preset: {runtime_mode['preset']} | Sizing: {runtime_mode['sizing']}\n"
            f"Saldo USDT: {system_state.balance_usdt:.2f}\n"
            f"Daily PnL: {system_state.daily_pnl:+.2f} USDT (DD: {system_state.daily_drawdown_pct:.2f}%)\n"
            f"Posisi Aktif: {len(trailing.positions)} | Open Orders: {len(executor.orders)} | Kunci: {locks_count}"
        )

    async def cmd_health(_args):
        h = health_cb(0)
        return (
            f"Health: {h['status'].upper()} | Uptime: {h['uptimeSec']}s | Mode: {h['executionMode']}\n"
            f"User Data Stream: {'TERHUBUNG' if h['userDataStreamConnected'] else 'OFF'}\n"
            f"Preset: {h['strategyPreset']} | Sizing: {h['positionSizingMode']}"
        )

    async def cmd_performance(_args):
        perf = get_analytics_cb()
        pf = f"{perf['profit_factor']:.2f}" if perf["profit_factor"] is not None else "N/A"
        return (
            f"Performa ({perf['closed_trades']} trade tertutup):\n"
            f"Win Rate: {perf['win_rate_pct']}% ({perf['wins']}W/{perf['losses']}L) | PF: {pf}\n"
            f"Net PnL: {perf['net_pnl_usdt']:+.2f} USDT | Max DD: {perf['max_drawdown_pct']}%"
        )

    async def cmd_balance(_args):
        avail = max(0.0, float(system_state.balance_usdt) - float(system_state.in_flight_notional_usdt))
        return (
            f"Saldo USDT Bebas: {system_state.balance_usdt:.2f} USDT\n"
            f"In-Flight Order: {system_state.in_flight_notional_usdt:.2f} USDT | Tersedia: {avail:.2f} USDT\n"
            f"Daily PnL: {system_state.daily_pnl:+.2f} USDT (DD: {system_state.daily_drawdown_pct:.2f}%)"
        )

    async def cmd_strategy(_args):
        if not symbols:
            return f"Preset Aktif: {runtime_mode['preset']} | Sizing: {runtime_mode['sizing']} (belum ada pair dikonfigurasi)."
        sym = symbols[0]
        ind = indicators.get_indicators(sym)
        return (
            f"Preset Aktif: {runtime_mode['preset']} | Sizing: {runtime_mode['sizing']} ({sym})\n"
            f"EMA9 {ind['ema9']} vs EMA21 {ind['ema21']} | MACD {ind['macd_histogram']} | ADX {ind['adx14']} | RSI {ind['rsi14']}"
        )

    async def cmd_reconcile(_args):
        rep = run_reconcile_cb("TelegramRPC")
        return (
            f"Rekonsiliasi ({rep['status']}): {rep['checked_symbols']} pair, "
            f"{rep['pruned_stale_orders']} stale dibersihkan, {rep['synced_trades']} trade tersinkron."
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
        mins = 30.0
        reason_parts = args[1:]
        if len(args) > 1:
            parsed_mins = _pos_float(args[1])
            if parsed_mins > 0:
                mins = max(1.0, min(1440.0, parsed_mins))
                reason_parts = args[2:]
        reason = " ".join(reason_parts).strip() or "Kunci manual via Telegram RPC"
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
        set_engine_running(False, source="TelegramRPC")
        return "Engine DIJEDA via Telegram RPC."

    async def cmd_resume(_args):
        set_engine_running(True, source="TelegramRPC")
        return "Engine AKTIF kembali via Telegram RPC."

    async def cmd_panic(_args):
        return await execute_panic_exit()

    async def cmd_readiness(_args):
        rep = readiness_cb()
        lines = [
            f"Audit Kesiapan Produksi: {rep['verdict']} ({rep['score']}/100)",
            f"Ringkasan: {rep['pass_count']} PASS · {rep['warn_count']} WARN · {rep['fail_count']} FAIL | Backup: {len(rep['backups'])}",
        ]
        for c in rep["checks"]:
            tag = "[OK]" if c["status"] == "PASS" else ("[WARN]" if c["status"] == "WARN" else "[FAIL]")
            lines.append(f"{tag} {c['label']}: {c['detail']}")
        return "\n".join(lines)

    async def cmd_watches(_args):
        watches = trailing_buy_tracker.list_watches()
        if not watches:
            return f"Trailing Buy Armed: 0 pair (global: {'AKTIF' if tb_cfg.get('enabled') else 'OFF'})."
        now = time.time()
        lines = [f"Trailing Buy Armed ({len(watches)} pair):"]
        for w in watches:
            rem = max(0, int(w["expires_at"] - now))
            lines.append(
                f"- {w['symbol']}: low {w['lowest_price']} -> target {w['rebound_target_price']} (+{w['rebound_pct']}%, sisa {rem}d)"
            )
        return "\n".join(lines)

    async def cmd_help(_args):
        return (
            "Perintah Telegram RPC:\n"
            "/status, /health, /readiness, /watches, /balance, /profit, /performance, /strategy, /reconcile, /locks, /lock <PAIR|*> [menit] [alasan], /unlock <PAIR|*>, /pause, /resume, /panic, /help"
        )

    tg_bot = TelegramRpcBot(
        bot_token=tg_cfg.get("bot_token", "") if tg_cfg.get("enabled") else "",
        allowed_chat_id=tg_cfg.get("allowed_chat_id", ""),
        command_handlers={
            "/status": cmd_status,
            "/health": cmd_health,
            "/readiness": cmd_readiness,
            "/watches": cmd_watches,
            "/balance": cmd_balance,
            "/profit": cmd_performance,
            "/performance": cmd_performance,
            "/strategy": cmd_strategy,
            "/reconcile": cmd_reconcile,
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

                max_daily_loss = abs(float(risk_cfg["max_daily_loss_usdt"]))
                if (system_state.daily_pnl - cb_state["baseline_pnl"]) <= -max_daily_loss:
                    if not system_state.circuit_breaker_tripped:
                        system_state.log(
                            f"[CIRCUIT_BREAKER] Batas rugi harian -{max_daily_loss:.2f} USDT terlampaui; engine dijeda."
                        )
                    system_state.circuit_breaker_tripped = True
                    system_state.is_running = False

                executor.process_orphan_cleanup()

                # Retained Pairs: always continue monitoring active open positions even if blacklisted/removed
                active_universe = list(dict.fromkeys(symbols + list(trailing.positions.keys())))

                for sym in active_universe:
                    try:
                        async with symbol_queue.lock(sym):
                            bids, asks = depth.get_orderbook(sym, limit=5)
                            if not bids or not asks:
                                continue
                            best_bid, best_ask = float(bids[0][0]), float(asks[0][0])
                            if best_bid <= 0 or best_ask <= 0:
                                continue
                            mid = (best_bid + best_ask) / 2.0
                            system_state.active_depth = {"symbol": sym, "bids": bids, "asks": asks}
                            system_state.record_sparkline(sym, mid)

                            eff_cfg = resolve_effective_symbol_config(cfg, sym)

                            # Phase 5: Evaluate Multi-Step Grid Take-Profit partial exit before single-TP / TSL
                            if sym in trailing.positions and eff_cfg["grid_take_profit_enabled"]:
                                pos = trailing.positions[sym]
                                sym_filter = speed_engine.fallback_rest.filter_cache.get_filter(sym)
                                grid_eval = evaluate_grid_take_profit(
                                    entry_price=pos.entry_price,
                                    current_price=best_bid,
                                    initial_quantity=pos.initial_quantity,
                                    remaining_quantity=pos.quantity,
                                    executed_steps=pos.executed_grid_steps,
                                    steps=eff_cfg["grid_sell_steps"],
                                    fee_rate_pct=float(strat_cfg["fee_rate_pct"]),
                                    min_notional_usdt=float(sym_filter.get("minNotional", 5.0)),
                                )
                                if grid_eval["should_sell"] and grid_eval["step_index"] is not None:
                                    already_settled, settled_pnls = try_cancel_or_settle_tp(sym, pos)
                                    if already_settled:
                                        pnl_val, total_pnl_val = settled_pnls or (0.0, 0.0)
                                        await tg_bot.send_message(
                                            f"EXIT {sym} (TAKE_PROFIT_REST) PnL Total: {total_pnl_val:+.2f} USDT (step: {pnl_val:+.2f})"
                                        )
                                        continue
                                    step_idx = int(grid_eval["step_index"])
                                    sell_qty = float(grid_eval["sell_quantity"])
                                    sell_cid = build_client_order_id(f"g{step_idx}_", sym)
                                    sell_res = speed_engine.place_fast_market_sell(
                                        sym, sell_qty, new_client_order_id=sell_cid
                                    )
                                    oid, exec_qty, avg_p = speed_engine.parse_fill(sell_res, best_bid)
                                    if exec_qty <= 0:
                                        logger.warning("Grid TP %s Step #%d mengembalikan qty=0, dibatalkan.", sym, step_idx)
                                        continue
                                    step_pnl = trailing.compute_net_pnl(pos, avg_p, sell_quantity=exec_qty)
                                    step_fee = round(avg_p * exec_qty * fee_rate, 6)
                                    system_state.daily_pnl += step_pnl
                                    system_state.daily_drawdown_pct = compute_drawdown_pct()
                                    is_final_grid = bool(grid_eval["is_final_exit"] or (pos.quantity - exec_qty) <= 1e-9)
                                    status_tag = "GRID_TP_FINAL" if is_final_grid else f"GRID_TP_STEP_{step_idx}"
                                    db.record_order(
                                        oid,
                                        sym,
                                        "SELL",
                                        avg_p,
                                        exec_qty,
                                        status_tag,
                                        fee_usdt=step_fee,
                                        pnl_usdt=step_pnl,
                                        client_order_id=sell_cid,
                                        trade_group_id=getattr(pos, "trade_group_id", None),
                                        exit_reason=status_tag,
                                        is_partial=not is_final_grid,
                                    )
                                    pos.executed_grid_steps.append(step_idx)
                                    pos.realized_partial_pnl_usdt += step_pnl
                                    pos.quantity = max(0.0, pos.quantity - exec_qty)
                                    symbol_queue.mark_order_confirmed(sym, post_confirm_cooldown_sec)

                                    if is_final_grid:
                                        db.remove_position(sym)
                                        trailing.positions.pop(sym, None)
                                        protections.on_trade_closed(
                                            sym,
                                            pos.realized_partial_pnl_usdt,
                                            is_stop_loss=(pos.realized_partial_pnl_usdt < 0),
                                            daily_drawdown_pct=system_state.daily_drawdown_pct,
                                        )
                                        persist_protections()
                                        system_state.log(
                                            f"[GRID_TP] {sym} Step #{step_idx} FINAL @ {avg_p:.4f} | PnL Step {step_pnl:+.2f} USDT"
                                        )
                                        await tg_bot.send_message(
                                            f"GRID TP FINAL {sym} (Step #{step_idx}) PnL Total: {pos.realized_partial_pnl_usdt:+.2f} USDT"
                                        )
                                        continue
                                    else:
                                        db.upsert_position(
                                            sym,
                                            pos.entry_price,
                                            pos.quantity,
                                            pos.highest_price,
                                            pos.stop_price,
                                            pos.take_profit_price,
                                            pos.take_profit_order_id,
                                            initial_quantity=pos.initial_quantity,
                                            executed_grid_steps=pos.executed_grid_steps,
                                            realized_partial_pnl_usdt=pos.realized_partial_pnl_usdt,
                                            trade_group_id=pos.trade_group_id,
                                        )
                                        system_state.log(
                                            f"[GRID_TP] {sym} Step #{step_idx} parsial ({exec_qty}) @ {avg_p:.4f} | Sisa {pos.quantity:.6f}"
                                        )

                            # Monitor trailing stop, Breakeven Lock, Time-Stop & take profit via canonical TradePolicy
                            prev_highest = trailing.positions[sym].highest_price if sym in trailing.positions else None
                            prev_be = trailing.positions[sym].breakeven_locked if sym in trailing.positions else False
                            exit_trigger = trailing.update_price(
                                sym, best_bid, check_single_tp=not eff_cfg["grid_take_profit_enabled"]
                            )
                            if not exit_trigger and sym in trailing.positions and prev_highest is not None:
                                cur_pos = trailing.positions[sym]
                                if cur_pos.highest_price > prev_highest or cur_pos.breakeven_locked != prev_be:
                                    if not prev_be and cur_pos.breakeven_locked:
                                        system_state.log(
                                            f"[TRADE_POLICY] Breakeven Lock aktif untuk {sym} @ {cur_pos.stop_price:.4f}."
                                        )
                                    db.upsert_position(
                                        sym,
                                        cur_pos.entry_price,
                                        cur_pos.quantity,
                                        cur_pos.highest_price,
                                        cur_pos.stop_price,
                                        cur_pos.take_profit_price,
                                        cur_pos.take_profit_order_id,
                                        initial_quantity=cur_pos.initial_quantity,
                                        executed_grid_steps=cur_pos.executed_grid_steps,
                                        realized_partial_pnl_usdt=cur_pos.realized_partial_pnl_usdt,
                                        trade_group_id=cur_pos.trade_group_id,
                                        breakeven_locked=cur_pos.breakeven_locked,
                                    )

                            if exit_trigger and sym in trailing.positions:
                                pos = trailing.positions[sym]
                                already_settled, settled_pnls = try_cancel_or_settle_tp(sym, pos)
                                if already_settled:
                                    pnl_val, total_pnl_val = settled_pnls or (0.0, 0.0)
                                    await tg_bot.send_message(
                                        f"EXIT {sym} (TAKE_PROFIT_REST) PnL Total: {total_pnl_val:+.2f} USDT"
                                    )
                                    continue
                                sell_cid = build_client_order_id(
                                    "sl_" if exit_trigger in ("TRAILING_STOP", "BREAKEVEN_STOP", "TIME_STOP") else "tp_",
                                    sym,
                                )
                                sell_res = speed_engine.place_fast_market_sell(
                                    sym, pos.quantity, new_client_order_id=sell_cid
                                )
                                oid, qty, avg_p = speed_engine.parse_fill(sell_res, best_bid)
                                if qty <= 0:
                                    logger.warning("Exit %s (%s) mengembalikan qty=0, posisi dipertahankan.", sym, exit_trigger)
                                    continue
                                pnl = trailing.compute_net_pnl(pos, avg_p, sell_quantity=qty)
                                sell_fee = round(avg_p * qty * fee_rate, 6)
                                balance_cache.apply_optimistic_delta("USDT", avg_p * qty - sell_fee)
                                system_state.daily_pnl += pnl
                                system_state.daily_drawdown_pct = compute_drawdown_pct()
                                db.record_order(
                                    oid,
                                    sym,
                                    "SELL",
                                    avg_p,
                                    qty,
                                    exit_trigger,
                                    fee_usdt=sell_fee,
                                    pnl_usdt=pnl,
                                    client_order_id=sell_cid,
                                    trade_group_id=getattr(pos, "trade_group_id", None),
                                    exit_reason=exit_trigger,
                                    is_partial=False,
                                )
                                db.remove_position(sym)
                                trailing.positions.pop(sym, None)
                                total_trade_pnl = pos.realized_partial_pnl_usdt + pnl
                                protections.on_trade_closed(
                                    sym,
                                    total_trade_pnl,
                                    is_stop_loss=(
                                        exit_trigger in ("TRAILING_STOP", "BREAKEVEN_STOP", "TIME_STOP")
                                        and total_trade_pnl < 0
                                    ),
                                    daily_drawdown_pct=system_state.daily_drawdown_pct,
                                )
                                symbol_queue.mark_order_confirmed(sym, post_confirm_cooldown_sec)
                                persist_protections()
                                await tg_bot.send_message(f"EXIT {sym} ({exit_trigger}) PnL: {pnl:+.2f} USDT")
                                continue

                            # Screen new entries when active (skip blacklisted, locked, weight-throttled & cooldown pairs)
                            if not system_state.is_running or sym in trailing.positions or sym in blacklist:
                                trailing_buy_tracker.cancel(sym)
                                continue
                            if speed_engine.fallback_rest.weight_guard.is_throttled():
                                continue
                            if symbol_queue.is_in_cooldown(sym):
                                continue
                            locked, _lock_reason = protections.is_locked(sym)
                            if locked:
                                trailing_buy_tracker.cancel(sym)
                                continue
                            if len(trailing.positions) >= int(risk_cfg["max_concurrent_positions"]):
                                continue
                            if depth.estimate_spread_bps(sym) > float(risk_cfg["max_spread_bps"]):
                                continue

                            # Phase 5: Evaluate armed Trailing Buy watch first
                            execute_buy_now = False
                            if trailing_buy_tracker.is_armed(sym):
                                tb_dec = trailing_buy_tracker.evaluate_tick(sym, mid)
                                if tb_dec["action"] == "TRIGGER_BUY":
                                    execute_buy_now = True
                                    system_state.log(
                                        f"[TRAILING_BUY] Rebound terkonfirmasi untuk {sym} @ {mid:.4f} (trough {tb_dec['watch']['lowest_price']:.4f})."
                                    )
                                elif tb_dec["action"] == "EXPIRED":
                                    system_state.log(
                                        f"[TRAILING_BUY] Watch {sym} kedaluwarsa ({tb_dec.get('reason')})."
                                    )
                                    continue
                                else:
                                    continue

                            if not execute_buy_now:
                                vol_hit = screener.register_price_tick(
                                    sym, mid, gain_threshold=eff_cfg["gain_threshold_pct"]
                                )
                                should_enter = vol_hit
                                active_preset = runtime_mode["preset"]
                                if active_preset != "VOLATILITY_BREAKOUT":
                                    ind = indicators.get_indicators(sym)
                                    candles = indicators.get_cached_candles(sym)
                                    should_enter, _reason = evaluate_strategy_signal(
                                        preset=active_preset,
                                        candles=candles,
                                        indicators=ind,
                                        recent_gain_pct=eff_cfg["gain_threshold_pct"] if vol_hit else 0.0,
                                        gain_threshold_pct=eff_cfg["gain_threshold_pct"],
                                        max_rsi_entry=eff_cfg["max_rsi_entry"],
                                    )

                                if not should_enter:
                                    continue

                                ind = indicators.get_indicators(sym)
                                if ind["rsi14"] > eff_cfg["max_rsi_entry"]:
                                    system_state.log(f"[RISK] Skip {sym}: RSI overbought ({ind['rsi14']})")
                                    continue

                                # Portfolio Correlation Guard + Market Regime & Volume Z-Score telemetry
                                cached_candles = indicators.get_cached_candles(sym)
                                _regime = classify_market_regime(ind, mid)
                                _vol_z = compute_volume_z_score([float(c.get("volume", 0.0)) for c in cached_candles])
                                if trailing.positions:
                                    closes_map = {
                                        s_key: [float(c.get("close", 0.0)) for c in indicators.get_cached_candles(s_key)]
                                        for s_key in list(trailing.positions.keys()) + [sym]
                                    }
                                    corr = evaluate_portfolio_correlation(
                                        candidate_symbol=sym,
                                        open_position_symbols=list(trailing.positions.keys()),
                                        closes_by_symbol=closes_map,
                                        max_allowed_correlation=max_portfolio_correlation,
                                    )
                                    if corr["blocked"]:
                                        system_state.log(
                                            f"[CORR_GUARD] Skip {sym} ({_regime}, VolZ={_vol_z['z_score']:+.2f}): "
                                            f"korelasi vs {corr['correlated_with']} r={corr['max_correlation']:.2f} >= {max_portfolio_correlation:.2f}"
                                        )
                                        continue

                                if eff_cfg["trailing_buy_enabled"]:
                                    watch = trailing_buy_tracker.arm(
                                        symbol=sym,
                                        trigger_price=mid,
                                        reason=f"{runtime_mode['preset']} signal",
                                        rebound_pct=eff_cfg["trailing_buy_rebound_pct"],
                                        timeout_sec=eff_cfg["trailing_buy_timeout_sec"],
                                    )
                                    system_state.log(
                                        f"[TRAILING_BUY] Watch aktif {sym} @ {mid:.4f} (rebound >= {watch['rebound_pct']}% -> target {watch['rebound_target_price']})."
                                    )
                                    continue
                                execute_buy_now = True

                            if execute_buy_now:
                                if balance_state["synced"]:
                                    avail_usdt = max(
                                        0.0,
                                        float(system_state.balance_usdt) - float(system_state.in_flight_notional_usdt),
                                    )
                                    if avail_usdt < 10.0:
                                        system_state.log(
                                            f"[RISK] Skip {sym}: saldo USDT tersedia tidak cukup ({avail_usdt:.2f} USDT)."
                                        )
                                        continue
                                    sizing_balance = avail_usdt
                                else:
                                    avail_usdt = None
                                    sizing_balance = max(float(system_state.balance_usdt), eff_cfg["quote_order_usdt"])

                                ind = indicators.get_indicators(sym)
                                sizing = compute_adaptive_order_quote(
                                    mode=runtime_mode["sizing"],
                                    fixed_quote_usdt=eff_cfg["quote_order_usdt"],
                                    balance_usdt=sizing_balance,
                                    price=mid,
                                    atr14=float(ind.get("atr14", 0.0)),
                                    risk_per_trade_pct=risk_per_trade_pct,
                                    atr_stop_multiplier=atr_stop_multiplier,
                                )
                                quote_usdt = max(10.0, float(sizing["quote_usdt"]))
                                if avail_usdt is not None:
                                    quote_usdt = min(avail_usdt, quote_usdt)
                                if quote_usdt < 10.0:
                                    continue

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

                                trade_group_id = f"{sym}:{buy_oid or int(time.time() * 1000)}"
                                buy_fee = round(avg_fill * exec_qty * fee_rate, 6)
                                db.record_order(
                                    buy_oid,
                                    sym,
                                    "BUY",
                                    avg_fill,
                                    exec_qty,
                                    "FILLED",
                                    fee_usdt=buy_fee,
                                    client_order_id=buy_cid,
                                    trade_group_id=trade_group_id,
                                    is_partial=False,
                                )
                                tp_price = avg_fill * (1.0 + eff_cfg["take_profit_pct"] / 100.0)

                                # Persist & protect newly purchased position FIRST so limit-TP failure never orphans it
                                pos = trailing.open_position(
                                    sym,
                                    avg_fill,
                                    exec_qty,
                                    tp_price,
                                    None,
                                    trailing_pct=eff_cfg["trailing_stop_pct"],
                                    initial_quantity=exec_qty,
                                    executed_grid_steps=[],
                                    realized_partial_pnl_usdt=0.0,
                                    trade_group_id=trade_group_id,
                                )
                                db.upsert_position(
                                    sym,
                                    avg_fill,
                                    exec_qty,
                                    avg_fill,
                                    pos.stop_price,
                                    tp_price,
                                    None,
                                    initial_quantity=exec_qty,
                                    executed_grid_steps=[],
                                    realized_partial_pnl_usdt=0.0,
                                    trade_group_id=trade_group_id,
                                )

                                if not eff_cfg["grid_take_profit_enabled"]:
                                    try:
                                        tp_cid = build_client_order_id("tp_", sym)
                                        tp_res = speed_engine.place_fast_limit_sell(
                                            sym, exec_qty, tp_price, new_client_order_id=tp_cid
                                        )
                                        tp_oid = int(tp_res.get("orderId") or 0) or None
                                        if tp_oid:
                                            pos.take_profit_order_id = tp_oid
                                            executor.register_order(
                                                tp_res, sym, "SELL", tp_price, exec_qty, client_order_id=tp_cid
                                            )
                                            db.upsert_position(
                                                sym,
                                                avg_fill,
                                                exec_qty,
                                                pos.highest_price,
                                                pos.stop_price,
                                                tp_price,
                                                tp_oid,
                                                initial_quantity=exec_qty,
                                                executed_grid_steps=[],
                                                realized_partial_pnl_usdt=0.0,
                                                trade_group_id=trade_group_id,
                                            )
                                    except Exception as tp_err:
                                        logger.warning(
                                            "Limit TP %s gagal dipasang (%s); posisi tetap dijaga trailing engine.",
                                            sym,
                                            tp_err,
                                        )

                                symbol_queue.mark_order_confirmed(sym, post_confirm_cooldown_sec)
                                await tg_bot.send_message(
                                    f"ENTRY {sym} qty={exec_qty} @ {avg_fill:.4f} | TP={tp_price:.4f} | CID={buy_cid}"
                                )
                    except Exception as sym_err:
                        classified = record_engine_error(sym_err)
                        if classified.severity == "TRANSIENT":
                            logger.warning("Transient symbol error %s [%s]: %s", sym, classified.code, sym_err)
                        else:
                            logger.error("Fatal symbol error %s [%s]: %s", sym, classified.code, sym_err)
                            if classified.should_alert_telegram:
                                await tg_bot.send_message(
                                    f"ALERT Engine {sym} [{classified.code}]: {classified.message}",
                                    dedupe_key=f"fatal:{sym}:{classified.code}",
                                    force=False,
                                )

                sync_hardening_state()
                sync_phase5_state()
                await asyncio.sleep(0.5)
            except asyncio.CancelledError:
                break
            except Exception as err:
                classified = record_engine_error(err)
                if classified.severity == "TRANSIENT":
                    logger.warning("Transient engine error [%s]: %s", classified.code, err)
                else:
                    logger.error("Fatal engine error [%s]: %s", classified.code, err)
                    if classified.should_alert_telegram:
                        await tg_bot.send_message(
                            f"ALERT Engine [{classified.code}]: {classified.message}",
                            dedupe_key=f"fatal:{classified.code}",
                            force=False,
                        )
                sync_hardening_state()
                await asyncio.sleep(2.0)

    trading_task = asyncio.create_task(trading_loop())
    tg_task = asyncio.create_task(tg_bot.poll_forever())
    user_stream_task = asyncio.create_task(user_stream.run_forever())

    uvicorn_cfg = uvicorn.Config(
        app=server_module.app,
        host=str(srv_cfg.get("host", "127.0.0.1")),
        port=int(srv_cfg.get("port", 8000)),
        log_level="warning",
    )
    try:
        await uvicorn.Server(uvicorn_cfg).serve()
    finally:
        tg_bot.stop()
        user_stream.stop()
        for task in (trading_task, tg_task, user_stream_task):
            task.cancel()
        with contextlib.suppress(Exception):
            await asyncio.gather(trading_task, tg_task, user_stream_task, return_exceptions=True)
        with contextlib.suppress(Exception):
            depth.stop()
        with contextlib.suppress(Exception):
            speed_engine.stop()
        with contextlib.suppress(Exception):
            db.close()
        with contextlib.suppress(Exception):
            instance_lock.release()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except InstanceLockError as lock_err:
        logger.error("Startup dibatalkan oleh single-instance lock: %s", lock_err)
        raise SystemExit(2)
