export interface SparklineGeometry {
  linePoints: string;
  areaPoints: string;
  lastX: number;
  lastY: number;
  deltaPct: number;
  rangePct: number;
  trend: 'up' | 'down' | 'flat';
  isHighVolatility: boolean;
}

/**
 * Builds normalized SVG polyline and area polygon coordinates for a compact table sparkline.
 */
export function buildSparklineGeometry(
  values: number[],
  width = 84,
  height = 26,
  paddingY = 3,
  highVolatilityRangePct = 1.2
): SparklineGeometry {
  const valid = values.filter((v) => Number.isFinite(v) && v > 0);
  if (valid.length === 0) {
    const midY = Number((height / 2).toFixed(2));
    return {
      linePoints: `0,${midY} ${width},${midY}`,
      areaPoints: `0,${height} 0,${midY} ${width},${midY} ${width},${height}`,
      lastX: width,
      lastY: midY,
      deltaPct: 0,
      rangePct: 0,
      trend: 'flat',
      isHighVolatility: false,
    };
  }

  const series = valid.length === 1 ? [valid[0], valid[0]] : valid;
  const min = Math.min(...series);
  const max = Math.max(...series);
  const span = max - min;
  const usableHeight = Math.max(1, height - paddingY * 2);

  const coords = series.map((val, idx) => {
    const x = (idx / (series.length - 1)) * width;
    const normalized = span === 0 ? 0.5 : (val - min) / span;
    const y = paddingY + (1 - normalized) * usableHeight;
    return {
      x: Number(x.toFixed(2)),
      y: Number(y.toFixed(2)),
    };
  });

  const linePoints = coords.map((c) => `${c.x},${c.y}`).join(' ');
  const areaPoints = `0,${height} ${linePoints} ${width},${height}`;
  const first = series[0];
  const last = series[series.length - 1];
  const deltaPct = first > 0 ? Number((((last - first) / first) * 100).toFixed(2)) : 0;
  const rangePct = min > 0 ? Number((((max - min) / min) * 100).toFixed(2)) : 0;
  const trend: 'up' | 'down' | 'flat' =
    deltaPct > 0.01 ? 'up' : deltaPct < -0.01 ? 'down' : 'flat';

  const lastCoord = coords[coords.length - 1];
  return {
    linePoints,
    areaPoints,
    lastX: lastCoord.x,
    lastY: lastCoord.y,
    deltaPct,
    rangePct,
    trend,
    isHighVolatility: rangePct >= highVolatilityRangePct,
  };
}
