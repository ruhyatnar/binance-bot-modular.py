"""
WS-First BalanceCache & !miniTicker@arr parser for zero-weight hot-path reads.

Primary balance updates arrive via Binance User Data Stream (`outboundAccountPosition`),
with automatic staleness detection and REST `/api/v3/account` fallback only when stale.
"""

import math
import threading
import time
from typing import Any, Dict, List, Optional, Tuple


class BalanceCache:
    def __init__(self, ttl_seconds: float = 60.0):
        self.ttl_seconds = max(5.0, float(ttl_seconds))
        self._lock = threading.Lock()
        self._balances: Dict[str, Dict[str, float]] = {}
        self._source: str = "UNINITIALIZED"
        self._last_updated: Optional[float] = None
        self._ws_hits: int = 0
        self._rest_fallbacks: int = 0

    def update_from_user_stream(
        self, asset: str, free: float, locked: float = 0.0, now: Optional[float] = None
    ) -> None:
        sym = asset.strip().upper()
        if not sym or not math.isfinite(free):
            return
        ts = time.time() if now is None else float(now)
        with self._lock:
            self._balances[sym] = {
                "free": max(0.0, float(free)),
                "locked": max(0.0, float(locked)) if math.isfinite(locked) else 0.0,
                "updated_at": ts,
            }
            self._source = "WS_STREAM"
            self._last_updated = ts

    def update_from_rest(
        self, entries: List[Dict[str, Any]], now: Optional[float] = None
    ) -> None:
        ts = time.time() if now is None else float(now)
        with self._lock:
            for item in entries:
                sym = str(item.get("asset", "")).strip().upper()
                try:
                    free_val = float(item.get("free", 0.0))
                    locked_val = float(item.get("locked", 0.0))
                except (TypeError, ValueError):
                    continue
                if not sym or not math.isfinite(free_val):
                    continue
                self._balances[sym] = {
                    "free": max(0.0, free_val),
                    "locked": max(0.0, locked_val) if math.isfinite(locked_val) else 0.0,
                    "updated_at": ts,
                }
            self._source = "REST_SYNC"
            self._last_updated = ts
            self._rest_fallbacks += 1

    def apply_optimistic_delta(
        self, asset: str, delta_free: float, now: Optional[float] = None
    ) -> float:
        sym = asset.strip().upper()
        ts = time.time() if now is None else float(now)
        with self._lock:
            cur = self._balances.get(sym, {"free": 0.0, "locked": 0.0, "updated_at": ts})
            next_free = max(0.0, round(float(cur["free"]) + float(delta_free), 8))
            self._balances[sym] = {
                "free": next_free,
                "locked": float(cur["locked"]),
                "updated_at": ts,
            }
            self._last_updated = ts
            return next_free

    def is_stale(self, now: Optional[float] = None) -> bool:
        ts = time.time() if now is None else float(now)
        with self._lock:
            if self._source == "PAPER_SIM":
                return False
            if self._last_updated is None:
                return True
            return (ts - self._last_updated) > self.ttl_seconds

    def get_free(self, asset: str, now: Optional[float] = None) -> Tuple[float, bool]:
        sym = asset.strip().upper()
        ts = time.time() if now is None else float(now)
        with self._lock:
            stale = (
                False
                if self._source == "PAPER_SIM"
                else (self._last_updated is None or (ts - self._last_updated) > self.ttl_seconds)
            )
            entry = self._balances.get(sym)
            fresh = (not stale) and (entry is not None)
            if fresh:
                self._ws_hits += 1
            return (float(entry["free"]) if entry else 0.0), fresh

    def get_snapshot(self, now: Optional[float] = None) -> Dict[str, Any]:
        ts = time.time() if now is None else float(now)
        with self._lock:
            usdt = self._balances.get("USDT", {"free": 0.0, "locked": 0.0})
            age_ms = None if self._last_updated is None else max(0, int((ts - self._last_updated) * 1000))
            stale = (
                False
                if self._source == "PAPER_SIM"
                else (self._last_updated is None or (ts - self._last_updated) > self.ttl_seconds)
            )
            return {
                "source": self._source,
                "usdt_free": round(float(usdt["free"]), 2),
                "usdt_locked": round(float(usdt["locked"]), 2),
                "last_updated_ms": None if self._last_updated is None else int(self._last_updated * 1000),
                "age_ms": age_ms,
                "stale": stale,
                "ws_hits": self._ws_hits,
                "rest_fallbacks": self._rest_fallbacks,
            }


def parse_mini_ticker_array(raw: Any, now_ms: Optional[int] = None) -> List[Dict[str, Any]]:
    """Parse Binance `!miniTicker@arr` or REST `/api/v3/ticker/24hr` into normalized USDT rows."""
    if not isinstance(raw, list):
        return []
    ts_default = int(time.time() * 1000) if now_ms is None else int(now_ms)
    out: List[Dict[str, Any]] = []
    for row in raw:
        if not isinstance(row, dict):
            continue
        sym = str(row.get("s") or row.get("symbol") or "").strip().upper()
        if not sym.endswith("USDT"):
            continue
        try:
            close_p = float(row.get("c") if "c" in row else row.get("lastPrice", 0.0))
            open_p = float(row.get("o") if "o" in row else row.get("openPrice", 0.0))
            high_p = float(row.get("h") if "h" in row else row.get("highPrice", close_p))
            low_p = float(row.get("l") if "l" in row else row.get("lowPrice", close_p))
            quote_vol = float(row.get("q") if "q" in row else row.get("quoteVolume", 0.0))
        except (TypeError, ValueError):
            continue
        if not math.isfinite(close_p) or close_p <= 0:
            continue
        if "priceChangePercent" in row:
            try:
                pct = float(row["priceChangePercent"])
            except (TypeError, ValueError):
                pct = 0.0
        else:
            pct = ((close_p - open_p) / open_p) * 100.0 if open_p > 0 else 0.0
        out.append(
            {
                "symbol": sym,
                "close_price": close_p,
                "open_price": open_p if math.isfinite(open_p) else close_p,
                "high_price": high_p if math.isfinite(high_p) else close_p,
                "low_price": low_p if math.isfinite(low_p) else close_p,
                "quote_volume": quote_vol if math.isfinite(quote_vol) else 0.0,
                "change_24h_pct": round(pct, 2) if math.isfinite(pct) else 0.0,
                "event_time": int(row.get("E") or ts_default),
            }
        )
    return out
