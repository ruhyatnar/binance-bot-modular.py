# Dokumentasi Progres & Draft Lanjutan Roadmap (Tahap 1–6)

Dokumen ini menjadi acuan tunggal (*single source of truth*) untuk status implementasi saat ini serta cetak biru eksekusi **Tahap 3 hingga Tahap 6** pada proyek **Binance Modular Algorithmic Trading Bot — Full-Stack Suite (v3)**.

---

## 1. Keputusan Arsitektur yang Sudah Disepakati (Terkunci)

Seluruh pengembangan tahap berikutnya **wajib** mempertahankan prinsip berikut:

1. **Opsi A — Hybrid Transport (Pertahankan UNICORN):**
   - Dependensi `unicorn-binance-websocket-api`, `unicorn-binance-local-depth-cache`, dan `picows` pada stack Python **tetap dipertahankan** sebagai jalur utama.
   - Autentikasi WS-API v3 **Ed25519 (`session.logon`)** bersifat *sidecar opsional* melalui `exchange.ws_api_auth_mode: "HMAC" | "ED25519"` (`core/ws_api_ed25519.py` dan `src/engine/ed25519Auth.ts`).
2. **Dual-Stack Parity (Node.js/React ↔ Python Bare-Metal):**
   - Setiap fitur finansial, guardrail risiko, validasi konfigurasi, dan endpoint operasional harus hadir secara setara di kedua stack (`src/` + `server.ts` dan `binance_custom_bot/`).
3. **Zero `scipy` di Python:**
   - Kalkulasi statistik (korelasi Pearson, Z-Score volume, indikator) tetap menggunakan `math` bawaan Python agar instalasi VPS/Docker ringan dan cepat.
4. **Kebijakan Keluar Tunggal (*Single Source of Truth*):**
   - Logika exit live dan backtester harus selalu melewati `src/engine/tradePolicy.ts` (TS) dan `binance_custom_bot/core/trade_policy.py` (Python) agar bebas *live vs backtest drift*.
5. **Disiplin Keamanan & Verifikasi:**
   - Rahasia tidak pernah di-commit ke Git (dijaga oleh `.githooks/pre-commit`), validasi ketat sisi klien & server, dan setiap tahap ditutup dengan unit test TS + Python, `py_compile`, `npm run lint`, `npm run build`, serta verifikasi UI di browser.

---

## 2. Status Progres Saat Ini

| Tahap | Fokus Utama | Status | Ringkasan Verifikasi |
|---|---|---|---|
| **Tahap 1** | Go-Live Safety & Data Integrity | **SELESAI** | 51/51 TS test, 22/22 Python test, UI terverifikasi |
| **Tahap 2** | Exchange Layer, Anti-Drift Exit Policy & Screening | **SELESAI** | 61/61 TS test, 31/31 Python test, `tsc --noEmit` & build hijau, UI terverifikasi |
| **Tahap 3** | UI Observability & Automated UI Smoke | **SIAP DIKERJAKAN** | Lihat Bagian 4 |
| **Tahap 4** | Soak Testing, Operational Tooling & Capital Roadmap | **TERENCANA** | Lihat Bagian 5 |
| **Tahap 5** | Advanced Live Tuning, VPS Sync & Symbol Detail Modal | **TERENCANA** | Lihat Bagian 6 |
| **Tahap 6** | Ekspansi USDⓈ-M Futures (Long & Short) | **TERENCANA** | Lihat Bagian 7 |

---

## 3. Dokumentasi Implementasi yang Sudah Selesai

### 3.1 Tahap 1 — Go-Live Safety & Data Integrity
- **Trade Stats Rollup (Anti Inflasi Grid TP):**
  - `src/engine/tradeStats.ts` & `binance_custom_bot/core/trade_stats.py`
  - Menggabungkan *partial leg* Multi-Step Grid Take-Profit (`trade_group_id`) menjadi **1 transaksi logis tertutup** pada metrik Win Rate, Profit Factor, dan Expectancy; menolak partial leg yang masih berjalan.
