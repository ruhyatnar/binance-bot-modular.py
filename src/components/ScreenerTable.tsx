import type { CandlePoint, MarketRegime, StrategyPreset, SymbolTicker } from '../types/trading';
import { buildSparklineGeometry } from '../utils/sparkline';

interface ScreenerTableProps {
  tickers: SymbolTicker[];
  candlesBySymbol: Record<string, CandlePoint[]>;
  selectedSymbol: string;
  strategyPreset: StrategyPreset;
  gainThresholdPct: number;
  maxPortfolioCorrelation?: number;
  authenticated: boolean;
  onSelectSymbol: (symbol: string) => void;
  onSimulateSignal: (symbol: string) => void;
}

function formatPrice(symbol: string, value: number): string {
  if (symbol === 'XRPUSDT') return value.toFixed(4);
  return value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function renderRegimeLabel(regime?: MarketRegime): { text: string; cls: string; title: string } {
  switch (regime) {
    case 'TRENDING_UP':
      return { text: 'TREND ↑', cls: 'text-[#4ADE80]', title: 'Market Regime: Trending Naik (ADX >= 22, EMA9 >= EMA21)' };
    case 'TRENDING_DOWN':
      return { text: 'TREND ↓', cls: 'text-[#F87171]', title: 'Market Regime: Trending Turun (ADX >= 22, EMA9 < EMA21)' };
    case 'HIGH_VOLATILITY':
      return { text: 'VOLATIL', cls: 'text-[#F0B90B]', title: 'Market Regime: Volatilitas Tinggi (ATR% >= 1.8%)' };
    default:
      return { text: 'RANGE', cls: 'text-[#94A3B8]', title: 'Market Regime: Ranging / Konsolidasi' };
  }
}

function SparklineCell({
  symbol,
  candles,
  signalTriggered,
}: {
  symbol: string;
  candles: CandlePoint[];
  signalTriggered: boolean;
}) {
  const closes = candles.slice(-24).map((c) => c.close);
  const geo = buildSparklineGeometry(closes, 56, 22, 3, 1.0);
  const strokeColor =
    signalTriggered || geo.isHighVolatility
      ? '#F0B90B'
      : geo.trend === 'up'
        ? '#4ADE80'
        : geo.trend === 'down'
          ? '#F87171'
          : '#94A3B8';
  const fillId = `spark-fill-${symbol}`;
  const trendLabel =
    geo.trend === 'up' ? 'naik' : geo.trend === 'down' ? 'turun' : 'datar';

  return (
    <div className="inline-flex items-center justify-end gap-1 whitespace-nowrap">
      <svg
        width="56"
        height="22"
        viewBox="0 0 56 22"
        role="img"
        aria-label={`Sparkline 24 menit ${symbol}: ${trendLabel} ${Math.abs(geo.deltaPct).toFixed(2)}%, rentang ${geo.rangePct.toFixed(2)}%`}
        className="overflow-visible shrink-0"
      >
        <defs>
          <linearGradient id={fillId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={strokeColor} stopOpacity="0.22" />
            <stop offset="100%" stopColor={strokeColor} stopOpacity="0.0" />
          </linearGradient>
        </defs>
        <polygon points={geo.areaPoints} fill={`url(#${fillId})`} />
        <polyline
          points={geo.linePoints}
          fill="none"
          stroke={strokeColor}
          strokeWidth={geo.isHighVolatility || signalTriggered ? 1.75 : 1.35}
          strokeLinejoin="round"
          strokeLinecap="round"
        />
        <circle cx={geo.lastX} cy={geo.lastY} r="1.8" fill={strokeColor} />
      </svg>
      <span
        className={`text-[11px] font-mono-num w-9 text-right ${
          geo.isHighVolatility || signalTriggered ? 'text-[#F0B90B]' : 'text-[#64748B]'
        }`}
        title="Rentang volatilitas 24 menit"
      >
        {geo.rangePct.toFixed(2)}%
      </span>
    </div>
  );
}

export function ScreenerTable({
  tickers,
  candlesBySymbol,
  selectedSymbol,
  strategyPreset,
  gainThresholdPct,
  maxPortfolioCorrelation = 0.85,
  authenticated,
  onSelectSymbol,
  onSimulateSignal,
}: ScreenerTableProps) {
  return (
    <section className="bg-[#131822] border border-[#1E2634] rounded-lg overflow-hidden">
      <div className="px-4 py-3 border-b border-[#1E2634] flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-[#E6EDF3]">
            Pemindai Volatilitas, Regime &amp; Korelasi Pair USDT
          </h2>
          <p className="text-xs text-[#8B949E] mt-0.5">
            Preset <span className="font-mono-num text-[#CBD5E1]">{strategyPreset}</span> · Ambang +{gainThresholdPct.toFixed(1)}% · Batas korelasi r&lt;{maxPortfolioCorrelation.toFixed(2)}
          </p>
        </div>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-left border-collapse">
          <thead>
            <tr className="border-b border-[#1E2634] text-[11px] text-[#8B949E]">
              <th className="py-2.5 px-2.5 font-medium whitespace-nowrap">Pair</th>
              <th className="py-2.5 px-2 font-medium text-right whitespace-nowrap">Harga</th>
              <th className="py-2.5 px-2 font-medium text-right whitespace-nowrap">Tren 24m</th>
              <th className="py-2.5 px-2 font-medium text-right whitespace-nowrap">Mom 5m</th>
              <th className="py-2.5 px-2 font-medium text-left whitespace-nowrap">Regime</th>
              <th className="py-2.5 px-2 font-medium text-right whitespace-nowrap">Vol Z</th>
              <th className="py-2.5 px-2 font-medium text-right whitespace-nowrap">Kor.</th>
              <th className="py-2.5 px-2 font-medium text-right whitespace-nowrap">RSI-14</th>
              <th className="py-2.5 px-2 font-medium text-right whitespace-nowrap">Spread</th>
              <th className="py-2.5 px-2.5 font-medium text-right whitespace-nowrap">Aksi</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#1E2634] text-xs">
            {tickers.map((t) => {
              const isSelected = t.symbol === selectedSymbol;
              const isPos = t.change5mPct >= 0;
              const reg = renderRegimeLabel(t.regime);
              const volZ = t.volumeZScore ?? 0;
              const corr = t.portfolioCorrelation ?? 0;
              return (
                <tr
                  key={t.symbol}
                  className={`transition-colors ${
                    isSelected ? 'bg-[#1A2232]' : 'hover:bg-[#171E2B]'
                  }`}
                >
                  <td className="py-2.5 px-2.5 whitespace-nowrap text-sm">
                    <div className="inline-flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => onSelectSymbol(t.symbol)}
                        className="text-left font-medium text-[#E6EDF3] hover:text-[#F0B90B] transition-colors whitespace-nowrap"
                      >
                        {t.symbol}
                      </button>
                      {t.blacklisted && (
                        <span
                          title="Pair diblacklist di konfigurasi"
                          className="text-[10px] font-medium px-1 py-0.5 rounded bg-[#261417] text-[#FCA5A5] border border-[#DC2626]/40"
                        >
                          BL
                        </span>
                      )}
                      {!t.blacklisted && t.locked && (
                        <span
                          title={t.lockReason ?? 'Terkunci oleh Protection Guard'}
                          className="text-[10px] font-medium px-1 py-0.5 rounded bg-[#2A2112] text-[#FCD34D] border border-[#F59E0B]/40"
                        >
                          Lock
                        </span>
                      )}
                      {t.retained && (
                        <span
                          title="Dipertahankan sampai posisi aktif tertutup"
                          className="text-[10px] font-medium px-1 py-0.5 rounded bg-[#172133] text-[#93C5FD] border border-[#3B82F6]/40"
                        >
                          Hold
                        </span>
                      )}
                    </div>
                  </td>
                  <td className="py-2.5 px-2 text-right font-mono-num text-[#E6EDF3] whitespace-nowrap">
                    {formatPrice(t.symbol, t.price)}
                  </td>
                  <td className="py-2 px-2 text-right whitespace-nowrap">
                    <SparklineCell
                      symbol={t.symbol}
                      candles={candlesBySymbol[t.symbol] ?? []}
                      signalTriggered={t.signalTriggered}
                    />
                  </td>
                  <td
                    className={`py-2.5 px-2 text-right font-mono-num whitespace-nowrap ${
                      isPos ? 'text-[#4ADE80]' : 'text-[#F87171]'
                    }`}
                  >
                    {isPos ? '+' : ''}
                    {t.change5mPct.toFixed(2)}%
                  </td>
                  <td
                    className={`py-2.5 px-2 text-left font-mono-num text-[11px] font-medium whitespace-nowrap ${reg.cls}`}
                    title={reg.title}
                  >
                    {reg.text}
                  </td>
                  <td
                    className={`py-2.5 px-2 text-right font-mono-num whitespace-nowrap ${
                      volZ >= 1.5 ? 'text-[#F0B90B] font-semibold' : 'text-[#94A3B8]'
                    }`}
                    title={`Volume Z-Score 20 bar: ${volZ >= 0 ? '+' : ''}${volZ.toFixed(2)}σ (>= 1.5σ = lonjakan volume)`}
                  >
                    {volZ >= 0 ? '+' : ''}
                    {volZ.toFixed(1)}σ
                  </td>
                  <td
                    className={`py-2.5 px-2 text-right font-mono-num whitespace-nowrap ${
                      t.correlationBlocked
                        ? 'text-[#FCA5A5] font-semibold'
                        : t.correlatedWith && corr >= 0.65
                          ? 'text-[#F59E0B]'
                          : 'text-[#64748B]'
                    }`}
                    title={
                      t.correlatedWith
                        ? `Korelasi Pearson r=${corr.toFixed(2)} vs posisi aktif ${t.correlatedWith}${t.correlationBlocked ? ' (Diblokir Auto-Entry)' : ''}`
                        : 'Belum ada posisi aktif pembanding korelasi'
                    }
                  >
                    {t.correlatedWith ? `r=${corr.toFixed(2)}` : '—'}
                  </td>
                  <td
                    className={`py-2.5 px-2 text-right font-mono-num whitespace-nowrap ${
                      t.indicators.rsi14 > 75
                        ? 'text-[#F59E0B]'
                        : t.indicators.rsi14 < 30
                          ? 'text-[#4ADE80]'
                          : 'text-[#CBD5E1]'
                    }`}
                    title={`EMA9 ${t.indicators.ema9} vs EMA21 ${t.indicators.ema21} · MACD ${t.indicators.macdHistogram} · ADX ${t.indicators.adx14}`}
                  >
                    <span>{t.indicators.rsi14.toFixed(1)}</span>
                    <span
                      className={`ml-0.5 text-[10px] ${
                        t.indicators.ema9 >= t.indicators.ema21 ? 'text-[#4ADE80]' : 'text-[#F87171]'
                      }`}
                    >
                      {t.indicators.ema9 >= t.indicators.ema21 ? '▲' : '▼'}
                    </span>
                  </td>
                  <td className="py-2.5 px-2 text-right font-mono-num text-[#94A3B8] whitespace-nowrap">
                    {t.spreadBps.toFixed(1)}
                  </td>
                  <td className="py-2.5 px-2.5 text-right whitespace-nowrap">
                    <button
                      type="button"
                      onClick={() => onSimulateSignal(t.symbol)}
                      aria-label={`Uji sinyal beli ${t.symbol}`}
                      className={`px-2 py-1 text-xs font-medium rounded border transition-colors whitespace-nowrap ${
                        t.locked || t.blacklisted
                          ? 'border-[#1E2634] text-[#64748B] hover:border-[#F59E0B]/50 hover:text-[#FCD34D]'
                          : 'border-[#2A3446] text-[#E6EDF3] hover:border-[#F0B90B] hover:text-[#F0B90B]'
                      }`}
                    >
                      {t.blacklisted
                        ? 'Blacklist'
                        : t.locked
                          ? 'Terkunci'
                          : authenticated
                            ? 'Uji Beli'
                            : 'Buka & Uji'}
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
