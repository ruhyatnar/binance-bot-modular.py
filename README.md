# Binance Modular Algorithmic Trading Bot (`binance-bot-modular.py`)

Bot trading algoritmik modular berbasis **Python** untuk pasar **Binance Spot**, dilengkapi dengan eksekusi real-time melalui WebSocket & REST API, manajemen risiko, *backtester*, *FastAPI gateway*, dan antarmuka kontrol.

> **Catatan:** Modul TypeScript/frontend pada root repositori telah dibersihkan. Seluruh pengembangan berfokus pada bot trading Python di dalam direktori `binance_custom_bot/`.

---

## 📁 Struktur Repositori

```text
.
├── binance_custom_bot/         # Paket utama bot trading Python
│   ├── main.py                 # Entry point utama bot & orkestrasi trading loop
│   ├── config/                 # Konfigurasi bot & template kredensial
│   │   ├── config.yaml
│   │   └── creds.yaml.example
│   ├── core/                   # Mesin inti eksekusi, proteksi, & state
│   │   ├── rest_client.py      # Klien REST Binance Spot
│   │   ├── ws_client.py        # Klien WebSocket market stream (UNICORN)
│   │   ├── ws_api_ed25519.py   # Klien WebSocket API dengan autentikasi Ed25519
│   │   ├── depth_manager.py    # Local orderbook depth cache
│   │   ├── user_stream.py      # User data stream & sinkronisasi order
│   │   ├── executor.py         # Eksekutor order & strategi eksekusi
│   │   ├── execution_strategies.py
│   │   ├── trailing_engine.py  # Trailing stop / take-profit engine
│   │   ├── protections.py      # Circuit breaker & proteksi risiko
│   │   ├── trade_policy.py     # Kebijakan trading & validasi aturan
│   │   ├── balance_cache.py    # Cache saldo akun
│   │   ├── database.py         # Penyimpanan & audit SQLite
│   │   ├── backtester.py       # Mesin simulasi & backtesting
│   │   ├── analytics.py        # Analitik performa & statistik trade
│   │   └── ...
│   ├── strategy/               # Modul strategi & pemindaian pasar
│   │   ├── indicators.py       # Indikator teknikal (pandas/numpy)
│   │   ├── market_screening.py # Penyaringan pasangan aset
│   │   └── scanner.py          # Market scanner
│   ├── server/                 # API Gateway & notifikasi
│   │   ├── app.py              # FastAPI server & WebSocket gateway
│   │   ├── auth.py             # Autentikasi JWT
│   │   └── telegram_rpc.py     # Kontrol & notifikasi via Telegram
│   ├── webui/                  # Aset Web UI bawaan bot
│   ├── deploy/                 # Skrip & konfigurasi deployment
│   ├── tests/                  # Automated test suite (pytest)
│   │   ├── test_core.py
│   │   ├── test_tahap1.py
│   │   └── test_tahap2.py
│   ├── requirements.txt        # Dependensi Python
│   ├── Dockerfile              # Container image bot
│   ├── docker-compose.yml      # Orkestrasi container
│   ├── install.sh              # Skrip instalasi
│   ├── uninstall.sh            # Skrip uninstalasi
│   └── GO_LIVE.md              # Panduan persiapan Go-Live
├── docs/
│   └── ROADMAP_HANDOFF.md      # Dokumentasi roadmap & handoff pengembangan
├── AGENTS.md                   # Aturan & konfigurasi multi-agent workspace
└── CLAUDE.md                   # Konfigurasi Claude Code
```

---

## 🚀 Memulai (Quickstart)

### 1. Instalasi Dependensi

Masuk ke direktori `binance_custom_bot/` dan pasang dependensi Python:

```bash
cd binance_custom_bot
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

Atau gunakan skrip instalasi yang tersedia:

```bash
cd binance_custom_bot
./install.sh
```

### 2. Konfigurasi Kredensial & Parameter

Salin template kredensial dan sesuaikan dengan API Key Binance Anda:

```bash
cp binance_custom_bot/config/creds.yaml.example binance_custom_bot/config/creds.yaml
```

Sesuaikan parameter strategi, batas risiko, dan konfigurasi server pada `binance_custom_bot/config/config.yaml`.

### 3. Menjalankan Bot

```bash
cd binance_custom_bot
python3 main.py
```

Untuk deployment menggunakan Docker:

```bash
cd binance_custom_bot
docker compose up -d --build
```

---

## 🧪 Pengujian (Testing)

Jalankan seluruh *unit test* menggunakan `pytest`:

```bash
cd binance_custom_bot
pytest tests/
```

---

## 📚 Dokumentasi Terkait

- **Panduan Go-Live:** [`binance_custom_bot/GO_LIVE.md`](binance_custom_bot/GO_LIVE.md)
- **Roadmap & Handoff:** [`docs/ROADMAP_HANDOFF.md`](docs/ROADMAP_HANDOFF.md)
- **Aturan Pengembangan Workspace:** [`AGENTS.md`](AGENTS.md)
