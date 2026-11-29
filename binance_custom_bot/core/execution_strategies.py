import math
import re
import time
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Tuple


def _round_target_price(val: float) -> float:
    return round(val, 6 if abs(val) >= 0.1 else 8)

SYMBOL_REGEX = re.compile(r"^[A-Z0-9]{2,12}USDT$")

DEFAULT_GRID_SELL_STEPS: List[Dict[str, Any]] = [
    {"step_index": 1, "target_gain_pct": 2.0, "sell_share_pct": 35.0},
    {"step_index": 2, "target_gain_pct": 3.5, "sell_share_pct": 35.0},
    {"step_index": 3, "target_gain_pct": 5.5, "sell_share_pct": 30.0},
]


@dataclass
class TrailingBuyWatch:
    symbol: str
    trigger_price: float
    current_price: float
    lowest_price: float
    rebound_pct: float
    rebound_target_price: float
    reason: str
    armed_at: float
    expires_at: float

    def to_dict(self) -> Dict[str, Any]:
        return {
            "symbol": self.symbol,
            "trigger_price": self.trigger_price,
            "current_price": self.current_price,
            "lowest_price": self.lowest_price,
            "rebound_pct": self.rebound_pct,
            "rebound_target_price": self.rebound_target_price,
            "reason": self.reason,
            "armed_at": self.armed_at,
            "expires_at": self.expires_at,
        }


class TrailingBuyTracker:
    """
    Trailing Buy state machine (dip-chasing entry confirmation).
    Arms when a strategy signal fires, tracks the lowest local trough, and confirms
    entry only when price rebounds >= rebound_pct from the local low before timeout or spike abort.
    """

    def __init__(self) -> None:
        self._watches: Dict[str, TrailingBuyWatch] = {}

    def arm(
        self,
        symbol: str,
        trigger_price: float,
        reason: str,
        rebound_pct: float,
        timeout_sec: float,
        now_sec: Optional[float] = None,
    ) -> Dict[str, Any]:
        sym = symbol.strip().upper()
        now = time.time() if now_sec is None else float(now_sec)
        reb = max(0.1, min(5.0, float(rebound_pct)))
        timeout = max(10.0, min(900.0, float(timeout_sec)))
        existing = self._watches.get(sym)

        if existing and existing.expires_at > now:
            lowest = min(existing.lowest_price, float(trigger_price))
            existing.current_price = float(trigger_price)
            existing.lowest_price = lowest
            existing.rebound_pct = reb
            existing.rebound_target_price = _round_target_price(lowest * (1.0 + reb / 100.0))
            return existing.to_dict()

        watch = TrailingBuyWatch(
            symbol=sym,
            trigger_price=float(trigger_price),
            current_price=float(trigger_price),
            lowest_price=float(trigger_price),
            rebound_pct=reb,
            rebound_target_price=_round_target_price(float(trigger_price) * (1.0 + reb / 100.0)),
            reason=str(reason),
            armed_at=now,
            expires_at=now + timeout,
        )
        self._watches[sym] = watch
        return watch.to_dict()

    def evaluate_tick(
        self, symbol: str, current_price: float, now_sec: Optional[float] = None
    ) -> Dict[str, Any]:
        sym = symbol.strip().upper()
        now = time.time() if now_sec is None else float(now_sec)
        watch = self._watches.get(sym)
        if not watch or not math.isfinite(current_price) or current_price <= 0:
            return {"action": "NONE"}

        if now >= watch.expires_at:
            self._watches.pop(sym, None)
            return {"action": "EXPIRED", "watch": watch.to_dict(), "reason": "TIMEOUT"}

        price = float(current_price)
        if price < watch.lowest_price:
            watch.lowest_price = price
            watch.rebound_target_price = _round_target_price(price * (1.0 + watch.rebound_pct / 100.0))
        watch.current_price = price

        max_chase_pct = max(1.5, watch.rebound_pct * 3.0)
        if price > watch.trigger_price * (1.0 + max_chase_pct / 100.0):
            self._watches.pop(sym, None)
            return {"action": "EXPIRED", "watch": watch.to_dict(), "reason": "MAX_CHASE_EXCEEDED"}

        if price >= watch.rebound_target_price:
            self._watches.pop(sym, None)
            return {"action": "TRIGGER_BUY", "watch": watch.to_dict(), "reason": "REBOUND_CONFIRMED"}

        return {"action": "WAIT", "watch": watch.to_dict()}

    def is_armed(self, symbol: str, now_sec: Optional[float] = None) -> bool:
        sym = symbol.strip().upper()
        now = time.time() if now_sec is None else float(now_sec)
        watch = self._watches.get(sym)
        if not watch:
            return False
        if now >= watch.expires_at:
            self._watches.pop(sym, None)
            return False
        return True

    def cancel(self, symbol: str) -> bool:
        return self._watches.pop(symbol.strip().upper(), None) is not None

    def clear_all(self) -> None:
        self._watches.clear()

    def list_watches(self, now_sec: Optional[float] = None) -> List[Dict[str, Any]]:
        now = time.time() if now_sec is None else float(now_sec)
        out: List[Dict[str, Any]] = []
        for sym, watch in list(self._watches.items()):
            if now >= watch.expires_at:
                self._watches.pop(sym, None)
            else:
                out.append(watch.to_dict())
        out.sort(key=lambda w: w["armed_at"])
        return out


