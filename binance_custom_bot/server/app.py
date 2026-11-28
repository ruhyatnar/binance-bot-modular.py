import asyncio
from typing import Any, Awaitable, Callable, Dict, Optional
from fastapi import Depends, FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect, status
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from core.state import system_state
from server.auth import (
    WS_CONSOLE_SUBPROTOCOL,
    auth_manager,
    extract_ws_bearer,
    require_operator,
)

app = FastAPI(title="Binance Modular Bot Gateway (Bare-Metal v3)", version="3.1.0")
app.mount("/ui", StaticFiles(directory="webui", html=True), name="webui")

panic_exit_callback: Optional[Callable[[], Awaitable[str]]] = None
lock_pair_callback: Optional[Callable[[str, float, str], Dict[str, Any]]] = None
unlock_pair_callback: Optional[Callable[[str], bool]] = None
get_protections_callback: Optional[Callable[[], Dict[str, Any]]] = None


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


@app.post("/api/v1/auth/login")
async def api_login(payload: LoginPayload):
    if auth_manager is None or not auth_manager.verify_passcode(payload.passcode):
        return api_error_response(
            status.HTTP_401_UNAUTHORIZED, "INVALID_CREDENTIALS", "Passcode operator tidak valid."
        )
    return {"token": auth_manager.issue_token()}


@app.get("/api/v1/status")
async def api_get_status(_: None = Depends(require_operator)):
    return system_state.get_snapshot()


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
    if payload.durationMinutes < 1 or payload.durationMinutes > 1440:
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
    system_state.is_running = not system_state.is_running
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
    try:
        while True:
            try:
                await asyncio.wait_for(
                    websocket.send_json({"type": "snapshot", "data": system_state.get_snapshot()}),
                    timeout=1.5,
                )
            except asyncio.TimeoutError:
                # Client backpressure detected: ask client to resync via HTTP /api/v1/status
                await websocket.send_json({"type": "resync_required", "reason": "client_lagged"})
            await asyncio.sleep(0.3)
    except WebSocketDisconnect:
        pass
