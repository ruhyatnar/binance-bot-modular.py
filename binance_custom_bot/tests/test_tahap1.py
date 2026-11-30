import sys
import tempfile
import unittest
from pathlib import Path

BOT_ROOT = Path(__file__).resolve().parents[1]
if str(BOT_ROOT) not in sys.path:
    sys.path.insert(0, str(BOT_ROOT))

from check_env_drift import compare_pair, parse_env_text, parse_simple_yaml_keys, redact_value
from core.analytics import compute_performance_analytics
from core.instance_lock import InstanceLockError, ModeScopedInstanceLock, resolve_lock_scope
from core.trade_stats import aggregate_trade_legs, is_exit_row, is_partial_leg
from live_signed_probe import evaluate_clock_offset, hmac_self_test
from order_dry_run_probe import run_order_dry_run


class TestTahap1Core(unittest.TestCase):
    def test_trade_stats_grid_tp_rollup(self):
        trades = [
            {
                "order_id": 1,
                "symbol": "BTCUSDT",
                "side": "BUY",
                "price": 90000.0,
                "quantity": 0.01,
                "fee_usdt": 0.9,
                "pnl_usdt": None,
                "status": "FILLED",
                "timestamp": 1000.0,
                "trade_group_id": "BTCUSDT:1",
                "is_partial": 0,
            },
            {
                "order_id": 2,
                "symbol": "BTCUSDT",
                "side": "SELL",
                "price": 92000.0,
                "quantity": 0.003,
                "fee_usdt": 0.27,
                "pnl_usdt": 5.5,
                "status": "GRID_TP_STEP_1",
                "exit_reason": "GRID_TP_STEP_1",
                "timestamp": 2000.0,
                "trade_group_id": "BTCUSDT:1",
                "is_partial": 1,
            },
            {
                "order_id": 3,
                "symbol": "BTCUSDT",
                "side": "SELL",
                "price": 95000.0,
                "quantity": 0.007,
                "fee_usdt": 0.66,
                "pnl_usdt": 34.5,
                "status": "GRID_TP_FINAL",
                "exit_reason": "GRID_TP_FINAL",
                "timestamp": 3000.0,
                "trade_group_id": "BTCUSDT:1",
                "is_partial": 0,
            },
            {
                "order_id": 4,
                "symbol": "ETHUSDT",
                "side": "BUY",
                "price": 3200.0,
                "quantity": 0.1,
                "fee_usdt": 0.32,
                "pnl_usdt": -10.0,
                "status": "STOP_LOSS",
                "exit_reason": "SHORT_STOP_LOSS",
                "timestamp": 4000.0,
                "trade_group_id": "ETHUSDT:4",
                "is_partial": 0,
            },
        ]

        self.assertTrue(is_partial_leg(trades[1]))
        self.assertTrue(is_exit_row(trades[3]))

        summary = aggregate_trade_legs(trades)
        self.assertEqual(summary["closed_trades"], 2)
        self.assertEqual(summary["raw_exit_legs"], 3)
        self.assertEqual(summary["wins"], 1)
        self.assertEqual(summary["losses"], 1)
        self.assertAlmostEqual(summary["net_pnl_usdt"], 30.0, places=4)

        analytics = compute_performance_analytics(trades, 10000.0)
        self.assertEqual(analytics["closed_trades"], 2)
        self.assertEqual(analytics["raw_exit_legs"], 3)
        self.assertAlmostEqual(analytics["win_rate_pct"], 50.0, places=1)

    def test_mode_scoped_instance_lock_isolation(self):
        self.assertEqual(resolve_lock_scope(testnet=False, explicit_scope=""), "live")
        self.assertEqual(resolve_lock_scope(testnet=True, explicit_scope=""), "testnet")
        self.assertEqual(resolve_lock_scope(testnet=True, explicit_scope="Soak Runner 01"), "soak_runner_01")

        with tempfile.TemporaryDirectory() as tmpdir:
            live_lock_1 = ModeScopedInstanceLock(scope="live", lock_dir=tmpdir)
            live_lock_2 = ModeScopedInstanceLock(scope="live", lock_dir=tmpdir)
            testnet_lock = ModeScopedInstanceLock(scope="testnet", lock_dir=tmpdir)

            live_lock_1.acquire()
            self.assertTrue(live_lock_1.acquired)

            # Duplicate live instance MUST be blocked
            with self.assertRaises(InstanceLockError):
                live_lock_2.acquire()

            # Testnet instance MUST coexist peacefully alongside live
            testnet_lock.acquire()
            self.assertTrue(testnet_lock.acquired)

            live_lock_1.release()
            testnet_lock.release()

            # Re-acquiring live lock after release succeeds
            live_lock_2.acquire()
            self.assertTrue(live_lock_2.acquired)
            live_lock_2.release()

    def test_live_signed_probe_helpers(self):
        self.assertTrue(hmac_self_test("my-secret")[0])
        self.assertFalse(hmac_self_test("")[0])
        self.assertEqual(evaluate_clock_offset(120, 1000)["status"], "PASS")
        self.assertEqual(evaluate_clock_offset(800, 1000)["status"], "WARN")
        self.assertEqual(evaluate_clock_offset(-1500, 1000)["status"], "FAIL")

    def test_order_dry_run_probe(self):
        ok_res = run_order_dry_run(
            symbol="BTCUSDT",
            reference_price=92500.0,
            quote_order_usdt=150.0,
            take_profit_pct=4.5,
        )
        self.assertTrue(ok_res["allValid"])
        self.assertFalse(ok_res["orderTransmitted"])
        self.assertEqual(len(ok_res["legs"]), 4)
        for leg in ok_res["legs"]:
            self.assertTrue(leg["ok"])
            self.assertFalse(leg["transmitted"])
            self.assertLessEqual(len(leg["clientOrderId"]), 36)

        bad_res = run_order_dry_run(
            symbol="BTCUSDT",
            reference_price=92500.0,
            quote_order_usdt=2.0,
            take_profit_pct=4.5,
        )
        self.assertFalse(bad_res["allValid"])

    def test_config_drift_and_redaction(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            live_p = Path(tmpdir) / ".env"
            ex_p = Path(tmpdir) / ".env.example"
            live_p.write_text("BINANCE_API_SECRET=supersecret999\nBINANCE_TESTNET=false\nEXTRA_KEY=1\n", encoding="utf-8")
            ex_p.write_text("BINANCE_API_SECRET=\nBINANCE_TESTNET=true\nMISSING_KEY=2\n", encoding="utf-8")

            rep = compare_pair("Env", live_p, ex_p, parse_env_text)
            self.assertEqual(rep["status"], "DRIFT")
            self.assertEqual(rep["missingInExample"], ["EXTRA_KEY"])
            self.assertEqual(rep["missingInLive"], ["MISSING_KEY"])
            self.assertNotIn("BINANCE_API_SECRET", [d["key"] for d in rep["valueDiffs"]])
            self.assertIn("redacted", redact_value("TELEGRAM_BOT_TOKEN", "123456:ABCDEF"))

        parsed_yaml = parse_simple_yaml_keys("binance:\n  api_key: 'k1'\n  api_secret: 's1'\n")
        self.assertEqual(parsed_yaml["binance.api_key"], "k1")
        self.assertEqual(parsed_yaml["binance.api_secret"], "s1")


if __name__ == "__main__":
    unittest.main()