- **Pre-Flight Probes (4-Tahap Sebelum Live):**
  - `src/engine/preflight.ts`, `src/components/PreFlightProbesPanel.tsx`, serta helper Python pada `core/ops_readiness.py` & `core/validation.py`.
  - Mencakup: (1) HMAC self-test & sinkronisasi jam server Binance (`clockOffsetMs`), (2) Live signed credential & permission probe, (3) Order dry-run 4 leg (`LOT_SIZE`, `PRICE_FILTER`, `NOTIONAL`, semantic `clientOrderId`), (4) Config drift & redaksi rahasia.
- **Isolasi Lock & Deployment Safety:**
  - `binance_custom_bot/core/instance_lock.py` (isolasi lock berbasis mode eksekusi agar Paper/Testnet/Mainnet tidak saling bentrok).
  - `binance_custom_bot/deploy/ecosystem.config.cjs` (dukungan PM2 alternatif selain `systemd`).
  - `.githooks/pre-commit` & `scripts/install-hooks.sh` (mencegah commit kredensial/secret tidak sengaja).
- **Unit Test:** `src/engine/tahap1.test.ts` & `binance_custom_bot/tests/test_tahap1.py`.

### 3.2 Tahap 2 — Exchange Layer, Anti-Drift Exit Policy & Screening
- **Unified Anti-Drift Exit Policy (`TradePolicy`):**
  - `src/engine/tradePolicy.ts` & `binance_custom_bot/core/trade_policy.py`
  - Dipakai langsung oleh Live Engine (`tradingEngine.ts`, `trailing_engine.py`, `main.py`) dan Historical Backtester (`backtester.ts`, `backtester.py`).
  - Fitur: **Breakeven Stop-Loss Lock** (`breakevenLockEnabled`, `breakevenTriggerPct`, `breakevenOffsetPct`), **Time-Stop** (`maxHoldMinutes`), **Post-Entry Wick Guard** (`computePostEntryWickRange`), serta fondasi **side-aware `LONG`/`SHORT`** untuk persiapan Tahap 6.
  - Migrasi SQLite `breakeven_locked` pada `active_positions` (`src/server/database.ts`) dan `open_positions` (`binance_custom_bot/core/database.py`).
- **WS-First BalanceCache & MiniTicker Fallback:**
  - `src/engine/balanceCache.ts` & `binance_custom_bot/core/balance_cache.py`
  - Membaca saldo USDT bebas dari memori lokal (zero API weight), diperbarui langsung oleh User Data Stream (`outboundAccountPosition`), delta optimistik saat fill, deteksi kedaluwarsa TTL, dan fallback REST otomatis bila stale.
  - `parseMiniTickerArray` / `parse_mini_ticker_array` mendukung payload WS `!miniTicker@arr` maupun REST `/api/v3/ticker/24hr`.
- **Optional Ed25519 WS-API v3 `session.logon` Sidecar (Opsi A):**
  - `src/engine/ed25519Auth.ts` (`node:crypto`) & `binance_custom_bot/core/ws_api_ed25519.py` (opsional `cryptography`).
  - Konfigurasi baru: `exchange.ws_api_auth_mode: "HMAC" | "ED25519"`, `exchange.ed25519_key_path`.
- **Market Screening (Regime, Volume Z-Score & Korelasi Portofolio):**
  - `src/engine/marketScreening.ts` & `binance_custom_bot/strategy/market_screening.py`
  - **Market Regime**: `TRENDING_UP`, `TRENDING_DOWN`, `HIGH_VOLATILITY`, `RANGING` (ADX-14 + EMA 9/21 + ATR%).
  - **Volume Z-Score**: deteksi lonjakan volume relatif terhadap jendela 20 bar terakhir (`>= 1.5σ`).
  - **Portfolio Correlation Guard**: korelasi Pearson log-return murni (`maxPortfolioCorrelation`, default `0.85`) untuk memblokir auto-entry pada pair yang berkorelasi sangat tinggi dengan posisi aktif.
