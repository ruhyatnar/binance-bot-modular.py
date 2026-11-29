import secrets
import time
from collections import OrderedDict
from typing import Dict

VALID_PREFIXES = {
    "vol_": "Entry Sinyal Volatilitas",
    "tp_": "Limit Take-Profit",
    "gtp_": "Grid Take-Profit",
    "g1_": "Grid Take-Profit Step #1",
    "g2_": "Grid Take-Profit Step #2",
    "g3_": "Grid Take-Profit Step #3",
    "g4_": "Grid Take-Profit Step #4",
    "g5_": "Grid Take-Profit Step #5",
    "sl_": "Exit Trailing Stop-Loss",
    "man_": "Order Manual Operator",
    "pnc_": "Likuidasi Panic Exit",
}


def build_client_order_id(prefix: str, symbol: str) -> str:
    """
    Build a Binance-compliant semantic clientOrderId (<= 36 chars, [A-Za-z0-9_-]).
    Example: vol_BTCUSDT_1732761234_a9f2
    """
    clean_prefix = prefix if prefix in VALID_PREFIXES else "man_"
    clean_sym = "".join(ch for ch in symbol.upper() if ch.isalnum())[:12] or "PAIR"
    stamp = int(time.time())
    suffix = secrets.token_hex(2)
    cid = f"{clean_prefix}{clean_sym}_{stamp}_{suffix}"
    return cid[:36]


def describe_client_order_id(client_order_id: str) -> str:
    for prefix, label in VALID_PREFIXES.items():
        if client_order_id.startswith(prefix):
            return label
    return "Order Eksternal"


def next_backoff_secs(attempt: int, base_secs: float = 2.0, max_secs: float = 30.0) -> float:
    """Exponential backoff helper: 2s -> 4s -> 8s -> 16s -> capped at 30s."""
    step = max(0, int(attempt))
    return min(max_secs, base_secs * (2 ** step))


class TerminalOrderTracker:
    """
    Bounded LRU tracker of terminal (FILLED / CANCELED / REJECTED / EXPIRED) order IDs
    preventing late or duplicate WebSocket/REST events from resurrecting closed orders.
    """

    def __init__(self, max_entries: int = 2048):
        self.max_entries = max(64, max_entries)
        self._terminal: "OrderedDict[int, Dict[str, object]]" = OrderedDict()

    def mark_terminal(self, order_id: int, status: str, client_order_id: str = "") -> None:
        oid = int(order_id)
        entry: Dict[str, object] = {"status": status, "at": time.time()}
        if client_order_id:
            entry["client_order_id"] = client_order_id
        self._terminal[oid] = entry
        self._terminal.move_to_end(oid)
        while len(self._terminal) > self.max_entries:
            self._terminal.popitem(last=False)

    def is_terminal(self, order_id: int) -> bool:
        return int(order_id) in self._terminal

    def size(self) -> int:
        return len(self._terminal)
