import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  computePostEntryWickRange,
  evaluatePositionExitPolicy,
  type TradePolicyConfig,
} from './tradePolicy';
import { BalanceCache, parseMiniTickerArray } from './balanceCache';
import {
  buildCanonicalQueryString,
  buildEd25519SessionLogon,
  verifyEd25519Signature,
} from './ed25519Auth';
import {
  classifyMarketRegime,
  computeLogReturns,
  computePearsonCorrelation,
  computeVolumeZScore,
  evaluatePortfolioCorrelation,
} from './marketScreening';
import { runBacktest } from './backtester';
import { validateBotConfig } from './validation';
import type { CandlePoint, IndicatorSnapshot } from '../types/trading';

function makeCandlesFromCloses(closes: number[], startSec = 1_700_000_000, stepSec = 300): CandlePoint[] {
  return closes.map((close, idx) => {
    const prev = idx > 0 ? closes[idx - 1] : close;
    const high = Math.max(prev, close) * 1.002;
    const low = Math.min(prev, close) * 0.998;
    return {
      time: startSec + idx * stepSec,
      open: prev,
      high,
      low,
      close,
      volume: 100 + (idx % 5) * 8,
    };
  });
}

test('tradePolicy: Breakeven Lock arms at +1.2% and exits with BREAKEVEN_STOP above entry', () => {
  const policy: TradePolicyConfig = {
    takeProfitPct: 4.5,
    trailingStopPct: 1.5,
    breakevenLockEnabled: true,
    breakevenTriggerPct: 1.2,
    breakevenOffsetPct: 0.25,
    maxHoldMinutes: 0,
  };

  // Bar 1: rally +1.4% arms Breakeven Lock (floor moves from 98.5 to 100.25)
  const armed = evaluatePositionExitPolicy({
    side: 'LONG',
    entryPrice: 100,
    entryTimeMs: 1_000_000,
    barTimeMs: 1_300_000,
    barOpen: 100.2,
    barHigh: 101.4,
    barLow: 100.1,
    barClose: 101.0,
    highestPrice: 100,
    breakevenLocked: false,
    policy,
  });

  assert.equal(armed.shouldExit, false);
  assert.equal(armed.breakevenLocked, true);
  assert.ok(armed.effectiveStopPrice >= 100.249 && armed.effectiveStopPrice <= 100.251);

  // Bar 2: pullback hits 100.20 (below 100.25 BE floor, still above raw trail 101.4*0.985 = 99.879)
  const stopped = evaluatePositionExitPolicy({
    side: 'LONG',
    entryPrice: 100,
    entryTimeMs: 1_000_000,
    barTimeMs: 1_600_000,
    barOpen: 100.9,
    barHigh: 101.0,
    barLow: 100.2,
    barClose: 100.3,
    highestPrice: armed.newHighestPrice,
    breakevenLocked: armed.breakevenLocked,
    policy,
  });

  assert.equal(stopped.shouldExit, true);
  assert.equal(stopped.exitReason, 'BREAKEVEN_STOP');
  assert.ok((stopped.triggerPrice ?? 0) >= 100.249);
});

test('tradePolicy: Post-Entry Wick Guard clips pre-entry low wick on entry bar', () => {
  const wick = computePostEntryWickRange({
    entryPrice: 100,
    barHigh: 106,
    barLow: 95,
    barClose: 100.5,
    isEntryBar: true,
  });
  assert.equal(wick.wasClipped, true);
  assert.equal(wick.effectiveLow, 100);
  assert.equal(wick.effectiveHigh, 100.5);

  const policy: TradePolicyConfig = {
    takeProfitPct: 4.5,
    trailingStopPct: 1.5,
    breakevenLockEnabled: true,
    breakevenTriggerPct: 1.2,
    breakevenOffsetPct: 0.25,
  };

  // Without wick guard, barLow=95 would falsely stop out entry=100
  const res = evaluatePositionExitPolicy({
    side: 'LONG',
    entryPrice: 100,
    entryTimeMs: 1_000_000,
    barTimeMs: 1_000_000,
    barOpen: 96,
    barHigh: 106,
    barLow: 95,
    barClose: 100.5,
    highestPrice: 100,
    policy,
    isEntryBar: true,
  });
  assert.equal(res.shouldExit, false);
  assert.equal(res.exitReason, null);
});

