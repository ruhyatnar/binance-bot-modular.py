import logging
import math
from decimal import Decimal, ROUND_DOWN, ROUND_HALF_UP
from typing import Any, Dict, Tuple
from binance_sdk_spot.spot import Spot

logger = logging.getLogger("BinanceRestClient")


class BinanceExecutionClient:
    """Official Binance Spot REST fallback connector with exchange filter enforcement."""

    def __init__(self, api_key: str, api_secret: str, testnet: bool = True):
        base_url = "https://testnet.binance.vision" if testnet else "https://api.binance.com"
        self.spot = Spot(api_key=api_key, api_secret=api_secret, base_url=base_url)
        self._filters_cache: Dict[str, Dict[str, Decimal]] = {}

    def get_symbol_filters(self, symbol: str) -> Dict[str, Decimal]:
        sym = symbol.upper()
        if sym in self._filters_cache:
            return self._filters_cache[sym]

        defaults = {
            "tickSize": Decimal("0.01"),
            "stepSize": Decimal("0.001"),
            "minNotional": Decimal("5.0"),
        }
        try:
            info = self.spot.exchange_info(symbol=sym)
            symbols = info.get("symbols", [])
            if symbols:
                for f in symbols[0].get("filters", []):
                    ftype = f.get("filterType")
                    if ftype == "PRICE_FILTER":
                        defaults["tickSize"] = Decimal(str(f["tickSize"])).normalize()
                    elif ftype == "LOT_SIZE":
                        defaults["stepSize"] = Decimal(str(f["stepSize"])).normalize()
                    elif ftype in ("MIN_NOTIONAL", "NOTIONAL"):
                        defaults["minNotional"] = Decimal(str(f.get("minNotional", "5.0")))
        except Exception as err:
            logger.warning("Gagal mengambil exchange_info %s (%s); memakai filter default.", sym, err)

        self._filters_cache[sym] = defaults
        return defaults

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
        return self.spot.new_order(**params)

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
        return self.spot.new_order(**params)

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
        return self.spot.new_order(**params)

    def cancel_order(self, symbol: str, order_id: int) -> Dict[str, Any]:
        return self.spot.cancel_order(symbol=symbol.upper(), orderId=order_id)

    def get_open_orders(self, symbol: str) -> list:
        return self.spot.get_open_orders(symbol=symbol.upper())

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
