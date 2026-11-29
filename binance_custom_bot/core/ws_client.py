import logging
import time
import uuid
from typing import Any, Dict, Optional, Tuple
from unicorn_binance_websocket_api import BinanceWebSocketApiManager
from core.hardening import classify_exchange_error
from core.order_identity import next_backoff_secs
from core.rest_client import BinanceExecutionClient

logger = logging.getLogger("SpeedExecutionEngine")


class _WsExchangeError(RuntimeError):
    def __init__(self, code: Any, message: str):
        self.code = code
        super().__init__(f"WS API error [code={code}]: {message}")


class SpeedExecutionEngine:
    """
    Hybrid Low-Latency Executor:
    - Primary Fast Path: UNICORN Binance WebSocket API (picows transport)
    - Failover Path    : Official Binance REST SDK (binance-sdk-spot)
    Supports semantic clientOrderId and exponential backoff WS API reconnects.
    """

    def __init__(self, api_key: str, api_secret: str, testnet: bool = True):
        self.api_key = api_key
        self.api_secret = api_secret
        self.testnet = testnet
        self.exchange = "binance.com-testnet" if testnet else "binance.com"

        self.fallback_rest = BinanceExecutionClient(
            api_key=api_key, api_secret=api_secret, testnet=testnet
        )
        self.ubwa = BinanceWebSocketApiManager(
            exchange=self.exchange,
            enable_websocket_api=True,
            high_performance=True,
        )
        self.ws_stream_id = None
        self._reconnect_attempt = 0
        self._next_reconnect_ts = 0.0
        self.init_ws_connection()

    def init_ws_connection(self) -> None:
        now = time.time()
        if now < self._next_reconnect_ts:
            return
        try:
            self.ws_stream_id = self.ubwa.create_websocket_api_connection(
                api_key=self.api_key,
                api_secret=self.api_secret,
            )
            self._reconnect_attempt = 0
            self._next_reconnect_ts = 0.0
            logger.info("WebSocket API Connection aktif. Stream ID: %s", self.ws_stream_id)
        except Exception as err:
            delay = next_backoff_secs(self._reconnect_attempt)
            self._reconnect_attempt += 1
            self._next_reconnect_ts = now + delay
            logger.error(
                "Inisialisasi WebSocket API gagal (%s). Coba lagi dalam %.0fs (fallback REST aktif).",
                err,
                delay,
            )

    def ensure_ws_connection(self) -> None:
        if not self.ws_stream_id or not self.ubwa.is_stream_active(self.ws_stream_id):
            self.init_ws_connection()

    @staticmethod
    def _extract_ws_result(resp: Any) -> Optional[Dict[str, Any]]:
        """
        Unwrap Binance WebSocket API JSON-RPC envelopes (`{"status": 200, "result": {...}}`)
        and raise `_WsExchangeError` on explicit Binance error envelopes so fatal rejects
        are never blindly retried as duplicate REST orders.
        """
        if not isinstance(resp, dict):
            return None
        if isinstance(resp.get("error"), dict):
            err = resp["error"]
            raise _WsExchangeError(err.get("code", resp.get("status")), str(err.get("msg", err)))
        if "result" in resp:
            status_code = resp.get("status", 200)
            if isinstance(status_code, int) and status_code >= 400:
                raise _WsExchangeError(status_code, str(resp))
            result = resp.get("result")
            return dict(result) if isinstance(result, dict) else None
        return dict(resp)

    @staticmethod
    def parse_fill(resp: Dict[str, Any], fallback_price: float) -> Tuple[int, float, float]:
        order_id = int(resp.get("orderId") or 0)
        executed_qty = float(resp.get("executedQty") or 0.0)
        cum_quote = float(resp.get("cummulativeQuoteQty") or 0.0)
        avg_price = (cum_quote / executed_qty) if (executed_qty > 0 and cum_quote > 0) else float(fallback_price)
        return order_id, executed_qty, avg_price

    def place_fast_market_buy(
        self, symbol: str, quote_quantity: float, new_client_order_id: str = ""
    ) -> Dict[str, Any]:
        req_id = str(uuid.uuid4())
        self.ensure_ws_connection()
        if self.ws_stream_id and self.ubwa.is_stream_active(self.ws_stream_id):
            try:
                params: Dict[str, Any] = {
                    "symbol": symbol.upper(),
                    "side": "BUY",
                    "type": "MARKET",
                    "quoteOrderQty": round(quote_quantity, 2),
                }
                if new_client_order_id:
                    params["newClientOrderId"] = new_client_order_id[:36]
                raw = self.ubwa.send_websocket_api_request(
                    stream_id=self.ws_stream_id,
                    method="order.place",
                    params=params,
                    request_id=req_id,
                )
                res = self._extract_ws_result(raw)
                if res and res.get("orderId"):
                    self.fallback_rest.weight_guard.record_estimated_weight(1)
                    res["_transport"] = "WS_API"
                    res["clientOrderId"] = res.get("clientOrderId") or new_client_order_id
                    return res
            except _WsExchangeError as ws_err:
                if classify_exchange_error(ws_err).severity == "FATAL":
                    raise
                logger.warning("WS Market Buy transient (%s). Beralih ke REST...", ws_err)
            except Exception as err:
                logger.warning("WS Market Buy gagal (%s). Beralih ke REST...", err)

        res = self.fallback_rest.execute_market_buy(symbol, quote_quantity, new_client_order_id)
        res["_transport"] = "REST_FALLBACK"
        res["clientOrderId"] = res.get("clientOrderId") or new_client_order_id
        return res

    def place_fast_market_sell(
        self, symbol: str, quantity: float, new_client_order_id: str = ""
    ) -> Dict[str, Any]:
        qty_str = self.fallback_rest.format_quantity(symbol, quantity)
        self.ensure_ws_connection()
        if self.ws_stream_id and self.ubwa.is_stream_active(self.ws_stream_id):
            try:
                params: Dict[str, Any] = {
                    "symbol": symbol.upper(),
                    "side": "SELL",
                    "type": "MARKET",
                    "quantity": qty_str,
                }
                if new_client_order_id:
                    params["newClientOrderId"] = new_client_order_id[:36]
                raw = self.ubwa.send_websocket_api_request(
                    stream_id=self.ws_stream_id,
                    method="order.place",
                    params=params,
                    request_id=str(uuid.uuid4()),
                )
                res = self._extract_ws_result(raw)
                if res and res.get("orderId"):
                    self.fallback_rest.weight_guard.record_estimated_weight(1)
                    res["_transport"] = "WS_API"
                    res["clientOrderId"] = res.get("clientOrderId") or new_client_order_id
                    return res
            except _WsExchangeError as ws_err:
                if classify_exchange_error(ws_err).severity == "FATAL":
                    raise
                logger.warning("WS Market Sell transient (%s). Beralih ke REST...", ws_err)
            except Exception as err:
                logger.warning("WS Market Sell gagal (%s). Beralih ke REST...", err)

        res = self.fallback_rest.execute_market_sell(symbol, quantity, new_client_order_id)
        res["_transport"] = "REST_FALLBACK"
        res["clientOrderId"] = res.get("clientOrderId") or new_client_order_id
        return res

    def place_fast_limit_sell(
        self, symbol: str, quantity: float, price: float, new_client_order_id: str = ""
    ) -> Dict[str, Any]:
        qty_str, price_str = self.fallback_rest.format_order_params(symbol, quantity, price)
        self.ensure_ws_connection()
        if self.ws_stream_id and self.ubwa.is_stream_active(self.ws_stream_id):
            try:
                params: Dict[str, Any] = {
                    "symbol": symbol.upper(),
                    "side": "SELL",
                    "type": "LIMIT",
                    "timeInForce": "GTC",
                    "quantity": qty_str,
                    "price": price_str,
                }
                if new_client_order_id:
                    params["newClientOrderId"] = new_client_order_id[:36]
                raw = self.ubwa.send_websocket_api_request(
                    stream_id=self.ws_stream_id,
                    method="order.place",
                    params=params,
                    request_id=str(uuid.uuid4()),
                )
                res = self._extract_ws_result(raw)
                if res and res.get("orderId"):
                    self.fallback_rest.weight_guard.record_estimated_weight(1)
                    res["_transport"] = "WS_API"
                    res["clientOrderId"] = res.get("clientOrderId") or new_client_order_id
                    return res
            except _WsExchangeError as ws_err:
                if classify_exchange_error(ws_err).severity == "FATAL":
                    raise
                logger.warning("WS Limit Sell transient (%s). Beralih ke REST...", ws_err)
            except Exception as err:
                logger.warning("WS Limit Sell gagal (%s). Beralih ke REST...", err)

        res = self.fallback_rest.place_limit_sell(symbol, quantity, price, new_client_order_id)
        res["_transport"] = "REST_FALLBACK"
        res["clientOrderId"] = res.get("clientOrderId") or new_client_order_id
        return res

    def cancel_order(self, symbol: str, order_id: int) -> Dict[str, Any]:
        if self.ws_stream_id and self.ubwa.is_stream_active(self.ws_stream_id):
            try:
                raw = self.ubwa.send_websocket_api_request(
                    stream_id=self.ws_stream_id,
                    method="order.cancel",
                    params={"symbol": symbol.upper(), "orderId": int(order_id)},
                    request_id=str(uuid.uuid4()),
                )
                res = self._extract_ws_result(raw)
                if res and (res.get("orderId") or res.get("status")):
                    self.fallback_rest.weight_guard.record_estimated_weight(1)
                    return res
            except _WsExchangeError as ws_err:
                if classify_exchange_error(ws_err).severity == "FATAL":
                    raise
            except Exception:
                pass
        return self.fallback_rest.cancel_order(symbol, order_id)

    def stop(self) -> None:
        try:
            self.ubwa.stop_manager_with_all_streams()
        except Exception:
            pass
