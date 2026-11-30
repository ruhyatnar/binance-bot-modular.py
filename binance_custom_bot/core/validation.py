import math
from typing import Any, Dict, List, Optional

LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}


def _safe_float(raw: Any, default: float) -> Optional[float]:
    val = default if raw is None else raw
    if isinstance(val, bool):
        return None
    try:
        num = float(val)
    except (TypeError, ValueError):
        return None
    return num if math.isfinite(num) else None


def _safe_int(raw: Any, default: int) -> Optional[int]:
    val = default if raw is None else raw
    if isinstance(val, bool):
        return None
    try:
        f = float(val)
        if not math.isfinite(f):
            return None
        return int(f)
    except (TypeError, ValueError):
        return None


def is_non_loopback_host(host: str) -> bool:
    return host.strip().lower() not in LOOPBACK_HOSTS


def validate_non_loopback_bind(
    host: str,
    allow_remote_bind: bool = False,
    operator_passcode: str = "",
) -> List[Dict[str, str]]:
    """
    Refuse accidental public/0.0.0.0 binding unless allow_remote_bind=True AND
    a non-empty strong operator_passcode (>= 8 chars) is configured.
    """
    issues: List[Dict[str, str]] = []
    if is_non_loopback_host(host):
        if not allow_remote_bind:
            issues.append(
                {
                    "field": "server.host",
                    "message": (
                        f"Bind non-loopback ({host}) diblokir. Gunakan 127.0.0.1 atau setel "
                        "server.allow_remote_bind: true di balik reverse proxy TLS."
                    ),
                }
            )
        if len(operator_passcode.strip()) < 8:
            issues.append(
                {
                    "field": "security.operator_passcode",
                    "message": "Passcode operator minimal 8 karakter wajib diisi untuk bind non-loopback.",
                }
            )
    return issues


