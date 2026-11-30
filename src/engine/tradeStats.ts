import type { TradeAuditRecord } from '../types/trading';

export interface LogicalClosedTrade {
  groupId: string;
  symbol: string;
  exitSide: 'BUY' | 'SELL';
  exitTimestamp: number;
  weightedExitPrice: number;
  totalExitQty: number;
  totalFeeUsdt: number;
  netPnlUsdt: number;
  legCount: number;
  exitReason: string;
  isComplete: boolean;
}

export interface TradeStatsTotals {
  closedTrades: number;
  rawExitLegs: number;
  wins: number;
  losses: number;
  breakeven: number;
  grossProfitUsdt: number;
  grossLossUsdt: number;
  netPnlUsdt: number;
  trades: LogicalClosedTrade[];
}

const PARTIAL_STATUS_RE = /^GRID_TP_STEP_\d+$/i;
const EXIT_STATUS_RE =
  /^(TAKE_PROFIT|GRID_TP|TRAILING_STOP|FORCE_SELL|PANIC_EXIT|STOP_LOSS|TIME_STOP|DAY_END)/i;
const BREAKEVEN_EPSILON = 1e-8;

/**
 * Single source of truth for whether an audit ledger row represents an exit leg.
 * Side-agnostic when `exitReason` is present (ready for Futures LONG/SHORT exits),
 * while staying backward-compatible with legacy Spot rows that only have `side='SELL'` + `pnlUsdt`.
 */
export function isExitLedgerRow(record: TradeAuditRecord): boolean {
  const hasFinitePnl = typeof record.pnlUsdt === 'number' && Number.isFinite(record.pnlUsdt);
  if (record.exitReason && record.exitReason.trim().length > 0 && hasFinitePnl) {
    return true;
  }
  if (hasFinitePnl && EXIT_STATUS_RE.test(record.status)) {
    return true;
  }
  return record.side === 'SELL' && hasFinitePnl;
}

/**
 * Determines whether an exit row is a partial scale-out/grid leg rather than the final closing leg.
 */
export function isPartialExitLeg(record: TradeAuditRecord): boolean {
  if (typeof record.isPartial === 'boolean') {
    return record.isPartial;
  }
  return PARTIAL_STATUS_RE.test(record.status);
}

/**
 * Rolls up partial exit legs (e.g. Multi-Step Grid TP legs + final TSL/TP exit)
 * into single logical closed trades so win rate, profit factor, and expectancy
 * never double-count one position as multiple trades.
 *
 * Grouping rules (deterministic & backward-compatible):
 * 1. If `tradeGroupId` is populated, all exit legs sharing that `tradeGroupId` belong to 1 trade.
 * 2. For legacy rows without `tradeGroupId`, consecutive `GRID_TP_STEP_*` partial legs for the
 *    same symbol are buffered and merged into the next non-partial exit leg on that symbol.
 */
