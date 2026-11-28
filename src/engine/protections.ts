import type {
  PairLock,
  PairLockSource,
  ProtectionGuardStatus,
  ProtectionsConfig,
  ProtectionsSnapshot,
} from '../types/trading';

export const DEFAULT_PROTECTIONS_CONFIG: ProtectionsConfig = {
  enabled: true,
  cooldownCandles: 3,
  stoplossGuardLimit: 2,
  stoplossGuardLookbackMins: 60,
  stoplossGuardStopMins: 30,
  maxDrawdownStopPct: 8.0,
};

interface ClosedTradeEvent {
  symbol: string;
  pnlUsdt: number;
  isStopLoss: boolean;
  closedAt: number;
}

/**
 * Freqtrade-style Protection Guards & Pair Locks manager:
 * - CooldownPeriod: locks a symbol for N 1m-candles after closing a trade
 * - StoplossGuard: locks all entries ('*') if >= limit stop-loss exits happen within lookback window
 * - MaxDrawdown: locks all entries ('*') when daily drawdown exceeds maxDrawdownStopPct
 * - Manual Pair Locks: lock any symbol or '*' globally for a custom duration
 */
export class ProtectionManager {
  private config: ProtectionsConfig;
  private locks: PairLock[] = [];
  private closedEvents: ClosedTradeEvent[] = [];
  private lockSeq = 1;

  constructor(initialConfig: Partial<ProtectionsConfig> = {}) {
    this.config = { ...DEFAULT_PROTECTIONS_CONFIG, ...initialConfig };
  }

  public getConfig(): ProtectionsConfig {
    return { ...this.config };
  }

  public updateConfig(next: Partial<ProtectionsConfig>): ProtectionsConfig {
    this.config = { ...this.config, ...next };
    return this.getConfig();
  }

  public hydrateLocks(saved: PairLock[], nowMs = Date.now()): void {
    this.locks = saved.filter((l) => l.lockUntil > nowMs);
    for (const l of this.locks) {
      const m = /^lock-(\d+)$/.exec(l.id);
      if (m) {
        this.lockSeq = Math.max(this.lockSeq, Number(m[1]) + 1);
      }
    }
  }

  public pruneExpired(nowMs = Date.now()): number {
    const before = this.locks.length;
    this.locks = this.locks.filter((l) => l.lockUntil > nowMs);
    // Prune closed trade events older than 24h
    const cutoff = nowMs - 24 * 60 * 60 * 1000;
    this.closedEvents = this.closedEvents.filter((e) => e.closedAt >= cutoff);
    return before - this.locks.length;
  }

  public lockPair(params: {
    symbol: string;
    durationMinutes: number;
    reason: string;
    source?: PairLockSource;
    nowMs?: number;
  }): PairLock {
    const nowMs = params.nowMs ?? Date.now();
    this.pruneExpired(nowMs);

    const sym = params.symbol.trim().toUpperCase() === '*' ? '*' : params.symbol.trim().toUpperCase();
    const durationMs = Math.max(1, params.durationMinutes) * 60 * 1000;
    const lockUntil = nowMs + durationMs;
    const source: PairLockSource = params.source ?? 'MANUAL';

    // Replace existing lock for same symbol + source if shorter
    const existing = this.locks.find((l) => l.symbol === sym && l.source === source);
    if (existing) {
      existing.lockUntil = Math.max(existing.lockUntil, lockUntil);
      existing.reason = params.reason.trim() || existing.reason;
      existing.lockedAt = nowMs;
      return existing;
    }

    const lock: PairLock = {
      id: `lock-${this.lockSeq++}`,
      symbol: sym,
      reason: params.reason.trim() || 'Dikunci oleh operator',
      source,
      lockedAt: nowMs,
      lockUntil,
    };
    this.locks.push(lock);
    return lock;
  }

  public unlockPair(idOrSymbol: string): { removed: boolean; lock?: PairLock } {
    const query = idOrSymbol.trim();
    const idx = this.locks.findIndex(
      (l) => l.id === query || l.symbol.toUpperCase() === query.toUpperCase()
    );
    if (idx === -1) return { removed: false };
    const [removed] = this.locks.splice(idx, 1);
    return { removed: true, lock: removed };
  }

  public findActiveLock(symbol: string, nowMs = Date.now()): PairLock | null {
    this.pruneExpired(nowMs);
    const sym = symbol.trim().toUpperCase();
    // Global lock takes priority if protections enabled OR if manual global lock exists
    for (const lock of this.locks) {
      if (lock.lockUntil <= nowMs) continue;
      if (!this.config.enabled && lock.source !== 'MANUAL') continue;
      if (lock.symbol === '*' || lock.symbol === sym) {
        return lock;
      }
    }
    return null;
  }

