import asyncio
import math
import os
import sys
import tempfile
import threading
import types
import unittest
from pathlib import Path

# Allow running tests offline even if python-binance / fastapi / jwt / httpx / unicorn are not yet installed
ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

if "binance" not in sys.modules:
    b_mod = types.ModuleType("binance")
    bc_mod = types.ModuleType("binance.client")

    class _StubBinanceClient:
        def __init__(self, *args, **kwargs):
            pass

    bc_mod.Client = _StubBinanceClient
    b_mod.client = bc_mod
    sys.modules["binance"] = b_mod
    sys.modules["binance.client"] = bc_mod

if "binance_sdk_spot" not in sys.modules:
    bss_mod = types.ModuleType("binance_sdk_spot")
    bss_spot = types.ModuleType("binance_sdk_spot.spot")

    class _StubSpot:
        def __init__(self, **kwargs):
            self.kwargs = kwargs

        def exchange_info(self, **kwargs):
            return {"symbols": []}

        def get_order(self, **kwargs):
            return {}

        def new_order(self, **kwargs):
            return {}

        def cancel_order(self, **kwargs):
            return {}

    bss_spot.Spot = _StubSpot
    bss_mod.spot = bss_spot
    sys.modules["binance_sdk_spot"] = bss_mod
    sys.modules["binance_sdk_spot.spot"] = bss_spot

if "unicorn_binance_websocket_api" not in sys.modules:
    ubwa_mod = types.ModuleType("unicorn_binance_websocket_api")

    class _StubUbwaManager:
        def __init__(self, **kwargs):
            self.kwargs = kwargs

        def create_websocket_api_connection(self, **kwargs):
            return "stub-stream"

        def is_stream_active(self, stream_id):
            return False

        def send_websocket_api_request(self, **kwargs):
            return {}

        def stop_manager_with_all_streams(self):
            return True

    ubwa_mod.BinanceWebSocketApiManager = _StubUbwaManager
    sys.modules["unicorn_binance_websocket_api"] = ubwa_mod

if "httpx" not in sys.modules:
    httpx_mod = types.ModuleType("httpx")
    httpx_mod.AsyncClient = object
    sys.modules["httpx"] = httpx_mod

if "websockets" not in sys.modules:
    sys.modules["websockets"] = types.ModuleType("websockets")

if "jwt" not in sys.modules:
    jwt_mod = types.ModuleType("jwt")
    jwt_mod.PyJWTError = Exception
    jwt_mod.InvalidTokenError = Exception
    jwt_mod.encode = lambda payload, secret, algorithm="HS256": "stub"
    jwt_mod.decode = lambda token, secret, algorithms=None, options=None: {}
    sys.modules["jwt"] = jwt_mod

if "fastapi" not in sys.modules:
    fa_mod = types.ModuleType("fastapi")
    fa_mod.Depends = lambda fn=None: fn
    fa_mod.Header = lambda default=None: default
    fa_mod.HTTPException = Exception
    fa_mod.status = types.SimpleNamespace(HTTP_401_UNAUTHORIZED=401)
    fa_sec = types.ModuleType("fastapi.security")
    fa_sec.HTTPAuthorizationCredentials = object
    fa_sec.HTTPBearer = lambda auto_error=False: None
    fa_mod.security = fa_sec
    sys.modules["fastapi"] = fa_mod
    sys.modules["fastapi.security"] = fa_sec

from core.analytics import compute_performance_analytics, trades_to_csv
from core.backtester import run_backtest, run_backtest_comparison
from core.database import AuditDatabase
from core.execution_strategies import (
    DEFAULT_GRID_SELL_STEPS,
    TrailingBuyTracker,
    evaluate_grid_take_profit,
    resolve_effective_symbol_config,
    validate_grid_sell_steps,
    validate_symbol_override,
)
from core.executor import OrderLifecycleManager
from core.hardening import (
    ApiWeightGuard,
    ExchangeFilterCache,
    SymbolExecutionQueue,
    classify_exchange_error,
    parse_exchange_info_symbols,
)
from core.metrics import format_prometheus_metrics
from core.ops_readiness import (
    AlertThrottler,
    evaluate_production_readiness,
    format_backup_filename,
    select_backups_to_prune,
)
from core.order_identity import build_client_order_id
from core.protections import ProtectionManager, ProtectionsConfig
from core.rest_client import BinanceExecutionClient
from core.state import system_state
from core.trailing_engine import DynamicTrailingEngine
from core.user_stream import UserDataStreamClient
from core.validation import validate_config, validate_non_loopback_bind
from core.ws_client import SpeedExecutionEngine, _WsExchangeError
from server.auth import JwtAuthManager, LoginRateLimiter
from server.telegram_rpc import TelegramRpcBot
from strategy.indicators import (
    HistoricalIndicatorEngine,
    compute_adaptive_order_quote,
    compute_indicators_from_candles,
    evaluate_strategy_signal,
)
from strategy.scanner import VolatilityDetector


def _synthetic_candles(count: int = 80):
    candles = []
    price = 100.0
    for i in range(count):
        delta = 0.25 if i % 2 == 0 else -0.2
        if 30 <= i <= 35:
            delta = 1.1
        elif i == 36:
            delta = -0.35
        elif 37 <= i <= 45:
            delta = 0.85
        elif 46 <= i <= 60:
            delta = -0.7
        elif 61 <= i <= 75:
            delta = 0.9
        open_p = price
        close_p = max(10.0, price + delta)
        candles.append(
            {
                "time": 1700000000 + i * 300,
                "open": open_p,
                "high": max(open_p, close_p) + 0.4,
                "low": min(open_p, close_p) - 0.4,
                "close": close_p,
                "volume": 500.0 if 30 <= i <= 36 else 120.0,
            }
        )
        price = close_p
    return candles


