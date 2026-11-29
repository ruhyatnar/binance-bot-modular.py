import { useState, type FormEvent } from 'react';
import { Send } from 'lucide-react';
import type { TelegramStatus } from '../types/trading';

interface TelegramRpcViewProps {
  telegram: TelegramStatus;
  authenticated: boolean;
  onSendCommand: (command: string) => Promise<void>;
  onRequestUnlock: () => void;
}

const QUICK_COMMANDS = [
  '/status',
  '/health',
  '/readiness',
  '/watches',
  '/balance',
  '/profit',
  '/performance',
  '/strategy',
  '/reconcile',
  '/locks',
  '/pause',
  '/resume',
  '/help',
];

export function TelegramRpcView({
  telegram,
  authenticated,
  onSendCommand,
  onRequestUnlock,
}: TelegramRpcViewProps) {
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);

  const runCommand = async (cmd: string) => {
    const clean = cmd.trim();
    if (!clean) return;
    if (!authenticated) {
      onRequestUnlock();
      return;
    }
    setSending(true);
    try {
      await onSendCommand(clean);
      setInput('');
    } finally {
      setSending(false);
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void runCommand(input);
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
      {/* Left: RPC Console Thread */}
      <section className="lg:col-span-8 bg-[#131822] border border-[#1E2634] rounded-lg flex flex-col">
        <div className="px-5 py-3.5 border-b border-[#1E2634] flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-[#E6EDF3]">
              Konsol Telegram RPC (Pola Freqtrade)
            </h2>
            <p className="text-xs text-[#8B949E] mt-0.5">
              Status Bot API: {telegram.configured ? 'Terhubung Live' : 'Mode Konsol Lokal'} · Chat ID:{' '}
              {telegram.chatIdMasked ?? 'Belum diatur di server env'}
            </p>
          </div>
        </div>

        <div className="p-4 flex-1 min-h-[360px] max-h-[460px] overflow-y-auto space-y-3 bg-[#0E121A]">
          {telegram.messages.map((m) => (
            <div
              key={m.id}
              className={`flex flex-col ${m.direction === 'INCOMING' ? 'items-end' : 'items-start'}`}
            >
              <div
                className={`max-w-[85%] rounded-lg px-3.5 py-2.5 text-xs whitespace-pre-wrap font-mono-num ${
                  m.direction === 'INCOMING'
                    ? 'bg-[#1D2638] text-[#F0B90B] border border-[#2C3A52]'
                    : 'bg-[#131822] text-[#E6EDF3] border border-[#1E2634]'
                }`}
              >
                {m.text}
              </div>
              <span className="text-[11px] text-[#64748B] mt-1 font-mono-num">
                {m.source} · {new Date(m.timestamp).toLocaleTimeString('id-ID')}
              </span>
            </div>
          ))}
        </div>

        {/* Quick Command Bar */}
        <div className="px-4 py-2.5 border-t border-[#1E2634] flex flex-wrap items-center gap-1.5">
          {QUICK_COMMANDS.map((cmd) => (
            <button
              key={cmd}
              type="button"
              disabled={sending}
              onClick={() => void runCommand(cmd)}
              className="px-2.5 py-1 text-xs font-mono-num rounded border border-[#232C3B] text-[#CBD5E1] hover:border-[#F0B90B] hover:text-[#F0B90B] transition-colors"
            >
              {cmd}
            </button>
          ))}
        </div>

        {/* Command Input */}
        <form onSubmit={handleSubmit} className="p-4 border-t border-[#1E2634] flex gap-2">
          <input
            type="text"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="Ketik perintah RPC (mis. /status atau /forcesell SOLUSDT)..."
            aria-label="Perintah Telegram RPC"
            className="flex-1 px-3 py-2 text-sm font-mono-num bg-[#0B0E14] border border-[#232C3B] rounded text-[#E6EDF3] placeholder:text-[#64748B] focus:outline-none focus:border-[#F0B90B]"
          />
          <button
            type="submit"
            disabled={sending || !input.trim()}
            className="px-4 py-2 text-xs font-semibold rounded bg-[#F0B90B] text-[#0B0E14] hover:bg-[#F7C938] transition-colors inline-flex items-center gap-1.5 disabled:opacity-50 whitespace-nowrap"
          >
            <Send className="w-3.5 h-3.5" />
            Kirim Perintah
          </button>
        </form>
      </section>

      {/* Right: Configuration Guide */}
      <aside className="lg:col-span-4 bg-[#131822] border border-[#1E2634] rounded-lg p-5 space-y-4">
        <div>
          <h3 className="text-sm font-semibold text-[#E6EDF3]">Aktivasi Bot Telegram Live</h3>
          <p className="text-xs text-[#8B949E] mt-1 leading-relaxed">
            Token Telegram disimpan khusus di sisi server untuk mencegah kebocoran kredensial dan hanya menerima perintah dari Chat ID yang diizinkan.
          </p>
        </div>

        <div className="space-y-2.5 text-xs text-[#CBD5E1]">
          <div className="py-2 border-t border-[#1E2634]">
            <p className="font-medium text-[#E6EDF3]">1. Buat Bot via @BotFather</p>
            <p className="text-[#8B949E] mt-0.5">Jalankan /newbot lalu salin API token yang diberikan.</p>
          </div>
          <div className="py-2 border-t border-[#1E2634]">
            <p className="font-medium text-[#E6EDF3]">2. Dapatkan Numeric Chat ID</p>
            <p className="text-[#8B949E] mt-0.5">Kirim pesan ke @userinfobot untuk menyalin Chat ID Anda.</p>
          </div>
          <div className="py-2 border-t border-[#1E2634]">
            <p className="font-medium text-[#E6EDF3]">3. Setel Variabel Server</p>
            <p className="text-[#8B949E] mt-1 font-mono-num">
              TELEGRAM_BOT_TOKEN & TELEGRAM_CHAT_ID
            </p>
          </div>
          <div className="py-2 border-t border-[#1E2634]">
            <p className="font-medium text-[#E6EDF3]">Notifikasi Otomatis &amp; Anti-Spam</p>
            <p className="text-[#8B949E] mt-0.5">
              Alert kritis (entry, exit, grid TP, panic exit) langsung dikirim tanpa tunda, sedangkan error berulang diredam otomatis (jeda 30 detik) untuk mencegah spam.
            </p>
          </div>
        </div>
      </aside>
    </div>
  );
}
