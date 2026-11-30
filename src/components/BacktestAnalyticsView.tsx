import { useMemo, useState, type FormEvent } from 'react';
import { Download, Layers, Play, RefreshCw, TrendingUp } from 'lucide-react';
import type {
  ApiErrorEnvelope,
  BacktestComparisonResult,
  BacktestInterval,
  BacktestResult,
  BotConfig,
  PerformanceSummary,
  ReconciliationReport,
  StrategyPreset,
} from '../types/trading';

interface BacktestAnalyticsViewProps {
  config: BotConfig;
  selectedSymbol: string;
  analytics: PerformanceSummary;
  lastReconciliation: ReconciliationReport | null;
  authenticated: boolean;
  onReconcile: () => Promise<void>;
  onRequestUnlock: () => void;
}

const PRESET_OPTIONS: Array<{ value: StrategyPreset; label: string; desc: string }> = [
  {
    value: 'VOLATILITY_BREAKOUT',
    label: 'Volatility Breakout (Default)',
    desc: 'Deteksi lonjakan momentum 5m + filter RSI-14',
  },
  {
    value: 'EMA_MACD_TREND',
    label: 'EMA 9/21 + MACD + ADX Trend',
    desc: 'Konfirmasi tren EMA9 > EMA21, MACD+, dan ADX >= 18',
  },
  {
    value: 'BB_MEAN_REVERSION',
    label: 'Bollinger Mean Reversion',
    desc: 'Rebound dari Bollinger Band bawah saat RSI <= 38',
  },
];

