#!/usr/bin/env python3
"""
live_signed_probe.py — One-command Go-Live credential & clock-offset probe.

Verifies in strict order (NO order is ever placed):
  1. Credentials present & parseable (config/creds.yaml or env vars)
  2. Offline signature self-test (HMAC-SHA256 sign + constant-time verify)
  3. Connectivity + Binance server clock offset check (-1021 recvWindow guard)
  4. Signed read-only account check (GET /api/v3/account)

Usage:
  ./venv/bin/python live_signed_probe.py                # uses config/config.yaml + creds.yaml
  ./venv/bin/python live_signed_probe.py --testnet      # force Spot Testnet endpoint
  ./venv/bin/python live_signed_probe.py --self-test    # 100% offline harness verification
  ./venv/bin/python live_signed_probe.py --json         # machine-readable JSON output
"""

import argparse
import hashlib
import hmac
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

BASE_DIR = Path(__file__).resolve().parent
if str(BASE_DIR) not in sys.path:
    sys.path.insert(0, str(BASE_DIR))

SPOT_MAINNET = "https://api.binance.com"
SPOT_TESTNET = "https://testnet.binance.vision"


def _load_yaml_safe(path: Path) -> Dict[str, Any]:
    if not path.exists():
        return {}
    try:
        import yaml  # type: ignore

        with open(path, "r", encoding="utf-8") as fh:
            return yaml.safe_load(fh) or {}
    except Exception:
        # Minimal fallback parser when PyYAML is not installed in a bare environment
        out: Dict[str, Any] = {}
        section: Optional[str] = None
        for raw in path.read_text(encoding="utf-8").splitlines():
            stripped = raw.strip()
            if not stripped or stripped.startswith("#") or ":" not in stripped:
                continue
            indent = len(raw) - len(raw.lstrip(" "))
            k, v = stripped.split(":", 1)
            k = k.strip()
            v = v.strip().strip('"').strip("'")
            if indent == 0 and not v:
                section = k
                out.setdefault(section, {})
            elif section and indent > 0:
                out[section][k] = v
            else:
                out[k] = v
        return out


def _is_placeholder(value: str) -> bool:
    low = value.strip().lower()
    if not low:
        return True
    return any(
        tok in low
        for tok in ("your_", "isi_", "ganti_", "placeholder", "example", "changeme", "<your")
    )


def hmac_self_test(api_secret: str) -> Tuple[bool, str]:
    secret = api_secret.strip()
    if not secret:
        return False, "API secret kosong."
    payload = b"symbol=BTCUSDT&timestamp=1700000000000"
    sig_a = hmac.new(secret.encode("utf-8"), payload, hashlib.sha256).hexdigest()
    sig_b = hmac.new(secret.encode("utf-8"), payload, hashlib.sha256).hexdigest()
    ok = len(sig_a) == 64 and hmac.compare_digest(sig_a, sig_b)
    return (
        ok,
        "HMAC-SHA256 self-test lulus (digest 64-hex konsisten)." if ok else "Verifikasi HMAC-SHA256 gagal.",
    )


def evaluate_clock_offset(offset_ms: float, max_allowed_ms: int = 1000) -> Dict[str, Any]:
    abs_ms = abs(round(offset_ms))
    if abs_ms <= min(500, max_allowed_ms):
        return {
            "id": "clock_offset",
            "label": "Sinkronisasi Jam Server (-1021 Guard)",
            "status": "PASS",
            "detail": f"Offset {offset_ms:+.0f} ms (batas aman <= 500 ms).",
        }
    if abs_ms <= max_allowed_ms:
        return {
            "id": "clock_offset",
            "label": "Sinkronisasi Jam Server (-1021 Guard)",
            "status": "WARN",
            "detail": f"Offset {offset_ms:+.0f} ms mendekati batas {max_allowed_ms} ms. Aktifkan NTP chrony.",
        }
    return {
        "id": "clock_offset",
        "label": "Sinkronisasi Jam Server (-1021 Guard)",
        "status": "FAIL",
        "detail": f"Offset {offset_ms:+.0f} ms melampaui {max_allowed_ms} ms — berisiko error -1021 recvWindow.",
    }


