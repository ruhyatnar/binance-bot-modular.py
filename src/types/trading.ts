export type ExecutionMode = 'PAPER' | 'TESTNET' | 'MAINNET';
export type TransportPath = 'WS_FAST_PATH' | 'REST_FALLBACK' | 'PAPER_SIM';
export type MarketFeedSource = 'BINANCE_LIVE_WS' | 'SIMULATED_FEED';

export type OrderLifecycleStatus =
  | 'OPEN_IN_FLIGHT'
  | 'OPEN'
  | 'CANCEL_IN_FLIGHT'
  | 'FILLED'
  | 'CANCELED'
  | 'EXPIRED';

export type ClientOrderPrefix = 'vol' | 'tp' | 'sl' | 'man' | 'pnc';

export interface CandlePoint {
  time: number; // Unix seconds
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface OrderBookLevel {
  price: number;
  quantity: number;
  total: number;
}

export interface DepthSnapshot {
  symbol: string;
  bids: OrderBookLevel[];
  asks: OrderBookLevel[];
  bestBid: number;
  bestAsk: number;
  midPrice: number;
  spreadBps: number;
  totalBidLevels: number;
  totalAskLevels: number;
  orphansPruned: number;
  lastUpdated: number;
}

export interface IndicatorSnapshot {
  rsi14: number;
  atr14: number;
  bbUpper: number;
  bbMiddle: number;
  bbLower: number;
}

export interface SymbolTicker {
  symbol: string;
  price: number;
  change5mPct: number;
  change24hPct: number;
  volume24hUsdt: number;
  spreadBps: number;
  indicators: IndicatorSnapshot;
  cooldownUntil: number;
  signalTriggered: boolean;
  locked: boolean;
  lockReason: string | null;
  blacklisted: boolean;
  retained: boolean;
}

export interface TrackedOrder {
  orderId: number;
  clientOrderId: string;
  originLabel: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  type: 'MARKET' | 'LIMIT';
  price: number;
  quantity: number;
  status: OrderLifecycleStatus;
  transport: TransportPath;
  createdAt: number; // ms
  timeoutSeconds: number;
}

export interface ActivePosition {
  id: string;
  symbol: string;
  entryPrice: number;
  currentPrice: number;
  quantity: number;
  quoteSpent: number;
  highestPrice: number;
  trailingStopPrice: number;
  takeProfitPrice: number;
  takeProfitOrderId: number | null;
  unrealizedPnlUsdt: number;
  unrealizedPnlPct: number;
  openedAt: number;
}

export interface TradeAuditRecord {
  id?: number;
  orderId: number;
  clientOrderId?: string | null;
  symbol: string;
  side: 'BUY' | 'SELL';
  price: number;
  quantity: number;
  feeUsdt: number;
  pnlUsdt: number | null;
  status: string;
  transport: string;
  timestamp: number;
}

export interface ProtectionsConfig {
  enabled: boolean;
  cooldownCandles: number;
  stoplossGuardLimit: number;
  stoplossGuardLookbackMins: number;
  stoplossGuardStopMins: number;
  maxDrawdownStopPct: number;
}

export type PairLockSource = 'MANUAL' | 'COOLDOWN' | 'STOPLOSS_GUARD' | 'MAX_DRAWDOWN';

export interface PairLock {
  id: string;
  symbol: string; // e.g. 'ETHUSDT' or '*' for global lock
  reason: string;
  source: PairLockSource;
  lockedAt: number; // ms
  lockUntil: number; // ms
}

export interface ProtectionGuardStatus {
  name: 'CooldownPeriod' | 'StoplossGuard' | 'MaxDrawdown';
  enabled: boolean;
  triggered: boolean;
  summary: string;
}

export interface ProtectionsSnapshot {
  enabled: boolean;
  guards: ProtectionGuardStatus[];
  locks: PairLock[];
}

export interface ValidationIssue {
  field: string;
  message: string;
}

export interface ApiErrorEnvelope {
  error: {
    code: string;
    message: string;
    details?: {
      issues?: ValidationIssue[];
      [key: string]: unknown;
    };
  };
}

export interface BotConfig {
  symbols: string[];
  pairBlacklist: string[];
  gainThresholdPct: number;
  rollingWindowSec: number;
  quoteOrderUsdt: number;
  takeProfitPct: number;
  trailingStopPct: number;
  orphanTimeoutSec: number;
  maxConcurrentPositions: number;
  maxDailyLossUsdt: number;
  maxSpreadBps: number;
  maxRsiEntry: number;
  cooldownSeconds: number;
  feeRatePct: number;
  executionMode: ExecutionMode;
  protections: ProtectionsConfig;
}

export interface LogEntry {
  id: string;
  timestamp: number;
  level: 'INFO' | 'SIGNAL' | 'EXEC' | 'WARN' | 'ERROR';
  module: string;
  message: string;
}

export interface TelegramMessage {
  id: string;
  direction: 'INCOMING' | 'OUTGOING';
  command?: string;
  text: string;
  source: 'TELEGRAM_LIVE' | 'RPC_CONSOLE' | 'ALERT';
  timestamp: number;
}

export interface TelegramStatus {
  configured: boolean;
  pollingActive: boolean;
  chatIdMasked: string | null;
  messages: TelegramMessage[];
}

export interface SystemSnapshot {
  isRunning: boolean;
  circuitBreakerTripped: boolean;
  executionMode: ExecutionMode;
  marketFeedSource: MarketFeedSource;
  wsApiConnected: boolean;
  binanceCredentialsConfigured: boolean;
  selectedSymbol: string;
  balanceUsdt: number;
  initialBalanceUsdt: number;
  dailyPnlUsdt: number;
  dailyDrawdownPct: number;
  inFlightNotionalUsdt: number;
  totalFeesUsdt: number;
  config: BotConfig;
  protections: ProtectionsSnapshot;
  tickers: SymbolTicker[];
  activeDepth: DepthSnapshot;
  candlesBySymbol: Record<string, CandlePoint[]>;
  trackedOrders: TrackedOrder[];
  activePositions: ActivePosition[];
  tradeHistory: TradeAuditRecord[];
  logs: LogEntry[];
  telegram: TelegramStatus;
  serverTime: number;
}

export interface AuthStatusResponse {
  requiresSetup: boolean;
  envPasscodeActive: boolean;
  authenticated: boolean;
}

export interface PythonBundleFileMeta {
  path: string;
  category: string;
  sizeBytes: number;
}
