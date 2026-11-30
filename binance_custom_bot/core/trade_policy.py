"""
Canonical single-source-of-truth exit policy shared by BOTH the Live Trailing Engine
and the Historical Backtester (anti-drift live <-> backtest parity).

Supports:
  - Breakeven Stop-Loss Lock (arms when unrealized gain >= breakeven_trigger_pct,
    locking stop floor to entry * (1 +/- breakeven_offset_pct) to cover round-trip fees)
  - Optional Trailing Activation Delay (trailing_activation_pct)
  - Optional Time-Stop (max_hold_minutes > 0)
  - Post-Entry Wick Guard (prevents wicks before entry fill on entry bar from tripping SL)
  - Side-aware LONG (Spot & Futures) and SHORT (Futures) evaluation
"""

from dataclasses import dataclass
from typing import Any, Dict, Optional


@dataclass
class TradePolicyConfig:
    take_profit_pct: float = 4.5
    trailing_stop_pct: float = 1.5
    breakeven_lock_enabled: bool = True
    breakeven_trigger_pct: float = 1.2
    breakeven_offset_pct: float = 0.25
    trailing_activation_pct: float = 0.0
    max_hold_minutes: float = 0.0


def compute_post_entry_wick_range(
    entry_price: float,
    bar_high: float,
    bar_low: float,
    bar_close: float,
    is_entry_bar: bool,
) -> Dict[str, Any]:
    """Clip entry-bar range to [min(entry, close), max(entry, close)] so pre-entry wicks never trigger SL."""
    if not is_entry_bar:
        return {
            "effective_high": float(bar_high),
            "effective_low": float(bar_low),
            "was_clipped": False,
        }
    eff_high = max(float(entry_price), float(bar_close))
    eff_low = min(float(entry_price), float(bar_close))
    return {
        "effective_high": eff_high,
        "effective_low": eff_low,
        "was_clipped": eff_high < float(bar_high) or eff_low > float(bar_low),
    }


