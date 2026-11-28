import crypto from 'node:crypto';
import type { ClientOrderPrefix } from '../types/trading';

const PREFIX_LABELS: Record<ClientOrderPrefix, string> = {
  vol: 'Momentum Entry',
  tp: 'Limit Take-Profit',
  sl: 'Trailing Stop Exit',
  man: 'Force Sell Manual',
  pnc: 'Panic Exit',
};

/**
 * Generates a Binance-compliant semantic clientOrderId (<= 36 alphanumeric/underscore chars).
 * Format: <prefix>_<symbol_lower>_<ts36>_<rand4>
 */
export function buildClientOrderId(
  prefix: ClientOrderPrefix,
  symbol: string,
  nowMs = Date.now()
): string {
  const symClean = symbol
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 12);
  const ts36 = Math.floor(nowMs).toString(36);
  const rand = crypto.randomBytes(2).toString('hex');
  return `${prefix}_${symClean}_${ts36}_${rand}`.slice(0, 36);
}

/**
 * Translates a semantic clientOrderId into an operator-readable Indonesian label.
 */
export function describeClientOrderId(cid: string | null | undefined): string {
  if (!cid) return 'Order Sistem';
  const prefix = cid.split('_')[0] as ClientOrderPrefix;
  return PREFIX_LABELS[prefix] ?? 'Order Sistem';
}

/**
 * Bounded exponential backoff helper (2s -> 4s -> 8s -> 16s -> max 30s).
 */
export function nextBackoffMs(currentMs: number, maxMs = 30000): number {
  const base = Number.isFinite(currentMs) && currentMs > 0 ? currentMs : 2000;
  return Math.min(maxMs, Math.round(base * 2));
}

/**
 * Tracks terminal order IDs and clientOrderIds (FILLED / CANCELED / EXPIRED)
 * so stale REST snapshots can never resurrect closed orders as phantom open orders.
 */
export class TerminalOrderTracker {
  private readonly maxEntries: number;
  private terminalCids = new Map<string, number>();
  private terminalOrderIds = new Map<number, number>();

  constructor(maxEntries = 500) {
    this.maxEntries = Math.max(10, maxEntries);
  }

  public markTerminal(orderId?: number | null, clientOrderId?: string | null, nowMs = Date.now()): void {
    if (typeof orderId === 'number' && Number.isFinite(orderId) && orderId > 0) {
      this.terminalOrderIds.set(orderId, nowMs);
      this.evictOldest(this.terminalOrderIds);
    }
    if (clientOrderId && clientOrderId.trim().length > 0) {
      this.terminalCids.set(clientOrderId.trim(), nowMs);
      this.evictOldest(this.terminalCids);
    }
  }

  public isTerminal(orderId?: number | null, clientOrderId?: string | null): boolean {
    if (typeof orderId === 'number' && this.terminalOrderIds.has(orderId)) {
      return true;
    }
    if (clientOrderId && this.terminalCids.has(clientOrderId.trim())) {
      return true;
    }
    return false;
  }

  public size(): number {
    return Math.max(this.terminalCids.size, this.terminalOrderIds.size);
  }

  private evictOldest<K>(map: Map<K, number>): void {
    while (map.size > this.maxEntries) {
      const firstKey = map.keys().next().value;
      if (firstKey === undefined) break;
      map.delete(firstKey);
    }
  }
}
