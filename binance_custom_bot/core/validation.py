from typing import Any, Dict, List

LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}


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
    exch = cfg.get("exchange", {})
    strat = cfg.get("strategy", {})
    risk = cfg.get("risk_guardrails", {})
    prot = cfg.get("protections", {})

    pairs = exch.get("pairs") or []
    if not isinstance(pairs, list) or len(pairs) == 0:
        issues.append({"field": "exchange.pairs", "message": "Minimal satu pasangan USDT harus dikonfigurasi."})

    tp = float(strat.get("take_profit_pct", 0))
    tsl = float(strat.get("trailing_stop_pct", 0))
    quote_order = float(strat.get("quote_order_usdt", 0))
    gain = float(strat.get("gain_threshold_pct", 0))
    orphan = float(strat.get("orphan_timeout_seconds", 0))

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

    risk_pct = float(strat.get("risk_per_trade_pct", 1.0))
    atr_mult = float(strat.get("atr_stop_multiplier", 2.0))
    if risk_pct < 0.1 or risk_pct > 10.0:
        issues.append({"field": "strategy.risk_per_trade_pct", "message": "Risiko per trade harus antara 0.1% - 10%."})
    if atr_mult < 0.5 or atr_mult > 6.0:
        issues.append({"field": "strategy.atr_stop_multiplier", "message": "Pengali ATR stop harus antara 0.5x - 6.0x."})

    if quote_order < 10.0:
        issues.append({"field": "strategy.quote_order_usdt", "message": "Alokasi per order minimal 10 USDT."})
    if gain <= 0 or gain > 50:
        issues.append({"field": "strategy.gain_threshold_pct", "message": "Ambang volatilitas harus antara 0.1% - 50%."})
    if tp <= 0 or tp > 100:
        issues.append({"field": "strategy.take_profit_pct", "message": "Take-Profit harus antara 0.2% - 100%."})
    if tsl <= 0 or tsl >= tp:
        issues.append(
            {
                "field": "strategy.trailing_stop_pct",
                "message": "Trailing Stop-Loss harus lebih besar dari 0% dan lebih kecil dari Take-Profit.",
            }
        )
    if orphan < 10:
        issues.append({"field": "strategy.orphan_timeout_seconds", "message": "Orphan timeout minimal 10 detik."})

    max_pos = int(risk.get("max_concurrent_positions", 0))
    max_loss = float(risk.get("max_daily_loss_usdt", 0))
    max_spread = float(risk.get("max_spread_bps", 0))
    max_rsi = float(risk.get("max_rsi_entry", 0))

    if max_pos < 1 or max_pos > 20:
        issues.append({"field": "risk_guardrails.max_concurrent_positions", "message": "Maks posisi serentak antara 1 - 20."})
    if max_loss <= 0:
        issues.append({"field": "risk_guardrails.max_daily_loss_usdt", "message": "Batas rugi harian harus > 0 USDT."})
    if max_spread <= 0 or max_spread > 500:
        issues.append({"field": "risk_guardrails.max_spread_bps", "message": "Batas spread harus antara 1 - 500 bps."})
    if max_rsi < 30 or max_rsi > 95:
        issues.append({"field": "risk_guardrails.max_rsi_entry", "message": "Batas RSI entri harus antara 30 - 95."})

    if isinstance(prot, dict):
        dd_pct = float(prot.get("max_drawdown_pct", 5.0))
        sl_limit = int(prot.get("stoploss_trade_limit", 3))
        if dd_pct <= 0 or dd_pct > 50:
            issues.append({"field": "protections.max_drawdown_pct", "message": "Max drawdown harus antara 0.5% - 50%."})
        if sl_limit < 1 or sl_limit > 20:
            issues.append({"field": "protections.stoploss_trade_limit", "message": "Batas stop-loss guard harus antara 1 - 20."})

    return issues