- **Pembaruan UI React:**
  - `ScreenerTable.tsx`: kolom ringkas `Regime`, `Vol Z`, `Kor.` tanpa horizontal overflow di 1440px.
  - `OrdersRiskView.tsx`: indikator `BE Lock Aktif` pada posisi terbuka + 4 input tervalidasi (`Trigger Breakeven %`, `Offset Breakeven %`, `Time-Stop Max Hold`, `Batas Korelasi Portofolio r`) + checkbox `Breakeven Stop-Loss Lock`.
  - `BacktestAnalyticsView.tsx`: forwarding parameter TradePolicy live & ringkasan sinkronisasi inline.
  - `App.tsx`: menampilkan sumber `BalanceCache` pada KPI `Saldo Tersedia`.
- **Unit Test:** `src/engine/tahap2.test.ts` & `binance_custom_bot/tests/test_tahap2.py`.

---

## 4. Draft Detail Tahap 3 — UI Observability & Automated UI Smoke

### Tujuan
Memberikan visibilitas instan terhadap kesegaran data (*data freshness*), kesehatan subsistem engine secara real-time, transparansi alasan sinyal diterima/ditolak per pair, serta skrip smoke test UI otomatis.

### Ruang Lingkup & Daftar File

#### A. Pure Logic & Utilities (TS + Python Parity)
1. **`src/utils/freshness.ts`** *(baru)*:
   - `classifyFreshness(lastEventMs, nowMs, thresholds)` → mengembalikan status `'FRESH' | 'AGING' | 'STALE'`, usia dalam detik (`ageSec`), dan label singkat (`"2d lalu"`, `"Stale >30d"`).
   - `evaluateEngineHealth(snapshot, nowMs)` → mengagregasi status subsistem: WebSocket Market Feed, User Data Stream, BalanceCache TTL, API Weight Utilization, Circuit Breaker, dan SQLite Audit DB menjadi skor kesehatan (`HEALTHY | DEGRADED | CRITICAL`).
2. **`src/engine/signalInspector.ts`** *(baru)* & **`binance_custom_bot/strategy/signal_inspector.py`** *(baru)*:
   - Mengembalikan breakdown terstruktur per simbol untuk preset aktif (`VOLATILITY_BREAKOUT`, `EMA_MACD_TREND`, `BB_MEAN_REVERSION`):
     - Daftar syarat (*criteria checklist*): mis. `Momentum 5m >= +2.5%`, `RSI-14 <= 78`, `Spread <= 25 bps`, `Korelasi r < 0.85`, `Protection Guard Clear`, `Volume Z-Score`.
     - `scorePct` (`0–100%`), `verdict: 'READY' | 'WATCHING' | 'BLOCKED'`, dan `blockingReasons: string[]`.
   - Disertakan dalam snapshot `GET /api/v1/status` & payload WebSocket (both Node.js `tradingEngine.ts` dan Python `main.py` / `server/app.py`).

#### B. Komponen UI React (`src/components/`) & Parity WebUI Python (`binance_custom_bot/webui/`)
1. **`src/components/SyncClock.tsx`** *(baru)*:
   - Tampil ringkas di header konsol: jam server tersinkron (UTC/WIB), `clockOffsetMs` vs Binance, dan indikator status kesegaran snapshot (`FRESH` hijau / `AGING` amber / `STALE` merah).
2. **`src/components/EngineHealthCard.tsx`** *(baru)*:
   - Panel kesehatan ringkas di tab `Terminal Trading` atau bagian atas `Pesanan & Risiko` menampilkan status 5 subsistem (Market WS, User Stream, BalanceCache hit/fallback, API Weight %, Reconciliation) dengan layout flat non-berisik.
3. **`src/components/SignalInspectorPanel.tsx`** *(baru)*:
   - Panel terintegrasi untuk pair yang sedang dipilih (`selectedSymbol`) di `Terminal Trading`: menampilkan skor kesiapan sinyal (`0–100%`) serta checklist lolos/gagal setiap filter strategi dan guardrail.
4. **Python WebUI (`binance_custom_bot/webui/index.html` & `js/app.js`)**:
   - Tambahkan strip `SyncClock` + kartu ringkas `EngineHealth` + ringkasan `SignalInspector` dari payload `/api/v1/status` dan `/ws/stream`.

