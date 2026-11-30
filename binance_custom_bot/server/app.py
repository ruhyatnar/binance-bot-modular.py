import asyncio
import math
from pathlib import Path
from typing import Any, Awaitable, Callable, Dict, Optional
from fastapi import Depends, FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect, status
from fastapi.responses import JSONResponse, PlainTextResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from core.execution_strategies import SYMBOL_REGEX
from core.state import system_state
from server.auth import (
    WS_CONSOLE_SUBPROTOCOL,
    auth_manager,
    extract_ws_bearer,
    require_operator,
)

BASE_DIR = Path(__file__).resolve().parents[1]
WEBUI_DIR = BASE_DIR / "webui"
VALID_BACKTEST_INTERVALS = {"1m", "3m", "5m", "15m", "30m", "1h", "2h", "4h", "1d"}
VALID_PRESETS = {"VOLATILITY_BREAKOUT", "EMA_MACD_TREND", "BB_MEAN_REVERSION"}

app = FastAPI(title="Binance Modular Bot Gateway (Bare-Metal v3)", version="3.3.0")
if WEBUI_DIR.is_dir():
    app.mount("/ui", StaticFiles(directory=str(WEBUI_DIR), html=True), name="webui")

panic_exit_callback: Optional[Callable[[], Awaitable[str]]] = None
toggle_control_callback: Optional[Callable[[], Dict[str, Any]]] = None
lock_pair_callback: Optional[Callable[[str, float, str], Dict[str, Any]]] = None
unlock_pair_callback: Optional[Callable[[str], bool]] = None
get_protections_callback: Optional[Callable[[], Dict[str, Any]]] = None
get_analytics_callback: Optional[Callable[[], Dict[str, Any]]] = None
export_csv_callback: Optional[Callable[[], str]] = None
backtest_callback: Optional[Callable[[Dict[str, Any]], Dict[str, Any]]] = None
backtest_compare_callback: Optional[Callable[[Dict[str, Any]], Dict[str, Any]]] = None
reconcile_callback: Optional[Callable[[str], Dict[str, Any]]] = None
set_preset_callback: Optional[Callable[[str, Optional[str]], Dict[str, Any]]] = None
metrics_callback: Optional[Callable[[int], str]] = None
health_callback: Optional[Callable[[int], Dict[str, Any]]] = None
refresh_filters_callback: Optional[Callable[[], Dict[str, Any]]] = None
upsert_symbol_override_callback: Optional[Callable[[str, Dict[str, Any]], Dict[str, Any]]] = None
delete_symbol_override_callback: Optional[Callable[[str], bool]] = None
cancel_trailing_buy_callback: Optional[Callable[[str], bool]] = None
readiness_callback: Optional[Callable[[], Dict[str, Any]]] = None
create_backup_callback: Optional[Callable[[], Dict[str, Any]]] = None
ws_broadcast_interval_sec: float = 0.3
_connected_ws_clients: int = 0


def api_error_response(
    status_code: int, code: str, message: str, details: Optional[Dict[str, Any]] = None
) -> JSONResponse:
    body: Dict[str, Any] = {"error": {"code": code, "message": message}}
    if details:
        body["error"]["details"] = details
    return JSONResponse(status_code=status_code, content=body)


@app.exception_handler(HTTPException)
async def standardized_http_exception(_request: Request, exc: HTTPException):
    if isinstance(exc.detail, dict) and "error" in exc.detail:
        return JSONResponse(status_code=exc.status_code, content=exc.detail)
    code = "UNAUTHORIZED" if exc.status_code == 401 else "HTTP_ERROR"
    return api_error_response(exc.status_code, code, str(exc.detail))


class LoginPayload(BaseModel):
    passcode: str


class PairLockPayload(BaseModel):
    symbol: str
    durationMinutes: float = 30.0
    reason: str = "Kunci manual oleh operator"


class BacktestPayload(BaseModel):
    symbol: str = "BTCUSDT"
    interval: str = "5m"
    limit: int = 240
    preset: str = "VOLATILITY_BREAKOUT"
    initialCapitalUsdt: float = 10000.0
    quoteOrderUsdt: float = 150.0
    takeProfitPct: float = 4.5
    trailingStopPct: float = 1.5
    gainThresholdPct: float = 2.5
    maxRsiEntry: float = 78.0
    feeRatePct: float = 0.1
    slippageBps: float = 5.0
    enableProtections: bool = True


