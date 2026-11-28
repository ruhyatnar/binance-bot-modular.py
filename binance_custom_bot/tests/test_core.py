import sys
import types
import unittest
from pathlib import Path

# Allow running tests offline even if python-binance is not yet installed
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

from core.analytics import compute_performance_analytics, trades_to_csv
from core.backtester import run_backtest, run_backtest_comparison
from core.metrics import format_prometheus_metrics
from core.protections import ProtectionManager, ProtectionsConfig
from core.validation import validate_config, validate_non_loopback_bind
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


if __name__ == "__main__":
    unittest.main()