#### C. Automated UI Smoke Script & Unit Tests
1. **`scripts/ui_smoke.mjs`** *(baru)*:
   - Skrip smoke test ringan yang memeriksa endpoint kritis (`/api/v1/health`, `/api/v1/status`, `/metrics`, `/api/v1/backtest`), validasi struktur JSON Tahap 1–3, dan status HTML halaman utama tanpa memerlukan kredensial Binance live.
2. **Unit Tests:**
   - `src/engine/tahap3.test.ts` (menguji `freshness.ts`, `evaluateEngineHealth`, `signalInspector.ts`).
   - `binance_custom_bot/tests/test_tahap3.py` (menguji `strategy/signal_inspector.py` & payload status kesehatan).

### Kriteria Selesai (Acceptance Criteria Tahap 3)
- `SyncClock` menampilkan status `FRESH` saat stream aktif dan berubah `STALE` jika tidak ada update melewati ambang.
- Memilih pair berbeda di `ScreenerTable` langsung memperbarui checklist di `SignalInspectorPanel`.
- `EngineHealthCard` menampilkan status BalanceCache, API Weight, dan status feed tanpa overlap di viewport 1440×900.
- `node scripts/ui_smoke.mjs`, seluruh unit test TS + Python, `npm run lint`, dan `npm run build` lulus 100%.

---

## 5. Draft Detail Tahap 4 — Soak Testing, Operational Tooling & Capital Roadmap

### Tujuan
Memastikan bot tahan berjalan nonstop berjam-jam/berhari-hari tanpa kebocoran memori atau *order drift*, menambahkan notifikasi Discord sebagai jalur alert sekunder, dan menyediakan panduan bertahap (*Capital Scaling Roadmap*) menuju dana live.

### Ruang Lingkup & Daftar File

#### A. Soak Test Harness & Watchdog (Python + Node)
1. **`binance_custom_bot/deploy/soak_run.sh`** *(baru)*:
   - Menjalankan bot dalam mode Paper atau Testnet selama durasi terukur (mis. `--duration-hours 24 --mode testnet`), mencatat sampel metrik berkala (`/api/v1/health`, RSS memory, jumlah FD, WS reconnect count, active positions) ke file JSONL di `data/soak_logs/`.
2. **`binance_custom_bot/core/soak_watchdog.py`** *(baru)*:
   - Memantau file heartbeat/endpoint `/api/v1/health`, mendeteksi *memory leak* (kenaikan RSS linear melebihi ambang), *event loop freeze*, atau lonjakan reconnect, lalu memicu alert Telegram/Discord jika melewati ambang.
3. **`scripts/soak_report.py`** *(baru)*:
   - Membaca log JSONL soak test dan menghasilkan ringkasan Markdown/JSON: uptime %, peak RSS MB, total WS reconnects, orphan order pruned, net PnL, dan verdict `PASS | WARN | FAIL`.

#### B. Discord Webhook Notifier (Dual-Stack Parity)
1. **`src/server/discordNotifier.ts`** *(baru)* & **`binance_custom_bot/server/discord_notifier.py`** *(baru)*:
   - Mengirim embed ringkas untuk event penting (Trade Fill, Breakeven Lock, Circuit Breaker, Panic Exit, Soak Watchdog Alert) dengan memanfaatkan `AlertThrottler` yang sudah ada agar tidak terkena rate-limit Discord.
   - Redaksi otomatis URL webhook Discord di seluruh log & response API.
   - Konfigurasi opsional di `.env.example` (`DISCORD_WEBHOOK_URL`) dan `config/creds.yaml.example` (`discord.enabled`, `discord.webhook_url`).

