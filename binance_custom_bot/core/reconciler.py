import time
from typing import Any, Dict, List
from core.executor import OrderLifecycleManager
from core.rest_client import BinanceExecutionClient


class ExchangeReconciler:
    """
    Compares local tracked orders against Binance open orders and bounded myTrades pagination,
    marking stale local orders terminal via TerminalOrderTracker to eliminate zombie state.
    """

    def __init__(self, rest_client: BinanceExecutionClient, executor: OrderLifecycleManager):
        self.rest = rest_client
        self.executor = executor

    def reconcile(self, symbols: List[str], initiator: str = "Operator") -> Dict[str, Any]:
        drift_warnings: List[str] = []
        exchange_open_orders = 0
        pruned_stale = 0
        synced_trades = 0
        degraded = False

        for sym in symbols:
            clean_sym = sym.upper()
            try:
                remote_open = self.rest.get_open_orders(clean_sym) or []
                exchange_open_orders += len(remote_open)
                remote_ids = {
                    int(o["orderId"])
                    for o in remote_open
                    if isinstance(o, dict) and o.get("orderId")
                }

                for oid, tracked in list(self.executor.orders.items()):
                    if tracked.symbol == clean_sym and oid not in remote_ids:
                        self.executor.mark_order_terminal(oid, "RECONCILED_ABSENT")
                        pruned_stale += 1
                        drift_warnings.append(
                            f"Order lokal #{oid} ({clean_sym}) tidak lagi terbuka di Binance — ditandai terminal."
                        )

                trades = self.rest.get_my_trades_bounded(clean_sym, limit=200, max_pages=2) or []
                synced_trades += len(trades)
            except Exception as err:
                degraded = True
                drift_warnings.append(f"Gagal rekonsiliasi {clean_sym}: {err}")

        status = "DEGRADED" if degraded else ("DRIFT_RESOLVED" if (pruned_stale > 0 or drift_warnings) else "CLEAN")
        return {
            "timestamp": int(time.time() * 1000),
            "initiator": initiator,
            "checked_symbols": len(symbols),
            "exchange_open_orders": exchange_open_orders,
            "local_tracked_orders": len(self.executor.orders),
            "pruned_stale_orders": pruned_stale,
            "synced_trades": synced_trades,
            "drift_warnings": drift_warnings,
            "status": status,
        }
