import time
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional


def format_backup_filename(timestamp_sec: Optional[float] = None) -> str:
    """Generate a safe, collision-resistant UTC SQLite snapshot filename."""
    ts = time.time() if timestamp_sec is None else float(timestamp_sec)
    dt = datetime.fromtimestamp(ts, tz=timezone.utc)
    return f"bot_audit_{dt.strftime('%Y%m%d_%H%M%S')}.db"


def select_backups_to_prune(filenames_newest_first: List[str], max_keep: int = 7) -> List[str]:
    keep = max(1, int(max_keep))
    if len(filenames_newest_first) <= keep:
        return []
    return list(filenames_newest_first[keep:])


class AlertThrottler:
    """
    Per-key cooldown deduplicator to prevent Telegram alert floods during market spikes
    while letting critical alerts (force=True) pass immediately.
    """

    def __init__(self, cooldown_sec: float = 30.0) -> None:
        self.cooldown_sec = max(1.0, float(cooldown_sec))
        self._last_sent: Dict[str, float] = {}
        self.suppressed_count: int = 0

    def should_send(self, key: str, force: bool = False, now_sec: Optional[float] = None) -> bool:
        now = time.time() if now_sec is None else float(now_sec)
        clean_key = (key or "default").strip().lower() or "default"
        if force:
            self._last_sent[clean_key] = now
            return True
        prev = self._last_sent.get(clean_key)
        if prev is not None and (now - prev) < self.cooldown_sec:
            self.suppressed_count += 1
            return False
        self._last_sent[clean_key] = now
        if len(self._last_sent) > 200:
            oldest = next(iter(self._last_sent))
            self._last_sent.pop(oldest, None)
        return True


def evaluate_production_readiness(
    execution_mode: str,
    operator_auth_configured: bool,
    binance_credentials_configured: bool,
    protections_enabled: bool,
    max_daily_loss_usdt: float,
    api_weight_throttled: bool,
    api_weight_utilization_pct: float,
    exchange_filters_source: str,
    exchange_filters_cached: int,
    telegram_configured: bool,
    backups: List[Dict[str, Any]],
    db_ok: bool = True,
    circuit_breaker_tripped: bool = False,
    now_sec: Optional[float] = None,
) -> Dict[str, Any]:
    """Evaluates 8 concrete pre-flight operational checks for production VPS readiness."""
    now = time.time() if now_sec is None else float(now_sec)
    checks: List[Dict[str, str]] = []

    checks.append(
        {
            "id": "db_health",
            "label": "Database Audit SQLite (WAL)",
            "status": "PASS" if db_ok else "FAIL",
            "detail": (
                "SQLite WAL aktif dan siap menyimpan posisi, proteksi, override & audit trade."
                if db_ok
                else "Database SQLite gagal diakses."
            ),
        }
    )

    checks.append(
        {
            "id": "operator_auth",
            "label": "Autentikasi Operator (JWT + Rate Limit)",
            "status": "PASS" if operator_auth_configured else "FAIL",
            "detail": (
                "Passcode operator & proteksi brute-force login aktif."
                if operator_auth_configured
                else "Passcode operator belum diatur — wajib diisi di creds.yaml."
            ),
        }
    )

    guards_ok = protections_enabled and max_daily_loss_usdt > 0 and not circuit_breaker_tripped
    checks.append(
        {
            "id": "risk_guards",
            "label": "Protection Guards & Circuit Breaker",
            "status": "FAIL" if circuit_breaker_tripped else ("PASS" if guards_ok else "WARN"),
            "detail": (
                "Circuit breaker harian sedang aktif — tinjau kerugian sebelum melanjutkan."
                if circuit_breaker_tripped
                else (
                    f"Protection Guards aktif dengan batas rugi harian {max_daily_loss_usdt} USDT."
                    if guards_ok
                    else "Protection Guards sedang nonaktif; disarankan aktif sebelum live."
                )
            ),
        }
    )

    checks.append(
        {
            "id": "api_weight",
            "label": "API Weight Guard Binance (1m)",
            "status": "FAIL" if api_weight_throttled else ("WARN" if api_weight_utilization_pct >= 65 else "PASS"),
            "detail": (
                f"API Weight melebihi ambang ({api_weight_utilization_pct:.1f}%) — entry baru ditahan."
                if api_weight_throttled
                else f"Penggunaan API Weight aman ({api_weight_utilization_pct:.1f}%)."
            ),
        }
    )

    filters_live = exchange_filters_source == "BINANCE_EXCHANGE_INFO" and exchange_filters_cached > 0
    checks.append(
        {
            "id": "exchange_filters",
            "label": "Cache Filter Presisi exchangeInfo",
            "status": "PASS" if filters_live else "WARN",
            "detail": (
                f"{exchange_filters_cached} pair ter-cache langsung dari Binance exchangeInfo."
                if filters_live
                else "Masih memakai fallback lokal — segarkan exchangeInfo sebelum live order."
            ),
        }
    )

    mode = execution_mode.upper()
    cred_status = "PASS" if binance_credentials_configured else ("FAIL" if mode == "MAINNET" else "WARN")
    checks.append(
        {
            "id": "exchange_creds",
            "label": "Kredensial Binance & Mode Eksekusi",
            "status": cred_status,
            "detail": (
                f"Kredensial aktif untuk mode {mode}."
                if binance_credentials_configured
                else f"Kredensial Binance belum terkonfigurasi untuk mode {mode}."
            ),
        }
    )

    latest = backups[0] if backups else None
    age_hours = ((now - float(latest["created_at"])) / 3600.0) if latest else float("inf")
    checks.append(
        {
            "id": "sqlite_backup",
            "label": "Backup Snapshot SQLite (Retensi)",
            "status": "PASS" if (latest and age_hours <= 24.0) else "WARN",
            "detail": (
                f"Backup terakhir {latest['filename']} ({age_hours:.1f} jam lalu · total {len(backups)} arsip)."
                if latest
                else "Belum ada snapshot backup SQLite. Buat backup berkala sebelum menjalankan dana riil."
            ),
        }
    )

    checks.append(
        {
            "id": "telegram_alerts",
            "label": "Notifikasi & Kendali Telegram RPC",
            "status": "PASS" if telegram_configured else "WARN",
            "detail": (
                "Telegram Bot API live terkonfigurasi untuk alert darurat & RPC jarak jauh."
                if telegram_configured
                else "Telegram RPC nonaktif — aktifkan di creds.yaml untuk alert VPS."
            ),
        }
    )

    pass_cnt = sum(1 for c in checks if c["status"] == "PASS")
    warn_cnt = sum(1 for c in checks if c["status"] == "WARN")
    fail_cnt = sum(1 for c in checks if c["status"] == "FAIL")
    score = int(round(max(0.0, min(100.0, ((pass_cnt * 1.0 + warn_cnt * 0.55) / len(checks)) * 100.0))))
    verdict = "BLOCKED" if fail_cnt > 0 else ("CAUTION" if warn_cnt > 0 else "READY")

    return {
        "score": score,
        "verdict": verdict,
        "pass_count": pass_cnt,
        "warn_count": warn_cnt,
        "fail_count": fail_cnt,
        "checks": checks,
        "backups": backups,
        "checked_at": now,
    }
