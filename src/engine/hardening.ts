import { DEFAULT_EXCHANGE_FILTERS, type ExchangeSymbolFilter } from './tradingLogic';

export type ExchangeErrorSeverity = 'TRANSIENT' | 'FATAL';

export interface ClassifiedExchangeError {
  severity: ExchangeErrorSeverity;
  code: string;
  category: string;
  shouldAlertTelegram: boolean;
  shouldRetry: boolean;
  message: string;
}

export interface ApiWeightStatus {
  usedWeight1m: number;
  maxWeight1m: number;
  limitPct: number;
  utilizationPct: number;
  throttled: boolean;
  lastUpdated: number;
}

export interface ErrorStatsSnapshot {
  transientCount: number;
  fatalCount: number;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  lastErrorSeverity: ExchangeErrorSeverity | null;
  lastErrorAt: number | null;
}

export interface ExchangeFilterCacheSnapshot {
  cachedSymbolsCount: number;
  source: 'BINANCE_EXCHANGE_INFO' | 'DEFAULT_FALLBACK';
  lastRefreshedAt: number | null;
  ttlSec: number;
  activeFilters: ExchangeSymbolFilter[];
}

const TRANSIENT_BINANCE_CODES = new Set([
  '-1000', // Unknown / temporary exchange issue
  '-1001', // Internal error; disconnected
  '-1003', // Too many requests / rate limit
  '-1006', // Unexpected response
  '-1007', // Timeout waiting for backend server
  '-1021', // Timestamp outside recvWindow
]);

const FATAL_BINANCE_CODES = new Set([
  '-1013', // Filter failure (LOT_SIZE / PRICE_FILTER / NOTIONAL)
  '-1022', // Invalid signature
  '-2010', // New order rejected (e.g., insufficient balance)
  '-2011', // Cancel rejected
  '-2014', // API-key format invalid
  '-2015', // Invalid API-key, IP, or permissions
]);

const TRANSIENT_NETWORK_TOKENS = [
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
  'FETCH FAILED',
  'TIMEOUT',
  'ABORTED',
  'HTTP 429',
  '429',
  '502',
  '503',
  '504',
];

const FATAL_TOKENS = [
  'HTTP 418',
  'IP BANNED',
  'INSUFFICIENT BALANCE',
  'FILTER FAILURE',
  'MIN_NOTIONAL',
  'NOTIONAL',
  'INVALID API-KEY',
  'INVALID SIGNATURE',
  'PERMISSION',
];

/**
 * Classifies Binance / network errors into TRANSIENT (suppress Telegram spam, retry with backoff)
 * vs FATAL (escalate immediately to operator / Telegram alert).
 */
export function classifyExchangeError(
  err: unknown,
  explicitCode?: string | number
): ClassifiedExchangeError {
  const errObj = typeof err === 'object' && err !== null ? (err as Record<string, unknown>) : {};
  const rawMessage =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : typeof errObj.message === 'string'
          ? errObj.message
          : typeof errObj.msg === 'string'
            ? errObj.msg
            : String(err ?? 'Unknown error');
  const objCode = explicitCode ?? errObj.code ?? errObj.status;
  let code = objCode !== undefined && objCode !== null ? String(objCode).trim() : '';

  if (!code) {
    const codeMatch = rawMessage.match(/(?:code[:\s=]*|\[)(-\d{4})(?:\])?/i);
    if (codeMatch) {
      code = codeMatch[1];
    } else {
      const httpMatch = rawMessage.match(/\b(418|429|500|502|503|504)\b/);
      if (httpMatch) code = httpMatch[1];
    }
  }

  const upper = rawMessage.toUpperCase();

  if (code === '418' || FATAL_BINANCE_CODES.has(code) || FATAL_TOKENS.some((t) => upper.includes(t))) {
    return {
      severity: 'FATAL',
      code: code || 'FATAL_EXCHANGE',
      category: code === '418' ? 'IP_BAN' : 'EXCHANGE_REJECT',
      shouldAlertTelegram: true,
      shouldRetry: false,
      message: rawMessage,
    };
  }

  if (
    code === '429' ||
    code === '502' ||
    code === '503' ||
    code === '504' ||
    TRANSIENT_BINANCE_CODES.has(code) ||
    TRANSIENT_NETWORK_TOKENS.some((t) => upper.includes(t))
  ) {
    return {
      severity: 'TRANSIENT',
      code: code || 'NETWORK_TRANSIENT',
      category: code === '-1021' ? 'CLOCK_DRIFT' : code === '429' || code === '-1003' ? 'RATE_LIMIT' : 'NETWORK_BLIP',
      shouldAlertTelegram: false,
      shouldRetry: true,
      message: rawMessage,
    };
  }

  // Default to FATAL for unrecognized execution errors so genuine bugs are not silently swallowed
  return {
    severity: 'FATAL',
    code: code || 'UNKNOWN_ERROR',
    category: 'EXECUTION_ERROR',
    shouldAlertTelegram: true,
    shouldRetry: false,
    message: rawMessage,
  };
}

