import math
import time
from typing import Any, Dict, List, Optional, Tuple
from binance.client import Client


def _ema_series(values: List[float], period: int) -> List[float]:
    if not values:
        return []
    k = 2.0 / (period + 1)
    out = [values[0]]
    for val in values[1:]:
        out.append(val * k + out[-1] * (1.0 - k))
    return out


def compute_indicators_from_candles(candles: List[Dict[str, float]]) -> Dict[str, float]:
    """
    Pure Python technical indicator calculator (dependency-light for fast live ticks & backtesting):
    RSI-14, ATR-14, Bollinger Bands (20, 2), EMA-9/21, MACD (12, 26, 9), ADX-14, Volume Spike Ratio.
    """
    if len(candles) < 2:
        p = float(candles[0]["close"]) if candles else 0.0
        return {
            "rsi14": 50.0,
            "atr14": 0.0,
            "bb_upper": p,
            "bb_middle": p,
            "bb_lower": p,
            "ema9": p,
            "ema21": p,
            "macd_line": 0.0,
            "macd_signal": 0.0,
            "macd_histogram": 0.0,
            "adx14": 0.0,
            "volume_spike_ratio": 1.0,
        }

    closes = [float(c["close"]) for c in candles]

    # RSI-14
    rsi_period = min(14, len(candles) - 1)
    gains = 0.0
    losses = 0.0
    for i in range(len(candles) - rsi_period, len(candles)):
        diff = closes[i] - closes[i - 1]
        if diff >= 0:
            gains += diff
        else:
            losses += abs(diff)
    avg_gain = gains / rsi_period
    avg_loss = losses / rsi_period
    rsi14 = (50.0 if avg_gain == 0 else 100.0) if avg_loss == 0 else (100.0 - 100.0 / (1.0 + avg_gain / avg_loss))

    # ATR-14 & ADX-14
    atr_period = min(14, len(candles) - 1)
    tr_sum = 0.0
    plus_dm = 0.0
    minus_dm = 0.0
    for i in range(len(candles) - atr_period, len(candles)):
        cur = candles[i]
        prev = candles[i - 1]
        tr = max(
            float(cur["high"]) - float(cur["low"]),
            abs(float(cur["high"]) - float(prev["close"])),
            abs(float(cur["low"]) - float(prev["close"])),
        )
        tr_sum += tr
        up_move = float(cur["high"]) - float(prev["high"])
        down_move = float(prev["low"]) - float(cur["low"])
        if up_move > down_move and up_move > 0:
            plus_dm += up_move
        if down_move > up_move and down_move > 0:
            minus_dm += down_move
    atr14 = tr_sum / atr_period
    plus_di = (plus_dm / tr_sum) * 100.0 if tr_sum > 0 else 0.0
    minus_di = (minus_dm / tr_sum) * 100.0 if tr_sum > 0 else 0.0
    di_sum = plus_di + minus_di
    adx14 = (abs(plus_di - minus_di) / di_sum) * 100.0 if di_sum > 0 else 0.0

    # Bollinger Bands (20, 2)
    bb_slice = closes[-20:]
    bb_mid = sum(bb_slice) / len(bb_slice)
    variance = sum((v - bb_mid) ** 2 for v in bb_slice) / len(bb_slice)
    std20 = math.sqrt(variance)

    # EMA 9/21 & MACD (12, 26, 9)
    ema9 = _ema_series(closes, 9)[-1]
    ema21 = _ema_series(closes, 21)[-1]
    ema12 = _ema_series(closes, 12)
    ema26 = _ema_series(closes, 26)
    macd_series = [a - b for a, b in zip(ema12, ema26)]
    macd_signal = _ema_series(macd_series, 9)[-1]
    macd_line = macd_series[-1]
    macd_hist = macd_line - macd_signal

    # Volume Spike Ratio
    vols = [float(c.get("volume", 0.0)) for c in candles]
    prev_vols = vols[-21:-1]
    avg_vol = (sum(prev_vols) / len(prev_vols)) if prev_vols else vols[-1]
    vol_ratio = (vols[-1] / avg_vol) if avg_vol > 0 else 1.0

    def _round_metric(val: float) -> float:
        return round(val, 4 if abs(val) >= 0.1 or val == 0.0 else 8)

    return {
        "rsi14": round(rsi14, 2),
        "atr14": _round_metric(atr14),
        "bb_upper": _round_metric(bb_mid + 2.0 * std20),
        "bb_middle": _round_metric(bb_mid),
        "bb_lower": _round_metric(bb_mid - 2.0 * std20),
        "ema9": _round_metric(ema9),
        "ema21": _round_metric(ema21),
        "macd_line": _round_metric(macd_line),
        "macd_signal": _round_metric(macd_signal),
        "macd_histogram": _round_metric(macd_hist),
        "adx14": round(adx14, 2),
        "volume_spike_ratio": round(vol_ratio, 2),
    }


