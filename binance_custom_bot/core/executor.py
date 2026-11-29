import logging
import time
from dataclasses import dataclass
from typing import Dict, List
from core.order_identity import TerminalOrderTracker, describe_client_order_id
from core.state import system_state
from core.ws_client import SpeedExecutionEngine

logger = logging.getLogger("OrderExecutor")


@dataclass
class TrackedOrder:
    order_id: int
    client_order_id: str
    origin_label: str
    symbol: str
    side: str
    price: float
    quantity: float
    created_at: float
    status: str = "OPEN"  # OPEN | CANCEL_IN_FLIGHT
    timeout_seconds: float = 90.0


class OrderLifecycleManager:
    """
    Hummingbot Executors pattern with Phase 1 hardening:
    - Semantic clientOrderId tracking
    - CANCEL_IN_FLIGHT intermediate state
    - TerminalOrderTracker anti-zombie guard
    """

    def __init__(self, execution_engine: SpeedExecutionEngine, default_timeout: float = 90.0):
        self.engine = execution_engine
        self.default_timeout = default_timeout
        self.orders: Dict[int, TrackedOrder] = {}
        self.terminal_tracker = TerminalOrderTracker()

    def register_order(
        self,
        response: dict,
        symbol: str,
        side: str,
        price: float,
        quantity: float,
        client_order_id: str = "",
    ) -> None:
        order_id = response.get("orderId")
        if not order_id:
            return
        oid = int(order_id)
        if self.terminal_tracker.is_terminal(oid):
            return
        cid = str(response.get("clientOrderId") or client_order_id or f"man_{symbol.upper()}_{oid}")
        tracked = TrackedOrder(
            order_id=oid,
            client_order_id=cid,
            origin_label=describe_client_order_id(cid),
            symbol=symbol.upper(),
            side=side.upper(),
            price=price,
            quantity=quantity,
            created_at=time.time(),
            status="OPEN",
            timeout_seconds=self.default_timeout,
        )
        self.orders[oid] = tracked
        system_state.set_tracked_order(oid, tracked)
        system_state.log(f"[ORDER AKTIF] {side} {quantity} {symbol} @ {price} (ID: {oid}, CID: {cid})")

    def mark_order_terminal(
        self, order_id: int, status: str, client_order_id: str = ""
    ) -> None:
        oid = int(order_id)
        self.terminal_tracker.mark_terminal(oid, status, client_order_id=client_order_id)
        self.orders.pop(oid, None)
        system_state.remove_tracked_order(oid)

    def process_orphan_cleanup(self) -> None:
        now = time.time()
        to_remove: List[int] = []
        for order_id, order in list(self.orders.items()):
            elapsed = now - order.created_at
            if elapsed > order.timeout_seconds and order.status != "CANCEL_IN_FLIGHT":
                order.status = "CANCEL_IN_FLIGHT"
                system_state.log(
                    f"[ORPHAN CLEANUP] Order {order_id} ({order.symbol} / {order.client_order_id}) "
                    f"aktif {elapsed:.1f}s -> CANCEL_IN_FLIGHT..."
                )
                try:
                    self.engine.cancel_order(order.symbol, order_id)
                except Exception as err:
                    logger.error("Gagal membatalkan orphan order %s: %s", order_id, err)
                to_remove.append(order_id)

        for oid in to_remove:
            self.mark_order_terminal(oid, "CANCELED")

    def cancel_all_open_orders(self) -> int:
        canceled = 0
        for order_id, order in list(self.orders.items()):
            order.status = "CANCEL_IN_FLIGHT"
            try:
                self.engine.cancel_order(order.symbol, order_id)
                canceled += 1
            except Exception as err:
                logger.error("Gagal cancel order %s saat panic exit: %s", order_id, err)
            self.mark_order_terminal(order_id, "CANCELED")
        return canceled
