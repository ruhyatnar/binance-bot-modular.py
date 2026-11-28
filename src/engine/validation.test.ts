import test from 'node:test';
import assert from 'node:assert/strict';
import { validateBotConfig, validateNonLoopbackBind } from './validation';
import {
  TerminalOrderTracker,
  buildClientOrderId,
  describeClientOrderId,
  nextBackoffMs,
} from './orderIdentity';
import { DEFAULT_PROTECTIONS_CONFIG } from './protections';

test('validateBotConfig catches invalid ranges, malformed blacklist symbols, and trailingStop >= takeProfit', () => {
  const okIssues = validateBotConfig({
    symbols: ['BTCUSDT', 'ETHUSDT'],
    pairBlacklist: ['XRPUSDT'],
    gainThresholdPct: 2.5,
    quoteOrderUsdt: 150,
    takeProfitPct: 4.5,
    trailingStopPct: 1.5,
    protections: DEFAULT_PROTECTIONS_CONFIG,
  });
  assert.equal(okIssues.length, 0);

  const badIssues = validateBotConfig({
    symbols: ['BTCUSD'], // missing USDT suffix
    pairBlacklist: ['INVALID_PAIR'],
    takeProfitPct: 2.0,
    trailingStopPct: 2.5, // >= takeProfitPct
    quoteOrderUsdt: 5, // below 10
    protections: {
      ...DEFAULT_PROTECTIONS_CONFIG,
      stoplossGuardLimit: 0,
      maxDrawdownStopPct: 150,
    },
  });
  assert.ok(badIssues.some((i) => i.field === 'symbols'));
  assert.ok(badIssues.some((i) => i.field === 'pairBlacklist'));
  assert.ok(badIssues.some((i) => i.field === 'trailingStopPct'));
  assert.ok(badIssues.some((i) => i.field === 'quoteOrderUsdt'));
  assert.ok(badIssues.some((i) => i.field === 'protections.stoplossGuardLimit'));
  assert.ok(badIssues.some((i) => i.field === 'protections.maxDrawdownStopPct'));
});

test('validateNonLoopbackBind rejects 0.0.0.0 without auth and allows loopback', () => {
  assert.equal(validateNonLoopbackBind('127.0.0.1', false).ok, true);
  assert.equal(validateNonLoopbackBind('0.0.0.0', false).ok, false);
  assert.equal(validateNonLoopbackBind('0.0.0.0', true).ok, true);
});

test('buildClientOrderId creates Binance-compliant semantic CIDs and describes them', () => {
  const cid = buildClientOrderId('tp', 'BTCUSDT', 1_700_000_000_000);
  assert.ok(cid.length <= 36);
  assert.ok(/^tp_btcusdt_[a-z0-9]+_[a-f0-9]+$/.test(cid));
  assert.equal(describeClientOrderId(cid), 'Limit Take-Profit');
  assert.equal(describeClientOrderId('vol_solusdt_abc_1234'), 'Momentum Entry');
  assert.equal(describeClientOrderId('pnc_ethusdt_abc_1234'), 'Panic Exit');
});

test('TerminalOrderTracker prevents stale resurrection and evicts oldest entries cleanly', () => {
  const tracker = new TerminalOrderTracker(10);
  tracker.markTerminal(1001, 'tp_btcusdt_1');
  assert.equal(tracker.isTerminal(1001, null), true);
  assert.equal(tracker.isTerminal(null, 'tp_btcusdt_1'), true);
  assert.equal(tracker.isTerminal(9999, 'tp_ethusdt_9'), false);

  for (let i = 0; i < 15; i++) {
    tracker.markTerminal(2000 + i, `cid_${i}`);
  }
  assert.equal(tracker.size(), 10);
  assert.equal(tracker.isTerminal(1001, 'tp_btcusdt_1'), false);
  assert.equal(tracker.isTerminal(2014, 'cid_14'), true);
});

test('nextBackoffMs doubles exponentially and caps at maxMs', () => {
  assert.equal(nextBackoffMs(2000), 4000);
  assert.equal(nextBackoffMs(4000), 8000);
  assert.equal(nextBackoffMs(16000), 30000);
  assert.equal(nextBackoffMs(30000), 30000);
});
