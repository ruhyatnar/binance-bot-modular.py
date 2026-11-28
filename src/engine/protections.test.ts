import test from 'node:test';
import assert from 'node:assert/strict';
import { ProtectionManager } from './protections';

test('ProtectionManager locks and unlocks individual pairs and global wildcard', () => {
  const pm = new ProtectionManager();
  const t0 = 1_700_000_000_000;

  const lock = pm.lockPair({
    symbol: 'ethusdt',
    durationMinutes: 15,
    reason: 'Volatilitas ekstrem',
    source: 'MANUAL',
    nowMs: t0,
  });

  assert.equal(lock.symbol, 'ETHUSDT');
  assert.ok(pm.findActiveLock('ETHUSDT', t0 + 60_000));
  assert.equal(pm.findActiveLock('BTCUSDT', t0 + 60_000), null);

  // Expires cleanly after 15 minutes
  assert.equal(pm.findActiveLock('ETHUSDT', t0 + 16 * 60_000), null);

  // Global '*' lock blocks any symbol
  const globalLock = pm.lockPair({
    symbol: '*',
    durationMinutes: 30,
    reason: 'Maintenance bursa',
    source: 'MANUAL',
    nowMs: t0,
  });
  assert.ok(pm.findActiveLock('SOLUSDT', t0 + 1000));
  const unlocked = pm.unlockPair(globalLock.id);
  assert.equal(unlocked.removed, true);
  assert.equal(pm.findActiveLock('SOLUSDT', t0 + 1000), null);
});

test('ProtectionManager triggers CooldownPeriod, StoplossGuard, and MaxDrawdown automatically', () => {
  const pm = new ProtectionManager({
    enabled: true,
    cooldownCandles: 3,
    stoplossGuardLimit: 2,
    stoplossGuardLookbackMins: 60,
    stoplossGuardStopMins: 30,
    maxDrawdownStopPct: 5.0,
  });
  const t0 = 1_700_000_000_000;

  // 1st stop-loss -> triggers CooldownPeriod on SOLUSDT only
  const created1 = pm.recordClosedTrade({
    symbol: 'SOLUSDT',
    pnlUsdt: -12,
    isStopLoss: true,
    dailyDrawdownPct: 1.2,
    nowMs: t0,
  });
  assert.equal(created1.length, 1);
  assert.equal(created1[0].source, 'COOLDOWN');
  assert.ok(pm.findActiveLock('SOLUSDT', t0 + 60_000));
  assert.equal(pm.findActiveLock('BTCUSDT', t0 + 60_000), null);

  // 2nd stop-loss within lookback -> triggers StoplossGuard global '*'
  const created2 = pm.recordClosedTrade({
    symbol: 'BTCUSDT',
    pnlUsdt: -18,
    isStopLoss: true,
    dailyDrawdownPct: 2.5,
    nowMs: t0 + 5 * 60_000,
  });
  assert.ok(created2.some((l) => l.source === 'STOPLOSS_GUARD' && l.symbol === '*'));
  assert.ok(pm.findActiveLock('XRPUSDT', t0 + 6 * 60_000));

  // Drawdown breach -> triggers MaxDrawdown
  const created3 = pm.recordClosedTrade({
    symbol: 'ETHUSDT',
    pnlUsdt: -300,
    isStopLoss: true,
    dailyDrawdownPct: 6.1,
    nowMs: t0 + 10 * 60_000,
  });
  assert.ok(created3.some((l) => l.source === 'MAX_DRAWDOWN'));

  const snap = pm.getSnapshot(t0 + 11 * 60_000, 6.1);
  assert.equal(snap.guards.find((g) => g.name === 'StoplossGuard')?.triggered, true);
  assert.equal(snap.guards.find((g) => g.name === 'MaxDrawdown')?.triggered, true);
});
