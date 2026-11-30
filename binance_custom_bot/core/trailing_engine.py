import math
import time
from dataclasses import dataclass, field
from typing import Dict, List, Optional

from core.trade_policy import TradePolicyConfig, evaluate_position_exit_policy


@dataclass
class TrailingPosition:
    symbol: str
    entry_price: float
    quantity: float
    highest_price: float
    trailing_pct: float
    take_profit_price: float
    take_profit_order_id: Optional[int] = None
    initial_quantity: float = 0.0
    executed_grid_steps: List[int] = field(default_factory=list)
    realized_partial_pnl_usdt: float = 0.0
    trade_group_id: Optional[str] = None
    breakeven_locked: bool = False
    breakeven_lock_enabled: bool = False
    breakeven_offset_pct: float = 0.25
    opened_at: float = 0.0

    def __post_init__(self) -> None:
        if self.initial_quantity <= 0:
            self.initial_quantity = self.quantity
        if self.highest_price < self.entry_price:
            self.highest_price = self.entry_price
        if self.opened_at <= 0:
            self.opened_at = time.time()

    @property
    def stop_price(self) -> float:
        trail_stop = self.highest_price * (1.0 - self.trailing_pct / 100.0)
        if self.breakeven_lock_enabled and self.breakeven_locked:
            be_stop = self.entry_price * (1.0 + max(0.0, self.breakeven_offset_pct) / 100.0)
            if be_stop >= trail_stop:
                return be_stop
        return trail_stop


class DynamicTrailingEngine:
    """UBTSL-inspired jump-in-and-trail stop-loss manager backed by canonical TradePolicy."""

    def __init__(
        self,
        trailing_pct: float = 1.5,
        fee_rate_pct: float = 0.1,
        breakeven_lock_enabled: bool = False,
        breakeven_trigger_pct: float = 1.2,
        breakeven_offset_pct: float = 0.25,
        max_hold_minutes: float = 0.0,
    ):
        self.trailing_pct = trailing_pct
        self.fee_rate_pct = fee_rate_pct
        self.breakeven_lock_enabled = bool(breakeven_lock_enabled)
        self.breakeven_trigger_pct = float(breakeven_trigger_pct)
        self.breakeven_offset_pct = float(breakeven_offset_pct)
        self.max_hold_minutes = float(max_hold_minutes)
        self.positions: Dict[str, TrailingPosition] = {}

    def open_position(
        self,
        symbol: str,
        entry_price: float,
        quantity: float,
        take_profit_price: float,
        take_profit_order_id: Optional[int] = None,
        trailing_pct: Optional[float] = None,
        initial_quantity: Optional[float] = None,
        executed_grid_steps: Optional[List[int]] = None,
        realized_partial_pnl_usdt: float = 0.0,
        highest_price: Optional[float] = None,
        trade_group_id: Optional[str] = None,
        breakeven_locked: bool = False,
        opened_at: Optional[float] = None,
    ) -> TrailingPosition:
        entry = float(entry_price)
        restored_high = entry if highest_price is None else max(entry, float(highest_price))
        pos = TrailingPosition(
            symbol=symbol.upper(),
            entry_price=entry,
            quantity=float(quantity),
            highest_price=restored_high,
            trailing_pct=self.trailing_pct if trailing_pct is None else float(trailing_pct),
            take_profit_price=float(take_profit_price),
            take_profit_order_id=take_profit_order_id,
            initial_quantity=float(quantity)
            if initial_quantity is None or initial_quantity <= 0
            else float(initial_quantity),
            executed_grid_steps=list(executed_grid_steps or []),
            realized_partial_pnl_usdt=float(realized_partial_pnl_usdt),
            trade_group_id=trade_group_id,
            breakeven_locked=bool(breakeven_locked),
            breakeven_lock_enabled=self.breakeven_lock_enabled,
            breakeven_offset_pct=self.breakeven_offset_pct,
            opened_at=time.time() if opened_at is None else float(opened_at),
        )
        self.positions[pos.symbol] = pos
        return pos

    def update_price(
        self,
        symbol: str,
        current_price: float,
        check_single_tp: bool = True,
        now: Optional[float] = None,
    ) -> Optional[str]:
        if not math.isfinite(current_price) or current_price <= 0:
            return None
        pos = self.positions.get(symbol.upper())
        if not pos:
            return None
        ts = time.time() if now is None else float(now)
        policy = TradePolicyConfig(
            take_profit_pct=max(0.1, ((pos.take_profit_price - pos.entry_price) / pos.entry_price) * 100.0)
            if pos.entry_price > 0
            else 4.5,
            trailing_stop_pct=pos.trailing_pct,
            breakeven_lock_enabled=pos.breakeven_lock_enabled,
            breakeven_trigger_pct=self.breakeven_trigger_pct,
            breakeven_offset_pct=pos.breakeven_offset_pct,
            max_hold_minutes=self.max_hold_minutes,
        )
        res = evaluate_position_exit_policy(
            side="LONG",
            entry_price=pos.entry_price,
            entry_time_sec=pos.opened_at,
            bar_time_sec=ts,
            bar_open=current_price,
            bar_high=current_price,
            bar_low=current_price,
            bar_close=current_price,
            highest_price=pos.highest_price,
            breakeven_locked=pos.breakeven_locked,
            take_profit_price=pos.take_profit_price,
            policy=policy,
            is_entry_bar=False,
            check_single_tp=check_single_tp,
        )
        pos.highest_price = float(res["new_highest_price"])
        pos.breakeven_locked = bool(res["breakeven_locked"])
        if res["should_exit"]:
            return str(res["exit_reason"])
        return None

    def compute_net_pnl(self, pos: TrailingPosition, exit_price: float, sell_quantity: Optional[float] = None) -> float:
        qty = pos.quantity if sell_quantity is None else max(0.0, min(pos.quantity, float(sell_quantity)))
        entry_val = pos.entry_price * qty
        exit_val = float(exit_price) * qty
        fees = (entry_val + exit_val) * (self.fee_rate_pct / 100.0)
        return round(exit_val - entry_val - fees, 4)
