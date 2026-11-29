import type {
  BotConfig,
  GridSellStep,
  SymbolConfigOverride,
  TrailingBuyWatch,
  ValidationIssue,
} from '../types/trading';

const SYMBOL_REGEX = /^[A-Z0-9]{2,12}USDT$/;

export const DEFAULT_GRID_SELL_STEPS: GridSellStep[] = [
  { stepIndex: 1, targetGainPct: 2.0, sellSharePct: 35 },
  { stepIndex: 2, targetGainPct: 3.5, sellSharePct: 35 },
  { stepIndex: 3, targetGainPct: 5.5, sellSharePct: 30 },
];

export interface TrailingBuyTickDecision {
  action: 'NONE' | 'WAIT' | 'TRIGGER_BUY' | 'EXPIRED';
  watch?: TrailingBuyWatch;
  reason?: string;
}

/**
 * Trailing Buy state machine (dip-chasing entry confirmation).
 * Arms when a strategy signal fires, tracks the lowest price seen, and confirms
 * execution only once price rebounds by >= reboundPct from the local trough.
 */
export class TrailingBuyTracker {
  private watches = new Map<string, TrailingBuyWatch>();

  public arm(params: {
    symbol: string;
    triggerPrice: number;
    reason: string;
    reboundPct: number;
    timeoutSec: number;
    nowMs?: number;
  }): TrailingBuyWatch {
    const sym = params.symbol.trim().toUpperCase();
    const now = params.nowMs ?? Date.now();
    const reboundPct = Math.max(0.1, Math.min(5, params.reboundPct));
    const timeoutMs = Math.max(10, Math.min(900, params.timeoutSec)) * 1000;
    const existing = this.watches.get(sym);

    if (existing && existing.expiresAt > now) {
      const lowestPrice = Math.min(existing.lowestPrice, params.triggerPrice);
      const updated: TrailingBuyWatch = {
        ...existing,
        currentPrice: params.triggerPrice,
        lowestPrice,
        reboundPct,
        reboundTargetPrice: Number((lowestPrice * (1 + reboundPct / 100)).toFixed(6)),
      };
      this.watches.set(sym, updated);
      return updated;
    }

    const watch: TrailingBuyWatch = {
      symbol: sym,
      triggerPrice: params.triggerPrice,
      currentPrice: params.triggerPrice,
      lowestPrice: params.triggerPrice,
      reboundPct,
      reboundTargetPrice: Number((params.triggerPrice * (1 + reboundPct / 100)).toFixed(6)),
      reason: params.reason,
      armedAt: now,
      expiresAt: now + timeoutMs,
    };
    this.watches.set(sym, watch);
    return watch;
  }

  public evaluateTick(symbol: string, currentPrice: number, nowMs = Date.now()): TrailingBuyTickDecision {
    const sym = symbol.trim().toUpperCase();
    const watch = this.watches.get(sym);
    if (!watch || currentPrice <= 0) {
      return { action: 'NONE' };
    }

    if (nowMs >= watch.expiresAt) {
      this.watches.delete(sym);
      return { action: 'EXPIRED', watch, reason: 'TIMEOUT' };
    }

    // Track new lower trough and adjust rebound trigger dynamically downward
    if (currentPrice < watch.lowestPrice) {
      watch.lowestPrice = currentPrice;
      watch.reboundTargetPrice = Number((currentPrice * (1 + watch.reboundPct / 100)).toFixed(6));
    }
    watch.currentPrice = currentPrice;

    // Protect against chasing extreme vertical spikes far above original trigger
    const maxChasePct = Math.max(1.5, watch.reboundPct * 3);
    if (currentPrice > watch.triggerPrice * (1 + maxChasePct / 100)) {
      this.watches.delete(sym);
      return { action: 'EXPIRED', watch, reason: 'MAX_CHASE_EXCEEDED' };
    }

    if (currentPrice >= watch.reboundTargetPrice) {
      this.watches.delete(sym);
      return { action: 'TRIGGER_BUY', watch, reason: 'REBOUND_CONFIRMED' };
    }

    return { action: 'WAIT', watch };
  }

  public isArmed(symbol: string, nowMs = Date.now()): boolean {
    const sym = symbol.trim().toUpperCase();
    const watch = this.watches.get(sym);
    if (!watch) return false;
    if (nowMs >= watch.expiresAt) {
      this.watches.delete(sym);
      return false;
    }
    return true;
  }

