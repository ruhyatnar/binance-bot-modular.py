import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_GRID_SELL_STEPS,
  TrailingBuyTracker,
  evaluateGridTakeProfit,
  resolveEffectiveSymbolConfig,
  validateGridSellSteps,
  validateSymbolOverride,
} from './executionStrategies';
import { validateBotConfig } from './validation';
import { DEFAULT_PROTECTIONS_CONFIG } from './protections';
import type { BotConfig } from '../types/trading';

const baseConfig: BotConfig = {
  symbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'],
  pairBlacklist: [],
  strategyPreset: 'VOLATILITY_BREAKOUT',
  positionSizingMode: 'FIXED_QUOTE',
  riskPerTradePct: 1.0,
  atrStopMultiplier: 2.0,
  gainThresholdPct: 2.5,
  rollingWindowSec: 300,
  quoteOrderUsdt: 100,
  takeProfitPct: 4.5,
  trailingStopPct: 1.5,
  breakevenLockEnabled: true,
  breakevenTriggerPct: 1.2,
  breakevenOffsetPct: 0.25,
  maxHoldMinutes: 0,
  maxPortfolioCorrelation: 0.85,
  orphanTimeoutSec: 90,
  maxConcurrentPositions: 3,
  maxDailyLossUsdt: 150,
  maxSpreadBps: 25,
  maxRsiEntry: 78,
  cooldownSeconds: 180,
  feeRatePct: 0.1,
  executionMode: 'PAPER',
  apiWeightLimitPct: 80,
  postConfirmCooldownSec: 5,
  trailingBuyEnabled: true,
  trailingBuyReboundPct: 0.5,
  trailingBuyTimeoutSec: 120,
  gridTakeProfitEnabled: true,
  gridSellSteps: DEFAULT_GRID_SELL_STEPS,
  symbolOverrides: {},
  protections: DEFAULT_PROTECTIONS_CONFIG,
};

test('TrailingBuyTracker tracks downward dip and triggers BUY only after rebound confirmation', () => {
  const tracker = new TrailingBuyTracker();
  const t0 = 1_700_000_000_000;

  const armed = tracker.arm({
    symbol: 'solusdt',
    triggerPrice: 100,
    reason: 'Breakout',
    reboundPct: 0.5,
    timeoutSec: 120,
    nowMs: t0,
  });
  assert.equal(armed.symbol, 'SOLUSDT');
  assert.equal(armed.lowestPrice, 100);
  assert.equal(armed.reboundTargetPrice, 100.5);
  assert.equal(tracker.isArmed('SOLUSDT', t0 + 1000), true);

  // Price dips to 98 -> lowestPrice and reboundTargetPrice adjust downward (98 * 1.005 = 98.49)
  const dip = tracker.evaluateTick('SOLUSDT', 98, t0 + 5000);
  assert.equal(dip.action, 'WAIT');
  assert.equal(dip.watch?.lowestPrice, 98);
  assert.equal(dip.watch?.reboundTargetPrice, 98.49);

  // Slight bounce still below target -> WAIT
  const smallBounce = tracker.evaluateTick('SOLUSDT', 98.3, t0 + 10000);
  assert.equal(smallBounce.action, 'WAIT');

  // Rebound crosses 98.49 -> TRIGGER_BUY and clears watch
  const rebound = tracker.evaluateTick('SOLUSDT', 98.55, t0 + 15000);
  assert.equal(rebound.action, 'TRIGGER_BUY');
  assert.equal(rebound.reason, 'REBOUND_CONFIRMED');
  assert.equal(tracker.isArmed('SOLUSDT', t0 + 16000), false);
});