#### C. Capital Scaling Roadmap Tracker
1. **`src/engine/capitalRoadmap.ts`** *(baru)* & **`binance_custom_bot/core/capital_roadmap.py`** *(baru)*:
   - Mendefinisikan 4 gerbang kelayakan (*gates*) otomatis berdasarkan data SQLite + audit kesiapan + hasil soak test:
     - **Stage 0 (Paper Validation):** min 10 trade logis, 0 drift rekonsiliasi, Pre-Flight PASS.
     - **Stage 1 (Testnet Soak 24h):** soak report PASS, clock offset < 500ms, order dry-run PASS.
     - **Stage 2 (Micro Live Capital):** batas alokasi ≤ $25–$50/order, max daily loss ketat, drawdown terjaga.
     - **Stage 3 (Scaled Production):** profit factor >= 1.2, win rate stabil, backup SQLite terverifikasi.
2. **UI Panel di `OrdersRiskView.tsx` / `BacktestAnalyticsView.tsx`**:
   - Kartu progres 4 tahap *Capital Roadmap* dengan indikator checklist otomatis (read-only berbasis data riil engine).
3. **Unit Tests:** `src/engine/tahap4.test.ts` & `binance_custom_bot/tests/test_tahap4.py`.

---

## 6. Draft Detail Tahap 5 — Advanced Live Tuning, VPS Sync & Symbol Detail Modal

### Tujuan
Mempercepat iterasi parameter operator tanpa harus mengedit YAML/JSON manual di VPS, mempermudah inspeksi mendalam per-pair, dan menyediakan alur sinkronisasi konfigurasi yang aman antara Web Console dan VPS bare-metal.

### Ruang Lingkup & Daftar File

#### A. Live Tuning Control Bar
1. **`src/engine/tuningProfiles.ts`** *(baru)* & **`binance_custom_bot/core/tuning_profiles.py`** *(baru)*:
   - Profil tuning cepat tervalidasi (*Conservative*, *Balanced*, *Aggressive*) yang menghitung patch konfigurasi aman (gain threshold, TP/TSL, Breakeven Trigger/Offset, max spread, max concurrent positions) dan selalu melewati `validateBotConfig` / `validate_config`.
2. **`src/components/TuningControlBar.tsx`** *(baru)*:
   - Bar ringkas di tab `Pesanan & Risiko` untuk memilih profil cepat, mengatur preset strategi, serta pratinjau diff parameter sebelum menerapkan (butuh sesi operator terbuka).

#### B. VPS Sync Modal (Safe Export / Diff — Tanpa Kebocoran Rahasia)
1. **`src/engine/vpsSync.ts`** *(baru)*:
   - Menghasilkan YAML `config.yaml` tervalidasi dari `BotConfig` aktif di Web Console, lengkap dengan diff terhadap `binance_custom_bot/config/config.yaml` saat ini dan perintah `scp`/`systemctl reload` siap salin.
   - **Wajib redaksi:** tidak pernah menyertakan API Key, Secret, JWT, Passcode, atau Token Telegram/Discord ke dalam file ekspor.
2. **`src/components/VpsSyncModal.tsx`** *(baru)*:
   - Modal terakses dari tab `Paket Python VPS` atau `Pesanan & Risiko`: menampilkan diff YAML side-by-side, tombol unduh `config.yaml`, dan checklist reload VPS aman.

#### C. Symbol Detail Modal
1. **`src/components/SymbolDetailModal.tsx`** *(baru)*:
   - Dibuka dari baris `ScreenerTable` (ikon/aksi detail pada pair): menampilkan:
     - Ringkasan indikator lengkap (RSI, EMA9/21, MACD, ADX, ATR%, BB, Vol Z-Score, Market Regime).
     - Matriks korelasi Pearson pair tersebut terhadap seluruh pair lain yang aktif.
     - Editor cepat *Per-Symbol Override* (`symbolOverrides[symbol]`).
     - Daftar 10 transaksi terakhir khusus pair tersebut dari SQLite.
2. **Unit Tests:** `src/engine/tahap5.test.ts` & `binance_custom_bot/tests/test_tahap5.py`.

---

## 7. Draft Detail Tahap 6 — Ekspansi USDⓈ-M Futures (Long & Short)

### Tujuan
Memperluas arsitektur bot agar mendukung perdagangan **Binance USDⓈ-M Futures (`LONG` & `SHORT`)** secara paralel dengan mode **Spot**, tanpa merusak alur Spot yang sudah stabil.

