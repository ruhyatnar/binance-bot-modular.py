import asyncio
import hashlib
import hmac
import json
import logging
import time
import urllib.parse
import uuid
from typing import Any, Awaitable, Callable, Dict, Optional

import websockets

logger = logging.getLogger("UserDataStream")


class UserDataStreamClient:
    """
    Binance Spot User Data Stream client (executionReport & outboundAccountPosition)
    using the modern WebSocket API v3 `userDataStream.subscribe.signature` (HMAC-SHA256) protocol
    (replacing the retired REST `/api/v3/userDataStream` listenKey endpoint).
    Never logs raw API secret or HMAC signatures.
    """

    def __init__(
        self,
        api_key: str,
        api_secret: str = "",
        testnet: bool = True,
        on_event: Optional[Callable[[Dict[str, Any]], Awaitable[None]]] = None,
        on_status_change: Optional[Callable[[bool], None]] = None,
    ):
        self.api_key = (api_key or "").strip()
        self.api_secret = (api_secret or "").strip()
        self.testnet = testnet
        self.on_event = on_event
        self.on_status_change = on_status_change
        self.connected = False
        self._stopped = False

    @property
    def ws_api_url(self) -> str:
        return (
            "wss://ws-api.testnet.binance.vision/ws-api/v3"
            if self.testnet
            else "wss://ws-api.binance.com:443/ws-api/v3"
        )

    def _set_connected(self, value: bool) -> None:
        self.connected = value
        if self.on_status_change:
            self.on_status_change(value)

    def _build_subscribe_request(self, req_id: str) -> Dict[str, Any]:
        params: Dict[str, Any] = {
            "apiKey": self.api_key,
            "recvWindow": 5000,
            "timestamp": int(time.time() * 1000),
        }
        qs = "&".join(f"{k}={urllib.parse.quote(str(params[k]), safe='')}" for k in sorted(params))
        params["signature"] = hmac.new(
            self.api_secret.encode("utf-8"), qs.encode("utf-8"), hashlib.sha256
        ).hexdigest()
        return {
            "id": req_id,
            "method": "userDataStream.subscribe.signature",
            "params": params,
        }

    @staticmethod
    def unwrap_event(msg: Dict[str, Any]) -> Dict[str, Any]:
        """Unwrap WS API v3 `{subscriptionId, event: {...}}` frames cleanly."""
        nested = msg.get("event")
        return nested if isinstance(nested, dict) else msg

    def stop(self) -> None:
        self._stopped = True
        self._set_connected(False)

    async def run_forever(self) -> None:
        if not self.api_key or not self.api_secret:
            logger.info("User Data Stream dinonaktifkan (API key/secret kosong).")
            return
        backoff = 2.0
        while not self._stopped:
            try:
                async with websockets.connect(self.ws_api_url, ping_interval=20, ping_timeout=20) as ws:
                    sub_id = str(uuid.uuid4())
                    await ws.send(json.dumps(self._build_subscribe_request(sub_id)))

                    async for raw in ws:
                        if self._stopped:
                            break
                        try:
                            msg = json.loads(raw)
                        except Exception:
                            continue
                        if not isinstance(msg, dict):
                            continue

                        if msg.get("id") == sub_id:
                            if msg.get("status") == 200:
                                self._set_connected(True)
                                backoff = 2.0
                                logger.info(
                                    "Binance User Data Stream WS API v3 (executionReport) terhubung (%s).",
                                    "Testnet" if self.testnet else "Mainnet",
                                )
                            else:
                                err_info = msg.get("error") if isinstance(msg.get("error"), dict) else {}
                                raise RuntimeError(
                                    f"Subscribe ditolak ({err_info.get('code', msg.get('status'))})"
                                )
                            continue

                        ev_obj = self.unwrap_event(msg)
                        ev = ev_obj.get("e")
                        if ev in ("eventStreamTerminated", "listenKeyExpired"):
                            logger.warning("User Data Stream diakhiri server (%s); menyambungkan ulang...", ev)
                            break
                        if self.on_event and ev in ("executionReport", "outboundAccountPosition"):
                            await self.on_event(ev_obj)
            except asyncio.CancelledError:
                raise
            except Exception as err:
                logger.warning("User Data Stream terputus (%s), retry dalam %.0fs.", type(err).__name__, backoff)
            finally:
                self._set_connected(False)
            if not self._stopped:
                await asyncio.sleep(backoff)
                backoff = min(30.0, backoff * 2.0)