def evaluate_grid_take_profit(
    entry_price: float,
    current_price: float,
    initial_quantity: float,
    remaining_quantity: float,
    executed_steps: List[int],
    steps: List[Dict[str, Any]],
    fee_rate_pct: float = 0.1,
    min_notional_usdt: float = 5.0,
) -> Dict[str, Any]:
    """
    Evaluates multi-step Grid Take-Profit partial exit levels.
    Guarantees each step triggers at most once and merges dust remainders below
    min_notional * 1.1 into a final full exit.
    """
    min_notional = max(5.0, float(min_notional_usdt))
    if entry_price <= 0 or current_price <= 0 or remaining_quantity <= 0 or not steps:
        return {
            "should_sell": False,
            "step_index": None,
            "target_gain_pct": None,
            "sell_quantity": 0.0,
            "is_final_exit": False,
            "net_gain_pct": 0.0,
        }

    net_gain_pct = ((current_price - entry_price) / entry_price) * 100.0 - float(fee_rate_pct) * 2.0
    done = {int(s) for s in executed_steps}
    sorted_steps = sorted(steps, key=lambda s: float(s.get("target_gain_pct", 0.0)))
    pending = [s for s in sorted_steps if int(s.get("step_index", 0)) not in done]

    if not pending:
        return {
            "should_sell": False,
            "step_index": None,
            "target_gain_pct": None,
            "sell_quantity": 0.0,
            "is_final_exit": False,
            "net_gain_pct": net_gain_pct,
        }

    next_step = pending[0]
    target_gain = float(next_step.get("target_gain_pct", 0.0))
    if net_gain_pct < target_gain:
        return {
            "should_sell": False,
            "step_index": None,
            "target_gain_pct": target_gain,
            "sell_quantity": 0.0,
            "is_final_exit": False,
            "net_gain_pct": net_gain_pct,
        }

    is_last_step = len(pending) == 1
    base_qty = initial_quantity if initial_quantity > 0 else remaining_quantity
    share_pct = float(next_step.get("sell_share_pct", 100.0))
    sell_qty = remaining_quantity if is_last_step else min(remaining_quantity, base_qty * (share_pct / 100.0))

    # Ensure partial sell slice itself satisfies Binance MIN_NOTIONAL
    if not is_last_step and (sell_qty * current_price) < min_notional:
        if (remaining_quantity * current_price) >= min_notional:
            sell_qty = min(remaining_quantity, (min_notional * 1.02) / current_price)
        else:
            return {
                "should_sell": False,
                "step_index": None,
                "target_gain_pct": target_gain,
                "sell_quantity": 0.0,
                "is_final_exit": False,
                "net_gain_pct": net_gain_pct,
            }

    leftover_qty = max(0.0, remaining_quantity - sell_qty)
    leftover_notional = leftover_qty * current_price
    is_final_exit = is_last_step or leftover_qty <= 0 or leftover_notional < (min_notional * 1.1)
    if is_final_exit:
        sell_qty = remaining_quantity

    return {
        "should_sell": sell_qty > 0 and (sell_qty * current_price) >= min_notional,
        "step_index": int(next_step.get("step_index", 1)),
        "target_gain_pct": target_gain,
        "sell_quantity": sell_qty,
        "is_final_exit": is_final_exit,
        "net_gain_pct": net_gain_pct,
    }


def _normalize_override(raw: Dict[str, Any]) -> Dict[str, Any]:
    """Accept both snake_case (config.yaml) and camelCase (REST API) override keys."""
    mapping = {
        "quoteOrderUsdt": "quote_order_usdt",
        "takeProfitPct": "take_profit_pct",
        "trailingStopPct": "trailing_stop_pct",
        "gainThresholdPct": "gain_threshold_pct",
        "maxRsiEntry": "max_rsi_entry",
        "trailingBuyEnabled": "trailing_buy_enabled",
        "trailingBuyReboundPct": "trailing_buy_rebound_pct",
        "gridTakeProfitEnabled": "grid_take_profit_enabled",
    }
    normalized: Dict[str, Any] = {}
    for k, v in (raw or {}).items():
        if v is None:
            continue
        target_key = mapping.get(k, k)
        normalized[target_key] = v
    return normalized