  public cancel(symbol: string): boolean {
    return this.watches.delete(symbol.trim().toUpperCase());
  }

  public clearAll(): void {
    this.watches.clear();
  }

  public listWatches(nowMs = Date.now()): TrailingBuyWatch[] {
    const out: TrailingBuyWatch[] = [];
    for (const [sym, watch] of Array.from(this.watches.entries())) {
      if (nowMs >= watch.expiresAt) {
        this.watches.delete(sym);
      } else {
        out.push({ ...watch });
      }
    }
    return out.sort((a, b) => a.armedAt - b.armedAt);
  }
}

export interface GridTakeProfitEvaluation {
  shouldSell: boolean;
  stepIndex: number | null;
  targetGainPct: number | null;
  sellQuantity: number;
  isFinalExit: boolean;
  netGainPct: number;
}

/**
 * Evaluates multi-step Grid Take-Profit partial exit levels.
 * Guarantees each step triggers at most once and merges dust remainders into a final full exit.
 */
export function evaluateGridTakeProfit(params: {
  entryPrice: number;
  currentPrice: number;
  initialQuantity: number;
  remainingQuantity: number;
  executedSteps: number[];
  steps: GridSellStep[];
  feeRatePct: number;
  minNotionalUsdt?: number;
}): GridTakeProfitEvaluation {
  const {
    entryPrice,
    currentPrice,
    initialQuantity,
    remainingQuantity,
    executedSteps,
    steps,
    feeRatePct,
  } = params;
  const minNotional = Math.max(5, params.minNotionalUsdt ?? 5);

  if (entryPrice <= 0 || currentPrice <= 0 || remainingQuantity <= 0 || steps.length === 0) {
    return {
      shouldSell: false,
      stepIndex: null,
      targetGainPct: null,
      sellQuantity: 0,
      isFinalExit: false,
      netGainPct: 0,
    };
  }

  const netGainPct = ((currentPrice - entryPrice) / entryPrice) * 100 - feeRatePct * 2;
  const doneSet = new Set(executedSteps);
  const sorted = [...steps].sort((a, b) => a.targetGainPct - b.targetGainPct);

  const pending = sorted.filter((s) => !doneSet.has(s.stepIndex));
  if (pending.length === 0) {
    return {
      shouldSell: false,
      stepIndex: null,
      targetGainPct: null,
      sellQuantity: 0,
      isFinalExit: false,
      netGainPct,
    };
  }

  const nextStep = pending[0];
  if (netGainPct < nextStep.targetGainPct) {
    return {
      shouldSell: false,
      stepIndex: null,
      targetGainPct: nextStep.targetGainPct,
      sellQuantity: 0,
      isFinalExit: false,
      netGainPct,
    };
  }

  const isLastStep = pending.length === 1;
  const baseQty = initialQuantity > 0 ? initialQuantity : remainingQuantity;
  let sellQty = isLastStep ? remainingQuantity : Math.min(remainingQuantity, baseQty * (nextStep.sellSharePct / 100));

  // Avoid leaving an untradeable dust remainder below Binance minNotional
  const leftoverQty = Math.max(0, remainingQuantity - sellQty);
  const leftoverNotional = leftoverQty * currentPrice;
  const isFinalExit = isLastStep || leftoverQty <= 0 || leftoverNotional < minNotional * 1.1;
  if (isFinalExit) {
    sellQty = remainingQuantity;
  }

  return {
    shouldSell: sellQty > 0,
    stepIndex: nextStep.stepIndex,
    targetGainPct: nextStep.targetGainPct,
    sellQuantity: sellQty,
    isFinalExit,
    netGainPct,
  };
}

/**
 * Resolves the effective BotConfig for a specific symbol by applying any configured per-symbol override.
 */
