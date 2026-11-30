import type {
  EquityPoint,
  PerformanceSummary,
  SymbolPerformanceBreakdown,
  TradeAuditRecord,
} from '../types/trading';
import { aggregateTradeLegs } from './tradeStats';

/**
 * Computes institutional-grade performance analytics from a chronological trade ledger.
 * Uses canonical tradeStats.aggregateTradeLegs so partial Grid TP legs + final exit count as 1 logical trade.
 */
export function computePerformanceAnalytics(
  trades: TradeAuditRecord[],
  initialBalanceUsdt = 10000
): PerformanceSummary {
  const ordered = [...trades].sort((a, b) => a.timestamp - b.timestamp);
  const stats = aggregateTradeLegs(ordered);
  const closed = stats.trades;

  let wins = 0;
  let losses = 0;
  let breakeven = 0;
  let grossProfitUsdt = 0;
  let grossLossUsdt = 0;
  let netPnlUsdt = 0;
  let totalFeesUsdt = 0;
  let currentLossStreak = 0;
  let maxConsecutiveLosses = 0;
  let bestTradeUsdt = 0;
  let worstTradeUsdt = 0;

  for (const t of ordered) {
    totalFeesUsdt += Number.isFinite(t.feeUsdt) ? t.feeUsdt : 0;
  }

  let equity = initialBalanceUsdt;
  let peakEquity = initialBalanceUsdt;
  let maxDrawdownUsdt = 0;
  let maxDrawdownPct = 0;

  const equityCurve: EquityPoint[] = [
    {
      timestamp: ordered[0]?.timestamp ?? Date.now(),
      equity: Number(equity.toFixed(2)),
      pnl: 0,
    },
  ];

  const symbolMap = new Map<
    string,
    { trades: number; wins: number; netPnlUsdt: number; feesUsdt: number }
  >();

  for (const t of ordered) {
    const entry = symbolMap.get(t.symbol) ?? { trades: 0, wins: 0, netPnlUsdt: 0, feesUsdt: 0 };
    entry.feesUsdt += Number.isFinite(t.feeUsdt) ? t.feeUsdt : 0;
    symbolMap.set(t.symbol, entry);
  }

  for (const t of closed) {
    const pnl = t.netPnlUsdt;
    netPnlUsdt += pnl;
    equity += pnl;
    if (equity > peakEquity) peakEquity = equity;

    const ddUsdt = Math.max(0, peakEquity - equity);
    const ddPct = peakEquity > 0 ? (ddUsdt / peakEquity) * 100 : 0;
    if (ddUsdt > maxDrawdownUsdt) maxDrawdownUsdt = ddUsdt;
    if (ddPct > maxDrawdownPct) maxDrawdownPct = ddPct;

    if (pnl > 1e-8) {
      wins++;
      grossProfitUsdt += pnl;
      currentLossStreak = 0;
      if (wins === 1 || pnl > bestTradeUsdt) bestTradeUsdt = pnl;
    } else if (pnl < -1e-8) {
      losses++;
      grossLossUsdt += Math.abs(pnl);
      currentLossStreak++;
      if (currentLossStreak > maxConsecutiveLosses) maxConsecutiveLosses = currentLossStreak;
      if (losses === 1 || pnl < worstTradeUsdt) worstTradeUsdt = pnl;
    } else {
      breakeven++;
      currentLossStreak = 0;
    }

    const symEntry = symbolMap.get(t.symbol) ?? { trades: 0, wins: 0, netPnlUsdt: 0, feesUsdt: 0 };
    symEntry.trades++;
    if (pnl > 1e-8) symEntry.wins++;
    symEntry.netPnlUsdt += pnl;
    symbolMap.set(t.symbol, symEntry);

    equityCurve.push({
      timestamp: t.exitTimestamp,
      equity: Number(equity.toFixed(2)),
      pnl: Number(pnl.toFixed(4)),
    });
  }

  const closedTrades = closed.length;
  const winRatePct = closedTrades > 0 ? (wins / closedTrades) * 100 : 0;
  const avgWinUsdt = wins > 0 ? grossProfitUsdt / wins : 0;
  const avgLossUsdt = losses > 0 ? grossLossUsdt / losses : 0;
  const profitFactor =
    grossLossUsdt > 0
      ? Number((grossProfitUsdt / grossLossUsdt).toFixed(2))
      : grossProfitUsdt > 0
        ? 99.99
        : null;
  const expectancyUsdt = closedTrades > 0 ? netPnlUsdt / closedTrades : 0;

  const bySymbol: SymbolPerformanceBreakdown[] = Array.from(symbolMap.entries())
    .filter(([, v]) => v.trades > 0 || v.feesUsdt > 0)
    .map(([symbol, v]) => ({
      symbol,
      trades: v.trades,
      wins: v.wins,
      winRatePct: v.trades > 0 ? Number(((v.wins / v.trades) * 100).toFixed(1)) : 0,
      netPnlUsdt: Number(v.netPnlUsdt.toFixed(4)),
      feesUsdt: Number(v.feesUsdt.toFixed(4)),
    }))
    .sort((a, b) => b.netPnlUsdt - a.netPnlUsdt);

  return {
    totalTrades: ordered.length,
    closedTrades,
    rawExitLegs: stats.rawExitLegs,
    wins,
    losses,
    breakeven,
    winRatePct: Number(winRatePct.toFixed(1)),
    grossProfitUsdt: Number(grossProfitUsdt.toFixed(4)),
    grossLossUsdt: Number(grossLossUsdt.toFixed(4)),
    netPnlUsdt: Number(netPnlUsdt.toFixed(4)),
    totalFeesUsdt: Number(totalFeesUsdt.toFixed(4)),
    profitFactor,
    expectancyUsdt: Number(expectancyUsdt.toFixed(4)),
    avgWinUsdt: Number(avgWinUsdt.toFixed(4)),
    avgLossUsdt: Number(avgLossUsdt.toFixed(4)),
    maxDrawdownUsdt: Number(maxDrawdownUsdt.toFixed(4)),
    maxDrawdownPct: Number(maxDrawdownPct.toFixed(2)),
    maxConsecutiveLosses,
    bestTradeUsdt: Number(bestTradeUsdt.toFixed(4)),
    worstTradeUsdt: Number(worstTradeUsdt.toFixed(4)),
    equityCurve,
    bySymbol,
  };
}

function escapeCsvCell(value: unknown): string {
  const raw = value === null || value === undefined ? '' : String(value);
  // Neutralize spreadsheet formula injection
  const safe = /^[=+\-@]/.test(raw) ? `'${raw}` : raw;
  if (/[",\n\r]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function tradesToCsv(trades: TradeAuditRecord[]): string {
  const header = [
    'timestamp_iso',
    'order_id',
    'client_order_id',
    'symbol',
    'side',
    'price',
    'quantity',
    'fee_usdt',
    'pnl_usdt',
    'status',
    'transport',
  ].join(',');

  const rows = trades.map((t) =>
    [
      new Date(t.timestamp).toISOString(),
      t.orderId,
      t.clientOrderId ?? '',
      t.symbol,
      t.side,
      t.price,
      t.quantity,
      t.feeUsdt,
      t.pnlUsdt ?? '',
      t.status,
      t.transport,
    ]
      .map(escapeCsvCell)
      .join(',')
  );

  return [header, ...rows].join('\n');
}
