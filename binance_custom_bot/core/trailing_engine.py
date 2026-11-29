import math
from dataclasses import dataclass, field
from typing import Dict, List, Optional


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

    def __post_init__(self) -> None:
        if self.initial_quantity <= 0:
            self.initial_quantity = self.quantity
        if self.highest_price < self.entry_price:
            self.highest_price = self.entry_price

    @property
    def stop_price(self) -> float:
        return self.highest_price * (1.0 - self.trailing_pct / 100.0)


class DynamicTrailingEngine:
    """UBTSL-inspired jump-in-and-trail stop-loss manager with fee-adjusted PnL & Grid TP tracking."""

    def __init__(self, trailing_pct: float = 1.5, fee_rate_pct: float = 0.1):
        self.trailing_pct = trailing_pct
        self.fee_rate_pct = fee_rate_pct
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
        )
        self.positions[pos.symbol] = pos
        return pos

    def update_price(self, symbol: str, current_price: float, check_single_tp: bool = True) -> Optional[str]:
        if not math.isfinite(current_price) or current_price <= 0:
            return None
        pos = self.positions.get(symbol.upper())
        if not pos:
            return None
        if current_price > pos.highest_price:
            pos.highest_price = current_price
        if check_single_tp and current_price >= pos.take_profit_price:
            return "TAKE_PROFIT"
        if current_price <= pos.stop_price:
            return "TRAILING_STOP"
        return None

    def compute_net_pnl(self, pos: TrailingPosition, exit_price: float, sell_quantity: Optional[float] = None) -> float:
        qty = pos.quantity if sell_quantity is None else max(0.0, min(pos.quantity, float(sell_quantity)))
        entry_val = pos.entry_price * qty
        exit_val = float(exit_price) * qty
        fees = (entry_val + exit_val) * (self.fee_rate_pct / 100.0)
        return round(exit_val - entry_val - fees, 4)
