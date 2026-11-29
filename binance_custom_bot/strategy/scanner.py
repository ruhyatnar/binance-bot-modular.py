import math
import time
from typing import Dict, List, Optional, Tuple


class VolatilityDetector:
    """Rolling-window momentum screener with per-symbol cooldown to prevent re-chasing pumps."""

    def __init__(
        self,
        gain_threshold: float = 2.5,
        interval_seconds: int = 300,
        cooldown_seconds: int = 180,
    ):
        self.threshold = gain_threshold
        self.interval = interval_seconds
        self.cooldown_seconds = cooldown_seconds
        self.history: Dict[str, List[Tuple[float, float]]] = {}
        self.cooldowns: Dict[str, float] = {}

    def register_price_tick(
        self,
        symbol: str,
        price: float,
        gain_threshold: Optional[float] = None,
        now: Optional[float] = None,
    ) -> bool:
        if not math.isfinite(price) or price <= 0:
            return False
        ts = time.time() if now is None else float(now)
        sym = symbol.upper()
        series = self.history.setdefault(sym, [])
        series.append((ts, float(price)))
        series = [(t, p) for (t, p) in series if ts - t <= self.interval]
        self.history[sym] = series

        if ts < self.cooldowns.get(sym, 0.0):
            return False

        initial_price = series[0][1]
        if initial_price <= 0:
            return False
        effective_threshold = self.threshold if gain_threshold is None else float(gain_threshold)
        gain = ((price - initial_price) / initial_price) * 100.0
        if gain >= effective_threshold:
            self.cooldowns[sym] = ts + self.cooldown_seconds
            self.history[sym] = [(ts, float(price))]
            return True
        return False
