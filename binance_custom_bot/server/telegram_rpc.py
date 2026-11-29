import asyncio
import logging
from typing import Any, Awaitable, Callable, Dict, Optional
import httpx
from core.ops_readiness import AlertThrottler
from core.order_identity import next_backoff_secs

logger = logging.getLogger("TelegramRPC")


class TelegramRpcBot:
    """
    Freqtrade-pattern async Telegram RPC bot with strict chat_id allowlisting.
    Supports /status, /health, /readiness, /watches, /balance, /profit, /locks, /lock, /unlock, /pause, /resume, /panic, /help.
    """

    def __init__(
        self,
        bot_token: str,
        allowed_chat_id: str,
        command_handlers: Dict[str, Callable[[list], Awaitable[str]]],
        alert_cooldown_sec: float = 30.0,
    ):
        self.bot_token = bot_token.strip()
        self.allowed_chat_id = str(allowed_chat_id).strip()
        self.handlers = command_handlers
        self.base_url = f"https://api.telegram.org/bot{self.bot_token}"
        self.offset = 0
        self._running = False
        self.throttler = AlertThrottler(cooldown_sec=alert_cooldown_sec)

    @property
    def enabled(self) -> bool:
        return bool(self.bot_token and self.allowed_chat_id)

    def _redact_secret(self, err: Any) -> str:
        msg = str(err)
        if self.bot_token:
            msg = msg.replace(self.bot_token, "***")
        return msg

    def stop(self) -> None:
        self._running = False

    async def send_message(
        self,
        text: str,
        dedupe_key: Optional[str] = None,
        force: bool = True,
    ) -> bool:
        if not self.enabled:
            return False
        key = dedupe_key or text[:64]
        if not self.throttler.should_send(key, force=force):
            return False
        try:
            async with httpx.AsyncClient(timeout=10.0) as client:
                resp = await client.post(
                    f"{self.base_url}/sendMessage",
                    json={"chat_id": self.allowed_chat_id, "text": text},
                )
                resp.raise_for_status()
                body = resp.json()
                if not isinstance(body, dict) or not body.get("ok"):
                    logger.warning(
                        "Telegram sendMessage ditolak: %s",
                        body.get("description") if isinstance(body, dict) else "invalid response",
                    )
                    return False
            return True
        except Exception as err:
            logger.warning("Gagal mengirim pesan Telegram: %s", self._redact_secret(err))
            return False

    async def _handle_update(self, update: Dict[str, Any]) -> None:
        if not isinstance(update, dict):
            return
        if update.get("update_id") is not None:
            try:
                self.offset = max(self.offset, int(update["update_id"]))
            except (TypeError, ValueError):
                pass
        msg = update.get("message") or {}
        if not isinstance(msg, dict):
            return
        chat_id = str((msg.get("chat") or {}).get("id", ""))
        text = (msg.get("text") or "").strip()

        # Reject any unauthorized chat_id
        if chat_id != self.allowed_chat_id or not text.startswith("/"):
            return

        parts = text.split()
        cmd = parts[0].split("@", 1)[0].lower()
        args = parts[1:]
        handler = self.handlers.get(cmd)
        if handler:
            try:
                reply = await handler(args)
            except Exception as cmd_err:
                logger.warning("Error menjalankan perintah %s: %s", cmd, self._redact_secret(cmd_err))
                reply = f"Gagal menjalankan {cmd}: {type(cmd_err).__name__}"
        else:
            reply = f"Perintah {cmd} tidak dikenal. Ketik /help."
        await self.send_message(reply)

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
                    resp.raise_for_status()
                    data = resp.json()
                    if not isinstance(data, dict) or not data.get("ok"):
                        desc = data.get("description", "Telegram getUpdates error") if isinstance(data, dict) else "invalid payload"
                        raise RuntimeError(str(desc))
                    poll_failures = 0
                    for update in data.get("result", []):
                        await self._handle_update(update)
                except asyncio.CancelledError:
                    self._running = False
                    raise
                except Exception as err:
                    delay = next_backoff_secs(poll_failures)
                    poll_failures += 1
                    logger.warning("Telegram poll retry dalam %.0fs: %s", delay, self._redact_secret(err))
                    await asyncio.sleep(delay)
