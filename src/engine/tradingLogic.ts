import type {
  BotConfig,
  CandlePoint,
  DepthSnapshot,
  IndicatorSnapshot,
  OrderBookLevel,
} from '../types/trading';

export interface ExchangeSymbolFilter {
  symbol: string;
  tickSize: number;
  stepSize: number;
  minNotional: number;
}

export const DEFAULT_EXCHANGE_FILTERS: Record<string, ExchangeSymbolFilter> = {
  BTCUSDT: { symbol: 'BTCUSDT', tickSize: 0.01, stepSize: 0.00001, minNotional: 5 },
  ETHUSDT: { symbol: 'ETHUSDT', tickSize: 0.01, stepSize: 0.0001, minNotional: 5 },
  SOLUSDT: { symbol: 'SOLUSDT', tickSize: 0.01, stepSize: 0.001, minNotional: 5 },
  BNBUSDT: { symbol: 'BNBUSDT', tickSize: 0.01, stepSize: 0.001, minNotional: 5 },
  XRPUSDT: { symbol: 'XRPUSDT', tickSize: 0.0001, stepSize: 0.1, minNotional: 5 },
};

function decimalPlaces(step: number): number {
  const s = step.toString();
  if (s.includes('e-')) {
    return parseInt(s.split('e-')[1], 10);
  }
  const parts = s.split('.');
  return parts.length === 2 ? parts[1].length : 0;
}

/**
 * Floors quantity to Binance LOT_SIZE stepSize and rounds price to PRICE_FILTER tickSize.
 */
export function formatOrderQuantity(quantity: number, stepSize: number): number {
  if (quantity <= 0 || stepSize <= 0) return 0;
  const decimals = decimalPlaces(stepSize);
  const factor = 10 ** decimals;
  const stepInt = Math.round(stepSize * factor);
  const qtyInt = Math.floor(quantity * factor + 1e-9);
  const floored = Math.floor(qtyInt / stepInt) * stepInt;
  return Number((floored / factor).toFixed(decimals));
}

export function formatOrderPrice(price: number, tickSize: number): number {
  if (price <= 0 || tickSize <= 0) return 0;
  const decimals = decimalPlaces(tickSize);
  const factor = 10 ** decimals;
  const tickInt = Math.round(tickSize * factor);
  const priceInt = Math.round(price * factor);
  const rounded = Math.round(priceInt / tickInt) * tickInt;
  return Number((rounded / factor).toFixed(decimals));
}

export function validateMinNotional(
  price: number,
  quantity: number,
  minNotional: number
): boolean {
  return price * quantity >= minNotional;
}

/**
 * UBLDC-style local order book cache with proactive orphan level cleanup (> maxLevels).
 */
export class LocalOrderBook {
  public readonly symbol: string;
  public readonly maxLevels: number;
  private bids = new Map<number, number>();
  private asks = new Map<number, number>();
  public orphansPruned = 0;
  public lastUpdated = 0;

  constructor(symbol: string, maxLevels = 1000) {
    this.symbol = symbol.toUpperCase();
    this.maxLevels = maxLevels;
  }

  public applySnapshot(
    bids: Array<[number, number]>,
    asks: Array<[number, number]>,
    timestamp = Date.now()
  ): void {
    this.bids.clear();
    this.asks.clear();
    for (const [price, qty] of bids) {
      if (qty > 0) this.bids.set(price, qty);
    }
    for (const [price, qty] of asks) {
      if (qty > 0) this.asks.set(price, qty);
    }
    this.pruneOrphanLevels();
    this.lastUpdated = timestamp;
  }

  public applyDiff(
    bidUpdates: Array<[number, number]>,
    askUpdates: Array<[number, number]>,
    timestamp = Date.now()
  ): void {
    for (const [price, qty] of bidUpdates) {
      if (qty <= 0) {
        this.bids.delete(price);
      } else {
        this.bids.set(price, qty);
      }
    }
    for (const [price, qty] of askUpdates) {
      if (qty <= 0) {
        this.asks.delete(price);
      } else {
        this.asks.set(price, qty);
      }
    }
    this.pruneOrphanLevels();
    this.lastUpdated = timestamp;
  }

