import crypto from 'node:crypto';
import type { TelegramMessage, TelegramStatus } from '../types/trading';
import { AlertThrottler } from '../engine/opsReadiness';

export interface TelegramRpcHandlers {
  getStatusSummary: () => string;
  getBalanceSummary: () => string;
  getProfitSummary: () => string;
  getPairsSummary: () => string;
  getLocksSummary: () => string;
  getPerformanceSummary: () => string;
  getStrategySummary: () => string;
  getHealthSummary: () => string;
  getReadinessSummary: () => string;
  getWatchesSummary: () => string;
  runReconciliation: () => Promise<string>;
  lockPairCommand: (symbol: string, minutes: number, reason: string) => string;
  unlockPairCommand: (idOrSymbol: string) => string;
  pauseEngine: () => string;
  resumeEngine: () => string;
  forceSellSymbol: (symbol: string) => Promise<string>;
  panicExitAll: () => Promise<string>;
}

/**
 * Freqtrade-pattern Telegram RPC listener & outbound alert dispatcher.
 * Connects to live Telegram Bot API when TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are configured,
 * and exposes the exact same command router for authenticated console verification.
 */
export class TelegramRpcService {
  private readonly botToken: string;
  private readonly chatId: string;
  private readonly handlers: TelegramRpcHandlers;
  private messages: TelegramMessage[] = [];
  private pollingActive = false;
  private lastUpdateId = 0;
  private pollTimer: NodeJS.Timeout | null = null;
  private readonly alertThrottler = new AlertThrottler(30);
  private onUpdate: () => void;

  constructor(handlers: TelegramRpcHandlers, onUpdate: () => void) {
    this.botToken = process.env.TELEGRAM_BOT_TOKEN?.trim() ?? '';
    this.chatId = process.env.TELEGRAM_CHAT_ID?.trim() ?? '';
    this.handlers = handlers;
    this.onUpdate = onUpdate;

    this.pushMessage({
      direction: 'OUTGOING',
      text: this.isConfigured()
        ? 'Telegram RPC aktif terhubung ke Bot API. Ketik /help untuk daftar perintah.'
        : 'Telegram RPC berjalan dalam mode konsol lokal. Tambahkan TELEGRAM_BOT_TOKEN & TELEGRAM_CHAT_ID di server env untuk bot Telegram live. Ketik /help untuk uji perintah.',
      source: 'ALERT',
    });
  }

  public isConfigured(): boolean {
    return this.botToken.length > 0 && this.chatId.length > 0;
  }

  public getStatus(): TelegramStatus {
    const masked =
      this.chatId.length > 4
        ? `${'*'.repeat(this.chatId.length - 4)}${this.chatId.slice(-4)}`
        : this.chatId
          ? '****'
          : null;
    return {
      configured: this.isConfigured(),
      pollingActive: this.pollingActive,
      chatIdMasked: masked,
      messages: [...this.messages],
    };
  }

  public startPolling(): void {
    if (!this.isConfigured() || this.pollingActive) return;
    this.pollingActive = true;
    const poll = async () => {
      if (!this.pollingActive) return;
      try {
        const url = `https://api.telegram.org/bot${this.botToken}/getUpdates?offset=${this.lastUpdateId + 1}&timeout=10`;
        const res = await fetch(url);
        if (res.ok) {
          const data = (await res.json()) as {
            ok: boolean;
            result?: Array<{
              update_id: number;
              message?: { chat?: { id: number }; text?: string };
            }>;
          };
          if (data.ok && Array.isArray(data.result)) {
            for (const update of data.result) {
              this.lastUpdateId = Math.max(this.lastUpdateId, update.update_id);
              const msgChatId = String(update.message?.chat?.id ?? '');
              const text = update.message?.text?.trim() ?? '';
              // Strictly verify authorized chat ID
              if (msgChatId === this.chatId && text.startsWith('/')) {
                await this.executeCommand(text, 'TELEGRAM_LIVE');
              }
            }
          }
        }
      } catch {
        // Retry gracefully on transient network issue
      }
      if (this.pollingActive) {
        this.pollTimer = setTimeout(poll, 3500);
      }
    };
    void poll();
  }