def resolve_effective_symbol_config(global_cfg: Dict[str, Any], symbol: str) -> Dict[str, Any]:
    """
    Resolves effective execution parameters for a symbol by overlaying symbol_overrides[SYMBOL]
    on top of global config values (supporting nested config.yaml structure).
    """
    sym = symbol.strip().upper()
    strat = global_cfg.get("strategy", global_cfg)
    risk = global_cfg.get("risk_guardrails", global_cfg)
    tb = strat.get("trailing_buy", {}) if isinstance(strat.get("trailing_buy"), dict) else {}
    gtp = strat.get("grid_take_profit", {}) if isinstance(strat.get("grid_take_profit"), dict) else {}
    overrides = global_cfg.get("symbol_overrides")
    if overrides is None:
        overrides = strat.get("symbol_overrides", {})
    raw_ov = overrides.get(sym, {}) if isinstance(overrides, dict) else {}
    ov = _normalize_override(raw_ov)

    return {
        "quote_order_usdt": float(ov.get("quote_order_usdt", strat.get("quote_order_usdt", 100.0))),
        "take_profit_pct": float(ov.get("take_profit_pct", strat.get("take_profit_pct", 4.5))),
        "trailing_stop_pct": float(ov.get("trailing_stop_pct", strat.get("trailing_stop_pct", 1.5))),
        "gain_threshold_pct": float(ov.get("gain_threshold_pct", strat.get("gain_threshold_pct", 2.5))),
        "max_rsi_entry": float(ov.get("max_rsi_entry", risk.get("max_rsi_entry", 78.0))),
        "trailing_buy_enabled": bool(
            ov.get(
                "trailing_buy_enabled",
                tb.get("enabled", strat.get("trailing_buy_enabled", False)),
            )
        ),
        "trailing_buy_rebound_pct": float(
            ov.get(
                "trailing_buy_rebound_pct",
                tb.get("rebound_pct", strat.get("trailing_buy_rebound_pct", 0.35)),
            )
        ),
        "trailing_buy_timeout_sec": int(
            tb.get("timeout_seconds", strat.get("trailing_buy_timeout_sec", 120))
        ),
        "grid_take_profit_enabled": bool(
            ov.get(
                "grid_take_profit_enabled",
                gtp.get("enabled", strat.get("grid_take_profit_enabled", False)),
            )
        ),
        "grid_sell_steps": list(gtp.get("steps", strat.get("grid_sell_steps", DEFAULT_GRID_SELL_STEPS))),
    }


def validate_grid_sell_steps(steps: Any) -> List[Dict[str, str]]:
    issues: List[Dict[str, str]] = []
    if not isinstance(steps, list) or len(steps) < 1 or len(steps) > 5:
        issues.append(
            {
                "field": "strategy.grid_take_profit.steps",
                "message": "Multi-Step Take-Profit harus memiliki antara 1 hingga 5 level.",
            }
        )
        return issues

    total_share = 0.0
    prev_gain = 0.0
    seen_indices = set()
    for idx, step in enumerate(steps):
        if not isinstance(step, dict):
            issues.append(
                {
                    "field": f"strategy.grid_take_profit.steps[{idx}]",
                    "message": f"Level #{idx + 1} harus berupa objek valid.",
                }
            )
            continue
        raw_step_idx = step.get("step_index", step.get("stepIndex", idx + 1))
        if isinstance(raw_step_idx, bool):
            issues.append(
                {
                    "field": f"strategy.grid_take_profit.steps[{idx}].step_index",
                    "message": f"Indeks level #{idx + 1} harus berupa bilangan bulat positif.",
                }
            )
        else:
            try:
                step_idx_val = int(raw_step_idx)
                if step_idx_val <= 0 or step_idx_val in seen_indices:
                    issues.append(
                        {
                            "field": f"strategy.grid_take_profit.steps[{idx}].step_index",
                            "message": f"Indeks level #{idx + 1} ({step_idx_val}) harus unik dan positif.",
                        }
                    )
                else:
                    seen_indices.add(step_idx_val)
            except (TypeError, ValueError):
                issues.append(
                    {
                        "field": f"strategy.grid_take_profit.steps[{idx}].step_index",
                        "message": f"Indeks level #{idx + 1} harus berupa bilangan bulat positif.",
                    }
                )
        raw_gain = step.get("target_gain_pct", step.get("targetGainPct"))
        raw_share = step.get("sell_share_pct", step.get("sellSharePct"))
        try:
            gain = -1.0 if isinstance(raw_gain, bool) else float(raw_gain)
            if not math.isfinite(gain):
                gain = -1.0
        except (TypeError, ValueError):
            gain = -1.0
        try:
            share = -1.0 if isinstance(raw_share, bool) else float(raw_share)
            if not math.isfinite(share):
                share = -1.0
        except (TypeError, ValueError):
            share = -1.0

        if gain < 0.3 or gain > 100.0:
            issues.append(
                {
                    "field": f"strategy.grid_take_profit.steps[{idx}].target_gain_pct",
                    "message": f"Target profit level #{idx + 1} harus antara 0.3% hingga 100%.",
                }
            )
        elif gain <= prev_gain:
            issues.append(
                {
                    "field": f"strategy.grid_take_profit.steps[{idx}].target_gain_pct",
                    "message": f"Target profit level #{idx + 1} ({gain}%) harus lebih tinggi dari level sebelumnya ({prev_gain}%).",
                }
            )
        prev_gain = gain

        if share < 5.0 or share > 100.0:
            issues.append(
                {
                    "field": f"strategy.grid_take_profit.steps[{idx}].sell_share_pct",
                    "message": f"Porsi jual level #{idx + 1} harus antara 5% hingga 100%.",
                }
            )
        else:
            total_share += share

    if abs(total_share - 100.0) > 0.05:
        issues.append(
            {
                "field": "strategy.grid_take_profit.steps",
                "message": f"Total porsi jual seluruh level harus tepat 100% (saat ini {total_share:.1f}%).",
            }
        )
    return issues


