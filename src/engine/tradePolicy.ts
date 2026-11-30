export type PositionDirection = 'LONG' | 'SHORT';

export type UnifiedExitReason =
  | 'TAKE_PROFIT'
  | 'TRAILING_STOP'
  | 'BREAKEVEN_STOP'
  | 'TIME_STOP';

export interface TradePolicyConfig {
  takeProfitPct: number;
  trailingStopPct: number;
  breakevenLockEnabled: boolean;
  breakevenTriggerPct: number;
  breakevenOffsetPct: number;
  trailingActivationPct?: number;
  maxHoldMinutes?: number;
}

export interface PostEntryWickRange {
  effectiveHigh: number;
  effectiveLow: number;
  wasClipped: boolean;
}

export interface ExitPolicyBarInput {
  side?: PositionDirection;
  entryPrice: number;
  entryTimeMs: number;
  barTimeMs: number;
  barOpen: number;
  barHigh: number;
  barLow: number;
  barClose: number;
  highestPrice: number;
  lowestPrice?: number;
  breakevenLocked?: boolean;
  takeProfitPrice?: number;
  policy: TradePolicyConfig;
  isEntryBar?: boolean;
  checkSingleTp?: boolean;
}

export interface ExitPolicyEvaluation {
  newHighestPrice: number;
  newLowestPrice: number;
  breakevenLocked: boolean;
  effectiveStopPrice: number;
  takeProfitPrice: number;
  shouldExit: boolean;
  exitReason: UnifiedExitReason | null;
  triggerPrice: number | null;
}

/**
 * Prevents wicks that occurred BEFORE an intrabar entry fill from falsely triggering
 * stop-loss or take-profit on the exact entry candle (anti-drift live <-> backtest guard).
 */
export function computePostEntryWickRange(input: {
  entryPrice: number;
  barHigh: number;
  barLow: number;
  barClose: number;
  isEntryBar: boolean;
}): PostEntryWickRange {
  if (!input.isEntryBar) {
    return {
      effectiveHigh: input.barHigh,
      effectiveLow: input.barLow,
      wasClipped: false,
    };
  }
  const effectiveHigh = Math.max(input.entryPrice, input.barClose);
  const effectiveLow = Math.min(input.entryPrice, input.barClose);
  return {
    effectiveHigh,
    effectiveLow,
    wasClipped: effectiveHigh < input.barHigh || effectiveLow > input.barLow,
  };
}

/**
 * Canonical single-source-of-truth exit evaluator shared by BOTH the Live Trading Engine
 * and the Historical Backtester (supports Spot LONG and Futures LONG/SHORT).
 *
 * Precedence (conservative):
 * 1. Existing protective stop floor (Trailing Stop or Breakeven Lock) checked against bar low/high
 *    using PRIOR watermark before expanding the watermark on the same bar (no lookahead).
 * 2. Take-Profit target (when `checkSingleTp` is enabled).
 * 3. Watermark update -> Breakeven Lock activation -> Trailing Stop ratchet -> Close check.
 * 4. Time-Stop (`maxHoldMinutes > 0`) when holding duration exceeds limit.
 */