test('tradePolicy: Time-Stop triggers TIME_STOP after maxHoldMinutes', () => {
  const policy: TradePolicyConfig = {
    takeProfitPct: 5.0,
    trailingStopPct: 2.0,
    breakevenLockEnabled: false,
    breakevenTriggerPct: 1.2,
    breakevenOffsetPct: 0.25,
    maxHoldMinutes: 30,
  };

  const entryMs = 1_700_000_000_000;
  const beforeLimit = evaluatePositionExitPolicy({
    side: 'LONG',
    entryPrice: 100,
    entryTimeMs: entryMs,
    barTimeMs: entryMs + 29 * 60_000,
    barOpen: 100.1,
    barHigh: 100.5,
    barLow: 99.8,
    barClose: 100.2,
    highestPrice: 100.5,
    policy,
  });
  assert.equal(beforeLimit.shouldExit, false);

  const atLimit = evaluatePositionExitPolicy({
    side: 'LONG',
    entryPrice: 100,
    entryTimeMs: entryMs,
    barTimeMs: entryMs + 30 * 60_000,
    barOpen: 100.2,
    barHigh: 100.5,
    barLow: 99.8,
    barClose: 100.3,
    highestPrice: 100.5,
    policy,
  });
  assert.equal(atLimit.shouldExit, true);
  assert.equal(atLimit.exitReason, 'TIME_STOP');
  assert.equal(atLimit.triggerPrice, 100.3);
});

test('tradePolicy: SHORT direction arms Breakeven Lock and stops out on upward bounce', () => {
  const policy: TradePolicyConfig = {
    takeProfitPct: 4.5,
    trailingStopPct: 1.5,
    breakevenLockEnabled: true,
    breakevenTriggerPct: 1.2,
    breakevenOffsetPct: 0.25,
  };

  const armed = evaluatePositionExitPolicy({
    side: 'SHORT',
    entryPrice: 100,
    entryTimeMs: 1_000_000,
    barTimeMs: 1_300_000,
    barOpen: 99.8,
    barHigh: 99.9,
    barLow: 98.5,
    barClose: 98.9,
    highestPrice: 100,
    lowestPrice: 100,
    breakevenLocked: false,
    policy,
  });
  assert.equal(armed.shouldExit, false);
  assert.equal(armed.breakevenLocked, true);
  assert.ok(armed.effectiveStopPrice <= 99.751);

  const stopped = evaluatePositionExitPolicy({
    side: 'SHORT',
    entryPrice: 100,
    entryTimeMs: 1_000_000,
    barTimeMs: 1_600_000,
    barOpen: 99.1,
    barHigh: 99.85,
    barLow: 99.0,
    barClose: 99.7,
    highestPrice: armed.newHighestPrice,
    lowestPrice: armed.newLowestPrice,
    breakevenLocked: armed.breakevenLocked,
    policy,
  });
  assert.equal(stopped.shouldExit, true);
  assert.equal(stopped.exitReason, 'BREAKEVEN_STOP');
});

