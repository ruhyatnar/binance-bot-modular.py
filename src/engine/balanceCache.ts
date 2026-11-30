export type BalanceCacheSource = 'WS_STREAM' | 'REST_SYNC' | 'PAPER_SIM' | 'UNINITIALIZED';

export interface AssetBalanceEntry {
  asset: string;
  free: number;
  locked: number;
  updatedAt: number;
}

export interface BalanceCacheSnapshot {
  source: BalanceCacheSource;
  usdtFree: number;
  usdtLocked: number;
  lastUpdatedAt: number | null;
  ageMs: number | null;
  stale: boolean;
  wsHits: number;
  restFallbacks: number;
}

/**
 * WS-First BalanceCache:
 * - Primary updates come instantaneously from Binance User Data Stream (`outboundAccountPosition`).
 * - Hot trading loops read from local memory (zero REST API weight).
 * - Automatically marks cache stale after `ttlMs` so REST `/api/v3/account` fallback runs only when needed.
 */
export class BalanceCache {
  private readonly ttlMs: number;
  private readonly balances = new Map<string, AssetBalanceEntry>();
  private source: BalanceCacheSource = 'UNINITIALIZED';
  private lastUpdatedAt: number | null = null;
  private wsHits = 0;
  private restFallbacks = 0;

  constructor(ttlMs = 60_000) {
    this.ttlMs = Math.max(5_000, ttlMs);
  }

  public updateFromUserStream(asset: string, free: number, locked = 0, nowMs = Date.now()): void {
    const key = asset.trim().toUpperCase();
    if (!key || !Number.isFinite(free)) return;
    this.balances.set(key, {
      asset: key,
      free: Math.max(0, free),
      locked: Number.isFinite(locked) ? Math.max(0, locked) : 0,
      updatedAt: nowMs,
    });
    this.source = 'WS_STREAM';
    this.lastUpdatedAt = nowMs;
  }

  public updateFromRest(
    entries: Array<{ asset: string; free: number; locked?: number }>,
    nowMs = Date.now()
  ): void {
    for (const item of entries) {
      const key = item.asset.trim().toUpperCase();
      if (!key || !Number.isFinite(item.free)) continue;
      this.balances.set(key, {
        asset: key,
        free: Math.max(0, item.free),
        locked: Number.isFinite(item.locked ?? 0) ? Math.max(0, item.locked ?? 0) : 0,
        updatedAt: nowMs,
      });
    }
    this.source = 'REST_SYNC';
    this.lastUpdatedAt = nowMs;
    this.restFallbacks += 1;
  }

  public seedPaper(usdtFree: number, nowMs = Date.now()): void {
    this.balances.set('USDT', {
      asset: 'USDT',
      free: Math.max(0, usdtFree),
      locked: 0,
      updatedAt: nowMs,
    });
    this.source = 'PAPER_SIM';
    this.lastUpdatedAt = nowMs;
  }

  public applyOptimisticDelta(asset: string, deltaFree: number, nowMs = Date.now()): number {
    const key = asset.trim().toUpperCase();
    const cur = this.balances.get(key) ?? { asset: key, free: 0, locked: 0, updatedAt: nowMs };
    const nextFree = Math.max(0, Number((cur.free + deltaFree).toFixed(8)));
    this.balances.set(key, { ...cur, free: nextFree, updatedAt: nowMs });
    this.lastUpdatedAt = nowMs;
    return nextFree;
  }

  public isStale(nowMs = Date.now()): boolean {
    if (this.source === 'PAPER_SIM') return false;
    if (this.lastUpdatedAt === null) return true;
    return nowMs - this.lastUpdatedAt > this.ttlMs;
  }

  public getFreeBalance(asset: string, nowMs = Date.now()): { free: number; fresh: boolean } {
    const key = asset.trim().toUpperCase();
    const entry = this.balances.get(key);
    const fresh = !this.isStale(nowMs) && entry !== undefined;
    if (fresh) {
      this.wsHits += 1;
    }
    return {
      free: entry?.free ?? 0,
      fresh,
    };
  }

  public getSnapshot(nowMs = Date.now()): BalanceCacheSnapshot {
    const usdt = this.balances.get('USDT');
    const ageMs = this.lastUpdatedAt === null ? null : Math.max(0, nowMs - this.lastUpdatedAt);
    return {
      source: this.source,
      usdtFree: Number((usdt?.free ?? 0).toFixed(2)),
      usdtLocked: Number((usdt?.locked ?? 0).toFixed(2)),
      lastUpdatedAt: this.lastUpdatedAt,
      ageMs,
      stale: this.isStale(nowMs),
      wsHits: this.wsHits,
      restFallbacks: this.restFallbacks,
    };
  }
}

export interface MiniTickerItem {
  symbol: string;
  closePrice: number;
  openPrice: number;
  highPrice: number;
  lowPrice: number;
  quoteVolume: number;
  change24hPct: number;
  eventTime: number;
}

/**
 * Parses Binance `!miniTicker@arr` WebSocket payloads into normalized USDT ticker snapshots,
 * with REST `/api/v3/ticker/24hr` fallback parser when WebSocket disconnects.
 */
export function parseMiniTickerArray(raw: unknown, nowMs = Date.now()): MiniTickerItem[] {
  if (!Array.isArray(raw)) return [];
  const out: MiniTickerItem[] = [];
  for (const row of raw) {
    if (!row || typeof row !== 'object') continue;
    const obj = row as Record<string, unknown>;
    const symbol = String(obj.s ?? obj.symbol ?? '').trim().toUpperCase();
    if (!symbol.endsWith('USDT')) continue;
    const closePrice = Number.parseFloat(String(obj.c ?? obj.lastPrice ?? '0'));
    const openPrice = Number.parseFloat(String(obj.o ?? obj.openPrice ?? '0'));
    const highPrice = Number.parseFloat(String(obj.h ?? obj.highPrice ?? closePrice));
    const lowPrice = Number.parseFloat(String(obj.l ?? obj.lowPrice ?? closePrice));
    const quoteVolume = Number.parseFloat(String(obj.q ?? obj.quoteVolume ?? '0'));
    const explicitPct =
      obj.priceChangePercent !== undefined
        ? Number.parseFloat(String(obj.priceChangePercent))
        : openPrice > 0
          ? ((closePrice - openPrice) / openPrice) * 100
          : 0;
    if (!Number.isFinite(closePrice) || closePrice <= 0) continue;
    out.push({
      symbol,
      closePrice,
      openPrice: Number.isFinite(openPrice) ? openPrice : closePrice,
      highPrice: Number.isFinite(highPrice) ? highPrice : closePrice,
      lowPrice: Number.isFinite(lowPrice) ? lowPrice : closePrice,
      quoteVolume: Number.isFinite(quoteVolume) ? quoteVolume : 0,
      change24hPct: Number.isFinite(explicitPct) ? Number(explicitPct.toFixed(2)) : 0,
      eventTime: Number(obj.E ?? nowMs) || nowMs,
    });
  }
  return out;
}
