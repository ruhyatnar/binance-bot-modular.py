import { useCallback, useEffect, useState } from 'react';
import {
  Check,
  Copy,
  DatabaseBackup,
  Download,
  FileCode2,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import type { ProductionReadinessReport, PythonBundleFileMeta } from '../types/trading';
import { PreFlightProbesPanel } from './PreFlightProbesPanel';

interface PythonBundleViewProps {
  authenticated: boolean;
  symbols: string[];
  selectedSymbol: string;
  defaultQuoteUsdt: number;
  defaultTakeProfitPct: number;
  onCreateBackup: () => Promise<ProductionReadinessReport | null>;
  onRequestUnlock: () => void;
}

export function PythonBundleView({
  authenticated,
  symbols,
  selectedSymbol,
  defaultQuoteUsdt,
  defaultTakeProfitPct,
  onCreateBackup,
  onRequestUnlock,
}: PythonBundleViewProps) {
  const [files, setFiles] = useState<PythonBundleFileMeta[]>([]);
  const [selectedPath, setSelectedPath] = useState<string>('main.py');
  const [content, setContent] = useState<string>('');
  const [loadingFile, setLoadingFile] = useState(false);
  const [copied, setCopied] = useState(false);

  const [readiness, setReadiness] = useState<ProductionReadinessReport | null>(null);
  const [loadingReadiness, setLoadingReadiness] = useState(false);
  const [creatingBackup, setCreatingBackup] = useState(false);

  const fetchReadiness = useCallback(async () => {
    setLoadingReadiness(true);
    try {
      const res = await fetch('/api/v1/ops/readiness');
      if (res.ok) {
        const data = (await res.json()) as ProductionReadinessReport;
        setReadiness(data);
      }
    } finally {
      setLoadingReadiness(false);
    }
  }, []);

  useEffect(() => {
    void fetchReadiness();
    void (async () => {
      const res = await fetch('/api/v1/python-bundle/files');
      if (res.ok) {
        const data = (await res.json()) as { files: PythonBundleFileMeta[] };
        setFiles(data.files);
        if (data.files.length > 0 && !data.files.some((f) => f.path === selectedPath)) {
          setSelectedPath(data.files[0].path);
        }
      }
    })();
  }, [fetchReadiness]);

  useEffect(() => {
    if (!selectedPath) return;
    setLoadingFile(true);
    void (async () => {
      try {
        const res = await fetch(
          `/api/v1/python-bundle/file?path=${encodeURIComponent(selectedPath)}`
        );
        if (res.ok) {
          const data = (await res.json()) as { path: string; content: string };
          setContent(data.content);
        }
      } finally {
        setLoadingFile(false);
      }
    })();
  }, [selectedPath]);

  const handleCopy = async () => {
    if (!content) return;
    await navigator.clipboard.writeText(content);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const handleBackupClick = async () => {
    if (!authenticated) {
      onRequestUnlock();
      return;
    }
    setCreatingBackup(true);
    try {
      const updated = await onCreateBackup();
      if (updated) {
        setReadiness(updated);
      } else {
        await fetchReadiness();
      }
    } finally {
      setCreatingBackup(false);
    }
  };

  const verdictColor =
    readiness?.verdict === 'READY'
      ? 'text-[#4ADE80]'
      : readiness?.verdict === 'BLOCKED'
        ? 'text-[#F87171]'
        : 'text-[#F0B90B]';

  return (
    <div className="space-y-6">
      {/* Header & Download Strip */}
      <section className="bg-[#131822] border border-[#1E2634] rounded-lg p-5 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-[#E6EDF3]">
            Paket Deploy Python Bare-Metal &amp; Docker v3 (Produksi VPS)
          </h2>
          <p className="text-xs text-[#8B949E] mt-1">
            {files.length} berkas siap produksi · UNICORN WebSocket API (picows) · Pre-Flight Probes &amp; Mode-Scoped Lock · Systemd/PM2 &amp; Docker Compose · Backup SQLite WAL
          </p>
        </div>
        <a
          href="/api/v1/python-bundle/download"
          download="binance_custom_bot_v3_baremetal.zip"
          className="px-4 py-2 text-xs font-semibold rounded bg-[#F0B90B] text-[#0B0E14] hover:bg-[#F7C938] transition-colors inline-flex items-center gap-2 whitespace-nowrap shrink-0"
        >
          <Download className="w-4 h-4" />
          Unduh Paket ZIP (.zip)
        </a>
      </section>

      {/* Pre-Flight Production Readiness & WAL-Safe SQLite Backup */}
      <section className="bg-[#131822] border border-[#1E2634] rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[#1E2634] flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <ShieldCheck className="w-4 h-4 text-[#F0B90B] shrink-0" />
            <div>
              <h3 className="text-sm font-semibold text-[#E6EDF3]">
                Kesiapan Produksi (Pre-Flight Audit) &amp; Backup SQLite WAL
              </h3>
              <p className="text-xs text-[#8B949E] mt-0.5 font-mono-num">
                {readiness ? (
                  <>
                    Status:{' '}
                    <span className={`font-semibold ${verdictColor}`}>{readiness.verdict}</span> ·
                    Skor {readiness.score}/100 ({readiness.passCount} PASS · {readiness.warnCount}{' '}
                    WARN · {readiness.failCount} FAIL)
                  </>
                ) : (
                  'Memuat audit kesiapan operasional...'
                )}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={loadingReadiness}
              onClick={() => void fetchReadiness()}
              className="px-3 py-1.5 text-xs font-medium rounded border border-[#232C3B] text-[#CBD5E1] hover:border-[#F0B90B] hover:text-[#F0B90B] transition-colors inline-flex items-center gap-1.5 whitespace-nowrap disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingReadiness ? 'animate-spin' : ''}`} />
              Segarkan Audit
            </button>
            <button
              type="button"
              disabled={creatingBackup}
              onClick={() => void handleBackupClick()}
              className="px-3.5 py-1.5 text-xs font-semibold rounded bg-[#F0B90B] text-[#0B0E14] hover:bg-[#F7C938] transition-colors inline-flex items-center gap-1.5 whitespace-nowrap disabled:opacity-50"
            >
              <DatabaseBackup className="w-3.5 h-3.5" />
              {creatingBackup ? 'Membuat Snapshot...' : 'Buat Backup SQLite'}
            </button>
          </div>
        </div>

        <div className="p-5 space-y-4">
          {readiness && (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3">
              {readiness.checks.map((chk) => {
                const statusClass =
                  chk.status === 'PASS'
                    ? 'text-[#4ADE80]'
                    : chk.status === 'FAIL'
                      ? 'text-[#F87171]'
                      : 'text-[#F0B90B]';
                return (
                  <div
                    key={chk.id}
                    className="bg-[#0B0E14] border border-[#1E2634] rounded p-3 flex flex-col justify-between gap-1.5"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="text-xs font-medium text-[#E6EDF3] leading-snug">
                        {chk.label}
                      </span>
                      <span className={`text-[11px] font-semibold font-mono-num shrink-0 ${statusClass}`}>
                        {chk.status}
                      </span>
                    </div>
                    <p className="text-[11px] text-[#8B949E] leading-relaxed">{chk.detail}</p>
                  </div>
                );
              })}
            </div>
          )}

          <div className="bg-[#0B0E14] border border-[#1E2634] rounded overflow-hidden">
            <div className="px-3.5 py-2 border-b border-[#1E2634] flex items-center justify-between text-xs">
              <span className="font-medium text-[#CBD5E1]">
                Arsip Snapshot SQLite Online (VACUUM INTO · Retensi 7 Terbaru)
              </span>
              <span className="font-mono-num text-[#64748B]">
                {readiness?.backups.length ?? 0} arsip
              </span>
            </div>
            {readiness && readiness.backups.length > 0 ? (
              <div className="divide-y divide-[#1E2634] text-xs font-mono-num">
                {readiness.backups.map((b) => (
                  <div
                    key={b.filename}
                    className="px-3.5 py-2 flex items-center justify-between gap-3 text-[#CBD5E1]"
                  >
                    <span className="truncate">{b.filename}</span>
                    <span className="text-[#8B949E] shrink-0">
                      {Math.max(1, Math.round(b.sizeBytes / 1024))} KB ·{' '}
                      {new Date(b.createdAt).toLocaleString('id-ID')}
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <p className="px-3.5 py-3 text-xs text-[#64748B]">
                Belum ada snapshot backup SQLite. Klik &ldquo;Buat Backup SQLite&rdquo; untuk membuat salinan WAL-safe pertama.
              </p>
            )}
          </div>
        </div>
      </section>

      {/* Pre-Flight Go-Live Probes & Config Drift Audit */}
      <PreFlightProbesPanel
        symbols={symbols}
        selectedSymbol={selectedSymbol}
        defaultQuoteUsdt={defaultQuoteUsdt}
        defaultTakeProfitPct={defaultTakeProfitPct}
      />

      {/* File Explorer + Code Viewer */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <aside className="lg:col-span-4 bg-[#131822] border border-[#1E2634] rounded-lg overflow-hidden">
          <div className="px-4 py-3 border-b border-[#1E2634]">
            <h3 className="text-xs font-semibold text-[#CBD5E1]">Struktur binance_custom_bot/</h3>
          </div>
          <div className="max-h-[480px] overflow-y-auto divide-y divide-[#1E2634]">
            {files.map((f) => {
              const active = f.path === selectedPath;
              return (
                <button
                  key={f.path}
                  type="button"
                  onClick={() => setSelectedPath(f.path)}
                  className={`w-full text-left px-4 py-2.5 transition-colors flex items-center justify-between gap-2 ${
                    active ? 'bg-[#1A2232] text-[#F0B90B]' : 'text-[#CBD5E1] hover:bg-[#171E2B]'
                  }`}
                >
                  <span className="inline-flex items-center gap-2 text-xs font-mono-num truncate">
                    <FileCode2 className="w-3.5 h-3.5 shrink-0 text-[#8B949E]" />
                    <span className="truncate">{f.path}</span>
                  </span>
                  <span className="text-[11px] text-[#64748B] font-mono-num shrink-0">
                    {(f.sizeBytes / 1024).toFixed(1)} KB
                  </span>
                </button>
              );
            })}
          </div>
        </aside>

        <section className="lg:col-span-8 bg-[#131822] border border-[#1E2634] rounded-lg flex flex-col overflow-hidden">
          <div className="px-4 py-3 border-b border-[#1E2634] flex items-center justify-between gap-3">
            <span className="text-xs font-mono-num text-[#E6EDF3] truncate">
              binance_custom_bot/{selectedPath}
            </span>
            <button
              type="button"
              onClick={() => void handleCopy()}
              className="px-3 py-1.5 text-xs font-medium rounded border border-[#232C3B] text-[#CBD5E1] hover:border-[#F0B90B] hover:text-[#F0B90B] transition-colors inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              {copied ? <Check className="w-3.5 h-3.5 text-[#4ADE80]" /> : <Copy className="w-3.5 h-3.5" />}
              {copied ? 'Disalin' : 'Salin Kode'}
            </button>
          </div>
          <pre className="p-4 text-xs font-mono-num text-[#CBD5E1] bg-[#0B0E14] overflow-auto max-h-[480px] leading-relaxed">
            {loadingFile ? 'Memuat berkas...' : content}
          </pre>
        </section>
      </div>

      {/* Production Deployment & Operations Playbook */}
      <section className="bg-[#131822] border border-[#1E2634] rounded-lg p-5">
        <h3 className="text-sm font-semibold text-[#E6EDF3] mb-3">
          Panduan Deploy Produksi (Bare-Metal Systemd, Docker Compose &amp; Backup WAL)
        </h3>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
          <div className="bg-[#0B0E14] border border-[#1E2634] rounded p-3.5 space-y-1.5">
            <p className="font-semibold text-[#E6EDF3]">01. Bare-Metal Systemd (Ubuntu / Debian)</p>
            <pre className="text-[11px] font-mono-num text-[#94A3B8] whitespace-pre-wrap break-words leading-relaxed">
{`unzip binance_custom_bot_v3_baremetal.zip
cd binance_custom_bot
chmod +x deploy/install.sh && ./deploy/install.sh
cd /opt/binance_bot
sudo nano config/creds.yaml
sudo chmod 600 config/creds.yaml
sudo systemctl start binance-bot`}
            </pre>
          </div>
          <div className="bg-[#0B0E14] border border-[#1E2634] rounded p-3.5 space-y-1.5">
            <p className="font-semibold text-[#E6EDF3]">02. Docker Compose + Prometheus/Grafana</p>
            <pre className="text-[11px] font-mono-num text-[#94A3B8] whitespace-pre-wrap break-words leading-relaxed">
{`cp config/creds.yaml.example config/creds.yaml
chmod 600 config/creds.yaml
# Hanya engine bot:
docker compose up -d --build
# Dengan Prometheus (:9090) & Grafana (:3001):
docker compose --profile monitoring up -d`}
            </pre>
          </div>
          <div className="bg-[#0B0E14] border border-[#1E2634] rounded p-3.5 space-y-1.5">
            <p className="font-semibold text-[#E6EDF3]">03. Backup SQLite WAL &amp; Akses TLS / SSH</p>
            <pre className="text-[11px] font-mono-num text-[#94A3B8] whitespace-pre-wrap break-words leading-relaxed">
{`# Cron backup harian WAL-safe (retensi 7):
chmod +x deploy/backup-sqlite.sh
0 3 * * * /opt/binance_bot/deploy/backup-sqlite.sh
# Akses WebUI aman via SSH Tunnel:
ssh -L 8000:127.0.0.1:8000 user@IP_VPS
# Template TLS: deploy/nginx-tls.conf.example`}
            </pre>
          </div>
        </div>
      </section>
    </div>
  );
}