def _http_get_json(url: str, headers: Optional[Dict[str, str]] = None, timeout: float = 8.0) -> Tuple[int, Dict[str, Any]]:
    req = urllib.request.Request(url, headers=headers or {"User-Agent": "binance-custom-bot-probe/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return int(resp.status), json.loads(raw)
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", errors="replace")
        try:
            body = json.loads(raw)
        except Exception:
            body = {"msg": raw[:200]}
        return int(err.code), body


def run_signed_probe(
    api_key: str,
    api_secret: str,
    testnet: bool = True,
    self_test: bool = False,
    http_get=_http_get_json,
) -> Dict[str, Any]:
    mode = "TESTNET" if testnet else "MAINNET"
    base_url = SPOT_TESTNET if testnet else SPOT_MAINNET
    steps: List[Dict[str, Any]] = []
    clock_offset_ms: Optional[float] = None

    # Stage 1: Credentials check
    if self_test:
        api_key = api_key or "self_test_api_key_demo_0001"
        api_secret = api_secret or "self_test_api_secret_demo_0001"
        steps.append(
            {
                "id": "credentials",
                "label": "Validasi Kredensial Binance",
                "status": "PASS",
                "detail": "Mode --self-test offline menggunakan kredensial sintetis (zero network).",
            }
        )
    elif _is_placeholder(api_key) or _is_placeholder(api_secret):
        steps.append(
            {
                "id": "credentials",
                "label": "Validasi Kredensial Binance",
                "status": "FAIL",
                "detail": "API Key / API Secret kosong atau masih berisi placeholder.",
            }
        )
        return {
            "mode": mode,
            "verdict": "FAIL",
            "clockOffsetMs": None,
            "orderTransmitted": False,
            "steps": steps,
            "checkedAt": int(time.time() * 1000),
        }
    else:
        masked_key = f"{api_key[:4]}***{api_key[-4:]}" if len(api_key) > 8 else "***"
        steps.append(
            {
                "id": "credentials",
                "label": "Validasi Kredensial Binance",
                "status": "PASS",
                "detail": f"API Key ({masked_key}) & HMAC Secret dimuat untuk mode {mode}.",
            }
        )

    # Stage 2: Offline HMAC self-test
    sig_ok, sig_detail = hmac_self_test(api_secret)
    steps.append(
        {
            "id": "sign_self_test",
            "label": "Uji Mandiri Tanda Tangan HMAC-SHA256",
            "status": "PASS" if sig_ok else "FAIL",
            "detail": sig_detail,
        }
    )

    # Stage 3: Server time & clock offset (-1021 guard)
    if self_test:
        clock_offset_ms = 0.0
        steps.append(evaluate_clock_offset(0.0))
        steps.append(
            {
                "id": "account_read",
                "label": "Signed Read-Only Account Check",
                "status": "SKIP",
                "detail": "Dilewati pada mode --self-test offline (tidak ada panggilan jaringan / order).",
            }
        )
        return {
            "mode": mode,
            "verdict": "PAPER_OFFLINE" if sig_ok else "FAIL",
            "clockOffsetMs": clock_offset_ms,
            "orderTransmitted": False,
            "steps": steps,
            "checkedAt": int(time.time() * 1000),
        }

    try:
        t0 = time.time() * 1000.0
        status_code, time_body = http_get(f"{base_url}/api/v3/time", None, 8.0)
        t1 = time.time() * 1000.0
        if status_code == 200 and isinstance(time_body.get("serverTime"), (int, float)):
            local_mid = (t0 + t1) / 2.0
            clock_offset_ms = round(float(time_body["serverTime"]) - local_mid, 1)
            steps.append(evaluate_clock_offset(clock_offset_ms))
        else:
            steps.append(
                {
                    "id": "clock_offset",
                    "label": "Sinkronisasi Jam Server (-1021 Guard)",
                    "status": "FAIL",
                    "detail": f"HTTP {status_code} saat membaca /api/v3/time: {time_body}",
                }
            )
    except Exception as err:
        steps.append(
            {
                "id": "clock_offset",
                "label": "Sinkronisasi Jam Server (-1021 Guard)",
                "status": "FAIL",
                "detail": f"Gagal menghubungi {base_url}/api/v3/time: {err}",
            }
        )

    # Stage 4: Signed read-only GET /api/v3/account
    try:
        ts = int(time.time() * 1000.0 + (clock_offset_ms or 0.0))
        qs = urllib.parse.urlencode({"recvWindow": 5000, "timestamp": ts})
        sig = hmac.new(api_secret.encode("utf-8"), qs.encode("utf-8"), hashlib.sha256).hexdigest()
        url = f"{base_url}/api/v3/account?{qs}&signature={sig}"
        status_code, acc_body = http_get(url, {"X-MBX-APIKEY": api_key}, 8.0)
        if status_code == 200 and isinstance(acc_body, dict) and "balances" in acc_body:
            can_trade = bool(acc_body.get("canTrade", False))
            can_withdraw = bool(acc_body.get("canWithdraw", False))
            usdt_free = 0.0
            for b in acc_body.get("balances", []):
                if str(b.get("asset", "")).upper() == "USDT":
                    usdt_free = float(b.get("free") or 0.0)
                    break
            if not can_trade:
                steps.append(
                    {
                        "id": "account_read",
                        "label": "Signed Read-Only Account Check",
                        "status": "FAIL",
                        "detail": "Akun terautentikasi tetapi izin Spot Trading (canTrade) NONAKTIF.",
                    }
                )
            elif can_withdraw:
                steps.append(
                    {
                        "id": "account_read",
                        "label": "Signed Read-Only Account Check",
                        "status": "WARN",
                        "detail": f"Autentikasi berhasil (USDT bebas: {usdt_free:.2f}), tetapi izin Withdraw AKTIF — segera matikan demi keamanan!",
                    }
                )
            else:
                steps.append(
                    {
                        "id": "account_read",
                        "label": "Signed Read-Only Account Check",
                        "status": "PASS",
                        "detail": f"Signed /api/v3/account berhasil (canTrade=true, canWithdraw=false, USDT bebas={usdt_free:.2f}).",
                    }
                )
        else:
            code = acc_body.get("code", status_code) if isinstance(acc_body, dict) else status_code
            msg = acc_body.get("msg", str(acc_body)) if isinstance(acc_body, dict) else str(acc_body)
            steps.append(
                {
                    "id": "account_read",
                    "label": "Signed Read-Only Account Check",
                    "status": "FAIL",
                    "detail": f"Binance menolak /api/v3/account [code={code}]: {msg}",
                }
            )
    except Exception as err:
        steps.append(
            {
                "id": "account_read",
                "label": "Signed Read-Only Account Check",
                "status": "FAIL",
                "detail": f"Gagal memanggil signed /api/v3/account: {err}",
            }
        )

    has_fail = any(s["status"] == "FAIL" for s in steps)
    return {
        "mode": mode,
        "verdict": "FAIL" if has_fail else "READY",
        "clockOffsetMs": clock_offset_ms,
        "orderTransmitted": False,
        "steps": steps,
        "checkedAt": int(time.time() * 1000),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Pre-flight signed credential & clock-offset probe (read-only).")
    parser.add_argument("--config", default=str(BASE_DIR / "config" / "config.yaml"))
    parser.add_argument("--creds", default=str(BASE_DIR / "config" / "creds.yaml"))
    parser.add_argument("--testnet", action="store_true", help="Force Binance Spot Testnet endpoint.")
    parser.add_argument("--mainnet", action="store_true", help="Force Binance Spot Mainnet endpoint.")
    parser.add_argument("--self-test", action="store_true", help="Run 100% offline harness check.")
    parser.add_argument("--json", action="store_true", help="Output JSON report.")
    args = parser.parse_args()

    cfg = _load_yaml_safe(Path(args.config))
    creds = _load_yaml_safe(Path(args.creds))
    binance_creds = creds.get("binance", {}) if isinstance(creds.get("binance"), dict) else {}

    api_key = str(os.environ.get("BINANCE_API_KEY") or binance_creds.get("api_key") or "").strip()
    api_secret = str(os.environ.get("BINANCE_API_SECRET") or binance_creds.get("api_secret") or "").strip()
    if args.mainnet:
        testnet = False
    elif args.testnet:
        testnet = True
    else:
        testnet = bool((cfg.get("exchange") or {}).get("testnet", True))

    report = run_signed_probe(
        api_key=api_key,
        api_secret=api_secret,
        testnet=testnet,
        self_test=args.self_test,
    )

    if args.json:
        print(json.dumps(report, indent=2))
    else:
        print(f"=== Live Signed Probe ({report['mode']}) — Verdict: {report['verdict']} ===")
        for step in report["steps"]:
            print(f"  [{step['status']:4s}] {step['label']}: {step['detail']}")
        print(f"  Order transmitted: {report['orderTransmitted']} (strictly read-only)")

    return 0 if report["verdict"] != "FAIL" else 1


if __name__ == "__main__":
    sys.exit(main())
