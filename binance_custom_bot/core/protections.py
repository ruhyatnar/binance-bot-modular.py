import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Tuple


@dataclass
class PairLock:
    id: str
    symbol: str  # Specific symbol (e.g. BTCUSDT) or "*" for global lock
    reason: str
    guard: str  # CooldownPeriod | StoplossGuard | MaxDrawdown | Manual
    locked_at: float
    locked_until: float

    def to_dict(self) -> Dict[str, Any]:
        return {
            "id": self.id,
            "symbol": self.symbol,
            "reason": self.reason,
            "guard": self.guard,
            "locked_at": int(self.locked_at * 1000),
            "locked_until": int(self.locked_until * 1000),
        }


@dataclass
class TradeCloseSample:
    symbol: str
    pnl_usdt: float
    is_stop_loss: bool
    closed_at: float


@dataclass
class ProtectionsConfig:
    cooldown_enabled: bool = True
    cooldown_minutes: int = 10
    stoploss_guard_enabled: bool = True
    stoploss_lookback_minutes: int = 60
    stoploss_trade_limit: int = 3
    stoploss_lock_minutes: int = 30
    max_drawdown_enabled: bool = True
    max_drawdown_pct: float = 5.0
    max_drawdown_lock_minutes: int = 60


class ProtectionManager:
    """
    Freqtrade-style protection guards & pair lock manager:
    - CooldownPeriod: locks a symbol after each closed trade.
    - StoplossGuard: locks trading globally ("*") after N stop-losses within lookback window.
    - MaxDrawdown: locks trading globally ("*") if intraday drawdown reaches max_drawdown_pct.
    - Manual locks: operator or Telegram RPC can lock/unlock any pair or "*".
    """

    def __init__(self, config: Optional[ProtectionsConfig] = None):
        self.config = config or ProtectionsConfig()
        self._locks: List[PairLock] = []
        self._recent_closes: List[TradeCloseSample] = []

    def update_config(self, config: ProtectionsConfig) -> None:
        self.config = config

    def prune_expired(self, now: Optional[float] = None) -> None:
        ts = now if now is not None else time.time()
        self._locks = [lk for lk in self._locks if lk.locked_until > ts]
        cutoff = ts - 86400.0
        self._recent_closes = [c for c in self._recent_closes if c.closed_at >= cutoff]

    def load_locks(self, locks: List[PairLock]) -> None:
        self._locks = list(locks)
        self.prune_expired()

    def lock_pair(
        self,
        symbol: str,
        duration_minutes: float,
        reason: str,
        guard: str = "Manual",
        now: Optional[float] = None,
    ) -> PairLock:
        ts = now if now is not None else time.time()
        self.prune_expired(ts)
        sym = "*" if symbol.strip() == "*" else symbol.strip().upper()
        dur_min = max(1.0, min(1440.0, float(duration_minutes)))
        until = ts + dur_min * 60.0

        # Replace existing lock for same symbol+guard if shorter
        for existing in self._locks:
            if existing.symbol == sym and existing.guard == guard:
                existing.locked_until = max(existing.locked_until, until)
                existing.reason = reason
                return existing

        lock = PairLock(
            id=f"lk_{uuid.uuid4().hex[:10]}",
            symbol=sym,
            reason=reason,
            guard=guard,
            locked_at=ts,
            locked_until=until,
        )
        self._locks.append(lock)
        return lock

    def unlock_by_id(self, lock_id: str) -> bool:
        before = len(self._locks)
        self._locks = [lk for lk in self._locks if lk.id != lock_id]
        return len(self._locks) < before

    def unlock_symbol(self, symbol: str) -> int:
        sym = "*" if symbol.strip() == "*" else symbol.strip().upper()
        before = len(self._locks)
        self._locks = [lk for lk in self._locks if lk.symbol != sym]
        return before - len(self._locks)

    def get_active_lock(self, symbol: str, now: Optional[float] = None) -> Optional[PairLock]:
        ts = now if now is not None else time.time()
        self.prune_expired(ts)
        sym = symbol.upper()
        for lk in self._locks:
            if lk.symbol == "*" or lk.symbol == sym:
                return lk
        return None

    def is_locked(self, symbol: str, now: Optional[float] = None) -> Tuple[bool, Optional[str]]:
        lk = self.get_active_lock(symbol, now)
        if lk is None:
            return False, None
        return True, f"{lk.guard}: {lk.reason}"

    def on_trade_closed(
        self,
        symbol: str,
        pnl_usdt: float,
        is_stop_loss: bool,
        daily_drawdown_pct: float,
        now: Optional[float] = None,
    ) -> List[PairLock]:
        ts = now if now is not None else time.time()
        self.prune_expired(ts)
        sym = symbol.upper()
        self._recent_closes.append(
            TradeCloseSample(symbol=sym, pnl_usdt=pnl_usdt, is_stop_loss=is_stop_loss, closed_at=ts)
        )
        triggered: List[PairLock] = []

        if self.config.cooldown_enabled and self.config.cooldown_minutes > 0:
            triggered.append(
                self.lock_pair(
                    symbol=sym,
                    duration_minutes=self.config.cooldown_minutes,
                    reason=f"Cooldown pasca-exit ({self.config.cooldown_minutes}m)",
                    guard="CooldownPeriod",
                    now=ts,
                )
            )

        if self.config.stoploss_guard_enabled and is_stop_loss:
            window_start = ts - self.config.stoploss_lookback_minutes * 60.0
            sl_count = sum(
                1 for c in self._recent_closes if c.is_stop_loss and c.closed_at >= window_start
            )
            if sl_count >= self.config.stoploss_trade_limit:
                triggered.append(
                    self.lock_pair(
                        symbol="*",
                        duration_minutes=self.config.stoploss_lock_minutes,
                        reason=f"{sl_count} stop-loss dalam {self.config.stoploss_lookback_minutes}m",
                        guard="StoplossGuard",
                        now=ts,
                    )
                )

        if (
            self.config.max_drawdown_enabled
            and daily_drawdown_pct >= self.config.max_drawdown_pct
        ):
            triggered.append(
                self.lock_pair(
                    symbol="*",
                    duration_minutes=self.config.max_drawdown_lock_minutes,
                    reason=f"Drawdown harian {daily_drawdown_pct:.2f}% >= {self.config.max_drawdown_pct:.2f}%",
                    guard="MaxDrawdown",
                    now=ts,
                )
            )

        return triggered

    def get_active_locks(self, now: Optional[float] = None) -> List[PairLock]:
        self.prune_expired(now)
        return list(self._locks)

    def get_snapshot(self, daily_drawdown_pct: float = 0.0, now: Optional[float] = None) -> Dict[str, Any]:
        ts = now if now is not None else time.time()
        self.prune_expired(ts)
        global_lock = next((lk for lk in self._locks if lk.symbol == "*"), None)
        window_start = ts - self.config.stoploss_lookback_minutes * 60.0
        sl_count = sum(
            1 for c in self._recent_closes if c.is_stop_loss and c.closed_at >= window_start
        )
        return {
            "global_locked": global_lock is not None,
            "active_locks": [lk.to_dict() for lk in self._locks],
            "guards": [
                {
                    "name": "CooldownPeriod",
                    "enabled": self.config.cooldown_enabled,
                    "triggered": any(lk.guard == "CooldownPeriod" for lk in self._locks),
                    "detail": f"Kunci pair {self.config.cooldown_minutes}m pasca-exit",
                },
                {
                    "name": "StoplossGuard",
                    "enabled": self.config.stoploss_guard_enabled,
                    "triggered": any(lk.guard == "StoplossGuard" for lk in self._locks),
                    "detail": f"{sl_count}/{self.config.stoploss_trade_limit} SL dalam {self.config.stoploss_lookback_minutes}m",
                },
                {
                    "name": "MaxDrawdown",
                    "enabled": self.config.max_drawdown_enabled,
                    "triggered": any(lk.guard == "MaxDrawdown" for lk in self._locks),
                    "detail": f"Drawdown {daily_drawdown_pct:.2f}% / batas {self.config.max_drawdown_pct:.2f}%",
                },
            ],
        }
