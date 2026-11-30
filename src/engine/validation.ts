import type { BotConfig, ValidationIssue } from '../types/trading';
import { validateGridSellSteps, validateSymbolOverride } from './executionStrategies';

const SYMBOL_REGEX = /^[A-Z0-9]{2,12}USDT$/;

export function normalizeSymbolList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const clean = item.trim().toUpperCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function isNonLoopbackHost(host: string): boolean {
  const clean = host.trim().toLowerCase();
  return clean !== '127.0.0.1' && clean !== 'localhost' && clean !== '::1';
}

export function validateNonLoopbackBind(
  host: string,
  hasAuthConfigured: boolean
): { ok: boolean; error?: string } {
  if (isNonLoopbackHost(host) && !hasAuthConfigured) {
    return {
      ok: false,
      error: `Menolak bind pada host non-loopback '${host}' tanpa autentikasi operator aktif.`,
    };
  }
  return { ok: true };
}

function checkRange(
  issues: ValidationIssue[],
  field: string,
  value: unknown,
  min: number,
  max: number,
  label: string,
  integerOnly = false
): void {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    issues.push({ field, message: `${label} harus berupa angka valid.` });
    return;
  }
  if (integerOnly && !Number.isInteger(value)) {
    issues.push({ field, message: `${label} harus berupa bilangan bulat.` });
    return;
  }
  if (value < min || value > max) {
    issues.push({ field, message: `${label} harus berada di antara ${min} hingga ${max}.` });
  }
}

/**
 * Strict field-level validator for BotConfig before persisting or applying to the live engine.
 */