export function evaluatePositionExitPolicy(input: ExitPolicyBarInput): ExitPolicyEvaluation {
  const side: PositionDirection = input.side ?? 'LONG';
  const entry = input.entryPrice;
  const { policy } = input;
  const checkSingleTp = input.checkSingleTp ?? true;

  const tpPrice =
    input.takeProfitPrice && input.takeProfitPrice > 0
      ? input.takeProfitPrice
      : side === 'LONG'
        ? entry * (1 + policy.takeProfitPct / 100)
        : entry * (1 - policy.takeProfitPct / 100);

  const wick = computePostEntryWickRange({
    entryPrice: entry,
    barHigh: input.barHigh,
    barLow: input.barLow,
    barClose: input.barClose,
    isEntryBar: Boolean(input.isEntryBar),
  });

  const trailFrac = Math.max(0.05, policy.trailingStopPct) / 100;
  const activationFrac = Math.max(0, policy.trailingActivationPct ?? 0) / 100;
  const beTriggerFrac = Math.max(0.1, policy.breakevenTriggerPct) / 100;
  const beOffsetFrac = Math.max(0, policy.breakevenOffsetPct) / 100;

  let highest = Math.max(entry, input.highestPrice || entry);
  let lowest = Math.min(entry, input.lowestPrice && input.lowestPrice > 0 ? input.lowestPrice : entry);
  let beLocked = Boolean(input.breakevenLocked);

  const computeStop = (hi: number, lo: number, locked: boolean): { stop: number; isBeFloor: boolean } => {
    if (side === 'LONG') {
      const activated = activationFrac <= 0 || hi >= entry * (1 + activationFrac);
      const trailAnchor = activated ? hi : entry;
      const trailStop = trailAnchor * (1 - trailFrac);
      if (policy.breakevenLockEnabled && locked) {
        const beStop = entry * (1 + beOffsetFrac);
        if (beStop >= trailStop) {
          return { stop: beStop, isBeFloor: true };
        }
      }
      return { stop: trailStop, isBeFloor: false };
    } else {
      const activated = activationFrac <= 0 || lo <= entry * (1 - activationFrac);
      const trailAnchor = activated ? lo : entry;
      const trailStop = trailAnchor * (1 + trailFrac);
      if (policy.breakevenLockEnabled && locked) {
        const beStop = entry * (1 - beOffsetFrac);
        if (beStop <= trailStop) {
          return { stop: beStop, isBeFloor: true };
        }
      }
      return { stop: trailStop, isBeFloor: false };
    }
  };

  // Step 1: Evaluate prior stop floor against bar low/high (conservative, no lookahead)
  const priorStop = computeStop(highest, lowest, beLocked);
  if (side === 'LONG') {
    if (wick.effectiveLow <= priorStop.stop) {
      return {
        newHighestPrice: highest,
        newLowestPrice: Math.min(lowest, wick.effectiveLow),
        breakevenLocked: beLocked,
        effectiveStopPrice: priorStop.stop,
        takeProfitPrice: tpPrice,
        shouldExit: true,
        exitReason: priorStop.isBeFloor ? 'BREAKEVEN_STOP' : 'TRAILING_STOP',
        triggerPrice: Math.min(input.barOpen, priorStop.stop),
      };
    }
    if (checkSingleTp && wick.effectiveHigh >= tpPrice) {
      return {
        newHighestPrice: Math.max(highest, wick.effectiveHigh),
        newLowestPrice: lowest,
        breakevenLocked: beLocked,
        effectiveStopPrice: priorStop.stop,
        takeProfitPrice: tpPrice,
        shouldExit: true,
        exitReason: 'TAKE_PROFIT',
        triggerPrice: tpPrice,
      };
    }
  } else {
    if (wick.effectiveHigh >= priorStop.stop) {
      return {
        newHighestPrice: Math.max(highest, wick.effectiveHigh),
        newLowestPrice: lowest,
        breakevenLocked: beLocked,
        effectiveStopPrice: priorStop.stop,
        takeProfitPrice: tpPrice,
        shouldExit: true,
        exitReason: priorStop.isBeFloor ? 'BREAKEVEN_STOP' : 'TRAILING_STOP',
        triggerPrice: Math.max(input.barOpen, priorStop.stop),
      };
    }
    if (checkSingleTp && wick.effectiveLow <= tpPrice) {
      return {
        newHighestPrice: highest,
        newLowestPrice: Math.min(lowest, wick.effectiveLow),
        breakevenLocked: beLocked,
        effectiveStopPrice: priorStop.stop,
        takeProfitPrice: tpPrice,
        shouldExit: true,
        exitReason: 'TAKE_PROFIT',
        triggerPrice: tpPrice,
      };
    }
  }

  // Step 2: Advance watermarks and check Breakeven Lock arming
  highest = Math.max(highest, wick.effectiveHigh);
  lowest = Math.min(lowest, wick.effectiveLow);

  if (policy.breakevenLockEnabled && !beLocked) {
    if (side === 'LONG' && highest >= entry * (1 + beTriggerFrac)) {
      beLocked = true;
    } else if (side === 'SHORT' && lowest <= entry * (1 - beTriggerFrac)) {
      beLocked = true;
    }
  }

  // Step 3: Re-evaluate updated stop floor against bar close
  const updatedStop = computeStop(highest, lowest, beLocked);
  if (side === 'LONG' && input.barClose <= updatedStop.stop) {
    return {
      newHighestPrice: highest,
      newLowestPrice: lowest,
      breakevenLocked: beLocked,
      effectiveStopPrice: updatedStop.stop,
      takeProfitPrice: tpPrice,
      shouldExit: true,
      exitReason: updatedStop.isBeFloor ? 'BREAKEVEN_STOP' : 'TRAILING_STOP',
      triggerPrice: input.barClose,
    };
  }
  if (side === 'SHORT' && input.barClose >= updatedStop.stop) {
    return {
      newHighestPrice: highest,
      newLowestPrice: lowest,
      breakevenLocked: beLocked,
      effectiveStopPrice: updatedStop.stop,
      takeProfitPrice: tpPrice,
      shouldExit: true,
      exitReason: updatedStop.isBeFloor ? 'BREAKEVEN_STOP' : 'TRAILING_STOP',
      triggerPrice: input.barClose,
    };
  }

  // Step 4: Time-Stop check (optional maxHoldMinutes > 0)
  const maxHoldMin = policy.maxHoldMinutes ?? 0;
  if (maxHoldMin > 0 && input.barTimeMs - input.entryTimeMs >= maxHoldMin * 60_000) {
    return {
      newHighestPrice: highest,
      newLowestPrice: lowest,
      breakevenLocked: beLocked,
      effectiveStopPrice: updatedStop.stop,
      takeProfitPrice: tpPrice,
      shouldExit: true,
      exitReason: 'TIME_STOP',
      triggerPrice: input.barClose,
    };
  }

  return {
    newHighestPrice: highest,
    newLowestPrice: lowest,
    breakevenLocked: beLocked,
    effectiveStopPrice: updatedStop.stop,
    takeProfitPrice: tpPrice,
    shouldExit: false,
    exitReason: null,
    triggerPrice: null,
  };
}
