import asyncio
import sys
import types
import unittest
from pathlib import Path

# Allow running tests offline even if python-binance / fastapi / jwt are not yet installed
ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

if "binance" not in sys.modules:
    b_mod = types.ModuleType("binance")
    bc_mod = types.ModuleType("binance.client")
    bc_mod.Client = object
    b_mod.client = bc_mod
    sys.modules["binance"] = b_mod
    sys.modules["binance.client"] = bc_mod

if "jwt" not in sys.modules:
    jwt_mod = types.ModuleType("jwt")
    jwt_mod.PyJWTError = Exception
    jwt_mod.InvalidTokenError = Exception
    jwt_mod.encode = lambda payload, secret, algorithm="HS256": "stub"
    jwt_mod.decode = lambda token, secret, algorithms=None: {}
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
from core.hardening import (
    ApiWeightGuard,
    ExchangeFilterCache,
    SymbolExecutionQueue,
    classify_exchange_error,
    parse_exchange_info_symbols,
)
from core.metrics import format_prometheus_metrics
from core.protections import ProtectionManager, ProtectionsConfig
from core.validation import validate_config, validate_non_loopback_bind
from server.auth import LoginRateLimiter
from strategy.indicators import (
    compute_adaptive_order_quote,
    compute_indicators_from_candles,
    evaluate_strategy_signal,
)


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


if __name__ == "__main__":
    unittest.main()