  public recordClosedTrade(params: {
    symbol: string;
    pnlUsdt: number;
    isStopLoss: boolean;
    dailyDrawdownPct: number;
    candleIntervalSecs?: number;
    nowMs?: number;
  }): PairLock[] {
    const nowMs = params.nowMs ?? Date.now();
    this.pruneExpired(nowMs);

    const sym = params.symbol.trim().toUpperCase();
    this.closedEvents.push({
      symbol: sym,
      pnlUsdt: params.pnlUsdt,
      isStopLoss: params.isStopLoss,
      closedAt: nowMs,
    });

    if (!this.config.enabled) return [];

    const created: PairLock[] = [];
    const candleSecs = params.candleIntervalSecs ?? 60;

    // 1. CooldownPeriod per pair
    if (this.config.cooldownCandles > 0) {
      const mins = Math.max(1, Math.ceil((this.config.cooldownCandles * candleSecs) / 60));
      created.push(
        this.lockPair({
          symbol: sym,
          durationMinutes: mins,
          reason: `CooldownPeriod aktif (${this.config.cooldownCandles} candle pasca-exit)`,
          source: 'COOLDOWN',
          nowMs,
        })
      );
    }

    // 2. StoplossGuard global lock
    const lookbackMs = this.config.stoplossGuardLookbackMins * 60 * 1000;
    const recentStopLosses = this.closedEvents.filter(
      (e) => e.closedAt >= nowMs - lookbackMs && (e.isStopLoss || e.pnlUsdt < 0)
    );
    if (recentStopLosses.length >= this.config.stoplossGuardLimit) {
      created.push(
        this.lockPair({
          symbol: '*',
          durationMinutes: this.config.stoplossGuardStopMins,
          reason: `StoplossGuard: ${recentStopLosses.length} rugi/SL dalam ${this.config.stoplossGuardLookbackMins}m`,
          source: 'STOPLOSS_GUARD',
          nowMs,
        })
      );
    }

    // 3. MaxDrawdown global lock
    if (params.dailyDrawdownPct >= this.config.maxDrawdownStopPct) {
      created.push(
        this.lockPair({
          symbol: '*',
          durationMinutes: Math.max(30, this.config.stoplossGuardStopMins),
          reason: `MaxDrawdown tercapai (${params.dailyDrawdownPct.toFixed(2)}% >= ${this.config.maxDrawdownStopPct}%)`,
          source: 'MAX_DRAWDOWN',
          nowMs,
        })
      );
    }

    return created;
  }

  public getSnapshot(nowMs = Date.now(), dailyDrawdownPct = 0): ProtectionsSnapshot {
    this.pruneExpired(nowMs);
    const lookbackMs = this.config.stoplossGuardLookbackMins * 60 * 1000;
    const recentSlCount = this.closedEvents.filter(
      (e) => e.closedAt >= nowMs - lookbackMs && (e.isStopLoss || e.pnlUsdt < 0)
    ).length;

    const cooldownActiveCount = this.locks.filter((l) => l.source === 'COOLDOWN').length;
    const slTriggered = this.locks.some((l) => l.source === 'STOPLOSS_GUARD');
    const ddTriggered =
      this.locks.some((l) => l.source === 'MAX_DRAWDOWN') ||
      (this.config.enabled && dailyDrawdownPct >= this.config.maxDrawdownStopPct);

    const guards: ProtectionGuardStatus[] = [
      {
        name: 'CooldownPeriod',
        enabled: this.config.enabled && this.config.cooldownCandles > 0,
        triggered: cooldownActiveCount > 0,
        summary:
          cooldownActiveCount > 0
            ? `${cooldownActiveCount} pair sedang cooldown (${this.config.cooldownCandles} candle)`
            : `Jeda ${this.config.cooldownCandles} candle pasca-penutupan`,
      },
      {
        name: 'StoplossGuard',
        enabled: this.config.enabled,
        triggered: slTriggered,
        summary: `${recentSlCount}/${this.config.stoplossGuardLimit} rugi dalam ${this.config.stoplossGuardLookbackMins}m (kunci ${this.config.stoplossGuardStopMins}m)`,
      },
      {
        name: 'MaxDrawdown',
        enabled: this.config.enabled,
        triggered: ddTriggered,
        summary: `Drawdown ${dailyDrawdownPct.toFixed(2)}% / batas ${this.config.maxDrawdownStopPct.toFixed(1)}%`,
      },
    ];

    return {
      enabled: this.config.enabled,
      guards,
      locks: this.locks.map((l) => ({ ...l })),
    };
  }
}
