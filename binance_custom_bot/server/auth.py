import hashlib
import hmac
import secrets
import threading
import time
from typing import Dict, List, Optional, Tuple
import jwt
from fastapi import Depends, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

bearer_scheme = HTTPBearer(auto_error=False)
WS_CONSOLE_SUBPROTOCOL = "binance-console"


class LoginRateLimiter:
    """Thread-safe bounded per-IP brute-force login rate limiter."""

    def __init__(
        self,
        max_attempts: int = 5,
        window_seconds: float = 900.0,
        block_seconds: float = 900.0,
        max_tracked_ips: int = 2000,
    ):
        self.max_attempts = max(1, int(max_attempts))
        self.window_seconds = max(10.0, float(window_seconds))
        self.block_seconds = max(10.0, float(block_seconds))
        self.max_tracked_ips = max(50, int(max_tracked_ips))
        self._lock = threading.Lock()
        self._buckets: Dict[str, Tuple[int, float, float]] = {}  # ip -> (fails, first_ts, blocked_until)

    @staticmethod
    def _norm(client_key: str) -> str:
        cleaned = (client_key or "unknown").strip().lower()[:64]
        return cleaned or "unknown"

    def _prune_unlocked(self, now: float) -> None:
        for key, (_fails, first_ts, blocked_until) in list(self._buckets.items()):
            if (blocked_until > 0 and blocked_until <= now) or (
                blocked_until == 0 and (now - first_ts) > self.window_seconds
            ):
                self._buckets.pop(key, None)
        while len(self._buckets) > self.max_tracked_ips:
            oldest = next(iter(self._buckets))
            self._buckets.pop(oldest, None)

    def check(self, client_key: str, now: Optional[float] = None) -> Tuple[bool, int, int]:
        """Returns (allowed, retry_after_sec, remaining_attempts)."""
        ts = time.time() if now is None else float(now)
        key = self._norm(client_key)
        with self._lock:
            entry = self._buckets.get(key)
            if not entry:
                return True, 0, self.max_attempts
            fails, first_ts, blocked_until = entry
            if blocked_until > ts:
                return False, max(1, int(blocked_until - ts + 0.999)), 0
            if (blocked_until > 0 and blocked_until <= ts) or (ts - first_ts) > self.window_seconds:
                self._buckets.pop(key, None)
                return True, 0, self.max_attempts
            return True, 0, max(0, self.max_attempts - fails)

    def record_failure(self, client_key: str, now: Optional[float] = None) -> Tuple[bool, int, int]:
        """Records a failed login attempt. Returns (allowed, retry_after_sec, remaining_attempts)."""
        ts = time.time() if now is None else float(now)
        key = self._norm(client_key)
        with self._lock:
            self._prune_unlocked(ts)
            entry = self._buckets.get(key)
            if not entry or (ts - entry[1]) > self.window_seconds or (entry[2] > 0 and entry[2] <= ts):
                fails, first_ts, blocked_until = 0, ts, 0.0
            else:
                fails, first_ts, blocked_until = entry
            fails += 1
            if fails >= self.max_attempts:
                blocked_until = ts + self.block_seconds
                self._buckets[key] = (fails, first_ts, blocked_until)
                return False, max(1, int(self.block_seconds)), 0
            self._buckets[key] = (fails, first_ts, 0.0)
            return True, 0, max(0, self.max_attempts - fails)

    def record_success(self, client_key: str) -> None:
        with self._lock:
            self._buckets.pop(self._norm(client_key), None)


class JwtAuthManager:
    """Enforces JWT Bearer authentication across FastAPI control routes and WebSockets."""

    def __init__(self, jwt_secret: str, operator_passcode: str):
        self.jwt_secret = jwt_secret or secrets.token_hex(32)
        self._passcode_salt = secrets.token_bytes(16)
        self._passcode_hash: Optional[bytes] = (
            self._derive_passcode_hash(operator_passcode, self._passcode_salt)
            if operator_passcode
            else None
        )
        self.login_limiter = LoginRateLimiter()

    @staticmethod
    def _derive_passcode_hash(passcode: str, salt: bytes) -> bytes:
        return hashlib.scrypt(passcode.encode("utf-8"), salt=salt, n=16384, r=8, p=1, dklen=32)

    def verify_passcode(self, provided: str) -> bool:
        if self._passcode_hash is None or not isinstance(provided, str) or not provided:
            return False
        candidate = self._derive_passcode_hash(provided, self._passcode_salt)
        return hmac.compare_digest(candidate, self._passcode_hash)

    def issue_token(self, ttl_seconds: int = 43200) -> str:
        now = int(time.time())
        payload = {"sub": "operator", "role": "operator", "iat": now, "exp": now + ttl_seconds}
        tok = jwt.encode(payload, self.jwt_secret, algorithm="HS256")
        return tok.decode("utf-8") if isinstance(tok, bytes) else str(tok)

    def verify_token(self, token: Optional[str]) -> bool:
        if not token or not isinstance(token, str):
            return False
        try:
            payload = jwt.decode(
                token,
                self.jwt_secret,
                algorithms=["HS256"],
                options={"require": ["exp", "iat", "sub"]},
            )
            return payload.get("sub") == "operator" and payload.get("role") == "operator"
        except jwt.PyJWTError:
            return False


auth_manager: Optional[JwtAuthManager] = None


def configure_auth(jwt_secret: str, operator_passcode: str) -> JwtAuthManager:
    global auth_manager
    auth_manager = JwtAuthManager(jwt_secret, operator_passcode)
    return auth_manager


def extract_ws_bearer(subprotocols: List[str]) -> Optional[str]:
    """
    Extract Bearer JWT from Sec-WebSocket-Protocol entries like 'bearer.<jwt>'
    so tokens are never leaked in URL query strings or reverse-proxy access logs.
    """
    for proto in subprotocols:
        cleaned = proto.strip()
        if cleaned.startswith("bearer.") and len(cleaned) > 7:
            return cleaned[7:]
    return None


def require_operator(
    creds: Optional[HTTPAuthorizationCredentials] = Depends(bearer_scheme),
) -> None:
    if auth_manager is None or creds is None or not auth_manager.verify_token(creds.credentials):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail={
                "error": {
                    "code": "UNAUTHORIZED",
                    "message": "Token operator JWT tidak valid atau kedaluwarsa.",
                }
            },
        )