  /**
   * Enforces Binance local depth specification: remove stale/orphan levels beyond maxLevels (1,000).
   */
  public pruneOrphanLevels(): number {
    let pruned = 0;
    if (this.bids.size > this.maxLevels) {
      const sortedBids = Array.from(this.bids.keys()).sort((a, b) => b - a);
      for (let i = this.maxLevels; i < sortedBids.length; i++) {
        this.bids.delete(sortedBids[i]);
        pruned++;
      }
    }
    if (this.asks.size > this.maxLevels) {
      const sortedAsks = Array.from(this.asks.keys()).sort((a, b) => a - b);
      for (let i = this.maxLevels; i < sortedAsks.length; i++) {
        this.asks.delete(sortedAsks[i]);
        pruned++;
      }
    }
    this.orphansPruned += pruned;
    return pruned;
  }

  public getSnapshot(limit = 10): DepthSnapshot {
    const sortedBids = Array.from(this.bids.entries())
      .sort((a, b) => b[0] - a[0])
      .slice(0, limit);
    const sortedAsks = Array.from(this.asks.entries())
      .sort((a, b) => a[0] - b[0])
      .slice(0, limit);

    let cumBid = 0;
    const bidLevels: OrderBookLevel[] = sortedBids.map(([price, quantity]) => {
      cumBid += quantity;
      return { price, quantity, total: cumBid };
    });

    let cumAsk = 0;
    const askLevels: OrderBookLevel[] = sortedAsks.map(([price, quantity]) => {
      cumAsk += quantity;
      return { price, quantity, total: cumAsk };
    });

    const bestBid = bidLevels[0]?.price ?? 0;
    const bestAsk = askLevels[0]?.price ?? 0;
    const midPrice = bestBid > 0 && bestAsk > 0 ? (bestBid + bestAsk) / 2 : bestBid || bestAsk;
    const spreadBps = midPrice > 0 && bestAsk >= bestBid ? ((bestAsk - bestBid) / midPrice) * 10000 : 0;

    return {
      symbol: this.symbol,
      bids: bidLevels,
      asks: askLevels,
      bestBid,
      bestAsk,
      midPrice,
      spreadBps,
      totalBidLevels: this.bids.size,
      totalAskLevels: this.asks.size,
      orphansPruned: this.orphansPruned,
      lastUpdated: this.lastUpdated,
    };
  }

  /**
   * Estimates average execution price & slippage bps for a market buy of quoteAmountUsdt.
   */
  public estimateBuySlippageBps(quoteAmountUsdt: number): { avgPrice: number; slippageBps: number } {
    const sortedAsks = Array.from(this.asks.entries()).sort((a, b) => a[0] - b[0]);
    if (sortedAsks.length === 0 || quoteAmountUsdt <= 0) {
      return { avgPrice: 0, slippageBps: 0 };
    }
    const bestAsk = sortedAsks[0][0];
    let remainingQuote = quoteAmountUsdt;
    let totalBase = 0;

    for (const [price, qty] of sortedAsks) {
      const levelQuote = price * qty;
      if (remainingQuote <= levelQuote) {
        totalBase += remainingQuote / price;
        remainingQuote = 0;
        break;
      } else {
        totalBase += qty;
        remainingQuote -= levelQuote;
      }
    }

    if (totalBase <= 0) return { avgPrice: bestAsk, slippageBps: 0 };
    const filledQuote = quoteAmountUsdt - remainingQuote;
    const avgPrice = filledQuote / totalBase;
    const slippageBps = bestAsk > 0 ? ((avgPrice - bestAsk) / bestAsk) * 10000 : 0;
    return { avgPrice, slippageBps };
  }
}

/**
 * CyberPunkMetalHead-inspired rolling window momentum / volatility detector with per-symbol cooldown.
 */
