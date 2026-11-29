import asyncio
import re
import threading
import time
from dataclasses import dataclass
from decimal import Decimal
from typing import Any, Dict, List, Optional, Tuple


DEFAULT_FILTERS: Dict[str, Dict[str, Decimal]] = {
    "BTCUSDT": {"tickSize": Decimal("0.01"), "stepSize": Decimal("0.00001"), "minNotional": Decimal("5.0")},
    "ETHUSDT": {"tickSize": Decimal("0.01"), "stepSize": Decimal("0.0001"), "minNotional": Decimal("5.0")},
    "SOLUSDT": {"tickSize": Decimal("0.01"), "stepSize": Decimal("0.001"), "minNotional": Decimal("5.0")},
    "BNBUSDT": {"tickSize": Decimal("0.01"), "stepSize": Decimal("0.001"), "minNotional": Decimal("5.0")},
    "XRPUSDT": {"tickSize": Decimal("0.0001"), "stepSize": Decimal("0.1"), "minNotional": Decimal("5.0")},
}

TRANSIENT_BINANCE_CODES = {"-1000", "-1001", "-1003", "-1006", "-1007", "-1021"}
FATAL_BINANCE_CODES = {"-1013", "-1022", "-2010", "-2011", "-2014", "-2015"}

TRANSIENT_TOKENS = (
    "ECONNRESET",
    "ECONNREFUSED",
    "ETIMEDOUT",
    "ENOTFOUND",
    "TIMEOUT",
    "CONNECTION RESET",
    "TEMPORARY FAILURE",
    "HTTP 429",
    "HTTP 500",
    "HTTP 502",
    "HTTP 503",
    "HTTP 504",
    "TOO MANY REQUESTS",
    "BAD GATEWAY",
    "SERVICE UNAVAILABLE",
    "GATEWAY TIMEOUT",
)

FATAL_TOKENS = (
    "HTTP 418",
    "IP BANNED",
    "INSUFFICIENT BALANCE",
    "FILTER FAILURE",
    "MIN_NOTIONAL",
    "NOTIONAL",
    "INVALID API-KEY",
    "INVALID SIGNATURE",
    "PERMISSION",
)


@dataclass
class ClassifiedExchangeError:
    severity: str  # "TRANSIENT" | "FATAL"
    code: str
    category: str
    should_alert_telegram: bool
    should_retry: bool
    message: str


def classify_exchange_error(err: Any, explicit_code: Optional[Any] = None) -> ClassifiedExchangeError:
    """
    Classifies Binance & network errors into TRANSIENT (suppress Telegram spam, retry with backoff)
    vs FATAL (escalate immediately to operator / Telegram alert).
    """
    raw_msg = str(err or "Unknown error")
    code = ""
    if explicit_code is not None:
        code = str(explicit_code).strip()
    elif hasattr(err, "code") and getattr(err, "code") is not None:
        code = str(getattr(err, "code")).strip()
    elif hasattr(err, "error_code") and getattr(err, "error_code") is not None:
        code = str(getattr(err, "error_code")).strip()

    if not code:
        m = re.search(r'(?:code["\']?[:\s=]*|\[)(-\d{4})(?:\])?', raw_msg, flags=re.IGNORECASE)
        if m:
            code = m.group(1)
        else:
            hm = re.search(r"\b(418|429|500|502|503|504)\b", raw_msg)
            if hm:
                code = hm.group(1)

    upper = raw_msg.upper()
    if code == "418" or code in FATAL_BINANCE_CODES or any(tok in upper for tok in FATAL_TOKENS):
        return ClassifiedExchangeError(
            severity="FATAL",
            code=code or "FATAL_EXCHANGE",
            category="IP_BAN" if code == "418" else "EXCHANGE_REJECT",
            should_alert_telegram=True,
            should_retry=False,
            message=raw_msg,
        )

    if (
        code in ("429", "500", "502", "503", "504")
        or code in TRANSIENT_BINANCE_CODES
        or any(tok in upper for tok in TRANSIENT_TOKENS)
    ):
        category = "CLOCK_DRIFT" if code == "-1021" else ("RATE_LIMIT" if code in ("429", "-1003") else "NETWORK_BLIP")
        return ClassifiedExchangeError(
            severity="TRANSIENT",
            code=code or "NETWORK_TRANSIENT",
            category=category,
            should_alert_telegram=False,
            should_retry=True,
            message=raw_msg,
        )

    return ClassifiedExchangeError(
        severity="FATAL",
        code=code or "UNKNOWN_ERROR",
        category="EXECUTION_ERROR",
        should_alert_telegram=True,
        should_retry=False,
        message=raw_msg,
    )