/**
 * Extracts validated PRICE_FILTER, LOT_SIZE, and NOTIONAL / MIN_NOTIONAL filters
 * from a Binance /api/v3/exchangeInfo response payload.
 */
export function parseExchangeInfoSymbols(payload: unknown): Record<string, ExchangeSymbolFilter> {
  const result: Record<string, ExchangeSymbolFilter> = {};
  if (!payload || typeof payload !== 'object') return result;
  const symbols = (payload as { symbols?: unknown }).symbols;
  if (!Array.isArray(symbols)) return result;

  for (const item of symbols) {
    if (!item || typeof item !== 'object') continue;
    const row = item as { symbol?: unknown; filters?: unknown };
    const sym = typeof row.symbol === 'string' ? row.symbol.trim().toUpperCase() : '';
    if (!sym || !Array.isArray(row.filters)) continue;

    const fallback = DEFAULT_EXCHANGE_FILTERS[sym] ?? {
      symbol: sym,
      tickSize: 0.01,
      stepSize: 0.001,
      minNotional: 5,
    };
    let tickSize = fallback.tickSize;
    let stepSize = fallback.stepSize;
    let minNotional = fallback.minNotional;

    for (const flt of row.filters) {
      if (!flt || typeof flt !== 'object') continue;
      const f = flt as Record<string, unknown>;
      const fType = String(f.filterType ?? '');
      if (fType === 'PRICE_FILTER') {
        const parsed = parseFloat(String(f.tickSize ?? ''));
        if (Number.isFinite(parsed) && parsed > 0) tickSize = parsed;
      } else if (fType === 'LOT_SIZE') {
        const parsed = parseFloat(String(f.stepSize ?? ''));
        if (Number.isFinite(parsed) && parsed > 0) stepSize = parsed;
      } else if (fType === 'NOTIONAL' || fType === 'MIN_NOTIONAL') {
        const parsed = parseFloat(String(f.minNotional ?? ''));
        if (Number.isFinite(parsed) && parsed >= 0) minNotional = parsed;
      }
    }

    result[sym] = {
      symbol: sym,
      tickSize,
      stepSize,
      minNotional,
    };
  }

  return result;
}

/**
 * Dynamic Binance exchangeInfo filter cache with TTL expiration and safe static fallback.
 */
export class ExchangeFilterCache {
  private readonly ttlMs: number;
  private filters = new Map<string, ExchangeSymbolFilter>();
  private source: 'BINANCE_EXCHANGE_INFO' | 'DEFAULT_FALLBACK' = 'DEFAULT_FALLBACK';
  private lastRefreshedAt: number | null = null;

  constructor(ttlMs = 3600_000) {
    this.ttlMs = Math.max(60_000, ttlMs);
    for (const [sym, flt] of Object.entries(DEFAULT_EXCHANGE_FILTERS)) {
      this.filters.set(sym, { ...flt });
    }
  }

  public updateFromExchangeInfo(payload: unknown, nowMs = Date.now()): number {
    const parsed = parseExchangeInfoSymbols(payload);
    const entries = Object.entries(parsed);
    if (entries.length === 0) return 0;

    for (const [sym, flt] of entries) {
      this.filters.set(sym, flt);
    }
    this.source = 'BINANCE_EXCHANGE_INFO';
    this.lastRefreshedAt = nowMs;
    return entries.length;
  }

  public isExpired(nowMs = Date.now()): boolean {
    if (this.lastRefreshedAt === null) return true;
    return nowMs - this.lastRefreshedAt >= this.ttlMs;
  }

  public getFilter(symbol: string): ExchangeSymbolFilter {
    const sym = symbol.trim().toUpperCase();
    const cached = this.filters.get(sym);
    if (cached) return cached;
    return {
      symbol: sym,
      tickSize: 0.01,
      stepSize: 0.001,
      minNotional: 5,
    };
  }

  public getSnapshot(activeSymbols: string[]): ExchangeFilterCacheSnapshot {
    const unique = Array.from(new Set(activeSymbols.map((s) => s.trim().toUpperCase()).filter(Boolean)));
    return {
      cachedSymbolsCount: this.filters.size,
      source: this.source,
      lastRefreshedAt: this.lastRefreshedAt,
      ttlSec: Math.round(this.ttlMs / 1000),
      activeFilters: unique.map((sym) => this.getFilter(sym)),
    };
  }
}

/**
 * Tracks Binance 1-minute API weight usage (x-mbx-used-weight-1m) against maxWeight1m (6000)
 * and throttles non-critical new entries once utilization reaches limitPct.
 */