export function aggregateTradeLegs(trades: TradeAuditRecord[]): TradeStatsTotals {
  const ordered = [...trades].sort((a, b) => a.timestamp - b.timestamp);
  const exitRows = ordered.filter(isExitLedgerRow);

  const groupedByExplicitId = new Map<string, TradeAuditRecord[]>();
  const legacyPendingBySymbol = new Map<string, TradeAuditRecord[]>();
  const logicalGroups: Array<{ groupId: string; legs: TradeAuditRecord[]; isComplete: boolean }> = [];

  for (const row of exitRows) {
    const explicitId = row.tradeGroupId?.trim();
    if (explicitId) {
      let bucket = groupedByExplicitId.get(explicitId);
      if (!bucket) {
        bucket = [];
        groupedByExplicitId.set(explicitId, bucket);
        logicalGroups.push({ groupId: explicitId, legs: bucket, isComplete: false });
      }
      bucket.push(row);
      continue;
    }

    // Legacy fallback: trail partial Grid TP legs to the next final exit for that symbol
    const sym = row.symbol.toUpperCase();
    if (isPartialExitLeg(row)) {
      const pending = legacyPendingBySymbol.get(sym) ?? [];
      pending.push(row);
      legacyPendingBySymbol.set(sym, pending);
    } else {
      const pending = legacyPendingBySymbol.get(sym) ?? [];
      legacyPendingBySymbol.delete(sym);
      const legs = [...pending, row];
      logicalGroups.push({
        groupId: `legacy:${sym}:${row.orderId}:${row.timestamp}`,
        legs,
        isComplete: true,
      });
    }
  }

  // Finalize completeness for explicit-id groups (complete if any leg is non-partial)
  for (const grp of logicalGroups) {
    if (!grp.groupId.startsWith('legacy:')) {
      grp.isComplete = grp.legs.some((l) => !isPartialExitLeg(l));
    }
  }

  // Any still-open partial legs (position not yet closed) are excluded from closed trade counts
  // so an in-progress Grid TP position is not counted twice before its final leg settles.
  const completedGroups = logicalGroups.filter((g) => g.isComplete && g.legs.length > 0);

  const logicalTrades: LogicalClosedTrade[] = completedGroups.map((grp) => {
    const legs = [...grp.legs].sort((a, b) => a.timestamp - b.timestamp);
    const lastLeg = legs[legs.length - 1];
    let totalQty = 0;
    let weightedNotional = 0;
    let totalFee = 0;
    let netPnl = 0;

    for (const leg of legs) {
      const qty = Number.isFinite(leg.quantity) && leg.quantity > 0 ? leg.quantity : 0;
      const price = Number.isFinite(leg.price) && leg.price > 0 ? leg.price : 0;
      totalQty += qty;
      weightedNotional += qty * price;
      totalFee += Number.isFinite(leg.feeUsdt) ? leg.feeUsdt : 0;
      netPnl += typeof leg.pnlUsdt === 'number' && Number.isFinite(leg.pnlUsdt) ? leg.pnlUsdt : 0;
    }

    const weightedExitPrice = totalQty > 0 ? weightedNotional / totalQty : lastLeg.price;
    const exitReason = (lastLeg.exitReason && lastLeg.exitReason.trim()) || lastLeg.status;

    return {
      groupId: grp.groupId,
      symbol: lastLeg.symbol.toUpperCase(),
      exitSide: lastLeg.side,
      exitTimestamp: lastLeg.timestamp,
      weightedExitPrice: Number(weightedExitPrice.toFixed(8)),
      totalExitQty: Number(totalQty.toFixed(8)),
      totalFeeUsdt: Number(totalFee.toFixed(6)),
      netPnlUsdt: Number(netPnl.toFixed(6)),
      legCount: legs.length,
      exitReason,
      isComplete: true,
    };
  });

  logicalTrades.sort((a, b) => a.exitTimestamp - b.exitTimestamp);

  let wins = 0;
  let losses = 0;
  let breakeven = 0;
  let grossProfitUsdt = 0;
  let grossLossUsdt = 0;
  let netPnlUsdt = 0;

  for (const t of logicalTrades) {
    netPnlUsdt += t.netPnlUsdt;
    if (t.netPnlUsdt > BREAKEVEN_EPSILON) {
      wins += 1;
      grossProfitUsdt += t.netPnlUsdt;
    } else if (t.netPnlUsdt < -BREAKEVEN_EPSILON) {
      losses += 1;
      grossLossUsdt += Math.abs(t.netPnlUsdt);
    } else {
      breakeven += 1;
    }
  }

  return {
    closedTrades: logicalTrades.length,
    rawExitLegs: exitRows.length,
    wins,
    losses,
    breakeven,
    grossProfitUsdt: Number(grossProfitUsdt.toFixed(6)),
    grossLossUsdt: Number(grossLossUsdt.toFixed(6)),
    netPnlUsdt: Number(netPnlUsdt.toFixed(6)),
    trades: logicalTrades,
  };
}
