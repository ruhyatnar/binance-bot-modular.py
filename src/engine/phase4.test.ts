import test from 'node:test';
import assert from 'node:assert/strict';
import type { SystemSnapshot } from '../types/trading';
import {
  ApiWeightGuard,
  ExchangeFilterCache,
  LoginRateLimiter,
  SymbolExecutionQueue,
  classifyExchangeError,
  parseExchangeInfoSymbols,
} from './hardening';
import { formatPrometheusMetrics } from './metrics';
import { validateBotConfig } from './validation';

test('parseExchangeInfoSymbols handles NOTIONAL, legacy MIN_NOTIONAL, and safe fallback on malformed values', () => {
  const parsed = parseExchangeInfoSymbols({
    symbols: [
      {
        symbol: 'BTCUSDT',
        status: 'TRADING',
        filters: [
          { filterType: 'PRICE_FILTER', tickSize: '0.01000000' },
          { filterType: 'LOT_SIZE', stepSize: '0.00001000', minQty: '0.00001000' },
          { filterType: 'NOTIONAL', minNotional: '5.00000000' },
        ],
      },
      {
        symbol: 'SOLUSDT',
        status: 'TRADING',
        filters: [
          { filterType: 'PRICE_FILTER', tickSize: '0.01' },
          { filterType: 'LOT_SIZE', stepSize: '0.01', minQty: '0.01' },
          { filterType: 'MIN_NOTIONAL', minNotional: '10.0' },
        ],
      },
      {
        symbol: 'BROKENUSDT',
        status: 'TRADING',
        filters: [
          { filterType: 'PRICE_FILTER', tickSize: '0' },
          { filterType: 'LOT_SIZE', stepSize: '-1', minQty: '0' },
        ],
      },
    ],
  });

  assert.equal(Object.keys(parsed).length, 3);
  assert.equal(parsed.BTCUSDT.tickSize, 0.01);
  assert.equal(parsed.BTCUSDT.stepSize, 0.00001);
  assert.equal(parsed.BTCUSDT.minNotional, 5);

  assert.equal(parsed.SOLUSDT.minNotional, 10);

  // Malformed 0 / negative filter values must fall back to positive safe defaults
  assert.ok(parsed.BROKENUSDT.tickSize > 0);
  assert.ok(parsed.BROKENUSDT.stepSize > 0);
});

test('ExchangeFilterCache supports dynamic update, TTL expiry, and static fallback', () => {
  const cache = new ExchangeFilterCache(60_000);
  const initialSnap = cache.getSnapshot(['BTCUSDT']);
  assert.equal(initialSnap.source, 'DEFAULT_FALLBACK');
  assert.equal(cache.isExpired(1_000_000), true);

  const fallback = cache.getFilter('BTCUSDT');
  assert.ok(fallback.tickSize > 0);
  assert.ok(fallback.stepSize > 0);

  const updated = cache.updateFromExchangeInfo(
    {
      symbols: [
        {
          symbol: 'ETHUSDT',
          status: 'TRADING',
          filters: [
            { filterType: 'PRICE_FILTER', tickSize: '0.05' },
            { filterType: 'LOT_SIZE', stepSize: '0.0001', minQty: '0.0001' },
            { filterType: 'NOTIONAL', minNotional: '6.0' },
          ],
        },
      ],
    },
    1_000_000
  );
  assert.equal(updated, 1);
  assert.equal(cache.isExpired(1_030_000), false);
  assert.equal(cache.isExpired(1_070_000), true);

  const eth = cache.getFilter('ethusdt');
  assert.equal(eth.tickSize, 0.05);
  assert.equal(eth.minNotional, 6);

  const snap = cache.getSnapshot(['ETHUSDT']);
  assert.equal(snap.source, 'BINANCE_EXCHANGE_INFO');
  assert.ok(snap.cachedSymbolsCount >= 1);
  assert.equal(snap.activeFilters[0].symbol, 'ETHUSDT');
});