def validate_symbol_override(
    symbol: str,
    override: Dict[str, Any],
    global_cfg: Optional[Dict[str, Any]] = None,
) -> Tuple[Dict[str, Any], List[Dict[str, str]]]:
    issues: List[Dict[str, str]] = []
    sym = symbol.strip().upper()
    if not SYMBOL_REGEX.match(sym):
        issues.append(
            {
                "field": "symbol",
                "message": f"Simbol override '{symbol}' tidak valid (harus berakhiran USDT).",
            }
        )

    ov = _normalize_override(override)

    def check_opt(field: str, min_v: float, max_v: float, label: str) -> None:
        if field not in ov:
            return
        raw_val = ov[field]
        if isinstance(raw_val, bool):
            issues.append({"field": field, "message": f"{label} ({sym}) harus berupa angka."})
            return
        try:
            val = float(raw_val)
        except (TypeError, ValueError):
            issues.append({"field": field, "message": f"{label} ({sym}) harus berupa angka."})
            return
        if not math.isfinite(val) or val < min_v or val > max_v:
            issues.append({"field": field, "message": f"{label} ({sym}) harus antara {min_v} hingga {max_v}."})
        else:
            ov[field] = val

    check_opt("quote_order_usdt", 10.0, 10000.0, "Alokasi per order (USDT)")
    check_opt("take_profit_pct", 0.5, 50.0, "Target Take-Profit (%)")
    check_opt("trailing_stop_pct", 0.2, 20.0, "Trailing Stop-Loss (%)")
    check_opt("gain_threshold_pct", 0.2, 25.0, "Ambang lonjakan 5m (%)")
    check_opt("max_rsi_entry", 50.0, 95.0, "Batas RSI-14")
    check_opt("trailing_buy_rebound_pct", 0.1, 5.0, "Rebound Trailing Buy (%)")

    if "trailing_buy_enabled" in ov:
        ov["trailing_buy_enabled"] = bool(ov["trailing_buy_enabled"])
    if "grid_take_profit_enabled" in ov:
        ov["grid_take_profit_enabled"] = bool(ov["grid_take_profit_enabled"])

    strat = (global_cfg or {}).get("strategy", global_cfg or {})
    eff_tp = ov.get("take_profit_pct", strat.get("take_profit_pct"))
    eff_sl = ov.get("trailing_stop_pct", strat.get("trailing_stop_pct"))
    if (
        isinstance(eff_tp, (int, float))
        and not isinstance(eff_tp, bool)
        and isinstance(eff_sl, (int, float))
        and not isinstance(eff_sl, bool)
        and math.isfinite(float(eff_tp))
        and math.isfinite(float(eff_sl))
        and float(eff_sl) >= float(eff_tp)
    ):
        issues.append(
            {
                "field": "trailing_stop_pct",
                "message": f"Trailing Stop-Loss ({eff_sl}%) untuk {sym} harus lebih kecil dari Take-Profit ({eff_tp}%).",
            }
        )

    return ov, issues