def evaluate_strategy_signal(
    preset: str,
    candles: List[Dict[str, float]],
    indicators: Dict[str, float],
    recent_gain_pct: float,
    gain_threshold_pct: float,
    max_rsi_entry: float,
) -> Tuple[bool, str]:
    """Evaluate entry signal across VOLATILITY_BREAKOUT, EMA_MACD_TREND, or BB_MEAN_REVERSION."""
    if len(candles) < 5:
        return False, "Histori candle belum cukup"

    latest = candles[-1]
    prev = candles[-2]
    mode = (preset or "VOLATILITY_BREAKOUT").upper()

    if mode == "EMA_MACD_TREND":
        triggered = (
            indicators["ema9"] > indicators["ema21"]
            and indicators["macd_histogram"] > 0
            and indicators["adx14"] >= 18.0
            and 45.0 <= indicators["rsi14"] <= max_rsi_entry
            and latest["close"] > prev["close"]
        )
        reason = (
            f"EMA9 ({indicators['ema9']}) > EMA21 ({indicators['ema21']}), MACD+ ({indicators['macd_histogram']}), ADX {indicators['adx14']}"
            if triggered
            else "Menunggu konfirmasi EMA9/21 + MACD + ADX"
        )
        return triggered, reason

    if mode == "BB_MEAN_REVERSION":
        triggered = (
            prev["low"] <= indicators["bb_lower"] * 1.002
            and latest["close"] > prev["close"]
            and indicators["rsi14"] <= 38.0
        )
        reason = (
            f"Rebound Bollinger Bawah ({indicators['bb_lower']}) RSI {indicators['rsi14']}"
            if triggered
            else "Menunggu rebound Bollinger Bawah & RSI <= 38"
        )
        return triggered, reason

    triggered = recent_gain_pct >= gain_threshold_pct and indicators["rsi14"] <= max_rsi_entry
    reason = (
        f"Lonjakan volatilitas +{recent_gain_pct:.2f}% >= {gain_threshold_pct}% (Vol {indicators['volume_spike_ratio']}x)"
        if triggered
        else f"Momentum {recent_gain_pct:.2f}% < {gain_threshold_pct}%"
    )
    return triggered, reason


def compute_adaptive_order_quote(
    mode: str,
    fixed_quote_usdt: float,
    balance_usdt: float,
    price: float,
    atr14: float,
    risk_per_trade_pct: float = 1.0,
    atr_stop_multiplier: float = 2.0,
    min_quote_usdt: float = 10.0,
    max_quote_usdt: Optional[float] = None,
) -> Dict[str, Any]:
    """
    Computes USDT order sizing:
    - FIXED_QUOTE: fixed allocation capped to balance
    - ATR_RISK_SCALED: inverse volatility scaling using ATR-14 stop distance
    """
    cap = max_quote_usdt if max_quote_usdt is not None else max(fixed_quote_usdt * 3.0, 500.0)
    max_allowed = min(cap, max(0.0, balance_usdt * 0.5))

    if (mode or "FIXED_QUOTE").upper() != "ATR_RISK_SCALED" or price <= 0 or atr14 <= 0 or balance_usdt <= 0:
        return {
            "quote_usdt": round(min(fixed_quote_usdt, balance_usdt if balance_usdt > 0 else fixed_quote_usdt), 2),
            "effective_stop_pct": 0.0,
            "basis": "FIXED_QUOTE",
        }

    stop_dist = atr14 * max(0.5, float(atr_stop_multiplier))
    stop_frac = max(0.004, min(0.15, stop_dist / price))
    risk_budget = balance_usdt * (max(0.1, float(risk_per_trade_pct)) / 100.0)
    raw_quote = risk_budget / stop_frac
    effective_floor = min(min_quote_usdt, max_allowed)
    clamped = min(balance_usdt, max(effective_floor, min(max_allowed, raw_quote)))
    return {
        "quote_usdt": round(clamped, 2),
        "effective_stop_pct": round(stop_frac * 100.0, 2),
        "basis": f"ATR_RISK_SCALED ({risk_per_trade_pct}% risk / {stop_frac * 100.0:.2f}% ATR stop)",
    }


class HistoricalIndicatorEngine:
    """
    Loads historical klines via python-binance with TTL caching to respect Binance API weight limits,
    and computes RSI-14, ATR-14, Bollinger Bands, EMA-9/21, MACD, ADX-14, and Volume Spike Ratio.
    """

    def __init__(self, api_key: str, api_secret: str, testnet: bool = True, cache_ttl: int = 30):
        self.client = Client(api_key, api_secret, testnet=testnet)
        self.cache_ttl = cache_ttl
        self._cache: Dict[str, Tuple[float, Dict[str, Any]]] = {}

    @staticmethod
    def _cache_key(symbol: str, interval: str, limit: int) -> str:
        return f"{symbol.upper()}:{interval}:{int(limit)}"

    def fetch_candles(self, symbol: str, interval: str = "1m", limit: int = 60) -> List[Dict[str, float]]:
        klines = self.client.get_klines(symbol=symbol.upper(), interval=interval, limit=limit)
        return [
            {
                "time": int(row[0] // 1000),
                "open": float(row[1]),
                "high": float(row[2]),
                "low": float(row[3]),
                "close": float(row[4]),
                "volume": float(row[5]),
            }
            for row in klines
        ]

    def get_indicators(self, symbol: str, interval: str = "1m", limit: int = 60) -> Dict[str, float]:
        sym = symbol.upper()
        key = self._cache_key(sym, interval, limit)
        now = time.time()
        cached = self._cache.get(key)
        if cached and (now - cached[0]) < self.cache_ttl:
            return cached[1]["metrics"]

        candles = self.fetch_candles(sym, interval=interval, limit=limit)
        metrics = compute_indicators_from_candles(candles)
        self._cache[key] = (now, {"metrics": metrics, "candles": candles})
        return metrics

    def get_cached_candles(self, symbol: str, interval: str = "1m", limit: int = 60) -> List[Dict[str, float]]:
        sym = symbol.upper()
        key = self._cache_key(sym, interval, limit)
        cached = self._cache.get(key)
        if cached and (time.time() - cached[0]) < self.cache_ttl:
            return cached[1]["candles"]
        self.get_indicators(sym, interval=interval, limit=limit)
        return self._cache.get(key, (0.0, {"candles": []}))[1]["candles"]
