import os
import sys
import unittest

BOT_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if BOT_DIR not in sys.path:
    sys.path.insert(0, BOT_DIR)

from core.trade_policy import (
    TradePolicyConfig,
    compute_post_entry_wick_range,
    evaluate_position_exit_policy,
)
from core.trailing_engine import DynamicTrailingEngine
from core.backtester import run_backtest
from core.balance_cache import BalanceCache, parse_mini_ticker_array
from core.ws_api_ed25519 import (
    HAS_ED25519,
    build_canonical_query_string,
    build_ed25519_session_logon,
    verify_ed25519_signature,
)
from strategy.market_screening import (
    classify_market_regime,
    compute_log_returns,
    compute_pearson_correlation,
    compute_volume_z_score,
    evaluate_portfolio_correlation,
)
from core.validation import validate_config


def _candles_from_closes(closes, start_sec=1_700_000_000, step_sec=300):
    out = []
    for idx, close in enumerate(closes):
        prev = closes[idx - 1] if idx > 0 else close
        out.append(
            {
                "time": start_sec + idx * step_sec,
                "open": prev,
                "high": max(prev, close) * 1.002,
                "low": min(prev, close) * 0.998,
                "close": close,
                "volume": 100.0 + (idx % 5) * 8.0,
            }
        )
    return out


