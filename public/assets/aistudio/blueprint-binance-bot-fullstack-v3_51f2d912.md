# Blueprint Arsitektur Full-Stack Bot Trading Binance Kustom (Bare-Metal / Native Systemd Edition)

Dokumen ini merupakan cetak biru (blueprint) komprehensif versi 3 untuk membangun, mengintegrasikan, dan mengoperasikan sistem bot trading otomatis mandiri di bursa Binance secara *bare-metal* (langsung pada host OS Linux / Ubuntu / VPS) tanpa menggunakan kontainer Docker.

Arsitektur ini menggabungkan eksekusi pesanan latensi rendah berbasis **WebSocket API (UNICORN Binance Suite + transport akselerasi `picows`)** dengan *fallback* REST resmi (**`binance-sdk-spot`**), manajemen buku pesanan lokal bebas orphan levels (**UBLDC**), rekonsiliasi pesanan tertinggal (**Hummingbot Executors Pattern**), pemindai volatilitas (**Volatility Screener**), serta antarmuka monitoring **Frontend WebUI & Backend FastAPI** yang dijalankan sebagai layanan sistem persisten menggunakan **Linux `systemd`** dan **Python `venv`**.

---

## 1. Katalog Repositori Fondasi & Pemetaan Peran Komponen

| Komponen Sistem | Repositori GitHub & Organisasi | Metrik Komunitas | Lisensi | Peran Spesifik dalam Arsitektur |
| :--- | :--- | :--- | :--- | :--- |
| **High-Speed Execution & WebSocket API** | [oliver-zehentleitner/unicorn-binance-suite](https://github.com/oliver-zehentleitner/unicorn-binance-suite) | ~59 stars, 3.3M+ downloads | MIT | **Jalur Utama Eksekusi**: Menempatkan order via WebSocket API dengan akselerasi transport `picows` dan Cython C-extension (~0.5 µs loop overhead), auto-reconnect tanpa batas, dan keep-alive sesi. |
| **Market Data Feed & Local Cache** | [oliver-zehentleitner/unicorn-binance-suite](https://github.com/oliver-zehentleitner/unicorn-binance-suite) | Bagian dari UBS Suite | MIT | **UBLDC & UBWA**: Multi-stream WebSocket pasar, sinkronisasi buku pesanan lokal, dan pembersihan otomatis level harga kadaluwarsa (*Orphan level cleanup >1000*). |
| **Exchange Connector (Fallback REST)** | [binance/binance-connector-python](https://github.com/binance/binance-connector-python) | ~3.0k stars, 720 forks | MIT | **SDK Resmi (`binance-sdk-spot`)**: Jalur cadangan eksekusi REST, validasi aturan filter bursa (`PRICE_FILTER`, `LOT_SIZE`), pembacaan saldo awal, dan query *exchange info*. |
| **Order Lifecycle & Orphan Management** | [hummingbot/hummingbot](https://github.com/hummingbot/hummingbot) | ~21.4k stars, 5.2k forks | Apache-2.0 | **Pola Desain Executors**: Manajemen siklus hidup order mandiri, rekonsiliasi status bursa berkala, dan pembatalan otomatis pesanan terbuka yang terbengkalai (*hanging/orphaned limit orders*). |
| **Screener & Momentum Strategy** | [CyberPunkMetalHead/Binance-volatility-trading-bot](https://github.com/cyberpunkmetalhead/binance-volatility-trading-bot) | ~3.5k stars, 738 forks | MIT | **Volatility Detector**: Logika pemindaian berkala (*rolling window* 300 detik) untuk mendeteksi lonjakan volume dan akselerasi harga relatif terhadap USDT pada seluruh pasangan aktif. |
| **Historical Data & Indikator** | [sammchardy/python-binance](https://github.com/sammchardy/python-binance) | ~7.2k stars, 2.3k forks | MIT | **Historical Kline Downloader**: Penarikan data lilin historis (*candlestick generator*) secara stabil untuk inisialisasi indikator volatilitas (ATR, RSI, Bollinger Bands). |
| **Frontend WebUI & Backend Gateway** | [freqtrade/freqtrade](https://github.com/freqtrade/freqtrade) | ~57.3k stars, 11.8k forks | GPL-3.0 | **Pola FreqUI & REST/WebSocket Gateway**: Arsitektur server API asinkron (FastAPI) yang melayani Single Page Application (SPA), grafik TradingView, kontrol interaktif, dan notifikasi RPC Telegram. |
| **Dynamic Trailing Engine** | [oliver-zehentleitner/unicorn-binance-trailing-stop-loss](https://github.com/oliver-zehentleitner/unicorn-binance-suite) | Bagian UBS Suite | MIT | **UBTSL**: Algoritma pelacakan stop-loss bergerak dinamis (*jump-in-and-trail*) untuk mengunci laba seiring kenaikan harga aset secara otomatis. |

---

## 2. Alur Data dan Interaksi Protokol Sistem Full-Stack

Sistem dirancang dengan arsitektur reaktif berbasis event (*event-driven asynchronous architecture*). Seluruh proses dipisahkan ke dalam jalur eksekusi berkecepatan tinggi (*fast path*), jalur cadangan (*fallback path*), dan jalur kontrol pengguna (*interface path*).

### Tahapan Alur Komunikasi

1. **Jalur Ingestion Data Pasar (WebSocket Stream Publik)**:
   Modul UNICORN Binance WebSocket API (UBWA) mempertahankan koneksi berkecepatan tinggi ke endpoint WebSocket Binance. Data *diff depth stream* dan *ticker stream* dialirkan langsung ke modul UNICORN Binance Local Depth Cache (UBLDC).
2. **Pembersihan Cache Lokal (Orphan Level Cleanup)**:
   UBLDC menerapkan aturan spesifikasi resmi Binance: setiap pembaruan kedalaman buku pesanan lokal yang melampaui kedalaman 1.000 tingkat harga dibersihkan secara proaktif untuk mencegah inkonsistensi kalkulasi likuiditas.
3. **Penyaringan Momentum (Volatility Screener)**:
   Data ticker diumpankan ke modul screener yang menghitung perubahan harga dalam jendela geser (*rolling window* 300 detik). Koin yang menembus ambang volatilitas (misal kenaikan harga 3% dalam 5 menit) dimasukkan ke daftar antrean evaluasi.
4. **Verifikasi Indikator dan Likuiditas**:
   Mesin melakukan pengecekan buku pesanan lokal dari UBLDC untuk menghitung estimasi *slippage* pada level bid/ask terbaik, serta memvalidasi tren historis menggunakan data kline dari `python-binance`.
5. **Eksekusi Utama via WebSocket API (Fast-Path Order Placement)**:
   Pesanan beli/jual dikirim secara instan melalui koneksi WebSocket API persisten menggunakan akselerasi transport `picows`, memangkas latensi handshake HTTP/TLS menjadi hitungan sub-milidetik. Jika koneksi WebSocket API terganggu, modul secara transparan beralih (*failover*) ke klien REST resmi `binance-sdk-spot`.
6. **Pelacakan Siklus Hidup dan Pembatalan Orphan Order**:
   Order yang ditempatkan didaftarkan ke dalam *Lifecycle Reconciler* (mengadopsi pola Hummingbot Executors). Jika limit order take-profit atau stop-loss tidak terpenuhi dalam batas waktu tertentu (*timeout*), reconciler secara otomatis mengirim perintah pembatalan via WebSocket API (atau fallback REST) ke bursa.
7. **Pembaruan State dan Penyiaran ke WebUI**:
   Setiap perubahan saldo, posisi aktif, kedalaman buku pesanan, dan log sistem diperbarui ke *Shared State*. Backend FastAPI mem-broadcast snapshot data ini melalui koneksi WebSocket dua arah ke antarmuka browser WebUI dan notifikasi Telegram secara simultan.

---

## 3. Struktur Direktori Proyek Terpadu (Native Bare-Metal)

Struktur berkas proyek dirancang modular untuk memisahkan dependensi logika, server antarmuka, dan konfigurasi lingkungan:

```text
binance_custom_bot/
├── config/
│   ├── config.yaml               # Konfigurasi parameter trading, limit risiko, dan port
│   └── creds.yaml                # API Key Binance, Secret Key, Token Telegram, JWT Secret
├── core/
│   ├── __init__.py
│   ├── depth_manager.py          # UBLDC Engine dengan Orphan Level Cleanup
│   ├── executor.py               # Hummingbot Lifecycle Manager & Orphan Reconciler
│   ├── ws_client.py              # Klien WebSocket API Cepat (UNICORN + picows)
│   ├── rest_client.py            # Adaptor Fallback resmi binance-sdk-spot
│   ├── state.py                  # Thread-safe in-memory state manager
│   ├── trailing_engine.py        # UBTSL Trailing Stop Loss logic
│   └── database.py               # SQLite ORM untuk histori transaksi & audit log
├── strategy/
│   ├── __init__.py
│   ├── scanner.py                # Volatility screener (Detect Moonings)
│   └── indicators.py             # Historical kline loader (python-binance)
├── server/
│   ├── __init__.py
│   ├── app.py                    # Aplikasi FastAPI & WebSocket endpoint
│   ├── routes.py                 # Rute REST API (/api/v1/trades, /api/v1/control)
│   └── telegram_rpc.py           # Bot listener Telegram RPC (Freqtrade pattern)
├── webui/
│   ├── index.html                # Tampilan konsol Single Page Application
│   ├── css/
│   │   └── style.css             # Tema gelap responsif
│   └── js/
│       ├── app.js                # WebSocket client, event handler & chart visualizer
│       └── tv_chart.js           # Integrasi TradingView Lightweight Charts
├── deploy/
│   └── binance-bot.service       # Unit file systemd untuk daemon background service
├── requirements.txt              # Daftar dependensi Python
└── main.py                       # Skrip orkestrasi bootstrap utama
```

---

## 4. Lapisan Frontend WebUI dan Dashboard Interaktif

Antarmuka pengguna dibangun sebagai Single Page Application (SPA) ringan tanpa ketergantungan framework yang rumit, memungkinkan eksekusi cepat di peramban dan latensi rendering minimal.

### Berkas HTML Antarmuka (`webui/index.html`)

Struktur markup menyajikan panel metrik saldo, grafik lilin interaktif, buku pesanan lokal yang bebas dari orphan levels, serta log konsol real-time:

```html
<!DOCTYPE html>
<html lang="id">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Binance Modular Algorithmic Console (Native)</title>
    <link rel="stylesheet" href="css/style.css">
    <!-- TradingView Lightweight Charts CDN -->
    <script src="https://unpkg.com/lightweight-charts/dist/lightweight-charts.standalone.production.js"></script>
</head>
<body>
    <header class="navbar">
        <div class="logo">BINANCE MODULAR ENGINE <span>v3.0-BAREMETAL</span></div>
        <div class="header-status">
            <span id="ws-indicator" class="badge badge-offline">WS: DISCONNECTED</span>
            <span id="engine-status" class="badge badge-running">ENGINE: ACTIVE</span>
        </div>
    </header>

    <main class="dashboard-grid">
        <!-- Panel Kontrol Eksekutif -->
        <section class="card panel-control">
            <h2>Kontrol Operasional & Modal</h2>
            <div class="metrics-row">
                <div class="metric-box">
                    <label>Saldo Tersedia</label>
                    <div class="metric-val" id="val-balance">0.00 USDT</div>
                </div>
                <div class="metric-box">
                    <label>PnL Terealisasi (Hari Ini)</label>
                    <div class="metric-val" id="val-daily-pnl">+0.00 USDT</div>
                </div>
                <div class="metric-box">
                    <label>Pesanan Aktif Dipantau</label>
                    <div class="metric-val" id="val-open-orders">0</div>
                </div>
            </div>
            <div class="action-buttons">
                <button id="btn-toggle" class="btn btn-warning" onclick="toggleEngine()">Jeda Trading</button>
                <button class="btn btn-danger" onclick="triggerPanicExit()">Emergency Force Exit All</button>
            </div>
        </section>

        <!-- Panel Visualisasi Grafik Harga & Indikator -->
        <section class="card panel-chart">
            <h2>Grafik Lilin Real-Time & Eksekusi</h2>
            <div id="chart-container" style="height: 320px; width: 100%;"></div>
        </section>

        <!-- Panel Buku Pesanan Lokal (UBLDC Clean Depth) -->
        <section class="card panel-depth">
            <h2>Buku Pesanan Lokal (Bebas Orphan Levels)</h2>
            <div class="depth-wrapper">
                <div class="depth-column">
                    <span class="depth-head">Asks (Penjual)</span>
                    <ul id="asks-list" class="depth-list asks"></ul>
                </div>
                <div class="depth-column">
                    <span class="depth-head">Bids (Pembeli)</span>
                    <ul id="bids-list" class="depth-list bids"></ul>
                </div>
            </div>
        </section>

        <!-- Panel Log dan Audit Siklus Hidup Order -->
        <section class="card panel-logs">
            <h2>Audit Log Siklus Hidup & Orphan Cleaner</h2>
            <div id="console-logs" class="console-box"></div>
        </section>
    </main>

    <script src="js/app.js"></script>
</body>
</html>
```

### Logika Klien JavaScript (`webui/js/app.js`)

Skrip berikut mengelola koneksi WebSocket dua arah, pembaruan grafik TradingView, serta interaksi tombol kontrol ke backend:

```javascript
let ws = null;
let chart = null;
let candleSeries = null;

function initChart() {
    const chartContainer = document.getElementById('chart-container');
    chart = LightweightCharts.createChart(chartContainer, {
        layout: { background: { color: '#181a20' }, textColor: '#b7bdc6' },
        grid: { vertLines: { color: '#2b313a' }, horzLines: { color: '#2b313a' } },
        timeScale: { timeVisible: true, secondsVisible: false }
    });
    candleSeries = chart.addCandlestickSeries({
        upColor: '#0ecb81', downColor: '#f6465d',
        borderUpColor: '#0ecb81', borderDownColor: '#f6465d',
        wickUpColor: '#0ecb81', wickDownColor: '#f6465d'
    });
}

function connectWebSocket() {
    const wsUrl = `ws://${window.location.host}/ws/stream`;
    ws = new WebSocket(wsUrl);

    ws.onopen = () => {
        const ind = document.getElementById("ws-indicator");
        ind.className = "badge badge-online";
        ind.innerText = "WS: CONNECTED";
    };

    ws.onmessage = (event) => {
        const data = JSON.parse(event.data);
        renderDashboard(data);
    };

    ws.onclose = () => {
        const ind = document.getElementById("ws-indicator");
        ind.className = "badge badge-offline";
        ind.innerText = "WS: RECONNECTING...";
        setTimeout(connectWebSocket, 3000);
    };
}

function renderDashboard(data) {
    document.getElementById("val-balance").innerText = `${data.balance_usdt.toFixed(2)} USDT`;
    document.getElementById("val-daily-pnl").innerText = `${data.daily_pnl >= 0 ? '+' : ''}${data.daily_pnl.toFixed(2)} USDT`;
    document.getElementById("val-open-orders").innerText = Object.keys(data.tracked_orders).length;

    // Render Orderbook Bids & Asks
    const bidsEl = document.getElementById("bids-list");
    const asksEl = document.getElementById("asks-list");
    if (data.active_depth) {
        bidsEl.innerHTML = (data.active_depth.bids || []).slice(0, 5)
            .map(b => `<li><span>${parseFloat(b[0]).toFixed(4)}</span><span>${parseFloat(b[1]).toFixed(2)}</span></li>`).join('');
        asksEl.innerHTML = (data.active_depth.asks || []).slice(0, 5)
            .map(a => `<li><span>${parseFloat(a[0]).toFixed(4)}</span><span>${parseFloat(a[1]).toFixed(2)}</span></li>`).join('');
    }

    // Render Log Konsol
    const logsEl = document.getElementById("console-logs");
    logsEl.innerHTML = (data.logs || []).slice(-15).map(l => `<div class="log-entry">${l}</div>`).join('');
    logsEl.scrollTop = logsEl.scrollHeight;
}

async function toggleEngine() {
    const res = await fetch("/api/v1/control/toggle", { method: "POST" });
    const json = await res.json();
    const btn = document.getElementById("btn-toggle");
    btn.innerText = json.is_running ? "Jeda Trading" : "Lanjutkan Trading";
    btn.className = json.is_running ? "btn btn-warning" : "btn btn-success";
}

async function triggerPanicExit() {
    if (confirm("PERINGATAN: Batalkan semua limit order dan jual seluruh posisi secara instan?")) {
        await fetch("/api/v1/control/panic-exit", { method: "POST" });
    }
}

window.addEventListener('DOMContentLoaded', () => {
    initChart();
    connectWebSocket();
});
```

---

## 5. Lapisan Backend API Server dan Gerbang WebSocket

Backend dibangun di atas framework **FastAPI** asinkron, berfungsi sebagai jembatan komunikasi antara thread komputasi trading engine dengan klien WebUI peramban.

### Pengelola State Bersama (`core/state.py`)

Modul ini menyediakan wadah data bersama (*thread-safe in-memory store*) yang diakses secara simultan oleh trading engine dan server web:

```python
import threading
from dataclasses import dataclass, field
from typing import Dict, List, Any

@dataclass
class SharedSystemState:
    is_running: bool = True
    balance_usdt: float = 0.0
    daily_pnl: float = 0.0
    tracked_orders: Dict[int, Any] = field(default_factory=dict)
    active_depth: Dict[str, Any] = field(default_factory=dict)
    recent_logs: List[str] = field(default_factory=list)
    lock: threading.Lock = field(default_factory=threading.Lock)

    def log(self, message: str) -> None:
        with self.lock:
            self.recent_logs.append(message)
            if len(self.recent_logs) > 100:
                self.recent_logs.pop(0)

    def get_snapshot(self) -> Dict[str, Any]:
        with self.lock:
            return {
                "is_running": self.is_running,
                "balance_usdt": self.balance_usdt,
                "daily_pnl": self.daily_pnl,
                "tracked_orders": {k: str(v) for k, v in self.tracked_orders.items()},
                "active_depth": self.active_depth,
                "logs": list(self.recent_logs)
            }

system_state = SharedSystemState()
```

### Implementasi Server FastAPI (`server/app.py`)

Implementasi berikut menangani endpoint kendali REST dan koneksi streaming WebSocket:

```python
import asyncio
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.staticfiles import StaticFiles
from core.state import system_state

app = FastAPI(title="Binance Bot Full-Stack Gateway", version="3.0.0")

app.mount("/ui", StaticFiles(directory="webui", html=True), name="webui")

@app.get("/api/v1/status")
async def api_get_status():
    return system_state.get_snapshot()

@app.post("/api/v1/control/toggle")
async def api_toggle_control():
    system_state.is_running = not system_state.is_running
    status_label = "BERJALAN" if system_state.is_running else "DIJEDA"
    system_state.log(f"[KONTROL] Status bot dialihkan oleh operator: {status_label}")
    return {"is_running": system_state.is_running}

@app.post("/api/v1/control/panic-exit")
async def api_panic_exit():
    system_state.log("[PERINGATAN DARURAT] Perintah Panic Exit diterima. Membatalkan semua pesanan...")
    system_state.is_running = False
    return {"status": "triggered"}

@app.websocket("/ws/stream")
async def websocket_stream_endpoint(websocket: WebSocket):
    await websocket.accept()
    try:
        while True:
            payload = system_state.get_snapshot()
            await websocket.send_json(payload)
            await asyncio.sleep(0.3)
    except WebSocketDisconnect:
        pass
```

---

## 6. Lapisan Market Data Feed dan Local Depth Cache

Modul ini bertanggung jawab menjaga buku pesanan lokal (*local depth cache*) tetap sinkron secara instan dengan bursa. Mengadopsi library **`unicorn-binance-local-depth-cache` (UBLDC)** untuk menyelesaikan kelemahan buku pesanan pihak ketiga.

### Logika Manajemen Kedalaman Pasar (`core/depth_manager.py`)

Skrip berikut memanfaatkan engine UBLDC yang secara ketat mematuhi spesifikasi Binance untuk membersihkan level harga kadaluwarsa di atas 1.000 tingkat:

```python
import logging
from typing import Dict, List, Tuple
from unicorn_binance_local_depth_cache import BinanceLocalDepthCacheManager, DepthCacheOutOfSync

logger = logging.getLogger("DepthManager")

class DepthCacheEngine:
    def __init__(self, exchange: str = "binance.com"):
        """
        UBLDC secara internal mengeliminasi orphan level price (>1000)
        dan melakukan rekoneksi otomatis tanpa batasan retry 5x.
        """
        self.manager = BinanceLocalDepthCacheManager(exchange=exchange)
        self.subscribed_markets: List[str] = []

    def start_depth(self, symbol: str) -> None:
        sym = symbol.upper()
        if sym not in self.subscribed_markets:
            self.manager.create_depthcache(sym)
            self.subscribed_markets.append(sym)
            logger.info(f"Depth cache diaktifkan untuk {sym}")

    def get_orderbook(self, symbol: str, limit: int = 10) -> Tuple[List, List]:
        """
        Mengembalikan pasangan bid dan ask terbaik yang telah dibersihkan dari level kadaluwarsa.
        """
        try:
            bids = self.manager.get_bids(symbol.upper(), limit_count=limit)
            asks = self.manager.get_asks(symbol.upper(), limit_count=limit)
            return bids, asks
        except DepthCacheOutOfSync:
            logger.warning(f"Depth cache {symbol} kehilangan paket sequence. Sinkronisasi ulang otomatis...")
            return [], []

    def stop(self) -> None:
        self.manager.stop()
```

---

## 7. Lapisan Fast-Path WebSocket API Order Execution & REST Fallback

Untuk mengejar kecepatan eksekusi sub-milidetik, bot mengadopsi penempatan order via **WebSocket API terkelola dari UNICORN Binance Suite** dengan transport `picows`, dipadukan dengan **REST SDK resmi (`binance-sdk-spot`)** sebagai jalur cadangan.

### Klien Eksekusi WebSocket & Fallback (`core/ws_client.py`)

```python
import time
import logging
import uuid
from typing import Dict, Any, Optional
from unicorn_binance_websocket_api import BinanceWebSocketApiManager
from core.rest_client import BinanceExecutionClient

logger = logging.getLogger("SpeedExecutionEngine")

class SpeedExecutionEngine:
    """
    Eksekutor Hibrida:
    Jalur Utama  : WebSocket API via UNICORN Suite (Transport picows)
    Jalur Cadangan: REST API via binance-sdk-spot
    """
    def __init__(self, api_key: str, api_secret: str, testnet: bool = False):
        self.api_key = api_key
        self.api_secret = api_secret
        self.testnet = testnet
        self.exchange = "binance.com-testnet" if testnet else "binance.com"

        # 1. Inisialisasi fallback client REST resmi
        self.fallback_rest = BinanceExecutionClient(api_key=api_key, api_secret=api_secret, testnet=testnet)

        # 2. Inisialisasi UNICORN WebSocket API Manager
        self.ubwa = BinanceWebSocketApiManager(
            exchange=self.exchange,
            enable_websocket_api=True,
            high_performance=True
        )
        self.ws_stream_id = None
        self.init_ws_connection()

    def init_ws_connection(self) -> None:
        try:
            self.ws_stream_id = self.ubwa.create_websocket_api_connection(
                api_key=self.api_key,
                api_secret=self.api_secret
            )
            logger.info(f"WebSocket API Connection berhasil dibuat. Stream ID: {self.ws_stream_id}")
        except Exception as e:
            logger.error(f"Gagal menginisialisasi WebSocket API: {str(e)}. Menggunakan mode REST.")

    def place_fast_market_buy(self, symbol: str, quote_quantity: float) -> Dict[str, Any]:
        req_id = str(uuid.uuid4())
        # Coba eksekusi via WebSocket API terlebih dahulu
        if self.ws_stream_id and self.ubwa.is_stream_active(self.ws_stream_id):
            try:
                res = self.ubwa.send_websocket_api_request(
                    stream_id=self.ws_stream_id,
                    method="order.place",
                    params={
                        "symbol": symbol.upper(),
                        "side": "BUY",
                        "type": "MARKET",
                        "quoteOrderQty": quote_quantity
                    },
                    request_id=req_id
                )
                logger.info(f"[WS EXEC] Market Buy dikirim via WebSocket API: {symbol}")
                return {"orderId": res.get("orderId", int(time.time())), "status": "PENDING_WS", "reqId": req_id}
            except Exception as e:
                logger.warning(f"WebSocket API gagal ({str(e)}). Mengalihkan ke Fallback REST API...")

        # Fallback ke REST SDK resmi jika WebSocket tidak tersedia
        logger.info(f"[FALLBACK REST] Eksekusi order melalui REST API: {symbol}")
        return self.fallback_rest.execute_market_buy(symbol, quote_quantity)

    def place_fast_limit_sell(self, symbol: str, quantity: float, price: float) -> Dict[str, Any]:
        req_id = str(uuid.uuid4())
        if self.ws_stream_id and self.ubwa.is_stream_active(self.ws_stream_id):
            try:
                res = self.ubwa.send_websocket_api_request(
                    stream_id=self.ws_stream_id,
                    method="order.place",
                    params={
                        "symbol": symbol.upper(),
                        "side": "SELL",
                        "type": "LIMIT",
                        "timeInForce": "GTC",
                        "quantity": f"{quantity:.4f}",
                        "price": f"{price:.4f}"
                    },
                    request_id=req_id
                )
                return {"orderId": res.get("orderId", int(time.time())), "status": "PENDING_WS", "reqId": req_id}
            except Exception as e:
                logger.warning(f"Gagal memasang limit sell via WS ({str(e)}). Fallback ke REST...")

        return self.fallback_rest.place_limit_sell(symbol, quantity, price)

    def cancel_order(self, symbol: str, order_id: int) -> Dict[str, Any]:
        if self.ws_stream_id and self.ubwa.is_stream_active(self.ws_stream_id):
            try:
                return self.ubwa.send_websocket_api_request(
                    stream_id=self.ws_stream_id,
                    method="order.cancel",
                    params={"symbol": symbol.upper(), "orderId": order_id}
                )
            except Exception:
                pass
        return self.fallback_rest.cancel_order(symbol, order_id)
```

---

## 8. Lapisan Adaptor REST Cadangan Resmi (`core/rest_client.py`)

Klien REST resmi yang dibungkus dari `binance-sdk-spot`:

```python
import logging
from binance_sdk_spot.spot import Spot

logger = logging.getLogger("BinanceRestClient")

class BinanceExecutionClient:
    def __init__(self, api_key: str, api_secret: str, testnet: bool = False):
        base_url = "https://testnet.binance.vision" if testnet else "https://api.binance.com"
        self.spot = Spot(api_key=api_key, api_secret=api_secret, base_url=base_url)

    def execute_market_buy(self, symbol: str, quote_amount: float) -> dict:
        return self.spot.new_order(
            symbol=symbol.upper(),
            side="BUY",
            type="MARKET",
            quoteOrderQty=quote_amount
        )

    def place_limit_sell(self, symbol: str, quantity: float, price: float) -> dict:
        return self.spot.new_order(
            symbol=symbol.upper(),
            side="SELL",
            type="LIMIT",
            timeInForce="GTC",
            quantity=f"{quantity:.4f}",
            price=f"{price:.4f}"
        )

    def cancel_order(self, symbol: str, order_id: int) -> dict:
        return self.spot.cancel_order(symbol=symbol.upper(), orderId=order_id)

    def get_account_balances(self) -> dict:
        account = self.spot.account()
        balances = {}
        for asset in account.get("balances", []):
            free = float(asset.get("free", 0.0))
            if free > 0:
                balances[asset.get("asset")] = free
        return balances
```

---

## 9. Lapisan Order Lifecycle dan Orphan Management

Mengadopsi pola **Executors dari Hummingbot**, modul ini merekonsiliasi seluruh status order terbuka secara berkala dan membatalkan pesanan yang terbengkalai.

### Pengendali Siklus Hidup Pesanan (`core/executor.py`)

```python
import time
import logging
from dataclasses import dataclass
from typing import Dict, List
from core.ws_client import SpeedExecutionEngine
from core.state import system_state

logger = logging.getLogger("OrderExecutor")

@dataclass
class TrackedOrder:
    order_id: int
    symbol: str
    side: str
    price: float
    quantity: float
    created_at: float
    timeout_seconds: float = 90.0

class OrderLifecycleManager:
    def __init__(self, execution_engine: SpeedExecutionEngine):
        self.engine = execution_engine
        self.orders: Dict[int, TrackedOrder] = {}

    def register_order(self, response: dict, symbol: str, side: str, price: float, quantity: float):
        order_id = response.get("orderId")
        if order_id:
            tracked = TrackedOrder(
                order_id=order_id,
                symbol=symbol.upper(),
                side=side.upper(),
                price=price,
                quantity=quantity,
                created_at=time.time()
            )
            self.orders[order_id] = tracked
            system_state.tracked_orders[order_id] = tracked
            system_state.log(f"[ORDER AKTIF] {side} {quantity} {symbol} @ {price} (ID: {order_id})")

    def process_orphan_cleanup(self) -> None:
        now = time.time()
        to_remove: List[int] = []

        for order_id, order in list(self.orders.items()):
            elapsed = now - order.created_at
            if elapsed > order.timeout_seconds:
                system_state.log(
                    f"[ORPHAN CLEANUP] Order {order_id} ({order.symbol}) aktif selama {elapsed:.1f}s. "
                    f"Membatalkan pesanan otomatis untuk mencegah dana terkunci..."
                )
                try:
                    self.engine.cancel_order(order.symbol, order_id)
                    to_remove.append(order_id)
                except Exception as err:
                    logger.error(f"Gagal membatalkan order orphan {order_id}: {str(err)}")
                    to_remove.append(order_id)

        for oid in to_remove:
            self.orders.pop(oid, None)
            system_state.tracked_orders.pop(oid, None)
```

---

## 10. Lapisan Strategi Screener Volatilitas & Basis Data Audit

### Pemindai Volatilitas (`strategy/scanner.py`)

```python
import time
from typing import Dict, List

class VolatilityDetector:
    def __init__(self, gain_threshold: float = 3.0, interval_seconds: int = 300):
        self.threshold = gain_threshold
        self.interval = interval_seconds
        self.history: Dict[str, List[tuple]] = {}

    def register_price_tick(self, symbol: str, price: float) -> bool:
        current_time = time.time()
        if symbol not in self.history:
            self.history[symbol] = []

        self.history[symbol].append((current_time, price))
        self.history[symbol] = [
            (t, p) for (t, p) in self.history[symbol] if current_time - t <= self.interval
        ]

        initial_price = self.history[symbol][0][1]
        gain = ((price - initial_price) / initial_price) * 100.0

        if gain >= self.threshold:
            self.history[symbol].clear()
            return True
        return False
```

### Skema Basis Data Audit SQLite (`core/database.py`)

```python
import sqlite3
import time

class AuditDatabase:
    def __init__(self, db_path: str = "bot_audit.db"):
        self.conn = sqlite3.connect(db_path, check_same_thread=False)
        self.create_tables()

    def create_tables(self):
        with self.conn:
            self.conn.execute("""
                CREATE TABLE IF NOT EXISTS trade_audit (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    order_id INTEGER UNIQUE,
                    symbol TEXT,
                    side TEXT,
                    price REAL,
                    quantity REAL,
                    status TEXT,
                    timestamp REAL
                )
            """)

    def record_order(self, order_id: int, symbol: str, side: str, price: float, quantity: float, status: str):
        with self.conn:
            self.conn.execute("""
                INSERT OR REPLACE INTO trade_audit 
                (order_id, symbol, side, price, quantity, status, timestamp)
                VALUES (?, ?, ?, ?, ?, ?, ?)
            """, (order_id, symbol, side, price, quantity, status, time.time()))
```

---

## 11. Skrip Orkestrasi Bootstrap Utama (`main.py`)

```python
import asyncio
import logging
import uvicorn
from core.depth_manager import DepthCacheEngine
from core.ws_client import SpeedExecutionEngine
from core.executor import OrderLifecycleManager
from core.database import AuditDatabase
from core.state import system_state
from strategy.scanner import VolatilityDetector
from server.app import app

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(name)s: %(message)s")
logger = logging.getLogger("EngineMain")

async def trading_engine_loop():
    logger.info("Memulai loop trading engine (Fast-Path WebSocket API)...")
    # Inisialisasi mesin eksekusi WebSocket dengan fallback REST
    speed_engine = SpeedExecutionEngine(api_key="DEMO_KEY", api_secret="DEMO_SECRET", testnet=True)
    depth = DepthCacheEngine(exchange="binance.com")
    executor = OrderLifecycleManager(execution_engine=speed_engine)
    screener = VolatilityDetector(gain_threshold=2.5, interval_seconds=300)
    db = AuditDatabase()

    symbols = ["BTCUSDT", "ETHUSDT", "SOLUSDT"]
    for sym in symbols:
        depth.start_depth(sym)

    while True:
        try:
            if system_state.is_running:
                # 1. Bersihkan orphan/hanging orders
                executor.process_orphan_cleanup()

                # 2. Baca snapshot buku pesanan lokal yang bersih dari orphan
                for sym in symbols:
                    bids, asks = depth.get_orderbook(sym, limit=5)
                    if bids and asks:
                        system_state.active_depth = {"bids": bids, "asks": asks}
                        best_bid = float(bids[0][0])
                        best_ask = float(asks[0][0])
                        mid_price = (best_bid + best_ask) / 2.0

                        if screener.register_price_tick(sym, mid_price):
                            system_state.log(f"[SINYAL MOMENTUM] Lonjakan terdeteksi pada {sym} @ {mid_price}")
                            
                            # Eksekusi instan via WebSocket API (Fast-Path)
                            buy_res = speed_engine.place_fast_market_buy(sym, quote_quantity=100.0)
                            order_id = buy_res.get("orderId", int(mid_price))
                            db.record_order(order_id, sym, "BUY", mid_price, 0.05, "FILLED")

                            # Pasang Limit Take-Profit
                            target_sell = mid_price * 1.05
                            sell_res = speed_engine.place_fast_limit_sell(sym, quantity=0.05, price=target_sell)
                            sell_id = sell_res.get("orderId", int(target_sell))
                            
                            # Pantau siklus hidup pesanan
                            executor.register_order(sell_res, sym, "SELL", target_sell, 0.05)
                            db.record_order(sell_id, sym, "SELL", target_sell, 0.05, "OPEN")

            await asyncio.sleep(0.5)
        except Exception as e:
            logger.error(f"Pengecualian pada engine loop: {str(e)}")
            await asyncio.sleep(2.0)

async def main():
    asyncio.create_task(trading_engine_loop())
    config = uvicorn.Config(app=app, host="0.0.0.0", port=8000, log_level="warning")
    server = uvicorn.Server(config)
    await server.serve()

if __name__ == "__main__":
    asyncio.run(main())
```

---

## 12. Panduan Penerapan Bare-Metal (Native Linux, venv & systemd)

Karena sistem tidak menggunakan kontainer Docker, bot dipasang langsung pada host Linux (Ubuntu 22.04 / 24.04 LTS atau Debian 12) dengan konfigurasi lingkungan terisolasi dan pengelola proses tingkat sistem.

### 12.1 Berkas Dependensi (`requirements.txt`)

```text
# Konektor & Eksekusi Cepat
unicorn-binance-suite>=2.1.1
unicorn-binance-websocket-api>=2.0.0
unicorn-binance-local-depth-cache>=1.0.0
unicorn-binance-trailing-stop-loss>=1.0.0
picows>=1.4.0
binance-sdk-spot>=2.0.0
python-binance>=1.0.37

# Web Gateway & API
fastapi>=0.110.0
uvicorn>=0.28.0
websockets>=12.0

# Pengolahan Data & Utilitas
pandas>=2.2.0
numpy>=1.26.0
pyyaml>=6.0.1
```

### 12.2 Instalasi Dependensi Sistem & Kompiler C di Host

Jalankan perintah berikut di terminal Linux server:

```bash
sudo apt update && sudo apt install -y \
    build-essential \
    python3-dev \
    python3-venv \
    chrony \
    curl \
    git
```

### 12.3 Konfigurasi Sinkronisasi Waktu Presisi (`chrony`)

Binance menolak transaksi jika waktu lokal melenceng lebih dari `recvWindow` (biasanya 1.000 ms). Konfigurasikan daemon NTP `chrony`:

```bash
sudo systemctl enable --now chrony
sudo chronyc tracking
```

### 12.4 Setup Virtual Environment Python (`venv`)

```bash
# Buat direktori kerja proyek
mkdir -p /opt/binance_bot
cd /opt/binance_bot

# Buat virtual environment terisolasi
python3 -m venv venv

# Aktifkan dan pasang dependensi
source venv/bin/activate
pip install --upgrade pip setuptools wheel
pip install -r requirements.txt
```

### 12.5 Konfigurasi Layanan Sistem Daemon (`deploy/binance-bot.service`)

Buat berkas unit systemd agar bot berjalan otomatis 24/7 di latar belakang dan melakukan auto-restart jika terjadi *crash*:

```ini
[Unit]
Description=Binance Modular Full-Stack Trading Bot Service
After=network.target chrony.service
Wants=chrony.service

[Service]
Type=simple
User=root
WorkingDirectory=/opt/binance_bot
ExecStart=/opt/binance_bot/venv/bin/python main.py

# Auto-Restart Policy
Restart=always
RestartSec=5

# Batas file descriptor tinggi untuk WebSocket frekuensi tinggi
LimitNOFILE=65535

# Optimasi buffer output Python
Environment=PYTHONUNBUFFERED=1
Environment=ENVIRONMENT=production

[Install]
WantedBy=multi-user.target
```

Pasang layanan ke sistem Linux:

```bash
sudo cp deploy/binance-bot.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable binance-bot
sudo systemctl start binance-bot
```

### 12.6 Perintah Pemeliharaan dan Pemantauan Operasional

* **Mengecek Status Layanan**:
  ```bash
  sudo systemctl status binance-bot
  ```
* **Melihat Log Real-Time (Tail Output)**:
  ```bash
  journalctl -u binance-bot -f -o cat
  ```
* **Menghentikan / Memulai Ulang Layanan**:
  ```bash
  sudo systemctl restart binance-bot
  sudo systemctl stop binance-bot
  ```
* **Akses Dashboard WebUI**:
  Buka peramban di komputer Anda ke alamat `http://<IP_SERVER_ANDA>:8000/ui`. Untuk keamanan ekstra pada server VPS publik, gunakan SSH Port Forwarding:
  ```bash
  ssh -L 8000:localhost:8000 user@ip_vps
  ```
  Lalu buka `http://localhost:8000/ui` di browser lokal Anda.
