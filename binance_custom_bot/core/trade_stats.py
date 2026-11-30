"""
Single source of truth for exit identification and partial-leg aggregation into
logical closed trades.

Every reader (analytics, Telegram /profit, soak reports, unit tests) MUST derive
closed-trade counts, win/loss splits, and Net PnL through this module so:
  1. Multi-Step Grid TP partial exits + final exit count as ONE logical trade
     rather than inflating trade count and skewing win rate.
  2. Exit detection is side-agnostic when `exit_reason` is populated (future-proof
     for USDⓈ-M Futures SHORT exits where the closing order is side='BUY'), while
     staying backward-compatible with legacy Spot rows (`side='SELL'` + `pnl_usdt`).
"""

import re
import sqlite3
from typing import Any, Dict, List, Tuple

PARTIAL_STATUS_RE = re.compile(r"^GRID_TP_STEP_\d+$", re.IGNORECASE)
EXIT_STATUS_RE = re.compile(
    r"^(TAKE_PROFIT|GRID_TP|TRAILING_STOP|FORCE_SELL|PANIC_EXIT|STOP_LOSS|TIME_STOP|DAY_END)",
    re.IGNORECASE,
)
BREAKEVEN_EPSILON = 1e-8

# Canonical SQLite exit predicate (side-agnostic when exit_reason is present)
EXIT_PREDICATE = (
    "((exit_reason IS NOT NULL AND TRIM(exit_reason) != '' AND pnl_usdt IS NOT NULL) "
    "OR (UPPER(side) = 'SELL' AND pnl_usdt IS NOT NULL))"
)
LEGACY_EXIT_PREDICATE = "(UPPER(side) = 'SELL' AND pnl_usdt IS NOT NULL)"


def has_trade_stats_columns(conn: sqlite3.Connection) -> bool:
    """Return True if trade_audit has been migrated with trade_group_id / exit_reason / is_partial."""
    try:
        cols = {row[1] for row in conn.execute("PRAGMA table_info(trade_audit)").fetchall()}
        return {"trade_group_id", "exit_reason", "is_partial"}.issubset(cols)
    except Exception:
        return False


def is_exit_row(row: Dict[str, Any]) -> bool:
    pnl = row.get("pnl_usdt")
    if pnl is None:
        return False
    try:
        float(pnl)
    except (TypeError, ValueError):
        return False
    exit_reason = str(row.get("exit_reason") or "").strip()
    if exit_reason:
        return True
    status = str(row.get("status") or "").strip()
    if EXIT_STATUS_RE.match(status):
        return True
    return str(row.get("side") or "").upper() == "SELL"


def is_partial_leg(row: Dict[str, Any]) -> bool:
    raw = row.get("is_partial")
    if raw is not None:
        return bool(int(raw)) if isinstance(raw, (int, float)) else bool(raw)
    status = str(row.get("status") or "").strip()
    return bool(PARTIAL_STATUS_RE.match(status))


def aggregate_trade_legs(trades: List[Dict[str, Any]]) -> Dict[str, Any]:
    """
    Roll up partial exit legs into single logical closed trades.
    Returns:
      {
        closed_trades, raw_exit_legs, wins, losses, breakeven,
        gross_profit_usdt, gross_loss_usdt, net_pnl_usdt, trades: [...]
      }
    """
    ordered = sorted(trades, key=lambda t: float(t.get("timestamp", 0.0)))
    exit_rows = [t for t in ordered if is_exit_row(t)]

    explicit_groups: Dict[str, List[Dict[str, Any]]] = {}
    legacy_pending: Dict[str, List[Dict[str, Any]]] = {}
    logical_groups: List[Tuple[str, List[Dict[str, Any]], bool]] = []

    for row in exit_rows:
        gid = str(row.get("trade_group_id") or "").strip()
        if gid:
            if gid not in explicit_groups:
                explicit_groups[gid] = []
                logical_groups.append((gid, explicit_groups[gid], False))
            explicit_groups[gid].append(row)
            continue

        sym = str(row.get("symbol") or "").upper()
        if is_partial_leg(row):
            legacy_pending.setdefault(sym, []).append(row)
        else:
            pending = legacy_pending.pop(sym, [])
            legs = pending + [row]
            oid = row.get("order_id") or row.get("id") or 0
            ts = row.get("timestamp") or 0
            logical_groups.append((f"legacy:{sym}:{oid}:{ts}", legs, True))

    completed_trades: List[Dict[str, Any]] = []
    for gid, legs, legacy_complete in logical_groups:
        is_complete = legacy_complete if gid.startswith("legacy:") else any(not is_partial_leg(l) for l in legs)
        if not is_complete or not legs:
            continue
        sorted_legs = sorted(legs, key=lambda l: float(l.get("timestamp", 0.0)))
        last_leg = sorted_legs[-1]
        total_qty = 0.0
        weighted_notional = 0.0
        total_fee = 0.0
        net_pnl = 0.0
        for leg in sorted_legs:
            qty = max(0.0, float(leg.get("quantity") or 0.0))
            price = max(0.0, float(leg.get("price") or 0.0))
            total_qty += qty
            weighted_notional += qty * price
            total_fee += float(leg.get("fee_usdt") or 0.0)
            net_pnl += float(leg.get("pnl_usdt") or 0.0)

        weighted_price = (weighted_notional / total_qty) if total_qty > 0 else float(last_leg.get("price") or 0.0)
        reason = str(last_leg.get("exit_reason") or "").strip() or str(last_leg.get("status") or "")
        completed_trades.append(
            {
                "group_id": gid,
                "symbol": str(last_leg.get("symbol") or "").upper(),
                "exit_side": str(last_leg.get("side") or "SELL").upper(),
                "timestamp": float(last_leg.get("timestamp") or 0.0),
                "weighted_exit_price": round(weighted_price, 8),
                "total_exit_qty": round(total_qty, 8),
                "total_fee_usdt": round(total_fee, 6),
                "pnl_usdt": round(net_pnl, 6),
                "leg_count": len(sorted_legs),
                "exit_reason": reason,
            }
        )

    completed_trades.sort(key=lambda t: float(t["timestamp"]))

    wins = 0
    losses = 0
    breakeven = 0
    gross_profit = 0.0
    gross_loss = 0.0
    net_total = 0.0

    for tr in completed_trades:
        pnl = float(tr["pnl_usdt"])
        net_total += pnl
        if pnl > BREAKEVEN_EPSILON:
            wins += 1
            gross_profit += pnl
        elif pnl < -BREAKEVEN_EPSILON:
            losses += 1
            gross_loss += abs(pnl)
        else:
            breakeven += 1

    return {
        "closed_trades": len(completed_trades),
        "raw_exit_legs": len(exit_rows),
        "wins": wins,
        "losses": losses,
        "breakeven": breakeven,
        "gross_profit_usdt": round(gross_profit, 6),
        "gross_loss_usdt": round(gross_loss, 6),
        "net_pnl_usdt": round(net_total, 6),
        "trades": completed_trades,
    }


def query_trade_stats_summary(conn: sqlite3.Connection) -> Dict[str, Any]:
    """Read trade_audit rows directly from SQLite and return canonical aggregated totals."""
    cur = conn.execute("SELECT * FROM trade_audit ORDER BY timestamp ASC")
    cols = [d[0] for d in cur.description] if cur.description else []
    rows = [dict(zip(cols, r)) for r in cur.fetchall()]
    return aggregate_trade_legs(rows)