class StrategyModePayload(BaseModel):
    preset: str
    positionSizingMode: Optional[str] = None


class SymbolOverridePayload(BaseModel):
    quoteOrderUsdt: Optional[float] = None
    takeProfitPct: Optional[float] = None
    trailingStopPct: Optional[float] = None
    gainThresholdPct: Optional[float] = None
    maxRsiEntry: Optional[float] = None
    trailingBuyEnabled: Optional[bool] = None
    trailingBuyReboundPct: Optional[float] = None
    gridTakeProfitEnabled: Optional[bool] = None


def _validate_backtest_payload(payload: BacktestPayload, check_preset: bool = True) -> Optional[str]:
    sym = payload.symbol.strip().upper()
    if not SYMBOL_REGEX.match(sym):
        return f"Simbol backtest '{payload.symbol}' tidak valid (harus pasangan USDT)."
    if payload.interval not in VALID_BACKTEST_INTERVALS:
        return f"Interval '{payload.interval}' tidak didukung."
    if payload.limit < 40 or payload.limit > 500:
        return "Jumlah candle (limit) harus antara 40 hingga 500."
    if check_preset and payload.preset.strip().upper() not in VALID_PRESETS:
        return "Preset strategi backtest tidak valid."
    numeric_fields = (
        payload.initialCapitalUsdt,
        payload.quoteOrderUsdt,
        payload.takeProfitPct,
        payload.trailingStopPct,
        payload.gainThresholdPct,
        payload.maxRsiEntry,
        payload.feeRatePct,
        payload.slippageBps,
    )
    if not all(math.isfinite(v) for v in numeric_fields):
        return "Seluruh parameter numerik backtest harus berupa angka valid."
    if payload.initialCapitalUsdt < 10.0:
        return "Modal awal backtest minimal 10 USDT."
    if payload.quoteOrderUsdt < 10.0:
        return "Alokasi per order backtest minimal 10 USDT."
    if payload.takeProfitPct <= 0 or payload.takeProfitPct > 100:
        return "Take-Profit (%) harus antara 0.1% hingga 100%."
    if payload.trailingStopPct <= 0 or payload.trailingStopPct >= payload.takeProfitPct:
        return "Trailing Stop-Loss (%) harus lebih kecil dari Take-Profit (%)."
    if payload.feeRatePct < 0 or payload.feeRatePct > 5:
        return "Fee (%) harus antara 0% hingga 5%."
    if payload.slippageBps < 0 or payload.slippageBps > 500:
        return "Slippage (bps) harus antara 0 hingga 500."
    return None


@app.get("/api/v1/health")
async def api_health():
    if health_callback is not None:
        return health_callback(_connected_ws_clients)
    snap = system_state.get_snapshot()
    return {
        "status": "degraded" if snap.get("circuit_breaker_tripped") else "ok",
        "uptimeSec": snap.get("uptime_sec", 0),
        "isRunning": snap.get("is_running", False),
        "userDataStreamConnected": snap.get("user_data_stream_connected", False),
        "wsClients": _connected_ws_clients,
    }


@app.get("/metrics")
async def api_metrics():
    body = metrics_callback(_connected_ws_clients) if metrics_callback is not None else "binance_bot_up 1\n"
    return PlainTextResponse(content=body, media_type="text/plain; version=0.0.4; charset=utf-8")


@app.get("/api/v1/ops/readiness")
async def api_ops_readiness(_: None = Depends(require_operator)):
    if readiness_callback is None:
        return api_error_response(
            status.HTTP_503_SERVICE_UNAVAILABLE, "ENGINE_NOT_READY", "Audit kesiapan produksi belum siap."
        )
    return await asyncio.to_thread(readiness_callback)


@app.post("/api/v1/ops/backup")
async def api_ops_backup(_: None = Depends(require_operator)):
    if create_backup_callback is None:
        return api_error_response(
            status.HTTP_503_SERVICE_UNAVAILABLE, "ENGINE_NOT_READY", "Engine backup SQLite belum siap."
        )
    try:
        return await asyncio.to_thread(create_backup_callback)
    except Exception as err:
        return api_error_response(
            status.HTTP_500_INTERNAL_SERVER_ERROR, "BACKUP_FAILED", f"Gagal membuat backup SQLite: {err}"
        )


