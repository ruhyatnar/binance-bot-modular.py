import { useState, type FormEvent } from 'react';
import { Activity, FileDiff, FlaskConical, KeyRound } from 'lucide-react';
import type {
  ApiErrorEnvelope,
  ConfigDriftReport,
  OrderDryRunReport,
  SignedProbeReport,
} from '../types/trading';

interface PreFlightProbesPanelProps {
  symbols: string[];
  selectedSymbol: string;
  defaultQuoteUsdt: number;
  defaultTakeProfitPct: number;
}

function statusTextClass(status: string): string {
  switch (status) {
    case 'PASS':
    case 'READY':
    case 'IN_SYNC':
      return 'text-[#4ADE80]';
    case 'FAIL':
    case 'DRIFT':
    case 'MISSING_EXAMPLE':
      return 'text-[#F87171]';
    case 'WARN':
    case 'PAPER_OFFLINE':
    case 'NO_LIVE_FILE':
      return 'text-[#F0B90B]';
    default:
      return 'text-[#94A3B8]';
  }
}

export function PreFlightProbesPanel({
  symbols,
  selectedSymbol,
  defaultQuoteUsdt,
  defaultTakeProfitPct,
}: PreFlightProbesPanelProps) {
  const [signedReport, setSignedReport] = useState<SignedProbeReport | null>(null);
  const [signedLoading, setSignedLoading] = useState(false);

  const [dryRunSymbol, setDryRunSymbol] = useState<string>(selectedSymbol || symbols[0] || 'BTCUSDT');
  const [dryRunQuote, setDryRunQuote] = useState<string>(String(defaultQuoteUsdt || 150));
  const [dryRunTpPct, setDryRunTpPct] = useState<string>(String(defaultTakeProfitPct || 4.5));
  const [dryRunReport, setDryRunReport] = useState<OrderDryRunReport | null>(null);
  const [dryRunLoading, setDryRunLoading] = useState(false);

  const [driftReport, setDriftReport] = useState<ConfigDriftReport | null>(null);
  const [driftLoading, setDriftLoading] = useState(false);

  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleRunSignedProbe = async () => {
    setSignedLoading(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/v1/ops/preflight/signed-probe', { method: 'POST' });
      const data = await res.json();
      if (!res.ok) {
        const env = data as Partial<ApiErrorEnvelope>;
        setErrorMsg(env.error?.message ?? 'Signed probe gagal dijalankan.');
        return;
      }
      setSignedReport(data as SignedProbeReport);
    } catch {
      setErrorMsg('Gagal menghubungi server untuk signed credential probe.');
    } finally {
      setSignedLoading(false);
    }
  };

  const handleRunOrderDryRun = async (e: FormEvent) => {
    e.preventDefault();
    const quoteVal = Number(dryRunQuote);
    const tpVal = Number(dryRunTpPct);
    if (!Number.isFinite(quoteVal) || quoteVal <= 0) {
      setErrorMsg('Notional Order Dry-Run harus angka positif (> 0 USDT).');
      return;
    }
    if (!Number.isFinite(tpVal) || tpVal <= 0 || tpVal > 100) {
      setErrorMsg('Target Take-Profit (%) Dry-Run harus antara 0.1 hingga 100%.');
      return;
    }
    setDryRunLoading(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/v1/ops/preflight/order-dry-run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbol: dryRunSymbol,
          quoteOrderUsdt: quoteVal,
          takeProfitPct: tpVal,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        const env = data as Partial<ApiErrorEnvelope>;
        setErrorMsg(env.error?.message ?? 'Order dry-run probe gagal dijalankan.');
        return;
      }
      setDryRunReport(data as OrderDryRunReport);
    } catch {
      setErrorMsg('Gagal menghubungi server untuk order dry-run probe.');
    } finally {
      setDryRunLoading(false);
    }
  };

  const handleRunConfigDrift = async () => {
    setDriftLoading(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/v1/ops/preflight/config-drift');
      const data = await res.json();
      if (!res.ok) {
        const env = data as Partial<ApiErrorEnvelope>;
        setErrorMsg(env.error?.message ?? 'Audit config drift gagal dijalankan.');
        return;
      }
      setDriftReport(data as ConfigDriftReport);
    } catch {
      setErrorMsg('Gagal menghubungi server untuk audit config drift.');
    } finally {
      setDriftLoading(false);
    }
  };

  return (
    <section
      aria-label="Pre-Flight Go-Live Probes dan Audit Config Drift"
      className="bg-[#131822] border border-[#1E2634] rounded-lg overflow-hidden"
    >
      <div className="px-5 py-3.5 border-b border-[#1E2634] flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <Activity className="w-4 h-4 text-[#F0B90B] shrink-0" />
          <div>
            <h3 className="text-sm font-semibold text-[#E6EDF3]">
              Pre-Flight Go-Live Probes &amp; Audit Config Drift
            </h3>
            <p className="text-xs text-[#8B949E] mt-0.5">
              Verifikasi read-only sebelum live: kredensial &amp; clock offset (-1021), kuantisasi order dry-run (0 order dikirim), serta drift template konfigurasi.
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={signedLoading}
            onClick={() => void handleRunSignedProbe()}
            className="px-3 py-1.5 text-xs font-medium rounded border border-[#232C3B] text-[#E6EDF3] hover:border-[#F0B90B] hover:text-[#F0B90B] transition-colors inline-flex items-center gap-1.5 whitespace-nowrap disabled:opacity-50"
          >
            <KeyRound className="w-3.5 h-3.5" />
            {signedLoading ? 'Menguji Kredensial...' : 'Jalankan Signed Probe'}
          </button>
          <button
            type="button"
            disabled={driftLoading}
            onClick={() => void handleRunConfigDrift()}
            className="px-3 py-1.5 text-xs font-medium rounded border border-[#232C3B] text-[#E6EDF3] hover:border-[#F0B90B] hover:text-[#F0B90B] transition-colors inline-flex items-center gap-1.5 whitespace-nowrap disabled:opacity-50"
          >
            <FileDiff className="w-3.5 h-3.5" />
            {driftLoading ? 'Memeriksa Drift...' : 'Cek Config Drift'}
          </button>
        </div>
      </div>

      <div className="p-5 space-y-5">
        {errorMsg && (
          <div
            role="alert"
            className="px-3.5 py-2.5 rounded bg-[#261417] border border-[#DC2626]/40 text-xs text-[#FCA5A5]"
          >
            {errorMsg}
          </div>
        )}

        {/* Order Dry-Run Controls */}
        <form
          onSubmit={handleRunOrderDryRun}
          className="bg-[#0B0E14] border border-[#1E2634] rounded p-4 flex flex-wrap items-end gap-3 text-xs"
        >
          <label className="space-y-1 min-w-[130px]">
            <span className="text-[#8B949E] block">Pair Dry-Run</span>
            <select
              value={dryRunSymbol}
              onChange={(e) => setDryRunSymbol(e.target.value)}
              className="w-full px-3 py-1.5 rounded bg-[#131822] border border-[#232C3B] text-[#E6EDF3] font-mono-num focus:outline-none focus:border-[#F0B90B]"
            >
              {(symbols.length > 0 ? symbols : ['BTCUSDT', 'ETHUSDT', 'SOLUSDT']).map((sym) => (
                <option key={sym} value={sym}>
                  {sym}
                </option>
              ))}
            </select>
          </label>

          <label className="space-y-1 w-[140px]">
            <span className="text-[#8B949E] block">Notional (USDT)</span>
            <input
              type="number"
              step="1"
              min="1"
              value={dryRunQuote}
              onChange={(e) => setDryRunQuote(e.target.value)}
              className="w-full px-3 py-1.5 rounded bg-[#131822] border border-[#232C3B] text-[#E6EDF3] font-mono-num focus:outline-none focus:border-[#F0B90B]"
            />
          </label>

          <label className="space-y-1 w-[130px]">
            <span className="text-[#8B949E] block">Target TP (%)</span>
            <input
              type="number"
              step="0.1"
              min="0.1"
              max="100"
              value={dryRunTpPct}
              onChange={(e) => setDryRunTpPct(e.target.value)}
              className="w-full px-3 py-1.5 rounded bg-[#131822] border border-[#232C3B] text-[#E6EDF3] font-mono-num focus:outline-none focus:border-[#F0B90B]"
            />
          </label>

          <button
            type="submit"
            disabled={dryRunLoading}
            className="px-3.5 py-1.5 text-xs font-semibold rounded bg-[#F0B90B] text-[#0B0E14] hover:bg-[#F7C938] transition-colors inline-flex items-center gap-1.5 whitespace-nowrap disabled:opacity-50"
          >
            <FlaskConical className="w-3.5 h-3.5" />
            {dryRunLoading ? 'Memvalidasi...' : 'Jalankan Order Dry-Run'}
          </button>

          <span className="text-[11px] text-[#64748B] ml-auto font-mono-num">
            Stub transport · 0 order dikirim ke Binance
          </span>
        </form>

        {/* Signed Probe Result */}
        {signedReport && (
          <div className="bg-[#0B0E14] border border-[#1E2634] rounded overflow-hidden">
            <div className="px-3.5 py-2.5 border-b border-[#1E2634] flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-[#E6EDF3]">
                Hasil Signed Credential &amp; Clock-Offset Probe ({signedReport.mode})
              </span>
              <span className={`font-mono-num font-semibold ${statusTextClass(signedReport.verdict)}`}>
                {signedReport.verdict}
                {signedReport.clockOffsetMs !== null
                  ? ` · Offset ${signedReport.clockOffsetMs >= 0 ? '+' : ''}${signedReport.clockOffsetMs} ms`
                  : ''}
                {' · '}0 Order Dikirim
              </span>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-[#1E2634]">
              {signedReport.steps.map((step) => (
                <div key={step.id} className="p-3.5 border-b border-[#1E2634] last:border-b-0 space-y-1">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-medium text-[#E6EDF3]">{step.label}</span>
                    <span className={`font-mono-num font-semibold ${statusTextClass(step.status)}`}>
                      {step.status}
                    </span>
                  </div>
                  <p className="text-[11px] text-[#8B949E] leading-relaxed">{step.detail}</p>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Order Dry-Run Result */}
        {dryRunReport && (
          <div className="bg-[#0B0E14] border border-[#1E2634] rounded overflow-hidden">
            <div className="px-3.5 py-2.5 border-b border-[#1E2634] flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-[#E6EDF3]">
                Hasil Order Dry-Run — {dryRunReport.symbol} @ {dryRunReport.referencePrice}
              </span>
              <span className={`font-mono-num font-semibold ${dryRunReport.allValid ? 'text-[#4ADE80]' : 'text-[#F87171]'}`}>
                {dryRunReport.allValid ? '4/4 LEG VALID' : 'ADA LEG GAGAL'} · tick {dryRunReport.filter.tickSize} · step {dryRunReport.filter.stepSize} · minNotional {dryRunReport.filter.minNotional} USDT
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-[#8B949E] border-b border-[#1E2634] bg-[#10141D] text-left">
                    <th className="py-2 px-3 font-medium">Leg Order</th>
                    <th className="py-2 px-3 font-medium">Client Order ID</th>
                    <th className="py-2 px-3 font-medium">Detail Kuantisasi &amp; Filter</th>
                    <th className="py-2 px-3 font-medium text-right">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#1E2634]/70 font-mono-num">
                  {dryRunReport.legs.map((leg) => (
                    <tr key={leg.leg}>
                      <td className="py-2 px-3 text-[#E6EDF3] font-semibold whitespace-nowrap">{leg.leg}</td>
                      <td className="py-2 px-3 text-[#94A3B8] whitespace-nowrap">{leg.clientOrderId}</td>
                      <td className="py-2 px-3 text-[#CBD5E1] font-sans">{leg.detail}</td>
                      <td className={`py-2 px-3 text-right font-semibold whitespace-nowrap ${leg.ok ? 'text-[#4ADE80]' : 'text-[#F87171]'}`}>
                        {leg.ok ? 'PASS' : 'FAIL'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* Config Drift Audit Result */}
        {driftReport && (
          <div className="bg-[#0B0E14] border border-[#1E2634] rounded overflow-hidden">
            <div className="px-3.5 py-2.5 border-b border-[#1E2634] flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-[#E6EDF3]">
                Hasil Audit Config Drift (.env &amp; creds.yaml · Secret Otomatis Diredaksi)
              </span>
              <span className={`font-mono-num font-semibold ${statusTextClass(driftReport.status)}`}>
                {driftReport.status}
              </span>
            </div>
            <div className="divide-y divide-[#1E2634]">
              {driftReport.files.map((file) => (
                <div key={file.livePath} className="p-3.5 space-y-2 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-[#E6EDF3]">
                      {file.name}{' '}
                      <span className="font-mono-num text-[11px] text-[#64748B]">
                        ({file.livePath} ↔ {file.examplePath})
                      </span>
                    </span>
                    <span className={`font-mono-num font-semibold ${statusTextClass(file.status)}`}>
                      {file.status}
                    </span>
                  </div>
                  <p className="text-[11px] text-[#8B949E]">{file.summary}</p>
                  {file.missingInExample.length > 0 && (
                    <p className="text-[11px] font-mono-num text-[#F87171]">
                      Belum ada di template: {file.missingInExample.join(', ')}
                    </p>
                  )}
                  {file.status === 'DRIFT' && file.missingInLive.length > 0 && (
                    <p className="text-[11px] font-mono-num text-[#F0B90B]">
                      Belum ada di file aktif: {file.missingInLive.join(', ')}
                    </p>
                  )}
                  {file.valueDiffs.length > 0 && (
                    <div className="text-[11px] font-mono-num text-[#94A3B8] space-y-0.5">
                      {file.valueDiffs.slice(0, 6).map((d) => (
                        <div key={d.key}>
                          {d.key}: aktif=&ldquo;{d.liveValue}&rdquo; vs template=&ldquo;{d.exampleValue}&rdquo;
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
