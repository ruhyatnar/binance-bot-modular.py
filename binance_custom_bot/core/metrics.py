from typing import Any, Dict


def _escape_label(val: str) -> str:
    return str(val).replace("\\", "\\\\").replace('"', '\\"').replace("\n", " ")


def format_prometheus_metrics(
    snapshot: Dict[str, Any],
    uptime_sec: int,
    ws_clients: int = 0,
    mode: str = "TESTNET",
    preset: str = "VOLATILITY_BREAKOUT",
    sizing: str = "FIXED_QUOTE",
) -> str:
    """
    Pure Prometheus text exposition (version 0.0.4) formatter for VPS monitoring.
    Exposes safe operational telemetry only (never secrets, API keys, or listenKeys).
    """
    analytics = snapshot.get("analytics") or {}
    protections = snapshot.get("protections") or {}
    hardening = snapshot.get("hardening") or {}
    api_w = hardening.get("api_weight") or {}
    ex_flt = hardening.get("exchange_filters") or {}
    err_stats = hardening.get("error_stats") or {}
    locks = protections.get("active_locks") or []
    pf = float(analytics.get("profit_factor") or 0.0)
    win_rate = float(analytics.get("win_rate_pct") or 0.0)
    closed_trades = int(analytics.get("closed_trades") or 0)

    lines = [
        "# HELP binance_bot_up Indicates whether the bare-metal trading engine is alive (1 = up).",
        "# TYPE binance_bot_up gauge",
        f'binance_bot_up{{mode="{_escape_label(mode)}",preset="{_escape_label(preset)}",sizing="{_escape_label(sizing)}"}} 1',
        "# HELP binance_bot_running Indicates whether automated signal execution is active.",
        "# TYPE binance_bot_running gauge",
        f"binance_bot_running {1 if snapshot.get('is_running') else 0}",
        "# HELP binance_bot_circuit_breaker_tripped Indicates whether daily loss circuit breaker is active.",
        "# TYPE binance_bot_circuit_breaker_tripped gauge",
        f"binance_bot_circuit_breaker_tripped {1 if snapshot.get('circuit_breaker_tripped') else 0}",
        "# HELP binance_bot_user_stream_connected Status of Binance User Data Stream (executionReport).",
        "# TYPE binance_bot_user_stream_connected gauge",
        f"binance_bot_user_stream_connected {1 if snapshot.get('user_data_stream_connected') else 0}",
        "# HELP binance_bot_balance_usdt Available free USDT balance.",
        "# TYPE binance_bot_balance_usdt gauge",
        f"binance_bot_balance_usdt {float(snapshot.get('balance_usdt', 0.0)):.4f}",
        "# HELP binance_bot_daily_pnl_usdt Realized daily PnL in USDT.",
        "# TYPE binance_bot_daily_pnl_usdt gauge",
        f"binance_bot_daily_pnl_usdt {float(snapshot.get('daily_pnl', 0.0)):.4f}",
        "# HELP binance_bot_daily_drawdown_pct Intraday drawdown percentage.",
        "# TYPE binance_bot_daily_drawdown_pct gauge",
        f"binance_bot_daily_drawdown_pct {float(snapshot.get('daily_drawdown_pct', 0.0)):.4f}",
        "# HELP binance_bot_in_flight_notional_usdt Capital reserved by open in-flight orders.",
        "# TYPE binance_bot_in_flight_notional_usdt gauge",
        f"binance_bot_in_flight_notional_usdt {float(snapshot.get('in_flight_notional_usdt', 0.0)):.4f}",
        "# HELP binance_bot_active_positions Number of currently open Spot positions.",
        "# TYPE binance_bot_active_positions gauge",
        f"binance_bot_active_positions {len(snapshot.get('active_positions') or {})}",
        "# HELP binance_bot_tracked_orders Number of tracked open orders.",
        "# TYPE binance_bot_tracked_orders gauge",
        f"binance_bot_tracked_orders {len(snapshot.get('tracked_orders') or {})}",
        "# HELP binance_bot_pair_locks_active Active pair locks.",
        "# TYPE binance_bot_pair_locks_active gauge",
        f"binance_bot_pair_locks_active {len(locks)}",
        "# HELP binance_bot_closed_trades_total Closed trades evaluated in audit analytics.",
        "# TYPE binance_bot_closed_trades_total gauge",
        f"binance_bot_closed_trades_total {closed_trades}",
        "# HELP binance_bot_win_rate_pct Win rate percentage across closed trades.",
        "# TYPE binance_bot_win_rate_pct gauge",
        f"binance_bot_win_rate_pct {win_rate:.2f}",
        "# HELP binance_bot_profit_factor Ratio of gross profit to gross loss.",
        "# TYPE binance_bot_profit_factor gauge",
        f"binance_bot_profit_factor {pf:.4f}",
        "# HELP binance_bot_api_weight_used_1m Binance 1-minute API weight usage.",
        "# TYPE binance_bot_api_weight_used_1m gauge",
        f"binance_bot_api_weight_used_1m {int(api_w.get('used_weight_1m', 0))}",
        "# HELP binance_bot_api_weight_throttled Indicates whether new entries are paused by API weight guard.",
        "# TYPE binance_bot_api_weight_throttled gauge",
        f"binance_bot_api_weight_throttled {1 if api_w.get('throttled') else 0}",
        "# HELP binance_bot_exchange_filters_cached Number of cached exchangeInfo symbol filters.",
        "# TYPE binance_bot_exchange_filters_cached gauge",
        f"binance_bot_exchange_filters_cached {int(ex_flt.get('cached_symbols_count', 0))}",
        "# HELP binance_bot_transient_errors_total Total transient exchange/network errors suppressed.",
        "# TYPE binance_bot_transient_errors_total counter",
        f"binance_bot_transient_errors_total {int(err_stats.get('transient_count', 0))}",
        "# HELP binance_bot_fatal_errors_total Total fatal exchange errors escalated.",
        "# TYPE binance_bot_fatal_errors_total counter",
        f"binance_bot_fatal_errors_total {int(err_stats.get('fatal_count', 0))}",
        "# HELP binance_bot_trailing_buy_watches Active Trailing Buy dip-chasing watches.",
        "# TYPE binance_bot_trailing_buy_watches gauge",
        f"binance_bot_trailing_buy_watches {len(snapshot.get('trailing_buy_watches') or [])}",
        "# HELP binance_bot_symbol_overrides_count Number of configured per-symbol overrides.",
        "# TYPE binance_bot_symbol_overrides_count gauge",
        f"binance_bot_symbol_overrides_count {len(snapshot.get('symbol_overrides') or {})}",
        "# HELP binance_bot_ws_clients Connected WebUI WebSocket clients.",
        "# TYPE binance_bot_ws_clients gauge",
        f"binance_bot_ws_clients {max(0, int(ws_clients))}",
        "# HELP binance_bot_uptime_seconds Process uptime in seconds.",
        "# TYPE binance_bot_uptime_seconds counter",
        f"binance_bot_uptime_seconds {max(0, int(uptime_sec))}",
    ]
    return "\n".join(lines) + "\n"
