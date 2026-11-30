import csv
import io
import time
from datetime import datetime, timezone
from typing import Any, Dict, List
from core.trade_stats import aggregate_trade_legs


def _to_ms(ts_raw: Any) -> int:
    val = float(ts_raw)
    return int(val * 1000) if val < 1e12 else int(val)


def compute_performance_analytics(
    trades: List[Dict[str, Any]], initial_balance_usdt: float = 10000.0
) -> Dict[str, Any]:
    """Compute win rate, profit factor, expectancy, drawdown, equity curve, and per-symbol breakdown.

    Uses `core.trade_stats.aggregate_trade_legs` so Multi-Step Grid TP partial exits + final exit
    are rolled up into ONE logical closed trade.
    """
    ordered = sorted(trades, key=lambda t: float(t.get("timestamp", 0.0)))
    stats = aggregate_trade_legs(ordered)
    closed = stats["trades"]

    wins = 0
    losses = 0
    breakeven = 0
    gross_profit = 0.0
    gross_loss = 0.0
    net_pnl = 0.0
    total_fees = sum(float(t.get("fee_usdt") or 0.0) for t in ordered)
    streak = 0
    max_streak = 0
    best_trade = 0.0
    worst_trade = 0.0

    equity = float(initial_balance_usdt)
    peak_equity = equity
    max_dd_usdt = 0.0
    max_dd_pct = 0.0

    equity_curve = [
        {
            "timestamp": _to_ms(ordered[0].get("timestamp", time.time()))
            if ordered
            else int(time.time() * 1000),
            "equity": round(equity, 2),
            "pnl": 0.0,
        }
    ]

    sym_map: Dict[str, Dict[str, Any]] = {}
    for t in ordered:
        sym = str(t.get("symbol", "")).upper()
        entry = sym_map.setdefault(sym, {"trades": 0, "wins": 0, "net_pnl_usdt": 0.0, "fees_usdt": 0.0})
        entry["fees_usdt"] += float(t.get("fee_usdt") or 0.0)

    for t in closed:
        pnl = float(t["pnl_usdt"])
        net_pnl += pnl
        equity += pnl
        if equity > peak_equity:
            peak_equity = equity
        dd_usdt = max(0.0, peak_equity - equity)
        dd_pct = (dd_usdt / peak_equity) * 100.0 if peak_equity > 0 else 0.0
        if dd_usdt > max_dd_usdt:
            max_dd_usdt = dd_usdt
        if dd_pct > max_dd_pct:
            max_dd_pct = dd_pct

        if pnl > 1e-8:
            wins += 1
            gross_profit += pnl
            streak = 0
            if wins == 1 or pnl > best_trade:
                best_trade = pnl
        elif pnl < -1e-8:
            losses += 1
            gross_loss += abs(pnl)
            streak += 1
            if streak > max_streak:
                max_streak = streak
            if losses == 1 or pnl < worst_trade:
                worst_trade = pnl
        else:
            breakeven += 1
            streak = 0

        sym = str(t.get("symbol", "")).upper()
        entry = sym_map.setdefault(sym, {"trades": 0, "wins": 0, "net_pnl_usdt": 0.0, "fees_usdt": 0.0})
        entry["trades"] += 1
        if pnl > 1e-8:
            entry["wins"] += 1
        entry["net_pnl_usdt"] += pnl

        ts_ms = _to_ms(t.get("timestamp", time.time()))
        equity_curve.append({"timestamp": ts_ms, "equity": round(equity, 2), "pnl": round(pnl, 4)})

    closed_count = len(closed)
    win_rate = (wins / closed_count) * 100.0 if closed_count > 0 else 0.0
    profit_factor = (
        round(gross_profit / gross_loss, 2)
        if gross_loss > 0
        else (99.99 if gross_profit > 0 else None)
    )
    expectancy = (net_pnl / closed_count) if closed_count > 0 else 0.0

    by_symbol = [
        {
            "symbol": sym,
            "trades": v["trades"],
            "wins": v["wins"],
            "win_rate_pct": round((v["wins"] / v["trades"]) * 100.0, 1) if v["trades"] > 0 else 0.0,
            "net_pnl_usdt": round(v["net_pnl_usdt"], 4),
            "fees_usdt": round(v["fees_usdt"], 4),
        }
        for sym, v in sym_map.items()
        if v["trades"] > 0 or v["fees_usdt"] > 0
    ]
    by_symbol.sort(key=lambda r: r["net_pnl_usdt"], reverse=True)

    return {
        "total_trades": len(ordered),
        "closed_trades": closed_count,
        "raw_exit_legs": stats["raw_exit_legs"],
        "wins": wins,
        "losses": losses,
        "breakeven": breakeven,
        "win_rate_pct": round(win_rate, 1),
        "gross_profit_usdt": round(gross_profit, 4),
        "gross_loss_usdt": round(gross_loss, 4),
        "net_pnl_usdt": round(net_pnl, 4),
        "total_fees_usdt": round(total_fees, 4),
        "profit_factor": profit_factor,
        "expectancy_usdt": round(expectancy, 4),
        "avg_win_usdt": round(gross_profit / wins, 4) if wins > 0 else 0.0,
        "avg_loss_usdt": round(gross_loss / losses, 4) if losses > 0 else 0.0,
        "max_drawdown_usdt": round(max_dd_usdt, 4),
        "max_drawdown_pct": round(max_dd_pct, 2),
        "max_consecutive_losses": max_streak,
        "best_trade_usdt": round(best_trade, 4),
        "worst_trade_usdt": round(worst_trade, 4),
        "equity_curve": equity_curve,
        "by_symbol": by_symbol,
    }


def _safe_csv_cell(val: Any) -> str:
    raw = "" if val is None else str(val)
    stripped = raw.lstrip(" \t\r\n")
    if raw and (raw[0] in ("=", "+", "-", "@", "\t", "\r") or (stripped and stripped[0] in ("=", "+", "-", "@"))):
        return "'" + raw
    return raw


def trades_to_csv(trades: List[Dict[str, Any]]) -> str:
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(
        [
            "timestamp_iso",
            "order_id",
            "client_order_id",
            "symbol",
            "side",
            "price",
            "quantity",
            "fee_usdt",
            "pnl_usdt",
            "status",
            "transport",
        ]
    )
    for t in trades:
        ts_raw = float(t.get("timestamp", 0.0))
        ts_sec = ts_raw / 1000.0 if ts_raw > 1e12 else ts_raw
        iso = datetime.fromtimestamp(ts_sec, tz=timezone.utc).isoformat()
        writer.writerow(
            [
                iso,
                _safe_csv_cell(t.get("order_id")),
                _safe_csv_cell(t.get("client_order_id", "")),
                _safe_csv_cell(t.get("symbol")),
                _safe_csv_cell(t.get("side")),
                _safe_csv_cell(t.get("price")),
                _safe_csv_cell(t.get("quantity")),
                _safe_csv_cell(t.get("fee_usdt", 0.0)),
                _safe_csv_cell(t.get("pnl_usdt", "")),
                _safe_csv_cell(t.get("status")),
                _safe_csv_cell(t.get("transport", "WS_API")),
            ]
        )
    return buf.getvalue()
