import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import type {
  ActivePosition,
  BacktestComparisonResult,
  BacktestRequest,
  BacktestResult,
  BackupFileInfo,
  BotConfig,
  CandlePoint,
  ConfigDriftReport,
  ExchangeHardeningSnapshot,
  ExecutionMode,
  HealthReadinessResponse,
  LogEntry,
  MarketFeedSource,
  OrderDryRunReport,
  PairLock,
  PerformanceSummary,
  ProductionReadinessReport,
  ProtectionsSnapshot,
  ReconciliationReport,
  SignedProbeReport,
  SignedProbeStep,
  SymbolConfigOverride,
  SymbolTicker,
  SystemSnapshot,
  TrackedOrder,
  ValidationIssue,
} from '../types/trading';
import {
  LocalOrderBook,
  VolatilityDetector,
  computeAdaptiveOrderQuote,
  computeIndicators,
  evaluateRiskGuardrails,
  evaluateStrategySignal,
  evaluateTrailingStop,
  formatOrderPrice,
} from '../engine/tradingLogic';
import { computePerformanceAnalytics, tradesToCsv } from '../engine/analytics';
import { runBacktest, runBacktestComparison } from '../engine/backtester';
import {
  DEFAULT_GRID_SELL_STEPS,
  TrailingBuyTracker,
  evaluateGridTakeProfit,
  resolveEffectiveSymbolConfig,
  validateSymbolOverride,
} from '../engine/executionStrategies';
import {
  SymbolExecutionQueue,
  classifyExchangeError,
  type ErrorStatsSnapshot,
} from '../engine/hardening';
import { formatPrometheusMetrics } from '../engine/metrics';
import { evaluateProductionReadiness } from '../engine/opsReadiness';
import {
  buildConfigDriftReport,
  buildSignedProbeReport,
  compareConfigKeyMaps,
  evaluateClockOffset,
  parseEnvText,
  parseSimpleYamlKeys,
  runHmacSelfTest,
  runOrderDryRunProbe,
} from '../engine/preflight';
import { DEFAULT_PROTECTIONS_CONFIG, ProtectionManager } from '../engine/protections';
import {
  TerminalOrderTracker,
  buildClientOrderId,
  describeClientOrderId,
  nextBackoffMs,
} from '../engine/orderIdentity';
import { normalizeSymbolList, validateBotConfig } from '../engine/validation';
import { BalanceCache, parseMiniTickerArray } from '../engine/balanceCache';
import { evaluatePositionExitPolicy } from '../engine/tradePolicy';
import {
  classifyMarketRegime,
  computeVolumeZScore,
  evaluatePortfolioCorrelation,
} from '../engine/marketScreening';
import { AuditDatabase } from './database';
import { BinanceHybridClient, type UserDataStreamEvent } from './binanceClient';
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
  strategyPreset: 'VOLATILITY_BREAKOUT',
  positionSizingMode: 'FIXED_QUOTE',
  riskPerTradePct: 1.0,
  atrStopMultiplier: 2.0,
  gainThresholdPct: 2.5,
  rollingWindowSec: 300,
  quoteOrderUsdt: 150,
  takeProfitPct: 4.5,
  trailingStopPct: 1.5,
  breakevenLockEnabled: true,
  breakevenTriggerPct: 1.2,
  breakevenOffsetPct: 0.25,
  maxHoldMinutes: 0,
  maxPortfolioCorrelation: 0.85,
  orphanTimeoutSec: 90,
  maxConcurrentPositions: 3,
  maxDailyLossUsdt: 150,
  maxSpreadBps: 25,
  maxRsiEntry: 78,
  cooldownSeconds: 180,
  feeRatePct: 0.1,
  apiWeightLimitPct: 80,
  postConfirmCooldownSec: 5,
  trailingBuyEnabled: false,
  trailingBuyReboundPct: 0.35,
  trailingBuyTimeoutSec: 120,
  gridTakeProfitEnabled: false,
  gridSellSteps: DEFAULT_GRID_SELL_STEPS.map((s) => ({ ...s })),
  symbolOverrides: {},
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
  private symbolQueue = new SymbolExecutionQueue();
  private trailingBuy = new TrailingBuyTracker();
  private errorStats: ErrorStatsSnapshot = {
    transientCount: 0,
    fatalCount: 0,
    lastErrorCode: null,
    lastErrorMessage: null,
    lastErrorSeverity: null,
    lastErrorAt: null,
  };
  private protections: ProtectionManager;
  private readonly balanceCache = new BalanceCache(60_000);
  private peakEquityUsdt = 10000.0;
  private lastReconciliation: ReconciliationReport | null = null;
  private logs: LogEntry[] = [];
  private readonly startedAt = Date.now();
  private readonly jsonLogMode = (process.env.LOG_FORMAT ?? '').toLowerCase() === 'json';

  private marketWs: WebSocket | null = null;
  private marketWsConnected = false;
  private marketWsReconnectTimer: NodeJS.Timeout | null = null;
  private marketWsBackoffMs = 2000;
  private liveAnchoredSymbols = new Set<string>();
  private tickTimer: NodeJS.Timeout | null = null;
  private listeners = new Set<(snapshot: SystemSnapshot) => void>();
  private operatorAuthProvider: () => boolean = () => false;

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
      gridSellSteps:
        Array.isArray(savedConfig?.gridSellSteps) && savedConfig.gridSellSteps.length > 0
          ? savedConfig.gridSellSteps
          : DEFAULT_GRID_SELL_STEPS.map((s) => ({ ...s })),
      symbolOverrides:
        savedConfig?.symbolOverrides && typeof savedConfig.symbolOverrides === 'object'
          ? { ...savedConfig.symbolOverrides }
          : {},
      protections: {
        ...DEFAULT_PROTECTIONS_CONFIG,
        ...(savedConfig?.protections ?? {}),
      },
    };

    this.protections = new ProtectionManager(this.config.protections);
    this.protections.hydrateLocks(db.loadPairLocks());

    this.binance = new BinanceHybridClient((level, mod, msg) => this.log(level, mod, msg));
    this.binance.setApiWeightLimitPct(this.config.apiWeightLimitPct);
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
        getPerformanceSummary: () => this.formatPerformanceText(),
        getStrategySummary: () => this.formatStrategyText(),
        getHealthSummary: () => this.formatHealthText(),
        getReadinessSummary: () => this.formatReadinessText(),
        getWatchesSummary: () => this.formatWatchesText(),
        runReconciliation: async () => {
          const report = await this.reconcileExchangeState('TelegramRPC');
          return this.formatReconciliationText(report);
        },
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
    if (this.config.executionMode === 'PAPER') {
      this.balanceCache.seedPaper(this.balanceUsdt);
    }
    this.log(
      'INFO',
      'Bootstrap',
      `Engine aktif pada mode ${this.config.executionMode} dengan ${this.config.symbols.length} pair USDT, TradePolicy (BE Lock ${this.config.breakevenLockEnabled ? 'ON' : 'OFF'}), & Protection Guards.`
    );
  }

  public start(): void {
    void this.refreshExchangeFilters(true);
    void this.fetchBinanceHistoricalKlines();
    void this.syncRestMiniTickersFallback();
    void this.reconcileExchangeState('StartupSync');
    this.connectBinancePublicStream();
    if (this.binance.hasCredentials() && this.config.executionMode !== 'PAPER') {
      this.binance.startUserDataStream((ev) => void this.handleUserDataEvent(ev));
    }
    this.telegram.startPolling();

    this.tickTimer = setInterval(() => {
      void this.onEngineTick();
    }, 1000);
  }

  public async refreshExchangeFilters(force = false): Promise<{
    updated: number;
    snapshot: ExchangeHardeningSnapshot['exchangeFilters'];
  }> {
    const updated = await this.binance.refreshExchangeFilters(this.getActiveUniverseSymbols(), force);
    const snapshot = this.binance.getExchangeFilterSnapshot(this.getActiveUniverseSymbols());
    if (updated > 0) this.broadcast();
    return { updated, snapshot };
  }

  private handleExchangeError(module: string, context: string, err: unknown): void {
    const classified = classifyExchangeError(err);
    this.errorStats.lastErrorCode = classified.code;
    this.errorStats.lastErrorMessage = classified.message.slice(0, 180);
    this.errorStats.lastErrorSeverity = classified.severity;
    this.errorStats.lastErrorAt = Date.now();

    if (classified.severity === 'TRANSIENT') {
      this.errorStats.transientCount += 1;
      this.log(
        'WARN',
        module,
        `[TRANSIENT/${classified.code}] ${context}: ${classified.message} (notifikasi Telegram diredam, retry otomatis).`
      );
      return;
    }

    this.errorStats.fatalCount += 1;
    const msg = `[FATAL/${classified.code}] ${context}: ${classified.message}`;
    this.log('ERROR', module, msg);
    if (classified.shouldAlertTelegram) {
      void this.telegram.sendAlert(`ALERT ${module}\n${msg}`, {
        dedupeKey: `fatal:${module}:${classified.code}`,
        force: false,
      });
    }
  }

  private async fetchBinanceHistoricalKlines(): Promise<void> {
    await Promise.all(
      this.config.symbols.map(async (sym) => {
        try {
          const url = `https://api.binance.com/api/v3/klines?symbol=${encodeURIComponent(sym)}&interval=1m&limit=80`;
          const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
          this.binance.recordPublicResponseWeight(res);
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

  private async syncRestMiniTickersFallback(): Promise<void> {
    try {
      const symsJson = encodeURIComponent(JSON.stringify(this.config.symbols));
      const url = `https://api.binance.com/api/v3/ticker/24hr?symbols=${symsJson}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
      this.binance.recordPublicResponseWeight(res);
      if (!res.ok) return;
      const payload = await res.json();
      const items = parseMiniTickerArray(payload);
      for (const item of items) {
        if (item.quoteVolume > 0) this.volume24h.set(item.symbol, Math.round(item.quoteVolume));
        this.change24h.set(item.symbol, item.change24hPct);
      }
      if (items.length > 0) this.broadcast();
    } catch {
      // Non-fatal fallback; live WS or local seed keeps market state intact
    }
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
    this.binance.stopUserDataStream();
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
    const entry: LogEntry = {
      id: crypto.randomUUID(),
      timestamp: Date.now(),
      level,
      module,
      message,
    };
    this.logs.push(entry);
    if (this.logs.length > 100) {
      this.logs.shift();
    }
    if (this.jsonLogMode) {
      console.log(
        JSON.stringify({
          ts: new Date(entry.timestamp).toISOString(),
          level: entry.level,
          module: entry.module,
          msg: entry.message,
        })
      );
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
    const filter = this.binance.getSymbolFilter(book.symbol);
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
      const filter = this.binance.getSymbolFilter(sym);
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

    // 3. Scan volatility signals & Trailing Buy watches if engine is active
    for (const sym of this.getActiveUniverseSymbols()) {
      const book = this.books.get(sym);
      if (!book) continue;
      const depth = book.getSnapshot(5);
      if (depth.midPrice <= 0) continue;

      const effCfg = resolveEffectiveSymbolConfig(this.config, sym);

      // Evaluate armed Trailing Buy watch first
      const tbDecision = this.trailingBuy.evaluateTick(sym, depth.midPrice, now);
      if (tbDecision.action === 'TRIGGER_BUY' && tbDecision.watch) {
        if (
          this.isRunning &&
          !this.circuitBreakerTripped &&
          !this.config.pairBlacklist.includes(sym) &&
          !this.protections.findActiveLock(sym, now)
        ) {
          this.log(
            'SIGNAL',
            'TrailingBuy',
            `Rebound terkonfirmasi pada ${sym} @ ${depth.midPrice} (dasar ${tbDecision.watch.lowestPrice} +${tbDecision.watch.reboundPct}%). Mengeksekusi BUY...`
          );
          await this.attemptMomentumEntry(sym, depth.midPrice, depth.spreadBps, 'AUTO_SCREENER');
        }
        continue;
      } else if (tbDecision.action === 'EXPIRED' && tbDecision.watch) {
        this.log(
          'INFO',
          'TrailingBuy',
          `Pantauan Trailing Buy ${sym} berakhir (${tbDecision.reason ?? 'TIMEOUT'}).`
        );
      }

      const res = this.detector.registerTick(
        sym,
        depth.midPrice,
        now,
        effCfg.gainThresholdPct,
        effCfg.rollingWindowSec,
        effCfg.cooldownSeconds
      );
      this.change5m.set(sym, Number(res.gainPct.toFixed(2)));

      const series = this.candles.get(sym) ?? [];
      const indicators = computeIndicators(series);
      const strategyEval =
        effCfg.strategyPreset === 'VOLATILITY_BREAKOUT'
          ? { triggered: res.triggered, reason: `Lonjakan +${res.gainPct.toFixed(2)}% dalam ${effCfg.rollingWindowSec}s` }
          : evaluateStrategySignal({
              preset: effCfg.strategyPreset,
              candles: series,
              indicators,
              recentGainPct: res.gainPct,
              gainThresholdPct: effCfg.gainThresholdPct,
              maxRsiEntry: effCfg.maxRsiEntry,
            });

      if (
        strategyEval.triggered &&
        this.isRunning &&
        !this.circuitBreakerTripped &&
        !this.config.pairBlacklist.includes(sym) &&
        !this.protections.findActiveLock(sym, now) &&
        !this.activePositions.has(sym) &&
        !this.inFlightEntryNotional.has(sym)
      ) {
        if (effCfg.trailingBuyEnabled) {
          const watch = this.trailingBuy.arm({
            symbol: sym,
            triggerPrice: depth.midPrice,
            reason: strategyEval.reason,
            reboundPct: effCfg.trailingBuyReboundPct,
            timeoutSec: effCfg.trailingBuyTimeoutSec,
            nowMs: now,
          });
          this.log(
            'SIGNAL',
            'TrailingBuy',
            `Trailing Buy aktif untuk ${sym} @ ${depth.midPrice} (target rebound ${watch.reboundTargetPrice}, batas ${effCfg.trailingBuyTimeoutSec}d).`
          );
        } else {
          this.log(
            'SIGNAL',
            'StrategyScreener',
            `Sinyal [${effCfg.strategyPreset}] pada ${sym}: ${strategyEval.reason} @ ${depth.midPrice}.`
          );
          await this.attemptMomentumEntry(sym, depth.midPrice, depth.spreadBps, 'AUTO_SCREENER');
        }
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
          this.handleExchangeError('OrphanReconciler', `Gagal membatalkan order #${orderId}`, err);
        }
      }
    }
  }

  private async evaluateOpenPositions(): Promise<void> {
    const nowMs = Date.now();
    for (const [sym, pos] of Array.from(this.activePositions.entries())) {
      const book = this.books.get(sym);
      if (!book) continue;
      const snap = book.getSnapshot(3);
      const currentPrice = snap.bestBid > 0 ? snap.bestBid : snap.midPrice;
      if (currentPrice <= 0) continue;

      const effCfg = resolveEffectiveSymbolConfig(this.config, sym);
      const filter = this.binance.getSymbolFilter(sym);
      const useGridTp = effCfg.gridTakeProfitEnabled && effCfg.gridSellSteps.length > 0;

      const trail = evaluateTrailingStop({
        entryPrice: pos.entryPrice,
        currentPrice,
        highestPrice: pos.highestPrice,
        trailingStopPct: effCfg.trailingStopPct,
        quantity: pos.quantity,
        feeRatePct: effCfg.feeRatePct,
      });

      const wasBeLocked = Boolean(pos.breakevenLocked);
      const policyEval = evaluatePositionExitPolicy({
        side: 'LONG',
        entryPrice: pos.entryPrice,
        entryTimeMs: pos.openedAt,
        barTimeMs: nowMs,
        barOpen: currentPrice,
        barHigh: currentPrice,
        barLow: currentPrice,
        barClose: currentPrice,
        highestPrice: pos.highestPrice,
        breakevenLocked: wasBeLocked,
        takeProfitPrice: pos.takeProfitPrice,
        policy: {
          takeProfitPct: effCfg.takeProfitPct,
          trailingStopPct: effCfg.trailingStopPct,
          breakevenLockEnabled: this.config.breakevenLockEnabled,
          breakevenTriggerPct: this.config.breakevenTriggerPct,
          breakevenOffsetPct: this.config.breakevenOffsetPct,
          maxHoldMinutes: this.config.maxHoldMinutes,
        },
        isEntryBar: false,
        checkSingleTp: !useGridTp,
      });

      const decimals = sym === 'XRPUSDT' ? 4 : 2;
      pos.currentPrice = currentPrice;
      pos.highestPrice = policyEval.newHighestPrice;
      pos.breakevenLocked = policyEval.breakevenLocked;
      pos.trailingStopPrice = Number(policyEval.effectiveStopPrice.toFixed(decimals));
      pos.unrealizedPnlUsdt = Number(trail.netPnlUsdt.toFixed(2));
      pos.unrealizedPnlPct = Number(trail.netPnlPct.toFixed(2));
      this.db.savePosition(pos);

      if (!wasBeLocked && pos.breakevenLocked) {
        this.log(
          'INFO',
          'TradePolicy',
          `Breakeven Lock aktif untuk ${sym} @ ${pos.trailingStopPrice} (entry ${pos.entryPrice}, +${this.config.breakevenOffsetPct}%).`
        );
      }

      if (useGridTp) {
        const gridEval = evaluateGridTakeProfit({
          entryPrice: pos.entryPrice,
          currentPrice,
          initialQuantity: pos.initialQuantity ?? pos.quantity,
          remainingQuantity: pos.quantity,
          executedSteps: pos.executedGridSteps ?? [],
          steps: effCfg.gridSellSteps,
          feeRatePct: effCfg.feeRatePct,
          minNotionalUsdt: filter.minNotional,
        });
        if (gridEval.shouldSell && gridEval.stepIndex !== null) {
          if (gridEval.isFinalExit) {
            await this.closePosition(sym, currentPrice, 'GRID_TP_FINAL');
          } else {
            await this.executePartialGridSell(sym, currentPrice, gridEval.sellQuantity, gridEval.stepIndex);
          }
          continue;
        }
      }

      if (policyEval.shouldExit && policyEval.exitReason) {
        if (policyEval.exitReason === 'TAKE_PROFIT') {
          await this.closePosition(sym, currentPrice, 'TAKE_PROFIT_FILLED');
        } else if (policyEval.exitReason === 'BREAKEVEN_STOP') {
          await this.closePosition(sym, currentPrice, 'BREAKEVEN_STOP_TRIGGERED');
        } else if (policyEval.exitReason === 'TIME_STOP') {
          await this.closePosition(sym, currentPrice, 'TIME_STOP_TRIGGERED');
        } else {
          await this.closePosition(sym, currentPrice, 'TRAILING_STOP_TRIGGERED');
        }
      }
    }
  }

  private async executePartialGridSell(
    symbol: string,
    exitPrice: number,
    sellQuantity: number,
    stepIndex: number
  ): Promise<void> {
    const sym = symbol.toUpperCase();
    await this.symbolQueue.runExclusive(sym, async () => {
      const pos = this.activePositions.get(sym);
      if (!pos) return;
      const doneSteps = pos.executedGridSteps ?? [];
      if (doneSteps.includes(stepIndex)) return;

      const qtyToSell = Math.min(pos.quantity, sellQuantity);
      if (qtyToSell <= 0) return;

      // Cancel any legacy single TP limit order first so asset balance is free for partial Grid TP sell
      if (pos.takeProfitOrderId) {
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
          // Proceed even if already canceled on exchange
        }
        this.terminalOrders.markTerminal(pos.takeProfitOrderId, tpTracked?.clientOrderId);
        this.trackedOrders.delete(pos.takeProfitOrderId);
        pos.takeProfitOrderId = null;
        this.db.savePosition(pos);
      }

      const sellCid = buildClientOrderId('tp', sym);
      try {
        const sellFill = await this.binance.placeMarketSell(
          sym,
          qtyToSell,
          exitPrice,
          this.config.executionMode,
          sellCid
        );
        this.terminalOrders.markTerminal(sellFill.orderId, sellFill.clientOrderId);

        const actualQty = Math.min(pos.quantity, sellFill.executedQty);
        const shareRatio = pos.quantity > 0 ? actualQty / pos.quantity : 1;
        const costBasis = Number((pos.quoteSpent * shareRatio).toFixed(4));
        const sellFee = Number((sellFill.quoteTotal * (this.config.feeRatePct / 100)).toFixed(4));
        const entryFeeShare = Number((costBasis * (this.config.feeRatePct / 100)).toFixed(4));
        const partialPnl = Number((sellFill.quoteTotal - costBasis - sellFee - entryFeeShare).toFixed(2));

        this.balanceUsdt = Number((this.balanceUsdt + sellFill.quoteTotal - sellFee).toFixed(2));
        this.balanceCache.applyOptimisticDelta('USDT', sellFill.quoteTotal - sellFee);
        this.dailyPnlUsdt = Number((this.dailyPnlUsdt + partialPnl).toFixed(2));
        this.totalFeesUsdt = Number((this.totalFeesUsdt + sellFee).toFixed(4));

        pos.quantity = Number(Math.max(0, pos.quantity - actualQty).toFixed(8));
        pos.quoteSpent = Number(Math.max(0, pos.quoteSpent - costBasis).toFixed(2));
        pos.executedGridSteps = [...doneSteps, stepIndex];
        pos.realizedPartialPnlUsdt = Number(((pos.realizedPartialPnlUsdt ?? 0) + partialPnl).toFixed(2));
        this.db.savePosition(pos);

        this.db.recordTrade({
          orderId: sellFill.orderId,
          clientOrderId: sellFill.clientOrderId,
          symbol: sym,
          side: 'SELL',
          price: sellFill.avgPrice,
          quantity: actualQty,
          feeUsdt: sellFee,
          pnlUsdt: partialPnl,
          status: `GRID_TP_STEP_${stepIndex}`,
          transport: sellFill.transport,
          timestamp: Date.now(),
          tradeGroupId: pos.id,
          exitReason: `GRID_TP_STEP_${stepIndex}`,
          isPartial: true,
        });

        this.symbolQueue.markOrderConfirmed(sym, this.config.postConfirmCooldownSec);
        const msg = `GRID TP Step #${stepIndex} ${sym} | Jual parsial ${actualQty} @ ${sellFill.avgPrice} | PnL: ${partialPnl >= 0 ? '+' : ''}${partialPnl.toFixed(2)} USDT | Sisa qty: ${pos.quantity}`;
        this.log('EXEC', 'GridTakeProfit', msg);
        void this.telegram.sendAlert(msg, { dedupeKey: `grid_tp:${sym}:${stepIndex}`, force: true });
        this.broadcast();
      } catch (err) {
        this.handleExchangeError('GridTakeProfit', `Gagal jual parsial Step #${stepIndex} ${sym}`, err);
      }
    });
  }

  public async attemptMomentumEntry(
    symbol: string,
    midPrice: number,
    spreadBps: number,
    triggerSource: 'AUTO_SCREENER' | 'MANUAL_SIMULATION'
  ): Promise<{ ok: boolean; message: string }> {
    const sym = symbol.toUpperCase();
    return this.symbolQueue.runExclusive(sym, () =>
      this.attemptMomentumEntryUnlocked(sym, midPrice, spreadBps, triggerSource)
    );
  }

  private async attemptMomentumEntryUnlocked(
    sym: string,
    midPrice: number,
    spreadBps: number,
    triggerSource: 'AUTO_SCREENER' | 'MANUAL_SIMULATION'
  ): Promise<{ ok: boolean; message: string }> {
    const apiWeight = this.binance.getApiWeightStatus();
    if (apiWeight.throttled) {
      const reason = `API Weight Guard aktif (${apiWeight.usedWeight1m}/${apiWeight.maxWeight1m}, ${apiWeight.utilizationPct}% >= ${apiWeight.limitPct}%). Entry baru ditahan sementara.`;
      this.log('WARN', 'ApiWeightGuard', `Entry ${sym} ditahan: ${reason}`);
      return { ok: false, message: reason };
    }

    const syncCooldownRem = this.symbolQueue.getCooldownRemainingSec(sym);
    if (syncCooldownRem > 0) {
      const reason = `Jeda sinkronisasi pasca-order untuk ${sym} masih aktif (${syncCooldownRem}d tersisa).`;
      this.log('WARN', 'SymbolQueue', reason);
      return { ok: false, message: reason };
    }

    const effCfg = resolveEffectiveSymbolConfig(this.config, sym);
    const ind = computeIndicators(this.candles.get(sym) ?? []);
    const isBlacklisted = this.config.pairBlacklist.includes(sym);
    const activeLock = this.protections.findActiveLock(sym);
    const { inFlightOrderCount, inFlightNotionalUsdt } = this.getInFlightMetrics();

    const risk = evaluateRiskGuardrails({
      config: effCfg,
      dailyPnlUsdt: this.dailyPnlUsdt,
      activePositionCount: this.activePositions.size,
      alreadyHasSymbolPosition: this.activePositions.has(sym) || this.inFlightEntryNotional.has(sym),
      balanceUsdt: this.balanceUsdt,
      spreadBps,
      rsi14: triggerSource === 'MANUAL_SIMULATION' ? Math.min(ind.rsi14, effCfg.maxRsiEntry - 1) : ind.rsi14,
      isBlacklisted,
      activeLockReason: activeLock ? `${activeLock.reason} (${activeLock.symbol})` : null,
      inFlightOrderCount,
      inFlightNotionalUsdt,
    });

    if (!risk.allowed) {
      if (this.dailyPnlUsdt <= -Math.abs(effCfg.maxDailyLossUsdt)) {
        this.circuitBreakerTripped = true;
        this.isRunning = false;
      }
      this.log('WARN', 'RiskGuard', `Entry ${sym} ditolak: ${risk.reason}`);
      return { ok: false, message: risk.reason ?? 'Ditolak oleh Risk Guardrails' };
    }

    // Portfolio Correlation Guard (Pearson r vs held positions) for automated screener entries
    if (triggerSource === 'AUTO_SCREENER' && this.activePositions.size > 0) {
      const candlesBySymbol: Record<string, CandlePoint[]> = {};
      for (const [k, v] of this.candles.entries()) {
        candlesBySymbol[k] = v;
      }
      const corr = evaluatePortfolioCorrelation({
        candidateSymbol: sym,
        openPositionSymbols: Array.from(this.activePositions.keys()),
        candlesBySymbol,
        maxAllowedCorrelation: this.config.maxPortfolioCorrelation,
      });
      if (corr.blocked && corr.correlatedWith) {
        const msg = `Korelasi portofolio tinggi (${sym} vs ${corr.correlatedWith}: r=${corr.maxCorrelation.toFixed(2)} >= ${this.config.maxPortfolioCorrelation.toFixed(2)}). Entry otomatis ditahan.`;
        this.log('WARN', 'CorrelationGuard', msg);
        return { ok: false, message: msg };
      }
    }

    const sizing = computeAdaptiveOrderQuote({
      mode: effCfg.positionSizingMode,
      fixedQuoteUsdt: effCfg.quoteOrderUsdt,
      balanceUsdt: this.balanceUsdt,
      price: midPrice,
      atr14: ind.atr14,
      riskPerTradePct: effCfg.riskPerTradePct,
      atrStopMultiplier: effCfg.atrStopMultiplier,
    });
    const orderQuoteUsdt = Math.max(10, sizing.quoteUsdt);

    const book = this.books.get(sym);
    const slippage = book
      ? book.estimateBuySlippageBps(orderQuoteUsdt)
      : { avgPrice: midPrice, slippageBps: 0 };
    const refPrice = slippage.avgPrice > 0 ? slippage.avgPrice : midPrice;

    // Reserve notional while BUY order is OPEN_IN_FLIGHT
    this.inFlightEntryNotional.set(sym, orderQuoteUsdt);
    const buyCid = buildClientOrderId('vol', sym);

    try {
      const buyFill = await this.binance.placeMarketBuy(
        sym,
        orderQuoteUsdt,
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
      this.balanceCache.applyOptimisticDelta('USDT', -(buyFill.quoteTotal + buyFee));
      this.totalFeesUsdt = Number((this.totalFeesUsdt + buyFee).toFixed(4));

      const positionId = crypto.randomUUID();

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
        tradeGroupId: positionId,
        isPartial: false,
      });

      let takeProfitPrice = Number(
        (buyFill.avgPrice * (1 + effCfg.takeProfitPct / 100)).toFixed(sym === 'XRPUSDT' ? 4 : 2)
      );
      let takeProfitOrderId: number | null = null;
      let tpSummary = '';

      if (effCfg.gridTakeProfitEnabled && effCfg.gridSellSteps.length > 0) {
        const maxGridPct = Math.max(...effCfg.gridSellSteps.map((s) => s.targetGainPct));
        takeProfitPrice = Number(
          (buyFill.avgPrice * (1 + maxGridPct / 100)).toFixed(sym === 'XRPUSDT' ? 4 : 2)
        );
        tpSummary = `Grid TP ${effCfg.gridSellSteps.length} level (maks +${maxGridPct}%)`;
      } else {
        // Place GTC Limit Take-Profit using actual executedQty and semantic CID
        const tpPrice = buyFill.avgPrice * (1 + effCfg.takeProfitPct / 100);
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
          timeoutSeconds: effCfg.orphanTimeoutSec,
        };
        if (!this.terminalOrders.isTerminal(tracked.orderId, tracked.clientOrderId)) {
          this.trackedOrders.set(tracked.orderId, tracked);
        }
        takeProfitPrice = tracked.price;
        takeProfitOrderId = tracked.orderId;
        tpSummary = `TP Limit #${tracked.orderId} @ ${tracked.price}`;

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
          tradeGroupId: positionId,
          isPartial: false,
        });
      }

      const trailingStopPrice = Number(
        (buyFill.avgPrice * (1 - effCfg.trailingStopPct / 100)).toFixed(sym === 'XRPUSDT' ? 4 : 2)
      );
      const pos: ActivePosition = {
        id: positionId,
        symbol: sym,
        entryPrice: buyFill.avgPrice,
        currentPrice: buyFill.avgPrice,
        quantity: buyFill.executedQty,
        initialQuantity: buyFill.executedQty,
        quoteSpent: buyFill.quoteTotal,
        highestPrice: buyFill.avgPrice,
        trailingStopPrice,
        breakevenLocked: false,
        takeProfitPrice,
        takeProfitOrderId,
        executedGridSteps: [],
        realizedPartialPnlUsdt: 0,
        unrealizedPnlUsdt: -Number((buyFee * 2).toFixed(2)),
        unrealizedPnlPct: -Number((effCfg.feeRatePct * 2).toFixed(2)),
        openedAt: Date.now(),
      };
      this.activePositions.set(sym, pos);
      this.db.savePosition(pos);

      this.symbolQueue.markOrderConfirmed(sym, this.config.postConfirmCooldownSec);

      const summary = `[${buyFill.transport}] BUY ${buyFill.executedQty} ${sym} @ ${buyFill.avgPrice} (${buyFill.clientOrderId}) | ${tpSummary} | Trail SL @ ${trailingStopPrice}`;
      this.log('EXEC', 'Execution', summary);
      void this.telegram.sendAlert(`ENTRY ${sym}\n${summary}`, { dedupeKey: `entry:${sym}`, force: true });
      this.broadcast();
      return { ok: true, message: summary };
    } catch (err) {
      this.handleExchangeError('Execution', `Eksekusi beli ${sym} gagal`, err);
      const msg = `Eksekusi beli ${sym} gagal: ${(err as Error).message}`;
      return { ok: false, message: msg };
    } finally {
      this.inFlightEntryNotional.delete(sym);
    }
  }

  private async closePosition(
    symbol: string,
    exitPrice: number,
    reason:
      | 'TAKE_PROFIT_FILLED'
      | 'GRID_TP_FINAL'
      | 'TRAILING_STOP_TRIGGERED'
      | 'BREAKEVEN_STOP_TRIGGERED'
      | 'TIME_STOP_TRIGGERED'
      | 'FORCE_SELL'
      | 'PANIC_EXIT'
  ): Promise<string> {
    const sym = symbol.toUpperCase();
    return this.symbolQueue.runExclusive(sym, () =>
      this.closePositionUnlocked(sym, exitPrice, reason)
    );
  }

  private async closePositionUnlocked(
    sym: string,
    exitPrice: number,
    reason:
      | 'TAKE_PROFIT_FILLED'
      | 'GRID_TP_FINAL'
      | 'TRAILING_STOP_TRIGGERED'
      | 'BREAKEVEN_STOP_TRIGGERED'
      | 'TIME_STOP_TRIGGERED'
      | 'FORCE_SELL'
      | 'PANIC_EXIT'
  ): Promise<string> {
    const pos = this.activePositions.get(sym);
    if (!pos) return `Tidak ada posisi aktif pada ${sym}.`;

    // Cancel pending Take-Profit limit order first if not already filled (including when switching to Grid TP mid-position)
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
      reason === 'PANIC_EXIT'
        ? 'pnc'
        : reason === 'FORCE_SELL'
          ? 'man'
          : reason === 'TAKE_PROFIT_FILLED' || reason === 'GRID_TP_FINAL'
            ? 'tp'
            : 'sl';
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
    this.balanceCache.applyOptimisticDelta('USDT', sellFill.quoteTotal - sellFee);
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
      isStopLoss:
        reason === 'TRAILING_STOP_TRIGGERED' ||
        (reason === 'BREAKEVEN_STOP_TRIGGERED' && netPnl < 0) ||
        (reason === 'TIME_STOP_TRIGGERED' && netPnl < 0),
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
      tradeGroupId: pos.id,
      exitReason: reason,
      isPartial: false,
    });

    this.symbolQueue.markOrderConfirmed(sym, this.config.postConfirmCooldownSec);

    const msg = `EXIT ${sym} (${reason}) | Qty ${sellFill.executedQty} @ ${sellFill.avgPrice} [${sellFill.clientOrderId}] | Net PnL: ${netPnl >= 0 ? '+' : ''}${netPnl.toFixed(2)} USDT`;
    this.log('EXEC', 'PositionManager', msg);
    void this.telegram.sendAlert(msg, { dedupeKey: `exit:${sym}:${reason}`, force: true });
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
    const existing = this.trackedOrders.get(orderId);
    if (!existing) return { ok: false, message: `Order #${orderId} tidak ditemukan.` };
    return this.symbolQueue.runExclusive(existing.symbol, async () => {
      const order = this.trackedOrders.get(orderId);
      if (!order) return { ok: false, message: `Order #${orderId} sudah selesai atau dibatalkan.` };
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
      this.symbolQueue.markOrderConfirmed(order.symbol, this.config.postConfirmCooldownSec);
      const msg = `Order #${orderId} [${order.clientOrderId}] (${order.symbol}) dibatalkan via ${cancelRes.transport}.`;
      this.log('WARN', 'OrderExecutor', msg);
      this.broadcast();
      return { ok: true, message: msg };
    });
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
    this.trailingBuy.clearAll();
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
    void this.telegram.sendAlert(summary, { dedupeKey: 'panic_exit', force: true });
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
    this.binance.setApiWeightLimitPct(merged.apiWeightLimitPct);
    this.protections.updateConfig(merged.protections);
    this.db.saveConfig(merged);
    void this.refreshExchangeFilters(false);
    this.log(
      'INFO',
      'Config',
      `Konfigurasi tervalidasi & disimpan: Threshold ${merged.gainThresholdPct}%, Order ${merged.quoteOrderUsdt} USDT, Trail SL ${merged.trailingStopPct}%, Trailing Buy ${merged.trailingBuyEnabled ? 'ON' : 'OFF'}, Grid TP ${merged.gridTakeProfitEnabled ? 'ON' : 'OFF'}.`
    );
    this.broadcast();
    return { ok: true, config: merged };
  }

  public upsertSymbolOverride(
    symbol: string,
    override: SymbolConfigOverride
  ): { ok: true; config: BotConfig } | { ok: false; issues: ValidationIssue[] } {
    const sym = symbol.trim().toUpperCase();
    const cleaned: SymbolConfigOverride = {};
    if (override.quoteOrderUsdt !== undefined) cleaned.quoteOrderUsdt = override.quoteOrderUsdt;
    if (override.takeProfitPct !== undefined) cleaned.takeProfitPct = override.takeProfitPct;
    if (override.trailingStopPct !== undefined) cleaned.trailingStopPct = override.trailingStopPct;
    if (override.gainThresholdPct !== undefined) cleaned.gainThresholdPct = override.gainThresholdPct;
    if (override.maxRsiEntry !== undefined) cleaned.maxRsiEntry = override.maxRsiEntry;
    if (override.trailingBuyEnabled !== undefined) cleaned.trailingBuyEnabled = Boolean(override.trailingBuyEnabled);
    if (override.trailingBuyReboundPct !== undefined) cleaned.trailingBuyReboundPct = override.trailingBuyReboundPct;
    if (override.gridTakeProfitEnabled !== undefined) {
      cleaned.gridTakeProfitEnabled = Boolean(override.gridTakeProfitEnabled);
    }

    const issues = validateSymbolOverride(sym, cleaned, this.config);
    if (issues.length > 0) return { ok: false, issues };

    this.config = {
      ...this.config,
      symbolOverrides: {
        ...this.config.symbolOverrides,
        [sym]: cleaned,
      },
    };
    this.db.saveConfig(this.config);
    this.log('INFO', 'Config', `Override konfigurasi khusus pair ${sym} disimpan.`);
    this.broadcast();
    return { ok: true, config: this.config };
  }

  public deleteSymbolOverride(symbol: string): { removed: boolean; config: BotConfig } {
    const sym = symbol.trim().toUpperCase();
    if (!this.config.symbolOverrides[sym]) {
      return { removed: false, config: this.config };
    }
    const nextOverrides = { ...this.config.symbolOverrides };
    delete nextOverrides[sym];
    this.config = { ...this.config, symbolOverrides: nextOverrides };
    this.db.saveConfig(this.config);
    this.log('INFO', 'Config', `Override khusus pair ${sym} dihapus (kembali ke default global).`);
    this.broadcast();
    return { removed: true, config: this.config };
  }

  public cancelTrailingBuyWatch(symbol: string): boolean {
    const sym = symbol.trim().toUpperCase();
    const removed = this.trailingBuy.cancel(sym);
    if (removed) {
      this.log('INFO', 'TrailingBuy', `Pantauan Trailing Buy untuk ${sym} dibatalkan oleh operator.`);
      this.broadcast();
    }
    return removed;
  }

  private validateExecutionMode(requested?: ExecutionMode): ExecutionMode {
    if (!requested) return this.config.executionMode;
    if (requested === 'PAPER') return 'PAPER';
    if (!this.binance.hasCredentials()) return 'PAPER';
    return requested;
  }

  private formatStatusText(): string {
    const prot = this.getProtections();
    const armedCount = this.trailingBuy.listWatches().length;
    return [
      `Status Engine: ${this.isRunning ? 'AKTIF' : 'DIJEDA'}${this.circuitBreakerTripped ? ' (CIRCUIT BREAKER)' : ''}`,
      `Mode Eksekusi: ${this.config.executionMode} | Feed: ${this.marketFeedSource}`,
      `Posisi Aktif: ${this.activePositions.size}/${this.config.maxConcurrentPositions} | Open Limit Orders: ${this.trackedOrders.size} | Trailing Buy Armed: ${armedCount}`,
      `Grid TP: ${this.config.gridTakeProfitEnabled ? `AKTIF (${this.config.gridSellSteps.length} level)` : 'OFF'} | Override Pair: ${Object.keys(this.config.symbolOverrides).length}`,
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

  public getAnalytics(): PerformanceSummary {
    return computePerformanceAnalytics(this.db.listTrades(200), this.initialBalanceUsdt);
  }

  public exportTradesCsv(): string {
    return tradesToCsv(this.db.listTrades(500));
  }

  private async fetchCandlesForBacktest(
    sym: string,
    interval: BacktestRequest['interval'],
    limit: number
  ): Promise<{ candles: CandlePoint[]; dataSource: 'BINANCE_HISTORICAL' | 'LOCAL_FALLBACK' }> {
    let candles: CandlePoint[] = [];
    let dataSource: 'BINANCE_HISTORICAL' | 'LOCAL_FALLBACK' = 'LOCAL_FALLBACK';

    try {
      const url = `https://api.binance.com/api/v3/klines?symbol=${encodeURIComponent(sym)}&interval=${encodeURIComponent(interval)}&limit=${limit}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(6000) });
      if (res.ok) {
        const rows = (await res.json()) as Array<Array<string | number>>;
        if (Array.isArray(rows) && rows.length >= 30) {
          candles = rows.map((r) => ({
            time: Math.floor(Number(r[0]) / 1000),
            open: parseFloat(String(r[1])),
            high: parseFloat(String(r[2])),
            low: parseFloat(String(r[3])),
            close: parseFloat(String(r[4])),
            volume: parseFloat(String(r[5])),
          }));
          dataSource = 'BINANCE_HISTORICAL';
        }
      }
    } catch {
      // Fallback gracefully to local candles if external API unreachable
    }

    if (candles.length < 30) {
      candles = [...(this.candles.get(sym) ?? [])];
      dataSource = 'LOCAL_FALLBACK';
    }

    return { candles, dataSource };
  }

  public async runHistoricalBacktest(req: BacktestRequest): Promise<BacktestResult> {
    const sym = req.symbol.trim().toUpperCase();
    const limit = Math.max(40, Math.min(500, Math.round(req.limit || 240)));
    const { candles, dataSource } = await this.fetchCandlesForBacktest(sym, req.interval, limit);

    const result = runBacktest(candles, { ...req, symbol: sym, limit }, this.config.protections, dataSource);
    this.log(
      'INFO',
      'Backtester',
      `Backtest ${sym} (${req.interval}, ${result.candleCount} candle, ${req.preset}) selesai: Return ${result.totalReturnPct >= 0 ? '+' : ''}${result.totalReturnPct}%, ${result.trades.length} transaksi.`
    );
    return result;
  }

  public async runHistoricalBacktestComparison(
    baseReq: Omit<BacktestRequest, 'preset'>
  ): Promise<BacktestComparisonResult> {
    const sym = baseReq.symbol.trim().toUpperCase();
    const limit = Math.max(40, Math.min(500, Math.round(baseReq.limit || 240)));
    const { candles, dataSource } = await this.fetchCandlesForBacktest(sym, baseReq.interval, limit);

    const result = runBacktestComparison(
      candles,
      { ...baseReq, symbol: sym, limit },
      this.config.protections,
      dataSource
    );
    this.log(
      'INFO',
      'Backtester',
      `Perbandingan 3 preset ${sym} (${baseReq.interval}, ${result.candleCount} candle) selesai — terbaik: ${result.bestPreset}.`
    );
    return result;
  }

  private async handleUserDataEvent(ev: UserDataStreamEvent): Promise<void> {
    if (ev.eventType === 'outboundAccountPosition' && Number.isFinite(ev.free)) {
      this.balanceCache.updateFromUserStream(ev.asset, ev.free, 0, ev.eventTime || Date.now());
      if (ev.asset === 'USDT') {
        this.balanceUsdt = Number(ev.free.toFixed(2));
        this.broadcast();
      }
      return;
    }

    if (ev.eventType !== 'executionReport') return;
    await this.symbolQueue.runExclusive(ev.symbol, async () => {
      const status = ev.orderStatus.toUpperCase();
      const tracked = this.trackedOrders.get(ev.orderId);

      if (status === 'FILLED' || status === 'CANCELED' || status === 'EXPIRED' || status === 'REJECTED') {
        this.terminalOrders.markTerminal(ev.orderId, ev.clientOrderId, ev.eventTime);
        if (tracked) {
          this.trackedOrders.delete(ev.orderId);
        }

      const pos = this.activePositions.get(ev.symbol);
      if (status === 'FILLED' && pos && pos.takeProfitOrderId === ev.orderId) {
        const fillPrice = ev.lastFilledPrice > 0 ? ev.lastFilledPrice : pos.takeProfitPrice;
        const quoteTotal = ev.cumulativeQuoteQty > 0 ? ev.cumulativeQuoteQty : fillPrice * pos.quantity;
        const sellFee = Number((quoteTotal * (this.config.feeRatePct / 100)).toFixed(4));
        const entryFee = Number((pos.quoteSpent * (this.config.feeRatePct / 100)).toFixed(4));
        const netPnl = Number((quoteTotal - pos.quoteSpent - sellFee - entryFee).toFixed(2));

        this.dailyPnlUsdt = Number((this.dailyPnlUsdt + netPnl).toFixed(2));
        this.totalFeesUsdt = Number((this.totalFeesUsdt + sellFee).toFixed(4));
        this.activePositions.delete(ev.symbol);
        this.db.deletePosition(ev.symbol);

        this.db.recordTrade({
          orderId: ev.orderId,
          clientOrderId: ev.clientOrderId,
          symbol: ev.symbol,
          side: 'SELL',
          price: fillPrice,
          quantity: ev.executedQty > 0 ? ev.executedQty : pos.quantity,
          feeUsdt: sellFee,
          pnlUsdt: netPnl,
          status: 'TAKE_PROFIT_FILLED_WS',
          transport: 'WS_FAST_PATH',
          timestamp: ev.eventTime,
          tradeGroupId: pos.id,
          exitReason: 'TAKE_PROFIT_FILLED_WS',
          isPartial: false,
        });
        this.log(
          'EXEC',
          'UserStream',
          `[executionReport] TP #${ev.orderId} (${ev.symbol}) FILLED @ ${fillPrice} | Net PnL: ${netPnl >= 0 ? '+' : ''}${netPnl.toFixed(2)} USDT`
        );
      } else if (status === 'CANCELED' || status === 'EXPIRED') {
        if (pos && pos.takeProfitOrderId === ev.orderId) {
          pos.takeProfitOrderId = null;
          this.db.savePosition(pos);
        }
        this.log('WARN', 'UserStream', `[executionReport] Order #${ev.orderId} (${ev.symbol}) -> ${status}`);
      }
        this.symbolQueue.markOrderConfirmed(ev.symbol, this.config.postConfirmCooldownSec);
        this.broadcast();
      } else if (status === 'PARTIALLY_FILLED') {
        this.log(
          'INFO',
          'UserStream',
          `[executionReport] Order #${ev.orderId} (${ev.symbol}) PARTIALLY_FILLED (${ev.executedQty} @ ${ev.lastFilledPrice})`
        );
        this.broadcast();
      }
    });
  }

  public getHardeningSnapshot(): ExchangeHardeningSnapshot {
    const universe = this.getActiveUniverseSymbols();
    return {
      apiWeight: this.binance.getApiWeightStatus(),
      exchangeFilters: this.binance.getExchangeFilterSnapshot(universe),
      concurrency: {
        queuedSymbolsCount: this.symbolQueue.getQueuedSymbolCount(),
        postConfirmCooldownSec: this.config.postConfirmCooldownSec,
        activeConfirmCooldowns: this.symbolQueue.getActiveCooldownSymbols(),
      },
      errorStats: { ...this.errorStats },
    };
  }

  public getHealthReadiness(wsClients = 0): HealthReadinessResponse {
    let dbOk = true;
    try {
      this.db.listTrades(1);
    } catch {
      dbOk = false;
    }
    const uptimeSec = Math.max(0, Math.floor((Date.now() - this.startedAt) / 1000));
    const prot = this.getProtections();
    const hardening = this.getHardeningSnapshot();
    return {
      status: dbOk && !this.circuitBreakerTripped && !hardening.apiWeight.throttled ? 'ok' : 'degraded',
      uptimeSec,
      executionMode: this.config.executionMode,
      marketFeedSource: this.marketFeedSource,
      wsApiConnected: this.binance.isWsApiConnected(),
      userDataStreamConnected: this.binance.isUserDataStreamConnected(),
      isRunning: this.isRunning,
      circuitBreakerTripped: this.circuitBreakerTripped,
      activePositions: this.activePositions.size,
      trackedOrders: this.trackedOrders.size,
      activeLocks: prot.locks.length,
      wsClients,
      dbOk,
      apiWeightUsed1m: hardening.apiWeight.usedWeight1m,
      apiWeightThrottled: hardening.apiWeight.throttled,
      exchangeFiltersCached: hardening.exchangeFilters.cachedSymbolsCount,
      serverTime: Date.now(),
    };
  }

  public getPrometheusMetrics(wsClients = 0): string {
    const uptimeSec = Math.max(0, Math.floor((Date.now() - this.startedAt) / 1000));
    return formatPrometheusMetrics(this.getSnapshot(), uptimeSec, wsClients);
  }

  public setOperatorAuthProvider(provider: () => boolean): void {
    this.operatorAuthProvider = provider;
  }

  public getProductionReadiness(operatorAuthConfigured?: boolean): ProductionReadinessReport {
    const hardening = this.getHardeningSnapshot();
    const backups = this.db.listBackups();
    return evaluateProductionReadiness({
      executionMode: this.config.executionMode,
      operatorAuthConfigured: operatorAuthConfigured ?? this.operatorAuthProvider(),
      binanceCredentialsConfigured: this.binance.hasCredentials(),
      protectionsEnabled: this.config.protections.enabled,
      maxDailyLossUsdt: this.config.maxDailyLossUsdt,
      apiWeightThrottled: hardening.apiWeight.throttled,
      apiWeightUtilizationPct: hardening.apiWeight.utilizationPct,
      exchangeFiltersSource: hardening.exchangeFilters.source,
      exchangeFiltersCached: hardening.exchangeFilters.cachedSymbolsCount,
      telegramConfigured: this.telegram.isConfigured(),
      backups,
      dbOk: this.db.isHealthy(),
      circuitBreakerTripped: this.circuitBreakerTripped,
    });
  }

  public createDatabaseBackup(maxKeep = 7): {
    created: BackupFileInfo;
    pruned: string[];
    backups: BackupFileInfo[];
  } {
    const res = this.db.createBackup(maxKeep);
    this.log(
      'INFO',
      'OpsBackup',
      `Snapshot SQLite WAL dibuat: ${res.created.filename} (${Math.max(1, Math.round(res.created.sizeBytes / 1024))} KB${res.pruned.length > 0 ? `, ${res.pruned.length} arsip lama dipangkas` : ''}).`
    );
    this.broadcast();
    return res;
  }

  private formatReadinessText(): string {
    const report = this.getProductionReadiness();
    const icon = (s: string) => (s === 'PASS' ? '[OK]' : s === 'WARN' ? '[WARN]' : '[FAIL]');
    const lines = [
      `Audit Kesiapan Produksi: ${report.verdict} (${report.score}/100)`,
      `Ringkasan: ${report.passCount} PASS · ${report.warnCount} WARN · ${report.failCount} FAIL | Arsip Backup: ${report.backups.length}`,
      ...report.checks.map((c) => `${icon(c.status)} ${c.label}: ${c.detail}`),
    ];
    return lines.join('\n');
  }

  private formatWatchesText(): string {
    const watches = this.trailingBuy.listWatches();
    if (watches.length === 0) {
      return `Trailing Buy Armed: 0 pair (fitur global: ${this.config.trailingBuyEnabled ? 'AKTIF' : 'OFF'}).`;
    }
    const now = Date.now();
    const lines = watches.map((w) => {
      const remSec = Math.max(0, Math.round((w.expiresAt - now) / 1000));
      return `- ${w.symbol}: dasar ${w.lowestPrice} | target rebound ${w.reboundTargetPrice} (+${w.reboundPct}%) | sisa ${remSec}d`;
    });
    return [`Trailing Buy Armed (${watches.length} pair):`, ...lines].join('\n');
  }

  private formatHealthText(): string {
    const h = this.getHealthReadiness(0);
    const hardening = this.getHardeningSnapshot();
    const hrs = Math.floor(h.uptimeSec / 3600);
    const mins = Math.floor((h.uptimeSec % 3600) / 60);
    const secs = h.uptimeSec % 60;
    return [
      `Kesehatan Sistem: ${h.status.toUpperCase()} | Uptime: ${hrs}j ${mins}m ${secs}d`,
      `Mode: ${h.executionMode} | Feed: ${h.marketFeedSource}`,
      `WS Execution API: ${h.wsApiConnected ? 'TERHUBUNG' : 'OFF'} | User Data Stream: ${h.userDataStreamConnected ? 'TERHUBUNG' : 'OFF (Paper/No Key)'}`,
      `API Weight 1m: ${hardening.apiWeight.usedWeight1m}/${hardening.apiWeight.maxWeight1m} (${hardening.apiWeight.utilizationPct}%) | Filter Cache: ${hardening.exchangeFilters.cachedSymbolsCount} pair (${hardening.exchangeFilters.source})`,
      `Position Sizing: ${this.config.positionSizingMode} (Risk ${this.config.riskPerTradePct}%, ATR ${this.config.atrStopMultiplier}x) | SQLite: ${h.dbOk ? 'OK' : 'ERROR'}`,
    ].join('\n');
  }

  public async reconcileExchangeState(initiator = 'Operator'): Promise<ReconciliationReport> {
    const symbols = this.getActiveUniverseSymbols();
    const driftWarnings: string[] = [];
    let exchangeOpenOrders = 0;
    let prunedStaleOrders = 0;
    let syncedTrades = 0;
    let degraded = false;

    if (this.config.executionMode === 'PAPER' || !this.binance.hasCredentials()) {
      // Verify local consistency between activePositions and trackedOrders
      for (const [orderId, ord] of Array.from(this.trackedOrders.entries())) {
        if (this.terminalOrders.isTerminal(orderId, ord.clientOrderId)) {
          this.trackedOrders.delete(orderId);
          prunedStaleOrders++;
          driftWarnings.push(`Order terminal #${orderId} (${ord.symbol}) dibersihkan dari pelacak lokal.`);
        }
      }
      for (const pos of this.activePositions.values()) {
        if (pos.takeProfitOrderId && !this.trackedOrders.has(pos.takeProfitOrderId)) {
          driftWarnings.push(`Posisi ${pos.symbol} memiliki referensi TP #${pos.takeProfitOrderId} yang tidak lagi terbuka.`);
        }
      }
      exchangeOpenOrders = this.trackedOrders.size;
    } else {
      for (const sym of symbols) {
        try {
          const remoteOpen = await this.binance.fetchOpenOrders(sym);
          exchangeOpenOrders += remoteOpen.length;
          const remoteIds = new Set(remoteOpen.map((o) => Number(o.orderId)));

          for (const [orderId, ord] of Array.from(this.trackedOrders.entries())) {
            if (ord.symbol === sym && !remoteIds.has(orderId)) {
              this.terminalOrders.markTerminal(orderId, ord.clientOrderId);
              this.trackedOrders.delete(orderId);
              prunedStaleOrders++;
              driftWarnings.push(`Order lokal #${orderId} (${sym}) tidak ditemukan di Binance — ditandai terminal.`);
            }
          }

          const recent = await this.binance.fetchMyTradesBounded(sym, 2);
          syncedTrades += recent.length;
        } catch (err) {
          degraded = true;
          driftWarnings.push(`Gagal rekonsiliasi ${sym}: ${(err as Error).message}`);
        }
      }
    }

    const status: ReconciliationReport['status'] = degraded
      ? 'DEGRADED'
      : prunedStaleOrders > 0 || driftWarnings.length > 0
        ? 'DRIFT_RESOLVED'
        : 'CLEAN';

    const report: ReconciliationReport = {
      timestamp: Date.now(),
      mode: this.config.executionMode,
      initiator,
      checkedSymbols: symbols.length,
      exchangeOpenOrders,
      localTrackedOrders: this.trackedOrders.size,
      prunedStaleOrders,
      syncedTrades,
      driftWarnings,
      status,
    };

    this.lastReconciliation = report;
    this.log(
      status === 'DEGRADED' ? 'WARN' : 'INFO',
      'Reconciler',
      `Rekonsiliasi (${initiator}/${report.mode}): ${status} · ${symbols.length} pair, ${prunedStaleOrders} order stale dibersihkan.`
    );
    this.broadcast();
    return report;
  }

  private formatPerformanceText(): string {
    const perf = this.getAnalytics();
    const pf = perf.profitFactor !== null ? perf.profitFactor.toFixed(2) : 'N/A';
    const lines = [
      `Ringkasan Performa (${perf.closedTrades} transaksi tertutup):`,
      `Win Rate: ${perf.winRatePct.toFixed(1)}% (${perf.wins}W / ${perf.losses}L) | Profit Factor: ${pf}`,
      `Net PnL: ${perf.netPnlUsdt >= 0 ? '+' : ''}${perf.netPnlUsdt.toFixed(2)} USDT | Expectancy: ${perf.expectancyUsdt >= 0 ? '+' : ''}${perf.expectancyUsdt.toFixed(2)} USDT`,
      `Max Drawdown: ${perf.maxDrawdownPct.toFixed(2)}% | Max Loss Streak: ${perf.maxConsecutiveLosses}`,
    ];
    if (perf.bySymbol.length > 0) {
      lines.push('Breakdown Pair:');
      for (const s of perf.bySymbol.slice(0, 5)) {
        lines.push(`- ${s.symbol}: ${s.netPnlUsdt >= 0 ? '+' : ''}${s.netPnlUsdt.toFixed(2)} USDT (${s.trades} tr, WR ${s.winRatePct}%)`);
      }
    }
    return lines.join('\n');
  }

  private formatStrategyText(): string {
    const sym = this.selectedSymbol;
    const ind = computeIndicators(this.candles.get(sym) ?? []);
    return [
      `Preset Strategi Aktif: ${this.config.strategyPreset}`,
      `Pair Fokus (${sym}): EMA9 ${ind.ema9} vs EMA21 ${ind.ema21} (${ind.ema9 >= ind.ema21 ? 'BULLISH' : 'BEARISH'})`,
      `RSI-14: ${ind.rsi14} | MACD Hist: ${ind.macdHistogram} | ADX-14: ${ind.adx14} | Vol Spike: ${ind.volumeSpikeRatio}x`,
      `TP: +${this.config.takeProfitPct}% | Trailing SL: -${this.config.trailingStopPct}% | Ambang 5m: +${this.config.gainThresholdPct}%`,
    ].join('\n');
  }

  private formatReconciliationText(r: ReconciliationReport): string {
    const lines = [
      `Laporan Rekonsiliasi (${r.status} · Mode ${r.mode}):`,
      `Pair diperiksa: ${r.checkedSymbols} | Exchange Open: ${r.exchangeOpenOrders} | Lokal Tracked: ${r.localTrackedOrders}`,
      `Order stale dibersihkan: ${r.prunedStaleOrders} | Trade tersinkron: ${r.syncedTrades}`,
    ];
    if (r.driftWarnings.length > 0) {
      lines.push('Catatan:', ...r.driftWarnings.slice(0, 4).map((w) => `- ${w}`));
    }
    return lines.join('\n');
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

    const candlesBySymbol: Record<string, CandlePoint[]> = {};
    for (const sym of universeSymbols) {
      candlesBySymbol[sym] = this.candles.get(sym) ?? [];
    }
    const openPositionSymbols = Array.from(this.activePositions.keys());

    const tickers: SymbolTicker[] = universeSymbols.map((sym) => {
      const book = this.books.get(sym);
      const snap = book?.getSnapshot(1);
      const series = candlesBySymbol[sym] ?? [];
      const ind = computeIndicators(series);
      const price = snap?.midPrice ?? series[series.length - 1]?.close ?? 0;
      const gain5m = this.change5m.get(sym) ?? 0;
      const activeLock = this.protections.findActiveLock(sym, now);
      const blacklisted = this.config.pairBlacklist.includes(sym);
      const retained = !this.config.symbols.includes(sym) && this.activePositions.has(sym);
      const stratEval = evaluateStrategySignal({
        preset: this.config.strategyPreset,
        candles: series,
        indicators: ind,
        recentGainPct: gain5m,
        gainThresholdPct: this.config.gainThresholdPct,
        maxRsiEntry: this.config.maxRsiEntry,
      });
      const regime = classifyMarketRegime(ind, price);
      const volZ = computeVolumeZScore(series);
      const corr = evaluatePortfolioCorrelation({
        candidateSymbol: sym,
        openPositionSymbols,
        candlesBySymbol,
        maxAllowedCorrelation: this.config.maxPortfolioCorrelation,
      });
      return {
        symbol: sym,
        price,
        change5mPct: gain5m,
        change24hPct: this.change24h.get(sym) ?? 0,
        volume24hUsdt: this.volume24h.get(sym) ?? 0,
        spreadBps: Number((snap?.spreadBps ?? 0).toFixed(2)),
        indicators: ind,
        cooldownUntil: this.detector.getCooldownUntil(sym),
        signalTriggered: !blacklisted && !activeLock && !corr.blocked && stratEval.triggered,
        locked: activeLock !== null,
        lockReason: activeLock?.reason ?? null,
        blacklisted,
        retained,
        regime,
        volumeZScore: volZ.zScore,
        portfolioCorrelation: corr.maxCorrelation,
        correlatedWith: corr.correlatedWith,
        correlationBlocked: corr.blocked,
      };
    });

    const activeBook = this.books.get(this.selectedSymbol) ?? this.books.values().next().value!;

    const tradeHistory = this.db.listTrades(40);
    const analytics = computePerformanceAnalytics(this.db.listTrades(200), this.initialBalanceUsdt);

    return {
      isRunning: this.isRunning,
      circuitBreakerTripped: this.circuitBreakerTripped,
      executionMode: this.config.executionMode,
      marketFeedSource: this.marketFeedSource,
      wsApiConnected: this.binance.isWsApiConnected(),
      userDataStreamConnected: this.binance.isUserDataStreamConnected(),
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
      hardening: this.getHardeningSnapshot(),
      balanceCache: this.balanceCache.getSnapshot(now),
      analytics,
      lastReconciliation: this.lastReconciliation,
      tickers,
      activeDepth: activeBook.getSnapshot(10),
      candlesBySymbol,
      trackedOrders: Array.from(this.trackedOrders.values()),
      activePositions: Array.from(this.activePositions.values()),
      trailingBuyWatches: this.trailingBuy.listWatches(now),
      tradeHistory,
      logs: [...this.logs],
      telegram: this.telegram.getStatus(),
      serverTime: now,
    };
  }

  /**
   * 4-stage read-only Go-Live credential & clock-offset probe (never places any order).
   */
  public async runSignedCredentialProbe(): Promise<SignedProbeReport> {
    const mode = this.config.executionMode;
    const hasCreds = this.binance.hasCredentials();
    const steps: SignedProbeStep[] = [];

    // 1. Credential presence
    steps.push({
      id: 'credentials',
      label: 'Kredensial Binance API (Env / Vault)',
      status: hasCreds ? 'PASS' : mode === 'PAPER' ? 'WARN' : 'FAIL',
      detail: hasCreds
        ? `BINANCE_API_KEY & BINANCE_API_SECRET terdeteksi (${this.binance.isTestnet() ? 'Testnet' : 'Mainnet'}).`
        : mode === 'PAPER'
          ? 'Kredensial belum disetel (wajar untuk mode PAPER sandbox).'
          : 'BINANCE_API_KEY / BINANCE_API_SECRET kosong pada mode non-PAPER.',
    });

    // 2. Offline HMAC-SHA256 self-test
    const secretForTest = hasCreds ? this.binance.getApiSecretForProbe() : 'offline-paper-probe-secret';
    const hmacCheck = runHmacSelfTest(secretForTest);
    steps.push({
      id: 'hmac_selftest',
      label: 'Self-Test Tanda Tangan HMAC-SHA256',
      status: hmacCheck.ok ? 'PASS' : 'FAIL',
      detail: hasCreds
        ? hmacCheck.detail
        : `${hmacCheck.detail} (kunci uji offline — kredensial asli belum disetel).`,
    });

    // 3. Server clock offset (-1021 recvWindow guard)
    const clockRes = await this.binance.measureServerClockOffset(mode);
    if (clockRes.ok && clockRes.offsetMs !== null) {
      const clockStep = evaluateClockOffset(clockRes.offsetMs, 1000);
      clockStep.detail = `${clockStep.detail} (RTT ${clockRes.rttMs} ms · ${clockRes.host})`;
      steps.push(clockStep);
    } else {
      steps.push({
        id: 'clock_offset',
        label: 'Sinkronisasi Jam Server (-1021 Guard)',
        status: mode === 'PAPER' ? 'WARN' : 'FAIL',
        detail: `Endpoint /api/v3/time tidak terjangkau (${clockRes.error ?? 'timeout'}).`,
      });
    }

    // 4. Signed read-only /api/v3/account probe (only when credentials exist and not PAPER)
    if (mode === 'PAPER' || !hasCreds) {
      steps.push({
        id: 'account_read',
        label: 'Signed Read-Only /api/v3/account',
        status: 'SKIP',
        detail: 'Dilewati karena berjalan dalam mode PAPER atau kredensial Binance belum dikonfigurasi.',
      });
    } else {
      const acctRes = await this.binance.probeSignedAccountRead();
      if (acctRes.ok && typeof acctRes.usdtFree === 'number') {
        this.balanceCache.updateFromRest([{ asset: 'USDT', free: acctRes.usdtFree }]);
      }
      steps.push({
        id: 'account_read',
        label: 'Signed Read-Only /api/v3/account',
        status: acctRes.ok ? 'PASS' : 'FAIL',
        detail: acctRes.ok
          ? `Akses akun lulus (canTrade=${acctRes.canTrade ? 'YA' : 'TIDAK'}, USDT free=${(acctRes.usdtFree ?? 0).toFixed(2)}).`
          : `Gagal membaca akun ter-sign: ${acctRes.error ?? 'unknown error'}.`,
      });
    }

    return buildSignedProbeReport({
      mode,
      steps,
      clockOffsetMs: clockRes.ok ? clockRes.offsetMs : null,
    });
  }

  /**
   * Exercises Spot order builders, Binance filter quantization, and semantic clientOrderId
   * with a stubbed transport (0 orders transmitted).
   */
  public runOrderDryRun(input?: {
    symbol?: string;
    quoteOrderUsdt?: number;
    takeProfitPct?: number;
    referencePrice?: number;
  }): OrderDryRunReport {
    const sym = (input?.symbol?.trim().toUpperCase() || this.selectedSymbol || 'BTCUSDT');
    const effCfg = resolveEffectiveSymbolConfig(this.config, sym);
    const filter = this.binance.getSymbolFilter(sym);
    const book = this.books.get(sym);
    const livePrice = book?.getSnapshot(1).midPrice ?? INITIAL_BASE_PRICES[sym] ?? 100;
    const refPrice =
      typeof input?.referencePrice === 'number' && Number.isFinite(input.referencePrice) && input.referencePrice > 0
        ? input.referencePrice
        : livePrice;
    const quoteOrderUsdt =
      typeof input?.quoteOrderUsdt === 'number' && Number.isFinite(input.quoteOrderUsdt) && input.quoteOrderUsdt > 0
        ? input.quoteOrderUsdt
        : effCfg.quoteOrderUsdt;
    const takeProfitPct =
      typeof input?.takeProfitPct === 'number' && Number.isFinite(input.takeProfitPct) && input.takeProfitPct > 0
        ? input.takeProfitPct
        : effCfg.takeProfitPct;

    return runOrderDryRunProbe({
      symbol: sym,
      referencePrice: refPrice,
      quoteOrderUsdt,
      takeProfitPct,
      filter: {
        tickSize: filter.tickSize,
        stepSize: filter.stepSize,
        minNotional: filter.minNotional,
      },
      apiSecret: this.binance.hasCredentials() ? this.binance.getApiSecretForProbe() : undefined,
    });
  }

  /**
   * Compares live `.env` and `binance_custom_bot/config/creds.yaml` against their `.example`
   * templates with automatic redaction of secrets.
   */
  public runConfigDriftAudit(): ConfigDriftReport {
    const root = process.cwd();
    const envLivePath = path.join(root, '.env');
    const envExPath = path.join(root, '.env.example');
    const credsLivePath = path.join(root, 'binance_custom_bot', 'config', 'creds.yaml');
    const credsExPath = path.join(root, 'binance_custom_bot', 'config', 'creds.yaml.example');

    const envLiveExists = fs.existsSync(envLivePath);
    const envExExists = fs.existsSync(envExPath);
    const credsLiveExists = fs.existsSync(credsLivePath);
    const credsExExists = fs.existsSync(credsExPath);

    const envReport = compareConfigKeyMaps({
      name: 'Node.js Web Console (.env)',
      livePath: '.env',
      examplePath: '.env.example',
      liveExists: envLiveExists,
      exampleExists: envExExists,
      liveMap: envLiveExists ? parseEnvText(fs.readFileSync(envLivePath, 'utf8')) : {},
      exampleMap: envExExists ? parseEnvText(fs.readFileSync(envExPath, 'utf8')) : {},
    });

    const credsReport = compareConfigKeyMaps({
      name: 'Python Bare-Metal (creds.yaml)',
      livePath: 'binance_custom_bot/config/creds.yaml',
      examplePath: 'binance_custom_bot/config/creds.yaml.example',
      liveExists: credsLiveExists,
      exampleExists: credsExExists,
      liveMap: credsLiveExists ? parseSimpleYamlKeys(fs.readFileSync(credsLivePath, 'utf8')) : {},
      exampleMap: credsExExists ? parseSimpleYamlKeys(fs.readFileSync(credsExPath, 'utf8')) : {},
    });

    return buildConfigDriftReport([envReport, credsReport]);
  }
}