export function validateBotConfig(cfg: Partial<BotConfig>): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  if (cfg.symbols !== undefined) {
    if (!Array.isArray(cfg.symbols) || cfg.symbols.length === 0) {
      issues.push({ field: 'symbols', message: 'Minimal satu pair USDT aktif harus terdaftar.' });
    } else {
      const seen = new Set<string>();
      for (const s of cfg.symbols) {
        const clean = String(s).trim().toUpperCase();
        if (!SYMBOL_REGEX.test(clean)) {
          issues.push({
            field: 'symbols',
            message: `Format pair '${s}' tidak valid (harus berakhiran USDT, mis. BTCUSDT).`,
          });
        }
        if (seen.has(clean)) {
          issues.push({ field: 'symbols', message: `Pair duplikat ditemukan: ${clean}.` });
        }
        seen.add(clean);
      }
    }
  }

  if (cfg.pairBlacklist !== undefined) {
    if (!Array.isArray(cfg.pairBlacklist)) {
      issues.push({ field: 'pairBlacklist', message: 'Daftar blacklist harus berupa array simbol.' });
    } else {
      for (const s of cfg.pairBlacklist) {
        const clean = String(s).trim().toUpperCase();
        if (clean && !SYMBOL_REGEX.test(clean)) {
          issues.push({
            field: 'pairBlacklist',
            message: `Simbol blacklist '${s}' tidak valid (harus berakhiran USDT, mis. XRPUSDT).`,
          });
        }
      }
    }
  }

  if (cfg.gainThresholdPct !== undefined) {
    checkRange(issues, 'gainThresholdPct', cfg.gainThresholdPct, 0.2, 25, 'Ambang lonjakan 5m (%)');
  }
  if (cfg.rollingWindowSec !== undefined) {
    checkRange(issues, 'rollingWindowSec', cfg.rollingWindowSec, 30, 1800, 'Jendela geser (detik)', true);
  }
  if (cfg.quoteOrderUsdt !== undefined) {
    checkRange(issues, 'quoteOrderUsdt', cfg.quoteOrderUsdt, 10, 10000, 'Alokasi per order (USDT)');
  }
  if (cfg.takeProfitPct !== undefined) {
    checkRange(issues, 'takeProfitPct', cfg.takeProfitPct, 0.5, 50, 'Target Take-Profit (%)');
  }
  if (cfg.trailingStopPct !== undefined) {
    checkRange(issues, 'trailingStopPct', cfg.trailingStopPct, 0.2, 20, 'Trailing Stop-Loss (%)');
  }

  if (
    typeof cfg.takeProfitPct === 'number' &&
    typeof cfg.trailingStopPct === 'number' &&
    Number.isFinite(cfg.takeProfitPct) &&
    Number.isFinite(cfg.trailingStopPct) &&
    cfg.trailingStopPct >= cfg.takeProfitPct
  ) {
    issues.push({
      field: 'trailingStopPct',
      message: 'Trailing Stop-Loss (%) harus lebih kecil dari Target Take-Profit (%).',
    });
  }

  if (cfg.breakevenTriggerPct !== undefined) {
    checkRange(issues, 'breakevenTriggerPct', cfg.breakevenTriggerPct, 0.2, 25, 'Trigger Breakeven Lock (%)');
  }
  if (cfg.breakevenOffsetPct !== undefined) {
    checkRange(issues, 'breakevenOffsetPct', cfg.breakevenOffsetPct, 0, 10, 'Offset Breakeven Lock (%)');
  }
  if (
    typeof cfg.breakevenTriggerPct === 'number' &&
    typeof cfg.breakevenOffsetPct === 'number' &&
    Number.isFinite(cfg.breakevenTriggerPct) &&
    Number.isFinite(cfg.breakevenOffsetPct) &&
    cfg.breakevenOffsetPct >= cfg.breakevenTriggerPct
  ) {
    issues.push({
      field: 'breakevenOffsetPct',
      message: 'Offset Breakeven Lock (%) harus lebih kecil dari Trigger Breakeven Lock (%).',
    });
  }
  if (cfg.maxHoldMinutes !== undefined) {
    checkRange(issues, 'maxHoldMinutes', cfg.maxHoldMinutes, 0, 10080, 'Time-Stop Max Hold (menit)', true);
  }
  if (cfg.maxPortfolioCorrelation !== undefined) {
    checkRange(
      issues,
      'maxPortfolioCorrelation',
      cfg.maxPortfolioCorrelation,
      0.2,
      0.99,
      'Batas korelasi portofolio (Pearson r)'
    );
  }

  if (cfg.orphanTimeoutSec !== undefined) {
    checkRange(issues, 'orphanTimeoutSec', cfg.orphanTimeoutSec, 15, 3600, 'Orphan Timeout (detik)', true);
  }
  if (cfg.maxConcurrentPositions !== undefined) {
    checkRange(
      issues,
      'maxConcurrentPositions',
      cfg.maxConcurrentPositions,
      1,
      10,
      'Max posisi bersamaan',
      true
    );
  }
  if (cfg.maxDailyLossUsdt !== undefined) {
    checkRange(issues, 'maxDailyLossUsdt', cfg.maxDailyLossUsdt, 10, 50000, 'Batas rugi harian (USDT)');
  }
  if (cfg.maxSpreadBps !== undefined) {
    checkRange(issues, 'maxSpreadBps', cfg.maxSpreadBps, 2, 200, 'Batas spread (bps)');
  }
  if (cfg.maxRsiEntry !== undefined) {
    checkRange(issues, 'maxRsiEntry', cfg.maxRsiEntry, 50, 95, 'Batas RSI-14');
  }
  if (cfg.cooldownSeconds !== undefined) {
    checkRange(issues, 'cooldownSeconds', cfg.cooldownSeconds, 10, 3600, 'Cooldown sinyal (detik)', true);
  }
  if (cfg.feeRatePct !== undefined) {
    checkRange(issues, 'feeRatePct', cfg.feeRatePct, 0, 0.5, 'Fee Spot (%)');
  }
  if (cfg.apiWeightLimitPct !== undefined) {
    checkRange(issues, 'apiWeightLimitPct', cfg.apiWeightLimitPct, 20, 95, 'Batas API Weight (%)', true);
  }
  if (cfg.postConfirmCooldownSec !== undefined) {
    checkRange(
      issues,
      'postConfirmCooldownSec',
      cfg.postConfirmCooldownSec,
      0,
      60,
      'Jeda sinkronisasi pasca-order (detik)',
      true
    );
  }
  if (cfg.trailingBuyReboundPct !== undefined) {
    checkRange(
      issues,
      'trailingBuyReboundPct',
      cfg.trailingBuyReboundPct,
      0.1,
      5,
      'Rebound Trailing Buy (%)'
    );
  }
  if (cfg.trailingBuyTimeoutSec !== undefined) {
    checkRange(
      issues,
      'trailingBuyTimeoutSec',
      cfg.trailingBuyTimeoutSec,
      10,
      900,
      'Timeout Trailing Buy (detik)',
      true
    );
  }
  if (cfg.gridSellSteps !== undefined) {
    issues.push(...validateGridSellSteps(cfg.gridSellSteps));
  }
  if (cfg.symbolOverrides !== undefined) {
    if (typeof cfg.symbolOverrides !== 'object' || cfg.symbolOverrides === null || Array.isArray(cfg.symbolOverrides)) {
      issues.push({ field: 'symbolOverrides', message: 'Override per-pair harus berupa objek peta simbol.' });
    } else {
      for (const [sym, ov] of Object.entries(cfg.symbolOverrides)) {
        if (ov && typeof ov === 'object') {
          issues.push(...validateSymbolOverride(sym, ov, cfg));
        }
      }
    }
  }

  if (cfg.executionMode !== undefined) {
    if (!['PAPER', 'TESTNET', 'MAINNET'].includes(cfg.executionMode)) {
      issues.push({ field: 'executionMode', message: 'Mode eksekusi harus PAPER, TESTNET, atau MAINNET.' });
    }
  }

  if (cfg.strategyPreset !== undefined) {
    if (!['VOLATILITY_BREAKOUT', 'EMA_MACD_TREND', 'BB_MEAN_REVERSION'].includes(cfg.strategyPreset)) {
      issues.push({
        field: 'strategyPreset',
        message: 'Preset strategi harus VOLATILITY_BREAKOUT, EMA_MACD_TREND, atau BB_MEAN_REVERSION.',
      });
    }
  }

  if (cfg.positionSizingMode !== undefined) {
    if (!['FIXED_QUOTE', 'ATR_RISK_SCALED'].includes(cfg.positionSizingMode)) {
      issues.push({
        field: 'positionSizingMode',
        message: 'Mode sizing posisi harus FIXED_QUOTE atau ATR_RISK_SCALED.',
      });
    }
  }

  if (cfg.riskPerTradePct !== undefined) {
    checkRange(issues, 'riskPerTradePct', cfg.riskPerTradePct, 0.1, 10, 'Risiko per trade (%)');
  }

  if (cfg.atrStopMultiplier !== undefined) {
    checkRange(issues, 'atrStopMultiplier', cfg.atrStopMultiplier, 0.5, 6, 'Pengali ATR Stop');
  }

  if (cfg.protections !== undefined) {
    const p = cfg.protections;
    checkRange(
      issues,
      'protections.cooldownCandles',
      p.cooldownCandles,
      0,
      500,
      'Cooldown candles',
      true
    );
    checkRange(
      issues,
      'protections.stoplossGuardLimit',
      p.stoplossGuardLimit,
      1,
      50,
      'Batas StoplossGuard',
      true
    );
    checkRange(
      issues,
      'protections.stoplossGuardLookbackMins',
      p.stoplossGuardLookbackMins,
      5,
      1440,
      'Lookback StoplossGuard (menit)',
      true
    );
    checkRange(
      issues,
      'protections.stoplossGuardStopMins',
      p.stoplossGuardStopMins,
      5,
      1440,
      'Durasi kunci StoplossGuard (menit)',
      true
    );
    checkRange(
      issues,
      'protections.maxDrawdownStopPct',
      p.maxDrawdownStopPct,
      0.5,
      100,
      'Batas MaxDrawdown (%)'
    );
  }

  return issues;
}
