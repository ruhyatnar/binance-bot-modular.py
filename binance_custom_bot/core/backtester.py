from typing import Any, Dict, List, Optional
from core.analytics import compute_performance_analytics
from core.protections import ProtectionManager, ProtectionsConfig
from core.trade_policy import TradePolicyConfig, evaluate_position_exit_policy
from strategy.indicators import compute_indicators_from_candles, evaluate_strategy_signal


def run_backtest(
    candles: List[Dict[str, float]],
    symbol: str,
    interval: str = "5m",
    preset: str = "VOLATILITY_BREAKOUT",
    initial_capital_usdt: float = 10000.0,
    quote_order_usdt: float = 150.0,
    take_profit_pct: float = 4.5,
    trailing_stop_pct: float = 1.5,
    gain_threshold_pct: float = 2.5,
    max_rsi_entry: float = 78.0,
    fee_rate_pct: float = 0.1,
    slippage_bps: float = 5.0,
    enable_protections: bool = True,
    protections_config: Optional[ProtectionsConfig] = None,
    breakeven_lock_enabled: bool = False,
    breakeven_trigger_pct: float = 1.2,
    breakeven_offset_pct: float = 0.25,
    max_hold_minutes: float = 0.0,
) -> Dict[str, Any]:
    """
    Deterministic candle-by-candle historical backtest engine with preset strategies,
    intrabar TP/Trailing SL checks, slippage/fee modeling, and ProtectionManager guards.
    """
    ordered = sorted(candles, key=lambda c: c["time"])
    sym = symbol.upper()
    slippage_frac = max(0.0, float(slippage_bps)) / 10000.0
    fee_frac = max(0.0, float(fee_rate_pct)) / 100.0

    cash = float(initial_capital_usdt)
    peak_equity = cash
    protection_triggers = 0
    prot_cfg = protections_config or ProtectionsConfig()
    if not enable_protections:
        prot_cfg = ProtectionsConfig(
            cooldown_enabled=False,
            stoploss_guard_enabled=False,
            max_drawdown_enabled=False,
        )
    protections = ProtectionManager(prot_cfg)

    policy = TradePolicyConfig(
        take_profit_pct=take_profit_pct,
        trailing_stop_pct=trailing_stop_pct,
        breakeven_lock_enabled=bool(breakeven_lock_enabled),
        breakeven_trigger_pct=float(breakeven_trigger_pct),
        breakeven_offset_pct=float(breakeven_offset_pct),
        max_hold_minutes=float(max_hold_minutes),
    )

    open_pos: Optional[Dict[str, Any]] = None
    trades: List[Dict[str, Any]] = []
    audit_records: List[Dict[str, Any]] = []
    trade_seq = 1
    warmup = min(26, max(5, len(ordered) // 4))

    for i in range(warmup, len(ordered)):
        window = ordered[max(0, i - 60) : i + 1]
        bar = ordered[i]
        raw_bar_ts = float(bar["time"])
        bar_ts = raw_bar_ts / 1000.0 if raw_bar_ts > 1e12 else raw_bar_ts

        if open_pos is not None:
            policy_eval = evaluate_position_exit_policy(
                side="LONG",
                entry_price=open_pos["entry_price"],
                entry_time_sec=open_pos["entry_time"],
                bar_time_sec=bar_ts,
                bar_open=float(bar["open"]),
                bar_high=float(bar["high"]),
                bar_low=float(bar["low"]),
                bar_close=float(bar["close"]),
                highest_price=open_pos["highest_price"],
                breakeven_locked=bool(open_pos.get("breakeven_locked", False)),
                take_profit_price=open_pos["take_profit_price"],
                policy=policy,
                is_entry_bar=(i == open_pos.get("entry_bar_index")),
                check_single_tp=True,
            )
            open_pos["highest_price"] = float(policy_eval["new_highest_price"])
            open_pos["breakeven_locked"] = bool(policy_eval["breakeven_locked"])

            exit_reason = policy_eval["exit_reason"]
            raw_exit = float(bar["close"])

            if exit_reason in ("TRAILING_STOP", "BREAKEVEN_STOP"):
                trig = float(policy_eval["trigger_price"] or policy_eval["effective_stop_price"])
                raw_exit = trig * (1.0 - slippage_frac)
            elif exit_reason == "TAKE_PROFIT":
                trig = float(policy_eval["trigger_price"] or open_pos["take_profit_price"])
                raw_exit = trig * (1.0 - slippage_frac * 0.25)
            elif exit_reason == "TIME_STOP":
                trig = float(policy_eval["trigger_price"] or bar["close"])
                raw_exit = trig * (1.0 - slippage_frac)
            elif i == len(ordered) - 1:
                exit_reason = "END_OF_DATA"
                raw_exit = float(bar["close"]) * (1.0 - slippage_frac)

            if exit_reason:
                gross_exit = raw_exit * open_pos["quantity"]
                exit_fee = gross_exit * fee_frac
                net_proceeds = gross_exit - exit_fee
                entry_cost = open_pos["entry_price"] * open_pos["quantity"] + open_pos["entry_fee"]
                pnl_usdt = net_proceeds - entry_cost
                pnl_pct = (pnl_usdt / entry_cost) * 100.0 if entry_cost > 0 else 0.0

                cash += net_proceeds
                if cash > peak_equity:
                    peak_equity = cash
                dd_pct = ((peak_equity - cash) / peak_equity) * 100.0 if peak_equity > 0 else 0.0

                rec = {
                    "id": trade_seq,
                    "symbol": sym,
                    "entry_time": int(open_pos["entry_time"] * 1000),
                    "exit_time": int(bar_ts * 1000),
                    "entry_price": round(open_pos["entry_price"], 6),
                    "exit_price": round(raw_exit, 6),
                    "quantity": round(open_pos["quantity"], 6),
                    "fee_usdt": round(open_pos["entry_fee"] + exit_fee, 4),
                    "pnl_usdt": round(pnl_usdt, 4),
                    "pnl_pct": round(pnl_pct, 2),
                    "exit_reason": exit_reason,
                    "entry_reason": open_pos["entry_reason"],
                }
                trades.append(rec)
                audit_records.append(
                    {
                        "order_id": trade_seq * 2,
                        "symbol": sym,
                        "side": "SELL",
                        "price": rec["exit_price"],
                        "quantity": rec["quantity"],
                        "fee_usdt": round(exit_fee, 4),
                        "pnl_usdt": rec["pnl_usdt"],
                        "status": exit_reason,
                        "transport": "BACKTEST",
                        "timestamp": bar_ts,
                    }
                )
                triggered_locks = protections.on_trade_closed(
                    sym,
                    pnl_usdt,
                    (exit_reason in ("TRAILING_STOP", "BREAKEVEN_STOP", "TIME_STOP") and pnl_usdt < 0),
                    dd_pct,
                    now=bar_ts,
                )
                protection_triggers += len(triggered_locks)
                trade_seq += 1
                open_pos = None
                continue

        if open_pos is None and i < len(ordered) - 1:
            locked, _ = protections.is_locked(sym, now=bar_ts)
            if locked:
                continue
            order_quote = min(quote_order_usdt, cash * 0.99)
            if order_quote < 10.0:
                continue

            ind = compute_indicators_from_candles(window)
            lookback = ordered[max(0, i - 5)]
            recent_gain = (
                ((float(bar["close"]) - float(lookback["close"])) / float(lookback["close"])) * 100.0
                if float(lookback["close"]) > 0
                else 0.0
            )
            triggered, reason = evaluate_strategy_signal(
                preset=preset,
                candles=window,
                indicators=ind,
                recent_gain_pct=recent_gain,
                gain_threshold_pct=gain_threshold_pct,
                max_rsi_entry=max_rsi_entry,
            )
            if triggered:
                fill_price = float(bar["close"]) * (1.0 + slippage_frac)
                entry_fee = order_quote * fee_frac
                qty = max(0.0, order_quote - entry_fee) / fill_price if fill_price > 0 else 0.0
                if qty <= 0:
                    continue
                cash -= order_quote
                open_pos = {
                    "entry_time": bar_ts,
                    "entry_bar_index": i,
                    "entry_price": fill_price,
                    "quantity": qty,
                    "entry_fee": entry_fee,
                    "highest_price": fill_price,
                    "breakeven_locked": False,
                    "take_profit_price": fill_price * (1.0 + take_profit_pct / 100.0),
                    "entry_reason": reason,
                }
                audit_records.append(
                    {
                        "order_id": trade_seq * 2 - 1,
                        "symbol": sym,
                        "side": "BUY",
                        "price": round(fill_price, 6),
                        "quantity": round(qty, 6),
                        "fee_usdt": round(entry_fee, 4),
                        "pnl_usdt": None,
                        "status": "FILLED",
                        "transport": "BACKTEST",
                        "timestamp": bar_ts,
                    }
                )

    perf = compute_performance_analytics(audit_records, initial_capital_usdt)
    final_eq = round(cash, 2)
    ret_pct = round(((final_eq - initial_capital_usdt) / initial_capital_usdt) * 100.0, 2) if initial_capital_usdt > 0 else 0.0

    return {
        "symbol": sym,
        "interval": interval,
        "preset": preset,
        "candle_count": len(ordered),
        "initial_capital_usdt": initial_capital_usdt,
        "final_equity_usdt": final_eq,
        "total_return_pct": ret_pct,
        "performance": perf,
        "trades": trades,
        "protection_triggers": protection_triggers,
    }


ALL_PRESETS = ("VOLATILITY_BREAKOUT", "EMA_MACD_TREND", "BB_MEAN_REVERSION")


def run_backtest_comparison(
    candles: List[Dict[str, float]],
    symbol: str,
    interval: str = "5m",
    initial_capital_usdt: float = 10000.0,
    quote_order_usdt: float = 150.0,
    take_profit_pct: float = 4.5,
    trailing_stop_pct: float = 1.5,
    gain_threshold_pct: float = 2.5,
    max_rsi_entry: float = 78.0,
    fee_rate_pct: float = 0.1,
    slippage_bps: float = 5.0,
    enable_protections: bool = True,
    protections_config: Optional[ProtectionsConfig] = None,
    breakeven_lock_enabled: bool = False,
    breakeven_trigger_pct: float = 1.2,
    breakeven_offset_pct: float = 0.25,
    max_hold_minutes: float = 0.0,
) -> Dict[str, Any]:
    """Run all 3 strategy presets deterministically on the same klines and rank them."""
    rows: List[Dict[str, Any]] = []
    for preset in ALL_PRESETS:
        res = run_backtest(
            candles=candles,
            symbol=symbol,
            interval=interval,
            preset=preset,
            initial_capital_usdt=initial_capital_usdt,
            quote_order_usdt=quote_order_usdt,
            take_profit_pct=take_profit_pct,
            trailing_stop_pct=trailing_stop_pct,
            gain_threshold_pct=gain_threshold_pct,
            max_rsi_entry=max_rsi_entry,
            fee_rate_pct=fee_rate_pct,
            slippage_bps=slippage_bps,
            enable_protections=enable_protections,
            protections_config=protections_config,
            breakeven_lock_enabled=breakeven_lock_enabled,
            breakeven_trigger_pct=breakeven_trigger_pct,
            breakeven_offset_pct=breakeven_offset_pct,
            max_hold_minutes=max_hold_minutes,
        )
        perf = res["performance"]
        rows.append(
            {
                "preset": preset,
                "total_return_pct": res["total_return_pct"],
                "final_equity_usdt": res["final_equity_usdt"],
                "trades": len(res["trades"]),
                "win_rate_pct": perf["win_rate_pct"],
                "profit_factor": perf["profit_factor"],
                "expectancy_usdt": perf["expectancy_usdt"],
                "max_drawdown_pct": perf["max_drawdown_pct"],
                "protection_triggers": res["protection_triggers"],
            }
        )

    rows.sort(
        key=lambda r: (
            -float(r["total_return_pct"]),
            -float(r["profit_factor"] or 0.0),
            float(r["max_drawdown_pct"]),
        )
    )
    return {
        "symbol": symbol.upper(),
        "interval": interval,
        "candle_count": len(candles),
        "best_preset": rows[0]["preset"] if rows else "VOLATILITY_BREAKOUT",
        "rows": rows,
    }