@app.post("/api/v1/auth/login")
async def api_login(payload: LoginPayload, request: Request):
    if auth_manager is None:
        return api_error_response(
            status.HTTP_503_SERVICE_UNAVAILABLE, "AUTH_NOT_READY", "Autentikasi belum siap."
        )
    client_ip = request.client.host if request.client else "unknown"
    allowed, retry_after, remaining = auth_manager.login_limiter.check(client_ip)
    if not allowed:
        resp = api_error_response(
            status.HTTP_429_TOO_MANY_REQUESTS,
            "RATE_LIMITED",
            f"Terlalu banyak percobaan login gagal. Coba lagi dalam {retry_after} detik.",
            {"retryAfterSec": retry_after},
        )
        resp.headers["Retry-After"] = str(retry_after)
        return resp

    if not auth_manager.verify_passcode(payload.passcode):
        ok_after, block_sec, rem_after = auth_manager.login_limiter.record_failure(client_ip)
        if not ok_after:
            resp = api_error_response(
                status.HTTP_429_TOO_MANY_REQUESTS,
                "RATE_LIMITED",
                f"Terlalu banyak percobaan login gagal. Akses login ditahan {block_sec} detik.",
                {"retryAfterSec": block_sec},
            )
            resp.headers["Retry-After"] = str(block_sec)
            return resp
        return api_error_response(
            status.HTTP_401_UNAUTHORIZED,
            "INVALID_CREDENTIALS",
            f"Passcode operator tidak valid (sisa {rem_after} percobaan).",
            {"remainingAttempts": rem_after},
        )

    auth_manager.login_limiter.record_success(client_ip)
    return {"token": auth_manager.issue_token()}


@app.get("/api/v1/status")
async def api_get_status(_: None = Depends(require_operator)):
    return system_state.get_snapshot()


@app.get("/api/v1/analytics")
async def api_get_analytics(_: None = Depends(require_operator)):
    if get_analytics_callback is not None:
        return await asyncio.to_thread(get_analytics_callback)
    return system_state.analytics


@app.get("/api/v1/trades/export.csv")
async def api_export_trades_csv(_: None = Depends(require_operator)):
    csv_text = await asyncio.to_thread(export_csv_callback) if export_csv_callback is not None else ""
    return PlainTextResponse(
        content=csv_text,
        media_type="text/csv",
        headers={"Content-Disposition": 'attachment; filename="binance_bot_audit_trades.csv"'},
    )


@app.get("/api/v1/ops/preflight/config-drift")
async def api_ops_config_drift(_: None = Depends(require_operator)):
    from check_env_drift import evaluate_repo_drift

    return await asyncio.to_thread(evaluate_repo_drift, BASE_DIR.parent)


@app.post("/api/v1/ops/preflight/order-dry-run")
async def api_ops_order_dry_run(
    symbol: str = "BTCUSDT",
    quote_usdt: float = 150.0,
    ref_price: float = 92500.0,
    tp_pct: float = 4.5,
    _: None = Depends(require_operator),
):
    from order_dry_run_probe import run_order_dry_run

    return await asyncio.to_thread(
        run_order_dry_run,
        symbol=symbol,
        reference_price=ref_price,
        quote_order_usdt=quote_usdt,
        take_profit_pct=tp_pct,
    )


@app.post("/api/v1/backtest")
async def api_run_backtest(payload: BacktestPayload, _: None = Depends(require_operator)):
    err_msg = _validate_backtest_payload(payload, check_preset=True)
    if err_msg:
        return api_error_response(status.HTTP_400_BAD_REQUEST, "VALIDATION_ERROR", err_msg)
    if backtest_callback is None:
        return api_error_response(
            status.HTTP_503_SERVICE_UNAVAILABLE, "ENGINE_NOT_READY", "Backtester belum siap."
        )
    try:
        return await asyncio.to_thread(backtest_callback, payload.model_dump())
    except Exception as err:
        return api_error_response(
            status.HTTP_502_BAD_GATEWAY, "BACKTEST_FAILED", f"Gagal menjalankan backtest: {err}"
        )