export class ApiWeightGuard {
  private readonly maxWeight1m: number;
  private limitPct: number;
  private usedWeight1m = 0;
  private windowMinute = -1;
  private lastUpdated = 0;

  constructor(maxWeight1m = 6000, limitPct = 80) {
    this.maxWeight1m = Math.max(100, maxWeight1m);
    this.limitPct = Math.max(20, Math.min(95, limitPct));
  }

  public setLimitPct(limitPct: number): void {
    if (Number.isFinite(limitPct)) {
      this.limitPct = Math.max(20, Math.min(95, limitPct));
    }
  }

  private rollWindowIfNeeded(nowMs: number): void {
    const currentMin = Math.floor(nowMs / 60_000);
    if (this.windowMinute !== currentMin) {
      this.windowMinute = currentMin;
      this.usedWeight1m = 0;
    }
  }

  public recordHeaderWeight(headerValue: string | number | null | undefined, nowMs = Date.now()): void {
    if (headerValue === null || headerValue === undefined) return;
    const parsed = typeof headerValue === 'number' ? headerValue : parseInt(String(headerValue), 10);
    if (!Number.isFinite(parsed) || parsed < 0) return;

    this.rollWindowIfNeeded(nowMs);
    this.usedWeight1m = Math.max(this.usedWeight1m, parsed);
    this.lastUpdated = nowMs;
  }

  public recordEstimatedWeight(deltaWeight: number, nowMs = Date.now()): void {
    if (!Number.isFinite(deltaWeight) || deltaWeight <= 0) return;
    this.rollWindowIfNeeded(nowMs);
    this.usedWeight1m += Math.round(deltaWeight);
    this.lastUpdated = nowMs;
  }

  public isThrottled(nowMs = Date.now()): boolean {
    this.rollWindowIfNeeded(nowMs);
    const threshold = (this.maxWeight1m * this.limitPct) / 100;
    return this.usedWeight1m >= threshold;
  }

  public getStatus(nowMs = Date.now()): ApiWeightStatus {
    this.rollWindowIfNeeded(nowMs);
    const utilizationPct = Number(
      Math.min(100, (this.usedWeight1m / this.maxWeight1m) * 100).toFixed(1)
    );
    return {
      usedWeight1m: this.usedWeight1m,
      maxWeight1m: this.maxWeight1m,
      limitPct: this.limitPct,
      utilizationPct,
      throttled: this.isThrottled(nowMs),
      lastUpdated: this.lastUpdated,
    };
  }
}

/**
 * Per-symbol FIFO async execution mutex + post-order-confirmation sync cooldown.
 * Prevents concurrent tick / UserDataStream / manual actions from colliding on the same pair.
 */
export class SymbolExecutionQueue {
  private tails = new Map<string, Promise<void>>();
  private activeDepth = new Map<string, number>();
  private confirmCooldownUntil = new Map<string, number>();

  public async runExclusive<T>(symbol: string, task: () => Promise<T>): Promise<T> {
    const sym = symbol.trim().toUpperCase();
    const prev = this.tails.get(sym) ?? Promise.resolve();

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const nextTail = prev.then(() => gate);
    this.tails.set(sym, nextTail);
    this.activeDepth.set(sym, (this.activeDepth.get(sym) ?? 0) + 1);

    await prev;
    try {
      return await task();
    } finally {
      const remaining = (this.activeDepth.get(sym) ?? 1) - 1;
      if (remaining <= 0) {
        this.activeDepth.delete(sym);
      } else {
        this.activeDepth.set(sym, remaining);
      }
      release();
      if (this.tails.get(sym) === nextTail) {
        this.tails.delete(sym);
      }
    }
  }

  public markOrderConfirmed(symbol: string, cooldownSec: number, nowMs = Date.now()): void {
    const sym = symbol.trim().toUpperCase();
    if (cooldownSec <= 0) return;
    const until = nowMs + Math.round(cooldownSec * 1000);
    const prev = this.confirmCooldownUntil.get(sym) ?? 0;
    this.confirmCooldownUntil.set(sym, Math.max(prev, until));
  }

  public getCooldownRemainingSec(symbol: string, nowMs = Date.now()): number {
    const sym = symbol.trim().toUpperCase();
    const until = this.confirmCooldownUntil.get(sym) ?? 0;
    if (until <= nowMs) {
      if (until > 0) this.confirmCooldownUntil.delete(sym);
      return 0;
    }
    return Number(((until - nowMs) / 1000).toFixed(1));
  }

  public isInPostConfirmCooldown(symbol: string, nowMs = Date.now()): boolean {
    return this.getCooldownRemainingSec(symbol, nowMs) > 0;
  }

