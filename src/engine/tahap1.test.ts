import test from 'node:test';
import assert from 'node:assert/strict';
import { aggregateTradeLegs, isExitLedgerRow, isPartialExitLeg } from './tradeStats';
import { computePerformanceAnalytics } from './analytics';
import {
  buildConfigDriftReport,
  buildSignedProbeReport,
  compareConfigKeyMaps,
  evaluateClockOffset,
  parseEnvText,
  parseSimpleYamlKeys,
  redactSensitiveValue,
  runHmacSelfTest,
  runOrderDryRunProbe,
} from './preflight';
import type { TradeAuditRecord } from '../types/trading';

function makeTrade(overrides: Partial<TradeAuditRecord>): TradeAuditRecord {
  return {
    orderId: 1000,
    symbol: 'BTCUSDT',
    side: 'SELL',
    price: 95000,
    quantity: 0.001,
    feeUsdt: 0.095,
    pnlUsdt: 1.5,
    status: 'TAKE_PROFIT_FILLED',
    transport: 'PAPER_SIM',
    timestamp: 1700000000000,
    ...overrides,
  };
}

test('tradeStats rolls up explicit tradeGroupId Grid TP partial legs + final exit into 1 logical closed trade', () => {
  const rows: TradeAuditRecord[] = [
    makeTrade({
      orderId: 1,
      side: 'BUY',
      price: 90000,
      quantity: 0.01,
      pnlUsdt: null,
      status: 'FILLED',
      tradeGroupId: 'pos-btc-1',
      timestamp: 1000,
    }),
    makeTrade({
      orderId: 2,
      side: 'SELL',
      price: 92000,
      quantity: 0.003,
      feeUsdt: 0.27,
      pnlUsdt: 5.5,
      status: 'GRID_TP_STEP_1',
      exitReason: 'GRID_TP_STEP_1',
      tradeGroupId: 'pos-btc-1',
      isPartial: true,
      timestamp: 2000,
    }),
    makeTrade({
      orderId: 3,
      side: 'SELL',
      price: 94000,
      quantity: 0.003,
      feeUsdt: 0.28,
      pnlUsdt: 11.4,
      status: 'GRID_TP_STEP_2',
      exitReason: 'GRID_TP_STEP_2',
      tradeGroupId: 'pos-btc-1',
      isPartial: true,
      timestamp: 3000,
    }),
    makeTrade({
      orderId: 4,
      side: 'SELL',
      price: 96000,
      quantity: 0.004,
      feeUsdt: 0.38,
      pnlUsdt: 23.1,
      status: 'GRID_TP_FINAL',
      exitReason: 'GRID_TP_FINAL',
      tradeGroupId: 'pos-btc-1',
      isPartial: false,
      timestamp: 4000,
    }),
    // Second trade: losing trade
    makeTrade({
      orderId: 5,
      symbol: 'ETHUSDT',
      side: 'SELL',
      price: 3300,
      quantity: 0.05,
      feeUsdt: 0.16,
      pnlUsdt: -8.0,
      status: 'TRAILING_STOP_TRIGGERED',
      exitReason: 'TRAILING_STOP_TRIGGERED',
      tradeGroupId: 'pos-eth-2',
      isPartial: false,
      timestamp: 5000,
    }),
  ];

  const agg = aggregateTradeLegs(rows);
  assert.equal(agg.closedTrades, 2);
  assert.equal(agg.rawExitLegs, 4);
  assert.equal(agg.wins, 1);
  assert.equal(agg.losses, 1);
  assert.equal(agg.trades[0].legCount, 3);
  assert.equal(agg.trades[0].netPnlUsdt, 40);
  assert.equal(agg.trades[0].totalExitQty, 0.01);

  // Analytics win rate must be 50.0% (1W/1L), NOT 75.0% (3W/1L)
  const analytics = computePerformanceAnalytics(rows, 10000);
  assert.equal(analytics.closedTrades, 2);
  assert.equal(analytics.rawExitLegs, 4);
  assert.equal(analytics.winRatePct, 50);
  assert.equal(analytics.netPnlUsdt, 32);
});

test('tradeStats merges legacy GRID_TP_STEP_* rows without tradeGroupId and supports side-agnostic BUY exits', () => {
  const legacyPartial = makeTrade({
    orderId: 11,
    symbol: 'SOLUSDT',
    status: 'GRID_TP_STEP_1',
    pnlUsdt: 2.0,
    quantity: 0.5,
    timestamp: 1000,
  });
  const legacyFinal = makeTrade({
    orderId: 12,
    symbol: 'SOLUSDT',
    status: 'TRAILING_STOP_TRIGGERED',
    pnlUsdt: -5.0,
    quantity: 0.5,
    timestamp: 2000,
  });
  // Future USD-M SHORT exit (closing BUY with exitReason)
  const shortClose = makeTrade({
    orderId: 13,
    symbol: 'BTCUSDT',
    side: 'BUY',
    status: 'TAKE_PROFIT',
    exitReason: 'SHORT_TAKE_PROFIT',
    pnlUsdt: 12.5,
    tradeGroupId: 'short-btc-1',
    isPartial: false,
    timestamp: 3000,
  });

  assert.equal(isPartialExitLeg(legacyPartial), true);
  assert.equal(isExitLedgerRow(shortClose), true);

  const agg = aggregateTradeLegs([legacyPartial, legacyFinal, shortClose]);
  assert.equal(agg.closedTrades, 2);
  assert.equal(agg.rawExitLegs, 3);
  // SOLUSDT combined PnL is +2.0 + (-5.0) = -3.0 => 1 loss
  assert.equal(agg.losses, 1);
  assert.equal(agg.wins, 1);
  assert.equal(agg.netPnlUsdt, 9.5);
});

