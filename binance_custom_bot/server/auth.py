import hmac
import secrets
import time
from typing import List, Optional
import jwt
from fastapi import Depends, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

bearer_scheme = HTTPBearer(auto_error=False)
WS_CONSOLE_SUBPROTOCOL = "binance-console"


class JwtAuthManager:
    """Enforces JWT Bearer authentication across FastAPI control routes and WebSockets."""

    def __init__(self, jwt_secret: str, operator_passcode: str):
        self.jwt_secret = jwt_secret or secrets.token_hex(32)
        self.operator_passcode = operator_passcode

    def verify_passcode(self, provided: str) -> bool:
        if not self.operator_passcode:
            return False
        return hmac.compare_digest(provided.encode("utf-8"), self.operator_passcode.encode("utf-8"))

    def issue_token(self, ttl_seconds: int = 43200) -> str:
        now = int(time.time())
        payload = {"sub": "operator", "role": "operator", "iat": now, "exp": now + ttl_seconds}
        return jwt.encode(payload, self.jwt_secret, algorithm="HS256")

    def verify_token(self, token: Optional[str]) -> bool:
        if not token:
            return False
        try:
            jwt.decode(token, self.jwt_secret, algorithms=["HS256"])
            return True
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
