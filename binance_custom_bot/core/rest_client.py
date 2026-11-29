import logging
import math
from decimal import Decimal, ROUND_DOWN, ROUND_HALF_UP
from typing import Any, Dict, List, Optional, Tuple
from binance_sdk_spot.spot import Spot
from core.hardening import ApiWeightGuard, ExchangeFilterCache

logger = logging.getLogger("BinanceRestClient")


class BinanceExecutionClient:
    """Official Binance Spot REST fallback connector with TTL exchangeInfo cache & API weight guard."""

    def __init__(
        self,
        api_key: str,
        api_secret: str,
        testnet: bool = True,
        api_weight_limit_pct: float = 80.0,
    ):
        base_url = "https://testnet.binance.vision" if testnet else "https://api.binance.com"
        self.spot = Spot(api_key=api_key, api_secret=api_secret, base_url=base_url)
        self.filter_cache = ExchangeFilterCache(ttl_seconds=3600.0)
        self.weight_guard = ApiWeightGuard(max_weight_1m=6000, limit_pct=api_weight_limit_pct)

    def _record_response_weight(self, resp: Any, fallback_weight: int = 1) -> None:
        headers = getattr(resp, "headers", None)
        if isinstance(headers, dict):
            w = headers.get("x-mbx-used-weight-1m") or headers.get("X-MBX-USED-WEIGHT-1M")
            if w is not None:
                self.weight_guard.record_header_weight(w)
                return
        self.weight_guard.record_estimated_weight(fallback_weight)

    def refresh_exchange_filters(self, symbols: Optional[List[str]] = None, force: bool = False) -> int:
        if not force and not self.filter_cache.is_expired():
            return 0
        try:
            kwargs: Dict[str, Any] = {}
            if symbols:
                clean = list(dict.fromkeys(s.strip().upper() for s in symbols if s.strip()))
                if len(clean) == 1:
                    kwargs["symbol"] = clean[0]
                elif len(clean) > 1:
                    kwargs["symbols"] = clean
            info = self.spot.exchange_info(**kwargs)
            self._record_response_weight(info, fallback_weight=20)
            return self.filter_cache.update_from_exchange_info(info)
        except Exception as err:
            logger.warning("Gagal menyegarkan exchange_info (%s); memakai cache/fallback.", err)
            return 0

    def get_symbol_filters(self, symbol: str) -> Dict[str, Decimal]:
        sym = symbol.upper()
        if self.filter_cache.is_expired():
            self.refresh_exchange_filters([sym], force=False)
        return self.filter_cache.get_filter(sym)

    def format_order_params(self, symbol: str, quantity: float, price: float) -> Tuple[str, str]:
        flt = self.get_symbol_filters(symbol)
        q_dec = (Decimal(str(quantity)) / flt["stepSize"]).to_integral_value(rounding=ROUND_DOWN) * flt["stepSize"]
        p_dec = (Decimal(str(price)) / flt["tickSize"]).to_integral_value(rounding=ROUND_HALF_UP) * flt["tickSize"]
        if q_dec * p_dec < flt["minNotional"]:
            raise ValueError(f"Order {symbol} di bawah MIN_NOTIONAL ({flt['minNotional']} USDT)")
        return format(q_dec.normalize(), "f"), format(p_dec.normalize(), "f")

    def execute_market_buy(
        self, symbol: str, quote_amount: float, new_client_order_id: str = ""
    ) -> Dict[str, Any]:
        params: Dict[str, Any] = {
            "symbol": symbol.upper(),
            "side": "BUY",
            "type": "MARKET",
            "quoteOrderQty": round(quote_amount, 2),
        }
        if new_client_order_id:
            params["newClientOrderId"] = new_client_order_id[:36]
        res = self.spot.new_order(**params)
        self._record_response_weight(res, fallback_weight=1)
        return res

    def execute_market_sell(
        self, symbol: str, quantity: float, new_client_order_id: str = ""
    ) -> Dict[str, Any]:
        flt = self.get_symbol_filters(symbol)
        q_dec = (Decimal(str(quantity)) / flt["stepSize"]).to_integral_value(rounding=ROUND_DOWN) * flt["stepSize"]
        params: Dict[str, Any] = {
            "symbol": symbol.upper(),
            "side": "SELL",
            "type": "MARKET",
            "quantity": format(q_dec.normalize(), "f"),
        }
        if new_client_order_id:
            params["newClientOrderId"] = new_client_order_id[:36]
        res = self.spot.new_order(**params)
        self._record_response_weight(res, fallback_weight=1)
        return res

    def place_limit_sell(
        self, symbol: str, quantity: float, price: float, new_client_order_id: str = ""
    ) -> Dict[str, Any]:
        qty_str, price_str = self.format_order_params(symbol, quantity, price)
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
        res = self.spot.new_order(**params)
        self._record_response_weight(res, fallback_weight=1)
        return res

    def cancel_order(self, symbol: str, order_id: int) -> Dict[str, Any]:
        res = self.spot.cancel_order(symbol=symbol.upper(), orderId=order_id)
        self._record_response_weight(res, fallback_weight=1)
        return res

    def get_open_orders(self, symbol: str) -> list:
        res = self.spot.get_open_orders(symbol=symbol.upper())
        self._record_response_weight(res, fallback_weight=6)
        return res

    def get_my_trades_bounded(
        self, symbol: str, limit: int = 500, max_pages: int = 5
    ) -> list:
        """
        Bounded pagination over Binance /api/v3/myTrades (capped at max_pages=5)
        to avoid runaway REST rate-limit consumption during reconciliation.
        """
        sym = symbol.upper()
        collected = []
        from_id = None
        for _ in range(max(1, min(max_pages, 5))):
            kwargs: Dict[str, Any] = {"symbol": sym, "limit": min(1000, max(1, limit))}
            if from_id is not None:
                kwargs["fromId"] = from_id
            page = self.spot.my_trades(**kwargs)
            if not page:
                break
            collected.extend(page)
            if len(page) < kwargs["limit"]:
                break
            last_id = page[-1].get("id")
            if last_id is None:
                break
            from_id = int(last_id) + 1
        return collected

    def get_account_balances(self) -> Dict[str, float]:
        account = self.spot.account()
        balances: Dict[str, float] = {}
        for asset in account.get("balances", []):
            free = float(asset.get("free", 0.0))
            if free > 0 and not math.isnan(free):
                balances[asset.get("asset")] = free
        return balances
