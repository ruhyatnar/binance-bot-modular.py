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

export type StrategyPreset = 'VOLATILITY_BREAKOUT' | 'EMA_MACD_TREND' | 'BB_MEAN_REVERSION';
export type PositionSizingMode = 'FIXED_QUOTE' | 'ATR_RISK_SCALED';
export type MarketRegime = 'TRENDING_UP' | 'TRENDING_DOWN' | 'HIGH_VOLATILITY' | 'RANGING';

export interface BalanceCacheSnapshot {
  source: 'WS_STREAM' | 'REST_SYNC' | 'PAPER_SIM' | 'UNINITIALIZED';
  usdtFree: number;
  usdtLocked: number;
  lastUpdatedAt: number | null;
  ageMs: number | null;
  stale: boolean;
  wsHits: number;
  restFallbacks: number;
}

export interface IndicatorSnapshot {
  rsi14: number;
  atr14: number;
  bbUpper: number;
  bbMiddle: number;
  bbLower: number;
  ema9: number;
  ema21: number;
  macdLine: number;
  macdSignal: number;
  macdHistogram: number;
  adx14: number;
  volumeSpikeRatio: number;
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
  regime?: MarketRegime;
  volumeZScore?: number;
  portfolioCorrelation?: number;
  correlatedWith?: string | null;
  correlationBlocked?: boolean;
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
  initialQuantity?: number;
  quoteSpent: number;
  highestPrice: number;
  trailingStopPrice: number;
  breakevenLocked?: boolean;
  takeProfitPrice: number;
  takeProfitOrderId: number | null;
  executedGridSteps?: number[];
  realizedPartialPnlUsdt?: number;
  unrealizedPnlUsdt: number;
  unrealizedPnlPct: number;
  openedAt: number;
}

export interface GridSellStep {
  stepIndex: number;
  targetGainPct: number;
  sellSharePct: number;
}

export interface SymbolConfigOverride {
  quoteOrderUsdt?: number;
  takeProfitPct?: number;
  trailingStopPct?: number;
  gainThresholdPct?: number;
  maxRsiEntry?: number;
  trailingBuyEnabled?: boolean;
  trailingBuyReboundPct?: number;
  gridTakeProfitEnabled?: boolean;
}

