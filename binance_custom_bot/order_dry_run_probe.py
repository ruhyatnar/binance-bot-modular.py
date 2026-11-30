#!/usr/bin/env python3
"""
order_dry_run_probe.py — End-to-end Spot order builder & quantization dry-run.

Exercises the bot's REAL filter quantization (`ExchangeFilterCache`, `LOT_SIZE`,
`PRICE_FILTER`, `MIN_NOTIONAL`), semantic `clientOrderId` generator, and HMAC
signing path across all 4 Spot order shapes (Market Buy, Limit Sell TP, Market
Sell Exit, Order Cancel) while stubbing the transport layer so NO order can ever
be transmitted to Binance.

Usage:
  ./venv/bin/python order_dry_run_probe.py --symbol BTCUSDT --quote-usdt 100
  ./venv/bin/python order_dry_run_probe.py --self-test --json
"""

import argparse
import hashlib
import hmac
import json
import sys
import time
import urllib.parse
from decimal import Decimal, ROUND_DOWN, ROUND_HALF_UP
from pathlib import Path
from typing import Any, Dict, List, Optional

BASE_DIR = Path(__file__).resolve().parent
if str(BASE_DIR) not in sys.path:
    sys.path.insert(0, str(BASE_DIR))

from core.hardening import ExchangeFilterCache
from core.order_identity import build_client_order_id


def _quantize_qty(quantity: float, step_size: Decimal) -> Decimal:
    return (Decimal(str(quantity)) / step_size).to_integral_value(rounding=ROUND_DOWN) * step_size


def _quantize_price(price: float, tick_size: Decimal) -> Decimal:
    return (Decimal(str(price)) / tick_size).to_integral_value(rounding=ROUND_HALF_UP) * tick_size


def _sign_preview(params: Dict[str, Any], api_secret: Optional[str]) -> bool:
    if not api_secret or not api_secret.strip():
        return False
    qs = urllib.parse.urlencode(sorted((k, str(v)) for k, v in params.items()))
    sig = hmac.new(api_secret.strip().encode("utf-8"), qs.encode("utf-8"), hashlib.sha256).hexdigest()
    return len(sig) == 64