export function resolveEffectiveSymbolConfig(globalConfig: BotConfig, symbol: string): BotConfig {
  const sym = symbol.trim().toUpperCase();
  const override = globalConfig.symbolOverrides?.[sym];
  if (!override) return globalConfig;

  return {
    ...globalConfig,
    quoteOrderUsdt: override.quoteOrderUsdt ?? globalConfig.quoteOrderUsdt,
    takeProfitPct: override.takeProfitPct ?? globalConfig.takeProfitPct,
    trailingStopPct: override.trailingStopPct ?? globalConfig.trailingStopPct,
    gainThresholdPct: override.gainThresholdPct ?? globalConfig.gainThresholdPct,
    maxRsiEntry: override.maxRsiEntry ?? globalConfig.maxRsiEntry,
    trailingBuyEnabled: override.trailingBuyEnabled ?? globalConfig.trailingBuyEnabled,
    trailingBuyReboundPct: override.trailingBuyReboundPct ?? globalConfig.trailingBuyReboundPct,
    gridTakeProfitEnabled: override.gridTakeProfitEnabled ?? globalConfig.gridTakeProfitEnabled,
  };
}

export function validateGridSellSteps(steps: GridSellStep[]): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > 5) {
    issues.push({
      field: 'gridSellSteps',
      message: 'Multi-Step Take-Profit harus memiliki antara 1 hingga 5 level.',
    });
    return issues;
  }

  let totalShare = 0;
  let prevGain = 0;
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (typeof s.targetGainPct !== 'number' || !Number.isFinite(s.targetGainPct) || s.targetGainPct < 0.3 || s.targetGainPct > 100) {
      issues.push({
        field: `gridSellSteps[${i}].targetGainPct`,
        message: `Target profit level #${i + 1} harus antara 0.3% hingga 100%.`,
      });
    } else if (s.targetGainPct <= prevGain) {
      issues.push({
        field: `gridSellSteps[${i}].targetGainPct`,
        message: `Target profit level #${i + 1} (${s.targetGainPct}%) harus lebih tinggi dari level sebelumnya (${prevGain}%).`,
      });
    }
    prevGain = s.targetGainPct;

    if (typeof s.sellSharePct !== 'number' || !Number.isFinite(s.sellSharePct) || s.sellSharePct < 5 || s.sellSharePct > 100) {
      issues.push({
        field: `gridSellSteps[${i}].sellSharePct`,
        message: `Porsi jual level #${i + 1} harus antara 5% hingga 100%.`,
      });
    } else {
      totalShare += s.sellSharePct;
    }
  }

  if (Math.abs(totalShare - 100) > 0.05) {
    issues.push({
      field: 'gridSellSteps',
      message: `Total porsi jual seluruh level harus tepat 100% (saat ini ${totalShare.toFixed(1)}%).`,
    });
  }

  return issues;
}

export function validateSymbolOverride(
  symbol: string,
  override: SymbolConfigOverride,
  globalConfig?: Partial<BotConfig>
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const sym = symbol.trim().toUpperCase();
  if (!SYMBOL_REGEX.test(sym)) {
    issues.push({ field: 'symbol', message: `Simbol override '${symbol}' tidak valid (harus berakhiran USDT).` });
  }

  const checkOpt = (field: string, val: unknown, min: number, max: number, label: string) => {
    if (val === undefined) return;
    if (typeof val !== 'number' || !Number.isFinite(val) || val < min || val > max) {
      issues.push({ field, message: `${label} (${sym}) harus antara ${min} hingga ${max}.` });
    }
  };

  checkOpt('quoteOrderUsdt', override.quoteOrderUsdt, 10, 10000, 'Alokasi per order (USDT)');
  checkOpt('takeProfitPct', override.takeProfitPct, 0.5, 50, 'Target Take-Profit (%)');
  checkOpt('trailingStopPct', override.trailingStopPct, 0.2, 20, 'Trailing Stop-Loss (%)');
  checkOpt('gainThresholdPct', override.gainThresholdPct, 0.2, 25, 'Ambang lonjakan 5m (%)');
  checkOpt('maxRsiEntry', override.maxRsiEntry, 50, 95, 'Batas RSI-14');
  checkOpt('trailingBuyReboundPct', override.trailingBuyReboundPct, 0.1, 5, 'Rebound Trailing Buy (%)');

  const effTp = override.takeProfitPct ?? globalConfig?.takeProfitPct;
  const effSl = override.trailingStopPct ?? globalConfig?.trailingStopPct;
  if (typeof effTp === 'number' && typeof effSl === 'number' && effSl >= effTp) {
    issues.push({
      field: 'trailingStopPct',
      message: `Trailing Stop-Loss (${effSl}%) untuk ${sym} harus lebih kecil dari Take-Profit (${effTp}%).`,
    });
  }

  return issues;
}