  public getActiveCooldownSymbols(nowMs = Date.now()): Array<{ symbol: string; remainingSec: number }> {
    const out: Array<{ symbol: string; remainingSec: number }> = [];
    for (const [sym, until] of Array.from(this.confirmCooldownUntil.entries())) {
      if (until <= nowMs) {
        this.confirmCooldownUntil.delete(sym);
      } else {
        out.push({ symbol: sym, remainingSec: Number(((until - nowMs) / 1000).toFixed(1)) });
      }
    }
    return out;
  }

  public getQueuedSymbolCount(): number {
    return this.activeDepth.size;
  }
}

interface LoginBucket {
  failedCount: number;
  firstFailedAt: number;
  blockedUntil: number;
}

export interface LoginRateLimitCheck {
  allowed: boolean;
  retryAfterSec: number;
  remainingAttempts: number;
}

/**
 * Bounded per-IP brute-force login rate limiter.
 * Blocks an IP for blockDurationMs after maxAttempts consecutive failures within windowMs.
 */
export class LoginRateLimiter {
  private readonly maxAttempts: number;
  private readonly windowMs: number;
  private readonly blockDurationMs: number;
  private readonly maxTrackedIps: number;
  private buckets = new Map<string, LoginBucket>();

  constructor(opts?: {
    maxAttempts?: number;
    windowMs?: number;
    blockDurationMs?: number;
    maxTrackedIps?: number;
  }) {
    this.maxAttempts = Math.max(1, opts?.maxAttempts ?? 5);
    this.windowMs = Math.max(10_000, opts?.windowMs ?? 15 * 60_000);
    this.blockDurationMs = Math.max(10_000, opts?.blockDurationMs ?? 15 * 60_000);
    this.maxTrackedIps = Math.max(50, opts?.maxTrackedIps ?? 2000);
  }

  private normalizeKey(clientKey: string): string {
    const cleaned = (clientKey || 'unknown').trim().toLowerCase().slice(0, 64);
    return cleaned || 'unknown';
  }

  private pruneIfNeeded(nowMs: number): void {
    for (const [key, b] of Array.from(this.buckets.entries())) {
      const expiredBlock = b.blockedUntil > 0 && b.blockedUntil <= nowMs;
      const expiredWindow = b.blockedUntil === 0 && nowMs - b.firstFailedAt > this.windowMs;
      if (expiredBlock || expiredWindow) {
        this.buckets.delete(key);
      }
    }
    if (this.buckets.size > this.maxTrackedIps) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey) this.buckets.delete(oldestKey);
    }
  }

  public check(clientKey: string, nowMs = Date.now()): LoginRateLimitCheck {
    const key = this.normalizeKey(clientKey);
    const bucket = this.buckets.get(key);
    if (!bucket) {
      return { allowed: true, retryAfterSec: 0, remainingAttempts: this.maxAttempts };
    }
    if (bucket.blockedUntil > nowMs) {
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((bucket.blockedUntil - nowMs) / 1000)),
        remainingAttempts: 0,
      };
    }
    if (bucket.blockedUntil > 0 && bucket.blockedUntil <= nowMs) {
      this.buckets.delete(key);
      return { allowed: true, retryAfterSec: 0, remainingAttempts: this.maxAttempts };
    }
    if (nowMs - bucket.firstFailedAt > this.windowMs) {
      this.buckets.delete(key);
      return { allowed: true, retryAfterSec: 0, remainingAttempts: this.maxAttempts };
    }
    return {
      allowed: true,
      retryAfterSec: 0,
      remainingAttempts: Math.max(0, this.maxAttempts - bucket.failedCount),
    };
  }

  public recordFailure(clientKey: string, nowMs = Date.now()): LoginRateLimitCheck {
    this.pruneIfNeeded(nowMs);
    const key = this.normalizeKey(clientKey);
    let bucket = this.buckets.get(key);

    if (!bucket || nowMs - bucket.firstFailedAt > this.windowMs || (bucket.blockedUntil > 0 && bucket.blockedUntil <= nowMs)) {
      bucket = { failedCount: 0, firstFailedAt: nowMs, blockedUntil: 0 };
    }

    bucket.failedCount += 1;
    if (bucket.failedCount >= this.maxAttempts) {
      bucket.blockedUntil = nowMs + this.blockDurationMs;
      this.buckets.set(key, bucket);
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil(this.blockDurationMs / 1000)),
        remainingAttempts: 0,
      };
    }

    this.buckets.set(key, bucket);
    return {
      allowed: true,
      retryAfterSec: 0,
      remainingAttempts: Math.max(0, this.maxAttempts - bucket.failedCount),
    };
  }

  public recordSuccess(clientKey: string): void {
    this.buckets.delete(this.normalizeKey(clientKey));
  }

  public getActiveBlockedCount(nowMs = Date.now()): number {
    let blocked = 0;
    for (const bucket of this.buckets.values()) {
      if (bucket.blockedUntil > nowMs) blocked += 1;
    }
    return blocked;
  }
}