test('ApiWeightGuard tracks x-mbx-used-weight-1m, throttles above threshold, and rolls over window', () => {
  const guard = new ApiWeightGuard(6000, 80);
  const t0 = 1_700_000_000_000;

  guard.recordHeaderWeight('2400', t0);
  assert.equal(guard.isThrottled(t0), false);
  assert.equal(guard.getStatus(t0).usedWeight1m, 2400);

  guard.recordEstimatedWeight(2500, t0 + 1000);
  assert.equal(guard.getStatus(t0 + 1000).usedWeight1m, 4900);
  assert.equal(guard.isThrottled(t0 + 1000), true);

  // Rolling past the 60s window resets used weight
  const tNext = t0 + 61_000;
  assert.equal(guard.isThrottled(tNext), false);
  assert.equal(guard.getStatus(tNext).usedWeight1m, 0);
});

test('SymbolExecutionQueue serializes same-symbol work, allows parallel distinct symbols, and enforces post-confirm cooldown', async () => {
  const queue = new SymbolExecutionQueue();
  const order: string[] = [];

  const p1 = queue.runExclusive('BTCUSDT', async () => {
    order.push('btc-1-start');
    await new Promise((r) => setTimeout(r, 25));
    order.push('btc-1-end');
  });
  const p2 = queue.runExclusive('BTCUSDT', async () => {
    order.push('btc-2-start');
    order.push('btc-2-end');
  });
  const pEth = queue.runExclusive('ETHUSDT', async () => {
    order.push('eth-start');
    order.push('eth-end');
  });

  await Promise.all([p1, p2, pEth]);

  assert.ok(order.indexOf('btc-1-end') < order.indexOf('btc-2-start'));
  assert.ok(order.indexOf('eth-start') < order.indexOf('btc-2-start'));

  const now = 5_000_000;
  queue.markOrderConfirmed('BTCUSDT', 5, now);
  assert.equal(queue.isInPostConfirmCooldown('BTCUSDT', now + 2000), true);
  assert.equal(queue.isInPostConfirmCooldown('BTCUSDT', now + 6000), false);
});

test('classifyExchangeError separates transient network/throttle errors from fatal order/auth errors', () => {
  const t1 = classifyExchangeError({ code: -1021, message: 'Timestamp for this request is outside recvWindow' });
  assert.equal(t1.severity, 'TRANSIENT');
  assert.equal(t1.shouldAlertTelegram, false);

  const t2 = classifyExchangeError({ message: 'read ECONNRESET from stream' });
  assert.equal(t2.severity, 'TRANSIENT');
  assert.equal(t2.shouldAlertTelegram, false);

  const t3 = classifyExchangeError({ status: 429, message: 'Too many requests' });
  assert.equal(t3.severity, 'TRANSIENT');
  assert.equal(t3.shouldAlertTelegram, false);

  const f1 = classifyExchangeError({ code: -2010, message: 'Account has insufficient balance for requested action' });
  assert.equal(f1.severity, 'FATAL');
  assert.equal(f1.shouldAlertTelegram, true);

  const f2 = classifyExchangeError({ code: -1013, message: 'Filter failure: NOTIONAL' });
  assert.equal(f2.severity, 'FATAL');
  assert.equal(f2.shouldAlertTelegram, true);

  const f3 = classifyExchangeError({ status: 418, message: 'IP auto-banned' });
  assert.equal(f3.severity, 'FATAL');
  assert.equal(f3.shouldAlertTelegram, true);
});