class TestTahap2(unittest.TestCase):
    def test_trade_policy_breakeven_lock_long(self):
        policy = TradePolicyConfig(
            take_profit_pct=4.5,
            trailing_stop_pct=1.5,
            breakeven_lock_enabled=True,
            breakeven_trigger_pct=1.2,
            breakeven_offset_pct=0.25,
            max_hold_minutes=0.0,
        )
        armed = evaluate_position_exit_policy(
            side="LONG",
            entry_price=100.0,
            entry_time_sec=1000.0,
            bar_time_sec=1300.0,
            bar_open=100.2,
            bar_high=101.4,
            bar_low=100.1,
            bar_close=101.0,
            highest_price=100.0,
            breakeven_locked=False,
            policy=policy,
        )
        self.assertFalse(armed["should_exit"])
        self.assertTrue(armed["breakeven_locked"])
        self.assertAlmostEqual(armed["effective_stop_price"], 100.25, places=4)

        stopped = evaluate_position_exit_policy(
            side="LONG",
            entry_price=100.0,
            entry_time_sec=1000.0,
            bar_time_sec=1600.0,
            bar_open=100.9,
            bar_high=101.0,
            bar_low=100.2,
            bar_close=100.3,
            highest_price=armed["new_highest_price"],
            breakeven_locked=armed["breakeven_locked"],
            policy=policy,
        )
        self.assertTrue(stopped["should_exit"])
        self.assertEqual(stopped["exit_reason"], "BREAKEVEN_STOP")
        self.assertGreaterEqual(stopped["trigger_price"], 100.249)

    def test_post_entry_wick_guard_and_time_stop(self):
        wick = compute_post_entry_wick_range(100.0, 106.0, 95.0, 100.5, True)
        self.assertTrue(wick["was_clipped"])
        self.assertEqual(wick["effective_low"], 100.0)
        self.assertEqual(wick["effective_high"], 100.5)

        policy = TradePolicyConfig(
            take_profit_pct=5.0,
            trailing_stop_pct=1.5,
            breakeven_lock_enabled=False,
            max_hold_minutes=30.0,
        )
        entry_bar_res = evaluate_position_exit_policy(
            side="LONG",
            entry_price=100.0,
            entry_time_sec=10_000.0,
            bar_time_sec=10_000.0,
            bar_open=96.0,
            bar_high=106.0,
            bar_low=95.0,
            bar_close=100.5,
            highest_price=100.0,
            policy=policy,
            is_entry_bar=True,
        )
        self.assertFalse(entry_bar_res["should_exit"])

        time_stop_res = evaluate_position_exit_policy(
            side="LONG",
            entry_price=100.0,
            entry_time_sec=10_000.0,
            bar_time_sec=10_000.0 + 30.0 * 60.0,
            bar_open=100.2,
            bar_high=100.5,
            bar_low=99.8,
            bar_close=100.3,
            highest_price=100.5,
            policy=policy,
        )
        self.assertTrue(time_stop_res["should_exit"])
        self.assertEqual(time_stop_res["exit_reason"], "TIME_STOP")

    def test_trade_policy_short_direction(self):
        policy = TradePolicyConfig(
            take_profit_pct=4.5,
            trailing_stop_pct=1.5,
            breakeven_lock_enabled=True,
            breakeven_trigger_pct=1.2,
            breakeven_offset_pct=0.25,
        )
        armed = evaluate_position_exit_policy(
            side="SHORT",
            entry_price=100.0,
            entry_time_sec=1000.0,
            bar_time_sec=1300.0,
            bar_open=99.8,
            bar_high=99.9,
            bar_low=98.5,
            bar_close=98.9,
            highest_price=100.0,
            lowest_price=100.0,
            policy=policy,
        )
        self.assertFalse(armed["should_exit"])
        self.assertTrue(armed["breakeven_locked"])
        self.assertAlmostEqual(armed["effective_stop_price"], 99.75, places=4)

        stopped = evaluate_position_exit_policy(
            side="SHORT",
            entry_price=100.0,
            entry_time_sec=1000.0,
            bar_time_sec=1600.0,
            bar_open=99.1,
            bar_high=99.85,
            bar_low=99.0,
            bar_close=99.7,
            highest_price=armed["new_highest_price"],
            lowest_price=armed["new_lowest_price"],
            breakeven_locked=True,
            policy=policy,
        )
        self.assertTrue(stopped["should_exit"])
        self.assertEqual(stopped["exit_reason"], "BREAKEVEN_STOP")

    def test_trailing_engine_breakeven_and_time_stop(self):
        eng = DynamicTrailingEngine(
            trailing_pct=1.5,
            breakeven_lock_enabled=True,
            breakeven_trigger_pct=1.2,
            breakeven_offset_pct=0.25,
            max_hold_minutes=60.0,
        )
        pos = eng.open_position("BTCUSDT", 100.0, 1.0, 105.0, opened_at=10_000.0)
        self.assertIsNone(eng.update_price("BTCUSDT", 101.4, now=10_060.0))
        self.assertTrue(pos.breakeven_locked)
        self.assertAlmostEqual(pos.stop_price, 100.25, places=4)
        self.assertEqual(eng.update_price("BTCUSDT", 100.2, now=10_120.0), "BREAKEVEN_STOP")

        eng2 = DynamicTrailingEngine(trailing_pct=2.0, max_hold_minutes=15.0)
        eng2.open_position("ETHUSDT", 200.0, 1.0, 220.0, opened_at=50_000.0)
        self.assertEqual(eng2.update_price("ETHUSDT", 200.5, now=50_000.0 + 900.0), "TIME_STOP")

    def test_backtester_breakeven_parity(self):
        closes = [99.6 if i % 2 == 0 else 100.4 for i in range(28)] + [103.5, 105.2, 103.6] + [103.6] * 8
        candles = _candles_from_closes(closes)
        res = run_backtest(
            candles,
            symbol="BTCUSDT",
            interval="5m",
            preset="VOLATILITY_BREAKOUT",
            initial_capital_usdt=10000.0,
            quote_order_usdt=1000.0,
            take_profit_pct=6.0,
            trailing_stop_pct=2.0,
            gain_threshold_pct=2.5,
            max_rsi_entry=90.0,
            fee_rate_pct=0.1,
            slippage_bps=2.0,
            enable_protections=False,
            breakeven_lock_enabled=True,
            breakeven_trigger_pct=1.2,
            breakeven_offset_pct=0.25,
            max_hold_minutes=0.0,
        )
        self.assertGreaterEqual(len(res["trades"]), 1)
        self.assertEqual(res["trades"][0]["exit_reason"], "BREAKEVEN_STOP")

    def test_balance_cache_and_mini_ticker_parser(self):
        cache = BalanceCache(ttl_seconds=10.0)
        self.assertTrue(cache.is_stale(now=100.0))

        cache.update_from_user_stream("USDT", 2500.5, 100.0, now=100.0)
        val, fresh = cache.get_free("usdt", now=105.0)
        self.assertTrue(fresh)
        self.assertAlmostEqual(val, 2500.5, places=4)
        self.assertEqual(cache.get_snapshot(now=105.0)["ws_hits"], 1)

        after = cache.apply_optimistic_delta("USDT", -150.0, now=106.0)
        self.assertAlmostEqual(after, 2350.5, places=4)

        self.assertTrue(cache.is_stale(now=120.0))
        cache.update_from_rest([{"asset": "USDT", "free": "2400", "locked": "0"}], now=121.0)
        snap = cache.get_snapshot(now=122.0)
        self.assertEqual(snap["source"], "REST_SYNC")
        self.assertEqual(snap["rest_fallbacks"], 1)
        self.assertFalse(snap["stale"])

        parsed = parse_mini_ticker_array(
            [
                {"s": "BTCUSDT", "c": "70000", "o": "68000", "q": "500000000", "E": 1700000001000},
                {"s": "ETHBTC", "c": "0.05", "o": "0.049", "q": "10000"},
                {
                    "symbol": "solusdt",
                    "lastPrice": "150.5",
                    "openPrice": "145.0",
                    "quoteVolume": "120000000",
                    "priceChangePercent": "3.79",
                },
            ],
            now_ms=1700000000000,
        )
        self.assertEqual(len(parsed), 2)
        self.assertEqual(parsed[0]["symbol"], "BTCUSDT")
        self.assertEqual(parsed[1]["symbol"], "SOLUSDT")
        self.assertAlmostEqual(parsed[1]["change_24h_pct"], 3.79, places=2)

    def test_ws_api_ed25519_canonical_and_optional_roundtrip(self):
        canonical = build_canonical_query_string({"timestamp": 1700000000123, "apiKey": "demo_key"})
        self.assertEqual(canonical, "apiKey=demo_key&timestamp=1700000000123")
        if HAS_ED25519:
            from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

            priv = Ed25519PrivateKey.generate()
            pub = priv.public_key()
            logon = build_ed25519_session_logon("demo_key", priv, timestamp_ms=1700000000123, request_id="r1")
            self.assertEqual(logon["method"], "session.logon")
            self.assertTrue(verify_ed25519_signature(canonical, logon["params"]["signature"], pub))
            self.assertFalse(verify_ed25519_signature(canonical + "&bad=1", logon["params"]["signature"], pub))

    def test_market_screening_correlation_volume_z_regime(self):
        base = [100.0, 101.0, 102.5, 101.8, 103.2, 104.6, 104.0, 105.9, 107.1, 106.5, 108.4, 110.0]
        mirror = [p * 0.5 for p in base]
        inverse = [20000.0 / p for p in base]

        r = compute_pearson_correlation(compute_log_returns(base), compute_log_returns(mirror))
        self.assertGreater(r, 0.99)

        blocked = evaluate_portfolio_correlation(
            "ETHUSDT",
            ["BTCUSDT"],
            {"BTCUSDT": base, "ETHUSDT": mirror},
            max_allowed_correlation=0.85,
        )
        self.assertTrue(blocked["blocked"])
        self.assertEqual(blocked["correlated_with"], "BTCUSDT")

        inv = evaluate_portfolio_correlation(
            "SOLUSDT",
            ["BTCUSDT"],
            {"BTCUSDT": base, "SOLUSDT": inverse},
            max_allowed_correlation=0.85,
        )
        self.assertFalse(inv["blocked"])
        self.assertEqual(inv["max_correlation"], 0.0)

        vz = compute_volume_z_score([100, 105, 98, 102, 101, 99, 104, 100, 103, 97, 600], lookback=10)
        self.assertTrue(vz["is_surge"])
        self.assertGreaterEqual(vz["z_score"], 1.5)

        self.assertEqual(
            classify_market_regime({"atr14": 0.8, "adx14": 28.0, "ema9": 105.0, "ema21": 100.0}, 100.0),
            "TRENDING_UP",
        )
        self.assertEqual(
            classify_market_regime({"atr14": 0.8, "adx14": 28.0, "ema9": 98.0, "ema21": 102.0}, 100.0),
            "TRENDING_DOWN",
        )
        self.assertEqual(
            classify_market_regime({"atr14": 0.8, "adx14": 15.0, "ema9": 105.0, "ema21": 100.0}, 100.0),
            "RANGING",
        )
        self.assertEqual(
            classify_market_regime({"atr14": 2.5, "adx14": 28.0, "ema9": 105.0, "ema21": 100.0}, 100.0),
            "HIGH_VOLATILITY",
        )

    def test_validation_tahap2_constraints(self):
        tahap2_fields = {
            "exchange.ws_api_auth_mode",
            "strategy.breakeven_lock.trigger_pct",
            "strategy.breakeven_lock.offset_pct",
            "strategy.max_hold_minutes",
            "risk_guardrails.max_portfolio_correlation",
        }
        valid_cfg = {
            "exchange": {"ws_api_auth_mode": "HMAC"},
            "strategy": {
                "breakeven_lock": {"enabled": True, "trigger_pct": 1.2, "offset_pct": 0.25},
                "max_hold_minutes": 180,
            },
            "risk_guardrails": {"max_portfolio_correlation": 0.85},
        }
        valid_issue_fields = {i["field"] for i in validate_config(valid_cfg)}
        self.assertEqual(valid_issue_fields.intersection(tahap2_fields), set())

        bad_cfg = {
            "exchange": {"ws_api_auth_mode": "INVALID_MODE"},
            "strategy": {
                "breakeven_lock": {"enabled": True, "trigger_pct": 1.0, "offset_pct": 1.5},
                "max_hold_minutes": -5,
            },
            "risk_guardrails": {"max_portfolio_correlation": 1.2},
        }
        issues = validate_config(bad_cfg)
        fields = {i["field"] for i in issues}
        self.assertIn("exchange.ws_api_auth_mode", fields)
        self.assertIn("strategy.breakeven_lock.offset_pct", fields)
        self.assertIn("strategy.max_hold_minutes", fields)
        self.assertIn("risk_guardrails.max_portfolio_correlation", fields)


if __name__ == "__main__":
    unittest.main()