@app.post("/api/v1/backtest/compare")
async def api_compare_backtest(payload: BacktestPayload, _: None = Depends(require_operator)):
    err_msg = _validate_backtest_payload(payload, check_preset=False)
    if err_msg:
        return api_error_response(status.HTTP_400_BAD_REQUEST, "VALIDATION_ERROR", err_msg)
    if backtest_compare_callback is None:
        return api_error_response(
            status.HTTP_503_SERVICE_UNAVAILABLE, "ENGINE_NOT_READY", "Backtester belum siap."
        )
    try:
        return await asyncio.to_thread(backtest_compare_callback, payload.model_dump())
    except Exception as err:
        return api_error_response(
            status.HTTP_502_BAD_GATEWAY, "BACKTEST_FAILED", f"Gagal membandingkan preset backtest: {err}"
        )


@app.post("/api/v1/strategy/preset")
async def api_set_strategy_preset(payload: StrategyModePayload, _: None = Depends(require_operator)):
    preset = payload.preset.strip().upper()
    if preset not in VALID_PRESETS:
        return api_error_response(
            status.HTTP_400_BAD_REQUEST, "VALIDATION_ERROR", "Preset strategi tidak valid."
        )
    sizing = payload.positionSizingMode.strip().upper() if payload.positionSizingMode else None
    if sizing and sizing not in ("FIXED_QUOTE", "ATR_RISK_SCALED"):
        return api_error_response(
            status.HTTP_400_BAD_REQUEST, "VALIDATION_ERROR", "Mode position sizing tidak valid."
        )
    if set_preset_callback is not None:
        return set_preset_callback(preset, sizing)
    system_state.strategy_preset = preset
    if sizing:
        system_state.position_sizing_mode = sizing
    return {"preset": system_state.strategy_preset, "positionSizingMode": system_state.position_sizing_mode}


@app.post("/api/v1/reconcile")
async def api_reconcile(_: None = Depends(require_operator)):
    if reconcile_callback is None:
        return api_error_response(
            status.HTTP_503_SERVICE_UNAVAILABLE, "ENGINE_NOT_READY", "Reconciler belum siap."
        )
    return {"report": await asyncio.to_thread(reconcile_callback, "Operator")}


@app.post("/api/v1/exchange/filters/refresh")
async def api_refresh_exchange_filters(_: None = Depends(require_operator)):
    if refresh_filters_callback is None:
        return api_error_response(
            status.HTTP_503_SERVICE_UNAVAILABLE, "ENGINE_NOT_READY", "Filter cache belum siap."
        )
    return await asyncio.to_thread(refresh_filters_callback)


@app.put("/api/v1/config/symbol-override/{symbol}")
async def api_upsert_symbol_override(
    symbol: str, payload: SymbolOverridePayload, _: None = Depends(require_operator)
):
    if upsert_symbol_override_callback is None:
        return api_error_response(
            status.HTTP_503_SERVICE_UNAVAILABLE, "ENGINE_NOT_READY", "Engine override belum siap."
        )
    raw = {k: v for k, v in payload.model_dump().items() if v is not None}
    res = upsert_symbol_override_callback(symbol, raw)
    if not res.get("ok"):
        return api_error_response(
            status.HTTP_400_BAD_REQUEST,
            "VALIDATION_ERROR",
            "Parameter override simbol tidak valid.",
            {"issues": res.get("issues", [])},
        )
    return res


@app.delete("/api/v1/config/symbol-override/{symbol}")
async def api_delete_symbol_override(symbol: str, _: None = Depends(require_operator)):
    if delete_symbol_override_callback is None:
        return api_error_response(
            status.HTTP_503_SERVICE_UNAVAILABLE, "ENGINE_NOT_READY", "Engine override belum siap."
        )
    removed = delete_symbol_override_callback(symbol)
    if not removed:
        return api_error_response(
            status.HTTP_404_NOT_FOUND, "OVERRIDE_NOT_FOUND", f"Override untuk {symbol.upper()} tidak ditemukan."
        )
    return {"deleted": True, "symbol": symbol.upper()}


@app.delete("/api/v1/trailing-buy/{symbol}")
async def api_cancel_trailing_buy(symbol: str, _: None = Depends(require_operator)):
    if cancel_trailing_buy_callback is None:
        return api_error_response(
            status.HTTP_503_SERVICE_UNAVAILABLE, "ENGINE_NOT_READY", "Trailing Buy tracker belum siap."
        )
    canceled = cancel_trailing_buy_callback(symbol)
    if not canceled:
        return api_error_response(
            status.HTTP_404_NOT_FOUND, "WATCH_NOT_FOUND", f"Watch Trailing Buy untuk {symbol.upper()} tidak ditemukan."
        )
    return {"canceled": True, "symbol": symbol.upper()}


