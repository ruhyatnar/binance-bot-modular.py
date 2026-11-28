import asyncio
import logging
from typing import Awaitable, Callable, Dict
import httpx
from core.order_identity import next_backoff_secs

logger = logging.getLogger("TelegramRPC")


class TelegramRpcBot:
    """
    Freqtrade-pattern async Telegram RPC bot with strict chat_id allowlisting.
    Supports /status, /balance, /profit, /locks, /lock, /unlock, /pause, /resume, /panic, /help.
    """

    def __init__(
        self,
        bot_token: str,
        allowed_chat_id: str,
        command_handlers: Dict[str, Callable[[list], Awaitable[str]]],
    ):
        self.bot_token = bot_token.strip()
        self.allowed_chat_id = str(allowed_chat_id).strip()
        self.handlers = command_handlers
        self.base_url = f"https://api.telegram.org/bot{self.bot_token}"
        self.offset = 0
        self._running = False

    @property
    def enabled(self) -> bool:
        return bool(self.bot_token and self.allowed_chat_id)

    async def send_message(self, text: str) -> None:
        if not self.enabled:
            return
        try:
            async with httpx.AsyncClient(timeout=10.0) as client:
                await client.post(
                    f"{self.base_url}/sendMessage",
                    json={"chat_id": self.allowed_chat_id, "text": text},
                )
        except Exception as err:
            logger.warning("Gagal mengirim pesan Telegram: %s", err)

    async def poll_forever(self) -> None:
        if not self.enabled:
            logger.info("Telegram RPC dinonaktifkan (token/chat_id kosong).")
            return

        self._running = True
        poll_failures = 0
        logger.info("Telegram RPC listener aktif untuk chat_id terotorisasi.")
        await self.send_message("Binance Modular Bot v3 aktif. Ketik /help untuk daftar perintah.")

        async with httpx.AsyncClient(timeout=25.0) as client:
            while self._running:
                try:
                    resp = await client.get(
                        f"{self.base_url}/getUpdates",
                        params={"offset": self.offset + 1, "timeout": 15},
                    )
                    data = resp.json()
                    poll_failures = 0
                    for update in data.get("result", []):
                        self.offset = max(self.offset, int(update["update_id"]))
                        msg = update.get("message") or {}
                        chat_id = str((msg.get("chat") or {}).get("id", ""))
                        text = (msg.get("text") or "").strip()

                        # Reject any unauthorized chat_id
                        if chat_id != self.allowed_chat_id or not text.startswith("/"):
                            continue

                        parts = text.split()
                        cmd = parts[0].lower()
                        args = parts[1:]
                        handler = self.handlers.get(cmd)
                        if handler:
                            reply = await handler(args)
                        else:
                            reply = f"Perintah {cmd} tidak dikenal. Ketik /help."
                        await self.send_message(reply)
                except Exception as err:
                    delay = next_backoff_secs(poll_failures)
                    poll_failures += 1
                    logger.warning("Telegram poll retry dalam %.0fs: %s", delay, err)
                    await asyncio.sleep(delay)
