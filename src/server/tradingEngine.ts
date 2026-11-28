import crypto from 'node:crypto';
import WebSocket from 'ws';
import type {
  ActivePosition,
  BotConfig,
  CandlePoint,
  ExecutionMode,
  LogEntry,
  MarketFeedSource,
  PairLock,
  ProtectionsSnapshot,
  SymbolTicker,
  SystemSnapshot,
  TrackedOrder,
  ValidationIssue,
} from '../types/trading';
import {
  DEFAULT_EXCHANGE_FILTERS,
  LocalOrderBook,
  VolatilityDetector,
  computeIndicators,
  evaluateRiskGuardrails,
  evaluateTrailingStop,
  formatOrderPrice,
} from '../engine/tradingLogic';
import { DEFAULT_PROTECTIONS_CONFIG, ProtectionManager } from '../engine/protections';
import {
  TerminalOrderTracker,
  buildClientOrderId,
  describeClientOrderId,
  nextBackoffMs,
} from '../engine/orderIdentity';
import { normalizeSymbolList, validateBotConfig } from '../engine/validation';
import { AuditDatabase } from './database';
import { BinanceHybridClient } from './binanceClient';
import { TelegramRpcService } from './telegramRpc';

const DEFAULT_SYMBOLS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT'];

const INITIAL_BASE_PRICES: Record<string, number> = {
  BTCUSDT: 94250.0,
  ETHUSDT: 3420.5,
  SOLUSDT: 214.8,
  BNBUSDT: 658.4,
  XRPUSDT: 1.482,
};

const DEFAULT_CONFIG: BotConfig = {
  symbols: DEFAULT_SYMBOLS,
  pairBlacklist: [],
  gainThresholdPct: 2.5,
  rollingWindowSec: 300,
  quoteOrderUsdt: 150,
  takeProfitPct: 4.5,
  trailingStopPct: 1.5,
  orphanTimeoutSec: 90,
  maxConcurrentPositions: 3,
  maxDailyLossUsdt: 150,
  maxSpreadBps: 25,
  maxRsiEntry: 78,
  cooldownSeconds: 180,
  feeRatePct: 0.1,
  executionMode: 'PAPER',
  protections: { ...DEFAULT_PROTECTIONS_CONFIG },
};

export class TradingEngine {
  public readonly db: AuditDatabase;
  public readonly binance: BinanceHybridClient;
  public readonly telegram: TelegramRpcService;

  private config: BotConfig;
  private isRunning = true;
  private circuitBreakerTripped = false;
  private selectedSymbol = 'BTCUSDT';
  private marketFeedSource: MarketFeedSource = 'SIMULATED_FEED';

  private initialBalanceUsdt = 10000.0;
  private balanceUsdt = 10000.0;
  private dailyPnlUsdt = 0.0;
  private totalFeesUsdt = 0.0;

  private books = new Map<string, LocalOrderBook>();
  private candles = new Map<string, CandlePoint[]>();
  private volume24h = new Map<string, number>();
  private change24h = new Map<string, number>();
  private change5m = new Map<string, number>();
  private detector = new VolatilityDetector();

  private trackedOrders = new Map<number, TrackedOrder>();
  private activePositions = new Map<string, ActivePosition>();
  private inFlightEntryNotional = new Map<string, number>();
  private terminalOrders = new TerminalOrderTracker(500);
  private protections: ProtectionManager;
  private peakEquityUsdt = 10000.0;
  private logs: LogEntry[] = [];

  private marketWs: WebSocket | null = null;
  private marketWsConnected = false;
  private marketWsReconnectTimer: NodeJS.Timeout | null = null;
  private marketWsBackoffMs = 2000;
  private liveAnchoredSymbols = new Set<string>();
  private tickTimer: NodeJS.Timeout | null = null;
  private listeners = new Set<(snapshot: SystemSnapshot) => void>();

  constructor(db: AuditDatabase) {
    this.db = db;
    const savedConfig = db.loadConfig();
    this.config = {
      ...DEFAULT_CONFIG,
      ...(savedConfig ?? {}),
      symbols:
        Array.isArray(savedConfig?.symbols) && savedConfig.symbols.length > 0
          ? normalizeSymbolList(savedConfig.symbols)
          : DEFAULT_SYMBOLS,
      pairBlacklist: normalizeSymbolList(savedConfig?.pairBlacklist ?? []),
      protections: {
        ...DEFAULT_PROTECTIONS_CONFIG,
        ...(savedConfig?.protections ?? {}),
      },
    };

    this.protections = new ProtectionManager(this.config.protections);
    this.protections.hydrateLocks(db.loadPairLocks());

    this.binance = new BinanceHybridClient((level, mod, msg) => this.log(level, mod, msg));
    if (this.binance.hasCredentials()) {
      this.config.executionMode = this.binance.isTestnet() ? 'TESTNET' : 'MAINNET';
      this.binance.startWsApi();
    } else {
      this.config.executionMode = 'PAPER';
    }

    this.telegram = new TelegramRpcService(
      {
        getStatusSummary: () => this.formatStatusText(),
        getBalanceSummary: () => this.formatBalanceText(),
        getProfitSummary: () => this.formatProfitText(),
        getPairsSummary: () => this.formatPairsText(),
        getLocksSummary: () => this.formatLocksText(),
        lockPairCommand: (symbol: string, minutes: number, reason: string) => {
          const lock = this.lockPair(symbol, minutes, reason, 'MANUAL');
          return `Kunci aktif [${lock.id}] untuk ${lock.symbol} selama ${minutes} menit.\nAlasan: ${lock.reason}`;
        },
        unlockPairCommand: (idOrSymbol: string) => {
          const res = this.unlockPair(idOrSymbol);
          return res.removed && res.lock
            ? `Kunci [${res.lock.id}] untuk ${res.lock.symbol} berhasil dibuka.`
            : `Tidak ditemukan kunci aktif untuk '${idOrSymbol}'.`;
        },
        pauseEngine: () => {
          this.isRunning = false;
          this.log('WARN', 'TelegramRPC', 'Engine dijeda melalui perintah /pause');
          this.broadcast();
          return 'Engine DIJEDA. Entry sinyal baru dihentikan sementara (trailing stop posisi aktif tetap dipantau).';
        },
        resumeEngine: () => {
          this.circuitBreakerTripped = false;
          this.isRunning = true;
          this.log('INFO', 'TelegramRPC', 'Engine dilanjutkan melalui perintah /resume');
          this.broadcast();
          return 'Engine AKTIF kembali. Pemindaian volatilitas dan eksekusi otomatis berjalan.';
        },
        forceSellSymbol: async (sym: string) => this.forceSellPosition(sym, 'TelegramRPC'),
        panicExitAll: async () => this.triggerPanicExit('TelegramRPC'),
      },
      () => this.broadcast()
    );

    this.seedInitialMarketState();
    this.restorePositionsFromDb();
    this.log(
      'INFO',
      'Bootstrap',
      `Engine aktif pada mode ${this.config.executionMode} dengan ${this.config.symbols.length} pair USDT & Protection Guards.`
    );
  }