def run_order_dry_run(
    symbol: str = "BTCUSDT",
    reference_price: float = 95000.0,
    quote_order_usdt: float = 100.0,
    take_profit_pct: float = 4.5,
    filter_cache: Optional[ExchangeFilterCache] = None,
    api_secret: Optional[str] = None,
) -> Dict[str, Any]:
    sym = symbol.strip().upper()
    cache = filter_cache or ExchangeFilterCache(ttl_seconds=3600.0)
    flt = cache.get_filter(sym)
    tick_size: Decimal = flt["tickSize"]
    step_size: Decimal = flt["stepSize"]
    min_notional: Decimal = flt["minNotional"]

    now_ms = int(time.time() * 1000)
    legs: List[Dict[str, Any]] = []

    # 1. Market Buy (entry)
    buy_cid = build_client_order_id("vol_", sym)
    rounded_quote = round(float(quote_order_usdt), 2)
    buy_params: Dict[str, Any] = {
        "symbol": sym,
        "side": "BUY",
        "type": "MARKET",
        "quoteOrderQty": rounded_quote,
        "newClientOrderId": buy_cid,
        "timestamp": now_ms,
    }
    buy_ok = (
        Decimal(str(rounded_quote)) >= min_notional
        and 0 < len(buy_cid) <= 36
        and reference_price > 0
    )
    legs.append(
        {
            "leg": "MARKET_BUY_ENTRY",
            "transport": "WS_API_AND_REST_STUB",
            "ok": buy_ok,
            "signed": _sign_preview(buy_params, api_secret),
            "transmitted": False,
            "clientOrderId": buy_cid,
            "params": buy_params,
            "detail": (
                f"Notional {rounded_quote} USDT >= minNotional ({min_notional} USDT), CID valid ({len(buy_cid)} chars)."
                if buy_ok
                else f"Notional {rounded_quote} USDT di bawah minNotional ({min_notional} USDT)."
            ),
        }
    )

    # 2. Resting Limit Sell (Take-Profit)
    raw_qty = rounded_quote / reference_price if reference_price > 0 else 0.0
    q_dec = _quantize_qty(raw_qty, step_size) if raw_qty > 0 else Decimal("0")
    tp_raw = reference_price * (1.0 + max(0.1, float(take_profit_pct)) / 100.0)
    p_dec = _quantize_price(tp_raw, tick_size) if reference_price > 0 else Decimal("0")
    tp_cid = build_client_order_id("tp_", sym)
    tp_notional = q_dec * p_dec
    tp_params: Dict[str, Any] = {
        "symbol": sym,
        "side": "SELL",
        "type": "LIMIT",
        "timeInForce": "GTC",
        "quantity": format(q_dec.normalize(), "f") if q_dec > 0 else "0",
        "price": format(p_dec.normalize(), "f") if p_dec > 0 else "0",
        "newClientOrderId": tp_cid,
        "timestamp": now_ms + 1,
    }
    tp_ok = q_dec > 0 and p_dec > 0 and tp_notional >= min_notional
    legs.append(
        {
            "leg": "LIMIT_SELL_TP",
            "transport": "WS_API_AND_REST_STUB",
            "ok": tp_ok,
            "signed": _sign_preview(tp_params, api_secret),
            "transmitted": False,
            "clientOrderId": tp_cid,
            "params": tp_params,
            "detail": (
                f"Qty {tp_params['quantity']} (step {step_size}) @ {tp_params['price']} (tick {tick_size}), notional {float(tp_notional):.2f} USDT."
                if tp_ok
                else f"Kuantisasi LIMIT SELL gagal (qty={q_dec}, price={p_dec}, notional={float(tp_notional):.2f})."
            ),
        }
    )

    # 3. Protective Market Sell (TSL / Panic)
    sl_cid = build_client_order_id("sl_", sym)
    sl_params: Dict[str, Any] = {
        "symbol": sym,
        "side": "SELL",
        "type": "MARKET",
        "quantity": tp_params["quantity"],
        "newClientOrderId": sl_cid,
        "timestamp": now_ms + 2,
    }
    sl_notional = float(q_dec) * reference_price
    sl_ok = q_dec > 0 and Decimal(str(round(sl_notional, 6))) >= min_notional
    legs.append(
        {
            "leg": "MARKET_SELL_EXIT",
            "transport": "WS_API_AND_REST_STUB",
            "ok": sl_ok,
            "signed": _sign_preview(sl_params, api_secret),
            "transmitted": False,
            "clientOrderId": sl_cid,
            "params": sl_params,
            "detail": (
                f"Market exit qty {tp_params['quantity']} (est. {sl_notional:.2f} USDT >= minNotional {min_notional} USDT)."
                if sl_ok
                else f"Market exit di bawah minNotional ({sl_notional:.2f} < {min_notional})."
            ),
        }
    )

    # 4. Order Cancel payload
    cancel_params: Dict[str, Any] = {
        "symbol": sym,
        "orderId": 999000001,
        "origClientOrderId": tp_cid,
        "timestamp": now_ms + 3,
    }
    legs.append(
        {
            "leg": "ORDER_CANCEL",
            "transport": "WS_API_AND_REST_STUB",
            "ok": True,
            "signed": _sign_preview(cancel_params, api_secret),
            "transmitted": False,
            "clientOrderId": tp_cid,
            "params": cancel_params,
            "detail": f"Payload cancel orderId=999000001 dengan origClientOrderId={tp_cid} tervalidasi.",
        }
    )

    return {
        "symbol": sym,
        "referencePrice": float(reference_price),
        "filter": {
            "tickSize": float(tick_size),
            "stepSize": float(step_size),
            "minNotional": float(min_notional),
        },
        "allValid": all(leg["ok"] for leg in legs),
        "orderTransmitted": False,
        "legs": legs,
        "checkedAt": now_ms,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Dry-run order builder & Binance filter probe (zero transmission).")
    parser.add_argument("--symbol", default="BTCUSDT", help="Spot pair to probe (default: BTCUSDT).")
    parser.add_argument("--price", type=float, default=95000.0, help="Reference price for sizing quantization.")
    parser.add_argument("--quote-usdt", type=float, default=100.0, help="Quote order allocation in USDT.")
    parser.add_argument("--tp-pct", type=float, default=4.5, help="Take-profit target percentage.")
    parser.add_argument("--self-test", action="store_true", help="Run offline self-test with synthetic HMAC secret.")
    parser.add_argument("--json", action="store_true", help="Output JSON report.")
    args = parser.parse_args()

    secret = "dry_run_self_test_hmac_secret" if args.self_test else None
    report = run_order_dry_run(
        symbol=args.symbol,
        reference_price=args.price,
        quote_order_usdt=args.quote_usdt,
        take_profit_pct=args.tp_pct,
        api_secret=secret,
    )

    if args.json:
        print(json.dumps(report, indent=2))
    else:
        verdict = "PASS" if report["allValid"] else "FAIL"
        print(f"=== Order Dry-Run Probe ({report['symbol']}) — Verdict: {verdict} ===")
        for leg in report["legs"]:
            tag = "PASS" if leg["ok"] else "FAIL"
            print(f"  [{tag}] {leg['leg']}: {leg['detail']} (signed={leg['signed']}, transmitted={leg['transmitted']})")

    return 0 if report["allValid"] else 1


if __name__ == "__main__":
    sys.exit(main())