def parse_exchange_info_symbols(payload: Any) -> Dict[str, Dict[str, Decimal]]:
    """
    Extracts validated PRICE_FILTER (tickSize), LOT_SIZE (stepSize), and NOTIONAL/MIN_NOTIONAL
    from a Binance /api/v3/exchangeInfo payload.
    """
    out: Dict[str, Dict[str, Decimal]] = {}
    if not isinstance(payload, dict):
        return out
    symbols = payload.get("symbols")
    if not isinstance(symbols, list):
        return out

    for item in symbols:
        if not isinstance(item, dict):
            continue
        sym = str(item.get("symbol") or "").strip().upper()
        filters = item.get("filters")
        if not sym or not isinstance(filters, list):
            continue

        base = DEFAULT_FILTERS.get(
            sym,
            {"tickSize": Decimal("0.01"), "stepSize": Decimal("0.001"), "minNotional": Decimal("5.0")},
        )
        tick = base["tickSize"]
        step = base["stepSize"]
        min_notional = base["minNotional"]

        for f in filters:
            if not isinstance(f, dict):
                continue
            ftype = str(f.get("filterType") or "")
            try:
                if ftype == "PRICE_FILTER" and f.get("tickSize") is not None:
                    val = Decimal(str(f["tickSize"])).normalize()
                    if val > 0:
                        tick = val
                elif ftype == "LOT_SIZE" and f.get("stepSize") is not None:
                    val = Decimal(str(f["stepSize"])).normalize()
                    if val > 0:
                        step = val
                elif ftype in ("NOTIONAL", "MIN_NOTIONAL") and f.get("minNotional") is not None:
                    val = Decimal(str(f["minNotional"])).normalize()
                    if val >= 0:
                        min_notional = val
            except Exception:
                continue

        out[sym] = {"tickSize": tick, "stepSize": step, "minNotional": min_notional}
    return out


class ExchangeFilterCache:
    """Thread-safe Binance exchangeInfo cache with TTL expiration and static fallback."""

    def __init__(self, ttl_seconds: float = 3600.0):
        self.ttl_seconds = max(60.0, float(ttl_seconds))
        self._lock = threading.Lock()
        self._filters: Dict[str, Dict[str, Decimal]] = {k: dict(v) for k, v in DEFAULT_FILTERS.items()}
        self._source = "DEFAULT_FALLBACK"
        self._last_refreshed_at: Optional[float] = None

    def update_from_exchange_info(self, payload: Any, now: Optional[float] = None) -> int:
        parsed = parse_exchange_info_symbols(payload)
        if not parsed:
            return 0
        ts = time.time() if now is None else float(now)
        with self._lock:
            self._filters.update(parsed)
            self._source = "BINANCE_EXCHANGE_INFO"
            self._last_refreshed_at = ts
        return len(parsed)

    def is_expired(self, now: Optional[float] = None) -> bool:
        ts = time.time() if now is None else float(now)
        with self._lock:
            if self._last_refreshed_at is None:
                return True
            return (ts - self._last_refreshed_at) >= self.ttl_seconds

    def get_filter(self, symbol: str) -> Dict[str, Decimal]:
        sym = symbol.strip().upper()
        with self._lock:
            flt = self._filters.get(sym)
            if flt is not None:
                return dict(flt)
        return {"tickSize": Decimal("0.01"), "stepSize": Decimal("0.001"), "minNotional": Decimal("5.0")}

    def get_snapshot(self, active_symbols: List[str]) -> Dict[str, Any]:
        with self._lock:
            unique = list(dict.fromkeys(s.strip().upper() for s in active_symbols if s.strip()))
            active = []
            for sym in unique:
                f = self._filters.get(
                    sym,
                    {"tickSize": Decimal("0.01"), "stepSize": Decimal("0.001"), "minNotional": Decimal("5.0")},
                )
                active.append(
                    {
                        "symbol": sym,
                        "tickSize": float(f["tickSize"]),
                        "stepSize": float(f["stepSize"]),
                        "minNotional": float(f["minNotional"]),
                    }
                )
            return {
                "cached_symbols_count": len(self._filters),
                "source": self._source,
                "last_refreshed_at": self._last_refreshed_at,
                "ttl_sec": int(self.ttl_seconds),
                "active_filters": active,
            }