function EquityCurveSvg({
  points,
  initialEquity,
  candleCount,
}: {
  points: Array<{ timestamp: number; equity: number; pnl: number }>;
  initialEquity: number;
  candleCount?: number;
}) {
  const geom = useMemo(() => {
    if (points.length < 2) return null;
    const width = 680;
    const height = 148;
    const padX = 10;
    const padY = 14;
    const values = points.map((p) => p.equity);
    const minVal = Math.min(initialEquity, ...values);
    const maxVal = Math.max(initialEquity, ...values);
    const span = maxVal - minVal || Math.max(1, initialEquity * 0.01);

    const coords = points.map((p, idx) => {
      const x = padX + (idx / (points.length - 1)) * (width - padX * 2);
      const y = height - padY - ((p.equity - minVal) / span) * (height - padY * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    });

    const baseY = height - padY - ((initialEquity - minVal) / span) * (height - padY * 2);
    const lastEq = values[values.length - 1];
    const stroke = lastEq >= initialEquity ? '#4ADE80' : '#F87171';

    return { width, height, coords: coords.join(' '), baseY, stroke, minVal, maxVal };
  }, [points, initialEquity]);

  if (!geom) {
    return (
      <div className="h-[148px] flex items-center justify-center text-xs text-[#64748B] bg-[#0B0E14] rounded border border-[#1E2634] px-4 text-center">
        {candleCount
          ? `Simulasi selesai (${candleCount} candle) — belum ada transaksi tertutup pada parameter ini.`
          : 'Jalankan simulasi untuk melihat kurva ekuitas historis.'}
      </div>
    );
  }

  return (
    <div className="bg-[#0B0E14] rounded border border-[#1E2634] p-3">
      <div className="flex items-center justify-between text-[11px] font-mono-num text-[#64748B] mb-1">
        <span>Kurva Ekuitas (USDT)</span>
        <span>
          Min {geom.minVal.toFixed(2)} · Max {geom.maxVal.toFixed(2)}
        </span>
      </div>
      <svg
        viewBox={`0 0 ${geom.width} ${geom.height}`}
        className="w-full h-[136px] block"
        role="img"
        aria-label="Kurva ekuitas backtest"
      >
        <line
          x1="10"
          y1={geom.baseY}
          x2={geom.width - 10}
          y2={geom.baseY}
          stroke="#232C3B"
          strokeDasharray="4 4"
          strokeWidth="1"
        />
        <polyline
          fill="none"
          stroke={geom.stroke}
          strokeWidth="2"
          strokeLinejoin="round"
          strokeLinecap="round"
          points={geom.coords}
        />
      </svg>
    </div>
  );
}

export function BacktestAnalyticsView({
  config,
  selectedSymbol,
  analytics,
  lastReconciliation,
  authenticated,
  onReconcile,
  onRequestUnlock,
}: BacktestAnalyticsViewProps) {
  const [symbol, setSymbol] = useState<string>(selectedSymbol || config.symbols[0] || 'BTCUSDT');
  const [interval, setInterval] = useState<BacktestInterval>('5m');
  const [limit, setLimit] = useState<number>(240);
  const [preset, setPreset] = useState<StrategyPreset>(config.strategyPreset);
  const [takeProfitPct, setTakeProfitPct] = useState<number>(config.takeProfitPct);
  const [trailingStopPct, setTrailingStopPct] = useState<number>(config.trailingStopPct);
  const [gainThresholdPct, setGainThresholdPct] = useState<number>(config.gainThresholdPct);
  const [slippageBps, setSlippageBps] = useState<number>(5);
  const [enableProtections, setEnableProtections] = useState<boolean>(true);

  const [running, setRunning] = useState(false);
  const [reconciling, setReconciling] = useState(false);
  const [comparing, setComparing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [result, setResult] = useState<BacktestResult | null>(null);
  const [comparison, setComparison] = useState<BacktestComparisonResult | null>(null);

  const handleRunBacktest = async (e: FormEvent) => {
    e.preventDefault();
    setRunning(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/v1/backtest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbol,
          interval,
          limit,
          preset,
          initialCapitalUsdt: 10000,
          quoteOrderUsdt: config.quoteOrderUsdt,
          takeProfitPct,
          trailingStopPct,
          gainThresholdPct,
          maxRsiEntry: config.maxRsiEntry,
          feeRatePct: config.feeRatePct,
          slippageBps,
          enableProtections,
          breakevenLockEnabled: config.breakevenLockEnabled,
          breakevenTriggerPct: config.breakevenTriggerPct,
          breakevenOffsetPct: config.breakevenOffsetPct,
          maxHoldMinutes: config.maxHoldMinutes,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        const env = data as Partial<ApiErrorEnvelope>;
        setErrorMsg(env.error?.message ?? 'Backtest gagal dijalankan.');
        return;
      }
      setResult(data as BacktestResult);
    } catch {
      setErrorMsg('Gagal menghubungi server untuk simulasi backtest.');
    } finally {
      setRunning(false);
    }
  };

  const handleComparePresets = async () => {
    setComparing(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/v1/backtest/compare', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbol,
          interval,
          limit,
          initialCapitalUsdt: 10000,
          quoteOrderUsdt: config.quoteOrderUsdt,
          takeProfitPct,
          trailingStopPct,
          gainThresholdPct,
          maxRsiEntry: config.maxRsiEntry,
          feeRatePct: config.feeRatePct,
          slippageBps,
          enableProtections,
          breakevenLockEnabled: config.breakevenLockEnabled,
          breakevenTriggerPct: config.breakevenTriggerPct,
          breakevenOffsetPct: config.breakevenOffsetPct,
          maxHoldMinutes: config.maxHoldMinutes,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        const env = data as Partial<ApiErrorEnvelope>;
        setErrorMsg(env.error?.message ?? 'Perbandingan preset gagal dijalankan.');
        return;
      }
      setComparison(data as BacktestComparisonResult);
    } catch {
      setErrorMsg('Gagal menghubungi server untuk perbandingan preset.');
    } finally {
      setComparing(false);
    }
  };

  const handleDownloadBacktestCsv = () => {
    if (!result || result.trades.length === 0) return;
    const headers = [
      'id',
      'symbol',
      'entry_time',
      'exit_time',
      'entry_price',
      'exit_price',
      'quantity',
      'fee_usdt',
      'pnl_usdt',
      'pnl_pct',
      'exit_reason',
      'entry_reason',
    ];
    const rows = result.trades.map((t) =>
      [
        t.id,
        t.symbol,
        new Date(t.entryTime).toISOString(),
        new Date(t.exitTime).toISOString(),
        t.entryPrice,
        t.exitPrice,
        t.quantity,
        t.feeUsdt,
        t.pnlUsdt,
        t.pnlPct,
        t.exitReason,
        `"${t.entryReason.replace(/"/g, '""')}"`,
      ].join(',')
    );
    const blob = new Blob([[headers.join(','), ...rows].join('\n')], {
      type: 'text/csv;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `backtest_${result.symbol}_${result.interval}_${result.preset.toLowerCase()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleRunReconcile = async () => {
    if (!authenticated) {
      onRequestUnlock();
      return;
    }
    setReconciling(true);
    try {
      await onReconcile();
    } finally {
      setReconciling(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Section 1: Historical Backtest & Replay Engine */}
      <section className="bg-[#131822] border border-[#1E2634] rounded-lg overflow-hidden">
        <div className="px-4 py-3 border-b border-[#1E2634] flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <TrendingUp className="w-4 h-4 text-[#F0B90B]" />
            <div>
              <h2 className="text-sm font-semibold text-[#E6EDF3]">
                Backtest & Replay Engine (Data Historis Kline Binance)
              </h2>
              <p className="text-xs text-[#8B949E]">
                Simulasi deterministik strategi, fee spot, slippage, trailing stop, dan Protection Guards.
              </p>
            </div>
          </div>
          {result && (
            <span className="text-xs font-mono-num text-[#94A3B8]">
              Sumber: {result.dataSource === 'BINANCE_HISTORICAL' ? 'Binance REST Klines' : 'Cache Lokal'} · {result.candleCount} candle
            </span>
          )}
        </div>

        <form onSubmit={handleRunBacktest} className="p-4 border-b border-[#1E2634] space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
            <label className="space-y-1">
              <span className="text-[#8B949E]">Pasangan USDT</span>
              <select
                value={symbol}
                onChange={(e) => setSymbol(e.target.value)}
                className="w-full px-3 py-2 rounded bg-[#0B0E14] border border-[#232C3B] text-[#E6EDF3] font-mono-num focus:outline-none focus:border-[#F0B90B]"
              >
                {config.symbols.map((sym) => (
                  <option key={sym} value={sym}>
                    {sym}
                  </option>
                ))}
              </select>
            </label>

            <label className="space-y-1">
              <span className="text-[#8B949E]">Preset Strategi</span>
              <select
                value={preset}
                onChange={(e) => setPreset(e.target.value as StrategyPreset)}
                className="w-full px-3 py-2 rounded bg-[#0B0E14] border border-[#232C3B] text-[#E6EDF3] focus:outline-none focus:border-[#F0B90B]"
              >
                {PRESET_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="space-y-1">
              <span className="text-[#8B949E]">Timeframe</span>
              <select
                value={interval}
                onChange={(e) => setInterval(e.target.value as BacktestInterval)}
                className="w-full px-3 py-2 rounded bg-[#0B0E14] border border-[#232C3B] text-[#E6EDF3] font-mono-num focus:outline-none focus:border-[#F0B90B]"
              >
                <option value="1m">1m</option>
                <option value="5m">5m</option>
                <option value="15m">15m</option>
                <option value="1h">1h</option>
              </select>
            </label>

            <label className="space-y-1">
              <span className="text-[#8B949E]">Jumlah Candle</span>
              <select
                value={limit}
                onChange={(e) => setLimit(Number(e.target.value))}
                className="w-full px-3 py-2 rounded bg-[#0B0E14] border border-[#232C3B] text-[#E6EDF3] font-mono-num focus:outline-none focus:border-[#F0B90B]"
              >
                <option value={120}>120 bar</option>
                <option value={240}>240 bar</option>
                <option value={500}>500 bar</option>
              </select>
            </label>

            <label className="space-y-1">
              <span className="text-[#8B949E]">Take-Profit (%)</span>
              <input
                type="number"
                step="0.1"
                value={takeProfitPct}
                onChange={(e) => setTakeProfitPct(Number(e.target.value))}
                className="w-full px-3 py-2 rounded bg-[#0B0E14] border border-[#232C3B] text-[#E6EDF3] font-mono-num focus:outline-none focus:border-[#F0B90B]"
              />
            </label>

            <label className="space-y-1">
              <span className="text-[#8B949E]">Trailing Stop-Loss (%)</span>
              <input
                type="number"
                step="0.1"
                value={trailingStopPct}
                onChange={(e) => setTrailingStopPct(Number(e.target.value))}
                className="w-full px-3 py-2 rounded bg-[#0B0E14] border border-[#232C3B] text-[#E6EDF3] font-mono-num focus:outline-none focus:border-[#F0B90B]"
              />
            </label>

            <label className="space-y-1">
              <span className="text-[#8B949E]">Ambang Breakout (%)</span>
              <input
                type="number"
                step="0.1"
                value={gainThresholdPct}
                onChange={(e) => setGainThresholdPct(Number(e.target.value))}
                className="w-full px-3 py-2 rounded bg-[#0B0E14] border border-[#232C3B] text-[#E6EDF3] font-mono-num focus:outline-none focus:border-[#F0B90B]"
              />
            </label>

            <label className="space-y-1">
              <span className="text-[#8B949E]">Simulasi Slippage (bps)</span>
              <input
                type="number"
                step="1"
                min={0}
                max={200}
                value={slippageBps}
                onChange={(e) => setSlippageBps(Number(e.target.value))}
                className="w-full px-3 py-2 rounded bg-[#0B0E14] border border-[#232C3B] text-[#E6EDF3] font-mono-num focus:outline-none focus:border-[#F0B90B]"
              />
            </label>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <label className="inline-flex items-center gap-2 text-xs text-[#CBD5E1] cursor-pointer">
                <input
                  type="checkbox"
                  checked={enableProtections}
                  onChange={(e) => setEnableProtections(e.target.checked)}
                  className="rounded border-[#232C3B] bg-[#0B0E14] accent-[#F0B90B]"
                />
                <span>Aktifkan Protection Guards dalam simulasi</span>
              </label>
              <span className="text-[11px] font-mono-num text-[#64748B]">
                TradePolicy sinkron live: BE Lock{' '}
                {config.breakevenLockEnabled
                  ? `+${config.breakevenTriggerPct}%→+${config.breakevenOffsetPct}%`
                  : 'OFF'}{' '}
                · Time-Stop {config.maxHoldMinutes > 0 ? `${config.maxHoldMinutes}m` : 'OFF'}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {result && result.trades.length > 0 && (
                <button
                  type="button"
                  onClick={handleDownloadBacktestCsv}
                  className="px-3 py-1.5 text-xs font-medium rounded border border-[#232C3B] text-[#CBD5E1] hover:border-[#F0B90B] hover:text-[#F0B90B] inline-flex items-center gap-1.5"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Ekspor CSV Simulasi</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => void handleComparePresets()}
                disabled={comparing || running}
                className="px-3 py-1.5 text-xs font-medium rounded border border-[#232C3B] text-[#CBD5E1] hover:border-[#F0B90B] hover:text-[#F0B90B] disabled:opacity-60 inline-flex items-center gap-1.5"
              >
                <Layers className="w-3.5 h-3.5" />
                <span>{comparing ? 'Membandingkan...' : 'Bandingkan 3 Preset'}</span>
              </button>
              <button
                type="submit"
                disabled={running || comparing}
                className="px-4 py-1.5 text-xs font-semibold rounded bg-[#F0B90B] text-[#0B0E14] hover:bg-[#F7C938] disabled:opacity-60 inline-flex items-center gap-1.5"
              >
                <Play className="w-3.5 h-3.5" />
                <span>{running ? 'Menjalankan Simulasi...' : 'Jalankan Backtest'}</span>
              </button>
            </div>
          </div>

          {errorMsg && <p className="text-xs text-[#FCA5A5]">{errorMsg}</p>}
        </form>

        {/* Backtest Results */}
        <div className="p-4 space-y-4">
          {result ? (
            <>
              <div className="bg-[#0B0E14] border border-[#1E2634] rounded-md grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-[#1E2634]">
                <div className="p-3">
                  <p className="text-[11px] text-[#8B949E]">Return Total</p>
                  <p
                    className={`text-lg font-semibold font-mono-num mt-0.5 ${
                      result.totalReturnPct >= 0 ? 'text-[#4ADE80]' : 'text-[#F87171]'
                    }`}
                  >
                    {result.totalReturnPct >= 0 ? '+' : ''}
                    {result.totalReturnPct.toFixed(2)}%
                  </p>
                  <p className="text-[11px] font-mono-num text-[#64748B]">
                    Ekuitas akhir {result.finalEquityUsdt.toFixed(2)} USDT
                  </p>
                </div>

                <div className="p-3">
                  <p className="text-[11px] text-[#8B949E]">Win Rate</p>
                  <p className="text-lg font-semibold font-mono-num text-[#E6EDF3] mt-0.5">
                    {result.performance.winRatePct.toFixed(1)}%
                  </p>
                  <p className="text-[11px] font-mono-num text-[#64748B]">
                    {result.performance.wins}W / {result.performance.losses}L ({result.trades.length} trade)
                  </p>
                </div>

                <div className="p-3">
                  <p className="text-[11px] text-[#8B949E]">Profit Factor</p>
                  <p className="text-lg font-semibold font-mono-num text-[#E6EDF3] mt-0.5">
                    {result.performance.profitFactor !== null
                      ? result.performance.profitFactor.toFixed(2)
                      : 'N/A'}
                  </p>
                  <p className="text-[11px] font-mono-num text-[#64748B]">
                    Expectancy {result.performance.expectancyUsdt >= 0 ? '+' : ''}
                    {result.performance.expectancyUsdt.toFixed(2)} USDT
                  </p>
                </div>

                <div className="p-3">
                  <p className="text-[11px] text-[#8B949E]">Max Drawdown & Proteksi</p>
                  <p className="text-lg font-semibold font-mono-num text-[#F59E0B] mt-0.5">
                    {result.performance.maxDrawdownPct.toFixed(2)}%
                  </p>
                  <p className="text-[11px] font-mono-num text-[#64748B]">
                    {result.protectionTriggers} lock dipicu · Fee {result.performance.totalFeesUsdt.toFixed(2)} USDT
                  </p>
                </div>
              </div>

              <EquityCurveSvg
                points={result.performance.equityCurve}
                initialEquity={result.initialCapitalUsdt}
                candleCount={result.candleCount}
              />

              {result.trades.length > 0 ? (
                <div className="overflow-x-auto border border-[#1E2634] rounded">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="text-[#8B949E] border-b border-[#1E2634] bg-[#0B0E14] text-left">
                        <th className="py-2 px-3 font-medium">#</th>
                        <th className="py-2 px-3 font-medium">Waktu Exit</th>
                        <th className="py-2 px-3 font-medium text-right">Entry</th>
                        <th className="py-2 px-3 font-medium text-right">Exit</th>
                        <th className="py-2 px-3 font-medium text-right">PnL Bersih</th>
                        <th className="py-2 px-3 font-medium">Alasan Exit</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#1E2634]/70 font-mono-num">
                      {result.trades.slice(-12).reverse().map((tr) => (
                        <tr key={tr.id}>
                          <td className="py-2 px-3 text-[#64748B]">{tr.id}</td>
                          <td className="py-2 px-3 text-[#94A3B8]">
                            {new Date(tr.exitTime).toLocaleString('id-ID', {
                              day: '2-digit',
                              month: 'short',
                              hour: '2-digit',
                              minute: '2-digit',
                            })}
                          </td>
                          <td className="py-2 px-3 text-right text-[#E6EDF3]">{tr.entryPrice}</td>
                          <td className="py-2 px-3 text-right text-[#E6EDF3]">{tr.exitPrice}</td>
                          <td
                            className={`py-2 px-3 text-right font-semibold ${
                              tr.pnlUsdt >= 0 ? 'text-[#4ADE80]' : 'text-[#F87171]'
                            }`}
                          >
                            {tr.pnlUsdt >= 0 ? '+' : ''}
                            {tr.pnlUsdt.toFixed(2)} ({tr.pnlPct >= 0 ? '+' : ''}
                            {tr.pnlPct.toFixed(2)}%)
                          </td>
                          <td className="py-2 px-3 text-[#94A3B8] font-sans">{tr.exitReason}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="text-xs text-[#8B949E]">
                  Tidak ada sinyal entry yang terpicu pada rentang candle dan parameter ini. Coba turunkan ambang breakout atau ganti ke preset EMA 9/21 + MACD.
                </p>
              )}
            </>
          ) : !comparison ? (
            <div className="text-xs text-[#8B949E] py-4 text-center">
              Pilih pasangan USDT, timeframe, dan preset strategi lalu klik <strong className="text-[#E6EDF3]">Jalankan Backtest</strong> atau <strong className="text-[#E6EDF3]">Bandingkan 3 Preset</strong> untuk menguji performa pada candle historis Binance.
            </div>
          ) : null}

          {comparison && (
            <div className="border border-[#1E2634] rounded overflow-hidden">
              <div className="px-3 py-2 bg-[#0B0E14] border-b border-[#1E2634] flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-semibold text-[#E6EDF3]">
                  Perbandingan 3 Preset — {comparison.symbol} ({comparison.interval}, {comparison.candleCount} candle)
                </span>
                <span className="font-mono-num text-[#F0B90B]">
                  Terbaik: {comparison.bestPreset}
                </span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-[#8B949E] border-b border-[#1E2634] bg-[#0E131C] text-left">
                      <th className="py-2 px-3 font-medium">Preset Strategi</th>
                      <th className="py-2 px-3 font-medium text-right">Return</th>
                      <th className="py-2 px-3 font-medium text-right">Trade</th>
                      <th className="py-2 px-3 font-medium text-right">Win Rate</th>
                      <th className="py-2 px-3 font-medium text-right">Profit Factor</th>
                      <th className="py-2 px-3 font-medium text-right">Max DD</th>
                      <th className="py-2 px-3 font-medium text-right">Pilih</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#1E2634]/70 font-mono-num">
                    {comparison.rows.map((row) => (
                      <tr key={row.preset} className={row.preset === comparison.bestPreset ? 'bg-[#192231]/50' : ''}>
                        <td className="py-2 px-3 font-sans text-[#E6EDF3] font-medium">
                          {row.preset}
                        </td>
                        <td
                          className={`py-2 px-3 text-right font-semibold ${
                            row.totalReturnPct >= 0 ? 'text-[#4ADE80]' : 'text-[#F87171]'
                          }`}
                        >
                          {row.totalReturnPct >= 0 ? '+' : ''}
                          {row.totalReturnPct.toFixed(2)}%
                        </td>
                        <td className="py-2 px-3 text-right text-[#CBD5E1]">{row.trades}</td>
                        <td className="py-2 px-3 text-right text-[#CBD5E1]">{row.winRatePct.toFixed(1)}%</td>
                        <td className="py-2 px-3 text-right text-[#CBD5E1]">
                          {row.profitFactor !== null ? row.profitFactor.toFixed(2) : 'N/A'}
                        </td>
                        <td className="py-2 px-3 text-right text-[#F59E0B]">{row.maxDrawdownPct.toFixed(2)}%</td>
                        <td className="py-2 px-3 text-right font-sans">
                          <button
                            type="button"
                            onClick={() => setPreset(row.preset)}
                            className="px-2 py-1 text-[11px] rounded border border-[#232C3B] text-[#CBD5E1] hover:border-[#F0B90B] hover:text-[#F0B90B]"
                          >
                            Gunakan
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      </section>

      {/* Section 2: Live Performance Analytics & Exchange Reconciliation */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <section className="lg:col-span-7 bg-[#131822] border border-[#1E2634] rounded-lg overflow-hidden">
          <div className="px-4 py-3 border-b border-[#1E2634] flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-[#E6EDF3]">
                Analitik Performa Live (SQLite)
              </h2>
              <p className="text-xs text-[#8B949E]">
                Ringkasan statistik eksekusi real-time & breakdown per pasangan USDT.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <a
                href="/metrics"
                target="_blank"
                rel="noreferrer"
                className="px-2.5 py-1 text-xs font-mono-num rounded border border-[#232C3B] text-[#94A3B8] hover:border-[#F0B90B] hover:text-[#F0B90B] whitespace-nowrap"
              >
                /metrics
              </a>
              <a
                href="/api/v1/trades/export.csv"
                className="px-2.5 py-1 text-xs rounded border border-[#232C3B] text-[#CBD5E1] hover:border-[#F0B90B] hover:text-[#F0B90B] inline-flex items-center gap-1.5 whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Audit CSV</span>
              </a>
            </div>
          </div>

          <div className="p-4 space-y-4">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
              <div className="bg-[#0B0E14] border border-[#1E2634] rounded p-3">
                <p className="text-[#8B949E]">Win Rate</p>
                <p className="text-base font-semibold font-mono-num text-[#E6EDF3] mt-1">
                  {analytics.winRatePct.toFixed(1)}%
                </p>
                <p className="text-[11px] font-mono-num text-[#64748B]">
                  {analytics.wins}W / {analytics.losses}L · {analytics.closedTrades} logis
                  {typeof analytics.rawExitLegs === 'number' && analytics.rawExitLegs > analytics.closedTrades
                    ? ` (${analytics.rawExitLegs} leg)`
                    : ''}
                </p>
              </div>
              <div className="bg-[#0B0E14] border border-[#1E2634] rounded p-3">
                <p className="text-[#8B949E]">Profit Factor</p>
                <p className="text-base font-semibold font-mono-num text-[#E6EDF3] mt-1">
                  {analytics.profitFactor !== null ? analytics.profitFactor.toFixed(2) : 'N/A'}
                </p>
                <p className="text-[11px] font-mono-num text-[#64748B] whitespace-nowrap">
                  Streak rugi: {analytics.maxConsecutiveLosses}
                </p>
              </div>
              <div className="bg-[#0B0E14] border border-[#1E2634] rounded p-3">
                <p className="text-[#8B949E]">Expectancy / Trade</p>
                <p
                  className={`text-base font-semibold font-mono-num mt-1 ${
                    analytics.expectancyUsdt >= 0 ? 'text-[#4ADE80]' : 'text-[#F87171]'
                  }`}
                >
                  {analytics.expectancyUsdt >= 0 ? '+' : ''}
                  {analytics.expectancyUsdt.toFixed(2)}
                </p>
                <p className="text-[11px] font-mono-num text-[#64748B]">USDT bersih</p>
              </div>
              <div className="bg-[#0B0E14] border border-[#1E2634] rounded p-3">
                <p className="text-[#8B949E]">Max Drawdown</p>
                <p className="text-base font-semibold font-mono-num text-[#F59E0B] mt-1">
                  {analytics.maxDrawdownPct.toFixed(2)}%
                </p>
                <p className="text-[11px] font-mono-num text-[#64748B]">
                  -{analytics.maxDrawdownUsdt.toFixed(2)} USDT
                </p>
              </div>
            </div>

            {analytics.bySymbol.length > 0 ? (
              <div className="overflow-x-auto border border-[#1E2634] rounded">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-[#8B949E] border-b border-[#1E2634] bg-[#0B0E14] text-left">
                      <th className="py-2 px-3 font-medium">Pair</th>
                      <th className="py-2 px-3 font-medium text-right">Trade</th>
                      <th className="py-2 px-3 font-medium text-right">Win Rate</th>
                      <th className="py-2 px-3 font-medium text-right">Fee (USDT)</th>
                      <th className="py-2 px-3 font-medium text-right">Net PnL</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#1E2634]/70 font-mono-num">
                    {analytics.bySymbol.map((row) => (
                      <tr key={row.symbol}>
                        <td className="py-2 px-3 font-semibold text-[#E6EDF3]">{row.symbol}</td>
                        <td className="py-2 px-3 text-right text-[#CBD5E1]">{row.trades}</td>
                        <td className="py-2 px-3 text-right text-[#CBD5E1]">{row.winRatePct.toFixed(1)}%</td>
                        <td className="py-2 px-3 text-right text-[#94A3B8]">{row.feesUsdt.toFixed(4)}</td>
                        <td
                          className={`py-2 px-3 text-right font-semibold ${
                            row.netPnlUsdt >= 0 ? 'text-[#4ADE80]' : 'text-[#F87171]'
                          }`}
                        >
                          {row.netPnlUsdt >= 0 ? '+' : ''}
                          {row.netPnlUsdt.toFixed(2)} USDT
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="text-xs text-[#64748B]">
                Belum ada transaksi tertutup di SQLite. Jalankan “Uji Beli” pada Terminal Trading lalu tutup posisi untuk melihat statistik live.
              </p>
            )}
          </div>
        </section>

        {/* Exchange Reconciliation & Startup Orphan Sync */}
        <section className="lg:col-span-5 bg-[#131822] border border-[#1E2634] rounded-lg overflow-hidden">
          <div className="px-4 py-3 border-b border-[#1E2634] flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-[#E6EDF3]">
                Rekonsiliasi Exchange & Orphan Sync
              </h2>
              <p className="text-xs text-[#8B949E]">
                Sinkronisasi order lokal vs Binance (openOrders &amp; myTrades).
              </p>
            </div>
            <button
              type="button"
              onClick={() => void handleRunReconcile()}
              disabled={reconciling}
              className="px-3 py-1.5 text-xs font-medium rounded border border-[#232C3B] text-[#CBD5E1] hover:border-[#F0B90B] hover:text-[#F0B90B] disabled:opacity-50 inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${reconciling ? 'animate-spin' : ''}`} />
              <span>{reconciling ? 'Memeriksa...' : 'Rekonsiliasi'}</span>
            </button>
          </div>

          <div className="p-4 space-y-3 text-xs">
            {lastReconciliation ? (
              <>
                <div className="flex items-center justify-between bg-[#0B0E14] border border-[#1E2634] rounded px-3 py-2">
                  <span className="text-[#8B949E]">Status Terakhir</span>
                  <span
                    className={`font-mono-num font-semibold ${
                      lastReconciliation.status === 'CLEAN'
                        ? 'text-[#4ADE80]'
                        : lastReconciliation.status === 'DRIFT_RESOLVED'
                          ? 'text-[#F0B90B]'
                          : 'text-[#F87171]'
                    }`}
                  >
                    {lastReconciliation.status} · {lastReconciliation.mode}
                  </span>
                </div>

                <dl className="grid grid-cols-2 gap-2 font-mono-num">
                  <div className="bg-[#0B0E14] border border-[#1E2634] rounded p-2.5">
                    <dt className="text-[11px] text-[#8B949E] font-sans">Pair Diperiksa</dt>
                    <dd className="text-sm font-semibold text-[#E6EDF3] mt-0.5">
                      {lastReconciliation.checkedSymbols}
                    </dd>
                  </div>
                  <div className="bg-[#0B0E14] border border-[#1E2634] rounded p-2.5">
                    <dt className="text-[11px] text-[#8B949E] font-sans">Stale Dibersihkan</dt>
                    <dd className="text-sm font-semibold text-[#E6EDF3] mt-0.5">
                      {lastReconciliation.prunedStaleOrders}
                    </dd>
                  </div>
                  <div className="bg-[#0B0E14] border border-[#1E2634] rounded p-2.5">
                    <dt className="text-[11px] text-[#8B949E] font-sans">Open Order Lokal</dt>
                    <dd className="text-sm font-semibold text-[#E6EDF3] mt-0.5">
                      {lastReconciliation.localTrackedOrders}
                    </dd>
                  </div>
                  <div className="bg-[#0B0E14] border border-[#1E2634] rounded p-2.5">
                    <dt className="text-[11px] text-[#8B949E] font-sans">Trade Tersinkron</dt>
                    <dd className="text-sm font-semibold text-[#E6EDF3] mt-0.5">
                      {lastReconciliation.syncedTrades}
                    </dd>
                  </div>
                </dl>

                <p className="text-[11px] text-[#64748B] font-mono-num">
                  Dipicu oleh {lastReconciliation.initiator} ·{' '}
                  {new Date(lastReconciliation.timestamp).toLocaleTimeString('id-ID')}
                </p>

                {lastReconciliation.driftWarnings.length > 0 && (
                  <div className="bg-[#261417]/60 border border-[#DC2626]/30 rounded p-2.5 space-y-1 text-[11px] text-[#FCA5A5]">
                    {lastReconciliation.driftWarnings.map((w, idx) => (
                      <p key={idx}>• {w}</p>
                    ))}
                  </div>
                )}
              </>
            ) : (
              <p className="text-[#8B949E]">Belum ada laporan rekonsiliasi.</p>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
