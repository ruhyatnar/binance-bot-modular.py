import type {
  BacktestRequest,
  BacktestResult,
  BacktestTrade,
  CandlePoint,
  ProtectionsConfig,
  TradeAuditRecord,
} from '../types/trading';
import { computeIndicators, evaluateStrategySignal } from './tradingLogic';
import { DEFAULT_PROTECTIONS_CONFIG, ProtectionManager } from './protections';
import { computePerformanceAnalytics } from './analytics';
import { evaluatePositionExitPolicy, type TradePolicyConfig } from './tradePolicy';

/**
 * Deterministic historical kline backtest engine supporting:
 * - VOLATILITY_BREAKOUT, EMA_MACD_TREND, and BB_MEAN_REVERSION strategy presets
 * - Intrabar Take-Profit and Dynamic Trailing Stop-Loss evaluation
 * - Slippage (bps) + round-trip Spot trading fees
 * - Real Freqtrade-style ProtectionManager guards (CooldownPeriod, StoplossGuard, MaxDrawdown)
 */
export function runBacktest(
  candles: CandlePoint[],
  request: BacktestRequest,
  protectionsConfig: ProtectionsConfig = DEFAULT_PROTECTIONS_CONFIG,
  dataSource: 'BINANCE_HISTORICAL' | 'LOCAL_FALLBACK' = 'LOCAL_FALLBACK'
): BacktestResult {
  const ordered = [...candles].sort((a, b) => a.time - b.time);
  const symbol = request.symbol.trim().toUpperCase();
  const slippageFrac = Math.max(0, request.slippageBps) / 10000;
  const feeFrac = Math.max(0, request.feeRatePct) / 100;

  let cashUsdt = request.initialCapitalUsdt;
  let peakEquity = request.initialCapitalUsdt;
  let protectionTriggers = 0;

  const protections = new ProtectionManager({
    ...protectionsConfig,
    enabled: request.enableProtections,
  });

  const policy: TradePolicyConfig = {
    takeProfitPct: request.takeProfitPct,
    trailingStopPct: request.trailingStopPct,
    breakevenLockEnabled: Boolean(request.breakevenLockEnabled),
    breakevenTriggerPct: request.breakevenTriggerPct ?? 1.2,
    breakevenOffsetPct: request.breakevenOffsetPct ?? 0.25,
    maxHoldMinutes: request.maxHoldMinutes ?? 0,
  };

  let openPos: {
    entryTime: number;
    entryBarIndex: number;
    entryPrice: number;
    quantity: number;
    entryFee: number;
    highestPrice: number;
    breakevenLocked: boolean;
    takeProfitPrice: number;
    entryReason: string;
  } | null = null;

  const trades: BacktestTrade[] = [];
  const auditRecords: TradeAuditRecord[] = [];
  let tradeSeq = 1;

  const warmup = Math.min(26, Math.max(5, Math.floor(ordered.length / 4)));

  for (let i = warmup; i < ordered.length; i++) {
    const windowSlice = ordered.slice(Math.max(0, i - 60), i + 1);
    const bar = ordered[i];
    const barMs = bar.time * 1000;

    // 1. Evaluate active position exit using canonical TradePolicy (anti-drift live <-> backtest)
    if (openPos) {
      const policyEval = evaluatePositionExitPolicy({
        side: 'LONG',
        entryPrice: openPos.entryPrice,
        entryTimeMs: openPos.entryTime,
        barTimeMs: barMs,
        barOpen: bar.open,
        barHigh: bar.high,
        barLow: bar.low,
        barClose: bar.close,
        highestPrice: openPos.highestPrice,
        breakevenLocked: openPos.breakevenLocked,
        takeProfitPrice: openPos.takeProfitPrice,
        policy,
        isEntryBar: i === openPos.entryBarIndex,
        checkSingleTp: true,
      });

      openPos.highestPrice = policyEval.newHighestPrice;
      openPos.breakevenLocked = policyEval.breakevenLocked;

      let exitReason: BacktestTrade['exitReason'] | null = policyEval.exitReason;
      let rawExitPrice = bar.close;

      if (exitReason === 'TRAILING_STOP' || exitReason === 'BREAKEVEN_STOP') {
        rawExitPrice = (policyEval.triggerPrice ?? policyEval.effectiveStopPrice) * (1 - slippageFrac);
      } else if (exitReason === 'TAKE_PROFIT') {
        rawExitPrice = (policyEval.triggerPrice ?? openPos.takeProfitPrice) * (1 - slippageFrac * 0.25);
      } else if (exitReason === 'TIME_STOP') {
        rawExitPrice = (policyEval.triggerPrice ?? bar.close) * (1 - slippageFrac);
      } else if (i === ordered.length - 1) {
        exitReason = 'END_OF_DATA';
        rawExitPrice = bar.close * (1 - slippageFrac);
      }

      if (exitReason) {
        const grossExit = rawExitPrice * openPos.quantity;
        const exitFee = grossExit * feeFrac;
        const netProceeds = grossExit - exitFee;
        const entryCost = openPos.entryPrice * openPos.quantity + openPos.entryFee;
        const pnlUsdt = netProceeds - entryCost;
        const pnlPct = entryCost > 0 ? (pnlUsdt / entryCost) * 100 : 0;

        cashUsdt += netProceeds;
        if (cashUsdt > peakEquity) peakEquity = cashUsdt;
        const ddPct = peakEquity > 0 ? ((peakEquity - cashUsdt) / peakEquity) * 100 : 0;

        const btTrade: BacktestTrade = {
          id: tradeSeq,
          symbol,
          entryTime: openPos.entryTime,
          exitTime: barMs,
          entryPrice: Number(openPos.entryPrice.toFixed(6)),
          exitPrice: Number(rawExitPrice.toFixed(6)),
          quantity: Number(openPos.quantity.toFixed(6)),
          feeUsdt: Number((openPos.entryFee + exitFee).toFixed(4)),
          pnlUsdt: Number(pnlUsdt.toFixed(4)),
          pnlPct: Number(pnlPct.toFixed(2)),
          exitReason,
          entryReason: openPos.entryReason,
        };
        trades.push(btTrade);

        auditRecords.push({
          orderId: tradeSeq * 2,
          symbol,
          side: 'SELL',
          price: btTrade.exitPrice,
          quantity: btTrade.quantity,
          feeUsdt: btTrade.feeUsdt,
          pnlUsdt: btTrade.pnlUsdt,
          status: exitReason,
          transport: 'BACKTEST',
          timestamp: barMs,
        });

        const intervalSecs =
          request.interval === '1h'
            ? 3600
            : request.interval === '15m'
              ? 900
              : request.interval === '5m'
                ? 300
                : 60;
        const newLocks = protections.recordClosedTrade({
          symbol,
          pnlUsdt,
          isStopLoss:
            exitReason === 'TRAILING_STOP' ||
            (exitReason === 'BREAKEVEN_STOP' && pnlUsdt < 0) ||
            (exitReason === 'TIME_STOP' && pnlUsdt < 0),
          dailyDrawdownPct: ddPct,
          candleIntervalSecs: intervalSecs,
          nowMs: barMs,
        });
        protectionTriggers += newLocks.length;

        tradeSeq++;
        openPos = null;
        continue;
      }
    }

    // 2. Evaluate new entry when flat
    if (!openPos && i < ordered.length - 1) {
      if (protections.findActiveLock(symbol, barMs)) {
        continue;
      }
      const orderQuote = Math.min(request.quoteOrderUsdt, cashUsdt * 0.99);
      if (orderQuote < 10) continue;

      const indicators = computeIndicators(windowSlice);
      const lookbackBar = ordered[Math.max(0, i - 5)];
      const recentGainPct =
        lookbackBar && lookbackBar.close > 0
          ? ((bar.close - lookbackBar.close) / lookbackBar.close) * 100
          : 0;

      const evalRes = evaluateStrategySignal({
        preset: request.preset,
        candles: windowSlice,
        indicators,
        recentGainPct,
        gainThresholdPct: request.gainThresholdPct,
        maxRsiEntry: request.maxRsiEntry,
      });

      if (evalRes.triggered) {
        const fillPrice = bar.close * (1 + slippageFrac);
        const entryFee = orderQuote * feeFrac;
        const spendable = Math.max(0, orderQuote - entryFee);
        const quantity = fillPrice > 0 ? spendable / fillPrice : 0;
        if (quantity <= 0) continue;

        cashUsdt -= orderQuote;
        openPos = {
          entryTime: barMs,
          entryBarIndex: i,
          entryPrice: fillPrice,
          quantity,
          entryFee,
          highestPrice: fillPrice,
          breakevenLocked: false,
          takeProfitPrice: fillPrice * (1 + request.takeProfitPct / 100),
          entryReason: evalRes.reason,
        };

        auditRecords.push({
          orderId: tradeSeq * 2 - 1,
          symbol,
          side: 'BUY',
          price: Number(fillPrice.toFixed(6)),
          quantity: Number(quantity.toFixed(6)),
          feeUsdt: Number(entryFee.toFixed(4)),
          pnlUsdt: null,
          status: 'FILLED',
          transport: 'BACKTEST',
          timestamp: barMs,
        });
      }
    }
  }

  const performance = computePerformanceAnalytics(auditRecords, request.initialCapitalUsdt);
  const finalEquityUsdt = Number(cashUsdt.toFixed(2));
  const totalReturnPct =
    request.initialCapitalUsdt > 0
      ? Number((((finalEquityUsdt - request.initialCapitalUsdt) / request.initialCapitalUsdt) * 100).toFixed(2))
      : 0;

  return {
    symbol,
    interval: request.interval,
    preset: request.preset,
    candleCount: ordered.length,
    dataSource,
    initialCapitalUsdt: request.initialCapitalUsdt,
    finalEquityUsdt,
    totalReturnPct,
    performance,
    trades,
    protectionTriggers,
  };
}

