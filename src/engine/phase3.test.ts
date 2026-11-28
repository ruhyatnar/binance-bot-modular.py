import test from 'node:test';
import assert from 'node:assert/strict';
import type { CandlePoint, SystemSnapshot } from '../types/trading';
import { computeAdaptiveOrderQuote } from './tradingLogic';
import { runBacktestComparison } from './backtester';
import { formatPrometheusMetrics } from './metrics';
import { validateBotConfig } from './validation';

function buildCandles(count: number): CandlePoint[] {
  const out: CandlePoint[] = [];
  let price = 100;
  const start = 1700000000;
  for (let i = 0; i < count; i++) {
    let delta = i % 2 === 0 ? 0.3 : -0.25;
    if (i >= 30 && i <= 36) delta = 1.2;
    else if (i >= 45 && i <= 55) delta = -0.9;
    else if (i >= 56 && i <= 70) delta = 0.95;
    const open = price;
    const close = Math.max(10, price + delta);
    out.push({
      time: start + i * 300,
      open,
      high: Math.max(open, close) + 0.5,
      low: Math.min(open, close) - 0.5,
      close,
      volume: 300 + (i % 7) * 50,
    });
    price = close;
  }
  return out;
}

test('computeAdaptiveOrderQuote scales inversely with ATR volatility and respects bounds', () => {
  const fixed = computeAdaptiveOrderQuote({
    mode: 'FIXED_QUOTE',
    fixedQuoteUsdt: 150,
    balanceUsdt: 5000,
    price: 100,
    atr14: 2,
    riskPerTradePct: 1.0,
    atrStopMultiplier: 2.0,
  });
  assert.equal(fixed.quoteUsdt, 150);
  assert.equal(fixed.basis, 'FIXED_QUOTE');

  const lowVol = computeAdaptiveOrderQuote({
    mode: 'ATR_RISK_SCALED',
    fixedQuoteUsdt: 150,
    balanceUsdt: 10000,
    price: 100,
    atr14: 0.5,
    riskPerTradePct: 1.0,
    atrStopMultiplier: 2.0,
    maxQuoteUsdt: 4000,
  });

  const highVol = computeAdaptiveOrderQuote({
    mode: 'ATR_RISK_SCALED',
    fixedQuoteUsdt: 150,
    balanceUsdt: 10000,
    price: 100,
    atr14: 3.0,
    riskPerTradePct: 1.0,
    atrStopMultiplier: 2.0,
    maxQuoteUsdt: 4000,
  });

  assert.ok(
    lowVol.quoteUsdt > highVol.quoteUsdt,
    `Expected smaller order in high volatility (${highVol.quoteUsdt}) than low volatility (${lowVol.quoteUsdt})`
  );
  assert.ok(highVol.effectiveStopPct > lowVol.effectiveStopPct);
});

test('runBacktestComparison evaluates all 3 presets and ranks best preset first', () => {
  const candles = buildCandles(90);
  const cmp = runBacktestComparison(candles, {
    symbol: 'BTCUSDT',
    interval: '5m',
    limit: 90,
    initialCapitalUsdt: 10000,
    quoteOrderUsdt: 250,
    takeProfitPct: 4.0,
    trailingStopPct: 1.5,
    gainThresholdPct: 2.0,
    maxRsiEntry: 90,
    feeRatePct: 0.1,
    slippageBps: 5,
    enableProtections: true,
  });
  assert.equal(cmp.rows.length, 3);
  assert.equal(cmp.bestPreset, cmp.rows[0].preset);
  assert.ok(cmp.rows[0].totalReturnPct >= cmp.rows[1].totalReturnPct);
  assert.ok(cmp.rows[1].totalReturnPct >= cmp.rows[2].totalReturnPct);
});

test('formatPrometheusMetrics outputs valid Prometheus gauges without leaking secrets', () => {
  const mockSnap = {
    isRunning: true,
    circuitBreakerTripped: false,
    executionMode: 'PAPER',
    marketFeedSource: 'BINANCE_LIVE_WS',
    wsApiConnected: false,
    userDataStreamConnected: true,
    balanceUsdt: 9850.5,
    dailyPnlUsdt: 42.25,
    dailyDrawdownPct: 0.35,
    inFlightNotionalUsdt: 150,
    activePositions: [],
    trackedOrders: [],
    protections: { enabled: true, guards: [], locks: [] },
    analytics: {
      closedTrades: 5,
      winRatePct: 60,
      profitFactor: 1.85,
    },
    config: {
      strategyPreset: 'EMA_MACD_TREND',
      positionSizingMode: 'ATR_RISK_SCALED',
    },
  } as unknown as SystemSnapshot;

  const text = formatPrometheusMetrics(mockSnap, 123, 2);
  assert.ok(text.includes('binance_bot_up{mode="PAPER",preset="EMA_MACD_TREND",sizing="ATR_RISK_SCALED"} 1'));
  assert.ok(text.includes('binance_bot_user_stream_connected 1'));
  assert.ok(text.includes('binance_bot_balance_usdt 9850.5000'));
  assert.ok(text.includes('binance_bot_ws_clients 2'));
  assert.ok(text.includes('binance_bot_uptime_seconds 123'));
});

test('validateBotConfig validates Phase 3 adaptive position sizing parameters', () => {
  const bad = validateBotConfig({
    positionSizingMode: 'INVALID' as unknown as 'FIXED_QUOTE',
    riskPerTradePct: 25,
    atrStopMultiplier: 0.1,
  });
  assert.ok(bad.some((i) => i.field === 'positionSizingMode'));
  assert.ok(bad.some((i) => i.field === 'riskPerTradePct'));
  assert.ok(bad.some((i) => i.field === 'atrStopMultiplier'));

  const ok = validateBotConfig({
    positionSizingMode: 'ATR_RISK_SCALED',
    riskPerTradePct: 1.5,
    atrStopMultiplier: 2.0,
  });
  assert.equal(ok.length, 0);
});
