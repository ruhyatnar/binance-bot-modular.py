import { useEffect, useState, type FormEvent } from 'react';
import { Lock, Shield, Unlock } from 'lucide-react';
import type {
  ActivePosition,
  BotConfig,
  ProtectionsSnapshot,
  TradeAuditRecord,
  TrackedOrder,
  ValidationIssue,
} from '../types/trading';

interface OrdersRiskViewProps {
  config: BotConfig;
  protections: ProtectionsSnapshot;
  dailyDrawdownPct: number;
  inFlightNotionalUsdt: number;
  binanceCredentialsConfigured: boolean;
  activePositions: ActivePosition[];
  trackedOrders: TrackedOrder[];
  tradeHistory: TradeAuditRecord[];
  serverTime: number;
  authenticated: boolean;
  onSaveConfig: (next: Partial<BotConfig>) => Promise<void>;
  onLockPair: (symbol: string, durationMinutes: number, reason: string) => Promise<void>;
  onUnlockPair: (id: string) => Promise<void>;
  onCancelOrder: (orderId: number) => Promise<void>;
  onForceSell: (symbol: string) => Promise<void>;
  onRequestUnlock: () => void;
}

interface StructuredApiError extends Error {
  issues?: ValidationIssue[];
}

export function OrdersRiskView({
  config,
  protections,
  dailyDrawdownPct,
  inFlightNotionalUsdt,
  binanceCredentialsConfigured,
  activePositions,
  trackedOrders,
  tradeHistory,
  serverTime,
  authenticated,
  onSaveConfig,
  onLockPair,
  onUnlockPair,
  onCancelOrder,
  onForceSell,
  onRequestUnlock,
}: OrdersRiskViewProps) {
  const [form, setForm] = useState<BotConfig>(config);
  const [blacklistText, setBlacklistText] = useState<string>(config.pairBlacklist.join(', '));
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [fieldIssues, setFieldIssues] = useState<ValidationIssue[]>([]);

  // Manual pair lock form state
  const [lockSymbol, setLockSymbol] = useState<string>(config.symbols[0] ?? 'BTCUSDT');
  const [lockDuration, setLockDuration] = useState<number>(30);
  const [lockReason, setLockReason] = useState<string>('');
  const [locking, setLocking] = useState(false);

  useEffect(() => {
    setForm(config);
    setBlacklistText(config.pairBlacklist.join(', '));
  }, [config]);

  const issueFor = (field: string): string | null => {
    const found = fieldIssues.find((i) => i.field === field);
    return found ? found.message : null;
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!authenticated) {
      onRequestUnlock();
      return;
    }
    setSaving(true);
    setFeedback(null);
    setFieldIssues([]);
    try {
      const parsedBlacklist = blacklistText
        .split(/[,\s]+/)
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
      await onSaveConfig({ ...form, pairBlacklist: parsedBlacklist });
      setFeedback({
        tone: 'ok',
        text: 'Parameter strategi, pengaman risiko, dan proteksi tervalidasi & disimpan ke SQLite.',
      });
    } catch (err) {
      const apiErr = err as StructuredApiError;
      if (Array.isArray(apiErr.issues) && apiErr.issues.length > 0) {
        setFieldIssues(apiErr.issues);
      }
      setFeedback({ tone: 'err', text: apiErr.message });
    } finally {
      setSaving(false);
    }
  };

  const handleCreateLock = async (e: FormEvent) => {
    e.preventDefault();
    if (!authenticated) {
      onRequestUnlock();
      return;
    }
    setLocking(true);
    try {
      await onLockPair(
        lockSymbol,
        Number(lockDuration),
        lockReason.trim() || 'Kunci manual oleh operator'
      );
      setLockReason('');
    } finally {
      setLocking(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Protection Guards & Pair Locks (Freqtrade Pattern) */}
      <section
        aria-label="Protection Guards dan Pair Locks"
        className="bg-[#131822] border border-[#1E2634] rounded-lg overflow-hidden"
      >
        <div className="px-5 py-3.5 border-b border-[#1E2634] flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Shield className="w-4 h-4 text-[#F0B90B] shrink-0" />
            <div>
              <h2 className="text-sm font-semibold text-[#E6EDF3]">
                Protection Guards & Pair Locks (Pola Freqtrade)
              </h2>
              <p className="text-xs text-[#8B949E] mt-0.5">
                Drawdown harian: <span className="font-mono-num text-[#CBD5E1]">{dailyDrawdownPct.toFixed(2)}%</span> ·
                Cadangan In-Flight: <span className="font-mono-num text-[#CBD5E1]">{inFlightNotionalUsdt.toFixed(2)} USDT</span>
              </p>
            </div>
          </div>
          <span className="text-xs font-mono-num text-[#8B949E]">
            {protections.locks.length} kunci aktif
          </span>
        </div>

        <div className="p-5 space-y-5">
          {/* 3 Guard Status Strips */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            {protections.guards.map((g) => (
              <div
                key={g.name}
                className={`p-3.5 rounded border ${
                  g.triggered
                    ? 'bg-[#261417] border-[#DC2626]/50'
                    : 'bg-[#0B0E14] border-[#1E2634]'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-[#E6EDF3]">{g.name}</span>
                  <span
                    className={`text-[11px] font-mono-num ${
                      g.triggered
                        ? 'text-[#FCA5A5]'
                        : g.enabled
                          ? 'text-[#4ADE80]'
                          : 'text-[#64748B]'
                    }`}
                  >
                    {g.triggered ? 'TERPICU' : g.enabled ? 'AKTIF' : 'NONAKTIF'}
                  </span>
                </div>
                <p className="text-xs text-[#8B949E] mt-1.5 leading-relaxed">{g.summary}</p>
              </div>
            ))}
          </div>

          {/* Manual Pair Lock Form */}
          <form
            onSubmit={handleCreateLock}
            className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-end pt-3 border-t border-[#1E2634]"
          >
            <label className="block sm:col-span-3">
              <span className="text-xs text-[#94A3B8]">Target Pair Lock</span>
              <select
                value={lockSymbol}
                onChange={(e) => setLockSymbol(e.target.value)}
                aria-label="Target Pair Lock"
                className="mt-1 w-full px-3 py-2 text-sm bg-[#0B0E14] border border-[#232C3B] rounded text-[#E6EDF3] focus:outline-none focus:border-[#F0B90B]"
              >
                <option value="*">* (Global — Semua Pair)</option>
                {config.symbols.map((sym) => (
                  <option key={sym} value={sym}>
                    {sym}
                  </option>
                ))}
              </select>
            </label>

            <label className="block sm:col-span-2">
              <span className="text-xs text-[#94A3B8]">Durasi (menit)</span>
              <input
                type="number"
                min="1"
                max="1440"
                value={lockDuration}
                onChange={(e) => setLockDuration(Number(e.target.value))}
                aria-label="Durasi kunci dalam menit"
                className="mt-1 w-full px-3 py-2 text-sm font-mono-num bg-[#0B0E14] border border-[#232C3B] rounded text-[#E6EDF3] focus:outline-none focus:border-[#F0B90B]"
              />
            </label>

            <label className="block sm:col-span-5">
              <span className="text-xs text-[#94A3B8]">Alasan Kunci</span>
              <input
                type="text"
                maxLength={120}
                value={lockReason}
                onChange={(e) => setLockReason(e.target.value)}
                placeholder="Mis. Berita makro / volatilitas tidak wajar"
                aria-label="Alasan kunci pair"
                className="mt-1 w-full px-3 py-2 text-sm bg-[#0B0E14] border border-[#232C3B] rounded text-[#E6EDF3] placeholder:text-[#64748B] focus:outline-none focus:border-[#F0B90B]"
              />
            </label>

            <div className="sm:col-span-2">
              <button
                type="submit"
                disabled={locking}
                className="w-full px-3 py-2 text-xs font-semibold rounded border border-[#F59E0B]/60 text-[#FCD34D] hover:bg-[#F59E0B]/15 transition-colors inline-flex items-center justify-center gap-1.5 whitespace-nowrap disabled:opacity-50"
              >
                <Lock className="w-3.5 h-3.5" />
                {locking ? 'Mengunci...' : 'Kunci Pair'}
              </button>
            </div>
          </form>

          {/* Active Locks Table */}
          {protections.locks.length > 0 && (
            <div className="overflow-x-auto border border-[#1E2634] rounded">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-[#1E2634] bg-[#0B0E14] text-xs text-[#8B949E]">
                    <th className="py-2 px-3 font-medium">Pair</th>
                    <th className="py-2 px-3 font-medium">Sumber</th>
                    <th className="py-2 px-3 font-medium">Alasan</th>
                    <th className="py-2 px-3 font-medium text-right">Sisa Waktu</th>
                    <th className="py-2 px-3 font-medium text-right">Aksi</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#1E2634] text-xs">
                  {protections.locks.map((l) => {
                    const remSec = Math.max(0, Math.round((l.lockUntil - serverTime) / 1000));
                    const remLabel =
                      remSec >= 60 ? `${Math.ceil(remSec / 60)} menit` : `${remSec} detik`;
                    return (
                      <tr key={l.id} className="hover:bg-[#171E2B]">
                        <td className="py-2 px-3 font-mono-num font-semibold text-[#FCD34D]">
                          {l.symbol === '*' ? '* (GLOBAL)' : l.symbol}
                        </td>
                        <td className="py-2 px-3 font-mono-num text-[#94A3B8]">{l.source}</td>
                        <td className="py-2 px-3 text-[#CBD5E1]">{l.reason}</td>
                        <td className="py-2 px-3 text-right font-mono-num text-[#E6EDF3]">
                          {remLabel}
                        </td>
                        <td className="py-2 px-3 text-right">
                          <button
                            type="button"
                            onClick={() => void onUnlockPair(l.id)}
                            aria-label={`Buka kunci ${l.symbol}`}
                            className="px-2.5 py-1 text-xs font-medium rounded border border-[#2A3446] text-[#CBD5E1] hover:border-[#4ADE80] hover:text-[#4ADE80] transition-colors inline-flex items-center gap-1 whitespace-nowrap"
                          >
                            <Unlock className="w-3 h-3" />
                            Buka Kunci
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>

      {/* Active Positions & Trailing Stop */}
      <section className="bg-[#131822] border border-[#1E2634] rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[#1E2634] flex items-center justify-between">
          <div>
            <h2 className="text-sm font-semibold text-[#E6EDF3]">
              Posisi Aktif & Dynamic Trailing Stop-Loss (UBTSL)
            </h2>
            <p className="text-xs text-[#8B949E] mt-0.5">
              Dipulihkan otomatis dari SQLite jika layanan restart · Pair tetap dipertahankan (Retained) sampai tertutup
            </p>
          </div>
          <span className="text-xs font-mono-num text-[#8B949E]">
            {activePositions.length} / {config.maxConcurrentPositions} slot
          </span>
        </div>

        {activePositions.length === 0 ? (
          <div className="px-5 py-8 text-center text-sm text-[#8B949E]">
            Belum ada posisi aktif. Gunakan tombol &ldquo;Uji Beli&rdquo; di Terminal Trading atau tunggu sinyal pemindai volatilitas.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#1E2634] text-xs text-[#8B949E]">
                  <th className="py-2.5 px-4 font-medium">Pair</th>
                  <th className="py-2.5 px-3 font-medium text-right">Qty</th>
                  <th className="py-2.5 px-3 font-medium text-right">Entry</th>
                  <th className="py-2.5 px-3 font-medium text-right">Harga Saat Ini</th>
                  <th className="py-2.5 px-3 font-medium text-right">Trail SL / TP</th>
                  <th className="py-2.5 px-3 font-medium text-right">Unrealized PnL</th>
                  <th className="py-2.5 px-4 font-medium text-right">Aksi</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1E2634] text-sm font-mono-num">
                {activePositions.map((pos) => (
                  <tr key={pos.id} className="hover:bg-[#171E2B]">
                    <td className="py-2.5 px-4 font-sans font-medium text-[#E6EDF3]">{pos.symbol}</td>
                    <td className="py-2.5 px-3 text-right text-[#CBD5E1]">{pos.quantity}</td>
                    <td className="py-2.5 px-3 text-right text-[#CBD5E1]">{pos.entryPrice}</td>
                    <td className="py-2.5 px-3 text-right text-[#E6EDF3]">{pos.currentPrice}</td>
                    <td className="py-2.5 px-3 text-right text-xs">
                      <span className="text-[#F87171]">{pos.trailingStopPrice}</span>
                      <span className="text-[#64748B]"> / </span>
                      <span className="text-[#4ADE80]">{pos.takeProfitPrice}</span>
                    </td>
                    <td
                      className={`py-2.5 px-3 text-right ${
                        pos.unrealizedPnlUsdt >= 0 ? 'text-[#4ADE80]' : 'text-[#F87171]'
                      }`}
                    >
                      {pos.unrealizedPnlUsdt >= 0 ? '+' : ''}
                      {pos.unrealizedPnlUsdt.toFixed(2)} USDT ({pos.unrealizedPnlPct >= 0 ? '+' : ''}
                      {pos.unrealizedPnlPct.toFixed(2)}%)
                    </td>
                    <td className="py-2.5 px-4 text-right font-sans">
                      <button
                        type="button"
                        onClick={() => void onForceSell(pos.symbol)}
                        aria-label={`Jual paksa ${pos.symbol}`}
                        className="px-3 py-1.5 text-xs font-medium rounded border border-[#DC2626]/60 text-[#FCA5A5] hover:bg-[#DC2626]/20 transition-colors whitespace-nowrap"
                      >
                        Force Sell
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Open Orders with Orphan Reconciler Countdown & CID */}
      <section className="bg-[#131822] border border-[#1E2634] rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[#1E2634] flex items-center justify-between">
          <div>
            <h2 className="text-sm font-semibold text-[#E6EDF3]">
              Pesanan Limit Terbuka & Orphan Reconciler (CID + In-Flight Guard)
            </h2>
            <p className="text-xs text-[#8B949E] mt-0.5">
              Pembatalan otomatis melewati {config.orphanTimeoutSec} detik · TerminalOrderTracker mencegah order hantu
            </p>
          </div>
          <span className="text-xs font-mono-num text-[#8B949E]">
            {trackedOrders.length} order aktif
          </span>
        </div>

        {trackedOrders.length === 0 ? (
          <div className="px-5 py-6 text-center text-sm text-[#8B949E]">
            Tidak ada limit order terbuka yang sedang dipantau.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#1E2634] text-xs text-[#8B949E]">
                  <th className="py-2.5 px-4 font-medium">Order / CID</th>
                  <th className="py-2.5 px-3 font-medium">Pair / Asal</th>
                  <th className="py-2.5 px-3 font-medium text-right">Harga</th>
                  <th className="py-2.5 px-3 font-medium text-right">Qty</th>
                  <th className="py-2.5 px-3 font-medium text-right">Sisa Timeout</th>
                  <th className="py-2.5 px-3 font-medium">Status · Jalur</th>
                  <th className="py-2.5 px-4 font-medium text-right">Aksi</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1E2634] text-sm font-mono-num">
                {trackedOrders.map((ord) => {
                  const elapsed = Math.max(0, (serverTime - ord.createdAt) / 1000);
                  const remaining = Math.max(0, ord.timeoutSeconds - elapsed);
                  return (
                    <tr key={ord.orderId} className="hover:bg-[#171E2B]">
                      <td className="py-2.5 px-4 text-[#CBD5E1]">
                        <div>#{ord.orderId}</div>
                        <div className="text-[11px] text-[#64748B]" title={ord.clientOrderId}>
                          {ord.clientOrderId}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 font-sans">
                        <div>
                          <span className="text-[#E6EDF3] font-medium">{ord.symbol}</span>
                          <span className="text-[#64748B]"> · </span>
                          <span className={ord.side === 'BUY' ? 'text-[#4ADE80]' : 'text-[#F87171]'}>
                            {ord.side} {ord.type}
                          </span>
                        </div>
                        <div className="text-xs text-[#8B949E]">{ord.originLabel}</div>
                      </td>
                      <td className="py-2.5 px-3 text-right text-[#E6EDF3]">{ord.price}</td>
                      <td className="py-2.5 px-3 text-right text-[#CBD5E1]">{ord.quantity}</td>
                      <td
                        className={`py-2.5 px-3 text-right ${
                          remaining < 20 ? 'text-[#F59E0B]' : 'text-[#94A3B8]'
                        }`}
                      >
                        {remaining.toFixed(0)}d
                      </td>
                      <td className="py-2.5 px-3 text-xs text-[#94A3B8]">
                        <span
                          className={
                            ord.status === 'CANCEL_IN_FLIGHT' ? 'text-[#F59E0B]' : 'text-[#CBD5E1]'
                          }
                        >
                          {ord.status}
                        </span>
                        {' · '}
                        {ord.transport}
                      </td>
                      <td className="py-2.5 px-4 text-right font-sans">
                        <button
                          type="button"
                          disabled={ord.status === 'CANCEL_IN_FLIGHT'}
                          onClick={() => void onCancelOrder(ord.orderId)}
                          aria-label={`Batalkan order ${ord.orderId}`}
                          className="px-3 py-1.5 text-xs font-medium rounded border border-[#2A3446] text-[#CBD5E1] hover:border-[#F87171] hover:text-[#F87171] transition-colors disabled:opacity-40 whitespace-nowrap"
                        >
                          {ord.status === 'CANCEL_IN_FLIGHT' ? 'Membatalkan...' : 'Batalkan'}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Risk Guardrails, Protections & Blacklist Config Form */}
      <section className="bg-[#131822] border border-[#1E2634] rounded-lg p-5">
        <div className="mb-4">
          <h2 className="text-sm font-semibold text-[#E6EDF3]">
            Konfigurasi Strategi, Risk Guardrails & Protection Guards
          </h2>
          <p className="text-xs text-[#8B949E] mt-0.5">
            Validasi ketat sisi server &amp; klien — menolak nilai tidak logis (mis. Trailing SL &gt;= Take-Profit)
          </p>
        </div>

        <form onSubmit={handleSubmit} noValidate className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <label className="block">
            <span className="text-xs text-[#94A3B8]">Preset Strategi</span>
            <select
              value={form.strategyPreset}
              onChange={(e) =>
                setForm({
                  ...form,
                  strategyPreset: e.target.value as BotConfig['strategyPreset'],
                })
              }
              className="mt-1 w-full px-3 py-2 text-sm bg-[#0B0E14] border border-[#232C3B] rounded text-[#E6EDF3] focus:outline-none focus:border-[#F0B90B]"
            >
              <option value="VOLATILITY_BREAKOUT">Volatility Breakout</option>
              <option value="EMA_MACD_TREND">EMA 9/21 + MACD + ADX</option>
              <option value="BB_MEAN_REVERSION">Bollinger Mean Reversion</option>
            </select>
            {issueFor('strategyPreset') && (
              <span className="block text-[11px] text-[#FCA5A5] mt-1">{issueFor('strategyPreset')}</span>
            )}
          </label>

          <label className="block">
            <span className="text-xs text-[#94A3B8]">Ambang Lonjakan 5m (%)</span>
            <input
              type="number"
              step="0.1"
              value={form.gainThresholdPct}
              onChange={(e) => setForm({ ...form, gainThresholdPct: Number(e.target.value) })}
              className="mt-1 w-full px-3 py-2 text-sm font-mono-num bg-[#0B0E14] border border-[#232C3B] rounded text-[#E6EDF3] focus:outline-none focus:border-[#F0B90B]"
            />
            {issueFor('gainThresholdPct') && (
              <span className="block text-[11px] text-[#FCA5A5] mt-1">{issueFor('gainThresholdPct')}</span>
            )}
          </label>

          <label className="block">
            <span className="text-xs text-[#94A3B8]">Alokasi Per Order (USDT)</span>
            <input
              type="number"
              step="10"
              value={form.quoteOrderUsdt}
              onChange={(e) => setForm({ ...form, quoteOrderUsdt: Number(e.target.value) })}
              className="mt-1 w-full px-3 py-2 text-sm font-mono-num bg-[#0B0E14] border border-[#232C3B] rounded text-[#E6EDF3] focus:outline-none focus:border-[#F0B90B]"
            />
            {issueFor('quoteOrderUsdt') && (
              <span className="block text-[11px] text-[#FCA5A5] mt-1">{issueFor('quoteOrderUsdt')}</span>
            )}
          </label>

          <label className="block">
            <span className="text-xs text-[#94A3B8]">Target Take-Profit (%)</span>
            <input
              type="number"
              step="0.1"
              value={form.takeProfitPct}
              onChange={(e) => setForm({ ...form, takeProfitPct: Number(e.target.value) })}
              className="mt-1 w-full px-3 py-2 text-sm font-mono-num bg-[#0B0E14] border border-[#232C3B] rounded text-[#E6EDF3] focus:outline-none focus:border-[#F0B90B]"
            />
            {issueFor('takeProfitPct') && (
              <span className="block text-[11px] text-[#FCA5A5] mt-1">{issueFor('takeProfitPct')}</span>
            )}
          </label>

          <label className="block">
            <span className="text-xs text-[#94A3B8]">Trailing Stop-Loss (%)</span>
            <input
              type="number"
              step="0.1"
              value={form.trailingStopPct}
              onChange={(e) => setForm({ ...form, trailingStopPct: Number(e.target.value) })}
              className="mt-1 w-full px-3 py-2 text-sm font-mono-num bg-[#0B0E14] border border-[#232C3B] rounded text-[#E6EDF3] focus:outline-none focus:border-[#F0B90B]"
            />
            {issueFor('trailingStopPct') && (
              <span className="block text-[11px] text-[#FCA5A5] mt-1">{issueFor('trailingStopPct')}</span>
            )}
          </label>

          <label className="block">
            <span className="text-xs text-[#94A3B8]">Orphan Timeout (detik)</span>
            <input
              type="number"
              step="5"
              value={form.orphanTimeoutSec}
              onChange={(e) => setForm({ ...form, orphanTimeoutSec: Number(e.target.value) })}
              className="mt-1 w-full px-3 py-2 text-sm font-mono-num bg-[#0B0E14] border border-[#232C3B] rounded text-[#E6EDF3] focus:outline-none focus:border-[#F0B90B]"
            />
            {issueFor('orphanTimeoutSec') && (
              <span className="block text-[11px] text-[#FCA5A5] mt-1">{issueFor('orphanTimeoutSec')}</span>
            )}
          </label>

          <label className="block">
            <span className="text-xs text-[#94A3B8]">Max Posisi Bersamaan</span>
            <input
              type="number"
              value={form.maxConcurrentPositions}
              onChange={(e) => setForm({ ...form, maxConcurrentPositions: Number(e.target.value) })}
              className="mt-1 w-full px-3 py-2 text-sm font-mono-num bg-[#0B0E14] border border-[#232C3B] rounded text-[#E6EDF3] focus:outline-none focus:border-[#F0B90B]"
            />
            {issueFor('maxConcurrentPositions') && (
              <span className="block text-[11px] text-[#FCA5A5] mt-1">{issueFor('maxConcurrentPositions')}</span>
            )}
          </label>

          <label className="block">
            <span className="text-xs text-[#94A3B8]">Circuit Breaker Max Rugi (USDT)</span>
            <input
              type="number"
              step="10"
              value={form.maxDailyLossUsdt}
              onChange={(e) => setForm({ ...form, maxDailyLossUsdt: Number(e.target.value) })}
              className="mt-1 w-full px-3 py-2 text-sm font-mono-num bg-[#0B0E14] border border-[#232C3B] rounded text-[#E6EDF3] focus:outline-none focus:border-[#F0B90B]"
            />
            {issueFor('maxDailyLossUsdt') && (
              <span className="block text-[11px] text-[#FCA5A5] mt-1">{issueFor('maxDailyLossUsdt')}</span>
            )}
          </label>

          <label className="block">
            <span className="text-xs text-[#94A3B8]">Mode Eksekusi</span>
            <select
              value={form.executionMode}
              onChange={(e) =>
                setForm({ ...form, executionMode: e.target.value as BotConfig['executionMode'] })
              }
              className="mt-1 w-full px-3 py-2 text-sm bg-[#0B0E14] border border-[#232C3B] rounded text-[#E6EDF3] focus:outline-none focus:border-[#F0B90B]"
            >
              <option value="PAPER">PAPER (Simulasi Lokal)</option>
              <option value="TESTNET" disabled={!binanceCredentialsConfigured}>
                TESTNET {binanceCredentialsConfigured ? '(Siap)' : '(Butuh Env Key)'}
              </option>
              <option value="MAINNET" disabled={!binanceCredentialsConfigured}>
                MAINNET {binanceCredentialsConfigured ? '(Siap)' : '(Butuh Env Key)'}
              </option>
            </select>
          </label>

          {/* Adaptive ATR Position Sizing Controls */}
          <label className="block">
            <span className="text-xs text-[#94A3B8]">Mode Sizing Posisi</span>
            <select
              value={form.positionSizingMode}
              onChange={(e) =>
                setForm({
                  ...form,
                  positionSizingMode: e.target.value as BotConfig['positionSizingMode'],
                })
              }
              className="mt-1 w-full px-3 py-2 text-sm bg-[#0B0E14] border border-[#232C3B] rounded text-[#E6EDF3] focus:outline-none focus:border-[#F0B90B]"
            >
              <option value="FIXED_QUOTE">FIXED_QUOTE (Tetap)</option>
              <option value="ATR_RISK_SCALED">ATR_RISK_SCALED (Adaptif ATR)</option>
            </select>
            {issueFor('positionSizingMode') && (
              <span className="block text-[11px] text-[#FCA5A5] mt-1">
                {issueFor('positionSizingMode')}
              </span>
            )}
          </label>

          <label className="block">
            <span className="text-xs text-[#94A3B8]">Risiko / Trade ATR (%)</span>
            <input
              type="number"
              step="0.1"
              min="0.1"
              max="10"
              value={form.riskPerTradePct}
              onChange={(e) => setForm({ ...form, riskPerTradePct: Number(e.target.value) })}
              className="mt-1 w-full px-3 py-2 text-sm font-mono-num bg-[#0B0E14] border border-[#232C3B] rounded text-[#E6EDF3] focus:outline-none focus:border-[#F0B90B]"
            />
            {issueFor('riskPerTradePct') && (
              <span className="block text-[11px] text-[#FCA5A5] mt-1">
                {issueFor('riskPerTradePct')}
              </span>
            )}
          </label>

          <label className="block">
            <span className="text-xs text-[#94A3B8]">Pengali ATR Stop (x)</span>
            <input
              type="number"
              step="0.2"
              min="0.5"
              max="6"
              value={form.atrStopMultiplier}
              onChange={(e) => setForm({ ...form, atrStopMultiplier: Number(e.target.value) })}
              className="mt-1 w-full px-3 py-2 text-sm font-mono-num bg-[#0B0E14] border border-[#232C3B] rounded text-[#E6EDF3] focus:outline-none focus:border-[#F0B90B]"
            />
            {issueFor('atrStopMultiplier') && (
              <span className="block text-[11px] text-[#FCA5A5] mt-1">
                {issueFor('atrStopMultiplier')}
              </span>
            )}
          </label>

          {/* Protection Guards Config Row */}
          <label className="block">
            <span className="text-xs text-[#94A3B8]">Cooldown Pasca-Exit (candle)</span>
            <input
              type="number"
              value={form.protections.cooldownCandles}
              onChange={(e) =>
                setForm({
                  ...form,
                  protections: { ...form.protections, cooldownCandles: Number(e.target.value) },
                })
              }
              className="mt-1 w-full px-3 py-2 text-sm font-mono-num bg-[#0B0E14] border border-[#232C3B] rounded text-[#E6EDF3] focus:outline-none focus:border-[#F0B90B]"
            />
            {issueFor('protections.cooldownCandles') && (
              <span className="block text-[11px] text-[#FCA5A5] mt-1">
                {issueFor('protections.cooldownCandles')}
              </span>
            )}
          </label>

          <label className="block">
            <span className="text-xs text-[#94A3B8]">StoplossGuard Limit (trade)</span>
            <input
              type="number"
              value={form.protections.stoplossGuardLimit}
              onChange={(e) =>
                setForm({
                  ...form,
                  protections: { ...form.protections, stoplossGuardLimit: Number(e.target.value) },
                })
              }
              className="mt-1 w-full px-3 py-2 text-sm font-mono-num bg-[#0B0E14] border border-[#232C3B] rounded text-[#E6EDF3] focus:outline-none focus:border-[#F0B90B]"
            />
            {issueFor('protections.stoplossGuardLimit') && (
              <span className="block text-[11px] text-[#FCA5A5] mt-1">
                {issueFor('protections.stoplossGuardLimit')}
              </span>
            )}
          </label>

          <label className="block">
            <span className="text-xs text-[#94A3B8]">MaxDrawdown Lock (%)</span>
            <input
              type="number"
              step="0.5"
              value={form.protections.maxDrawdownStopPct}
              onChange={(e) =>
                setForm({
                  ...form,
                  protections: { ...form.protections, maxDrawdownStopPct: Number(e.target.value) },
                })
              }
              className="mt-1 w-full px-3 py-2 text-sm font-mono-num bg-[#0B0E14] border border-[#232C3B] rounded text-[#E6EDF3] focus:outline-none focus:border-[#F0B90B]"
            />
            {issueFor('protections.maxDrawdownStopPct') && (
              <span className="block text-[11px] text-[#FCA5A5] mt-1">
                {issueFor('protections.maxDrawdownStopPct')}
              </span>
            )}
          </label>

          <label className="block">
            <span className="text-xs text-[#94A3B8]">Pair Blacklist (pisahkan koma)</span>
            <input
              type="text"
              value={blacklistText}
              onChange={(e) => setBlacklistText(e.target.value)}
              placeholder="Mis. XRPUSDT"
              className="mt-1 w-full px-3 py-2 text-sm font-mono-num bg-[#0B0E14] border border-[#232C3B] rounded text-[#E6EDF3] placeholder:text-[#64748B] focus:outline-none focus:border-[#F0B90B]"
            />
            {issueFor('pairBlacklist') && (
              <span className="block text-[11px] text-[#FCA5A5] mt-1">{issueFor('pairBlacklist')}</span>
            )}
          </label>

          <div className="sm:col-span-2 lg:col-span-4 flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-[#1E2634]">
            <div className="flex flex-wrap items-center gap-4">
              <label className="inline-flex items-center gap-2 text-xs text-[#CBD5E1] cursor-pointer">
                <input
                  type="checkbox"
                  checked={form.protections.enabled}
                  onChange={(e) =>
                    setForm({
                      ...form,
                      protections: { ...form.protections, enabled: e.target.checked },
                    })
                  }
                  className="accent-[#F0B90B]"
                />
                <span>Aktifkan Protection Guards otomatis</span>
              </label>
              <p
                role="status"
                className={`text-xs ${
                  feedback?.tone === 'err'
                    ? 'text-[#FCA5A5]'
                    : feedback?.tone === 'ok'
                      ? 'text-[#86EFAC]'
                      : 'text-[#8B949E]'
                }`}
              >
                {feedback?.text ??
                  `Filter aktif: Max Spread ${form.maxSpreadBps} bps · Max RSI ${form.maxRsiEntry} · Fee Spot ${form.feeRatePct}%`}
              </p>
            </div>
            <button
              type="submit"
              disabled={saving}
              className="px-4 py-2 text-xs font-semibold rounded bg-[#F0B90B] text-[#0B0E14] hover:bg-[#F7C938] transition-colors disabled:opacity-50 whitespace-nowrap"
            >
              {saving ? 'Menyimpan...' : 'Simpan Konfigurasi'}
            </button>
          </div>
        </form>
      </section>

      {/* Trade Audit History Table */}
      <section className="bg-[#131822] border border-[#1E2634] rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[#1E2634]">
          <h2 className="text-sm font-semibold text-[#E6EDF3]">Riwayat Audit Transaksi (SQLite)</h2>
        </div>
        {tradeHistory.length === 0 ? (
          <div className="px-5 py-6 text-center text-sm text-[#8B949E]">
            Belum ada histori transaksi tercatat di bot_audit.db.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#1E2634] text-xs text-[#8B949E]">
                  <th className="py-2.5 px-4 font-medium">Waktu</th>
                  <th className="py-2.5 px-3 font-medium">Order / CID</th>
                  <th className="py-2.5 px-3 font-medium">Pair / Sisi</th>
                  <th className="py-2.5 px-3 font-medium text-right">Harga</th>
                  <th className="py-2.5 px-3 font-medium text-right">Qty</th>
                  <th className="py-2.5 px-3 font-medium text-right">Net PnL</th>
                  <th className="py-2.5 px-4 font-medium">Status · Jalur</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1E2634] text-xs font-mono-num">
                {tradeHistory.map((tr) => (
                  <tr key={`${tr.orderId}-${tr.timestamp}`} className="hover:bg-[#171E2B]">
                    <td className="py-2.5 px-4 text-[#8B949E]">
                      {new Date(tr.timestamp).toLocaleTimeString('id-ID')}
                    </td>
                    <td className="py-2.5 px-3 text-[#CBD5E1]">
                      <div>#{tr.orderId}</div>
                      {tr.clientOrderId && (
                        <div className="text-[10px] text-[#64748B]">{tr.clientOrderId}</div>
                      )}
                    </td>
                    <td className="py-2.5 px-3 font-sans">
                      <span className="text-[#E6EDF3] font-medium">{tr.symbol}</span>
                      <span className="text-[#64748B]"> · </span>
                      <span className={tr.side === 'BUY' ? 'text-[#4ADE80]' : 'text-[#F87171]'}>
                        {tr.side}
                      </span>
                    </td>
                    <td className="py-2.5 px-3 text-right text-[#E6EDF3]">{tr.price}</td>
                    <td className="py-2.5 px-3 text-right text-[#CBD5E1]">{tr.quantity}</td>
                    <td
                      className={`py-2.5 px-3 text-right ${
                        tr.pnlUsdt === null
                          ? 'text-[#64748B]'
                          : tr.pnlUsdt >= 0
                            ? 'text-[#4ADE80]'
                            : 'text-[#F87171]'
                      }`}
                    >
                      {tr.pnlUsdt === null
                        ? '—'
                        : `${tr.pnlUsdt >= 0 ? '+' : ''}${tr.pnlUsdt.toFixed(2)} USDT`}
                    </td>
                    <td className="py-2.5 px-4 text-[#94A3B8]">
                      {tr.status} · {tr.transport}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
