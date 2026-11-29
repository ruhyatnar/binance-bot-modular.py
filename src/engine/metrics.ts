import type { SystemSnapshot } from '../types/trading';

function sanitizeLabel(val: string): string {
  return val.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, ' ');
}

/**
 * Pure Prometheus text exposition (version 0.0.4) serializer.
 * Exposes safe operational telemetry only (never secrets, API keys, or tokens).
 */
export function formatPrometheusMetrics(
  snapshot: SystemSnapshot,
  uptimeSec: number,
  wsClients: number
): string {
  const mode = sanitizeLabel(snapshot.executionMode);
  const preset = sanitizeLabel(snapshot.config.strategyPreset);
  const sizing = sanitizeLabel(snapshot.config.positionSizingMode);
  const pf = snapshot.analytics.profitFactor ?? 0;

  const lines: string[] = [
    '# HELP binance_bot_up Indicates whether the trading console process is alive (1 = up).',
    '# TYPE binance_bot_up gauge',
    `binance_bot_up{mode="${mode}",preset="${preset}",sizing="${sizing}"} 1`,
    '# HELP binance_bot_running Indicates whether automated signal execution is active.',
    '# TYPE binance_bot_running gauge',
    `binance_bot_running ${snapshot.isRunning ? 1 : 0}`,
    '# HELP binance_bot_circuit_breaker_tripped Indicates whether daily loss circuit breaker is active.',
    '# TYPE binance_bot_circuit_breaker_tripped gauge',
    `binance_bot_circuit_breaker_tripped ${snapshot.circuitBreakerTripped ? 1 : 0}`,
    '# HELP binance_bot_ws_api_connected Status of Binance WebSocket API execution fast-path.',
    '# TYPE binance_bot_ws_api_connected gauge',
    `binance_bot_ws_api_connected ${snapshot.wsApiConnected ? 1 : 0}`,
    '# HELP binance_bot_user_stream_connected Status of Binance User Data Stream (executionReport).',
    '# TYPE binance_bot_user_stream_connected gauge',
    `binance_bot_user_stream_connected ${snapshot.userDataStreamConnected ? 1 : 0}`,
    '# HELP binance_bot_balance_usdt Available free USDT balance.',
    '# TYPE binance_bot_balance_usdt gauge',
    `binance_bot_balance_usdt ${snapshot.balanceUsdt.toFixed(4)}`,
    '# HELP binance_bot_daily_pnl_usdt Realized daily PnL in USDT.',
    '# TYPE binance_bot_daily_pnl_usdt gauge',
    `binance_bot_daily_pnl_usdt ${snapshot.dailyPnlUsdt.toFixed(4)}`,
    '# HELP binance_bot_daily_drawdown_pct Intraday equity drawdown percentage.',
    '# TYPE binance_bot_daily_drawdown_pct gauge',
    `binance_bot_daily_drawdown_pct ${snapshot.dailyDrawdownPct.toFixed(4)}`,
    '# HELP binance_bot_in_flight_notional_usdt Capital reserved by open in-flight orders.',
    '# TYPE binance_bot_in_flight_notional_usdt gauge',
    `binance_bot_in_flight_notional_usdt ${snapshot.inFlightNotionalUsdt.toFixed(4)}`,
    '# HELP binance_bot_active_positions Number of currently open Spot positions.',
    '# TYPE binance_bot_active_positions gauge',
    `binance_bot_active_positions ${snapshot.activePositions.length}`,
    '# HELP binance_bot_tracked_orders Number of tracked open/in-flight orders.',
    '# TYPE binance_bot_tracked_orders gauge',
    `binance_bot_tracked_orders ${snapshot.trackedOrders.length}`,
    '# HELP binance_bot_pair_locks_active Active Freqtrade-style pair locks.',
    '# TYPE binance_bot_pair_locks_active gauge',
    `binance_bot_pair_locks_active ${snapshot.protections.locks.length}`,
    '# HELP binance_bot_closed_trades_total Closed trades evaluated in audit analytics.',
    '# TYPE binance_bot_closed_trades_total gauge',
    `binance_bot_closed_trades_total ${snapshot.analytics.closedTrades}`,
    '# HELP binance_bot_win_rate_pct Win rate percentage across closed trades.',
    '# TYPE binance_bot_win_rate_pct gauge',
    `binance_bot_win_rate_pct ${snapshot.analytics.winRatePct.toFixed(2)}`,
    '# HELP binance_bot_profit_factor Ratio of gross profit to gross loss.',
    '# TYPE binance_bot_profit_factor gauge',
    `binance_bot_profit_factor ${pf.toFixed(4)}`,
    '# HELP binance_bot_api_weight_used_1m Binance 1-minute API weight usage reported by x-mbx-used-weight-1m.',
    '# TYPE binance_bot_api_weight_used_1m gauge',
    `binance_bot_api_weight_used_1m ${snapshot.hardening?.apiWeight.usedWeight1m ?? 0}`,
    '# HELP binance_bot_api_weight_throttled Indicates whether new entries are paused by the API weight guard.',
    '# TYPE binance_bot_api_weight_throttled gauge',
    `binance_bot_api_weight_throttled ${snapshot.hardening?.apiWeight.throttled ? 1 : 0}`,
    '# HELP binance_bot_exchange_filters_cached Number of Binance exchangeInfo symbol filters cached.',
    '# TYPE binance_bot_exchange_filters_cached gauge',
    `binance_bot_exchange_filters_cached ${snapshot.hardening?.exchangeFilters.cachedSymbolsCount ?? 0}`,
    '# HELP binance_bot_transient_errors_total Total transient exchange/network errors suppressed from alert spam.',
    '# TYPE binance_bot_transient_errors_total counter',
    `binance_bot_transient_errors_total ${snapshot.hardening?.errorStats.transientCount ?? 0}`,
    '# HELP binance_bot_fatal_errors_total Total fatal exchange errors escalated to operator alerts.',
    '# TYPE binance_bot_fatal_errors_total counter',
    `binance_bot_fatal_errors_total ${snapshot.hardening?.errorStats.fatalCount ?? 0}`,
    '# HELP binance_bot_trailing_buy_watches Active Trailing Buy dip-chasing watches.',
    '# TYPE binance_bot_trailing_buy_watches gauge',
    `binance_bot_trailing_buy_watches ${snapshot.trailingBuyWatches?.length ?? 0}`,
    '# HELP binance_bot_symbol_overrides_count Number of configured per-symbol overrides.',
    '# TYPE binance_bot_symbol_overrides_count gauge',
    `binance_bot_symbol_overrides_count ${Object.keys(snapshot.config.symbolOverrides ?? {}).length}`,
    '# HELP binance_bot_ws_clients Connected frontend WebSocket telemetry clients.',
    '# TYPE binance_bot_ws_clients gauge',
    `binance_bot_ws_clients ${Math.max(0, Math.round(wsClients))}`,
    '# HELP binance_bot_uptime_seconds Process uptime in seconds.',
    '# TYPE binance_bot_uptime_seconds counter',
    `binance_bot_uptime_seconds ${Math.max(0, Math.floor(uptimeSec))}`,
  ];

  return `${lines.join('\n')}\n`;
}