export class VolatilityDetector {
  private history = new Map<string, Array<{ timestamp: number; price: number }>>();
  private cooldowns = new Map<string, number>();

  public registerTick(
    symbol: string,
    price: number,
    nowMs: number,
    thresholdPct: number,
    windowSeconds: number,
    cooldownSeconds: number
  ): { triggered: boolean; gainPct: number; cooldownUntil: number } {
    const sym = symbol.toUpperCase();
    const list = this.history.get(sym) ?? [];
    list.push({ timestamp: nowMs, price });

    const cutoff = nowMs - windowSeconds * 1000;
    const pruned = list.filter((pt) => pt.timestamp >= cutoff);
    this.history.set(sym, pruned);

    const initial = pruned[0]?.price ?? price;
    const gainPct = initial > 0 ? ((price - initial) / initial) * 100 : 0;
    const cooldownUntil = this.cooldowns.get(sym) ?? 0;

    if (nowMs < cooldownUntil) {
      return { triggered: false, gainPct, cooldownUntil };
    }

    if (gainPct >= thresholdPct) {
      const nextCooldown = nowMs + cooldownSeconds * 1000;
      this.cooldowns.set(sym, nextCooldown);
      this.history.set(sym, [{ timestamp: nowMs, price }]);
      return { triggered: true, gainPct, cooldownUntil: nextCooldown };
    }

    return { triggered: false, gainPct, cooldownUntil };
  }

  public getCooldownUntil(symbol: string): number {
    return this.cooldowns.get(symbol.toUpperCase()) ?? 0;
  }

  public clear(symbol?: string): void {
    if (symbol) {
      this.history.delete(symbol.toUpperCase());
      this.cooldowns.delete(symbol.toUpperCase());
    } else {
      this.history.clear();
      this.cooldowns.clear();
    }
  }
}

/**
 * UBTSL-inspired dynamic jump-in-and-trail stop-loss evaluator.
 */
export function evaluateTrailingStop(params: {
  entryPrice: number;
  currentPrice: number;
  highestPrice: number;
  trailingStopPct: number;
  quantity: number;
  feeRatePct: number;
}): {
  newHighestPrice: number;
  trailingStopPrice: number;
  shouldExit: boolean;
  netPnlUsdt: number;
  netPnlPct: number;
} {
  const newHighestPrice = Math.max(params.highestPrice, params.currentPrice);
  const trailingStopPrice = Number(
    (newHighestPrice * (1 - params.trailingStopPct / 100)).toFixed(8)
  );
  const shouldExit = params.currentPrice <= trailingStopPrice;

  const entryNotional = params.entryPrice * params.quantity;
  const exitNotional = params.currentPrice * params.quantity;
  const roundTripFee = (entryNotional + exitNotional) * (params.feeRatePct / 100);
  const netPnlUsdt = exitNotional - entryNotional - roundTripFee;
  const netPnlPct = entryNotional > 0 ? (netPnlUsdt / entryNotional) * 100 : 0;

  return {
    newHighestPrice,
    trailingStopPrice,
    shouldExit,
    netPnlUsdt,
    netPnlPct,
  };
}

function computeEmaSeries(values: number[], period: number): number[] {
  if (values.length === 0) return [];
  const k = 2 / (period + 1);
  const out: number[] = [values[0]];
  for (let i = 1; i < values.length; i++) {
    out.push(values[i] * k + out[i - 1] * (1 - k));
  }
  return out;
}

/**
 * Computes RSI-14, ATR-14, Bollinger Bands (20, 2), EMA-9/21, MACD (12, 26, 9),
 * ADX-14, and Volume Spike Ratio from OHLCV candles.
 */