export interface TrailingBuyWatch {
  symbol: string;
  triggerPrice: number;
  currentPrice: number;
  lowestPrice: number;
  reboundPct: number;
  reboundTargetPrice: number;
  reason: string;
  armedAt: number;
  expiresAt: number;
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
  tradeGroupId?: string | null;
  exitReason?: string | null;
  isPartial?: boolean;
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

export interface EquityPoint {
  timestamp: number;
  equity: number;
  pnl: number;
}

export interface SymbolPerformanceBreakdown {
  symbol: string;
  trades: number;
  wins: number;
  winRatePct: number;
  netPnlUsdt: number;
  feesUsdt: number;
}

export interface PerformanceSummary {
  totalTrades: number;
  closedTrades: number;
  rawExitLegs?: number;
  wins: number;
  losses: number;
  breakeven?: number;
  winRatePct: number;
  grossProfitUsdt: number;
  grossLossUsdt: number;
  netPnlUsdt: number;
  totalFeesUsdt: number;
  profitFactor: number | null;
  expectancyUsdt: number;
  avgWinUsdt: number;
  avgLossUsdt: number;
  maxDrawdownUsdt: number;
  maxDrawdownPct: number;
  maxConsecutiveLosses: number;
  bestTradeUsdt: number;
  worstTradeUsdt: number;
  equityCurve: EquityPoint[];
  bySymbol: SymbolPerformanceBreakdown[];
}

export type BacktestInterval = '1m' | '5m' | '15m' | '1h';

export interface BacktestRequest {
  symbol: string;
  interval: BacktestInterval;
  limit: number;
  preset: StrategyPreset;
  initialCapitalUsdt: number;
  quoteOrderUsdt: number;
  takeProfitPct: number;
  trailingStopPct: number;
  gainThresholdPct: number;
  maxRsiEntry: number;
  feeRatePct: number;
  slippageBps: number;
  enableProtections: boolean;
  breakevenLockEnabled?: boolean;
  breakevenTriggerPct?: number;
  breakevenOffsetPct?: number;
  maxHoldMinutes?: number;
}

export interface BacktestTrade {
  id: number;
  symbol: string;
  entryTime: number;
  exitTime: number;
  entryPrice: number;
  exitPrice: number;
  quantity: number;
  feeUsdt: number;
  pnlUsdt: number;
  pnlPct: number;
  exitReason: 'TAKE_PROFIT' | 'TRAILING_STOP' | 'BREAKEVEN_STOP' | 'TIME_STOP' | 'END_OF_DATA';
  entryReason: string;
}

export interface BacktestResult {
  symbol: string;
  interval: BacktestInterval;
  preset: StrategyPreset;
  candleCount: number;
  dataSource: 'BINANCE_HISTORICAL' | 'LOCAL_FALLBACK';
  initialCapitalUsdt: number;
  finalEquityUsdt: number;
  totalReturnPct: number;
  performance: PerformanceSummary;
  trades: BacktestTrade[];
  protectionTriggers: number;
}

export interface BacktestComparisonRow {
  preset: StrategyPreset;
  totalReturnPct: number;
  finalEquityUsdt: number;
  trades: number;
  winRatePct: number;
  profitFactor: number | null;
  expectancyUsdt: number;
  maxDrawdownPct: number;
  protectionTriggers: number;
}

export interface BacktestComparisonResult {
  symbol: string;
  interval: BacktestInterval;
  candleCount: number;
  dataSource: 'BINANCE_HISTORICAL' | 'LOCAL_FALLBACK';
  bestPreset: StrategyPreset;
  rows: BacktestComparisonRow[];
}

export interface HealthReadinessResponse {
  status: 'ok' | 'degraded';
  uptimeSec: number;
  executionMode: ExecutionMode;
  marketFeedSource: MarketFeedSource;
  wsApiConnected: boolean;
  userDataStreamConnected: boolean;
  isRunning: boolean;
  circuitBreakerTripped: boolean;
  activePositions: number;
  trackedOrders: number;
  activeLocks: number;
  wsClients: number;
  dbOk: boolean;
  apiWeightUsed1m: number;
  apiWeightThrottled: boolean;
  exchangeFiltersCached: number;
  serverTime: number;
}

export interface ExchangeFilterSummary {
  symbol: string;
  tickSize: number;
  stepSize: number;
  minNotional: number;
}

export interface ExchangeHardeningSnapshot {
  apiWeight: {
    usedWeight1m: number;
    maxWeight1m: number;
    limitPct: number;
    utilizationPct: number;
    throttled: boolean;
    lastUpdated: number;
  };
  exchangeFilters: {
    cachedSymbolsCount: number;
    source: 'BINANCE_EXCHANGE_INFO' | 'DEFAULT_FALLBACK';
    lastRefreshedAt: number | null;
    ttlSec: number;
    activeFilters: ExchangeFilterSummary[];
  };
  concurrency: {
    queuedSymbolsCount: number;
    postConfirmCooldownSec: number;
    activeConfirmCooldowns: Array<{ symbol: string; remainingSec: number }>;
  };
  errorStats: {
    transientCount: number;
    fatalCount: number;
    lastErrorCode: string | null;
    lastErrorMessage: string | null;
    lastErrorSeverity: 'TRANSIENT' | 'FATAL' | null;
    lastErrorAt: number | null;
  };
}

export interface ReconciliationReport {
  timestamp: number;
  mode: ExecutionMode;
  initiator: string;
  checkedSymbols: number;
  exchangeOpenOrders: number;
  localTrackedOrders: number;
  prunedStaleOrders: number;
  syncedTrades: number;
  driftWarnings: string[];
  status: 'CLEAN' | 'DRIFT_RESOLVED' | 'DEGRADED';
}

export interface BotConfig {
  symbols: string[];
  pairBlacklist: string[];
  strategyPreset: StrategyPreset;
  positionSizingMode: PositionSizingMode;
  riskPerTradePct: number;
  atrStopMultiplier: number;
  gainThresholdPct: number;
  rollingWindowSec: number;
  quoteOrderUsdt: number;
  takeProfitPct: number;
  trailingStopPct: number;
  breakevenLockEnabled: boolean;
  breakevenTriggerPct: number;
  breakevenOffsetPct: number;
  maxHoldMinutes: number;
  maxPortfolioCorrelation: number;
  orphanTimeoutSec: number;
  maxConcurrentPositions: number;
  maxDailyLossUsdt: number;
  maxSpreadBps: number;
  maxRsiEntry: number;
  cooldownSeconds: number;
  feeRatePct: number;
  apiWeightLimitPct: number;
  postConfirmCooldownSec: number;
  trailingBuyEnabled: boolean;
  trailingBuyReboundPct: number;
  trailingBuyTimeoutSec: number;
  gridTakeProfitEnabled: boolean;
  gridSellSteps: GridSellStep[];
  symbolOverrides: Record<string, SymbolConfigOverride>;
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
  userDataStreamConnected: boolean;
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
  hardening: ExchangeHardeningSnapshot;
  balanceCache?: BalanceCacheSnapshot;
  analytics: PerformanceSummary;
  lastReconciliation: ReconciliationReport | null;
  tickers: SymbolTicker[];
  activeDepth: DepthSnapshot;
  candlesBySymbol: Record<string, CandlePoint[]>;
  trackedOrders: TrackedOrder[];
  activePositions: ActivePosition[];
  trailingBuyWatches: TrailingBuyWatch[];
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

export interface ReadinessCheckItem {
  id: string;
  label: string;
  status: 'PASS' | 'WARN' | 'FAIL';
  detail: string;
}

export interface BackupFileInfo {
  filename: string;
  sizeBytes: number;
  createdAt: number;
}

export interface ProductionReadinessReport {
  score: number;
  verdict: 'READY' | 'CAUTION' | 'BLOCKED';
  passCount: number;
  warnCount: number;
  failCount: number;
  checks: ReadinessCheckItem[];
  backups: BackupFileInfo[];
  checkedAt: number;
}

export interface SymbolFilterSpec {
  tickSize: number;
  stepSize: number;
  minNotional: number;
}

export interface SignedProbeStep {
  id: string;
  label: string;
  status: 'PASS' | 'WARN' | 'FAIL' | 'SKIP';
  detail: string;
}

export interface SignedProbeReport {
  mode: ExecutionMode;
  verdict: 'READY' | 'PAPER_OFFLINE' | 'FAIL';
  clockOffsetMs: number | null;
  orderTransmitted: false;
  steps: SignedProbeStep[];
  checkedAt: number;
}

export interface OrderDryRunLegResult {
  leg: 'MARKET_BUY_ENTRY' | 'LIMIT_SELL_TP' | 'MARKET_SELL_EXIT' | 'ORDER_CANCEL';
  transport: string;
  ok: boolean;
  signed: boolean;
  transmitted: false;
  clientOrderId: string;
  params: Record<string, string | number>;
  detail: string;
}

export interface OrderDryRunReport {
  symbol: string;
  referencePrice: number;
  filter: SymbolFilterSpec;
  allValid: boolean;
  orderTransmitted: false;
  legs: OrderDryRunLegResult[];
  checkedAt: number;
}

export interface ConfigDriftFileReport {
  name: string;
  livePath: string;
  examplePath: string;
  status: 'IN_SYNC' | 'DRIFT' | 'NO_LIVE_FILE' | 'MISSING_EXAMPLE';
  missingInExample: string[];
  missingInLive: string[];
  valueDiffs: Array<{ key: string; liveValue: string; exampleValue: string }>;
  summary: string;
}

export interface ConfigDriftReport {
  status: 'IN_SYNC' | 'DRIFT';
  checkedAt: number;
  files: ConfigDriftFileReport[];
}
