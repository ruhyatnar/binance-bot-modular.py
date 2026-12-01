# Binance Modular Algorithmic Trading Bot — Full-Stack Suite (v3)

Repositori ini berisi ekosistem lengkap **Algorithmic Trading Bot untuk Binance Spot** yang terdiri dari dua komponen terintegrasi dengan kesetaraan logika finansial dan keamanan:

1. **Bare-Metal Python Trading Bot (`binance_custom_bot/`)** — Engine eksekusi produksi berlatensi rendah berbasis Python (`UNICORN WebSocket API / picows` + `binance-sdk-spot` REST fallback + `FastAPI` WebUI + `Telegram RPC` + `SQLite WAL`), lengkap dengan installer/uninstaller interaktif, unit `systemd`, dan stack `Docker Compose + Prometheus + Grafana`.
2. **Full-Stack Web Trading Console (`server.ts` + `src/`)** — Terminal trading real-time berbasis React + TypeScript + Express + WebSocket (mode Paper, Testnet, & Live), dilengkapi Screener, Candlestick Chart, Live Order Book, Backtester & Comparison Matrix, Analitik Performa, Telegram RPC Console, Audit Kesiapan Produksi, serta penjelajah/unduhan paket ZIP Bot Python.

---

## Daftar Isi

- [1. Arsitektur Sistem](#1-arsitektur-sistem)
- [2. Struktur Direktori Repositori](#2-struktur-direktori-repositori)
- [3. Detail Fungsi & Fitur Utama](#3-detail-fungsi--fitur-utama)
- [4. Prasyarat Sistem](#4-prasyarat-sistem)
- [5. Panduan Instalasi](#5-panduan-instalasi)
  - [5.1 Instalasi Bot Python — Installer Interaktif (Direkomendasikan)](#51-instalasi-bot-python--installer-interaktif-direkomendasikan)
  - [5.2 Instalasi Bot Python — Manual (Lokal / VPS)](#52-instalasi-bot-python--manual-lokal--vps)
  - [5.3 Instalasi Bot Python — Docker & Docker Compose (+ Monitoring)](#53-instalasi-bot-python--docker--docker-compose--monitoring)
  - [5.4 Instalasi Web Dashboard & Engine Full-Stack (Node.js / React)](#54-instalasi-web-dashboard--engine-full-stack-nodejs--react)
- [6. Panduan Uninstall](#6-panduan-uninstall)
  - [6.1 Uninstall Bot Python (Otomatis Interaktif)](#61-uninstall-bot-python-otomatis-interaktif)
  - [6.2 Uninstall Bot Python (Manual Bare-Metal / Lokal / Docker)](#62-uninstall-bot-python-manual-bare-metal--lokal--docker)
  - [6.3 Uninstall Web App Node.js](#63-uninstall-web-app-nodejs)
- [7. Referensi Konfigurasi, API & Telegram RPC](#7-referensi-konfigurasi-api--telegram-rpc)
- [8. Pengujian (Unit Test & Live Testnet)](#8-pengujian-unit-test--live-testnet)
- [9. Troubleshooting Komprehensif](#9-troubleshooting-komprehensif)
- [10. Catatan Keamanan & Risiko](#10-catatan-keamanan--risiko)
- [11. Dokumentasi Progres & Draft Lanjutan Roadmap (Tahap 1–6)](docs/ROADMAP_HANDOFF.md)

---

## 1. Arsitektur Sistem

```text
                       ┌─────────────────────────────────────────────┐
                       │           Binance Spot Exchange             │
                       │  • WS API v3 (order.place / order.cancel /  │
                       │    userDataStream.subscribe.signature)      │
                       │  • REST API v3 (exchangeInfo / fallback)    │
                       │  • Depth & Klines Market Streams            │
                       └───────────┬───────────────────────▲─────────┘
                                   │ Real-time Events      │ Signed Orders (HMAC-SHA256)
                                   ▼                       │
┌──────────────────────────────────────────────────────────────────────────────────┐
│                         Trading Engine Core (Python / Node)                      │
│  ┌────────────────────┐  ┌──────────────────────────┐  ┌──────────────────────┐  │
│  │ DepthCache &       │→ │ Strategy & Indicators    │→ │ Execution Hardening  │  │
│  │ VolatilityScanner  │  │ (Breakout / EMA-MACD /   │  │ • Symbol Mutex Queue │  │
│  │                    │  │  BB Mean Reversion + ATR)│  │ • ExchangeFilterCache│  │
│  └────────────────────┘  └──────────────────────────┘  │ • ApiWeightGuard     │  │
│                                      │                 │ • Trailing Buy       │  │
│                                      ▼                 └──────────┬───────────┘  │
│  ┌────────────────────┐  ┌──────────────────────────┐             ▼              │
│  │ ProtectionManager  │← │ DynamicTrailingEngine &  │  ┌──────────────────────┐  │
│  │ (Cooldown, SLGuard,│  │ Multi-Step Grid TP       │←→│ OrderLifecycle &     │  │
│  │  MaxDD, PairLocks) │  │ (Persist high-water mark)│  │ ExchangeReconciler   │  │
│  └────────────────────┘  └──────────────────────────┘  └──────────┬───────────┘  │
└──────────────────────────────────┬────────────────────────────────┼──────────────┘
                                   │                                ▼
                    ┌──────────────┴──────────────┐      ┌──────────────────────┐
                    │ SQLite WAL Audit Database   │      │ Interfaces & Ops     │
                    │ • trades, open_positions    │      │ • FastAPI / Express  │
                    │ • pair_locks, overrides     │      │   WebUI + WS Stream  │
                    │ • WAL online backup (.db)   │      │ • Telegram RPC Bot   │
                    └─────────────────────────────┘      │ • /metrics Prometheus│
                                                         └──────────────────────┘
```

---

## 2. Struktur Direktori Repositori

```text
.
├── README.md                          # Dokumentasi komprehensif repositori ini
├── package.json                       # Dependensi & skrip Node.js / React / Vite
├── .env.example                       # Template variabel lingkungan Web App Node.js
├── server.ts                          # Backend Express + WebSocket Server (port 3000)
├── src/                               # Aplikasi Full-Stack Web (React + TypeScript)
│   ├── App.tsx                        # Terminal utama & navigasi multi-halaman
│   ├── components/                    # Komponen UI (Chart, Screener, OrderBook, Risk, Backtest, Telegram, PythonBundle)
│   ├── engine/                        # Pure-logic engine TypeScript + unit test (*.test.ts)
│   │   ├── tradingLogic.ts            # Filter LOT_SIZE/PRICE_FILTER, TSL, indikator, risk guardrails
│   │   ├── executionStrategies.ts     # Trailing Buy, Grid Take-Profit, Per-Symbol Overrides
│   │   ├── backtester.ts              # Backtester historis & komparasi 3 preset strategi
│   │   ├── analytics.ts               # Win rate, Profit Factor, Max DD, Equity Curve, CSV safe export
│   │   ├── protections.ts             # CooldownPeriod, StoplossGuard, MaxDrawdown, Pair Locks
│   │   ├── hardening.ts               # ExchangeFilterCache, ApiWeightGuard, Mutex Queue, Error Classifier
│   │   ├── opsReadiness.ts            # Audit kesiapan produksi 8-poin & AlertThrottler
│   │   ├── orderIdentity.ts           # Semantic clientOrderId & TerminalOrderTracker
│   │   └── metrics.ts                 # Exporter metrik format Prometheus
│   ├── server/                        # Layanan backend Node.js
│   │   ├── binanceClient.ts           # Klien Hybrid WS API v3 + REST + WS v3 User Data Stream
│   │   ├── tradingEngine.ts           # Orkestrator loop trading server-side
│   │   ├── database.ts                # SQLite WAL persistence & online backup
│   │   ├── auth.ts                    # Autentikasi operator JWT/scrypt & brute-force limiter
│   │   ├── telegramRpc.ts             # Integrasi Telegram RPC Bot
│   │   └── pythonBundle.ts            # Penyedia file & unduhan ZIP folder binance_custom_bot/
│   ├── types/trading.ts               # Definisi tipe TypeScript lintas modul
│   └── utils/sparkline.ts             # Helper visualisasi sparkline
│
└── binance_custom_bot/                # Bot Trading Python Produksi (Bare-Metal / Docker)
    ├── install.sh                     # Installer interaktif & user-friendly (Lokal & Bare-Metal)
    ├── uninstall.sh                   # Uninstaller interaktif + opsi backup SQLite otomatis
    ├── requirements.txt               # Daftar lengkap paket Python (tanpa pin versi → selalu terbaru)
    ├── main.py                        # Entrypoint async utama (trading loop, UserStream, FastAPI, Telegram)
    ├── Dockerfile                     # Multi-stage production Docker image (non-root user)
    ├── docker-compose.yml             # Stack Bot + opsional Prometheus & Grafana (--profile monitoring)
    ├── config/
    │   ├── config.yaml                # Parameter strategi, guardrails, protections, server & database
    │   └── creds.yaml.example         # Template kredensial rahasia (salin ke creds.yaml, chmod 600)
    ├── core/                          # Modul inti bot Python
    │   ├── ws_client.py               # SpeedExecutionEngine: WS API v3 Fast-Path + REST Fallback
    │   ├── rest_client.py             # BinanceExecutionClient: filter exchangeInfo, order, saldo, trades
    │   ├── user_stream.py             # UserDataStreamClient: WS API v3 userDataStream.subscribe.signature
    │   ├── depth_manager.py           # DepthCacheEngine: orderbook lokal & estimasi spread bps
    │   ├── trailing_engine.py         # DynamicTrailingEngine: ratchet high-water mark & net PnL
    │   ├── execution_strategies.py    # TrailingBuyTracker, Grid Take-Profit, Per-Symbol Overrides
    │   ├── executor.py                # OrderLifecycleManager: tracking order & orphan timeout cleanup
    │   ├── reconciler.py              # ExchangeReconciler: sinkronisasi openOrders & myTrades
    │   ├── hardening.py               # ExchangeFilterCache, ApiWeightGuard, SymbolExecutionQueue, ErrorClassifier
    │   ├── protections.py             # ProtectionManager (Cooldown, StoplossGuard, MaxDrawdown, PairLocks)
    │   ├── database.py                # AuditDatabase SQLite WAL thread-safe + online backup & retensi
    │   ├── analytics.py               # Analitik performa & CSV export aman formula
    │   ├── backtester.py              # Backtester historis deterministik + comparison matrix
    │   ├── ops_readiness.py           # Audit kesiapan produksi 8-poin & AlertThrottler
    │   ├── order_identity.py          # Semantic clientOrderId, TerminalOrderTracker, backoff
    │   ├── metrics.py                 # Formatter metrik Prometheus /metrics
    │   ├── state.py                   # SystemState thread-safe snapshot
    │   └── validation.py              # Validasi ketat startup config & proteksi non-loopback bind
    ├── strategy/
    │   ├── indicators.py              # RSI14, ATR14, BB, EMA9/21, MACD, ADX14, Volume Spike & ATR sizing
    │   └── scanner.py                 # VolatilityDetector: rolling breakout screener + cooldown
    ├── server/
    │   ├── app.py                     # FastAPI REST API + WebSocket stream (/ws/stream) + WebUI SPA
    │   ├── auth.py                    # JwtAuthManager (scrypt hash + HS256 JWT) & LoginRateLimiter
    │   └── telegram_rpc.py            # Async Telegram RPC Bot dengan chat_id allowlist & redaksi token
    ├── webui/                         # SPA WebUI ringan bawaan Bot Python (akses di /ui)
    │   ├── index.html
    │   └── js/app.js
    ├── deploy/                        # Artefak deployment produksi
    │   ├── install.sh                 # Wrapper menuju ../install.sh
    │   ├── binance-bot.service        # Unit systemd hardened (NoNewPrivileges, ProtectSystem=strict)
    │   ├── backup-sqlite.sh           # Skrip cron backup SQLite WAL
    │   ├── nginx-tls.conf.example     # Contoh konfigurasi Reverse Proxy Nginx + TLS WebSocket
    │   └── prometheus.yml             # Konfigurasi scrape Prometheus
    └── tests/
        └── test_core.py               # Suite unit test menyeluruh (dapat berjalan offline)
```

---

## 3. Detail Fungsi & Fitur Utama

### 3.1 Jalur Eksekusi Hybrid & Protokol Binance Terbaru
- **WebSocket API v3 Fast-Path (`ws_client.py` / `binanceClient.ts`)**: Mengirim order (`order.place`, `order.cancel`) langsung melalui koneksi WebSocket persisten dengan tanda tangan HMAC-SHA256 untuk latensi minimal.
- **Failover REST Otomatis**: Jika jalur WebSocket terputus atau mengalami error transien (timeout, `-1021`, `5xx`), eksekusi otomatis dialihkan ke REST API v3. Error fatal dari exchange (seperti `-2010` saldo kurang atau `-1013` filter gagal) langsung dihentikan tanpa retry ganda.
- **User Data Stream WS API v3 (`user_stream.py` / `binanceClient.ts`)**: Menggunakan metode resmi terbaru **`userDataStream.subscribe.signature`** (HMAC-SHA256) di endpoint `wss://ws-api.binance.com:443/ws-api/v3` (Testnet: `wss://ws-api.testnet.binance.vision/ws-api/v3`) sebagai pengganti endpoint REST lama `/api/v3/userDataStream` yang telah dinonaktifkan Binance (`410 Gone`). Menerima event `executionReport` dan `outboundAccountPosition` secara real-time.
- **Semantic `clientOrderId` (`order_identity.py`)**: Setiap order diberi prefix semantik (`vol_`, `tp_`, `sl_`, `g1_`..`g5_`, `pnc_`, `man_`) hingga 36 karakter untuk audit dan idempotensi, dipadukan dengan `TerminalOrderTracker` agar order yang sudah selesai tidak pernah "hidup kembali" (zombie state).

### 3.2 Strategi, Indikator & Position Sizing
- **3 Preset Strategi Siap Pakai (`strategy/indicators.py` & `scanner.py`)**:
  1. `VOLATILITY_BREAKOUT` — Deteksi lonjakan harga dalam jendela waktu bergulir (`rolling_window_seconds`) dengan filter RSI & spread.
  2. `EMA_MACD_TREND` — Konfirmasi tren bullish `EMA9 > EMA21`, histogram MACD positif, dan kekuatan tren `ADX14`.
  3. `BB_MEAN_REVERSION` — Deteksi pemantulan dari pita bawah Bollinger Bands (`bb_lower`) dengan filter kondisi oversold/momentum.
- **Indikator Lengkap**: `RSI14`, `ATR14`, `Bollinger Bands (20, 2σ)`, `EMA9`, `EMA21`, `MACD (12, 26, 9)`, `ADX14`, dan `Volume Spike Ratio` dengan cache terisolasi per `(symbol, interval, limit)`.
- **Position Sizing Adaptif**:
  - `FIXED_QUOTE`: Alokasi nominal tetap per entry (USDT).
  - `ATR_RISK_SCALED`: Menghitung ukuran posisi otomatis berdasarkan `risk_per_trade_pct`, `atr14`, dan `atr_stop_multiplier` agar risiko per transaksi konsisten di kondisi volatilitas tinggi maupun rendah.

### 3.3 Eksekusi Lanjutan & Manajemen Posisi
- **Dynamic Trailing Stop-Loss (`trailing_engine.py`)**: Melacak *high-water mark* (`highest_price`) secara real-time, meratchet level stop ke atas, menghitung Net PnL dikurangi biaya round-trip fee, serta menyimpan `highest_price` ke SQLite sehingga tetap terjaga saat bot di-restart.
- **Trailing Buy (`execution_strategies.py`)**: Saat sinyal beli muncul, bot dapat mengaktifkan *watch* yang menunggu harga turun (*dip*) dan baru mengeksekusi beli setelah terjadi *rebound* terkonfirmasi sebesar `rebound_pct`, dengan batas waktu (`timeout_seconds`) dan pembatalan otomatis jika harga melesat terlalu jauh (*max chase*).
- **Multi-Step Grid Take-Profit**: Penjualan bertahap multi-level (mis. 35% di +2%, 35% di +3.5%, 30% di +5.5%) yang otomatis menyesuaikan slice terhadap batas `MIN_NOTIONAL` Binance dan menggabungkan sisa debu (*dust merge*) ke exit final.
- **Per-Symbol Overrides**: Mengatur nominal order, TP%, TSL%, gain threshold, RSI max, Trailing Buy, dan Grid TP berbeda untuk tiap pair (tersimpan persisten di SQLite).
- **Safe Resting-TP Exit**: Sebelum mengeksekusi market sell exit, bot membatalkan order Limit TP yang sedang terbuka; jika pembatalan gagal karena Limit TP ternyata baru saja terisi (`FILLED`), bot melakukan verifikasi `get_order()` dan mencatat profit tersebut tanpa melakukan penjualan ganda.

### 3.4 Risk Guardrails, Protections & Hardening
- **Circuit Breaker Harian**: Menjeda engine otomatis saat kerugian harian melampaui `max_daily_loss_usdt`, dengan reset baseline aman saat operator melakukan `/resume`.
- **Protection Guards (`protections.py`)**:
  - `CooldownPeriod`: Mengunci pair sementara setelah transaksi selesai.
  - `StoplossGuard`: Mengunci perdagangan jika jumlah stop-loss beruntun dalam jendela waktu melewati ambang batas.
  - `MaxDrawdown`: Mengunci seluruh pair (`*`) saat drawdown harian melampaui batas maksimum.
  - Mendukung penguncian/pembukaan manual per pair atau wildcard `*` via WebUI & Telegram RPC.
- **Retained Pairs**: Pair yang masuk `pair_blacklist` tidak akan membuka posisi baru, tetapi posisi yang sudah terlanjur terbuka tetap dipantau penuh untuk Trailing Stop / Take-Profit.
- **Production Hardening (`hardening.py`)**:
  - `ExchangeFilterCache`: Cache TTL otomatis dari `/api/v3/exchangeInfo` (`PRICE_FILTER`, `LOT_SIZE`, `NOTIONAL`/`MIN_NOTIONAL`).
  - `ApiWeightGuard`: Memantau header `x-mbx-used-weight-1m` dan melakukan throttling otomatis sebelum menyentuh batas rate-limit Binance (6000/menit).
  - `SymbolExecutionQueue`: Mutex async per-simbol untuk mencegah race condition antara loop trading, User Data Stream, dan Panic Exit, ditambah *post-confirm cooldown*.
  - `ExchangeReconciler`: Membandingkan order lokal dengan `openOrders` & `myTrades` (paginasi terbatas) di Binance untuk memangkas order stale.

### 3.5 Backtester, Analitik, Keamanan & Operasional
- **Backtester Historis & Comparison Matrix (`backtester.py`)**: Simulasi candle-by-candle tanpa *look-ahead bias*, memodelkan fee & slippage, serta membandingkan langsung performa 3 preset strategi pada data historis yang sama.
- **Analitik & CSV Export (`analytics.py`)**: Menghitung Win Rate, Profit Factor, Expectancy, Max Drawdown, Equity Curve, rincian per simbol, serta ekspor CSV dengan proteksi injeksi formula spreadsheet.
- **Keamanan Berlapis (`server/auth.py` & `validation.py`)**:
  - Passcode operator di-hash di memori dengan `scrypt` + random salt 16-byte dan dibandingkan secara *constant-time* (`hmac.compare_digest`).
  - JWT HS256 dengan klaim wajib (`exp`, `iat`, `sub`, `role`).
  - Brute-force `LoginRateLimiter` per-IP.
  - WebSocket autentikasi via `Sec-WebSocket-Protocol` (`bearer.<jwt>`) agar token tidak pernah bocor di URL query string / access log.
  - Guard startup menolak bind non-loopback (`0.0.0.0`) jika `allow_remote_bind` belum diaktifkan eksplisit atau passcode lemah.
  - Redaksi otomatis token Bot Telegram pada seluruh log error.
- **Operasional & Observabilitas (`ops_readiness.py`, `database.py`, `metrics.py`)**:
  - Audit kesiapan produksi 8-poin (`READY` / `CAUTION` / `BLOCKED`).
  - Online backup SQLite WAL atomik (`sqlite3.Connection.backup()`) dengan rotasi retensi otomatis.
  - Endpoint `/api/v1/health` dan `/metrics` (format Prometheus) + stack Grafana siap pakai.

---

## 4. Prasyarat Sistem

| Komponen | Kebutuhan Minimal | Rekomendasi Produksi |
|---|---|---|
| **Sistem Operasi** | Linux (Ubuntu 22.04/24.04, Debian 12, Arch, Fedora), macOS, atau WSL2 | VPS Ubuntu 24.04 LTS / Debian 12 |
| **Python (Bot)** | Python 3.10+ (`python3-venv`, `python3-dev`, `build-essential`) | Python 3.11 / 3.12 + `chrony` NTP |
| **Node.js (Web App)** | Node.js 20+ & npm | Node.js 22 LTS |
| **Docker (Opsional)** | Docker Engine 24+ & Docker Compose v2 | Docker Engine terbaru |
| **Kredensial Binance** | API Key & Secret (Spot Testnet / Mainnet) | **Wajib** nonaktifkan izin *Withdrawals* & aktifkan *IP Whitelist* |

---

## 5. Panduan Instalasi

### 5.1 Instalasi Bot Python — Installer Interaktif (Direkomendasikan)

Bot Python dilengkapi installer interaktif (`binance_custom_bot/install.sh`) yang otomatis:
- Memeriksa Python & memasang dependensi sistem (`build-essential`, `python3-dev`, `python3-venv`, `chrony` NTP).
- Memandu konfigurasi interaktif (Testnet/Mainnet, API Key/Secret tersembunyi, auto-generate JWT Secret & Operator Passcode, Telegram RPC opsional, pair & parameter risiko).
- Membuat virtual environment dan memasang **seluruh dependensi versi terbaru** dari `requirements.txt` (tanpa pin versi).
- Mengunci izin file rahasia (`chmod 600 config/creds.yaml`).
- Menjalankan unit test, validasi konfigurasi, serta tes koneksi langsung ke Binance.
- Memasang `systemd` service (Mode Bare-Metal) atau membuat skrip peluncur `./run_bot.sh` (Mode Lokal).

```bash
cd binance_custom_bot
bash install.sh
```

Anda juga dapat langsung memilih mode lewat argumen CLI:
```bash
# Mode 1: Lokal / User-Space (venv di folder proyek, cocok untuk laptop/testing)
bash install.sh --local

# Mode 2: Produksi Bare-Metal (systemd service + user non-root di /opt/binance_bot)
bash install.sh --bare-metal
```

**Menjalankan & Mengakses Bot setelah instalasi:**
- **Jika memilih Mode Lokal:**
  ```bash
  ./run_bot.sh
  # Buka WebUI di browser: http://127.0.0.1:8000/ui
  ```
- **Jika memilih Mode Produksi Bare-Metal (`systemd`):**
  ```bash
  sudo systemctl status binance-bot
  journalctl -u binance-bot -f -o cat

  # Akses WebUI aman dari laptop Anda melalui SSH Tunnel:
  ssh -L 8000:127.0.0.1:8000 user@IP_VPS_ANDA
  # Lalu buka browser: http://localhost:8000/ui
  ```

---

### 5.2 Instalasi Bot Python — Manual (Lokal / VPS)

Jika Anda ingin memasang secara manual tanpa wizard:

```bash
# 1. Masuk ke folder bot Python
cd binance_custom_bot

# 2. (Ubuntu/Debian) Pasang dependensi sistem & NTP chrony
sudo apt update && sudo apt install -y \
  build-essential python3-dev python3-venv python3-pip chrony sqlite3 curl ca-certificates
sudo systemctl enable --now chrony

# 3. Buat virtual environment & pasang semua paket versi terbaru
python3 -m venv venv
./venv/bin/pip install --upgrade pip setuptools wheel
./venv/bin/pip install --upgrade -r requirements.txt

# 4. Siapkan konfigurasi & kredensial
mkdir -p data/backups
cp config/creds.yaml.example config/creds.yaml
chmod 600 config/creds.yaml
# Edit config/creds.yaml (isi API Key/Secret, jwt_secret, operator_passcode, Telegram)
# Edit config/config.yaml (sesuaikan sqlite_path ke ./data/bot_audit.db jika lokal)

# 5. Verifikasi & jalankan
./venv/bin/python -m unittest discover -s tests -v
./venv/bin/python main.py
```

---

### 5.3 Instalasi Bot Python — Docker & Docker Compose (+ Monitoring)

```bash
cd binance_custom_bot

# 1. Buat & isi file kredensial rahasia
cp config/creds.yaml.example config/creds.yaml
chmod 600 config/creds.yaml
# Edit config/creds.yaml dan config/config.yaml sesuai kebutuhan

# 2. Build & jalankan container bot (bind aman ke 127.0.0.1:8000)
docker compose up -d --build

# 3. (Opsional) Jalankan bersama stack monitoring Prometheus (:9090) & Grafana (:3001)
docker compose --profile monitoring up -d --build

# 4. Lihat log real-time
docker compose logs -f binance-bot
```

---

### 5.4 Instalasi Web Dashboard & Engine Full-Stack (Node.js / React)

Untuk menjalankan aplikasi dashboard full-stack di root repositori (port `3000`):

```bash
# 1. Dari root repositori, pasang dependensi Node.js
npm install

# 2. Salin template environment & sesuaikan (opsional; kosong = mode Paper Simulasi)
cp .env.example .env
# Edit .env jika ingin menghubungkan API Key Testnet/Mainnet atau Telegram RPC

# 3. Jalankan mode development (Express + Vite HMR-free + WebSocket pada port 3000)
npm run dev

# 4. Atau build produksi & jalankan
npm run build
npm start
```
Buka `http://localhost:3000` di browser Anda.

---

## 6. Panduan Uninstall

### 6.1 Uninstall Bot Python (Otomatis Interaktif)

Gunakan skrip uninstaller bawaan yang menyediakan opsi **backup otomatis database SQLite** sebelum menghapus file:

```bash
cd binance_custom_bot
bash uninstall.sh
# atau:
bash install.sh --uninstall
```

Pilihan yang tersedia di uninstaller:
1. **Uninstall Lokal** — Menghapus `venv/`, `run_bot.sh`, cache `__pycache__`, serta konfirmasi terpisah untuk `config/creds.yaml` dan folder `data/`.
2. **Uninstall Produksi Bare-Metal** — Menawarkan backup SQLite ke `$HOME`, menghentikan & menghapus unit `systemd` (`binance-bot.service`), menghapus `/opt/binance_bot`, dan opsi menghapus user sistem `binancebot`.

---

### 6.2 Uninstall Bot Python (Manual Bare-Metal / Lokal / Docker)

**A. Manual Bare-Metal (`systemd`):**
```bash
# (Opsional) Backup database terlebih dahulu
sudo sqlite3 /opt/binance_bot/data/bot_audit.db ".backup '$HOME/bot_audit_backup.db'"

# Hentikan, nonaktifkan & hapus service
sudo systemctl stop binance-bot
sudo systemctl disable binance-bot
sudo rm -f /etc/systemd/system/binance-bot.service
sudo systemctl daemon-reload
sudo systemctl reset-failed

# Hapus direktori aplikasi & user sistem
sudo rm -rf /opt/binance_bot
sudo userdel -r binancebot 2>/dev/null || true
```

**B. Manual Lokal (`venv`):**
```bash
cd binance_custom_bot
rm -rf venv .venv run_bot.sh data config/creds.yaml .pytest_cache
find . -type d -name "__pycache__" -exec rm -rf {} +
```

**C. Docker & Docker Compose:**
```bash
cd binance_custom_bot
# Hentikan container (pertahankan volume data)
docker compose --profile monitoring down

# Atau hapus total beserta volume data & image build
docker compose --profile monitoring down -v --rmi local
```

---

### 6.3 Uninstall Web App Node.js

```bash
# Dari root repositori:
rm -rf node_modules dist .env bot_audit.db bot_audit.db-wal bot_audit.db-shm backups
```

---

## 7. Referensi Konfigurasi, API & Telegram RPC

### 7.1 Konfigurasi Penting (`binance_custom_bot/config/`)
- **`config/config.yaml`**:
  - `exchange.testnet`: `true` untuk Binance Spot Testnet, `false` untuk Mainnet.
  - `exchange.pairs` & `exchange.pair_blacklist`: Daftar pair aktif dan blacklist.
  - `strategy`: `preset`, `position_sizing_mode`, `quote_order_usdt`, `take_profit_pct`, `trailing_stop_pct`, `trailing_buy`, `grid_take_profit`, `symbol_overrides`.
  - `risk_guardrails`: `max_concurrent_positions`, `max_daily_loss_usdt`, `max_spread_bps`, `max_rsi_entry`, `api_weight_limit_pct`, `post_confirm_cooldown_seconds`.
  - `protections`: Pengaturan `cooldown`, `stoploss_guard`, dan `max_drawdown`.
  - `server`: `host` (default `127.0.0.1`), `allow_remote_bind` (`false`), `port` (`8000`).
- **`config/creds.yaml`** *(jangan pernah di-commit ke Git; izin wajib `chmod 600`)*:
  - `binance.api_key`, `binance.api_secret`
  - `security.jwt_secret`, `security.operator_passcode`
  - `telegram.enabled`, `telegram.bot_token`, `telegram.allowed_chat_id`

### 7.2 Ringkasan Endpoint API (Bot Python — Port `8000`)

| Method | Endpoint | Auth | Fungsi |
|---|---|---|---|
| `GET` | `/api/v1/health` | Publik | Status kesehatan engine, uptime, koneksi User Stream, API weight |
| `GET` | `/metrics` | Publik | Metrik format Prometheus untuk scraping Grafana/Alertmanager |
| `POST` | `/api/v1/auth/login` | Passcode | Login operator & dapatkan token JWT Bearer |
| `GET` | `/api/v1/status` | JWT | Snapshot penuh state, saldo, posisi aktif, order terlacak, hardening |
| `WS` | `/ws/stream` | JWT (`Sec-WebSocket-Protocol`) | Stream telemetry real-time ke WebUI |
| `POST` | `/api/v1/control/toggle` | JWT | Pause / Resume trading engine (reset baseline circuit breaker) |
| `POST` | `/api/v1/control/panic-exit` | JWT | Batalkan seluruh open order & likuidasi darurat semua posisi |
| `GET` | `/api/v1/analytics` | JWT | Metrik performa, equity curve, breakdown per simbol |
| `GET` | `/api/v1/trades/export.csv` | JWT | Unduh riwayat trade CSV aman formula |
| `POST` | `/api/v1/backtest` & `/backtest/compare` | JWT | Jalankan backtest 1 preset atau komparasi 3 preset |
| `POST` | `/api/v1/strategy/preset` | JWT | Ganti preset strategi & mode position sizing secara live |
| `PUT`/`DELETE` | `/api/v1/config/symbol-override/{symbol}` | JWT | Simpan/hapus konfigurasi khusus per pair di SQLite |
| `DELETE` | `/api/v1/trailing-buy/{symbol}` | JWT | Batalkan watch Trailing Buy yang sedang armed |
| `GET`/`POST`/`DELETE` | `/api/v1/protections` & `/lock` | JWT | Lihat status Protection Guards, kunci/buka pair manual |
| `POST` | `/api/v1/reconcile` | JWT | Rekonsiliasi order lokal vs Binance exchange |
| `POST` | `/api/v1/exchange/filters/refresh` | JWT | Paksa pembaruan cache `/api/v3/exchangeInfo` |
| `GET`/`POST` | `/api/v1/ops/readiness` & `/ops/backup` | JWT | Audit kesiapan produksi 8-poin & buat online backup SQLite WAL |

*(Web App Node.js di `server.ts` port `3000` menyediakan seluruh endpoint serupa ditambah `/api/v1/python-bundle/files`, `/api/v1/python-bundle/download`, `/api/v1/control/simulate-signal`, `/api/v1/control/force-sell`, dan `/api/v1/telegram/command`.)*

### 7.3 Daftar Perintah Telegram RPC Bot

Semua perintah hanya diproses dari `allowed_chat_id` yang terdaftar:

| Perintah | Deskripsi |
|---|---|
| `/status` | Status engine (AKTIF/DIJEDA), saldo USDT, daily PnL/DD, jumlah posisi & kunci |
| `/balance` | Rincian saldo USDT bebas, in-flight notional, dan saldo tersedia |
| `/profit` atau `/performance` | Win rate, Profit Factor, Net PnL, dan Max Drawdown |
| `/health` | Kesehatan engine, uptime, mode (Testnet/Mainnet), status User Data Stream |
| `/readiness` | Hasil audit kesiapan produksi 8-poin (`READY`/`CAUTION`/`BLOCKED`) |
| `/strategy` | Preset strategi, sizing, dan pembacaan indikator terkini (EMA, MACD, ADX, RSI) |
| `/watches` | Daftar pair yang sedang dipantau oleh Trailing Buy |
| `/reconcile` | Menjalankan rekonsiliasi manual terhadap Binance open orders & trades |
| `/locks` | Daftar pair yang sedang dikunci oleh Protection Guards |
| `/lock <PAIR\|*> [menit] [alasan]` | Mengunci pair tertentu atau global `*` (1–1440 menit, default 30 menit) |
| `/unlock <PAIR\|*>` | Membuka seluruh kunci aktif untuk pair tertentu atau `*` |
| `/pause` / `/resume` | Menjeda atau mengaktifkan kembali engine trading |
| `/panic` | **Darurat:** Menjeda engine, membatalkan semua order terbuka, dan melikuidasi semua posisi |
| `/help` | Menampilkan ringkasan perintah yang tersedia |

---

## 8. Pengujian (Unit Test & Live Testnet)

### Unit Test Bot Python
```bash
cd binance_custom_bot
python3 -m py_compile main.py core/*.py server/*.py strategy/*.py tests/*.py
python3 -m unittest discover -s tests -v
```

### Unit Test & Build Web App TypeScript
```bash
# Dari root repositori:
npx tsx --test src/engine/*.test.ts src/utils/*.test.ts
npm run lint
npm run build
```

### Tips Uji Coba Live di Binance Spot Testnet
1. Buat API Key khusus di [Binance Spot Testnet](https://testnet.binance.vision/).
2. Pastikan `exchange.testnet: true` di `config/config.yaml` (atau `BINANCE_TESTNET="true"` di `.env`).
3. Mulai dengan `quote_order_usdt: 25.0` untuk memastikan seluruh alur (koneksi WS API v3, User Data Stream `executionReport`, Market Buy, Limit TP, Cancel, Trailing Stop Sell, dan pencatatan SQLite) berjalan mulus sebelum beralih ke Mainnet.

---

## 9. Troubleshooting Komprehensif

| Masalah / Pesan Error | Penyebab Umum | Solusi |
|---|---|---|
| **Error kompilasi `picows` / `gcc failed` saat `pip install`** | Kompiler C atau header Python belum terpasang di OS | Pasang paket build: `sudo apt update && sudo apt install -y build-essential python3-dev` lalu ulangi `pip install --upgrade -r requirements.txt`. |
| **Binance `-1021`: Timestamp outside `recvWindow`** | Jam sistem VPS/laptop meleset >1000 ms dari server Binance | Aktifkan NTP `chrony`: `sudo apt install -y chrony && sudo systemctl enable --now chrony && sudo chronyc makestep`. |
| **User Data Stream gagal / HTTP `410 Gone`** | Menggunakan versi lama kode yang masih memanggil REST `/api/v3/userDataStream` | Pastikan menjalankan kode terbaru di repo ini yang sudah memakai WS API v3 `userDataStream.subscribe.signature` dengan `api_key` + `api_secret`. |
| **Binance `-2015`: Invalid API-key, IP, or permissions** | API Key salah, memakai key Mainnet di mode Testnet (atau sebaliknya), izin *Enable Spot & Margin Trading* belum aktif, atau IP VPS belum masuk whitelist | Periksa `exchange.testnet` vs jenis API Key, aktifkan izin Spot Trading di dashboard Binance, dan tambahkan IP publik VPS ke whitelist API. |
| **Binance `-1013`: Filter failure (`LOT_SIZE` / `NOTIONAL`)** | Nominal order di bawah `minNotional` (umumnya 5–10 USDT) atau cache filter kedaluwarsa | Pastikan `quote_order_usdt >= 10`, dan segarkan filter lewat endpoint `POST /api/v1/exchange/filters/refresh` atau restart bot. |
| **Binance `-2010`: Account has insufficient balance** | Saldo USDT tidak cukup atau aset sedang terkunci di resting Limit TP order lain | Periksa `/balance` dan `/reconcile`. Bot otomatis membatalkan resting TP sebelum market sell, namun order manual di aplikasi Binance juga dapat mengunci saldo. |
| **Startup gagal: `Konfigurasi tidak valid saat startup`** | `trailing_stop_pct >= take_profit_pct`, `allow_remote_bind: false` dengan `host: 0.0.0.0`, atau `operator_passcode` < 10 karakter | Baca pesan field spesifik pada log startup, perbaiki `config/config.yaml` / `config/creds.yaml` (gunakan `host: "127.0.0.1"` + SSH Tunnel). |
| **Tidak bisa membuka WebUI `http://IP_VPS:8000/ui`** | Bot sengaja hanya bind ke `127.0.0.1` demi keamanan | Gunakan SSH Tunnel dari komputer lokal: `ssh -L 8000:127.0.0.1:8000 user@IP_VPS` lalu buka `http://localhost:8000/ui`, atau pasang Nginx Reverse Proxy TLS (`deploy/nginx-tls.conf.example`). |
| **Login WebUI terkena `429 Too Many Requests`** | `LoginRateLimiter` memblokir IP sementara setelah beberapa kali passcode salah | Tunggu hingga jendela blokir berakhir (lihat header `Retry-After`) atau restart service jika Anda pemilik server dan lupa passcode (set ulang di `config/creds.yaml`). |
| **Bot berhenti entry (`CIRCUIT_BREAKER` atau `API Weight Throttled`)** | Rugi harian melampaui `max_daily_loss_usdt` atau pemakaian kuota API > `api_weight_limit_pct` | Untuk Circuit Breaker: evaluasi penyebab kerugian lalu kirim `/resume` (Telegram) atau tombol Resume di WebUI. Untuk API Weight: tunggu jendela 1 menit mereset otomatis. |
| **Telegram RPC tidak membalas perintah** | `telegram.enabled: false`, `bot_token` salah, atau `allowed_chat_id` bukan Chat ID numerik akun Anda | Dapatkan Chat ID numerik Anda (mis. via `@userinfobot`), pastikan `allowed_chat_id` cocok persis, lalu cek log: `journalctl -u binance-bot -f`. |
| **SQLite `database is locked` atau izin ditolak pada `systemd`** | Folder `data/` tidak dimiliki user `binancebot` atau `sqlite_path` di luar `ReadWritePaths` | Pastikan `sqlite_path` berada di dalam `/opt/binance_bot/data/` dan jalankan `sudo chown -R binancebot:binancebot /opt/binance_bot/data`. |
| **WebUI Node.js tidak menampilkan data live Binance** | File `.env` belum diisi `BINANCE_API_KEY` & `BINANCE_API_SECRET` (otomatis berjalan dalam mode Paper) | Isi kredensial di `.env` (gunakan Testnet dulu) lalu restart `npm run dev`. |

---

## 10. Catatan Keamanan & Risiko

- **Jangan pernah menyimpan `creds.yaml` atau `.env` ke Git** dan selalu kunci izin file rahasia (`chmod 600 config/creds.yaml`).
- **Nonaktifkan izin Withdraw** pada API Key Binance dan aktifkan **IP Whitelist** khusus IP VPS produksi Anda.
- **Perdagangan aset kripto memiliki risiko finansial tinggi.** Selalu uji konfigurasi, strategi, dan proteksi Anda di **Binance Spot Testnet** terlebih dahulu sebelum menggunakan dana riil di Mainnet.