  public start(): void {
    void this.fetchBinanceHistoricalKlines();
    this.connectBinancePublicStream();
    this.telegram.startPolling();

    this.tickTimer = setInterval(() => {
      void this.onEngineTick();
    }, 1000);
  }

  private async fetchBinanceHistoricalKlines(): Promise<void> {
    await Promise.all(
      this.config.symbols.map(async (sym) => {
        try {
          const url = `https://api.binance.com/api/v3/klines?symbol=${encodeURIComponent(sym)}&interval=1m&limit=80`;
          const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
          if (!res.ok) return;
          const rows = (await res.json()) as Array<Array<string | number>>;
          if (!Array.isArray(rows) || rows.length < 10) return;

          const parsed: CandlePoint[] = rows.map((r) => ({
            time: Math.floor(Number(r[0]) / 1000),
            open: parseFloat(String(r[1])),
            high: parseFloat(String(r[2])),
            low: parseFloat(String(r[3])),
            close: parseFloat(String(r[4])),
            volume: parseFloat(String(r[5])),
          }));

          this.candles.set(sym, parsed);
          this.liveAnchoredSymbols.add(sym);
          this.detector.clear(sym);

          const latest = parsed[parsed.length - 1];
          const oldest5m = parsed[Math.max(0, parsed.length - 6)];
          if (oldest5m && oldest5m.close > 0) {
            this.change5m.set(
              sym,
              Number((((latest.close - oldest5m.close) / oldest5m.close) * 100).toFixed(2))
            );
          }

          const book = this.books.get(sym);
          if (book && !this.marketWsConnected) {
            this.seedOrderBookAround(book, latest.close);
          }
        } catch {
          // Keep local seed or wait for WS re-anchor
        }
      })
    );
    this.broadcast();
  }

  private reanchorSymbolHistory(symbol: string, livePrice: number): void {
    const nowSec = Math.floor(Date.now() / 1000);
    const baseMinute = nowSec - (nowSec % 60);
    const decimals = symbol === 'XRPUSDT' ? 4 : 2;
    const history: CandlePoint[] = [];
    let p = livePrice * 0.997;
    let seed = symbol.split('').reduce((acc, ch) => acc + ch.charCodeAt(0), 0);
    const nextRand = () => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed / 4294967296;
    };

    for (let i = 79; i >= 1; i--) {
      const time = baseMinute - i * 60;
      const drift = (nextRand() - 0.495) * 0.0018;
      const open = Number(p.toFixed(decimals));
      const close = Number((open * (1 + drift)).toFixed(decimals));
      const high = Number((Math.max(open, close) * (1 + nextRand() * 0.001)).toFixed(decimals));
      const low = Number((Math.min(open, close) * (1 - nextRand() * 0.001)).toFixed(decimals));
      history.push({ time, open, high, low, close, volume: Number((80 + nextRand() * 420).toFixed(2)) });
      p = close;
    }

    history.push({
      time: baseMinute,
      open: p,
      high: Math.max(p, livePrice),
      low: Math.min(p, livePrice),
      close: livePrice,
      volume: 120,
    });

