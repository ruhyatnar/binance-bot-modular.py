import time
from typing import Dict, Tuple
import numpy as np
import pandas as pd
from binance.client import Client


class HistoricalIndicatorEngine:
    """
    Loads historical klines via python-binance with TTL caching to respect Binance API weight limits,
    and computes RSI-14, ATR-14, and Bollinger Bands (20, 2).
    """

    def __init__(self, api_key: str, api_secret: str, testnet: bool = True, cache_ttl: int = 30):
        self.client = Client(api_key, api_secret, testnet=testnet)
        self.cache_ttl = cache_ttl
        self._cache: Dict[str, Tuple[float, Dict[str, float]]] = {}

    def get_indicators(self, symbol: str, interval: str = "1m", limit: int = 50) -> Dict[str, float]:
        sym = symbol.upper()
        now = time.time()
        cached = self._cache.get(sym)
        if cached and (now - cached[0]) < self.cache_ttl:
            return cached[1]

        klines = self.client.get_klines(symbol=sym, interval=interval, limit=limit)
        df = pd.DataFrame(
            klines,
            columns=[
                "open_time", "open", "high", "low", "close", "volume",
                "close_time", "quote_vol", "trades", "taker_base", "taker_quote", "ignore",
            ],
        )
        for col in ("open", "high", "low", "close"):
            df[col] = df[col].astype(float)

        delta = df["close"].diff()
        gain = delta.clip(lower=0).rolling(14).mean()
        loss = (-delta.clip(upper=0)).rolling(14).mean()
        rs = gain / loss.replace(0, np.nan)
        rsi = float((100 - (100 / (1 + rs))).iloc[-1]) if not rs.isna().iloc[-1] else 50.0

        tr = pd.concat(
            [
                df["high"] - df["low"],
                (df["high"] - df["close"].shift()).abs(),
                (df["low"] - df["close"].shift()).abs(),
            ],
            axis=1,
        ).max(axis=1)
        atr = float(tr.rolling(14).mean().iloc[-1])

        ma20 = df["close"].rolling(20).mean().iloc[-1]
        std20 = df["close"].rolling(20).std().iloc[-1]
        metrics = {
            "rsi14": round(rsi, 2),
            "atr14": round(atr, 4),
            "bb_upper": round(float(ma20 + 2 * std20), 4),
            "bb_middle": round(float(ma20), 4),
            "bb_lower": round(float(ma20 - 2 * std20), 4),
        }
        self._cache[sym] = (now, metrics)
        return metrics
