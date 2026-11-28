import { useEffect, useRef } from 'react';
import {
  CandlestickSeries,
  ColorType,
  HistogramSeries,
  LineStyle,
  createChart,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type UTCTimestamp,
} from 'lightweight-charts';
import type { ActivePosition, CandlePoint } from '../types/trading';

interface CandlestickChartProps {
  symbol: string;
  candles: CandlePoint[];
  position?: ActivePosition;
}

export function CandlestickChart({ symbol, candles, position }: CandlestickChartProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleSeriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const volumeSeriesRef = useRef<ISeriesApi<'Histogram'> | null>(null);
  const priceLinesRef = useRef<IPriceLine[]>([]);
  const lastSymbolRef = useRef<string>(symbol);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const chart = createChart(el, {
      layout: {
        background: { type: ColorType.Solid, color: '#131822' },
        textColor: '#94A3B8',
        fontFamily: "'JetBrains Mono', monospace",
        fontSize: 11,
      },
      grid: {
        vertLines: { color: '#1C2432' },
        horzLines: { color: '#1C2432' },
      },
      crosshair: {
        vertLine: { color: '#475569', style: LineStyle.Dashed },
        horzLine: { color: '#475569', style: LineStyle.Dashed },
      },
      rightPriceScale: {
        borderColor: '#1E2634',
      },
      timeScale: {
        borderColor: '#1E2634',
        timeVisible: true,
        secondsVisible: false,
      },
      width: el.clientWidth,
      height: Math.max(420, el.clientHeight),
    });

    const candleSeries = chart.addSeries(CandlestickSeries, {
      upColor: '#16A34A',
      downColor: '#DC2626',
      borderUpColor: '#16A34A',
      borderDownColor: '#DC2626',
      wickUpColor: '#16A34A',
      wickDownColor: '#DC2626',
    });

    const volumeSeries = chart.addSeries(HistogramSeries, {
      priceFormat: { type: 'volume' },
      priceScaleId: '',
    });

    volumeSeries.priceScale().applyOptions({
      scaleMargins: { top: 0.82, bottom: 0 },
    });

    chartRef.current = chart;
    candleSeriesRef.current = candleSeries;
    volumeSeriesRef.current = volumeSeries;

    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect && rect.width > 0) {
        chart.applyOptions({
          width: Math.floor(rect.width),
          height: Math.max(420, Math.floor(rect.height)),
        });
      }
    });
    observer.observe(el);

    return () => {
      observer.disconnect();
      chart.remove();
      chartRef.current = null;
      candleSeriesRef.current = null;
      volumeSeriesRef.current = null;
      priceLinesRef.current = [];
    };
  }, []);

  useEffect(() => {
    const candleSeries = candleSeriesRef.current;
    const volumeSeries = volumeSeriesRef.current;
    const chart = chartRef.current;
    if (!candleSeries || !volumeSeries || !chart || candles.length === 0) return;

    const candleData = candles.map((c) => ({
      time: c.time as UTCTimestamp,
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
    }));

    const volumeData = candles.map((c) => ({
      time: c.time as UTCTimestamp,
      value: c.volume,
      color: c.close >= c.open ? 'rgba(22, 163, 74, 0.28)' : 'rgba(220, 38, 38, 0.28)',
    }));

    candleSeries.setData(candleData);
    volumeSeries.setData(volumeData);

    if (lastSymbolRef.current !== symbol) {
      lastSymbolRef.current = symbol;
      chart.timeScale().fitContent();
    }
  }, [candles, symbol]);

  useEffect(() => {
    const candleSeries = candleSeriesRef.current;
    if (!candleSeries) return;

    for (const line of priceLinesRef.current) {
      candleSeries.removePriceLine(line);
    }
    priceLinesRef.current = [];

    if (!position) return;

    priceLinesRef.current = [
      candleSeries.createPriceLine({
        price: position.entryPrice,
        color: '#F0B90B',
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: true,
        title: 'Entry',
      }),
      candleSeries.createPriceLine({
        price: position.takeProfitPrice,
        color: '#16A34A',
        lineWidth: 1,
        lineStyle: LineStyle.Solid,
        axisLabelVisible: true,
        title: 'TP Limit',
      }),
      candleSeries.createPriceLine({
        price: position.trailingStopPrice,
        color: '#DC2626',
        lineWidth: 1,
        lineStyle: LineStyle.Dotted,
        axisLabelVisible: true,
        title: 'Trail SL',
      }),
    ];
  }, [position?.entryPrice, position?.takeProfitPrice, position?.trailingStopPrice]);

  return (
    <div
      ref={containerRef}
      data-testid="candlestick-chart"
      aria-label={`Grafik lilin real-time ${symbol}`}
      className="w-full h-full min-h-[420px]"
    />
  );
}