test('LoginRateLimiter blocks IP after max failures, resets on success, and expires block window', () => {
  const limiter = new LoginRateLimiter({
    maxAttempts: 5,
    windowMs: 60_000,
    blockDurationMs: 300_000,
    maxTrackedIps: 100,
  });
  const t0 = 1_700_000_000_000;

  for (let i = 0; i < 4; i++) {
    const res = limiter.recordFailure('10.0.0.1', t0 + i * 1000);
    assert.equal(res.allowed, true);
    assert.equal(res.remainingAttempts, 5 - (i + 1));
  }

  // 5th consecutive failure triggers block
  const fifth = limiter.recordFailure('10.0.0.1', t0 + 4000);
  assert.equal(fifth.allowed, false);
  assert.ok(fifth.retryAfterSec >= 295);

  // Blocked IP cannot retry immediately, while another IP is unaffected
  const blockedCheck = limiter.check('10.0.0.1', t0 + 10_000);
  assert.equal(blockedCheck.allowed, false);
  assert.ok(blockedCheck.retryAfterSec > 0);

  const otherIpCheck = limiter.check('10.0.0.2', t0 + 10_000);
  assert.equal(otherIpCheck.allowed, true);

  // Block expires after blockDurationMs
  const afterExpiry = limiter.check('10.0.0.1', t0 + 310_000);
  assert.equal(afterExpiry.allowed, true);

  // recordSuccess clears failure counter
  limiter.recordFailure('10.0.0.3', t0);
  limiter.recordFailure('10.0.0.3', t0 + 500);
  limiter.recordSuccess('10.0.0.3');
  const fresh = limiter.check('10.0.0.3', t0 + 1000);
  assert.equal(fresh.allowed, true);
  assert.equal(fresh.remainingAttempts, 5);
});

test('validateBotConfig & formatPrometheusMetrics support Phase 4 hardening fields', () => {
  const bad = validateBotConfig({
    apiWeightLimitPct: 10,
    postConfirmCooldownSec: 99,
  });
  assert.ok(bad.some((i) => i.field === 'apiWeightLimitPct'));
  assert.ok(bad.some((i) => i.field === 'postConfirmCooldownSec'));

  const ok = validateBotConfig({
    apiWeightLimitPct: 80,
    postConfirmCooldownSec: 5,
  });
  assert.equal(ok.length, 0);

  const mockSnap = {
    isRunning: true,
    circuitBreakerTripped: false,
    executionMode: 'PAPER',
    marketFeedSource: 'BINANCE_LIVE_WS',
    wsApiConnected: false,
    userDataStreamConnected: true,
    balanceUsdt: 10000,
    dailyPnlUsdt: 10,
    dailyDrawdownPct: 0,
    inFlightNotionalUsdt: 0,
    activePositions: [],
    trackedOrders: [],
    protections: { enabled: true, guards: [], locks: [] },
    analytics: { closedTrades: 1, winRatePct: 100, profitFactor: 2 },
    config: {
      strategyPreset: 'MOMENTUM_SURGE',
      positionSizingMode: 'FIXED_QUOTE',
      apiWeightLimitPct: 80,
      postConfirmCooldownSec: 5,
    },
    hardening: {
      apiWeight: {
        usedWeight1m: 1420,
        maxWeight1m: 6000,
        limitPct: 80,
        utilizationPct: 23.7,
        throttled: false,
        lastUpdated: 1700000000000,
      },
      exchangeFilters: {
        cachedSymbolsCount: 12,
        lastRefreshedAt: 1700000000000,
        ttlSec: 3600,
        source: 'BINANCE_EXCHANGE_INFO',
        activeFilters: [],
      },
      queuedSymbolsCount: 0,
      postConfirmCooldowns: [],
      errorStats: {
        transientCount: 3,
        fatalCount: 1,
        lastErrorSeverity: 'TRANSIENT',
        lastErrorCode: '-1021',
        lastErrorMessage: 'Timestamp drift',
        lastErrorAt: 1700000000000,
      },
    },
  } as unknown as SystemSnapshot;

  const text = formatPrometheusMetrics(mockSnap, 99, 1);
  assert.ok(text.includes('binance_bot_api_weight_used_1m 1420'));
  assert.ok(text.includes('binance_bot_api_weight_throttled 0'));
  assert.ok(text.includes('binance_bot_exchange_filters_cached 12'));
  assert.ok(text.includes('binance_bot_transient_errors_total 3'));
  assert.ok(text.includes('binance_bot_fatal_errors_total 1'));
});