test('TrailingBuyTracker expires on timeout, aborts vertical spikes, and supports cancel', () => {
  const tracker = new TrailingBuyTracker();
  const t0 = 1_700_000_000_000;

  // Timeout expiry
  tracker.arm({ symbol: 'BTCUSDT', triggerPrice: 60000, reason: 'Signal', reboundPct: 0.5, timeoutSec: 30, nowMs: t0 });
  const timedOut = tracker.evaluateTick('BTCUSDT', 59900, t0 + 31_000);
  assert.equal(timedOut.action, 'EXPIRED');
  assert.equal(timedOut.reason, 'TIMEOUT');

  // Vertical spike above maxChasePct = max(1.5, 0.4 * 3) = 1.5% -> MAX_CHASE_EXCEEDED
  tracker.arm({ symbol: 'ETHUSDT', triggerPrice: 3000, reason: 'Signal', reboundPct: 0.4, timeoutSec: 60, nowMs: t0 });
  const spiked = tracker.evaluateTick('ETHUSDT', 3060, t0 + 5000);
  assert.equal(spiked.action, 'EXPIRED');
  assert.equal(spiked.reason, 'MAX_CHASE_EXCEEDED');

  // Operator cancel
  tracker.arm({ symbol: 'BNBUSDT', triggerPrice: 500, reason: 'Signal', reboundPct: 0.5, timeoutSec: 60, nowMs: t0 });
  assert.equal(tracker.cancel('BNBUSDT'), true);
  assert.equal(tracker.cancel('BNBUSDT'), false);
  assert.equal(tracker.listWatches(t0 + 1000).length, 0);
});

test('evaluateGridTakeProfit executes partial steps idempotently and merges dust remainder into final exit', () => {
  const steps = DEFAULT_GRID_SELL_STEPS; // +2.0% (35%), +3.5% (35%), +5.5% (30%)

  // Below step 1 net gain (+1.5% gross - 0.2% fees = +1.3% < 2.0%)
  const wait = evaluateGridTakeProfit({
    entryPrice: 100,
    currentPrice: 101.5,
    initialQuantity: 10,
    remainingQuantity: 10,
    executedSteps: [],
    steps,
    feeRatePct: 0.1,
    minNotionalUsdt: 5,
  });
  assert.equal(wait.shouldSell, false);

  // Step 1 hits (+2.3% gross - 0.2% fee = +2.1% >= 2.0%) -> sell 3.5, not final
  const step1 = evaluateGridTakeProfit({
    entryPrice: 100,
    currentPrice: 102.3,
    initialQuantity: 10,
    remainingQuantity: 10,
    executedSteps: [],
    steps,
    feeRatePct: 0.1,
    minNotionalUsdt: 5,
  });
  assert.equal(step1.shouldSell, true);
  assert.equal(step1.stepIndex, 1);
  assert.equal(step1.sellQuantity, 3.5);
  assert.equal(step1.isFinalExit, false);

  // Idempotency: calling again with executedSteps=[1] at same price must NOT re-sell
  const step1Repeat = evaluateGridTakeProfit({
    entryPrice: 100,
    currentPrice: 102.3,
    initialQuantity: 10,
    remainingQuantity: 6.5,
    executedSteps: [1],
    steps,
    feeRatePct: 0.1,
    minNotionalUsdt: 5,
  });
  assert.equal(step1Repeat.shouldSell, false);

  // Dust remainder merge: small position where leftover after step 1 would be < minNotional * 1.1
  const dustMerge = evaluateGridTakeProfit({
    entryPrice: 100,
    currentPrice: 103.0,
    initialQuantity: 0.08, // ~8.24 USDT total; selling 35% leaves ~5.35 USDT (< 5.5 USDT threshold)
    remainingQuantity: 0.08,
    executedSteps: [],
    steps,
    feeRatePct: 0.1,
    minNotionalUsdt: 5,
  });
  assert.equal(dustMerge.shouldSell, true);
  assert.equal(dustMerge.isFinalExit, true);
  assert.equal(dustMerge.sellQuantity, 0.08);
});

test('resolveEffectiveSymbolConfig overlays per-symbol overrides without mutating global config', () => {
  const cfg: BotConfig = {
    ...baseConfig,
    symbolOverrides: {
      SOLUSDT: {
        quoteOrderUsdt: 250,
        takeProfitPct: 6.0,
        trailingStopPct: 2.0,
        trailingBuyEnabled: false,
        gridTakeProfitEnabled: true,
      },
    },
  };

  const sol = resolveEffectiveSymbolConfig(cfg, 'solusdt');
  assert.equal(sol.quoteOrderUsdt, 250);
  assert.equal(sol.takeProfitPct, 6.0);
  assert.equal(sol.trailingStopPct, 2.0);
  assert.equal(sol.trailingBuyEnabled, false);
  assert.equal(sol.gridTakeProfitEnabled, true);
  assert.equal(sol.maxRsiEntry, 78); // inherited from global

  const btc = resolveEffectiveSymbolConfig(cfg, 'BTCUSDT');
  assert.equal(btc.quoteOrderUsdt, 100);
  assert.equal(btc.trailingBuyEnabled, true);
});

