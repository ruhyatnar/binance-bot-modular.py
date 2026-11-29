import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AlertThrottler,
  evaluateProductionReadiness,
  formatBackupFilename,
  selectBackupsToPrune,
} from './opsReadiness';
import { AuditDatabase } from '../server/database';

test('evaluateProductionReadiness returns READY (100/100) when all 8 checks pass', () => {
  const now = Date.UTC(2026, 10, 29, 8, 0, 0);
  const report = evaluateProductionReadiness({
    executionMode: 'MAINNET',
    operatorAuthConfigured: true,
    binanceCredentialsConfigured: true,
    protectionsEnabled: true,
    maxDailyLossUsdt: 150,
    apiWeightThrottled: false,
    apiWeightUtilizationPct: 12.5,
    exchangeFiltersSource: 'BINANCE_EXCHANGE_INFO',
    exchangeFiltersCached: 5,
    telegramConfigured: true,
    backups: [
      {
        filename: 'bot_audit_20261129_073000.db',
        sizeBytes: 32768,
        createdAt: now - 30 * 60 * 1000,
      },
    ],
    dbOk: true,
    circuitBreakerTripped: false,
    nowMs: now,
  });

  assert.equal(report.verdict, 'READY');
  assert.equal(report.score, 100);
  assert.equal(report.passCount, 8);
  assert.equal(report.warnCount, 0);
  assert.equal(report.failCount, 0);
  assert.equal(report.checks.length, 8);
});

test('evaluateProductionReadiness returns CAUTION when non-critical ops items are WARN', () => {
  const now = Date.UTC(2026, 10, 29, 8, 0, 0);
  const report = evaluateProductionReadiness({
    executionMode: 'PAPER',
    operatorAuthConfigured: true,
    binanceCredentialsConfigured: false,
    protectionsEnabled: true,
    maxDailyLossUsdt: 150,
    apiWeightThrottled: false,
    apiWeightUtilizationPct: 10,
    exchangeFiltersSource: 'DEFAULT_FALLBACK',
    exchangeFiltersCached: 5,
    telegramConfigured: false,
    backups: [],
    dbOk: true,
    circuitBreakerTripped: false,
    nowMs: now,
  });

  assert.equal(report.verdict, 'CAUTION');
  assert.equal(report.failCount, 0);
  assert.equal(report.warnCount, 4);
  assert.equal(report.passCount, 4);
  assert.ok(report.score >= 70 && report.score < 100);
});

test('evaluateProductionReadiness returns BLOCKED when critical guardrails fail', () => {
  const report = evaluateProductionReadiness({
    executionMode: 'MAINNET',
    operatorAuthConfigured: false,
    binanceCredentialsConfigured: false,
    protectionsEnabled: false,
    maxDailyLossUsdt: 150,
    apiWeightThrottled: true,
    apiWeightUtilizationPct: 92,
    exchangeFiltersSource: 'DEFAULT_FALLBACK',
    exchangeFiltersCached: 0,
    telegramConfigured: false,
    backups: [],
    dbOk: false,
    circuitBreakerTripped: true,
  });

  assert.equal(report.verdict, 'BLOCKED');
  assert.equal(report.failCount, 5);
  assert.ok(report.score < 40);
});

test('AlertThrottler suppresses duplicates within cooldown, allows distinct keys & force bypass', () => {
  const throttler = new AlertThrottler(30);
  const t0 = 1_700_000_000_000;

  assert.equal(throttler.shouldSend('fatal:Execution:-1013', { nowMs: t0 }), true);
  assert.equal(throttler.shouldSend('fatal:Execution:-1013', { nowMs: t0 + 10_000 }), false);
  assert.equal(throttler.getSuppressedCount(), 1);

  // Distinct key passes immediately
  assert.equal(throttler.shouldSend('fatal:Reconciler:-1021', { nowMs: t0 + 10_000 }), true);

  // Critical force=true bypasses cooldown
  assert.equal(throttler.shouldSend('fatal:Execution:-1013', { force: true, nowMs: t0 + 12_000 }), true);

  // After cooldown expires from last forced send
  assert.equal(throttler.shouldSend('fatal:Execution:-1013', { nowMs: t0 + 45_000 }), true);
});

test('formatBackupFilename & selectBackupsToPrune enforce safe names and retention policy', () => {
  const name = formatBackupFilename(Date.UTC(2026, 10, 29, 9, 5, 3));
  assert.equal(name, 'bot_audit_20261129_090503.db');

  const files = [
    'bot_audit_20261129_090005.db',
    'bot_audit_20261129_090004.db',
    'bot_audit_20261129_090003.db',
    'bot_audit_20261129_090002.db',
    'bot_audit_20261129_090001.db',
  ];
  assert.deepEqual(selectBackupsToPrune(files, 3), [
    'bot_audit_20261129_090002.db',
    'bot_audit_20261129_090001.db',
  ]);
  assert.deepEqual(selectBackupsToPrune(files, 7), []);
});

test('AuditDatabase creates WAL-safe online SQLite backups and prunes old archives beyond retention', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'binance-bot-phase6-'));
  const dbPath = path.join(tmpRoot, 'bot_audit.db');
  const db = new AuditDatabase(dbPath);
  try {
    assert.equal(db.isHealthy(), true);
    db.setMeta('smoke_key', 'phase6_ok');

    const r1 = db.createBackup(2);
    const r2 = db.createBackup(2);
    const r3 = db.createBackup(2);

    assert.ok(r1.created.sizeBytes > 0);
    assert.ok(r2.created.filename !== r1.created.filename);
    assert.equal(r3.backups.length, 2);
    assert.equal(r3.pruned.length, 1);

    // Verify snapshot is a readable SQLite DB containing the committed meta row
    const backupDbPath = path.join(tmpRoot, 'backups', r3.created.filename);
    const restored = new AuditDatabase(backupDbPath);
    try {
      assert.equal(restored.getMeta('smoke_key'), 'phase6_ok');
    } finally {
      restored.close();
    }
  } finally {
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
