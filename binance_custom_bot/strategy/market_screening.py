"""
Market screening utilities:
  - Pure-math / numpy-free-safe Pearson return correlation & portfolio correlation penalty
    (zero scipy dependency)
  - Rolling Volume Z-Score surge detector
  - ADX + EMA + ATR% Market Regime classifier
"""

import math
from typing import Any, Dict, List, Optional, Sequence


def compute_log_returns(closes: Sequence[float]) -> List[float]:
    out: List[float] = []
    for i in range(1, len(closes)):
        prev_v = float(closes[i - 1])
        curr_v = float(closes[i])
        if math.isfinite(prev_v) and math.isfinite(curr_v) and prev_v > 0.0 and curr_v > 0.0:
            out.append(math.log(curr_v / prev_v))
    return out


def compute_pearson_correlation(series_a: Sequence[float], series_b: Sequence[float]) -> float:
    n = min(len(series_a), len(series_b))
    if n < 5:
        return 0.0
    a = series_a[-n:]
    b = series_b[-n:]
    mean_a = sum(a) / n
    mean_b = sum(b) / n
    cov = 0.0
    var_a = 0.0
    var_b = 0.0
    for i in range(n):
        da = a[i] - mean_a
        db = b[i] - mean_b
        cov += da * db
        var_a += da * da
        var_b += db * db
    denom = math.sqrt(var_a * var_b)
    if not math.isfinite(denom) or denom <= 1e-12:
        return 0.0
    r = max(-1.0, min(1.0, cov / denom))
    return round(r, 3)


def evaluate_portfolio_correlation(
    candidate_symbol: str,
    open_position_symbols: Sequence[str],
    closes_by_symbol: Dict[str, Sequence[float]],
    max_allowed_correlation: float = 0.85,
    lookback_bars: int = 36,
) -> Dict[str, Any]:
    cand = candidate_symbol.strip().upper()
    held = [s.strip().upper() for s in open_position_symbols if s and s.strip().upper() != cand]
    if not held:
        return {
            "max_correlation": 0.0,
            "correlated_with": None,
            "penalty_score": 0.0,
            "blocked": False,
        }

    lookback = max(10, int(lookback_bars))
    cand_closes = list(closes_by_symbol.get(cand, []))[-lookback:]
    cand_ret = compute_log_returns(cand_closes)
    if len(cand_ret) < 5:
        return {
            "max_correlation": 0.0,
            "correlated_with": None,
            "penalty_score": 0.0,
            "blocked": False,
        }

    max_corr = -1.0
    max_sym: Optional[str] = None
    for pos_sym in held:
        pos_closes = list(closes_by_symbol.get(pos_sym, []))[-lookback:]
        pos_ret = compute_log_returns(pos_closes)
        if len(pos_ret) < 5:
            continue
        r = compute_pearson_correlation(cand_ret, pos_ret)
        if r > max_corr:
            max_corr = r
            max_sym = pos_sym

    if max_sym is None or max_corr < 0.0:
        return {
            "max_correlation": 0.0,
            "correlated_with": None,
            "penalty_score": 0.0,
            "blocked": False,
        }

    threshold = max(0.2, min(0.99, float(max_allowed_correlation)))
    penalty = 0.0 if max_corr <= 0.5 else round(min(1.0, (max_corr - 0.5) / max(0.1, threshold - 0.5)), 3)
    return {
        "max_correlation": max_corr,
        "correlated_with": max_sym,
        "penalty_score": penalty,
        "blocked": max_corr >= threshold,
    }


def compute_volume_z_score(
    volumes: Sequence[float],
    lookback: int = 20,
    surge_threshold: float = 1.5,
) -> Dict[str, Any]:
    if len(volumes) < 4:
        return {"z_score": 0.0, "mean_volume": 0.0, "std_volume": 0.0, "is_surge": False}
    latest = float(volumes[-1])
    baseline = [float(v) for v in volumes[max(0, len(volumes) - 1 - lookback) : -1]]
    if len(baseline) < 3:
        return {"z_score": 0.0, "mean_volume": round(latest, 4), "std_volume": 0.0, "is_surge": False}
    mean = sum(baseline) / len(baseline)
    var = sum((v - mean) ** 2 for v in baseline) / len(baseline)
    std = math.sqrt(var)
    z = (latest - mean) / std if std > 1e-9 else 0.0
    z_clamped = round(max(-5.0, min(10.0, z)), 2)
    return {
        "z_score": z_clamped,
        "mean_volume": round(mean, 4),
        "std_volume": round(std, 4),
        "is_surge": z_clamped >= float(surge_threshold),
    }


def classify_market_regime(indicators: Dict[str, float], current_price: float) -> str:
    atr = float(indicators.get("atr14", 0.0))
    adx = float(indicators.get("adx14", 0.0))
    ema9 = float(indicators.get("ema9", 0.0))
    ema21 = float(indicators.get("ema21", 0.0))
    atr_pct = (atr / float(current_price)) * 100.0 if current_price > 0 else 0.0
    if atr_pct >= 1.8:
        return "HIGH_VOLATILITY"
    if adx >= 22.0:
        return "TRENDING_UP" if ema9 >= ema21 else "TRENDING_DOWN"
    return "RANGING"
