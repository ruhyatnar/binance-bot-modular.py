import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSparklineGeometry } from './sparkline';

test('buildSparklineGeometry generates upward polyline and detects high volatility', () => {
  const geo = buildSparklineGeometry([100, 100.4, 101.2, 102.0], 80, 24, 2, 1.2);
  assert.equal(geo.trend, 'up');
  assert.equal(geo.deltaPct, 2);
  assert.equal(geo.rangePct, 2);
  assert.equal(geo.isHighVolatility, true);
  assert.equal(geo.lastX, 80);
  assert.equal(geo.lastY, 2);
  assert.equal(geo.linePoints.split(' ').length, 4);
});

test('buildSparklineGeometry detects downward trend and low volatility', () => {
  const geo = buildSparklineGeometry([200, 199.8, 199.5, 199.2], 80, 24, 2, 1.2);
  assert.equal(geo.trend, 'down');
  assert.equal(geo.isHighVolatility, false);
  assert.equal(geo.lastY, 22);
});

test('buildSparklineGeometry handles flat, single, and empty series safely', () => {
  const flat = buildSparklineGeometry([50, 50, 50], 80, 24, 2);
  assert.equal(flat.trend, 'flat');
  assert.equal(flat.lastY, 12);

  const empty = buildSparklineGeometry([], 80, 24, 2);
  assert.equal(empty.trend, 'flat');
  assert.equal(empty.linePoints, '0,12 80,12');
});
