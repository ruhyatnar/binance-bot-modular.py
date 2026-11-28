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

/**
 * Computes RSI-14, ATR-14, and Bollinger Bands (20, 2) from OHLC candles.
 */
export function computeIndicators(candles: CandlePoint[]): IndicatorSnapshot {
  if (candles.length < 2) {
    const p = candles[0]?.close ?? 0;
    return { rsi14: 50, atr14: 0, bbUpper: p, bbMiddle: p, bbLower: p };
  }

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

  // ATR-14
  const atrPeriod = Math.min(14, candles.length - 1);
  let trSum = 0;
  for (let i = candles.length - atrPeriod; i < candles.length; i++) {
    const cur = candles[i];
    const prevClose = candles[i - 1].close;
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prevClose),
      Math.abs(cur.low - prevClose)
    );
    trSum += tr;
  }
  const atr14 = trSum / atrPeriod;

  // Bollinger Bands (20, 2)
  const bbWindow = candles.slice(-20);
  const bbMiddle = bbWindow.reduce((acc, c) => acc + c.close, 0) / bbWindow.length;
  const variance =
    bbWindow.reduce((acc, c) => acc + (c.close - bbMiddle) ** 2, 0) / bbWindow.length;
  const stdDev = Math.sqrt(variance);

  return {
    rsi14: Number(rsi14.toFixed(2)),
    atr14: Number(atr14.toFixed(4)),
    bbUpper: Number((bbMiddle + 2 * stdDev).toFixed(4)),
    bbMiddle: Number(bbMiddle.toFixed(4)),
    bbLower: Number((bbMiddle - 2 * stdDev).toFixed(4)),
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