test('backtester: enforces Breakeven Lock and Time-Stop via shared TradePolicy', () => {
  // Build oscillating warmup around 100 so RSI-14 is ~50 before breakout bar
  const closes: number[] = [];
  for (let i = 0; i < 28; i++) {
    closes.push(i % 2 === 0 ? 99.6 : 100.4);
  }
  // Breakout (+3.5% over 5 bars) -> enters around 103.5
  closes.push(103.5);
  // Rally +1.65% from 103.5 -> 105.2 (arms BE lock at +1.2% = ~104.74)
  closes.push(105.2);
  // Pullback to 103.6 (below BE floor ~103.78, still above raw trail ~103.1)
  closes.push(103.6);
  for (let i = 0; i < 8; i++) closes.push(103.6);

  const candles = makeCandlesFromCloses(closes);
  const res = runBacktest(candles, {
    symbol: 'BTCUSDT',
    interval: '5m',
    limit: candles.length,
    preset: 'VOLATILITY_BREAKOUT',
    initialCapitalUsdt: 10_000,
    quoteOrderUsdt: 1_000,
    takeProfitPct: 6.0,
    trailingStopPct: 2.0,
    gainThresholdPct: 2.5,
    maxRsiEntry: 90,
    feeRatePct: 0.1,
    slippageBps: 2,
    enableProtections: false,
    breakevenLockEnabled: true,
    breakevenTriggerPct: 1.2,
    breakevenOffsetPct: 0.25,
    maxHoldMinutes: 0,
  });

  assert.ok(res.trades.length >= 1, 'Expected at least one trade');
  assert.equal(res.trades[0].exitReason, 'BREAKEVEN_STOP');
});

test('balanceCache: WS-first hits, staleness TTL, REST fallback & optimistic delta', () => {
  const cache = new BalanceCache(10_000);
  assert.equal(cache.isStale(1_000), true);

  cache.updateFromUserStream('USDT', 2500.5, 100, 10_000);
  assert.equal(cache.isStale(15_000), false);
  const hit = cache.getFreeBalance('usdt', 15_000);
  assert.equal(hit.fresh, true);
  assert.equal(hit.free, 2500.5);
  assert.equal(cache.getSnapshot(15_000).wsHits, 1);

  // Optimistic delta updates immediately
  const afterBuy = cache.applyOptimisticDelta('USDT', -150, 16_000);
  assert.equal(afterBuy, 2350.5);

  // Past TTL becomes stale
  assert.equal(cache.isStale(30_000), true);
  const staleRead = cache.getFreeBalance('USDT', 30_000);
  assert.equal(staleRead.fresh, false);

  // REST sync refreshes and increments restFallbacks
  cache.updateFromRest([{ asset: 'USDT', free: 2400, locked: 0 }], 31_000);
  const snap = cache.getSnapshot(32_000);
  assert.equal(snap.source, 'REST_SYNC');
  assert.equal(snap.usdtFree, 2400);
  assert.equal(snap.stale, false);
  assert.equal(snap.restFallbacks, 1);
});

test('parseMiniTickerArray: normalizes WS !miniTicker@arr & REST 24hr payloads and filters non-USDT', () => {
  const rows = parseMiniTickerArray(
    [
      { s: 'BTCUSDT', c: '70000', o: '68000', h: '71000', l: '67500', q: '500000000', E: 1700000001000 },
      { s: 'ETHBTC', c: '0.05', o: '0.049', q: '10000' },
      {
        symbol: 'solusdt',
        lastPrice: '150.5',
        openPrice: '145.0',
        highPrice: '152.0',
        lowPrice: '144.0',
        quoteVolume: '120000000',
        priceChangePercent: '3.79',
      },
    ],
    1700000000000
  );

  assert.equal(rows.length, 2);
  assert.equal(rows[0].symbol, 'BTCUSDT');
  assert.equal(rows[0].closePrice, 70000);
  assert.equal(rows[0].change24hPct, 2.94);
  assert.equal(rows[1].symbol, 'SOLUSDT');
  assert.equal(rows[1].change24hPct, 3.79);
});

test('ed25519Auth: signs and verifies Binance WS-API v3 session.logon payload', () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const logon = buildEd25519SessionLogon({
    apiKey: 'demo_ed25519_key',
    privateKeyPem: privateKey,
    timestampMs: 1700000000123,
    requestId: 'req_1',
  });

  assert.equal(logon.id, 'req_1');
  assert.equal(logon.method, 'session.logon');
  const canonical = buildCanonicalQueryString({
    timestamp: logon.params.timestamp,
    apiKey: logon.params.apiKey,
  });
  assert.equal(canonical, 'apiKey=demo_ed25519_key&timestamp=1700000000123');
  assert.equal(verifyEd25519Signature(canonical, logon.params.signature, publicKey), true);
  assert.equal(verifyEd25519Signature(`${canonical}&tampered=1`, logon.params.signature, publicKey), false);
});