def validate_config(cfg: Dict[str, Any]) -> List[Dict[str, str]]:
    """Strict cross-field validation for config/config.yaml."""
    issues: List[Dict[str, str]] = []
    if not isinstance(cfg, dict):
        return [{"field": "config", "message": "Struktur konfigurasi harus berupa objek YAML valid."}]

    exch = cfg.get("exchange") if isinstance(cfg.get("exchange"), dict) else {}
    strat = cfg.get("strategy") if isinstance(cfg.get("strategy"), dict) else {}
    risk = cfg.get("risk_guardrails") if isinstance(cfg.get("risk_guardrails"), dict) else {}
    prot = cfg.get("protections")

    pairs = exch.get("pairs") or []
    if not isinstance(pairs, list) or len(pairs) == 0:
        issues.append({"field": "exchange.pairs", "message": "Minimal satu pasangan USDT harus dikonfigurasi."})

    auth_mode = str(exch.get("ws_api_auth_mode", "HMAC")).upper()
    if auth_mode not in ("HMAC", "ED25519"):
        issues.append(
            {
                "field": "exchange.ws_api_auth_mode",
                "message": "Mode autentikasi WS-API harus HMAC atau ED25519.",
            }
        )

    tp = _safe_float(strat.get("take_profit_pct"), 0.0)
    tsl = _safe_float(strat.get("trailing_stop_pct"), 0.0)
    quote_order = _safe_float(strat.get("quote_order_usdt"), 0.0)
    gain = _safe_float(strat.get("gain_threshold_pct"), 0.0)
    orphan = _safe_float(strat.get("orphan_timeout_seconds"), 0.0)

    preset = str(strat.get("preset", "VOLATILITY_BREAKOUT")).upper()
    if preset not in ("VOLATILITY_BREAKOUT", "EMA_MACD_TREND", "BB_MEAN_REVERSION"):
        issues.append(
            {
                "field": "strategy.preset",
                "message": "Preset strategi harus VOLATILITY_BREAKOUT, EMA_MACD_TREND, atau BB_MEAN_REVERSION.",
            }
        )

    sizing_mode = str(strat.get("position_sizing_mode", "FIXED_QUOTE")).upper()
    if sizing_mode not in ("FIXED_QUOTE", "ATR_RISK_SCALED"):
        issues.append(
            {
                "field": "strategy.position_sizing_mode",
                "message": "Mode sizing posisi harus FIXED_QUOTE atau ATR_RISK_SCALED.",
            }
        )

    risk_pct = _safe_float(strat.get("risk_per_trade_pct"), 1.0)
    atr_mult = _safe_float(strat.get("atr_stop_multiplier"), 2.0)
    if risk_pct is None or risk_pct < 0.1 or risk_pct > 10.0:
        issues.append({"field": "strategy.risk_per_trade_pct", "message": "Risiko per trade harus antara 0.1% - 10%."})
    if atr_mult is None or atr_mult < 0.5 or atr_mult > 6.0:
        issues.append({"field": "strategy.atr_stop_multiplier", "message": "Pengali ATR stop harus antara 0.5x - 6.0x."})

    if quote_order is None or quote_order < 10.0:
        issues.append({"field": "strategy.quote_order_usdt", "message": "Alokasi per order minimal 10 USDT."})
    if gain is None or gain <= 0 or gain > 50:
        issues.append({"field": "strategy.gain_threshold_pct", "message": "Ambang volatilitas harus antara 0.1% - 50%."})
    if tp is None or tp <= 0 or tp > 100:
        issues.append({"field": "strategy.take_profit_pct", "message": "Take-Profit harus antara 0.2% - 100%."})
    if tsl is None or tsl <= 0 or (tp is not None and tsl >= tp):
        issues.append(
            {
                "field": "strategy.trailing_stop_pct",
                "message": "Trailing Stop-Loss harus lebih besar dari 0% dan lebih kecil dari Take-Profit.",
            }
        )
    if orphan is None or orphan < 10:
        issues.append({"field": "strategy.orphan_timeout_seconds", "message": "Orphan timeout minimal 10 detik."})

    be_cfg = strat.get("breakeven_lock")
    if isinstance(be_cfg, dict):
        be_trig = _safe_float(be_cfg.get("trigger_pct"), 1.2)
        be_off = _safe_float(be_cfg.get("offset_pct"), 0.25)
        if be_trig is None or be_trig < 0.2 or be_trig > 25.0:
            issues.append(
                {
                    "field": "strategy.breakeven_lock.trigger_pct",
                    "message": "Trigger Breakeven Lock harus antara 0.2% - 25%.",
                }
            )
        if be_off is None or be_off < 0.0 or be_off > 10.0:
            issues.append(
                {
                    "field": "strategy.breakeven_lock.offset_pct",
                    "message": "Offset Breakeven Lock harus antara 0% - 10%.",
                }
            )
        if be_trig is not None and be_off is not None and be_off >= be_trig:
            issues.append(
                {
                    "field": "strategy.breakeven_lock.offset_pct",
                    "message": "Offset Breakeven Lock harus lebih kecil dari Trigger Breakeven Lock.",
                }
            )

    max_hold = _safe_int(strat.get("max_hold_minutes"), 0)
    if max_hold is None or max_hold < 0 or max_hold > 10080:
        issues.append(
            {
                "field": "strategy.max_hold_minutes",
                "message": "Time-Stop Max Hold harus antara 0 - 10080 menit.",
            }
        )

    max_pos = _safe_int(risk.get("max_concurrent_positions"), 0)
    max_loss = _safe_float(risk.get("max_daily_loss_usdt"), 0.0)
    max_spread = _safe_float(risk.get("max_spread_bps"), 0.0)
    max_rsi = _safe_float(risk.get("max_rsi_entry"), 0.0)

    if max_pos is None or max_pos < 1 or max_pos > 20:
        issues.append({"field": "risk_guardrails.max_concurrent_positions", "message": "Maks posisi serentak antara 1 - 20."})
    if max_loss is None or max_loss <= 0:
        issues.append({"field": "risk_guardrails.max_daily_loss_usdt", "message": "Batas rugi harian harus > 0 USDT."})
    if max_spread is None or max_spread <= 0 or max_spread > 500:
        issues.append({"field": "risk_guardrails.max_spread_bps", "message": "Batas spread harus antara 1 - 500 bps."})
    if max_rsi is None or max_rsi < 30 or max_rsi > 95:
        issues.append({"field": "risk_guardrails.max_rsi_entry", "message": "Batas RSI entri harus antara 30 - 95."})

    api_weight_pct = _safe_float(risk.get("api_weight_limit_pct"), 80.0)
    post_confirm_cd = _safe_float(risk.get("post_confirm_cooldown_seconds"), 5.0)
    if api_weight_pct is None or api_weight_pct < 20 or api_weight_pct > 95:
        issues.append(
            {
                "field": "risk_guardrails.api_weight_limit_pct",
                "message": "Batas API weight harus antara 20% - 95%.",
            }
        )
    if post_confirm_cd is None or post_confirm_cd < 0 or post_confirm_cd > 60:
        issues.append(
            {
                "field": "risk_guardrails.post_confirm_cooldown_seconds",
                "message": "Jeda pasca-konfirmasi order harus antara 0 - 60 detik.",
            }
        )

    max_corr = _safe_float(risk.get("max_portfolio_correlation"), 0.85)
    if max_corr is None or max_corr < 0.2 or max_corr > 0.99:
        issues.append(
            {
                "field": "risk_guardrails.max_portfolio_correlation",
                "message": "Batas korelasi portofolio (Pearson r) harus antara 0.20 - 0.99.",
            }
        )

    if isinstance(prot, dict):
        dd_pct = _safe_float(prot.get("max_drawdown_pct"), 5.0)
        sl_limit = _safe_int(prot.get("stoploss_trade_limit"), 3)
        if dd_pct is None or dd_pct <= 0 or dd_pct > 50:
            issues.append({"field": "protections.max_drawdown_pct", "message": "Max drawdown harus antara 0.5% - 50%."})
        if sl_limit is None or sl_limit < 1 or sl_limit > 20:
            issues.append({"field": "protections.stoploss_trade_limit", "message": "Batas stop-loss guard harus antara 1 - 20."})

    # Phase 5: Trailing Buy, Multi-Step Grid Take-Profit & Per-Symbol Overrides
    from core.execution_strategies import validate_grid_sell_steps, validate_symbol_override

    tb = strat.get("trailing_buy")
    if isinstance(tb, dict):
        reb = _safe_float(tb.get("rebound_pct"), 0.35)
        t_sec = _safe_int(tb.get("timeout_seconds"), 120)
        if reb is None or reb < 0.1 or reb > 5.0:
            issues.append(
                {
                    "field": "strategy.trailing_buy.rebound_pct",
                    "message": "Rebound Trailing Buy harus antara 0.1% - 5%.",
                }
            )
        if t_sec is None or t_sec < 10 or t_sec > 900:
            issues.append(
                {
                    "field": "strategy.trailing_buy.timeout_seconds",
                    "message": "Timeout Trailing Buy harus antara 10 - 900 detik.",
                }
            )

    gtp = strat.get("grid_take_profit")
    if isinstance(gtp, dict) and "steps" in gtp:
        issues.extend(validate_grid_sell_steps(gtp.get("steps")))

    overrides = cfg.get("symbol_overrides")
    if overrides is None:
        overrides = strat.get("symbol_overrides")
    if isinstance(overrides, dict):
        for sym_key, ov_val in overrides.items():
            if not isinstance(ov_val, dict):
                issues.append(
                    {
                        "field": f"symbol_overrides.{sym_key}",
                        "message": f"Override untuk {sym_key} harus berupa objek.",
                    }
                )
                continue
            _, ov_issues = validate_symbol_override(str(sym_key), ov_val, cfg)
            issues.extend(ov_issues)

    return issues