const ALL_PRESETS: Array<BacktestRequest['preset']> = [
  'VOLATILITY_BREAKOUT',
  'EMA_MACD_TREND',
  'BB_MEAN_REVERSION',
];

/**
 * Runs all 3 strategy presets deterministically over the exact same historical candles
 * and ranks them by totalReturnPct (tie-broken by profitFactor, then lower maxDrawdownPct).
 */
export function runBacktestComparison(
  candles: CandlePoint[],
  baseRequest: Omit<BacktestRequest, 'preset'>,
  protectionsConfig: ProtectionsConfig = DEFAULT_PROTECTIONS_CONFIG,
  dataSource: 'BINANCE_HISTORICAL' | 'LOCAL_FALLBACK' = 'LOCAL_FALLBACK'
): import('../types/trading').BacktestComparisonResult {
  const rows = ALL_PRESETS.map((preset) => {
    const res = runBacktest(candles, { ...baseRequest, preset }, protectionsConfig, dataSource);
    return {
      preset,
      totalReturnPct: res.totalReturnPct,
      finalEquityUsdt: res.finalEquityUsdt,
      trades: res.trades.length,
      winRatePct: res.performance.winRatePct,
      profitFactor: res.performance.profitFactor,
      expectancyUsdt: res.performance.expectancyUsdt,
      maxDrawdownPct: res.performance.maxDrawdownPct,
      protectionTriggers: res.protectionTriggers,
    };
  });

  rows.sort((a, b) => {
    if (b.totalReturnPct !== a.totalReturnPct) return b.totalReturnPct - a.totalReturnPct;
    const pfA = a.profitFactor ?? 0;
    const pfB = b.profitFactor ?? 0;
    if (pfB !== pfA) return pfB - pfA;
    return a.maxDrawdownPct - b.maxDrawdownPct;
  });

  return {
    symbol: baseRequest.symbol.trim().toUpperCase(),
    interval: baseRequest.interval,
    candleCount: candles.length,
    dataSource,
    bestPreset: rows[0]?.preset ?? 'VOLATILITY_BREAKOUT',
    rows,
  };
}