class ApiWeightGuard:
    """
    Tracks Binance 1-minute API weight usage (x-mbx-used-weight-1m) against max_weight_1m (6000)
    and throttles non-critical new entries when utilization reaches limit_pct.
    """

    def __init__(self, max_weight_1m: int = 6000, limit_pct: float = 80.0):
        self.max_weight_1m = max(100, int(max_weight_1m))
        self.limit_pct = max(20.0, min(95.0, float(limit_pct)))
        self._lock = threading.Lock()
        self._used_weight_1m = 0
        self._window_minute = -1
        self._last_updated = 0.0

    def _roll_window_unlocked(self, now: float) -> None:
        current_min = int(now // 60)
        if self._window_minute != current_min:
            self._window_minute = current_min
            self._used_weight_1m = 0

    def record_header_weight(self, header_value: Any, now: Optional[float] = None) -> None:
        if header_value is None:
            return
        try:
            parsed = int(str(header_value).strip())
        except (TypeError, ValueError):
            return
        if parsed < 0:
            return
        ts = time.time() if now is None else float(now)
        with self._lock:
            self._roll_window_unlocked(ts)
            self._used_weight_1m = max(self._used_weight_1m, parsed)
            self._last_updated = ts

    def record_estimated_weight(self, delta: int, now: Optional[float] = None) -> None:
        if delta <= 0:
            return
        ts = time.time() if now is None else float(now)
        with self._lock:
            self._roll_window_unlocked(ts)
            self._used_weight_1m += int(delta)
            self._last_updated = ts

    def is_throttled(self, now: Optional[float] = None) -> bool:
        ts = time.time() if now is None else float(now)
        with self._lock:
            self._roll_window_unlocked(ts)
            return self._used_weight_1m >= (self.max_weight_1m * self.limit_pct / 100.0)

    def get_status(self, now: Optional[float] = None) -> Dict[str, Any]:
        ts = time.time() if now is None else float(now)
        with self._lock:
            self._roll_window_unlocked(ts)
            util = round(min(100.0, (self._used_weight_1m / self.max_weight_1m) * 100.0), 1)
            throttled = self._used_weight_1m >= (self.max_weight_1m * self.limit_pct / 100.0)
            return {
                "used_weight_1m": self._used_weight_1m,
                "max_weight_1m": self.max_weight_1m,
                "limit_pct": self.limit_pct,
                "utilization_pct": util,
                "throttled": throttled,
                "last_updated": self._last_updated,
            }


class SymbolExecutionQueue:
    """
    Per-symbol asyncio.Lock mutex + post-order-confirmation sync cooldown tracker.
    Ensures trading loop ticks, UserDataStream executionReports, and manual/panic actions
    never race on the same trading pair.
    """

    def __init__(self):
        self._locks: Dict[str, asyncio.Lock] = {}
        self._cooldown_until: Dict[str, float] = {}

    def lock(self, symbol: str) -> asyncio.Lock:
        sym = symbol.strip().upper()
        if sym not in self._locks:
            self._locks[sym] = asyncio.Lock()
        return self._locks[sym]

    def mark_order_confirmed(self, symbol: str, cooldown_sec: float, now: Optional[float] = None) -> None:
        if cooldown_sec <= 0:
            return
        sym = symbol.strip().upper()
        ts = time.time() if now is None else float(now)
        until = ts + float(cooldown_sec)
        self._cooldown_until[sym] = max(self._cooldown_until.get(sym, 0.0), until)

    def get_cooldown_remaining_sec(self, symbol: str, now: Optional[float] = None) -> float:
        sym = symbol.strip().upper()
        ts = time.time() if now is None else float(now)
        until = self._cooldown_until.get(sym, 0.0)
        if until <= ts:
            self._cooldown_until.pop(sym, None)
            return 0.0
        return round(until - ts, 1)

    def is_in_cooldown(self, symbol: str, now: Optional[float] = None) -> bool:
        return self.get_cooldown_remaining_sec(symbol, now) > 0.0

    def active_cooldowns(self, now: Optional[float] = None) -> List[Tuple[str, float]]:
        ts = time.time() if now is None else float(now)
        out: List[Tuple[str, float]] = []
        for sym, until in list(self._cooldown_until.items()):
            if until <= ts:
                self._cooldown_until.pop(sym, None)
            else:
                out.append((sym, round(until - ts, 1)))
        return out