test('validateGridSellSteps, validateSymbolOverride, and validateBotConfig reject invalid Phase 5 inputs', () => {
  // Invalid grid steps: share sum != 100 and non-increasing targets
  const badGrid = validateGridSellSteps([
    { stepIndex: 1, targetGainPct: 3.0, sellSharePct: 50 },
    { stepIndex: 2, targetGainPct: 2.5, sellSharePct: 30 },
  ]);
  assert.ok(badGrid.length >= 2);

  // Valid default grid steps
  assert.equal(validateGridSellSteps(DEFAULT_GRID_SELL_STEPS).length, 0);

  // Invalid symbol override: non-USDT symbol + trailingStopPct >= takeProfitPct
  const badOv = validateSymbolOverride('INVALID', { takeProfitPct: 2.0, trailingStopPct: 2.5 }, baseConfig);
  assert.ok(badOv.some((i) => i.field === 'symbol'));
  assert.ok(badOv.some((i) => i.field === 'trailingStopPct'));

  // BotConfig validation catches out-of-range trailingBuy fields & invalid overrides
  const cfgIssues = validateBotConfig({
    ...baseConfig,
    trailingBuyReboundPct: 9.0,
    trailingBuyTimeoutSec: 5,
    symbolOverrides: {
      ETHUSDT: { takeProfitPct: 1.5, trailingStopPct: 1.8 },
    },
  });
  assert.ok(cfgIssues.some((i) => i.field === 'trailingBuyReboundPct'));
  assert.ok(cfgIssues.some((i) => i.field === 'trailingBuyTimeoutSec'));
  assert.ok(cfgIssues.some((i) => i.field === 'trailingStopPct'));
});

test('formatPrometheusMetrics exports Phase 5 trailing buy watch and symbol override counts', async () => {
  const { formatPrometheusMetrics } = await import('./metrics');
  const mockSnap = {
    isRunning: true,
    circuitBreakerTripped: false,
    executionMode: 'PAPER',
    wsApiConnected: false,
    userDataStreamConnected: false,
    balanceUsdt: 10000,
    dailyPnlUsdt: 0,
    dailyDrawdownPct: 0,
    inFlightNotionalUsdt: 0,
    config: {
      ...baseConfig,
      symbolOverrides: { SOLUSDT: { quoteOrderUsdt: 250 }, ETHUSDT: { takeProfitPct: 5 } },
    },
    protections: { enabled: true, locks: [], guards: [] },
    hardening: {
      apiWeight: { usedWeight1m: 0, maxWeight1m: 6000, limitPct: 80, utilizationPct: 0, throttled: false, lastUpdated: 0 },
      exchangeFilters: { cachedSymbolsCount: 5, source: 'DEFAULT_FALLBACK', lastRefreshedAt: null, ttlSec: 3600, activeFilters: [] },
      concurrency: { queuedSymbolsCount: 0, postConfirmCooldownSec: 5, activeConfirmCooldowns: [] },
      errorStats: { transientCount: 0, fatalCount: 0, lastErrorCode: null, lastErrorMessage: null, lastErrorSeverity: null, lastErrorAt: null },
    },
    analytics: { closedTrades: 0, winRatePct: 0, profitFactor: null },
    activePositions: [],
    trailingBuyWatches: [
      { symbol: 'SOLUSDT', triggerPrice: 150, currentPrice: 149, lowestPrice: 149, reboundPct: 0.4, reboundTargetPrice: 149.596, reason: 'Signal', armedAt: 1000, expiresAt: 121000 },
    ],
    trackedOrders: [],
  } as unknown as Parameters<typeof formatPrometheusMetrics>[0];
  const text = formatPrometheusMetrics(mockSnap, 60, 1);
  assert.ok(text.includes('binance_bot_trailing_buy_watches 1'));
  assert.ok(text.includes('binance_bot_symbol_overrides_count 2'));
});