@app.get("/api/v1/protections")
async def api_get_protections(_: None = Depends(require_operator)):
    if get_protections_callback is not None:
        return get_protections_callback()
    return system_state.protections


@app.post("/api/v1/protections/lock")
async def api_lock_pair(payload: PairLockPayload, _: None = Depends(require_operator)):
    sym = payload.symbol.strip().upper()
    if not sym:
        return api_error_response(
            status.HTTP_400_BAD_REQUEST,
            "VALIDATION_ERROR",
            "Simbol pair wajib diisi (mis. BTCUSDT atau *).",
            {"issues": [{"field": "symbol", "message": "Simbol pair wajib diisi."}]},
        )
    if not math.isfinite(payload.durationMinutes) or payload.durationMinutes < 1 or payload.durationMinutes > 1440:
        return api_error_response(
            status.HTTP_400_BAD_REQUEST,
            "VALIDATION_ERROR",
            "Durasi kunci harus antara 1 hingga 1440 menit.",
            {"issues": [{"field": "durationMinutes", "message": "Durasi 1-1440 menit."}]},
        )
    if lock_pair_callback is None:
        return api_error_response(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "ENGINE_NOT_READY",
            "ProtectionManager belum terinisialisasi.",
        )
    lock = lock_pair_callback(sym, payload.durationMinutes, payload.reason)
    return {"lock": lock}


@app.delete("/api/v1/protections/lock/{lock_id}")
async def api_unlock_pair(lock_id: str, _: None = Depends(require_operator)):
    if unlock_pair_callback is None:
        return api_error_response(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "ENGINE_NOT_READY",
            "ProtectionManager belum terinisialisasi.",
        )
    removed = unlock_pair_callback(lock_id)
    if not removed:
        return api_error_response(
            status.HTTP_404_NOT_FOUND, "LOCK_NOT_FOUND", f"Kunci {lock_id} tidak ditemukan."
        )
    return {"unlocked": True, "id": lock_id}


@app.post("/api/v1/control/toggle")
async def api_toggle_control(_: None = Depends(require_operator)):
    if toggle_control_callback is not None:
        return toggle_control_callback()
    system_state.is_running = not system_state.is_running
    if system_state.is_running:
        system_state.circuit_breaker_tripped = False
    label = "BERJALAN" if system_state.is_running else "DIJEDA"
    system_state.log(f"[KONTROL] Status engine dialihkan oleh operator: {label}")
    return {"is_running": system_state.is_running}


@app.post("/api/v1/control/panic-exit")
async def api_panic_exit(_: None = Depends(require_operator)):
    system_state.is_running = False
    if panic_exit_callback is not None:
        summary = await panic_exit_callback()
        return {"status": "triggered", "summary": summary}
    system_state.log("[DARURAT] Panic Exit diterima (engine dijeda).")
    return {"status": "triggered"}


@app.websocket("/ws/stream")
async def websocket_stream_endpoint(websocket: WebSocket):
    raw_header = websocket.headers.get("sec-websocket-protocol", "")
    subprotocols = [p.strip() for p in raw_header.split(",") if p.strip()]
    token = extract_ws_bearer(subprotocols)
    if auth_manager is None or not auth_manager.verify_token(token):
        await websocket.close(code=1008)
        return

    chosen = WS_CONSOLE_SUBPROTOCOL if WS_CONSOLE_SUBPROTOCOL in subprotocols else None
    await websocket.accept(subprotocol=chosen)
    global _connected_ws_clients
    _connected_ws_clients += 1
    try:
        while True:
            try:
                await asyncio.wait_for(
                    websocket.send_json({"type": "snapshot", "data": system_state.get_snapshot()}),
                    timeout=1.5,
                )
            except asyncio.TimeoutError:
                # Client backpressure detected: send bounded resync notice, or disconnect unresponsive peer
                try:
                    await asyncio.wait_for(
                        websocket.send_json({"type": "resync_required", "reason": "client_lagged"}),
                        timeout=1.0,
                    )
                except asyncio.TimeoutError:
                    await websocket.close(code=1008)
                    break
            await asyncio.sleep(max(0.1, float(ws_broadcast_interval_sec)))
    except (WebSocketDisconnect, RuntimeError, OSError):
        pass
    finally:
        _connected_ws_clients = max(0, _connected_ws_clients - 1)