export function computeIndicators(candles: CandlePoint[]): IndicatorSnapshot {
  if (candles.length < 2) {
    const p = candles[0]?.close ?? 0;
    return {
      rsi14: 50,
      atr14: 0,
      bbUpper: p,
      bbMiddle: p,
      bbLower: p,
      ema9: p,
      ema21: p,
      macdLine: 0,
      macdSignal: 0,
      macdHistogram: 0,
      adx14: 0,
      volumeSpikeRatio: 1,
    };
  }

  const closes = candles.map((c) => c.close);

  // RSI-14
  const rsiPeriod = Math.min(14, candles.length - 1);
  let gains = 0;
  let losses = 0;
  for (let i = candles.length - rsiPeriod; i < candles.length; i++) {
    const diff = candles[i].close - candles[i - 1].close;
    if (diff >= 0) gains += diff;
    else losses += Math.abs(diff);
  }
  const avgGain = gains / rsiPeriod;
  const avgLoss = losses / rsiPeriod;
  const rsi14 = avgLoss === 0 ? (avgGain === 0 ? 50 : 100) : 100 - 100 / (1 + avgGain / avgLoss);

  // ATR-14 & ADX-14 directional movement
  const atrPeriod = Math.min(14, candles.length - 1);
  let trSum = 0;
  let plusDmSum = 0;
  let minusDmSum = 0;
  for (let i = candles.length - atrPeriod; i < candles.length; i++) {
    const cur = candles[i];
    const prev = candles[i - 1];
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prev.close),
      Math.abs(cur.low - prev.close)
    );
    trSum += tr;
    const upMove = cur.high - prev.high;
    const downMove = prev.low - cur.low;
    plusDmSum += upMove > downMove && upMove > 0 ? upMove : 0;
    minusDmSum += downMove > upMove && downMove > 0 ? downMove : 0;
  }
  const atr14 = trSum / atrPeriod;
  const plusDi = trSum > 0 ? (plusDmSum / trSum) * 100 : 0;
  const minusDi = trSum > 0 ? (minusDmSum / trSum) * 100 : 0;
  const diSum = plusDi + minusDi;
  const adx14 = diSum > 0 ? (Math.abs(plusDi - minusDi) / diSum) * 100 : 0;

  // Bollinger Bands (20, 2)
  const bbWindow = candles.slice(-20);
  const bbMiddle = bbWindow.reduce((acc, c) => acc + c.close, 0) / bbWindow.length;
  const variance =
    bbWindow.reduce((acc, c) => acc + (c.close - bbMiddle) ** 2, 0) / bbWindow.length;
  const stdDev = Math.sqrt(variance);

  // EMA-9 / EMA-21 & MACD (12, 26, 9)
  const ema9Series = computeEmaSeries(closes, 9);
  const ema21Series = computeEmaSeries(closes, 21);
  const ema12Series = computeEmaSeries(closes, 12);
  const ema26Series = computeEmaSeries(closes, 26);
  const macdSeries = ema12Series.map((v, idx) => v - ema26Series[idx]);
  const macdSignalSeries = computeEmaSeries(macdSeries, 9);

  const lastIdx = closes.length - 1;
  const ema9 = ema9Series[lastIdx];
  const ema21 = ema21Series[lastIdx];
  const macdLine = macdSeries[lastIdx];
  const macdSignal = macdSignalSeries[lastIdx];
  const macdHistogram = macdLine - macdSignal;

  // Volume Spike Ratio (latest candle vs trailing 20-candle mean)
  const volLookback = candles.slice(-21, -1);
  const avgVol =
    volLookback.length > 0
      ? volLookback.reduce((acc, c) => acc + c.volume, 0) / volLookback.length
      : candles[lastIdx].volume;
  const volumeSpikeRatio = avgVol > 0 ? candles[lastIdx].volume / avgVol : 1;

  return {
    rsi14: Number(rsi14.toFixed(2)),
    atr14: Number(atr14.toFixed(4)),
    bbUpper: Number((bbMiddle + 2 * stdDev).toFixed(4)),
    bbMiddle: Number(bbMiddle.toFixed(4)),
    bbLower: Number((bbMiddle - 2 * stdDev).toFixed(4)),
    ema9: Number(ema9.toFixed(4)),
    ema21: Number(ema21.toFixed(4)),
    macdLine: Number(macdLine.toFixed(4)),
    macdSignal: Number(macdSignal.toFixed(4)),
    macdHistogram: Number(macdHistogram.toFixed(4)),
    adx14: Number(adx14.toFixed(2)),
    volumeSpikeRatio: Number(volumeSpikeRatio.toFixed(2)),
  };
}