test('tradeStats excludes incomplete in-progress partial legs from closed trade count', () => {
  const inProgress = makeTrade({
    orderId: 21,
    symbol: 'BNBUSDT',
    status: 'GRID_TP_STEP_1',
    exitReason: 'GRID_TP_STEP_1',
    tradeGroupId: 'open-bnb-1',
    isPartial: true,
    pnlUsdt: 3.2,
    timestamp: 1000,
  });
  const agg = aggregateTradeLegs([inProgress]);
  assert.equal(agg.closedTrades, 0);
  assert.equal(agg.rawExitLegs, 1);
});

test('preflight HMAC self-test and clock offset thresholds behave accurately', () => {
  assert.equal(runHmacSelfTest('test-secret-key').ok, true);
  assert.equal(runHmacSelfTest('   ').ok, false);

  assert.equal(evaluateClockOffset(120, 1000).status, 'PASS');
  assert.equal(evaluateClockOffset(-480, 1000).status, 'PASS');
  assert.equal(evaluateClockOffset(750, 1000).status, 'WARN');
  assert.equal(evaluateClockOffset(-1450, 1000).status, 'FAIL');

  const report = buildSignedProbeReport({
    mode: 'PAPER',
    clockOffsetMs: 42,
    steps: [
      { id: 'credentials', label: 'Creds', status: 'WARN', detail: 'Paper' },
      { id: 'account_read', label: 'Account', status: 'SKIP', detail: 'Paper' },
    ],
  });
  assert.equal(report.verdict, 'PAPER_OFFLINE');
  assert.equal(report.orderTransmitted, false);
});

test('preflight order dry-run validates 4 legs, semantic clientOrderId, and flags sub-minNotional', () => {
  const okReport = runOrderDryRunProbe({
    symbol: 'BTCUSDT',
    referencePrice: 92500,
    quoteOrderUsdt: 150,
    takeProfitPct: 4.5,
    filter: { tickSize: 0.01, stepSize: 0.00001, minNotional: 10 },
    apiSecret: 'unit-test-secret',
  });
  assert.equal(okReport.allValid, true);
  assert.equal(okReport.orderTransmitted, false);
  assert.equal(okReport.legs.length, 4);
  for (const leg of okReport.legs) {
    assert.equal(leg.ok, true);
    assert.equal(leg.signed, true);
    assert.equal(leg.transmitted, false);
    assert.ok(leg.clientOrderId.length > 0 && leg.clientOrderId.length <= 36);
  }

  const badReport = runOrderDryRunProbe({
    symbol: 'BTCUSDT',
    referencePrice: 92500,
    quoteOrderUsdt: 2,
    takeProfitPct: 4.5,
    filter: { tickSize: 0.01, stepSize: 0.00001, minNotional: 10 },
  });
  assert.equal(badReport.allValid, false);
  assert.equal(badReport.legs[0].ok, false);
});

test('preflight config drift parser detects missing keys and redacts secrets', () => {
  const envLive = parseEnvText(`
    # comment
    BINANCE_API_KEY="real_live_key_123456"
    BINANCE_API_SECRET=super_secret_value_99
    BINANCE_TESTNET=false
    EXTRA_UNTRACKED_FLAG=true
  `);
  const envEx = parseEnvText(`
    BINANCE_API_KEY=
    BINANCE_API_SECRET=
    BINANCE_TESTNET=true
    MISSING_IN_LIVE_KEY=1
  `);

  const fileRep = compareConfigKeyMaps({
    name: 'Test Env',
    livePath: '.env',
    examplePath: '.env.example',
    liveExists: true,
    exampleExists: true,
    liveMap: envLive,
    exampleMap: envEx,
  });

  assert.equal(fileRep.status, 'DRIFT');
  assert.deepEqual(fileRep.missingInExample, ['EXTRA_UNTRACKED_FLAG']);
  assert.deepEqual(fileRep.missingInLive, ['MISSING_IN_LIVE_KEY']);
  // Sensitive keys must NOT appear in valueDiffs
  assert.equal(fileRep.valueDiffs.some((d) => d.key === 'BINANCE_API_SECRET'), false);
  assert.equal(fileRep.valueDiffs.some((d) => d.key === 'BINANCE_TESTNET'), true);
  assert.match(redactSensitiveValue('JWT_SECRET', 'myverysecretjwtvalue'), /redacted/);

  const yamlKeys = parseSimpleYamlKeys(`
binance:
  api_key: "abc"
  api_secret: "xyz"
security:
  jwt_secret: "123456"
`);
  assert.equal(yamlKeys['binance.api_key'], 'abc');
  assert.equal(yamlKeys['security.jwt_secret'], '123456');

  const full = buildConfigDriftReport([fileRep]);
  assert.equal(full.status, 'DRIFT');
});
