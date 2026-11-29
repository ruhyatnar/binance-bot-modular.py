import type {
  BackupFileInfo,
  ExecutionMode,
  ProductionReadinessReport,
  ReadinessCheckItem,
} from '../types/trading';

export interface ReadinessInput {
  executionMode: ExecutionMode;
  operatorAuthConfigured: boolean;
  binanceCredentialsConfigured: boolean;
  protectionsEnabled: boolean;
  maxDailyLossUsdt: number;
  apiWeightThrottled: boolean;
  apiWeightUtilizationPct: number;
  exchangeFiltersSource: 'BINANCE_EXCHANGE_INFO' | 'DEFAULT_FALLBACK';
  exchangeFiltersCached: number;
  telegramConfigured: boolean;
  backups: BackupFileInfo[];
  dbOk: boolean;
  circuitBreakerTripped: boolean;
  nowMs?: number;
}

/**
 * Evaluates 8 concrete pre-flight operational checks for production readiness.
 */
export function evaluateProductionReadiness(input: ReadinessInput): ProductionReadinessReport {
  const now = input.nowMs ?? Date.now();
  const checks: ReadinessCheckItem[] = [];

  // 1. SQLite Audit Database health
  checks.push({
    id: 'db_health',
    label: 'Database Audit SQLite (WAL)',
    status: input.dbOk ? 'PASS' : 'FAIL',
    detail: input.dbOk
      ? 'SQLite WAL aktif dan siap menyimpan posisi, proteksi, override & audit trade.'
      : 'Database SQLite gagal diakses atau tidak dapat ditulis.',
  });

  // 2. Operator Authentication Security
  checks.push({
    id: 'operator_auth',
    label: 'Autentikasi Operator (JWT + Rate Limit)',
    status: input.operatorAuthConfigured ? 'PASS' : 'FAIL',
    detail: input.operatorAuthConfigured
      ? 'Passcode operator & proteksi brute-force login aktif.'
      : 'Passcode operator belum diatur — wajib dikonfigurasi sebelum produksi.',
  });

  // 3. Risk Guardrails & Protection Guards
  const guardsOk = input.protectionsEnabled && input.maxDailyLossUsdt > 0 && !input.circuitBreakerTripped;
  checks.push({
    id: 'risk_guards',
    label: 'Protection Guards & Circuit Breaker',
    status: input.circuitBreakerTripped ? 'FAIL' : guardsOk ? 'PASS' : 'WARN',
    detail: input.circuitBreakerTripped
      ? 'Circuit breaker harian sedang aktif — tinjau kerugian sebelum melanjutkan.'
      : guardsOk
        ? `Protection Guards aktif dengan batas rugi harian ${input.maxDailyLossUsdt} USDT.`
        : 'Protection Guards sedang nonaktif; sangat disarankan aktif sebelum live trading.',
  });

  // 4. Binance API Weight Guard
  checks.push({
    id: 'api_weight',
    label: 'API Weight Guard Binance (1m)',
    status: input.apiWeightThrottled
      ? 'FAIL'
      : input.apiWeightUtilizationPct >= 65
        ? 'WARN'
        : 'PASS',
    detail: input.apiWeightThrottled
      ? `API Weight melebihi ambang (${input.apiWeightUtilizationPct.toFixed(1)}%) — entry baru sedang ditahan.`
      : `Penggunaan API Weight aman (${input.apiWeightUtilizationPct.toFixed(1)}%).`,
  });

  // 5. Dynamic exchangeInfo Precision Filters
  const filtersLive = input.exchangeFiltersSource === 'BINANCE_EXCHANGE_INFO' && input.exchangeFiltersCached > 0;
  checks.push({
    id: 'exchange_filters',
    label: 'Cache Filter Presisi exchangeInfo',
    status: filtersLive ? 'PASS' : 'WARN',
    detail: filtersLive
      ? `${input.exchangeFiltersCached} pair ter-cache langsung dari Binance exchangeInfo.`
      : 'Masih memakai fallback filter lokal — segarkan exchangeInfo sebelum live order.',
  });

  // 6. Execution Mode & Exchange Credentials
  const credStatus: ReadinessCheckItem['status'] =
    input.executionMode === 'MAINNET'
      ? input.binanceCredentialsConfigured
        ? 'PASS'
        : 'FAIL'
      : input.binanceCredentialsConfigured
        ? 'PASS'
        : 'WARN';
  checks.push({
    id: 'exchange_creds',
    label: 'Kredensial Binance & Mode Eksekusi',
    status: credStatus,
    detail:
      input.executionMode === 'PAPER'
        ? 'Berjalan di mode PAPER (aman untuk simulasi). Tambahkan BINANCE_API_KEY & SECRET untuk Testnet/Mainnet.'
        : input.binanceCredentialsConfigured
          ? `Kredensial aktif untuk mode ${input.executionMode}.`
          : `Mode ${input.executionMode} membutuhkan BINANCE_API_KEY dan BINANCE_API_SECRET.`,
  });

  // 7. SQLite Backup & Retention
  const latestBackup = input.backups[0] ?? null;
  const backupAgeHours = latestBackup ? (now - latestBackup.createdAt) / 3_600_000 : Infinity;
  checks.push({
    id: 'sqlite_backup',
    label: 'Backup Snapshot SQLite (Retensi)',
    status: latestBackup && backupAgeHours <= 24 ? 'PASS' : 'WARN',
    detail: latestBackup
      ? `Backup terakhir ${latestBackup.filename} (${backupAgeHours.toFixed(1)} jam lalu · total ${input.backups.length} arsip).`
      : 'Belum ada snapshot backup SQLite. Buat backup berkala sebelum menjalankan dana riil.',
  });

  // 8. Telegram RPC Outbound Alerts
  checks.push({
    id: 'telegram_alerts',
    label: 'Notifikasi & Kendali Telegram RPC',
    status: input.telegramConfigured ? 'PASS' : 'WARN',
    detail: input.telegramConfigured
      ? 'Telegram Bot API live terkonfigurasi untuk alert darurat & RPC jarak jauh.'
      : 'Telegram berjalan di mode konsol lokal. Setel TELEGRAM_BOT_TOKEN & CHAT_ID untuk alert VPS.',
  });

  const passCount = checks.filter((c) => c.status === 'PASS').length;
  const warnCount = checks.filter((c) => c.status === 'WARN').length;
  const failCount = checks.filter((c) => c.status === 'FAIL').length;

  // Score: PASS = 100%, WARN = 55%, FAIL = 0%
  const rawScore = ((passCount * 1 + warnCount * 0.55) / checks.length) * 100;
  const score = Math.round(Math.max(0, Math.min(100, rawScore)));
  const verdict: ProductionReadinessReport['verdict'] =
    failCount > 0 ? 'BLOCKED' : warnCount > 0 ? 'CAUTION' : 'READY';

  return {
    score,
    verdict,
    passCount,
    warnCount,
    failCount,
    checks,
    backups: input.backups,
    checkedAt: now,
  };
}