test('marketScreening: Pearson portfolio correlation, Volume Z-Score & Market Regime', () => {
  const baseCloses = [100, 101, 102.5, 101.8, 103.2, 104.6, 104.0, 105.9, 107.1, 106.5, 108.4, 110.0];
  const mirrorCloses = baseCloses.map((p) => p * 0.5);
  const inverseCloses = baseCloses.map((p) => 20000 / p);

  const rMirror = computePearsonCorrelation(computeLogReturns(baseCloses), computeLogReturns(mirrorCloses));
  assert.ok(rMirror > 0.99);

  const blockedEval = evaluatePortfolioCorrelation({
    candidateSymbol: 'ETHUSDT',
    openPositionSymbols: ['BTCUSDT'],
    candlesBySymbol: {
      BTCUSDT: makeCandlesFromCloses(baseCloses),
      ETHUSDT: makeCandlesFromCloses(mirrorCloses),
    },
    maxAllowedCorrelation: 0.85,
  });
  assert.equal(blockedEval.blocked, true);
  assert.equal(blockedEval.correlatedWith, 'BTCUSDT');
  assert.ok(blockedEval.maxCorrelation >= 0.99);

  const inverseEval = evaluatePortfolioCorrelation({
    candidateSymbol: 'SOLUSDT',
    openPositionSymbols: ['BTCUSDT'],
    candlesBySymbol: {
      BTCUSDT: makeCandlesFromCloses(baseCloses),
      SOLUSDT: makeCandlesFromCloses(inverseCloses),
    },
    maxAllowedCorrelation: 0.85,
  });
  assert.equal(inverseEval.blocked, false);
  assert.equal(inverseEval.maxCorrelation, 0);

  // Volume Z-Score surge detection
  const volCandles = makeCandlesFromCloses(baseCloses);
  volCandles[volCandles.length - 1] = {
    ...volCandles[volCandles.length - 1],
    volume: 600,
  };
  const vz = computeVolumeZScore(volCandles, 10, 1.5);
  assert.equal(vz.isSurge, true);
  assert.ok(vz.zScore >= 1.5);

  // Market Regime classification
  const baseInd: IndicatorSnapshot = {
    rsi14: 55,
    ema9: 105,
    ema21: 100,
    macdLine: 1.2,
    macdSignal: 0.8,
    macdHistogram: 0.4,
    adx14: 28,
    bbUpper: 110,
    bbMiddle: 102,
    bbLower: 94,
    atr14: 0.8,
    volumeSpikeRatio: 1.0,
  };
  assert.equal(classifyMarketRegime(baseInd, 100), 'TRENDING_UP');
  assert.equal(classifyMarketRegime({ ...baseInd, ema9: 98, ema21: 102 }, 100), 'TRENDING_DOWN');
  assert.equal(classifyMarketRegime({ ...baseInd, adx14: 15 }, 100), 'RANGING');
  assert.equal(classifyMarketRegime({ ...baseInd, atr14: 2.5 }, 100), 'HIGH_VOLATILITY');
});

test('validation: validates Tahap 2 Breakeven Lock, Time-Stop, and Portfolio Correlation constraints', () => {
  const validIssues = validateBotConfig({
    breakevenTriggerPct: 1.2,
    breakevenOffsetPct: 0.25,
    maxHoldMinutes: 240,
    maxPortfolioCorrelation: 0.85,
  });
  assert.equal(validIssues.length, 0);

  const badBe = validateBotConfig({
    breakevenTriggerPct: 1.0,
    breakevenOffsetPct: 1.2,
  });
  assert.ok(badBe.some((i) => i.field === 'breakevenOffsetPct'));

  const badCorr = validateBotConfig({
    maxPortfolioCorrelation: 1.05,
    maxHoldMinutes: -10,
  });
  assert.ok(badCorr.some((i) => i.field === 'maxPortfolioCorrelation'));
  assert.ok(badCorr.some((i) => i.field === 'maxHoldMinutes'));
});