export interface StrategySignalEvaluation {
  triggered: boolean;
  reason: string;
}

/**
 * Evaluates entry signal according to the active StrategyPreset.
 */
export function evaluateStrategySignal(params: {
  preset: BotConfig['strategyPreset'];
  candles: CandlePoint[];
  indicators: IndicatorSnapshot;
  recentGainPct: number;
  gainThresholdPct: number;
  maxRsiEntry: number;
}): StrategySignalEvaluation {
  const { preset, candles, indicators, recentGainPct, gainThresholdPct, maxRsiEntry } = params;
  if (candles.length < 5) {
    return { triggered: false, reason: 'Histori candle belum cukup' };
  }
  const latest = candles[candles.length - 1];
  const prev = candles[candles.length - 2];

  if (preset === 'EMA_MACD_TREND') {
    const bullishTrend = indicators.ema9 > indicators.ema21;
    const positiveMacd = indicators.macdHistogram > 0;
    const trendStrengthOk = indicators.adx14 >= 18;
    const rsiHealthy = indicators.rsi14 >= 45 && indicators.rsi14 <= maxRsiEntry;
    const triggered = bullishTrend && positiveMacd && trendStrengthOk && rsiHealthy && latest.close > prev.close;
    return {
      triggered,
      reason: triggered
        ? `EMA9 (${indicators.ema9}) > EMA21 (${indicators.ema21}), MACD+ (${indicators.macdHistogram}), ADX ${indicators.adx14}`
        : 'Menunggu konfirmasi tren EMA9/21 + MACD + ADX',
    };
  }

  if (preset === 'BB_MEAN_REVERSION') {
    const bouncedFromLower = prev.low <= indicators.bbLower * 1.002 && latest.close > prev.close;
    const oversoldRsi = indicators.rsi14 <= 38;
    const triggered = bouncedFromLower && oversoldRsi;
    return {
      triggered,
      reason: triggered
        ? `Rebound Bollinger Bawah (${indicators.bbLower}) dengan RSI ${indicators.rsi14}`
        : 'Menunggu rebound dari Bollinger Band bawah & RSI <= 38',
    };
  }

  // Default: VOLATILITY_BREAKOUT
  const triggered = recentGainPct >= gainThresholdPct && indicators.rsi14 <= maxRsiEntry;
  return {
    triggered,
    reason: triggered
      ? `Lonjakan volatilitas +${recentGainPct.toFixed(2)}% >= ${gainThresholdPct}% (Vol ${indicators.volumeSpikeRatio.toFixed(1)}x)`
      : `Momentum ${recentGainPct.toFixed(2)}% < ambang ${gainThresholdPct}%`,
  };
}

/**
 * Computes order allocation in USDT:
 * - FIXED_QUOTE: returns fixedQuoteUsdt capped to available balance
 * - ATR_RISK_SCALED: scales position size inversely with ATR-14 stop distance
 *   so risk per trade stays near (balanceUsdt * riskPerTradePct / 100).
 */
