import threading
import time
from dataclasses import dataclass, field
from typing import Any, Dict, List


@dataclass
class SharedSystemState:
    is_running: bool = True
    circuit_breaker_tripped: bool = False
    user_data_stream_connected: bool = False
    strategy_preset: str = "VOLATILITY_BREAKOUT"
    position_sizing_mode: str = "FIXED_QUOTE"
    started_at: float = field(default_factory=time.time)
    balance_usdt: float = 0.0
    daily_pnl: float = 0.0
    daily_drawdown_pct: float = 0.0
    in_flight_notional_usdt: float = 0.0
    tracked_orders: Dict[int, Any] = field(default_factory=dict)
    active_positions: Dict[str, Any] = field(default_factory=dict)
    active_depth: Dict[str, Any] = field(default_factory=dict)
    sparklines: Dict[str, List[float]] = field(default_factory=dict)
    protections: Dict[str, Any] = field(
        default_factory=lambda: {"global_locked": False, "active_locks": [], "guards": []}
    )
    analytics: Dict[str, Any] = field(default_factory=dict)
    last_reconciliation: Any = None
    recent_logs: List[str] = field(default_factory=list)
    lock: threading.Lock = field(default_factory=threading.Lock)

    def log(self, message: str) -> None:
        stamp = time.strftime("%H:%M:%S")
        with self.lock:
            self.recent_logs.append(f"[{stamp}] {message}")
            if len(self.recent_logs) > 150:
                self.recent_logs.pop(0)

    def record_sparkline(self, symbol: str, price: float, max_points: int = 24) -> None:
        sym = symbol.upper()
        with self.lock:
            pts = self.sparklines.setdefault(sym, [])
            pts.append(round(price, 6))
            if len(pts) > max_points:
                del pts[:-max_points]

    def get_snapshot(self) -> Dict[str, Any]:
        with self.lock:
            return {
                "is_running": self.is_running,
                "circuit_breaker_tripped": self.circuit_breaker_tripped,
                "user_data_stream_connected": self.user_data_stream_connected,
                "strategy_preset": self.strategy_preset,
                "position_sizing_mode": self.position_sizing_mode,
                "uptime_sec": max(0, int(time.time() - self.started_at)),
                "balance_usdt": round(self.balance_usdt, 2),
                "daily_pnl": round(self.daily_pnl, 2),
                "daily_drawdown_pct": round(self.daily_drawdown_pct, 2),
                "in_flight_notional_usdt": round(self.in_flight_notional_usdt, 2),
                "tracked_orders": {
                    str(k): {
                        "order_id": v.order_id,
                        "client_order_id": getattr(v, "client_order_id", ""),
                        "origin_label": getattr(v, "origin_label", ""),
                        "status": getattr(v, "status", "OPEN"),
                        "symbol": v.symbol,
                        "side": v.side,
                        "price": v.price,
                        "quantity": v.quantity,
                        "age_sec": round(time.time() - v.created_at, 1),
                    }
                    for k, v in self.tracked_orders.items()
                },
                "active_positions": dict(self.active_positions),
                "active_depth": self.active_depth,
                "sparklines": {k: list(v) for k, v in self.sparklines.items()},
                "protections": dict(self.protections),
                "analytics": dict(self.analytics),
                "last_reconciliation": self.last_reconciliation,
                "logs": list(self.recent_logs),
            }


system_state = SharedSystemState()
