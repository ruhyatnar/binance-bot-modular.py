"""
Optional Ed25519 WS-API v3 `session.logon` authentication sidecar (Opsi A Hybrid).

Preserves UNICORN (`unicorn-binance-websocket-api` + `picows`) and HMAC-SHA256 as the default
execution path, and activates Ed25519 `session.logon` only when explicitly enabled with a
PKCS#8 Ed25519 private key PEM (`cryptography` library).
"""

import base64
import time
from pathlib import Path
from typing import Any, Dict, Optional

try:
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey
    from cryptography.hazmat.primitives.serialization import load_pem_private_key, load_pem_public_key

    HAS_ED25519 = True
except ImportError:  # pragma: no cover - optional dependency
    Ed25519PrivateKey = None  # type: ignore[assignment]
    Ed25519PublicKey = None  # type: ignore[assignment]
    load_pem_private_key = None  # type: ignore[assignment]
    load_pem_public_key = None  # type: ignore[assignment]
    HAS_ED25519 = False


def build_canonical_query_string(params: Dict[str, Any]) -> str:
    return "&".join(f"{k}={params[k]}" for k in sorted(params.keys()))


def load_ed25519_private_key(pem_bytes_or_path: Any):
    if not HAS_ED25519:
        raise RuntimeError(
            "Paket 'cryptography' diperlukan untuk mode Ed25519 session.logon (pip install cryptography)."
        )
    if isinstance(pem_bytes_or_path, (str, Path)):
        raw_str = str(pem_bytes_or_path)
        if "BEGIN " in raw_str:
            pem_bytes = raw_str.encode("utf-8")
        else:
            pem_bytes = Path(raw_str).read_bytes()
    else:
        pem_bytes = bytes(pem_bytes_or_path)
    key = load_pem_private_key(pem_bytes, password=None)
    if not isinstance(key, Ed25519PrivateKey):
        raise ValueError("Kunci privat PEM bukan tipe Ed25519.")
    return key


def sign_ed25519_payload(payload: str, private_key_or_pem: Any) -> str:
    if not HAS_ED25519:
        raise RuntimeError("Paket 'cryptography' tidak terpasang.")
    key = (
        private_key_or_pem
        if isinstance(private_key_or_pem, Ed25519PrivateKey)
        else load_ed25519_private_key(private_key_or_pem)
    )
    sig = key.sign(payload.encode("utf-8"))
    return base64.b64encode(sig).decode("ascii")


def verify_ed25519_signature(payload: str, signature_b64: str, public_key_or_pem: Any) -> bool:
    if not HAS_ED25519:
        return False
    try:
        if isinstance(public_key_or_pem, Ed25519PublicKey):
            pub = public_key_or_pem
        else:
            raw = (
                public_key_or_pem.encode("utf-8")
                if isinstance(public_key_or_pem, str)
                else bytes(public_key_or_pem)
            )
            pub = load_pem_public_key(raw)
        pub.verify(base64.b64decode(signature_b64), payload.encode("utf-8"))
        return True
    except Exception:
        return False


def build_ed25519_session_logon(
    api_key: str,
    private_key_or_pem: Any,
    timestamp_ms: Optional[int] = None,
    request_id: Optional[str] = None,
) -> Dict[str, Any]:
    ts = int(time.time() * 1000) if timestamp_ms is None else int(timestamp_ms)
    base_params = {"apiKey": api_key.strip(), "timestamp": ts}
    canonical = build_canonical_query_string(base_params)
    signature = sign_ed25519_payload(canonical, private_key_or_pem)
    return {
        "id": request_id or f"logon_{ts}",
        "method": "session.logon",
        "params": {
            "apiKey": base_params["apiKey"],
            "timestamp": ts,
            "signature": signature,
        },
    }
