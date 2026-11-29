import logging
from typing import List, Tuple
from unicorn_binance_local_depth_cache import (
    BinanceLocalDepthCacheManager,
    DepthCacheOutOfSync,
)

logger = logging.getLogger("DepthManager")


class DepthCacheEngine:
    """
    UNICORN Binance Local Depth Cache (UBLDC) wrapper.
    Proactively eliminates orphan price levels (>1000) per Binance local depth spec
    and handles unlimited automatic resync on packet loss.
    """

    def __init__(self, exchange: str = "binance.com"):
        self.manager = BinanceLocalDepthCacheManager(exchange=exchange)
        self.subscribed_markets: List[str] = []

    def start_depth(self, symbol: str) -> None:
        sym = symbol.upper()
        if sym not in self.subscribed_markets:
            self.manager.create_depthcache(sym)
            self.subscribed_markets.append(sym)
            logger.info("Depth cache diaktifkan untuk %s", sym)

    def get_orderbook(self, symbol: str, limit: int = 10) -> Tuple[List, List]:
        try:
            bids = self.manager.get_bids(symbol.upper(), limit_count=limit)
            asks = self.manager.get_asks(symbol.upper(), limit_count=limit)
            return list(bids or []), list(asks or [])
        except (DepthCacheOutOfSync, KeyError):
            logger.warning("Depth cache %s out of sync. Sinkronisasi ulang otomatis...", symbol)
            return [], []

    def estimate_spread_bps(self, symbol: str) -> float:
        bids, asks = self.get_orderbook(symbol, limit=1)
        if not bids or not asks:
            return 9999.0
        best_bid = float(bids[0][0])
        best_ask = float(asks[0][0])
        mid = (best_bid + best_ask) / 2.0
        return ((best_ask - best_bid) / mid) * 10000.0 if mid > 0 else 9999.0

    def stop(self) -> None:
        self.manager.stop()