### Ruang Lingkup & Daftar File

#### A. Isolasi Market & Konfigurasi
- Tambah field `marketType: 'SPOT' | 'FUTURES'` (`exchange.market_type` di YAML) dan blok konfigurasi `futures`:
  - `leverage` (default `2`, maks keras tervalidasi mis. `10` untuk guardrail keamanan).
  - `marginType`: `'ISOLATED'` (wajib default `ISOLATED`, tidak pernah `CROSSED` secara default).
  - `positionMode`: `'ONE_WAY' | 'HEDGE'`.
  - `maxFundingRatePct`: filter menolak entry jika funding rate merugikan melampaui ambang.
  - `minLiquidationBufferPct`: jarak minimum harga masuk ke estimasi harga likuidasi.
  - `allowShort`: boolean untuk mengaktifkan sinyal `SHORT`.
- Isolasi penuh file SQLite & instance lock per `(marketType, executionMode)`, mis. `bot_audit_futures_testnet.db` & `.lock_futures_testnet`.

#### B. Exchange Client USDⓈ-M Futures (Dual-Stack)
1. **Node.js (`src/server/binanceFuturesClient.ts`)**:
   - Endpoint REST: `https://fapi.binance.com` (Testnet: `https://testnet.binancefuture.com`).
   - Endpoint WS Market: `wss://fstream.binance.com` (Testnet: `wss://stream.binancefuture.com`).
   - Metode inti: `setLeverage`, `setMarginType`, `getPositionRisk`, `getFundingRate`, `getMarkPrice`, `placeFuturesOrder` (mendukung `side: BUY/SELL`, `positionSide`, `reduceOnly: true` untuk semua order exit/SL/TP).
2. **Python (`binance_custom_bot/core/futures_client.py` + adaptasi `ws_client.py` / `user_stream.py`)**:
   - Tetap mempertahankan UNICORN (`exchange="binance.com-futures"` / `"binance.com-futures-testnet"`) sesuai **Opsi A**.
   - Parsing event `ACCOUNT_UPDATE` dan `ORDER_TRADE_UPDATE` dari Futures User Data Stream.

#### C. Strategi, Exit Policy & Risk Guardrails Dua Arah (Long & Short)
1. **Pure Logic (`src/engine/futuresLogic.ts` & `binance_custom_bot/core/futures_logic.py`)**:
   - Kalkulasi margin awal, estimasi *Liquidation Price* (`ISOLATED`), *Unrealized PnL* berbasis Mark Price untuk `LONG` & `SHORT`, serta evaluasi `minLiquidationBufferPct` & `maxFundingRatePct`.
   - Sinyal entry dua arah (`evaluateDirectionalSignal`):
     - `LONG` pada breakout bullish / EMA9 > EMA21 + ADX / BB lower rebound.
     - `SHORT` pada breakdown bearish / EMA9 < EMA21 + ADX / BB upper rejection (hanya jika `marketType === 'FUTURES'` dan `allowShort === true`).
   - Exit policy langsung memakai `evaluatePositionExitPolicy` (`tradePolicy.ts` / `trade_policy.py`) yang **sudah siap `side: 'LONG' | 'SHORT'`** sejak Tahap 2 (Breakeven Lock, Trailing Stop, Time-Stop, Wick Guard).
   - Backtester (`backtester.ts` & `backtester.py`) mendukung simulasi `LONG` + `SHORT`, leverage, dan estimasi funding fee.

#### D. Pembaruan UI React & Telegram RPC
- Selector mode pasar `SPOT` / `USDⓈ-M FUTURES` di header/konfigurasi.
- Kolom arah posisi (`LONG` hijau / `SHORT` merah), leverage (`2x ISOLATED`), Mark Price, Est. Liquidation Price, dan Funding Rate di `OrdersRiskView.tsx` & `ScreenerTable.tsx`.
- Perintah Telegram tambahan: `/positions` (menampilkan arah Long/Short & jarak likuidasi), `/funding`, dan proteksi `/panic` menggunakan `reduceOnly=true` pada Futures agar tidak pernah membuka posisi terbalik secara tidak sengaja.
- **Unit Tests:** `src/engine/tahap6.test.ts` & `binance_custom_bot/tests/test_tahap6.py`.

