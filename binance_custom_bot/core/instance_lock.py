"""
Mode-scoped single-instance file lock (`fcntl.flock`).

Scopes locks by execution mode (`live` vs `testnet` / `paper`, or custom `LOCK_SCOPE`):
  - Two LIVE (Mainnet) instances can NEVER run simultaneously on the same host.
  - A Testnet / Paper soak or test instance uses its own scope so it can coexist
    safely alongside a live instance without stopping production.
"""

import os
import re
import tempfile
from pathlib import Path
from typing import Optional

try:
    import fcntl
except ImportError:  # Windows fallback
    fcntl = None  # type: ignore[assignment]


class InstanceLockError(RuntimeError):
    """Raised when another instance already holds the mode-scoped lock."""


def resolve_lock_scope(testnet: bool, explicit_scope: Optional[str] = None) -> str:
    raw = (explicit_scope if explicit_scope is not None else os.environ.get("LOCK_SCOPE", "")).strip()
    if raw:
        safe = re.sub(r"[^A-Za-z0-9_.-]+", "_", raw).strip("._-")
        if safe:
            return safe.lower()
    return "testnet" if testnet else "live"


class ModeScopedInstanceLock:
    def __init__(
        self,
        scope: str,
        lock_dir: Optional[str] = None,
        app_prefix: str = "binance_custom_bot",
    ):
        safe_scope = re.sub(r"[^A-Za-z0-9_.-]+", "_", scope.strip() or "default").lower()
        self.scope = safe_scope
        base_dir = Path(lock_dir) if lock_dir else Path(tempfile.gettempdir())
        base_dir.mkdir(parents=True, exist_ok=True)
        self.lock_path = base_dir / f"{app_prefix}.{safe_scope}.lock"
        self._fh = None
        self._acquired = False

    @property
    def acquired(self) -> bool:
        return self._acquired

    def acquire(self) -> None:
        if self._acquired:
            return
        fh = open(self.lock_path, "a+", encoding="utf-8")
        try:
            if fcntl is not None:
                try:
                    fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError as err:
                    fh.close()
                    raise InstanceLockError(
                        f"Instance lain dengan scope '{self.scope}' sudah berjalan (lock: {self.lock_path})."
                    ) from err
            fh.seek(0)
            fh.truncate()
            fh.write(f"pid={os.getpid()} scope={self.scope}\n")
            fh.flush()
            self._fh = fh
            self._acquired = True
        except Exception:
            if not fh.closed:
                fh.close()
            raise

    def release(self) -> None:
        if not self._acquired or self._fh is None:
            return
        try:
            if fcntl is not None:
                fcntl.flock(self._fh.fileno(), fcntl.LOCK_UN)
        finally:
            try:
                self._fh.close()
            finally:
                self._fh = None
                self._acquired = False

    def __enter__(self) -> "ModeScopedInstanceLock":
        self.acquire()
        return self

    def __exit__(self, _exc_type, _exc, _tb) -> None:
        self.release()
