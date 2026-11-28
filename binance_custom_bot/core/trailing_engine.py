from dataclasses import dataclass
from typing import Dict, Optional


@dataclass
class TrailingPosition:
    symbol: str
    entry_price: float
    quantity: float
    highest_price: float
    trailing_pct: float
    take_profit_price: float
    take_profit_order_id: Optional[int] = None

    @property
    def stop_price(self) -> float:
        return self.highest_price * (1.0 - self.trailing_pct / 100.0)


class DynamicTrailingEngine:
    """UBTSL-inspired jump-in-and-trail stop-loss manager with fee-adjusted PnL."""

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
    ) -> TrailingPosition:
        pos = TrailingPosition(
            symbol=symbol.upper(),
            entry_price=entry_price,
            quantity=quantity,
            highest_price=entry_price,
            trailing_pct=self.trailing_pct,
            take_profit_price=take_profit_price,
            take_profit_order_id=take_profit_order_id,
        )
        self.positions[pos.symbol] = pos
        return pos

    def update_price(self, symbol: str, current_price: float) -> Optional[str]:
        pos = self.positions.get(symbol.upper())
        if not pos:
            return None
        if current_price > pos.highest_price:
            pos.highest_price = current_price
        if current_price >= pos.take_profit_price:
            return "TAKE_PROFIT"
        if current_price <= pos.stop_price:
            return "TRAILING_STOP"
        return None

    def compute_net_pnl(self, pos: TrailingPosition, exit_price: float) -> float:
        entry_val = pos.entry_price * pos.quantity
        exit_val = exit_price * pos.quantity
        fees = (entry_val + exit_val) * (self.fee_rate_pct / 100.0)
        return round(exit_val - entry_val - fees, 4)
