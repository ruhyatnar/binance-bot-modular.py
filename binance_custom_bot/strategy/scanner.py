import time
from typing import Dict, List, Tuple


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

    def register_price_tick(self, symbol: str, price: float) -> bool:
        now = time.time()
        sym = symbol.upper()
        series = self.history.setdefault(sym, [])
        series.append((now, price))
        series = [(t, p) for (t, p) in series if now - t <= self.interval]
        self.history[sym] = series

        if now < self.cooldowns.get(sym, 0.0):
            return False

        initial_price = series[0][1]
        if initial_price <= 0:
            return False
        gain = ((price - initial_price) / initial_price) * 100.0
        if gain >= self.threshold:
            self.cooldowns[sym] = now + self.cooldown_seconds
            self.history[sym] = [(now, price)]
            return True
        return False
