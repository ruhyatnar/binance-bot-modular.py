# Go-Live Operational Checklist — Binance Modular Bot (v3)

Checklist wajib sebelum memindahkan bot dari **Paper / Spot Testnet** ke **Binance Mainnet** dengan dana riil.

---

## 1. Keamanan Server, Waktu & Izin File
- [ ] **NTP Aktif (`-1021` Guard)**: Pastikan `chrony` berjalan dan jam sistem sinkron:
  ```bash
  sudo systemctl status chrony
  chronyc tracking
  ```
- [ ] **Izin File Rahasia Terkunci**: `creds.yaml` tidak boleh terbaca user lain dan tidak pernah masuk Git:
  ```bash
  chmod 600 config/creds.yaml
  ```
- [ ] **Loopback Bind**: Pastikan `server.host: "127.0.0.1"` dan `server.allow_remote_bind: false` di `config/config.yaml` (akses WebUI lewat SSH Tunnel atau Nginx TLS).
- [ ] **Izin API Key Binance**:
  - *Enable Spot & Margin Trading*: **AKTIF**
  - *Enable Withdrawals*: **NONAKTIF (Wajib)**
  - *IP Access Restriction*: **Whitelist khusus IP VPS produksi**

---

## 2. Verifikasi Pre-Flight (Tanpa Mengirim Order Sungguhan)
Jalankan keempat perintah berikut secara berurutan — **semuanya wajib exit code 0**:

```bash
# 1. Pastikan tidak ada config/template key drift
./venv/bin/python check_env_drift.py

# 2. Verifikasi kredensial, HMAC self-test, clock offset (-1021), dan signed GET /api/v3/account
./venv/bin/python live_signed_probe.py

# 3. Verifikasi order builder + kuantisasi LOT_SIZE/PRICE_FILTER/MIN_NOTIONAL (zero transmission)
./venv/bin/python order_dry_run_probe.py --symbol BTCUSDT --quote-usdt 25

# 4. Jalankan seluruh unit test offline
./venv/bin/python -m unittest discover -s tests -v
```

---

## 3. Guardrail Risiko & Modal Awal
- [ ] Uji minimal 24 jam di **Binance Spot Testnet** (`exchange.testnet: true`) terlebih dahulu.
- [ ] Saat pertama kali pindah ke Mainnet (`exchange.testnet: false`), mulai dengan alokasi kecil (`quote_order_usdt: 20`–`50` USDT) dan `max_concurrent_positions: 1`–`2`.
- [ ] Pastikan `trailing_stop_pct < take_profit_pct` dan `max_daily_loss_usdt` sesuai batas kerugian harian yang siap ditanggung.
- [ ] Aktifkan **Protection Guards** (`cooldown`, `stoploss_guard`, `max_drawdown`) serta **Telegram RPC** untuk kontrol darurat (`/status`, `/pause`, `/panic`).
- [ ] Buat snapshot backup SQLite awal melalui `/api/v1/ops/backup` atau `deploy/backup-sqlite.sh` dan pastikan audit `GET /api/v1/ops/readiness` berstatus **READY**.

---

## 4. Pengawasan Proses & Crash-Loop Limiter
- **Systemd (`deploy/binance-bot.service`)**: sudah dilengkapi `StartLimitBurst=5` dalam `StartLimitIntervalSec=300` agar error konfigurasi tidak memicu crash-loop tanpa henti dan membakar kuota API weight.
- **PM2 Alternatif (`deploy/ecosystem.config.cjs`)**: menggunakan `max_restarts: 5`, `min_uptime: '30s'`, `restart_delay: 3000`, dan `max_memory_restart: '2G'`.
- **Mode-Scoped Lock (`core/instance_lock.py`)**: mencegah dua instance `live` berjalan bersamaan di host yang sama (`flock`), namun tetap mengizinkan instance `testnet` / test berjalan terpisah.

---

## 5. Prosedur Rollback Darurat
1. Kirim `/pause` di Telegram RPC (atau klik **Jeda Engine** di WebUI) untuk menghentikan entry baru sambil tetap memantau posisi terbuka.
2. Jika perlu likuidasi segera: kirim `/panic` (membatalkan seluruh open limit orders dan menutup semua posisi aktif via Market Sell).
3. Kembalikan `exchange.testnet: true` di `config/config.yaml` dan restart layanan (`sudo systemctl restart binance-bot`).
