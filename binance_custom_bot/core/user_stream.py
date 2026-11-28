import asyncio
import json
import logging
from typing import Any, Awaitable, Callable, Dict, Optional

import httpx
import websockets

logger = logging.getLogger("UserDataStream")


class UserDataStreamClient:
    """
    Binance Spot User Data Stream client (executionReport & outboundAccountPosition):
    - Creates listenKey via POST /api/v3/userDataStream (X-MBX-APIKEY header only)
    - Renews listenKey every 25 minutes via PUT /api/v3/userDataStream
    - Streams real-time order fills/cancellations & USDT balance updates with exponential backoff
    - Never logs raw listenKey or API credentials.
    """

    def __init__(
        self,
        api_key: str,
        testnet: bool = True,
        on_event: Optional[Callable[[Dict[str, Any]], Awaitable[None]]] = None,
        on_status_change: Optional[Callable[[bool], None]] = None,
    ):
        self.api_key = (api_key or "").strip()
        self.testnet = testnet
        self.on_event = on_event
        self.on_status_change = on_status_change
        self.connected = False
        self._stopped = False

    @property
    def rest_base(self) -> str:
        return "https://testnet.binance.vision" if self.testnet else "https://api.binance.com"

    @property
    def ws_base(self) -> str:
        return "wss://stream.testnet.binance.vision/ws" if self.testnet else "wss://stream.binance.com:9443/ws"

    def _set_connected(self, value: bool) -> None:
        self.connected = value
        if self.on_status_change:
            self.on_status_change(value)

    async def _create_listen_key(self, client: httpx.AsyncClient) -> str:
        res = await client.post(
            f"{self.rest_base}/api/v3/userDataStream",
            headers={"X-MBX-APIKEY": self.api_key},
            timeout=10.0,
        )
        res.raise_for_status()
        data = res.json()
        key = data.get("listenKey")
        if not key:
            raise RuntimeError("Binance tidak mengembalikan listenKey")
        return str(key)

    async def _keepalive_loop(self, client: httpx.AsyncClient, listen_key: str) -> None:
        while not self._stopped:
            await asyncio.sleep(25 * 60)
            res = await client.put(
                f"{self.rest_base}/api/v3/userDataStream",
                params={"listenKey": listen_key},
                headers={"X-MBX-APIKEY": self.api_key},
                timeout=10.0,
            )
            if res.status_code != 200:
                logger.warning("Keepalive User Data Stream gagal (HTTP %s).", res.status_code)
                break

    def stop(self) -> None:
        self._stopped = True
        self._set_connected(False)

    async def run_forever(self) -> None:
        if not self.api_key:
            return
        backoff = 2.0
        async with httpx.AsyncClient() as http_client:
            while not self._stopped:
                keepalive_task: Optional[asyncio.Task] = None
                try:
                    listen_key = await self._create_listen_key(http_client)
                    ws_url = f"{self.ws_base}/{listen_key}"
                    async with websockets.connect(ws_url, ping_interval=20, ping_timeout=20) as ws:
                        self._set_connected(True)
                        backoff = 2.0
                        logger.info(
                            "Binance User Data Stream (executionReport) terhubung (%s).",
                            "Testnet" if self.testnet else "Mainnet",
                        )
                        keepalive_task = asyncio.create_task(self._keepalive_loop(http_client, listen_key))
                        async for raw in ws:
                            if self._stopped:
                                break
                            try:
                                msg = json.loads(raw)
                            except Exception:
                                continue
                            if self.on_event and msg.get("e") in ("executionReport", "outboundAccountPosition"):
                                await self.on_event(msg)
                except Exception as err:
                    logger.warning("User Data Stream terputus (%s), retry dalam %.0fs.", type(err).__name__, backoff)
                finally:
                    self._set_connected(False)
                    if keepalive_task is not None:
                        keepalive_task.cancel()
                if not self._stopped:
                    await asyncio.sleep(backoff)
                    backoff = min(30.0, backoff * 2.0)
