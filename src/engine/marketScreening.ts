import type { CandlePoint, IndicatorSnapshot, MarketRegime } from '../types/trading';

export interface PortfolioCorrelationResult {
  maxCorrelation: number;
  correlatedWith: string | null;
  penaltyScore: number;
  blocked: boolean;
}

export interface VolumeZScoreResult {
  zScore: number;
  meanVolume: number;
  stdVolume: number;
  isSurge: boolean;
}

/**
 * Computes simple period-over-period log returns from a close price series.
 */
export function computeLogReturns(closes: number[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    const prev = closes[i - 1];
    const curr = closes[i];
    if (Number.isFinite(prev) && Number.isFinite(curr) && prev > 0 && curr > 0) {
      out.push(Math.log(curr / prev));
    }
  }
  return out;
}

/**
 * Numerically stable Pearson correlation coefficient r in [-1, 1] between two aligned return series.
 */
export function computePearsonCorrelation(seriesA: number[], seriesB: number[]): number {
  const n = Math.min(seriesA.length, seriesB.length);
  if (n < 5) return 0;

  const a = seriesA.slice(seriesA.length - n);
  const b = seriesB.slice(seriesB.length - n);

  let sumA = 0;
  let sumB = 0;
  for (let i = 0; i < n; i++) {
    sumA += a[i];
    sumB += b[i];
  }
  const meanA = sumA / n;
  const meanB = sumB / n;

  let cov = 0;
  let varA = 0;
  let varB = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i] - meanA;
    const db = b[i] - meanB;
    cov += da * db;
    varA += da * da;
    varB += db * db;
  }

  const denom = Math.sqrt(varA * varB);
  if (!Number.isFinite(denom) || denom <= 1e-12) return 0;
  const r = cov / denom;
  return Number(Math.max(-1, Math.min(1, r)).toFixed(3));
}

/**
 * Evaluates maximum Pearson correlation between a candidate symbol and all currently held
 * portfolio positions, preventing concentrated exposure into highly correlated pairs.
 */
export function evaluatePortfolioCorrelation(input: {
  candidateSymbol: string;
  openPositionSymbols: string[];
  candlesBySymbol: Record<string, CandlePoint[]>;
  maxAllowedCorrelation: number;
  lookbackBars?: number;
}): PortfolioCorrelationResult {
  const candidate = input.candidateSymbol.trim().toUpperCase();
  const held = input.openPositionSymbols
    .map((s) => s.trim().toUpperCase())
    .filter((s) => s && s !== candidate);

  if (held.length === 0) {
    return {
      maxCorrelation: 0,
      correlatedWith: null,
      penaltyScore: 0,
      blocked: false,
    };
  }

  const lookback = Math.max(10, input.lookbackBars ?? 36);
  const candCandles = input.candlesBySymbol[candidate] ?? [];
  const candReturns = computeLogReturns(candCandles.slice(-lookback).map((c) => c.close));
  if (candReturns.length < 5) {
    return {
      maxCorrelation: 0,
      correlatedWith: null,
      penaltyScore: 0,
      blocked: false,
    };
  }

  let maxCorr = -1;
  let maxSym: string | null = null;

  for (const posSym of held) {
    const posCandles = input.candlesBySymbol[posSym] ?? [];
    const posReturns = computeLogReturns(posCandles.slice(-lookback).map((c) => c.close));
    if (posReturns.length < 5) continue;
    const r = computePearsonCorrelation(candReturns, posReturns);
    if (r > maxCorr) {
      maxCorr = r;
      maxSym = posSym;
    }
  }

  if (maxSym === null || maxCorr < 0) {
    return {
      maxCorrelation: 0,
      correlatedWith: null,
      penaltyScore: 0,
      blocked: false,
    };
  }

  const threshold = Math.max(0.2, Math.min(0.99, input.maxAllowedCorrelation));
  // Smooth penalty starting at 0.50 up to threshold
  const penaltyScore =
    maxCorr <= 0.5
      ? 0
      : Number(Math.min(1, (maxCorr - 0.5) / Math.max(0.1, threshold - 0.5)).toFixed(3));

  return {
    maxCorrelation: maxCorr,
    correlatedWith: maxSym,
    penaltyScore,
    blocked: maxCorr >= threshold,
  };
}

/**
 * Computes Volume Z-Score of the latest bar relative to its preceding rolling window.
 */
export function computeVolumeZScore(
  candles: CandlePoint[],
  lookback = 20,
  surgeThreshold = 1.5
): VolumeZScoreResult {
  if (candles.length < 4) {
    return { zScore: 0, meanVolume: 0, stdVolume: 0, isSurge: false };
  }
  const latestVol = candles[candles.length - 1].volume;
  const baseline = candles.slice(Math.max(0, candles.length - 1 - lookback), candles.length - 1);
  if (baseline.length < 3) {
    return { zScore: 0, meanVolume: latestVol, stdVolume: 0, isSurge: false };
  }
  const mean = baseline.reduce((acc, c) => acc + c.volume, 0) / baseline.length;
  const variance =
    baseline.reduce((acc, c) => acc + (c.volume - mean) ** 2, 0) / baseline.length;
  const std = Math.sqrt(variance);
  const zScore = std > 1e-9 ? (latestVol - mean) / std : 0;

  return {
    zScore: Number(Math.max(-5, Math.min(10, zScore)).toFixed(2)),
    meanVolume: Number(mean.toFixed(4)),
    stdVolume: Number(std.toFixed(4)),
    isSurge: zScore >= surgeThreshold,
  };
}

/**
 * Classifies current symbol market regime using ADX-14, EMA-9/21 alignment, and ATR% volatility.
 */
export function classifyMarketRegime(
  indicators: IndicatorSnapshot,
  currentPrice: number
): MarketRegime {
  const atrPct = currentPrice > 0 ? (indicators.atr14 / currentPrice) * 100 : 0;
  if (atrPct >= 1.8) {
    return 'HIGH_VOLATILITY';
  }
  if (indicators.adx14 >= 22) {
    return indicators.ema9 >= indicators.ema21 ? 'TRENDING_UP' : 'TRENDING_DOWN';
  }
  return 'RANGING';
}
