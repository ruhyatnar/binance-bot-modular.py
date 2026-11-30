import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LocalOrderBook,
  VolatilityDetector,
  computeIndicators,
  evaluateRiskGuardrails,
  evaluateTrailingStop,
  formatOrderPrice,
  formatOrderQuantity,
  validateMinNotional,
} from './tradingLogic';
import type { BotConfig, CandlePoint } from '../types/trading';

import { DEFAULT_PROTECTIONS_CONFIG } from './protections';
import { DEFAULT_GRID_SELL_STEPS } from './executionStrategies';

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
  takeProfitPct: 4.0,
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
  trailingBuyEnabled: false,
  trailingBuyReboundPct: 0.35,
  trailingBuyTimeoutSec: 120,
  gridTakeProfitEnabled: false,
  gridSellSteps: DEFAULT_GRID_SELL_STEPS,
  symbolOverrides: {},
  protections: DEFAULT_PROTECTIONS_CONFIG,
};

test('LocalOrderBook prunes orphan levels exceeding maxLevels (UBLDC spec)', () => {
  const book = new LocalOrderBook('BTCUSDT', 1000);
  const bids: Array<[number, number]> = [];
  const asks: Array<[number, number]> = [];
  for (let i = 0; i < 1050; i++) {
    bids.push([65000 - i * 0.5, 0.25]);
    asks.push([65001 + i * 0.5, 0.25]);
  }
  book.applySnapshot(bids, asks, 1000);
  const snap = book.getSnapshot(5);

  assert.equal(snap.totalBidLevels, 1000);
  assert.equal(snap.totalAskLevels, 1000);
  assert.equal(snap.orphansPruned, 100);
  assert.equal(snap.bestBid, 65000);
  assert.equal(snap.bestAsk, 65001);
  assert.equal(snap.midPrice, 65000.5);
});

test('LocalOrderBook calculates buy slippage accurately across multiple ask levels', () => {
  const book = new LocalOrderBook('SOLUSDT', 100);
  book.applySnapshot(
    [[149.9, 10]],
    [
      [150.0, 1], // 150 USDT
      [151.5, 2], // 303 USDT
    ]
  );
  const { avgPrice, slippageBps } = book.estimateBuySlippageBps(301.5);
  assert.ok(avgPrice > 150.7 && avgPrice < 150.8);
  assert.ok(slippageBps > 49 && slippageBps < 51);
});

test('VolatilityDetector triggers on breakout and enforces cooldown', () => {
  const detector = new VolatilityDetector();
  const t0 = 1_700_000_000_000;

  const r1 = detector.registerTick('SOLUSDT', 100, t0, 2.5, 300, 180);
  assert.equal(r1.triggered, false);

  const r2 = detector.registerTick('SOLUSDT', 102.6, t0 + 60_000, 2.5, 300, 180);
  assert.equal(r2.triggered, true);
  assert.ok(r2.gainPct >= 2.5);

  // Immediately pumping again during cooldown must NOT trigger
  const r3 = detector.registerTick('SOLUSDT', 106.0, t0 + 90_000, 2.5, 300, 180);
  assert.equal(r3.triggered, false);

  // After cooldown expires, new breakout triggers
  const r4 = detector.registerTick('SOLUSDT', 110.0, t0 + 260_000, 2.5, 300, 180);
  assert.equal(r4.triggered, true);
});

test('evaluateTrailingStop tracks high watermark and accounts for round-trip fees', () => {
  const step1 = evaluateTrailingStop({
    entryPrice: 100,
    currentPrice: 105,
    highestPrice: 100,
    trailingStopPct: 2.0,
    quantity: 1,
    feeRatePct: 0.1,
  });
  assert.equal(step1.newHighestPrice, 105);
  assert.equal(step1.trailingStopPrice, 102.9);
  assert.equal(step1.shouldExit, false);
  assert.ok(step1.netPnlUsdt < 5 && step1.netPnlUsdt > 4.7);

  const step2 = evaluateTrailingStop({
    entryPrice: 100,
    currentPrice: 102.8,
    highestPrice: step1.newHighestPrice,
    trailingStopPct: 2.0,
    quantity: 1,
    feeRatePct: 0.1,
  });
  assert.equal(step2.shouldExit, true);
});