    this.candles.set(symbol, history);
    this.detector.clear(symbol);
    this.change5m.set(symbol, 0);
    this.liveAnchoredSymbols.add(symbol);
  }

  public stop(): void {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.marketWsReconnectTimer) {
      clearTimeout(this.marketWsReconnectTimer);
      this.marketWsReconnectTimer = null;
    }
    this.telegram.stopPolling();
    if (this.marketWs) {
      this.marketWs.close();
      this.marketWs = null;
    }
  }

  public subscribe(listener: (snapshot: SystemSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private broadcast(): void {
    if (this.listeners.size === 0) return;
    const snap = this.getSnapshot();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }

  private log(level: LogEntry['level'], module: string, message: string): void {
    this.logs.push({
      id: crypto.randomUUID(),
      timestamp: Date.now(),
      level,
      module,
      message,
    });
    if (this.logs.length > 100) {
      this.logs.shift();
    }
  }

  private seedInitialMarketState(): void {
    const nowSec = Math.floor(Date.now() / 1000);
    const baseMinute = nowSec - (nowSec % 60);

    for (const sym of this.config.symbols) {
      const basePrice = INITIAL_BASE_PRICES[sym] ?? 100.0;
      const book = new LocalOrderBook(sym, 1000);
      this.seedOrderBookAround(book, basePrice);
      this.books.set(sym, book);

      // Build 80 realistic historical 1m candles deterministically
      const history: CandlePoint[] = [];
      let p = basePrice * 0.992;
      let seed = sym.split('').reduce((acc, ch) => acc + ch.charCodeAt(0), 0);
      const nextRand = () => {
        seed = (seed * 1664525 + 1013904223) % 4294967296;
        return seed / 4294967296;
      };

      for (let i = 79; i >= 0; i--) {
        const time = baseMinute - i * 60;
        const drift = (nextRand() - 0.485) * 0.0042;
        const open = p;
        const close = Number((open * (1 + drift)).toFixed(sym === 'XRPUSDT' ? 4 : 2));
        const high = Number((Math.max(open, close) * (1 + nextRand() * 0.0022)).toFixed(sym === 'XRPUSDT' ? 4 : 2));
        const low = Number((Math.min(open, close) * (1 - nextRand() * 0.0022)).toFixed(sym === 'XRPUSDT' ? 4 : 2));
        const volume = Number((120 + nextRand() * 980).toFixed(2));
        history.push({ time, open, high, low, close, volume });
        p = close;
      }

      this.candles.set(sym, history);
      this.seedOrderBookAround(book, p);
      this.volume24h.set(sym, Math.round(basePrice * (sym === 'BTCUSDT' ? 28500 : 145000)));
      this.change24h.set(sym, Number((((p - basePrice * 0.985) / (basePrice * 0.985)) * 100).toFixed(2)));
      this.change5m.set(sym, 0);
    }
  }

  private seedOrderBookAround(book: LocalOrderBook, midPrice: number): void {
    const filter = DEFAULT_EXCHANGE_FILTERS[book.symbol] ?? {
      symbol: book.symbol,
      tickSize: 0.01,
      stepSize: 0.001,
      minNotional: 5,
    };
    const spreadHalf = Math.max(filter.tickSize, midPrice * 0.00015);
    const bids: Array<[number, number]> = [];
    const asks: Array<[number, number]> = [];

    for (let i = 0; i < 18; i++) {
      const bidP = formatOrderPrice(midPrice - spreadHalf - i * Math.max(filter.tickSize, midPrice * 0.00018), filter.tickSize);
      const askP = formatOrderPrice(midPrice + spreadHalf + i * Math.max(filter.tickSize, midPrice * 0.00018), filter.tickSize);
      const baseScale = midPrice > 10000 ? 0.35 : midPrice > 500 ? 4.5 : midPrice > 50 ? 28 : 4200;
      const bidQ = Number((baseScale * (0.4 + ((i * 37) % 13) / 10)).toFixed(4));
      const askQ = Number((baseScale * (0.4 + ((i * 29) % 13) / 10)).toFixed(4));
      if (bidP > 0) bids.push([bidP, bidQ]);
      if (askP > 0) asks.push([askP, askQ]);
    }
    book.applySnapshot(bids, asks, Date.now());
  }

  private restorePositionsFromDb(): void {
    const saved = this.db.loadPositions();
    for (const pos of saved) {
      this.activePositions.set(pos.symbol, pos);
      this.balanceUsdt = Math.max(0, this.balanceUsdt - pos.quoteSpent);
    }
    if (saved.length > 0) {
      this.log('INFO', 'Recovery', `Memulihkan ${saved.length} posisi terbuka dari SQLite bot_audit.db.`);
    }
  }

  private connectBinancePublicStream(): void {
    const streams = this.config.symbols
      .flatMap((s) => {
        const lower = s.toLowerCase();
        return [`${lower}@depth10@1000ms`, `${lower}@miniTicker`];
      })
      .join('/');

    const url = `wss://stream.binance.com:9443/stream?streams=${streams}`;
    try {
      const ws = new WebSocket(url, { handshakeTimeout: 5000 });
      this.marketWs = ws;

      ws.on('open', () => {
        this.marketWsConnected = true;
        this.marketWsBackoffMs = 2000;
        this.marketFeedSource = 'BINANCE_LIVE_WS';
        this.detector.clear();
        for (const sym of this.config.symbols) {
          this.change5m.set(sym, 0);
        }
        this.log('INFO', 'DepthManager', 'Terhubung ke Binance Public WebSocket Stream (UBLDC live feed).');
        this.broadcast();
      });

      ws.on('message', (raw) => {
        try {
          const parsed = JSON.parse(raw.toString()) as {
            stream?: string;
            data?: Record<string, unknown>;
          };
          if (!parsed.stream || !parsed.data) return;
          const [symLower, channel] = parsed.stream.split('@');
          const sym = symLower.toUpperCase();
          const book = this.books.get(sym);
          if (!book) return;

          if (channel === 'depth10') {
            const rawBids = (parsed.data.bids as Array<[string, string]>) ?? [];
            const rawAsks = (parsed.data.asks as Array<[string, string]>) ?? [];
            const bids = rawBids.map(([p, q]) => [parseFloat(p), parseFloat(q)] as [number, number]);
            const asks = rawAsks.map(([p, q]) => [parseFloat(p), parseFloat(q)] as [number, number]);
            book.applySnapshot(bids, asks, Date.now());
          } else if (channel === 'miniTicker') {
            const closePrice = parseFloat(String(parsed.data.c ?? '0'));
            const open24 = parseFloat(String(parsed.data.o ?? '0'));
            const quoteVol = parseFloat(String(parsed.data.q ?? '0'));
            if (closePrice > 0) {
              const existing = this.candles.get(sym);
              const lastClose = existing?.[existing.length - 1]?.close ?? 0;
              if (
                !this.liveAnchoredSymbols.has(sym) &&
                lastClose > 0 &&
                Math.abs(closePrice - lastClose) / lastClose > 0.02
              ) {
                this.reanchorSymbolHistory(sym, closePrice);
              } else {
                this.updateLiveCandle(sym, closePrice, parseFloat(String(parsed.data.v ?? '10')) / 1440);
              }
              if (quoteVol > 0) this.volume24h.set(sym, Math.round(quoteVol));
              if (open24 > 0) {
                this.change24h.set(sym, Number((((closePrice - open24) / open24) * 100).toFixed(2)));
              }
            }
          }
        } catch {
          // Ignore malformed stream messages
        }
      });

      ws.on('error', () => {
        this.marketWsConnected = false;
        if (this.marketFeedSource !== 'SIMULATED_FEED') {
          this.marketFeedSource = 'SIMULATED_FEED';
          this.log('WARN', 'DepthManager', 'Stream publik Binance tidak dapat dijangkau; beralih ke feed pasar lokal.');
        }
      });

      ws.on('close', () => {
        this.marketWsConnected = false;
        this.marketFeedSource = 'SIMULATED_FEED';
        this.scheduleMarketWsReconnect();
      });
    } catch {
      this.marketWsConnected = false;
      this.marketFeedSource = 'SIMULATED_FEED';
      this.scheduleMarketWsReconnect();
    }
  }

  private scheduleMarketWsReconnect(): void {
    if (this.marketWsReconnectTimer) return;
    const delay = this.marketWsBackoffMs;
    this.marketWsBackoffMs = nextBackoffMs(this.marketWsBackoffMs, 30000);
    this.marketWsReconnectTimer = setTimeout(() => {
      this.marketWsReconnectTimer = null;
      this.connectBinancePublicStream();
    }, delay);
  }

  private updateLiveCandle(symbol: string, price: number, volDelta: number): void {
    const series = this.candles.get(symbol);
    if (!series || series.length === 0) return;
    const nowSec = Math.floor(Date.now() / 1000);
    const bucket = nowSec - (nowSec % 60);
    const last = series[series.length - 1];

    if (last.time === bucket) {
      last.close = price;
      last.high = Math.max(last.high, price);
      last.low = Math.min(last.low, price);
      last.volume = Number((last.volume + Math.max(0.1, volDelta)).toFixed(2));
    } else if (bucket > last.time) {
      series.push({
        time: bucket,
        open: last.close,
        high: Math.max(last.close, price),
        low: Math.min(last.close, price),
        close: price,
        volume: Number(Math.max(1, volDelta).toFixed(2)),
      });
      if (series.length > 120) series.shift();
    }
  }

  private stepSimulatedFeed(): void {
    for (const sym of this.getActiveUniverseSymbols()) {
      const book = this.books.get(sym);
      const series = this.candles.get(sym);
      if (!book || !series || series.length === 0) continue;

      const lastClose = series[series.length - 1].close;
      const pctMove = (Math.random() - 0.494) * 0.0028;
      const filter = DEFAULT_EXCHANGE_FILTERS[sym] ?? {
        symbol: sym,
        tickSize: 0.01,
        stepSize: 0.001,
        minNotional: 5,
      };
      const nextPrice = Math.max(
        filter.tickSize * 10,
        formatOrderPrice(lastClose * (1 + pctMove), filter.tickSize)
      );

      this.updateLiveCandle(sym, nextPrice, 8 + Math.random() * 45);
      this.seedOrderBookAround(book, nextPrice);
    }
  }

  private async onEngineTick(): Promise<void> {
    if (!this.marketWsConnected) {
      this.stepSimulatedFeed();
    }

    const now = Date.now();

    // 1. Orphan order reconciliation (Hummingbot Executors pattern)
    await this.processOrphanCleanup(now);

    // 2. Monitor open positions (Take-Profit fills & UBTSL Trailing Stop-Loss)
    await this.evaluateOpenPositions();

    // 3. Scan volatility signals if engine is active and circuit breaker not tripped
    for (const sym of this.getActiveUniverseSymbols()) {
      const book = this.books.get(sym);
      if (!book) continue;
      const depth = book.getSnapshot(5);
      if (depth.midPrice <= 0) continue;

      const res = this.detector.registerTick(
        sym,
        depth.midPrice,
        now,
        this.config.gainThresholdPct,
        this.config.rollingWindowSec,
        this.config.cooldownSeconds
      );
      this.change5m.set(sym, Number(res.gainPct.toFixed(2)));

      if (
        res.triggered &&
        this.isRunning &&
        !this.circuitBreakerTripped &&
        !this.config.pairBlacklist.includes(sym) &&
        !this.protections.findActiveLock(sym, now)
      ) {
        this.log(
          'SIGNAL',
          'VolatilityScreener',
          `Lonjakan momentum terdeteksi pada ${sym} (+${res.gainPct.toFixed(2)}% dalam ${this.config.rollingWindowSec}s @ ${depth.midPrice}).`
        );
        await this.attemptMomentumEntry(sym, depth.midPrice, depth.spreadBps, 'AUTO_SCREENER');
      }
    }

    this.broadcast();
  }

  private getActiveUniverseSymbols(): string[] {
    const set = new Set<string>(this.config.symbols);
    for (const sym of this.activePositions.keys()) {
      set.add(sym);
    }
    return Array.from(set);
  }

  private getInFlightMetrics(): { inFlightOrderCount: number; inFlightNotionalUsdt: number } {
    let count = this.inFlightEntryNotional.size;
    let notional = 0;
    for (const val of this.inFlightEntryNotional.values()) {
      notional += val;
    }
    for (const ord of this.trackedOrders.values()) {
      if (ord.status === 'OPEN_IN_FLIGHT' || ord.status === 'CANCEL_IN_FLIGHT') {
        if (ord.side === 'BUY') {
          count += 1;
          notional += ord.price * ord.quantity;
        }
      }
    }
    return { inFlightOrderCount: count, inFlightNotionalUsdt: Number(notional.toFixed(2)) };
  }

  private computeDailyDrawdownPct(): number {
    const posValue = Array.from(this.activePositions.values()).reduce(
      (acc, p) => acc + p.currentPrice * p.quantity,
      0
    );
    const equity = this.balanceUsdt + posValue;
    if (equity > this.peakEquityUsdt) {
      this.peakEquityUsdt = equity;
    }
    if (this.peakEquityUsdt <= 0) return 0;
    return Number(Math.max(0, ((this.peakEquityUsdt - equity) / this.peakEquityUsdt) * 100).toFixed(2));
  }

  private async processOrphanCleanup(nowMs: number): Promise<void> {
    if (this.protections.pruneExpired(nowMs) > 0) {
      this.db.savePairLocks(this.protections.getSnapshot(nowMs, this.computeDailyDrawdownPct()).locks);
    }

    for (const [orderId, order] of Array.from(this.trackedOrders.entries())) {
      if (order.status !== 'OPEN') continue;
      if (this.terminalOrders.isTerminal(orderId, order.clientOrderId)) {
        this.trackedOrders.delete(orderId);
        continue;
      }
      const elapsedSec = (nowMs - order.createdAt) / 1000;
      if (elapsedSec > order.timeoutSeconds) {
        order.status = 'CANCEL_IN_FLIGHT';
        this.log(
          'WARN',
          'OrphanReconciler',
          `Order #${orderId} [${order.clientOrderId}] (${order.symbol}) terbengkalai ${elapsedSec.toFixed(0)}d (> ${order.timeoutSeconds}d). Status -> CANCEL_IN_FLIGHT...`
        );
        try {
          const cancelRes = await this.binance.cancelOrder(
            order.symbol,
            orderId,
            this.config.executionMode,
            order.clientOrderId
          );
          order.status = 'CANCELED';
          this.terminalOrders.markTerminal(orderId, order.clientOrderId, nowMs);
          this.trackedOrders.delete(orderId);
          const pos = this.activePositions.get(order.symbol);
          if (pos && pos.takeProfitOrderId === orderId) {
            pos.takeProfitOrderId = null;
            this.db.savePosition(pos);
          }
          this.db.recordTrade({
            orderId,
            clientOrderId: order.clientOrderId,
            symbol: order.symbol,
            side: order.side,
            price: order.price,
            quantity: order.quantity,
            feeUsdt: 0,
            pnlUsdt: null,
            status: 'CANCELED_ORPHAN',
            transport: cancelRes.transport,
            timestamp: nowMs,
          });
        } catch (err) {
          order.status = 'OPEN';
          this.log('ERROR', 'OrphanReconciler', `Gagal membatalkan order #${orderId}: ${(err as Error).message}`);
        }
      }
    }
  }

  private async evaluateOpenPositions(): Promise<void> {
    for (const [sym, pos] of Array.from(this.activePositions.entries())) {
      const book = this.books.get(sym);
      if (!book) continue;
      const snap = book.getSnapshot(3);
      const currentPrice = snap.bestBid > 0 ? snap.bestBid : snap.midPrice;
      if (currentPrice <= 0) continue;

      const trail = evaluateTrailingStop({
        entryPrice: pos.entryPrice,
        currentPrice,
        highestPrice: pos.highestPrice,
        trailingStopPct: this.config.trailingStopPct,
        quantity: pos.quantity,
        feeRatePct: this.config.feeRatePct,
      });

      pos.currentPrice = currentPrice;
      pos.highestPrice = trail.newHighestPrice;
      pos.trailingStopPrice = Number(trail.trailingStopPrice.toFixed(sym === 'XRPUSDT' ? 4 : 2));
      pos.unrealizedPnlUsdt = Number(trail.netPnlUsdt.toFixed(2));
      pos.unrealizedPnlPct = Number(trail.netPnlPct.toFixed(2));
      this.db.savePosition(pos);

      if (currentPrice >= pos.takeProfitPrice) {
        await this.closePosition(sym, currentPrice, 'TAKE_PROFIT_FILLED');
      } else if (trail.shouldExit) {
        await this.closePosition(sym, currentPrice, 'TRAILING_STOP_TRIGGERED');
      }
    }
  }

  public async attemptMomentumEntry(
    symbol: string,
    midPrice: number,
    spreadBps: number,
    triggerSource: 'AUTO_SCREENER' | 'MANUAL_SIMULATION'
  ): Promise<{ ok: boolean; message: string }> {
    const sym = symbol.toUpperCase();
    const ind = computeIndicators(this.candles.get(sym) ?? []);
    const isBlacklisted = this.config.pairBlacklist.includes(sym);
    const activeLock = this.protections.findActiveLock(sym);
    const { inFlightOrderCount, inFlightNotionalUsdt } = this.getInFlightMetrics();

    const risk = evaluateRiskGuardrails({
      config: this.config,
      dailyPnlUsdt: this.dailyPnlUsdt,
      activePositionCount: this.activePositions.size,
      alreadyHasSymbolPosition: this.activePositions.has(sym) || this.inFlightEntryNotional.has(sym),
      balanceUsdt: this.balanceUsdt,
      spreadBps,
      rsi14: triggerSource === 'MANUAL_SIMULATION' ? Math.min(ind.rsi14, this.config.maxRsiEntry - 1) : ind.rsi14,
      isBlacklisted,
      activeLockReason: activeLock ? `${activeLock.reason} (${activeLock.symbol})` : null,
      inFlightOrderCount,
      inFlightNotionalUsdt,
    });

    if (!risk.allowed) {
      if (this.dailyPnlUsdt <= -Math.abs(this.config.maxDailyLossUsdt)) {
        this.circuitBreakerTripped = true;
        this.isRunning = false;
      }
      this.log('WARN', 'RiskGuard', `Entry ${sym} ditolak: ${risk.reason}`);
      return { ok: false, message: risk.reason ?? 'Ditolak oleh Risk Guardrails' };
    }

    const book = this.books.get(sym);
    const slippage = book
      ? book.estimateBuySlippageBps(this.config.quoteOrderUsdt)
      : { avgPrice: midPrice, slippageBps: 0 };
    const refPrice = slippage.avgPrice > 0 ? slippage.avgPrice : midPrice;

    // Reserve notional while BUY order is OPEN_IN_FLIGHT
    this.inFlightEntryNotional.set(sym, this.config.quoteOrderUsdt);
    const buyCid = buildClientOrderId('vol', sym);

    try {
      const buyFill = await this.binance.placeMarketBuy(
        sym,
        this.config.quoteOrderUsdt,
        refPrice,
        this.config.executionMode,
        buyCid
      );

      if (buyFill.executedQty <= 0) {
        throw new Error('Order beli tidak memiliki executedQty aktual');
      }

      this.terminalOrders.markTerminal(buyFill.orderId, buyFill.clientOrderId);

      const buyFee = Number((buyFill.quoteTotal * (this.config.feeRatePct / 100)).toFixed(4));
      this.balanceUsdt = Number((this.balanceUsdt - buyFill.quoteTotal - buyFee).toFixed(2));
      this.totalFeesUsdt = Number((this.totalFeesUsdt + buyFee).toFixed(4));

      this.db.recordTrade({
        orderId: buyFill.orderId,
        clientOrderId: buyFill.clientOrderId,
        symbol: sym,
        side: 'BUY',
        price: buyFill.avgPrice,
        quantity: buyFill.executedQty,
        feeUsdt: buyFee,
        pnlUsdt: null,
        status: 'FILLED',
        transport: buyFill.transport,
        timestamp: Date.now(),
      });

      // Place GTC Limit Take-Profit using actual executedQty and semantic CID
      const tpPrice = buyFill.avgPrice * (1 + this.config.takeProfitPct / 100);
      const tpCid = buildClientOrderId('tp', sym);
      const tpOrder = await this.binance.placeLimitSell(
        sym,
        buyFill.executedQty,
        tpPrice,
        this.config.executionMode,
        tpCid
      );

      const tracked: TrackedOrder = {
        orderId: tpOrder.orderId,
        clientOrderId: tpOrder.clientOrderId,
        originLabel: describeClientOrderId(tpOrder.clientOrderId),
        symbol: sym,
        side: 'SELL',
        type: 'LIMIT',
        price: tpOrder.avgPrice,
        quantity: tpOrder.executedQty,
        status: 'OPEN',
        transport: tpOrder.transport,
        createdAt: Date.now(),
        timeoutSeconds: this.config.orphanTimeoutSec,
      };
      if (!this.terminalOrders.isTerminal(tracked.orderId, tracked.clientOrderId)) {
        this.trackedOrders.set(tracked.orderId, tracked);
      }

      this.db.recordTrade({
        orderId: tracked.orderId,
        clientOrderId: tracked.clientOrderId,
        symbol: sym,
        side: 'SELL',
        price: tracked.price,
        quantity: tracked.quantity,
        feeUsdt: 0,
        pnlUsdt: null,
        status: 'OPEN',
        transport: tracked.transport,
        timestamp: Date.now(),
      });

      const trailingStopPrice = Number(
        (buyFill.avgPrice * (1 - this.config.trailingStopPct / 100)).toFixed(sym === 'XRPUSDT' ? 4 : 2)
      );
      const pos: ActivePosition = {
        id: crypto.randomUUID(),
        symbol: sym,
        entryPrice: buyFill.avgPrice,
        currentPrice: buyFill.avgPrice,
        quantity: buyFill.executedQty,
        quoteSpent: buyFill.quoteTotal,
        highestPrice: buyFill.avgPrice,
        trailingStopPrice,
        takeProfitPrice: tracked.price,
        takeProfitOrderId: tracked.orderId,
        unrealizedPnlUsdt: -Number((buyFee * 2).toFixed(2)),
        unrealizedPnlPct: -Number((this.config.feeRatePct * 2).toFixed(2)),
        openedAt: Date.now(),
      };
      this.activePositions.set(sym, pos);
      this.db.savePosition(pos);

      const summary = `[${buyFill.transport}] BUY ${buyFill.executedQty} ${sym} @ ${buyFill.avgPrice} (${buyFill.clientOrderId}) | TP Limit #${tracked.orderId} @ ${tracked.price} | Trail SL @ ${trailingStopPrice}`;
      this.log('EXEC', 'Execution', summary);
      void this.telegram.sendAlert(`ENTRY ${sym}\n${summary}`);
      this.broadcast();
      return { ok: true, message: summary };
    } catch (err) {
      const msg = `Eksekusi beli ${sym} gagal: ${(err as Error).message}`;
      this.log('ERROR', 'Execution', msg);
      return { ok: false, message: msg };
    } finally {
      this.inFlightEntryNotional.delete(sym);
    }
  }

  private async closePosition(
    symbol: string,
    exitPrice: number,
    reason: 'TAKE_PROFIT_FILLED' | 'TRAILING_STOP_TRIGGERED' | 'FORCE_SELL' | 'PANIC_EXIT'
  ): Promise<string> {
    const sym = symbol.toUpperCase();
    const pos = this.activePositions.get(sym);
    if (!pos) return `Tidak ada posisi aktif pada ${sym}.`;

    // Cancel pending Take-Profit limit order first if not already filled
    if (pos.takeProfitOrderId && reason !== 'TAKE_PROFIT_FILLED') {
      const tpTracked = this.trackedOrders.get(pos.takeProfitOrderId);
      if (tpTracked) tpTracked.status = 'CANCEL_IN_FLIGHT';
      try {
        await this.binance.cancelOrder(
          sym,
          pos.takeProfitOrderId,
          this.config.executionMode,
          tpTracked?.clientOrderId
        );
      } catch {
        // Proceed with market exit even if already canceled
      }
      this.terminalOrders.markTerminal(pos.takeProfitOrderId, tpTracked?.clientOrderId);
      this.trackedOrders.delete(pos.takeProfitOrderId);
    } else if (pos.takeProfitOrderId) {
      const tpTracked = this.trackedOrders.get(pos.takeProfitOrderId);
      this.terminalOrders.markTerminal(pos.takeProfitOrderId, tpTracked?.clientOrderId);
      this.trackedOrders.delete(pos.takeProfitOrderId);
    }

    const exitPrefix =
      reason === 'PANIC_EXIT' ? 'pnc' : reason === 'FORCE_SELL' ? 'man' : 'sl';
    const sellCid = buildClientOrderId(exitPrefix, sym);

    const sellFill = await this.binance.placeMarketSell(
      sym,
      pos.quantity,
      exitPrice,
      this.config.executionMode,
      sellCid
    );
    this.terminalOrders.markTerminal(sellFill.orderId, sellFill.clientOrderId);

    const sellFee = Number((sellFill.quoteTotal * (this.config.feeRatePct / 100)).toFixed(4));
    const entryFee = Number((pos.quoteSpent * (this.config.feeRatePct / 100)).toFixed(4));
    const netPnl = Number((sellFill.quoteTotal - pos.quoteSpent - sellFee - entryFee).toFixed(2));

    this.balanceUsdt = Number((this.balanceUsdt + sellFill.quoteTotal - sellFee).toFixed(2));
    this.dailyPnlUsdt = Number((this.dailyPnlUsdt + netPnl).toFixed(2));
    this.totalFeesUsdt = Number((this.totalFeesUsdt + sellFee).toFixed(4));

    if (this.dailyPnlUsdt <= -Math.abs(this.config.maxDailyLossUsdt)) {
      this.circuitBreakerTripped = true;
      this.isRunning = false;
      this.log('ERROR', 'RiskGuard', `Circuit Breaker terpicu! Daily PnL ${this.dailyPnlUsdt.toFixed(2)} USDT.`);
    }

    this.activePositions.delete(sym);
    this.db.deletePosition(sym);

    // Evaluate Freqtrade-style Protection Guards after trade close
    const ddPct = this.computeDailyDrawdownPct();
    const newLocks = this.protections.recordClosedTrade({
      symbol: sym,
      pnlUsdt: netPnl,
      isStopLoss: reason === 'TRAILING_STOP_TRIGGERED',
      dailyDrawdownPct: ddPct,
    });
    if (newLocks.length > 0) {
      this.db.savePairLocks(this.protections.getSnapshot(Date.now(), ddPct).locks);
      for (const l of newLocks) {
        this.log('WARN', 'Protections', `Kunci otomatis [${l.source}] untuk ${l.symbol}: ${l.reason}`);
      }
    }

    this.db.recordTrade({
      orderId: sellFill.orderId,
      clientOrderId: sellFill.clientOrderId,
      symbol: sym,
      side: 'SELL',
      price: sellFill.avgPrice,
      quantity: sellFill.executedQty,
      feeUsdt: sellFee,
      pnlUsdt: netPnl,
      status: reason,
      transport: sellFill.transport,
      timestamp: Date.now(),
    });

    const msg = `EXIT ${sym} (${reason}) | Qty ${sellFill.executedQty} @ ${sellFill.avgPrice} [${sellFill.clientOrderId}] | Net PnL: ${netPnl >= 0 ? '+' : ''}${netPnl.toFixed(2)} USDT`;
    this.log('EXEC', 'PositionManager', msg);
    void this.telegram.sendAlert(msg);
    this.broadcast();
    return msg;
  }

  public toggleRunning(): boolean {
    if (!this.isRunning && this.circuitBreakerTripped) {
      this.circuitBreakerTripped = false;
    }
    this.isRunning = !this.isRunning;
    this.log(
      'INFO',
      'Operator',
      this.isRunning ? 'Trading engine dilanjutkan oleh operator.' : 'Trading engine dijeda oleh operator.'
    );
    this.broadcast();
    return this.isRunning;
  }

  public setSelectedSymbol(symbol: string): string {
    const sym = symbol.toUpperCase();
    if (this.config.symbols.includes(sym)) {
      this.selectedSymbol = sym;
      this.broadcast();
    }
    return this.selectedSymbol;
  }

  public async triggerManualSignal(symbol: string): Promise<{ ok: boolean; message: string }> {
    const sym = symbol.toUpperCase();
    const book = this.books.get(sym);
    if (!book) return { ok: false, message: `Pair ${sym} tidak terdaftar.` };
    const snap = book.getSnapshot(5);
    this.log('SIGNAL', 'Operator', `Simulasi sinyal momentum dipicu manual untuk ${sym} @ ${snap.midPrice}`);
    return this.attemptMomentumEntry(sym, snap.midPrice, snap.spreadBps, 'MANUAL_SIMULATION');
  }

  public async cancelTrackedOrder(orderId: number): Promise<{ ok: boolean; message: string }> {
    const order = this.trackedOrders.get(orderId);
    if (!order) return { ok: false, message: `Order #${orderId} tidak ditemukan.` };
    order.status = 'CANCEL_IN_FLIGHT';
    const cancelRes = await this.binance.cancelOrder(
      order.symbol,
      orderId,
      this.config.executionMode,
      order.clientOrderId
    );
    this.terminalOrders.markTerminal(orderId, order.clientOrderId);
    this.trackedOrders.delete(orderId);
    const pos = this.activePositions.get(order.symbol);
    if (pos && pos.takeProfitOrderId === orderId) {
      pos.takeProfitOrderId = null;
      this.db.savePosition(pos);
    }
    this.db.recordTrade({
      orderId,
      clientOrderId: order.clientOrderId,
      symbol: order.symbol,
      side: order.side,
      price: order.price,
      quantity: order.quantity,
      feeUsdt: 0,
      pnlUsdt: null,
      status: 'CANCELED_MANUAL',
      transport: cancelRes.transport,
      timestamp: Date.now(),
    });
    const msg = `Order #${orderId} [${order.clientOrderId}] (${order.symbol}) dibatalkan via ${cancelRes.transport}.`;
    this.log('WARN', 'OrderExecutor', msg);
    this.broadcast();
    return { ok: true, message: msg };
  }

  public async forceSellPosition(symbol: string, source: string): Promise<string> {
    const sym = symbol.toUpperCase();
    const pos = this.activePositions.get(sym);
    if (!pos) return `Tidak ada posisi aktif untuk ${sym}.`;
    const book = this.books.get(sym);
    const price = book?.getSnapshot(1).bestBid || pos.currentPrice;
    this.log('WARN', source, `Perintah Force Sell diterima untuk ${sym}.`);
    return this.closePosition(sym, price, 'FORCE_SELL');
  }

  public async triggerPanicExit(source = 'Operator'): Promise<string> {
    this.isRunning = false;
    this.log('ERROR', source, 'EMERGENCY PANIC EXIT: Membatalkan seluruh limit order & melikuidasi semua posisi...');

    let canceledCount = 0;
    for (const [orderId, order] of Array.from(this.trackedOrders.entries())) {
      order.status = 'CANCEL_IN_FLIGHT';
      try {
        await this.binance.cancelOrder(
          order.symbol,
          orderId,
          this.config.executionMode,
          order.clientOrderId
        );
        canceledCount++;
      } catch {
        // Continue cancelling remaining orders
      }
      this.terminalOrders.markTerminal(orderId, order.clientOrderId);
      this.trackedOrders.delete(orderId);
    }

    let closedCount = 0;
    for (const [sym, pos] of Array.from(this.activePositions.entries())) {
      const book = this.books.get(sym);
      const price = book?.getSnapshot(1).bestBid || pos.currentPrice;
      await this.closePosition(sym, price, 'PANIC_EXIT');
      closedCount++;
    }

    const summary = `PANIC EXIT selesai: ${canceledCount} limit order dibatalkan, ${closedCount} posisi dilikuidasi. Engine DIJEDA.`;
    this.log('WARN', 'PanicExit', summary);
    void this.telegram.sendAlert(summary);
    this.broadcast();
    return summary;
  }

  public getProtections(): ProtectionsSnapshot {
    return this.protections.getSnapshot(Date.now(), this.computeDailyDrawdownPct());
  }

  public lockPair(
    symbol: string,
    durationMinutes: number,
    reason: string,
    source: PairLock['source'] = 'MANUAL'
  ): PairLock {
    const lock = this.protections.lockPair({ symbol, durationMinutes, reason, source });
    this.db.savePairLocks(this.getProtections().locks);
    this.log('WARN', 'Protections', `Pair ${lock.symbol} dikunci selama ${durationMinutes}m: ${lock.reason}`);
    this.broadcast();
    return lock;
  }

  public unlockPair(idOrSymbol: string): { removed: boolean; lock?: PairLock } {
    const res = this.protections.unlockPair(idOrSymbol);
    if (res.removed) {
      this.db.savePairLocks(this.getProtections().locks);
      this.log('INFO', 'Protections', `Kunci ${res.lock?.symbol} (${res.lock?.id}) dibuka oleh operator.`);
      this.broadcast();
    }
    return res;
  }

  public updateConfig(
    partial: Partial<BotConfig>
  ): { ok: true; config: BotConfig } | { ok: false; issues: ValidationIssue[] } {
    const merged: BotConfig = {
      ...this.config,
      ...partial,
      symbols:
        partial.symbols !== undefined ? normalizeSymbolList(partial.symbols) : this.config.symbols,
      pairBlacklist:
        partial.pairBlacklist !== undefined
          ? normalizeSymbolList(partial.pairBlacklist)
          : this.config.pairBlacklist,
      executionMode: this.validateExecutionMode(partial.executionMode),
      protections: {
        ...this.config.protections,
        ...(partial.protections ?? {}),
      },
    };

    const issues = validateBotConfig(merged);
    if (issues.length > 0) {
      return { ok: false, issues };
    }

    this.config = merged;
    this.protections.updateConfig(merged.protections);
    this.db.saveConfig(merged);
    this.log(
      'INFO',
      'Config',
      `Konfigurasi tervalidasi & disimpan: Threshold ${merged.gainThresholdPct}%, Order ${merged.quoteOrderUsdt} USDT, Trail SL ${merged.trailingStopPct}%, Blacklist ${merged.pairBlacklist.length} pair.`
    );
    this.broadcast();
    return { ok: true, config: merged };
  }

  private validateExecutionMode(requested?: ExecutionMode): ExecutionMode {
    if (!requested) return this.config.executionMode;
    if (requested === 'PAPER') return 'PAPER';
    if (!this.binance.hasCredentials()) return 'PAPER';
    return requested;
  }

  private formatStatusText(): string {
    const prot = this.getProtections();
    return [
      `Status Engine: ${this.isRunning ? 'AKTIF' : 'DIJEDA'}${this.circuitBreakerTripped ? ' (CIRCUIT BREAKER)' : ''}`,
      `Mode Eksekusi: ${this.config.executionMode} | Feed: ${this.marketFeedSource}`,
      `Posisi Aktif: ${this.activePositions.size}/${this.config.maxConcurrentPositions} | Open Limit Orders: ${this.trackedOrders.size}`,
      `Saldo USDT: ${this.balanceUsdt.toFixed(2)} | Daily PnL: ${this.dailyPnlUsdt >= 0 ? '+' : ''}${this.dailyPnlUsdt.toFixed(2)} USDT | Pair Locks: ${prot.locks.length}`,
    ].join('\n');
  }

  private formatBalanceText(): string {
    const posValue = Array.from(this.activePositions.values()).reduce(
      (acc, p) => acc + p.currentPrice * p.quantity,
      0
    );
    return [
      `Saldo Tersedia: ${this.balanceUsdt.toFixed(2)} USDT`,
      `Nilai Posisi Terbuka: ${posValue.toFixed(2)} USDT (${this.activePositions.size} pair)`,
      `Total Ekuitas Estimasi: ${(this.balanceUsdt + posValue).toFixed(2)} USDT`,
    ].join('\n');
  }

  private formatProfitText(): string {
    const unrealized = Array.from(this.activePositions.values()).reduce(
      (acc, p) => acc + p.unrealizedPnlUsdt,
      0
    );
    return [
      `Realized Daily PnL: ${this.dailyPnlUsdt >= 0 ? '+' : ''}${this.dailyPnlUsdt.toFixed(2)} USDT`,
      `Unrealized Open PnL: ${unrealized >= 0 ? '+' : ''}${unrealized.toFixed(2)} USDT`,
      `Daily Drawdown: ${this.computeDailyDrawdownPct().toFixed(2)}%`,
      `Total Fee Spot (${this.config.feeRatePct}%): ${this.totalFeesUsdt.toFixed(4)} USDT`,
      `Batas Max Daily Loss: -${this.config.maxDailyLossUsdt.toFixed(2)} USDT`,
    ].join('\n');
  }

  private formatPairsText(): string {
    const lines = this.getActiveUniverseSymbols().map((sym) => {
      const snap = this.books.get(sym)?.getSnapshot(1);
      const m5 = this.change5m.get(sym) ?? 0;
      const flags: string[] = [];
      if (this.config.pairBlacklist.includes(sym)) flags.push('BLACKLIST');
      if (this.protections.findActiveLock(sym)) flags.push('LOCKED');
      if (!this.config.symbols.includes(sym) && this.activePositions.has(sym)) flags.push('RETAINED');
      const suffix = flags.length > 0 ? ` [${flags.join(',')}]` : '';
      return `${sym}: ${snap?.midPrice ?? 0} USDT (5m: ${m5 >= 0 ? '+' : ''}${m5.toFixed(2)}%)${suffix}`;
    });
    return ['Pair USDT Dipantau:', ...lines].join('\n');
  }

  private formatLocksText(): string {
    const prot = this.getProtections();
    const guardLines = prot.guards.map(
      (g) => `- ${g.name}: ${g.triggered ? 'TERPICU' : g.enabled ? 'AKTIF' : 'NONAKTIF'} (${g.summary})`
    );
    if (prot.locks.length === 0) {
      return ['Protection Guards:', ...guardLines, '', 'Pair Locks aktif: tidak ada.'].join('\n');
    }
    const now = Date.now();
    const lockLines = prot.locks.map((l) => {
      const remMins = Math.max(1, Math.ceil((l.lockUntil - now) / 60000));
      return `- [${l.id}] ${l.symbol} (${l.source}) · sisa ~${remMins}m · ${l.reason}`;
    });
    return ['Protection Guards:', ...guardLines, '', 'Pair Locks Aktif:', ...lockLines].join('\n');
  }

  public getSnapshot(): SystemSnapshot {
    const now = Date.now();
    const ddPct = this.computeDailyDrawdownPct();
    const { inFlightNotionalUsdt } = this.getInFlightMetrics();
    const universeSymbols = this.getActiveUniverseSymbols();

    const tickers: SymbolTicker[] = universeSymbols.map((sym) => {
      const book = this.books.get(sym);
      const snap = book?.getSnapshot(1);
      const series = this.candles.get(sym) ?? [];
      const ind = computeIndicators(series);
      const gain5m = this.change5m.get(sym) ?? 0;
      const activeLock = this.protections.findActiveLock(sym, now);
      const blacklisted = this.config.pairBlacklist.includes(sym);
      const retained = !this.config.symbols.includes(sym) && this.activePositions.has(sym);
      return {
        symbol: sym,
        price: snap?.midPrice ?? series[series.length - 1]?.close ?? 0,
        change5mPct: gain5m,
        change24hPct: this.change24h.get(sym) ?? 0,
        volume24hUsdt: this.volume24h.get(sym) ?? 0,
        spreadBps: Number((snap?.spreadBps ?? 0).toFixed(2)),
        indicators: ind,
        cooldownUntil: this.detector.getCooldownUntil(sym),
        signalTriggered: !blacklisted && !activeLock && gain5m >= this.config.gainThresholdPct,
        locked: activeLock !== null,
        lockReason: activeLock?.reason ?? null,
        blacklisted,
        retained,
      };
    });

    const activeBook = this.books.get(this.selectedSymbol) ?? this.books.values().next().value!;
    const candlesBySymbol: Record<string, CandlePoint[]> = {};
    for (const sym of universeSymbols) {
      candlesBySymbol[sym] = this.candles.get(sym) ?? [];
    }

    return {
      isRunning: this.isRunning,
      circuitBreakerTripped: this.circuitBreakerTripped,
      executionMode: this.config.executionMode,
      marketFeedSource: this.marketFeedSource,
      wsApiConnected: this.binance.isWsApiConnected(),
      binanceCredentialsConfigured: this.binance.hasCredentials(),
      selectedSymbol: this.selectedSymbol,
      balanceUsdt: this.balanceUsdt,
      initialBalanceUsdt: this.initialBalanceUsdt,
      dailyPnlUsdt: this.dailyPnlUsdt,
      dailyDrawdownPct: ddPct,
      inFlightNotionalUsdt,
      totalFeesUsdt: this.totalFeesUsdt,
      config: this.config,
      protections: this.protections.getSnapshot(now, ddPct),
      tickers,
      activeDepth: activeBook.getSnapshot(10),
      candlesBySymbol,
      trackedOrders: Array.from(this.trackedOrders.values()),
      activePositions: Array.from(this.activePositions.values()),
      tradeHistory: this.db.listTrades(40),
      logs: [...this.logs],
      telegram: this.telegram.getStatus(),
      serverTime: now,
    };
  }
}