---

## 8. Perintah Verifikasi Standar (Setiap Selesai 1 Tahap)

Jalankan seluruh rangkaian perintah ini sebelum menyatakan sebuah tahap selesai:

```bash
# 1. Unit Test TypeScript (semua modul engine & utils)
npx --yes tsx --test src/engine/*.test.ts src/utils/sparkline.test.ts

# 2. Typecheck & Production Build Web Console
npm run lint
npm run build

# 3. Syntax Check & Unit Test Python Bare-Metal
python3 -m py_compile binance_custom_bot/main.py binance_custom_bot/core/*.py binance_custom_bot/strategy/*.py binance_custom_bot/server/*.py
python3 -m unittest discover -s binance_custom_bot/tests -p 'test_*.py' -v

# 4. (Mulai Tahap 3+) UI Smoke Test
node scripts/ui_smoke.mjs
```

---

## 9. Draft Prompt Siap Pakai untuk Melanjutkan Tahap Tersisa

Anda dapat menyalin langsung salah satu prompt berikut di sesi chat berikutnya untuk melanjutkan pengembangan tanpa kehilangan konteks:

### Draft A — Lanjut ke Tahap 3 (UI Observability)
> Baca `docs/ROADMAP_HANDOFF.md` bagian Tahap 3, lalu implementasikan **Tahap 3 (UI Observability & Automated UI Smoke)** secara penuh pada kedua stack (Node.js/React dan Python bare-metal) dengan tetap mematuhi Opsi A (pertahankan UNICORN), lengkap dengan `freshness.ts`, `SyncClock`, `EngineHealthCard`, `SignalInspectorPanel` + `signal_inspector.py`, update WebUI Python, `scripts/ui_smoke.mjs`, unit test TS & Python, serta verifikasi build, lint, dan tampilan browser.

### Draft B — Lanjut ke Tahap 4 (Soak Test & Operational Tooling)
> Baca `docs/ROADMAP_HANDOFF.md` bagian Tahap 4, lalu implementasikan **Tahap 4 (Soak Testing, Discord Webhook Notifier & Capital Scaling Roadmap)** secara penuh pada kedua stack (Node.js/React dan Python bare-metal), termasuk `soak_run.sh`, `soak_watchdog.py`, `scripts/soak_report.py`, `discordNotifier` dual-stack dengan redaksi URL & throttling, tracker `CapitalRoadmap` beserta UI-nya, unit test TS & Python, serta verifikasi lengkap.

### Draft C — Lanjut ke Tahap 5 (Advanced Live Tuning & VPS Sync)
> Baca `docs/ROADMAP_HANDOFF.md` bagian Tahap 5, lalu implementasikan **Tahap 5 (Advanced Live Tuning, VPS Sync Modal & Symbol Detail Modal)** secara penuh pada kedua stack (Node.js/React dan Python bare-metal), termasuk `tuningProfiles`, `TuningControlBar`, `VpsSyncModal` (redaksi rahasia wajib), `SymbolDetailModal` dengan matriks korelasi & quick per-symbol override, unit test TS & Python, serta verifikasi browser.

### Draft D — Lanjut ke Tahap 6 (USDⓈ-M Futures Long & Short)
> Baca `docs/ROADMAP_HANDOFF.md` bagian Tahap 6, lalu implementasikan **Tahap 6 (Ekspansi USDⓈ-M Futures Long & Short)** secara penuh pada kedua stack (Node.js/React dan Python bare-metal dengan tetap mempertahankan UNICORN sesuai Opsi A), termasuk isolasi DB/lock per marketType+mode, `futuresClient` (`ISOLATED` margin, `reduceOnly=true`, Mark Price, Liquidation Buffer, Funding Rate filter), strategi dua arah + backtester Long/Short yang terhubung ke `TradePolicy`, pembaruan UI & Telegram RPC, unit test TS & Python, serta verifikasi penuh.