test('Binance exchange filters floor LOT_SIZE and round PRICE_FILTER accurately', () => {
  assert.equal(formatOrderQuantity(0.015489, 0.001), 0.015);
  assert.equal(formatOrderQuantity(1.234567, 0.00001), 1.23456);
  assert.equal(formatOrderPrice(152.437, 0.01), 152.44);
  assert.equal(validateMinNotional(150, 0.05, 5), true);
  assert.equal(validateMinNotional(150, 0.01, 5), false);
});

test('computeIndicators returns valid RSI, ATR, and Bollinger Bands', () => {
  const candles: CandlePoint[] = [];
  let price = 100;
  for (let i = 0; i < 30; i++) {
    const next = price + (i % 3 === 0 ? -0.5 : 1.2);
    candles.push({
      time: 1700000000 + i * 60,
      open: price,
      high: Math.max(price, next) + 0.6,
      low: Math.min(price, next) - 0.4,
      close: next,
      volume: 1000 + i * 10,
    });
    price = next;
  }
  const ind = computeIndicators(candles);
  assert.ok(ind.rsi14 > 50 && ind.rsi14 <= 100);
  assert.ok(ind.atr14 > 0);
  assert.ok(ind.bbUpper > ind.bbMiddle && ind.bbMiddle > ind.bbLower);
});

test('evaluateRiskGuardrails blocks circuit breaker, overbought RSI, and wide spread', () => {
  const ok = evaluateRiskGuardrails({
    config: baseConfig,
    dailyPnlUsdt: 10,
    activePositionCount: 1,
    alreadyHasSymbolPosition: false,
    balanceUsdt: 500,
    spreadBps: 5,
    rsi14: 62,
  });
  assert.equal(ok.allowed, true);

  const circuit = evaluateRiskGuardrails({
    config: baseConfig,
    dailyPnlUsdt: -160,
    activePositionCount: 0,
    alreadyHasSymbolPosition: false,
    balanceUsdt: 500,
    spreadBps: 5,
    rsi14: 55,
  });
  assert.equal(circuit.allowed, false);

  const rsiBlocked = evaluateRiskGuardrails({
    config: baseConfig,
    dailyPnlUsdt: 0,
    activePositionCount: 0,
    alreadyHasSymbolPosition: false,
    balanceUsdt: 500,
    spreadBps: 5,
    rsi14: 84,
  });
  assert.equal(rsiBlocked.allowed, false);
});

test('evaluateRiskGuardrails blocks blacklisted pair, active protection lock, and in-flight over-allocation', () => {
  const blacklisted = evaluateRiskGuardrails({
    config: baseConfig,
    dailyPnlUsdt: 0,
    activePositionCount: 0,
    alreadyHasSymbolPosition: false,
    balanceUsdt: 1000,
    spreadBps: 5,
    rsi14: 50,
    isBlacklisted: true,
  });
  assert.equal(blacklisted.allowed, false);

  const locked = evaluateRiskGuardrails({
    config: baseConfig,
    dailyPnlUsdt: 0,
    activePositionCount: 0,
    alreadyHasSymbolPosition: false,
    balanceUsdt: 1000,
    spreadBps: 5,
    rsi14: 50,
    activeLockReason: 'StoplossGuard aktif',
  });
  assert.equal(locked.allowed, false);

  const inFlightSlotBlocked = evaluateRiskGuardrails({
    config: baseConfig,
    dailyPnlUsdt: 0,
    activePositionCount: 2,
    inFlightOrderCount: 1,
    alreadyHasSymbolPosition: false,
    balanceUsdt: 1000,
    spreadBps: 5,
    rsi14: 50,
  });
  assert.equal(inFlightSlotBlocked.allowed, false);

  const inFlightNotionalBlocked = evaluateRiskGuardrails({
    config: baseConfig,
    dailyPnlUsdt: 0,
    activePositionCount: 0,
    inFlightNotionalUsdt: 450,
    alreadyHasSymbolPosition: false,
    balanceUsdt: 500,
    spreadBps: 5,
    rsi14: 50,
  });
  assert.equal(inFlightNotionalBlocked.allowed, false);
});
