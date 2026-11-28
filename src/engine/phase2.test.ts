import test from 'node:test';
import assert from 'node:assert/strict';
import type { CandlePoint, TradeAuditRecord } from '../types/trading';
import { computeIndicators, evaluateStrategySignal } from './tradingLogic';
import { computePerformanceAnalytics, tradesToCsv } from './analytics';
import { runBacktest } from './backtester';

function buildSyntheticTrendCandles(count: number): CandlePoint[] {
  const out: CandlePoint[] = [];
  let price = 100;
  const start = 1700000000;
  for (let i = 0; i < count; i++) {
    // Alternating realistic consolidation, breakout surge, pullback, and secondary rally
    let delta = i % 2 === 0 ? 0.25 : -0.2;
    if (i >= 30 && i <= 35) delta = 1.1; // strong volatility breakout
    else if (i === 36) delta = -0.35; // brief breather candle
    else if (i >= 37 && i <= 45) delta = 0.85; // follow through to TP
    else if (i >= 46 && i <= 60) delta = -0.7; // pullback
    else if (i >= 61 && i <= 75) delta = 0.9; // second trend leg
    const open = price;
    const close = Math.max(10, price + delta);
    const high = Math.max(open, close) + 0.4;
    const low = Math.min(open, close) - 0.4;
    const volume = i >= 30 && i <= 36 ? 500 : 120;
    out.push({ time: start + i * 60, open, high, low, close, volume });
    price = close;
  }
  return out;
}

test('computeIndicators computes EMA9/21, MACD, ADX14, and volumeSpikeRatio accurately', () => {
  const candles = buildSyntheticTrendCandles(40);
  const ind = computeIndicators(candles);
  assert.ok(ind.ema9 > ind.ema21, `Expected EMA9 (${ind.ema9}) > EMA21 (${ind.ema21}) in uptrend`);
  assert.ok(ind.macdLine > 0, `Expected positive MACD line in uptrend, got ${ind.macdLine}`);
  assert.ok(ind.adx14 >= 0 && ind.adx14 <= 100, 'ADX should stay within 0..100');
  assert.ok(ind.volumeSpikeRatio > 0, 'Volume spike ratio should be positive');
});

test('evaluateStrategySignal triggers VOLATILITY_BREAKOUT and EMA_MACD_TREND appropriately', () => {
  const candles = buildSyntheticTrendCandles(38);
  const ind = computeIndicators(candles);

  const volSig = evaluateStrategySignal({
    preset: 'VOLATILITY_BREAKOUT',
    candles,
    indicators: ind,
    recentGainPct: 3.5,
    gainThresholdPct: 2.0,
    maxRsiEntry: 95,
  });
  assert.equal(volSig.triggered, true);

  const emaSig = evaluateStrategySignal({
    preset: 'EMA_MACD_TREND',
    candles,
    indicators: { ...ind, rsi14: 62, adx14: 35, macdHistogram: 0.4, ema9: 112, ema21: 108 },
    recentGainPct: 0.5,
    gainThresholdPct: 2.5,
    maxRsiEntry: 78,
  });
  assert.equal(emaSig.triggered, true);
});

test('computePerformanceAnalytics computes win rate, profit factor, drawdown, and CSV safely', () => {
  const trades: TradeAuditRecord[] = [
    { orderId: 1, symbol: 'BTCUSDT', side: 'BUY', price: 100, quantity: 1, feeUsdt: 0.1, pnlUsdt: null, status: 'FILLED', transport: 'PAPER_SIM', timestamp: 1000 },
    { orderId: 2, symbol: 'BTCUSDT', side: 'SELL', price: 110, quantity: 1, feeUsdt: 0.11, pnlUsdt: 9.79, status: 'TAKE_PROFIT', transport: 'PAPER_SIM', timestamp: 2000 },
    { orderId: 3, symbol: 'ETHUSDT', side: 'SELL', price: 95, quantity: 1, feeUsdt: 0.1, pnlUsdt: -5.0, status: 'TRAILING_STOP', transport: 'PAPER_SIM', timestamp: 3000 },
    { orderId: 4, symbol: 'ETHUSDT', side: 'SELL', price: 94, quantity: 1, feeUsdt: 0.1, pnlUsdt: -2.0, status: 'TRAILING_STOP', transport: 'PAPER_SIM', timestamp: 4000 },
  ];
  const perf = computePerformanceAnalytics(trades, 1000);
  assert.equal(perf.closedTrades, 3);
  assert.equal(perf.wins, 1);
  assert.equal(perf.losses, 2);
  assert.equal(perf.maxConsecutiveLosses, 2);
  assert.ok(perf.profitFactor !== null && perf.profitFactor > 1.3);
  assert.ok(perf.maxDrawdownUsdt >= 7);
  assert.equal(perf.bySymbol.length, 2);

  const csv = tradesToCsv([
    { ...trades[0], clientOrderId: '=CMD_INJECT' },
  ]);
  assert.ok(csv.includes("'=CMD_INJECT"), 'Formula injection in CSV cell should be neutralized');
});

test('runBacktest executes deterministic simulation with fees, slippage, and ProtectionManager', () => {
  const candles = buildSyntheticTrendCandles(80);
  const res = runBacktest(candles, {
    symbol: 'SOLUSDT',
    interval: '5m',
    limit: 80,
    preset: 'VOLATILITY_BREAKOUT',
    initialCapitalUsdt: 1000,
    quoteOrderUsdt: 200,
    takeProfitPct: 4.0,
    trailingStopPct: 1.5,
    gainThresholdPct: 2.0,
    maxRsiEntry: 95,
    feeRatePct: 0.1,
    slippageBps: 5,
    enableProtections: true,
  });

  assert.equal(res.symbol, 'SOLUSDT');
  assert.equal(res.candleCount, 80);
  assert.ok(res.trades.length >= 1, `Expected at least 1 simulated trade, got ${res.trades.length}`);
  assert.ok(res.protectionTriggers >= 1, 'Expected CooldownPeriod lock to trigger after trade close');
  assert.ok(res.performance.equityCurve.length >= 2);
});