/**
 * Formats an unambiguous, safe SQLite snapshot filename (no path traversal possible).
 */
export function formatBackupFilename(timestampMs = Date.now()): string {
  const d = new Date(timestampMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}_${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
  return `bot_audit_${stamp}.db`;
}

/**
 * Given sorted-newest-first backup filenames, returns older filenames exceeding retention limit.
 */
export function selectBackupsToPrune(filenamesNewestFirst: string[], maxKeep = 7): string[] {
  const keep = Math.max(1, Math.floor(maxKeep));
  if (filenamesNewestFirst.length <= keep) return [];
  return filenamesNewestFirst.slice(keep);
}

/**
 * Per-key alert cooldown throttle to prevent Telegram notification floods while
 * allowing critical alerts (force=true) to bypass throttling immediately.
 */
export class AlertThrottler {
  private lastSent = new Map<string, number>();
  private readonly cooldownMs: number;
  private suppressedCount = 0;

  constructor(cooldownSec = 30) {
    this.cooldownMs = Math.max(1, cooldownSec) * 1000;
  }

  public shouldSend(key: string, options?: { force?: boolean; nowMs?: number }): boolean {
    const now = options?.nowMs ?? Date.now();
    const cleanKey = key.trim().toLowerCase() || 'default';
    if (options?.force) {
      this.lastSent.set(cleanKey, now);
      return true;
    }
    const prev = this.lastSent.get(cleanKey);
    if (prev !== undefined && now - prev < this.cooldownMs) {
      this.suppressedCount += 1;
      return false;
    }
    this.lastSent.set(cleanKey, now);
    if (this.lastSent.size > 200) {
      const oldestKey = this.lastSent.keys().next().value;
      if (oldestKey) this.lastSent.delete(oldestKey);
    }
    return true;
  }

  public getSuppressedCount(): number {
    return this.suppressedCount;
  }
}