class TestBareMetalCore(unittest.TestCase):
    def test_indicators_and_strategy_signal(self):
        candles = _synthetic_candles(40)
        ind = compute_indicators_from_candles(candles[:38])
        self.assertGreater(ind["ema9"], ind["ema21"])
        self.assertGreater(ind["macd_line"], 0.0)
        self.assertGreaterEqual(ind["adx14"], 0.0)
        self.assertLessEqual(ind["adx14"], 100.0)

        trig, _ = evaluate_strategy_signal("VOLATILITY_BREAKOUT", candles[:38], ind, 3.5, 2.0, 95.0)
        self.assertTrue(trig)

    def test_atr_adaptive_position_sizing(self):
        low_vol = compute_adaptive_order_quote(
            mode="ATR_RISK_SCALED",
            fixed_quote_usdt=150.0,
            balance_usdt=10000.0,
            price=100.0,
            atr14=0.5,
            risk_per_trade_pct=1.0,
            atr_stop_multiplier=2.0,
            max_quote_usdt=4000.0,
        )
        high_vol = compute_adaptive_order_quote(
            mode="ATR_RISK_SCALED",
            fixed_quote_usdt=150.0,
            balance_usdt=10000.0,
            price=100.0,
            atr14=3.0,
            risk_per_trade_pct=1.0,
            atr_stop_multiplier=2.0,
            max_quote_usdt=4000.0,
        )
        self.assertGreater(low_vol["quote_usdt"], high_vol["quote_usdt"])

    def test_backtester_and_comparison(self):
        candles = _synthetic_candles(80)
        bt = run_backtest(
            candles=candles,
            symbol="SOLUSDT",
            interval="5m",
            preset="VOLATILITY_BREAKOUT",
            initial_capital_usdt=1000.0,
            quote_order_usdt=200.0,
            take_profit_pct=4.0,
            trailing_stop_pct=1.5,
            gain_threshold_pct=2.0,
            max_rsi_entry=95.0,
        )
        self.assertEqual(bt["candle_count"], 80)
        self.assertGreaterEqual(len(bt["trades"]), 1)

        cmp_res = run_backtest_comparison(
            candles=candles,
            symbol="SOLUSDT",
            interval="5m",
            initial_capital_usdt=1000.0,
            quote_order_usdt=200.0,
            take_profit_pct=4.0,
            trailing_stop_pct=1.5,
            gain_threshold_pct=2.0,
            max_rsi_entry=95.0,
        )
        self.assertEqual(len(cmp_res["rows"]), 3)
        self.assertEqual(cmp_res["best_preset"], cmp_res["rows"][0]["preset"])

    def test_analytics_and_csv_formula_safety(self):
        perf = compute_performance_analytics(
            [
                {"timestamp": 1000, "order_id": 1, "symbol": "BTCUSDT", "side": "SELL", "price": 100, "quantity": 1, "fee_usdt": 0.1, "pnl_usdt": 15.0, "status": "TAKE_PROFIT", "transport": "WS"},
                {"timestamp": 2000, "order_id": 2, "symbol": "BTCUSDT", "side": "SELL", "price": 98, "quantity": 1, "fee_usdt": 0.1, "pnl_usdt": -5.0, "status": "TRAILING_STOP", "transport": "WS"},
            ],
            1000.0,
        )
        self.assertEqual(perf["closed_trades"], 2)
        self.assertEqual(perf["wins"], 1)
        self.assertAlmostEqual(perf["profit_factor"], 3.0, places=2)

        csv_out = trades_to_csv(
            [
                {
                    "timestamp": 1000,
                    "order_id": 1,
                    "symbol": "=CMD()",
                    "side": "SELL",
                    "price": 100,
                    "quantity": 1,
                    "fee_usdt": 0.1,
                    "pnl_usdt": 5.0,
                    "status": "FILLED",
                    "transport": "WS",
                    "client_order_id": "+EVIL",
                }
            ]
        )
        self.assertIn("'=CMD()", csv_out)
        self.assertIn("'+EVIL", csv_out)

    def test_protections_validation_and_metrics(self):
        pm = ProtectionManager(ProtectionsConfig(cooldown_minutes=5, stoploss_trade_limit=2))
        pm.lock_pair("ETHUSDT", 15, "Manual test")
        locked, _ = pm.is_locked("ETHUSDT")
        self.assertTrue(locked)

        bind_issues = validate_non_loopback_bind("0.0.0.0", allow_remote_bind=False, operator_passcode="short")
        self.assertGreaterEqual(len(bind_issues), 2)

        cfg_issues = validate_config(
            {
                "exchange": {"pairs": ["BTCUSDT"]},
                "strategy": {
                    "preset": "EMA_MACD_TREND",
                    "position_sizing_mode": "ATR_RISK_SCALED",
                    "risk_per_trade_pct": 1.2,
                    "atr_stop_multiplier": 2.0,
                    "take_profit_pct": 4.5,
                    "trailing_stop_pct": 1.5,
                    "quote_order_usdt": 100,
                    "gain_threshold_pct": 2.0,
                    "orphan_timeout_seconds": 60,
                },
                "risk_guardrails": {
                    "max_concurrent_positions": 3,
                    "max_daily_loss_usdt": 200,
                    "max_spread_bps": 45,
                    "max_rsi_entry": 78,
                },
            }
        )
        self.assertEqual(cfg_issues, [])

        metrics = format_prometheus_metrics(
            {
                "is_running": True,
                "circuit_breaker_tripped": False,
                "user_data_stream_connected": True,
                "balance_usdt": 5000.0,
                "daily_pnl": 25.0,
                "daily_drawdown_pct": 0.2,
                "in_flight_notional_usdt": 0.0,
                "active_positions": {},
                "tracked_orders": {},
                "protections": {"active_locks": []},
                "analytics": {"closed_trades": 2, "win_rate_pct": 50.0, "profit_factor": 2.0},
            },
            uptime_sec=60,
            ws_clients=1,
            mode="TESTNET",
            preset="EMA_MACD_TREND",
            sizing="ATR_RISK_SCALED",
        )
        self.assertIn("binance_bot_user_stream_connected 1", metrics)
        self.assertIn('preset="EMA_MACD_TREND"', metrics)

    def test_phase4_hardening_and_login_rate_limiter(self):
        # 1. Dynamic exchangeInfo cache + NOTIONAL & MIN_NOTIONAL
        parsed = parse_exchange_info_symbols(
            {
                "symbols": [
                    {
                        "symbol": "BTCUSDT",
                        "status": "TRADING",
                        "filters": [
                            {"filterType": "PRICE_FILTER", "tickSize": "0.01"},
                            {"filterType": "LOT_SIZE", "stepSize": "0.00001", "minQty": "0.00001"},
                            {"filterType": "NOTIONAL", "minNotional": "5.0"},
                        ],
                    },
                    {
                        "symbol": "SOLUSDT",
                        "status": "TRADING",
                        "filters": [
                            {"filterType": "PRICE_FILTER", "tickSize": "0.01"},
                            {"filterType": "LOT_SIZE", "stepSize": "0.01", "minQty": "0.01"},
                            {"filterType": "MIN_NOTIONAL", "minNotional": "10.0"},
                        ],
                    },
                ]
            }
        )
        self.assertEqual(len(parsed), 2)
        cache = ExchangeFilterCache(ttl_seconds=60.0)
        self.assertEqual(cache.get_snapshot(["BTCUSDT"])["source"], "DEFAULT_FALLBACK")
        cache.update_from_exchange_info(
            {
                "symbols": [
                    {
                        "symbol": "ETHUSDT",
                        "status": "TRADING",
                        "filters": [
                            {"filterType": "PRICE_FILTER", "tickSize": "0.05"},
                            {"filterType": "LOT_SIZE", "stepSize": "0.0001", "minQty": "0.0001"},
                            {"filterType": "NOTIONAL", "minNotional": "6.0"},
                        ],
                    }
                ]
            },
            now=1000.0,
        )
        self.assertFalse(cache.is_expired(now=1030.0))
        self.assertTrue(cache.is_expired(now=1070.0))
        self.assertEqual(cache.get_snapshot(["ETHUSDT"])["source"], "BINANCE_EXCHANGE_INFO")
        self.assertEqual(float(cache.get_filter("ethusdt")["tickSize"]), 0.05)

        # 2. API Weight Guard
        wg = ApiWeightGuard(max_weight_1m=6000, limit_pct=80)
        wg.record_header_weight("3000", now=1000.0)
        self.assertFalse(wg.is_throttled(now=1000.0))
        wg.record_estimated_weight(2000, now=1005.0)
        self.assertTrue(wg.is_throttled(now=1005.0))
        self.assertFalse(wg.is_throttled(now=1066.0))

        # 3. Per-symbol async mutex & post-confirm cooldown
        async def _verify_queue():
            sq = SymbolExecutionQueue()
            events = []

            async def task_one():
                async with sq.lock("BTCUSDT"):
                    events.append("1-start")
                    await asyncio.sleep(0.02)
                    events.append("1-end")

            async def task_two():
                async with sq.lock("BTCUSDT"):
                    events.append("2-start")
                    events.append("2-end")

            await asyncio.gather(task_one(), task_two())
            self.assertLess(events.index("1-end"), events.index("2-start"))
            sq.mark_order_confirmed("BTCUSDT", 5.0, now=2000.0)
            self.assertTrue(sq.is_in_cooldown("BTCUSDT", now=2002.0))
            self.assertFalse(sq.is_in_cooldown("BTCUSDT", now=2006.0))

        asyncio.run(_verify_queue())

        # 4. Transient vs Fatal error classifier
        tr = classify_exchange_error(Exception("APIError(code=-1021): Timestamp out of recvWindow"))
        self.assertEqual(tr.severity, "TRANSIENT")
        self.assertFalse(tr.should_alert_telegram)

        ft = classify_exchange_error(Exception("APIError(code=-2010): Account has insufficient balance"))
        self.assertEqual(ft.severity, "FATAL")
        self.assertTrue(ft.should_alert_telegram)

        # 5. Login brute-force rate limiter
        limiter = LoginRateLimiter(max_attempts=5, window_seconds=60.0, block_seconds=300.0)
        for idx in range(4):
            allowed, _, remaining = limiter.record_failure("10.0.0.1", now=1000.0 + idx)
            self.assertTrue(allowed)
            self.assertEqual(remaining, 4 - idx)
        allowed, retry_after, _ = limiter.record_failure("10.0.0.1", now=1005.0)
        self.assertFalse(allowed)
        self.assertGreaterEqual(retry_after, 295)
        allowed_chk, _, _ = limiter.check("10.0.0.1", now=1010.0)
        self.assertFalse(allowed_chk)
        allowed_other, _, _ = limiter.check("10.0.0.2", now=1010.0)
        self.assertTrue(allowed_other)
        allowed_after, _, _ = limiter.check("10.0.0.1", now=1310.0)
        self.assertTrue(allowed_after)

        # 6. Validation & Prometheus metrics for Phase 4
        bad_cfg = validate_config(
            {
                "exchange": {"pairs": ["BTCUSDT"]},
                "strategy": {
                    "preset": "EMA_MACD_TREND",
                    "position_sizing_mode": "FIXED_QUOTE",
                    "risk_per_trade_pct": 1.0,
                    "atr_stop_multiplier": 2.0,
                    "take_profit_pct": 4.5,
                    "trailing_stop_pct": 1.5,
                    "quote_order_usdt": 100,
                    "gain_threshold_pct": 2.0,
                    "orphan_timeout_seconds": 60,
                },
                "risk_guardrails": {
                    "max_concurrent_positions": 3,
                    "max_daily_loss_usdt": 200,
                    "max_spread_bps": 45,
                    "max_rsi_entry": 78,
                    "api_weight_limit_pct": 10,
                    "post_confirm_cooldown_seconds": 120,
                },
            }
        )
        self.assertEqual(len(bad_cfg), 2)
        fields = {item["field"] for item in bad_cfg}
        self.assertIn("risk_guardrails.api_weight_limit_pct", fields)
        self.assertIn("risk_guardrails.post_confirm_cooldown_seconds", fields)

        metrics = format_prometheus_metrics(
            {
                "is_running": True,
                "circuit_breaker_tripped": False,
                "user_data_stream_connected": True,
                "balance_usdt": 1000.0,
                "daily_pnl": 0.0,
                "daily_drawdown_pct": 0.0,
                "in_flight_notional_usdt": 0.0,
                "active_positions": {},
                "tracked_orders": {},
                "protections": {"active_locks": []},
                "analytics": {"closed_trades": 0, "win_rate_pct": 0.0, "profit_factor": 0.0},
                "hardening": {
                    "api_weight": {"used_weight_1m": 1250, "throttled": True},
                    "exchange_filters": {"cached_symbols_count": 8},
                    "error_stats": {"transient_count": 4, "fatal_count": 1},
                },
            },
            uptime_sec=10,
            ws_clients=1,
        )
        self.assertIn("binance_bot_api_weight_used_1m 1250", metrics)
        self.assertIn("binance_bot_api_weight_throttled 1", metrics)
        self.assertIn("binance_bot_exchange_filters_cached 8", metrics)
        self.assertIn("binance_bot_transient_errors_total 4", metrics)
        self.assertIn("binance_bot_fatal_errors_total 1", metrics)

    def test_phase5_execution_strategies_and_overrides(self):
        # 1. TrailingBuyTracker dip-chasing, rebound confirmation, timeout & spike abort
        tb = TrailingBuyTracker()
        t0 = 1000.0
        watch = tb.arm("solusdt", 100.0, "Breakout", rebound_pct=0.5, timeout_sec=120, now_sec=t0)
        self.assertEqual(watch["symbol"], "SOLUSDT")
        self.assertAlmostEqual(watch["rebound_target_price"], 100.5, places=4)

        dip = tb.evaluate_tick("SOLUSDT", 98.0, now_sec=t0 + 5)
        self.assertEqual(dip["action"], "WAIT")
        self.assertAlmostEqual(dip["watch"]["lowest_price"], 98.0, places=4)
        self.assertAlmostEqual(dip["watch"]["rebound_target_price"], 98.49, places=4)

        rebound = tb.evaluate_tick("SOLUSDT", 98.55, now_sec=t0 + 10)
        self.assertEqual(rebound["action"], "TRIGGER_BUY")
        self.assertFalse(tb.is_armed("SOLUSDT", now_sec=t0 + 11))

        tb.arm("BTCUSDT", 60000.0, "Signal", rebound_pct=0.4, timeout_sec=20, now_sec=t0)
        expired = tb.evaluate_tick("BTCUSDT", 59950.0, now_sec=t0 + 25)
        self.assertEqual(expired["action"], "EXPIRED")
        self.assertEqual(expired["reason"], "TIMEOUT")

        tb.arm("ETHUSDT", 3000.0, "Signal", rebound_pct=0.4, timeout_sec=60, now_sec=t0)
        spiked = tb.evaluate_tick("ETHUSDT", 3060.0, now_sec=t0 + 5)
        self.assertEqual(spiked["action"], "EXPIRED")
        self.assertEqual(spiked["reason"], "MAX_CHASE_EXCEEDED")

        # 2. Multi-step Grid Take-Profit partial exit, idempotency & dust merge
        step1 = evaluate_grid_take_profit(
            entry_price=100.0,
            current_price=102.3,
            initial_quantity=10.0,
            remaining_quantity=10.0,
            executed_steps=[],
            steps=DEFAULT_GRID_SELL_STEPS,
            fee_rate_pct=0.1,
            min_notional_usdt=5.0,
        )
        self.assertTrue(step1["should_sell"])
        self.assertEqual(step1["step_index"], 1)
        self.assertAlmostEqual(step1["sell_quantity"], 3.5, places=4)
        self.assertFalse(step1["is_final_exit"])

        repeat = evaluate_grid_take_profit(
            entry_price=100.0,
            current_price=102.3,
            initial_quantity=10.0,
            remaining_quantity=6.5,
            executed_steps=[1],
            steps=DEFAULT_GRID_SELL_STEPS,
            fee_rate_pct=0.1,
            min_notional_usdt=5.0,
        )
        self.assertFalse(repeat["should_sell"])

        dust = evaluate_grid_take_profit(
            entry_price=100.0,
            current_price=103.0,
            initial_quantity=0.08,
            remaining_quantity=0.08,
            executed_steps=[],
            steps=DEFAULT_GRID_SELL_STEPS,
            fee_rate_pct=0.1,
            min_notional_usdt=5.0,
        )
        self.assertTrue(dust["should_sell"])
        self.assertTrue(dust["is_final_exit"])
        self.assertAlmostEqual(dust["sell_quantity"], 0.08, places=6)

        # 3. Per-symbol override resolution & validation
        sample_cfg = {
            "exchange": {"pairs": ["BTCUSDT", "SOLUSDT"]},
            "strategy": {
                "preset": "VOLATILITY_BREAKOUT",
                "position_sizing_mode": "FIXED_QUOTE",
                "risk_per_trade_pct": 1.0,
                "atr_stop_multiplier": 2.0,
                "take_profit_pct": 4.5,
                "trailing_stop_pct": 1.5,
                "quote_order_usdt": 100.0,
                "gain_threshold_pct": 2.5,
                "orphan_timeout_seconds": 60,
                "trailing_buy": {"enabled": False, "rebound_pct": 0.35, "timeout_seconds": 120},
                "grid_take_profit": {"enabled": False, "steps": list(DEFAULT_GRID_SELL_STEPS)},
                "symbol_overrides": {
                    "SOLUSDT": {
                        "quote_order_usdt": 250.0,
                        "take_profit_pct": 6.0,
                        "trailing_stop_pct": 2.0,
                        "trailing_buy_enabled": True,
                        "grid_take_profit_enabled": True,
                    }
                },
            },
            "risk_guardrails": {
                "max_concurrent_positions": 3,
                "max_daily_loss_usdt": 150.0,
                "max_spread_bps": 25.0,
                "max_rsi_entry": 78.0,
            },
        }
        self.assertEqual(validate_config(sample_cfg), [])
        eff_sol = resolve_effective_symbol_config(sample_cfg, "solusdt")
        self.assertEqual(eff_sol["quote_order_usdt"], 250.0)
        self.assertTrue(eff_sol["trailing_buy_enabled"])
        self.assertTrue(eff_sol["grid_take_profit_enabled"])
        eff_btc = resolve_effective_symbol_config(sample_cfg, "BTCUSDT")
        self.assertEqual(eff_btc["quote_order_usdt"], 100.0)
        self.assertFalse(eff_btc["trailing_buy_enabled"])

        self.assertGreaterEqual(
            len(validate_grid_sell_steps([{"step_index": 1, "target_gain_pct": 2.0, "sell_share_pct": 50.0}])), 1
        )
        _, bad_ov_issues = validate_symbol_override("INVALID", {"takeProfitPct": 2.0, "trailingStopPct": 2.5}, sample_cfg)
        self.assertGreaterEqual(len(bad_ov_issues), 2)

        # 4. SQLite persistence for Grid TP partial-exit metadata
        db = AuditDatabase(":memory:")
        db.upsert_position(
            "SOLUSDT",
            150.0,
            0.65,
            154.0,
            151.69,
            156.75,
            None,
            initial_quantity=1.0,
            executed_grid_steps=[1],
            realized_partial_pnl_usdt=1.42,
        )
        loaded = db.load_open_positions()
        self.assertEqual(len(loaded), 1)
        self.assertEqual(loaded[0]["executed_grid_steps"], [1])
        self.assertAlmostEqual(loaded[0]["initial_quantity"], 1.0, places=4)
        self.assertAlmostEqual(loaded[0]["realized_partial_pnl_usdt"], 1.42, places=4)

        # 5. SQLite persistence for per-symbol overrides + Phase 5 Prometheus metrics
        db.upsert_symbol_override("SOLUSDT", {"quote_order_usdt": 250.0, "trailing_buy_enabled": False})
        persisted_ov = db.load_symbol_overrides()
        self.assertIn("SOLUSDT", persisted_ov)
        self.assertEqual(persisted_ov["SOLUSDT"]["quote_order_usdt"], 250.0)
        self.assertFalse(persisted_ov["SOLUSDT"]["trailing_buy_enabled"])
        db.delete_symbol_override("SOLUSDT")
        self.assertEqual(db.load_symbol_overrides(), {})

        p5_metrics = format_prometheus_metrics(
            {
                "is_running": True,
                "circuit_breaker_tripped": False,
                "user_data_stream_connected": True,
                "balance_usdt": 1000.0,
                "daily_pnl": 0.0,
                "daily_drawdown_pct": 0.0,
                "in_flight_notional_usdt": 0.0,
                "active_positions": {},
                "tracked_orders": {},
                "protections": {"active_locks": []},
                "analytics": {"closed_trades": 0, "win_rate_pct": 0.0, "profit_factor": 0.0},
                "trailing_buy_watches": [{"symbol": "SOLUSDT"}],
                "symbol_overrides": {"SOLUSDT": {"quote_order_usdt": 250.0}, "ETHUSDT": {"take_profit_pct": 5.0}},
            },
            uptime_sec=10,
            ws_clients=1,
        )
        self.assertIn("binance_bot_trailing_buy_watches 1", p5_metrics)
        self.assertIn("binance_bot_symbol_overrides_count 2", p5_metrics)

    def test_phase6_ops_readiness_backup_and_throttler(self):
        # 1. Production readiness verdicts: READY, CAUTION, BLOCKED
        now = 1795852800.0
        ready = evaluate_production_readiness(
            execution_mode="MAINNET",
            operator_auth_configured=True,
            binance_credentials_configured=True,
            protections_enabled=True,
            max_daily_loss_usdt=150.0,
            api_weight_throttled=False,
            api_weight_utilization_pct=15.0,
            exchange_filters_source="BINANCE_EXCHANGE_INFO",
            exchange_filters_cached=5,
            telegram_configured=True,
            backups=[{"filename": "bot_audit_20261129_070000.db", "size_bytes": 4096, "created_at": now - 1200}],
            db_ok=True,
            circuit_breaker_tripped=False,
            now_sec=now,
        )
        self.assertEqual(ready["verdict"], "READY")
        self.assertEqual(ready["score"], 100)
        self.assertEqual(len(ready["checks"]), 8)

        caution = evaluate_production_readiness(
            execution_mode="TESTNET",
            operator_auth_configured=True,
            binance_credentials_configured=False,
            protections_enabled=True,
            max_daily_loss_usdt=150.0,
            api_weight_throttled=False,
            api_weight_utilization_pct=10.0,
            exchange_filters_source="DEFAULT_FALLBACK",
            exchange_filters_cached=5,
            telegram_configured=False,
            backups=[],
            db_ok=True,
            circuit_breaker_tripped=False,
            now_sec=now,
        )
        self.assertEqual(caution["verdict"], "CAUTION")
        self.assertEqual(caution["fail_count"], 0)
        self.assertEqual(caution["warn_count"], 4)

        blocked = evaluate_production_readiness(
            execution_mode="MAINNET",
            operator_auth_configured=False,
            binance_credentials_configured=False,
            protections_enabled=False,
            max_daily_loss_usdt=100.0,
            api_weight_throttled=True,
            api_weight_utilization_pct=95.0,
            exchange_filters_source="DEFAULT_FALLBACK",
            exchange_filters_cached=0,
            telegram_configured=False,
            backups=[],
            db_ok=False,
            circuit_breaker_tripped=True,
            now_sec=now,
        )
        self.assertEqual(blocked["verdict"], "BLOCKED")
        self.assertEqual(blocked["fail_count"], 5)

        # 2. AlertThrottler deduplication & force bypass
        throttler = AlertThrottler(cooldown_sec=30.0)
        self.assertTrue(throttler.should_send("fatal:-1013", force=False, now_sec=1000.0))
        self.assertFalse(throttler.should_send("fatal:-1013", force=False, now_sec=1010.0))
        self.assertEqual(throttler.suppressed_count, 1)
        self.assertTrue(throttler.should_send("fatal:-2010", force=False, now_sec=1010.0))
        self.assertTrue(throttler.should_send("fatal:-1013", force=True, now_sec=1012.0))
        self.assertTrue(throttler.should_send("fatal:-1013", force=False, now_sec=1045.0))

        # 3. Backup filename & retention helper
        fname = format_backup_filename(1795852800.0)
        self.assertTrue(fname.startswith("bot_audit_"))
        self.assertTrue(fname.endswith(".db"))
        self.assertEqual(
            select_backups_to_prune(["a.db", "b.db", "c.db", "d.db"], max_keep=2),
            ["c.db", "d.db"],
        )

        # 4. Real WAL-safe SQLite backup & pruning in temp directory
        with tempfile.TemporaryDirectory() as tmpdir:
            db_path = os.path.join(tmpdir, "bot_audit.db")
            db = AuditDatabase(db_path)
            try:
                self.assertTrue(db.is_healthy())
                db.upsert_symbol_override("BTCUSDT", {"quote_order_usdt": 300.0})
                r1 = db.create_backup(max_keep=2)
                r2 = db.create_backup(max_keep=2)
                r3 = db.create_backup(max_keep=2)
                self.assertGreater(r1["created"]["size_bytes"], 0)
                self.assertNotEqual(r1["created"]["filename"], r2["created"]["filename"])
                self.assertEqual(len(r3["backups"]), 2)
                self.assertEqual(len(r3["pruned"]), 1)

                restored = AuditDatabase(os.path.join(tmpdir, "backups", r3["created"]["filename"]))
                try:
                    self.assertEqual(restored.load_symbol_overrides()["BTCUSDT"]["quote_order_usdt"], 300.0)
                finally:
                    restored.close()
            finally:
                db.close()

    def test_order_identity_and_executor_terminal_tracking(self):
        cid = build_client_order_id("g1_", "SOLUSDT")
        self.assertTrue(cid.startswith("g1_"))
        self.assertLessEqual(len(cid), 36)

        gtp_cid = build_client_order_id("gtp_", "BTCUSDT")
        self.assertTrue(gtp_cid.startswith("gtp_"))

        dummy_engine = types.SimpleNamespace(cancel_order=lambda sym, oid: {"orderId": oid, "status": "CANCELED"})
        mgr = OrderLifecycleManager(dummy_engine)
        mgr.register_order({"orderId": 4242, "clientOrderId": cid}, "SOLUSDT", "SELL", 160.0, 1.5, client_order_id=cid)
        self.assertIn(4242, mgr.orders)
        self.assertIn(4242, system_state.tracked_orders)

        mgr.mark_order_terminal(4242, "FILLED", client_order_id=cid)
        self.assertNotIn(4242, mgr.orders)
        self.assertNotIn(4242, system_state.tracked_orders)
        self.assertTrue(mgr.terminal_tracker.is_terminal(4242))

        snap = system_state.get_snapshot()
        snap["tracked_orders"][9999] = {"symbol": "FAKE"}
        self.assertNotIn(9999, system_state.tracked_orders)

    def test_trailing_engine_restore_and_price_guards(self):
        eng = DynamicTrailingEngine(trailing_pct=2.0, fee_rate_pct=0.1)
        pos = eng.open_position(
            "ETHUSDT",
            entry_price=100.0,
            quantity=1.0,
            take_profit_price=140.0,
            take_profit_order_id=None,
            highest_price=125.0,
        )
        self.assertEqual(pos.highest_price, 125.0)
        self.assertAlmostEqual(pos.stop_price, 122.5, places=4)
        self.assertIsNone(eng.update_price("ETHUSDT", 0.0))
        self.assertIsNone(eng.update_price("ETHUSDT", float("nan")))
        self.assertIsNone(eng.update_price("ETHUSDT", float("inf")))
        self.assertEqual(eng.update_price("ETHUSDT", 122.0), "TRAILING_STOP")

    def test_rest_and_ws_small_btc_sell_and_rpc_envelope(self):
        rest = BinanceExecutionClient("k", "s", testnet=True)
        # 0.002 BTC (~180 USDT) must NOT fail MIN_NOTIONAL via a fake $100 dummy price
        self.assertEqual(rest.format_quantity("BTCUSDT", 0.002009), "0.002")
        with self.assertRaises(ValueError):
            rest.format_quantity("BTCUSDT", 0.0)

        # Unwrap ApiResponse-like object on get_order
        class _FakeResp:
            headers = {"X-MBX-USED-WEIGHT-1M": "120"}

            def data(self):
                return {"orderId": 77, "status": "FILLED"}

        rest.spot.get_order = lambda **kwargs: _FakeResp()
        fetched = rest.get_order("BTCUSDT", 77)
        self.assertEqual(fetched["status"], "FILLED")
        self.assertEqual(rest.weight_guard.get_status()["used_weight_1m"], 120)

        engine = SpeedExecutionEngine("k", "s", testnet=True)
        engine.ubwa.is_stream_active = lambda sid: True
        engine.ubwa.send_websocket_api_request = lambda **kwargs: {
            "id": kwargs["request_id"],
            "status": 200,
            "result": {"orderId": 888, "executedQty": "0.002", "cummulativeQuoteQty": "180.0"},
        }
        sell_res = engine.place_fast_market_sell("BTCUSDT", 0.002, new_client_order_id="sl_test")
        self.assertEqual(sell_res["orderId"], 888)
        self.assertEqual(sell_res["_transport"], "WS_API")

        # Fatal WS API reject must raise instead of falling back to duplicate REST execution
        rest_called = {"count": 0}
        engine.fallback_rest.execute_market_sell = lambda *a, **k: (
            rest_called.__setitem__("count", rest_called["count"] + 1) or {}
        )
        engine.ubwa.send_websocket_api_request = lambda **kwargs: {
            "id": kwargs["request_id"],
            "status": 400,
            "error": {"code": -2010, "msg": "Account has insufficient balance for requested action."},
        }
        with self.assertRaises(_WsExchangeError):
            engine.place_fast_market_sell("BTCUSDT", 0.002, new_client_order_id="sl_fatal")
        self.assertEqual(rest_called["count"], 0)

    def test_database_opened_at_zero_order_id_and_concurrency(self):
        db = AuditDatabase(":memory:")
        try:
            db.upsert_position("BTCUSDT", 60000.0, 0.01, 60000.0, 59100.0, 62700.0, 100)
            first_opened = db.load_open_positions()[0]["opened_at"]
            db.upsert_position("BTCUSDT", 60000.0, 0.01, 61500.0, 60577.5, 62700.0, 100)
            second = db.load_open_positions()[0]
            self.assertEqual(second["opened_at"], first_opened)
            self.assertEqual(second["highest_price"], 61500.0)

            # Multiple order_id=0 rows must map to NULL and not trigger UNIQUE constraint collisions
            db.record_order(0, "btcusdt", "buy", 60000.0, 0.01, "FILLED", fee_usdt=0.6)
            db.record_order(0, "ethusdt", "sell", 3000.0, 0.1, "FILLED", fee_usdt=0.3, pnl_usdt=5.0)
            self.assertEqual(len(db.recent_trades(10)), 2)

            errors = []

            def worker(idx: int):
                try:
                    for n in range(15):
                        db.record_order(
                            10000 + idx * 100 + n,
                            "SOLUSDT",
                            "SELL",
                            150.0,
                            1.0,
                            "FILLED",
                            fee_usdt=0.15,
                            pnl_usdt=1.0,
                        )
                        db.upsert_position("SOLUSDT", 150.0, 1.0, 150.0 + n, 148.0, 160.0, None)
                        db.recent_trades(5)
                except Exception as exc:
                    errors.append(exc)

            threads = [threading.Thread(target=worker, args=(i,)) for i in range(4)]
            for t in threads:
                t.start()
            for t in threads:
                t.join()
            self.assertEqual(errors, [])
        finally:
            db.close()

    def test_backtester_no_lookahead_and_fee_accounting(self):
        # Build oscillating warmup candles (so RSI stays near 50), a breakout entry bar, then a green candle
        # that spikes to TP (+5%) and closes +2% above entry (must exit at TAKE_PROFIT, not look-ahead TSL).
        candles = []
        base_ts = 1700000000
        for i in range(30):
            c_val = 100.5 if i % 2 == 0 else 99.5
            candles.append(
                {
                    "time": base_ts + i * 300,
                    "open": 100.0,
                    "high": 100.7,
                    "low": 99.3,
                    "close": c_val,
                    "volume": 100.0,
                }
            )
        # Bar 30: breakout entry (+3% close -> enters at 103.0)
        candles.append(
            {
                "time": base_ts + 30 * 300,
                "open": 100.0,
                "high": 103.1,
                "low": 100.0,
                "close": 103.0,
                "volume": 500.0,
            }
        )
        # Bar 31: spikes to 110.0 (well past +4% TP ~107.12), low stays above prior trail stop (~101.45), closes at 105.0
        candles.append(
            {
                "time": base_ts + 31 * 300,
                "open": 103.0,
                "high": 110.0,
                "low": 102.5,
                "close": 105.0,
                "volume": 600.0,
            }
        )
        bt = run_backtest(
            candles=candles,
            symbol="SOLUSDT",
            interval="5m",
            preset="VOLATILITY_BREAKOUT",
            initial_capital_usdt=1000.0,
            quote_order_usdt=200.0,
            take_profit_pct=4.0,
            trailing_stop_pct=1.5,
            gain_threshold_pct=2.0,
            max_rsi_entry=99.0,
            fee_rate_pct=0.1,
            slippage_bps=0.0,
            enable_protections=False,
        )
        self.assertEqual(len(bt["trades"]), 1)
        self.assertEqual(bt["trades"][0]["exit_reason"], "TAKE_PROFIT")
        # Entry fee (~0.20) + Exit fee (~0.208) ~= 0.408 (must NOT double-count entry_fee as ~0.608)
        self.assertLess(bt["performance"]["total_fees_usdt"], 0.45)

    def test_analytics_ms_timestamp_and_csv_whitespace_escape(self):
        ms_ts = 1700000000000
        perf = compute_performance_analytics(
            [
                {
                    "timestamp": ms_ts,
                    "order_id": 1,
                    "symbol": "BTCUSDT",
                    "side": "SELL",
                    "price": 100,
                    "quantity": 1,
                    "fee_usdt": 0.1,
                    "pnl_usdt": 10.0,
                    "status": "TAKE_PROFIT",
                    "transport": "WS",
                }
            ],
            1000.0,
        )
        # Initial equity curve point must remain in milliseconds (not ms * 1000)
        self.assertLess(perf["equity_curve"][0]["timestamp"], 2_000_000_000_000)
        self.assertEqual(perf["equity_curve"][0]["timestamp"], ms_ts)

        csv_out = trades_to_csv(
            [
                {
                    "timestamp": ms_ts,
                    "order_id": 1,
                    "symbol": "  =HYPERLINK()",
                    "side": "SELL",
                    "price": 100,
                    "quantity": 1,
                    "fee_usdt": 0.1,
                    "pnl_usdt": 5.0,
                    "status": "\t+1+1",
                    "transport": "WS",
                    "client_order_id": "ok",
                }
            ]
        )
        self.assertIn("'  =HYPERLINK()", csv_out)
        self.assertIn("'\t+1+1", csv_out)

    def test_grid_tp_min_notional_slice_and_validation_guards(self):
        # Remaining value = 12 USDT (> 5 USDT min_notional), step 1 share 35% = 4.2 USDT (< 5 USDT).
        # Must bump slice >= min_notional or merge into final exit rather than emitting a sub-min_notional order.
        ev = evaluate_grid_take_profit(
            entry_price=100.0,
            current_price=103.0,
            initial_quantity=0.1165,
            remaining_quantity=0.1165,
            executed_steps=[],
            steps=DEFAULT_GRID_SELL_STEPS,
            fee_rate_pct=0.1,
            min_notional_usdt=5.0,
        )
        self.assertTrue(ev["should_sell"])
        self.assertGreaterEqual(ev["sell_quantity"] * 103.0, 5.0)

        # Sub-cent precision in TrailingBuyTracker
        tb = TrailingBuyTracker()
        w = tb.arm("PEPEUSDT", 0.00001234, "Signal", rebound_pct=0.5, timeout_sec=60, now_sec=1000.0)
        self.assertGreater(w["rebound_target_price"], 0.0)
        self.assertAlmostEqual(w["lowest_price"], 0.00001234, places=8)

        # Duplicate step_index & bool/NaN validation
        dup_issues = validate_grid_sell_steps(
            [
                {"step_index": 1, "target_gain_pct": 2.0, "sell_share_pct": 50.0},
                {"step_index": 1, "target_gain_pct": 4.0, "sell_share_pct": 50.0},
            ]
        )
        self.assertTrue(any("step_index" in i["field"] for i in dup_issues))

        _, ov_issues = validate_symbol_override(
            "SOLUSDT",
            {"quoteOrderUsdt": True, "takeProfitPct": float("nan")},
            {"strategy": {"take_profit_pct": 4.5, "trailing_stop_pct": 1.5}},
        )
        self.assertGreaterEqual(len(ov_issues), 2)

        malformed_issues = validate_config(
            {
                "exchange": {"pairs": ["BTCUSDT"]},
                "strategy": {
                    "preset": "VOLATILITY_BREAKOUT",
                    "position_sizing_mode": "FIXED_QUOTE",
                    "take_profit_pct": float("nan"),
                    "trailing_stop_pct": True,
                    "quote_order_usdt": "not-a-number",
                    "gain_threshold_pct": float("inf"),
                    "orphan_timeout_seconds": "bad",
                },
                "risk_guardrails": {
                    "max_concurrent_positions": False,
                    "max_daily_loss_usdt": None,
                    "max_spread_bps": "oops",
                    "max_rsi_entry": float("nan"),
                },
            }
        )
        self.assertGreaterEqual(len(malformed_issues), 6)

    def test_hardening_indicators_and_scanner_fixes(self):
        # Quoted JSON code & non-false-positive on order IDs containing '502'
        quoted = classify_exchange_error(Exception('{"code":-1021,"msg":"Timestamp for this request is outside recvWindow"}'))
        self.assertEqual(quoted.code, "-1021")
        self.assertEqual(quoted.severity, "TRANSIENT")

        order_id_err = classify_exchange_error(Exception("Order 1250234 rejected due to custom policy"))
        self.assertEqual(order_id_err.severity, "FATAL")

        # Small balance clamp must never exceed balance_usdt
        small_sz = compute_adaptive_order_quote(
            mode="ATR_RISK_SCALED",
            fixed_quote_usdt=100.0,
            balance_usdt=15.0,
            price=100.0,
            atr14=1.0,
            min_quote_usdt=20.0,
        )
        self.assertLessEqual(small_sz["quote_usdt"], 15.0)

        # Cache key isolation by (symbol, interval, limit)
        eng = HistoricalIndicatorEngine("k", "s", testnet=True)
        calls = []
        eng.client = types.SimpleNamespace(
            get_klines=lambda symbol, interval, limit: (
                calls.append((symbol, interval, limit))
                or [[1700000000000 + i * 60000, "100", "101", "99", "100.5", "10"] for i in range(limit)]
            )
        )
        eng.fetch_candles("BTCUSDT", interval="5m", limit=50)
        eng.fetch_candles("BTCUSDT", interval="15m", limit=50)
        eng.fetch_candles("BTCUSDT", interval="5m", limit=100)
        self.assertEqual(len(calls), 3)

        # Per-symbol gain_threshold override & non-positive price guard
        det = VolatilityDetector(gain_threshold=5.0, interval_seconds=60, cooldown_seconds=10)
        self.assertFalse(det.register_price_tick("SOLUSDT", 0.0, now=1000.0))
        self.assertFalse(det.register_price_tick("SOLUSDT", float("nan"), now=1001.0))
        self.assertFalse(det.register_price_tick("SOLUSDT", 100.0, now=1002.0))
        self.assertFalse(det.register_price_tick("SOLUSDT", 103.0, gain_threshold=5.0, now=1005.0))
        self.assertTrue(det.register_price_tick("SOLUSDT", 103.0, gain_threshold=2.5, now=1006.0))

    def test_auth_scrypt_and_telegram_redaction(self):
        auth = JwtAuthManager("test-secret", "SuperSecretPass123!")
        self.assertFalse(hasattr(auth, "operator_passcode"))
        self.assertTrue(auth.verify_passcode("SuperSecretPass123!"))
        self.assertFalse(auth.verify_passcode("WrongPass123!"))
        self.assertFalse(auth.verify_passcode(""))

        called_cmds = []

        async def _status(args):
            called_cmds.append(args)
            return "OK"

        bot = TelegramRpcBot(
            bot_token="123456:SECRET_TOKEN_ABC",
            allowed_chat_id="999",
            command_handlers={"/status": _status},
        )
        redacted = bot._redact_secret(
            RuntimeError("Failed https://api.telegram.org/bot123456:SECRET_TOKEN_ABC/getUpdates")
        )
        self.assertNotIn("123456:SECRET_TOKEN_ABC", redacted)
        self.assertIn("***", redacted)

        # Verify @botname stripping in command dispatch
        sent = []

        async def _fake_send(text, dedupe_key=None, force=False):
            sent.append(text)
            return True

        bot.send_message = _fake_send
        asyncio.run(bot._handle_update({"message": {"chat": {"id": "999"}, "text": "/status@MyCustomBot arg1"}}))
        self.assertEqual(sent, ["OK"])
        self.assertEqual(called_cmds, [["arg1"]])

        # Verify WS API v3 UserDataStreamClient signed subscription & event unwrapper
        uds = UserDataStreamClient(api_key="test_key", api_secret="test_secret", testnet=True)
        req = uds._build_subscribe_request("sub-1")
        self.assertEqual(req["method"], "userDataStream.subscribe.signature")
        self.assertEqual(len(req["params"]["signature"]), 64)
        unwrapped = uds.unwrap_event({"subscriptionId": 0, "event": {"e": "executionReport", "s": "BTCUSDT"}})
        self.assertEqual(unwrapped["e"], "executionReport")
        self.assertEqual(uds.unwrap_event({"e": "outboundAccountPosition"})["e"], "outboundAccountPosition")


if __name__ == "__main__":
    unittest.main()