export function computeAdaptiveOrderQuote(params: {
  mode: BotConfig['positionSizingMode'];
  fixedQuoteUsdt: number;
  balanceUsdt: number;
  price: number;
  atr14: number;
  riskPerTradePct: number;
  atrStopMultiplier: number;
  minQuoteUsdt?: number;
  maxQuoteUsdt?: number;
}): { quoteUsdt: number; effectiveStopPct: number; basis: string } {
  const minQuote = params.minQuoteUsdt ?? 10;
  const maxAllowed = Math.min(
    params.maxQuoteUsdt ?? Math.max(params.fixedQuoteUsdt * 3, 500),
    Math.max(0, params.balanceUsdt * 0.5)
  );

  if (
    params.mode !== 'ATR_RISK_SCALED' ||
    params.price <= 0 ||
    params.atr14 <= 0 ||
    params.balanceUsdt <= 0
  ) {
    const quote = Number(Math.min(params.fixedQuoteUsdt, params.balanceUsdt).toFixed(2));
    return { quoteUsdt: quote, effectiveStopPct: 0, basis: 'FIXED_QUOTE' };
  }

  const stopDist = params.atr14 * Math.max(0.5, params.atrStopMultiplier);
  const stopFrac = Math.max(0.004, Math.min(0.15, stopDist / params.price));
  const riskBudget = params.balanceUsdt * (Math.max(0.1, params.riskPerTradePct) / 100);
  const rawQuote = riskBudget / stopFrac;
  const clamped = Math.max(minQuote, Math.min(maxAllowed, rawQuote));

  return {
    quoteUsdt: Number(clamped.toFixed(2)),
    effectiveStopPct: Number((stopFrac * 100).toFixed(2)),
    basis: `ATR_RISK_SCALED (${params.riskPerTradePct}% risk / ${(stopFrac * 100).toFixed(2)}% ATR stop)`,
  };
}

export interface RiskCheckResult {
  allowed: boolean;
  reason?: string;
}

/**
 * Evaluates hard pre-trade risk guardrails to prevent bull-trap chasing and excess drawdown.
 */
export function evaluateRiskGuardrails(params: {
  config: BotConfig;
  dailyPnlUsdt: number;
  activePositionCount: number;
  alreadyHasSymbolPosition: boolean;
  balanceUsdt: number;
  spreadBps: number;
  rsi14: number;
  isBlacklisted?: boolean;
  activeLockReason?: string | null;
  inFlightOrderCount?: number;
  inFlightNotionalUsdt?: number;
}): RiskCheckResult {
  if (params.isBlacklisted) {
    return {
      allowed: false,
      reason: 'Pair berada dalam daftar blacklist konfigurasi',
    };
  }
  if (params.activeLockReason) {
    return {
      allowed: false,
      reason: `Pair terkunci oleh proteksi: ${params.activeLockReason}`,
    };
  }
  if (params.dailyPnlUsdt <= -Math.abs(params.config.maxDailyLossUsdt)) {
    return {
      allowed: false,
      reason: `Circuit breaker aktif: Daily PnL (${params.dailyPnlUsdt.toFixed(2)} USDT) melewati batas rugi harian -${params.config.maxDailyLossUsdt} USDT`,
    };
  }
  if (params.alreadyHasSymbolPosition) {
    return { allowed: false, reason: 'Posisi aktif untuk pair ini sudah terbuka' };
  }
  const effectiveOpenSlots = params.activePositionCount + (params.inFlightOrderCount ?? 0);
  if (effectiveOpenSlots >= params.config.maxConcurrentPositions) {
    return {
      allowed: false,
      reason: `Batas posisi bersamaan tercapai (${effectiveOpenSlots}/${params.config.maxConcurrentPositions}, termasuk order in-flight)`,
    };
  }
  const effectiveFreeUsdt = params.balanceUsdt - (params.inFlightNotionalUsdt ?? 0);
  if (effectiveFreeUsdt < params.config.quoteOrderUsdt) {
    return {
      allowed: false,
      reason: `Saldo USDT bebas tidak cukup (${effectiveFreeUsdt.toFixed(2)} < ${params.config.quoteOrderUsdt}, setelah cadangan in-flight)`,
    };
  }
  if (params.spreadBps > params.config.maxSpreadBps) {
    return {
      allowed: false,
      reason: `Spread terlalu lebar (${params.spreadBps.toFixed(1)} bps > ${params.config.maxSpreadBps} bps)`,
    };
  }
  if (params.rsi14 > params.config.maxRsiEntry) {
    return {
      allowed: false,
      reason: `Filter anti-bull-trap: RSI-14 overbought (${params.rsi14.toFixed(1)} > ${params.config.maxRsiEntry})`,
    };
  }
  return { allowed: true };
}
