import { useEffect, useState } from 'react';
import { Check, Copy, Download, FileCode2 } from 'lucide-react';
import type { PythonBundleFileMeta } from '../types/trading';

export function PythonBundleView() {
  const [files, setFiles] = useState<PythonBundleFileMeta[]>([]);
  const [selectedPath, setSelectedPath] = useState<string>('main.py');
  const [content, setContent] = useState<string>('');
  const [loadingFile, setLoadingFile] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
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
  }, []);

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

  return (
    <div className="space-y-6">
      {/* Header & Download Strip */}
      <section className="bg-[#131822] border border-[#1E2634] rounded-lg p-5 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-[#E6EDF3]">
            Paket Deploy Python Bare-Metal v3 (Ubuntu / Debian Systemd)
          </h2>
          <p className="text-xs text-[#8B949E] mt-1">
            {files.length} berkas siap produksi · UNICORN WebSocket API (picows) · binance-sdk-spot fallback · UBLDC · UBTSL · JWT Auth · Non-root Systemd · Telegram RPC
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

      {/* Bare-Metal Linux Deployment Checklist */}
      <section className="bg-[#131822] border border-[#1E2634] rounded-lg p-5">
        <h3 className="text-sm font-semibold text-[#E6EDF3] mb-3">
          Panduan Deploy Bare-Metal di VPS Linux (Ubuntu 22.04/24.04 & Debian 12)
        </h3>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
          <div className="bg-[#0B0E14] border border-[#1E2634] rounded p-3.5 space-y-1.5">
            <p className="font-semibold text-[#E6EDF3]">01. Ekstrak & Instal Otomatis</p>
            <pre className="font-mono-num text-[#94A3B8] overflow-x-auto">
{`unzip binance_custom_bot_v3_baremetal.zip
cd binance_custom_bot
chmod +x deploy/install.sh
./deploy/install.sh`}
            </pre>
          </div>
          <div className="bg-[#0B0E14] border border-[#1E2634] rounded p-3.5 space-y-1.5">
            <p className="font-semibold text-[#E6EDF3]">02. Isi Kredensial & Jalankan Daemon</p>
            <pre className="font-mono-num text-[#94A3B8] overflow-x-auto">
{`sudo nano /opt/binance_bot/config/creds.yaml
sudo chmod 600 /opt/binance_bot/config/creds.yaml
sudo systemctl start binance-bot
journalctl -u binance-bot -f -o cat`}
            </pre>
          </div>
          <div className="bg-[#0B0E14] border border-[#1E2634] rounded p-3.5 space-y-1.5">
            <p className="font-semibold text-[#E6EDF3]">03. Akses WebUI Aman via SSH Tunnel</p>
            <pre className="font-mono-num text-[#94A3B8] overflow-x-auto">
{`ssh -L 8000:127.0.0.1:8000 user@IP_VPS
# Buka di browser lokal:
http://localhost:8000/ui`}
            </pre>
          </div>
        </div>
      </section>
    </div>
  );
}