  public stopPolling(): void {
    this.pollingActive = false;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  public async sendAlert(
    text: string,
    options?: { dedupeKey?: string; force?: boolean }
  ): Promise<boolean> {
    const key = options?.dedupeKey ?? text.slice(0, 64);
    if (!this.alertThrottler.shouldSend(key, { force: options?.force })) {
      return false;
    }
    this.pushMessage({
      direction: 'OUTGOING',
      text,
      source: 'ALERT',
    });
    if (this.isConfigured()) {
      await this.dispatchTelegramApi(text);
    }
    return true;
  }

  public async executeCommand(
    rawInput: string,
    source: 'TELEGRAM_LIVE' | 'RPC_CONSOLE'
  ): Promise<string> {
    const trimmed = rawInput.trim();
    const [cmdRaw, ...args] = trimmed.split(/\s+/);
    const cmd = (cmdRaw ?? '').toLowerCase();

    this.pushMessage({
      direction: 'INCOMING',
      command: cmd,
      text: trimmed,
      source,
    });

    let reply = '';
    switch (cmd) {
      case '/status':
        reply = this.handlers.getStatusSummary();
        break;
      case '/balance':
        reply = this.handlers.getBalanceSummary();
        break;
      case '/profit':
        reply = this.handlers.getProfitSummary();
        break;
      case '/pairs':
        reply = this.handlers.getPairsSummary();
        break;
      case '/locks':
        reply = this.handlers.getLocksSummary();
        break;
      case '/lock': {
        const target = (args[0] ?? '').toUpperCase();
        const mins = Number(args[1] ?? 30);
        const reason = args.slice(2).join(' ') || 'Kunci manual via Telegram RPC';
        if (!target) {
          reply = 'Format: /lock <PAIR|*> [menit] [alasan] (contoh: /lock ETHUSDT 30 volatil)';
        } else if (!Number.isFinite(mins) || mins < 1 || mins > 1440) {
          reply = 'Durasi kunci harus antara 1 hingga 1440 menit.';
        } else {
          reply = this.handlers.lockPairCommand(target, Math.round(mins), reason);
        }
        break;
      }
      case '/unlock': {
        const target = (args[0] ?? '').trim();
        if (!target) {
          reply = 'Format: /unlock <LOCK_ID|PAIR> (contoh: /unlock ETHUSDT atau /unlock lock-1)';
        } else {
          reply = this.handlers.unlockPairCommand(target);
        }
        break;
      }
      case '/pause':
        reply = this.handlers.pauseEngine();
        break;
      case '/resume':
        reply = this.handlers.resumeEngine();
        break;
      case '/forcesell': {
        const target = (args[0] ?? '').toUpperCase();
        if (!target) {
          reply = 'Format: /forcesell <PAIR> (contoh: /forcesell SOLUSDT)';
        } else {
          reply = await this.handlers.forceSellSymbol(target);
        }
        break;
      }
      case '/performance':
        reply = this.handlers.getPerformanceSummary();
        break;
      case '/strategy':
        reply = this.handlers.getStrategySummary();
        break;
      case '/reconcile':
        reply = await this.handlers.runReconciliation();
        break;
      case '/health':
        reply = this.handlers.getHealthSummary();
        break;
      case '/readiness':
        reply = this.handlers.getReadinessSummary();
        break;
      case '/watches':
        reply = this.handlers.getWatchesSummary();
        break;
      case '/panic':
        reply = await this.handlers.panicExitAll();
        break;
      case '/help':
      case '/start':
        reply = [
          'Daftar Perintah Telegram RPC:',
          '/status — Status engine, mode eksekusi & posisi aktif',
          '/health — Kesiapan sistem, User Data Stream, sizing & uptime',
          '/readiness — Audit Pre-Flight produksi (8 cek) & status backup SQLite',
          '/watches — Daftar pantauan Trailing Buy yang sedang aktif (armed)',
          '/balance — Saldo USDT & nilai posisi berjalan',
          '/profit — Realized Daily PnL & total fee transaksi',
          '/performance — Ringkasan Win Rate, Profit Factor & PnL per pair',
          '/strategy — Preset strategi aktif & indikator teknikal (EMA/MACD/ADX)',
          '/reconcile — Sinkronisasi & rekonsiliasi order terhadap exchange',
          '/pairs — Daftar pair USDT aktif & momentum 5 menit',
          '/locks — Status Protection Guards & Pair Locks aktif',
          '/lock <PAIR|*> [menit] [alasan] — Kunci entry pair/global',
          '/unlock <ID|PAIR> — Buka kunci pair/global',
          '/pause — Jeda entry baru (trailing stop tetap aktif)',
          '/resume — Aktifkan kembali trading otomatis',
          '/forcesell <PAIR> — Jual paksa 1 posisi (mis. /forcesell SOLUSDT)',
          '/panic — Batalkan semua limit order & likuidasi semua posisi',
        ].join('\n');
        break;
      default:
        reply = `Perintah "${cmd}" tidak dikenali. Ketik /help untuk daftar perintah yang tersedia.`;
    }

    this.pushMessage({
      direction: 'OUTGOING',
      command: cmd,
      text: reply,
      source,
    });

    if (source === 'TELEGRAM_LIVE' && this.isConfigured()) {
      await this.dispatchTelegramApi(reply);
    }

    return reply;
  }

  private async dispatchTelegramApi(text: string): Promise<void> {
    try {
      await fetch(`https://api.telegram.org/bot${this.botToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: this.chatId,
          text,
        }),
      });
    } catch {
      // Do not crash trading engine if Telegram API is unreachable
    }
  }

  private pushMessage(msg: Omit<TelegramMessage, 'id' | 'timestamp'>): void {
    this.messages.push({
      ...msg,
      id: crypto.randomUUID(),
      timestamp: Date.now(),
    });
    if (this.messages.length > 60) {
      this.messages.shift();
    }
    this.onUpdate();
  }
}