def evaluate_position_exit_policy(
    *,
    entry_price: float,
    entry_time_sec: float,
    bar_time_sec: float,
    bar_open: float,
    bar_high: float,
    bar_low: float,
    bar_close: float,
    highest_price: float,
    policy: TradePolicyConfig,
    side: str = "LONG",
    lowest_price: Optional[float] = None,
    breakeven_locked: bool = False,
    take_profit_price: Optional[float] = None,
    is_entry_bar: bool = False,
    check_single_tp: bool = True,
) -> Dict[str, Any]:
    direction = side.strip().upper()
    if direction not in ("LONG", "SHORT"):
        direction = "LONG"

    entry = float(entry_price)
    tp_price = (
        float(take_profit_price)
        if take_profit_price is not None and float(take_profit_price) > 0
        else (
            entry * (1.0 + policy.take_profit_pct / 100.0)
            if direction == "LONG"
            else entry * (1.0 - policy.take_profit_pct / 100.0)
        )
    )

    wick = compute_post_entry_wick_range(
        entry_price=entry,
        bar_high=bar_high,
        bar_low=bar_low,
        bar_close=bar_close,
        is_entry_bar=is_entry_bar,
    )
    eff_high = wick["effective_high"]
    eff_low = wick["effective_low"]

    trail_frac = max(0.05, float(policy.trailing_stop_pct)) / 100.0
    act_frac = max(0.0, float(policy.trailing_activation_pct)) / 100.0
    be_trigger_frac = max(0.1, float(policy.breakeven_trigger_pct)) / 100.0
    be_offset_frac = max(0.0, float(policy.breakeven_offset_pct)) / 100.0

    highest = max(entry, float(highest_price or entry))
    lowest = min(entry, float(lowest_price) if lowest_price and float(lowest_price) > 0 else entry)
    be_locked = bool(breakeven_locked)

    def _compute_stop(hi: float, lo: float, locked: bool):
        if direction == "LONG":
            activated = act_frac <= 0.0 or hi >= entry * (1.0 + act_frac)
            anchor = hi if activated else entry
            trail_stop = anchor * (1.0 - trail_frac)
            if policy.breakeven_lock_enabled and locked:
                be_stop = entry * (1.0 + be_offset_frac)
                if be_stop >= trail_stop:
                    return be_stop, True
            return trail_stop, False
        else:
            activated = act_frac <= 0.0 or lo <= entry * (1.0 - act_frac)
            anchor = lo if activated else entry
            trail_stop = anchor * (1.0 + trail_frac)
            if policy.breakeven_lock_enabled and locked:
                be_stop = entry * (1.0 - be_offset_frac)
                if be_stop <= trail_stop:
                    return be_stop, True
            return trail_stop, False

    # 1. Evaluate prior protective floor before expanding bar watermarks (no lookahead)
    prior_stop, prior_is_be = _compute_stop(highest, lowest, be_locked)
    if direction == "LONG":
        if eff_low <= prior_stop:
            return {
                "new_highest_price": highest,
                "new_lowest_price": min(lowest, eff_low),
                "breakeven_locked": be_locked,
                "effective_stop_price": prior_stop,
                "take_profit_price": tp_price,
                "should_exit": True,
                "exit_reason": "BREAKEVEN_STOP" if prior_is_be else "TRAILING_STOP",
                "trigger_price": min(float(bar_open), prior_stop),
            }
        if check_single_tp and eff_high >= tp_price:
            return {
                "new_highest_price": max(highest, eff_high),
                "new_lowest_price": lowest,
                "breakeven_locked": be_locked,
                "effective_stop_price": prior_stop,
                "take_profit_price": tp_price,
                "should_exit": True,
                "exit_reason": "TAKE_PROFIT",
                "trigger_price": tp_price,
            }
    else:
        if eff_high >= prior_stop:
            return {
                "new_highest_price": max(highest, eff_high),
                "new_lowest_price": lowest,
                "breakeven_locked": be_locked,
                "effective_stop_price": prior_stop,
                "take_profit_price": tp_price,
                "should_exit": True,
                "exit_reason": "BREAKEVEN_STOP" if prior_is_be else "TRAILING_STOP",
                "trigger_price": max(float(bar_open), prior_stop),
            }
        if check_single_tp and eff_low <= tp_price:
            return {
                "new_highest_price": highest,
                "new_lowest_price": min(lowest, eff_low),
                "breakeven_locked": be_locked,
                "effective_stop_price": prior_stop,
                "take_profit_price": tp_price,
                "should_exit": True,
                "exit_reason": "TAKE_PROFIT",
                "trigger_price": tp_price,
            }

    # 2. Update watermarks & arm Breakeven Lock
    highest = max(highest, eff_high)
    lowest = min(lowest, eff_low)
    if policy.breakeven_lock_enabled and not be_locked:
        if direction == "LONG" and highest >= entry * (1.0 + be_trigger_frac):
            be_locked = True
        elif direction == "SHORT" and lowest <= entry * (1.0 - be_trigger_frac):
            be_locked = True

    # 3. Check updated stop floor against bar close
    updated_stop, updated_is_be = _compute_stop(highest, lowest, be_locked)
    if direction == "LONG" and float(bar_close) <= updated_stop:
        return {
            "new_highest_price": highest,
            "new_lowest_price": lowest,
            "breakeven_locked": be_locked,
            "effective_stop_price": updated_stop,
            "take_profit_price": tp_price,
            "should_exit": True,
            "exit_reason": "BREAKEVEN_STOP" if updated_is_be else "TRAILING_STOP",
            "trigger_price": float(bar_close),
        }
    if direction == "SHORT" and float(bar_close) >= updated_stop:
        return {
            "new_highest_price": highest,
            "new_lowest_price": lowest,
            "breakeven_locked": be_locked,
            "effective_stop_price": updated_stop,
            "take_profit_price": tp_price,
            "should_exit": True,
            "exit_reason": "BREAKEVEN_STOP" if updated_is_be else "TRAILING_STOP",
            "trigger_price": float(bar_close),
        }

    # 4. Time-Stop check
    max_hold_min = float(policy.max_hold_minutes or 0.0)
    if max_hold_min > 0.0 and (float(bar_time_sec) - float(entry_time_sec)) >= max_hold_min * 60.0:
        return {
            "new_highest_price": highest,
            "new_lowest_price": lowest,
            "breakeven_locked": be_locked,
            "effective_stop_price": updated_stop,
            "take_profit_price": tp_price,
            "should_exit": True,
            "exit_reason": "TIME_STOP",
            "trigger_price": float(bar_close),
        }

    return {
        "new_highest_price": highest,
        "new_lowest_price": lowest,
        "breakeven_locked": be_locked,
        "effective_stop_price": updated_stop,
        "take_profit_price": tp_price,
        "should_exit": False,
        "exit_reason": None,
        "trigger_price": None,
    }
