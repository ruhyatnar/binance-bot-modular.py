#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Binance Modular Trading Bot (Python) — Interactive & User-Friendly Installer
# Mendukung Mode Lokal (venv user-space) & Produksi Bare-Metal (systemd /opt)
# ==============================================================================

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Warna ANSI (otomatis nonaktif jika bukan terminal interaktif)
if [ -t 1 ]; then
  C_RESET='\033[0m'
  C_BOLD='\033[1m'
  C_DIM='\033[2m'
  C_RED='\033[0;31m'
  C_GREEN='\033[0;32m'
  C_YELLOW='\033[1;33m'
  C_BLUE='\033[0;34m'
  C_CYAN='\033[0;36m'
else
  C_RESET=''; C_BOLD=''; C_DIM=''; C_RED=''; C_GREEN=''; C_YELLOW=''; C_BLUE=''; C_CYAN=''
fi

info()    { echo -e "${C_CYAN}[INFO]${C_RESET} $*"; }
ok()      { echo -e "${C_GREEN}[OK]${C_RESET} $*"; }
warn()    { echo -e "${C_YELLOW}[WARN]${C_RESET} $*"; }
err()     { echo -e "${C_RED}[ERROR]${C_RESET} $*" >&2; }
step()    { echo -e "\n${C_BOLD}${C_BLUE}==> $*${C_RESET}"; }

print_banner() {
  echo -e "${C_CYAN}${C_BOLD}"
  cat <<'EOF'
  ____  _                              ____        _     ___           _        _ _
 | __ )(_)_ __   __ _ _ __   ___ ___  | __ )  ___ | |_  |_ _|_ __  ___| |_ __ _| | | ___ _ __
 |  _ \| | '_ \ / _` | '_ \ / __/ _ \ |  _ \ / _ \| __|  | || '_ \/ __| __/ _` | | |/ _ \ '__|
 | |_) | | | | | (_| | | | | (_|  __/ | |_) | (_) | |_   | || | | \__ \ || (_| | | |  __/ |
 |____/|_|_| |_|\__,_|_| |_|\___\___| |____/ \___/ \__| |___|_| |_|___/\__\__,_|_|_|\___|_|

        Binance Modular Algorithmic Trading Bot — Python Interactive Installer
EOF
  echo -e "${C_RESET}"
}

usage() {
  cat <<EOF
Penggunaan:
  bash install.sh [opsi]

Opsi:
  --local        Langsung pilih mode instalasi Lokal (venv di folder proyek)
  --bare-metal   Langsung pilih mode Produksi Bare-Metal (systemd di /opt/binance_bot)
  --uninstall    Jalankan skrip uninstall interaktif (uninstall.sh)
  -h, --help     Tampilkan bantuan ini
EOF
}

prompt_default() {
  local prompt_text="$1"
  local default_val="$2"
  local input_val=""
  read -r -p "$(echo -e "${C_BOLD}${prompt_text}${C_RESET} [${C_DIM}${default_val}${C_RESET}]: ")" input_val
  if [ -z "$input_val" ]; then
    echo "$default_val"
  else
    echo "$input_val"
  fi
}

prompt_secret() {
  local prompt_text="$1"
  local allow_empty="${2:-false}"
  local val=""
  while true; do
    read -r -s -p "$(echo -e "${C_BOLD}${prompt_text}${C_RESET}: ")" val
    echo ""
    if [ -n "$val" ] || [ "$allow_empty" = "true" ]; then
      echo "$val"
      return 0
    fi
    warn "Input tidak boleh kosong. Silakan coba lagi."
  done
}

prompt_yn() {
  local prompt_text="$1"
  local default_yn="${2:-y}"
  local hint="Y/n"
  [ "$default_yn" = "n" ] && hint="y/N"
  local ans=""
  read -r -p "$(echo -e "${C_BOLD}${prompt_text}${C_RESET} (${hint}): ")" ans
  ans="${ans:-$default_yn}"
  case "${ans,,}" in
    y|yes|ya) return 0 ;;
    *) return 1 ;;
  esac
}

require_sudo() {
  if [ "$(id -u)" -eq 0 ]; then
    SUDO=""
  elif command -v sudo >/dev/null 2>&1; then
    SUDO="sudo"
    $SUDO -v
  else
    err "Mode Bare-Metal membutuhkan hak akses root atau 'sudo'."
    exit 1
  fi
}

detect_python() {
  local py_cmd=""
  for cand in python3.12 python3.11 python3.10 python3; do
    if command -v "$cand" >/dev/null 2>&1; then
      if "$cand" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' 2>/dev/null; then
        py_cmd="$(command -v "$cand")"
        break
      fi
    fi
  done
  if [ -z "$py_cmd" ]; then
    err "Python 3.10 atau lebih baru tidak ditemukan. Pasang Python 3.10+ terlebih dahulu."
    exit 1
  fi
  echo "$py_cmd"
}

install_system_packages() {
  local need_chrony="${1:-false}"
  if command -v apt-get >/dev/null 2>&1; then
    info "Memasang dependensi sistem via apt (build-essential, python3-dev, python3-venv, sqlite3, curl)..."
    $SUDO apt-get update -qq
    local pkgs=(build-essential python3-dev python3-venv python3-pip curl git sqlite3 ca-certificates)
    [ "$need_chrony" = "true" ] && pkgs+=(chrony)
    $SUDO apt-get install -y "${pkgs[@]}"
    if [ "$need_chrony" = "true" ] && command -v systemctl >/dev/null 2>&1; then
      info "Mengaktifkan sinkronisasi waktu NTP chrony (penting untuk recvWindow Binance)..."
      $SUDO systemctl enable --now chrony || true
      $SUDO chronyc tracking || true
    fi
  elif command -v dnf >/dev/null 2>&1; then
    info "Memasang dependensi sistem via dnf..."
    local pkgs=(gcc gcc-c++ make python3-devel curl git sqlite ca-certificates)
    [ "$need_chrony" = "true" ] && pkgs+=(chrony)
    $SUDO dnf install -y "${pkgs[@]}"
    if [ "$need_chrony" = "true" ] && command -v systemctl >/dev/null 2>&1; then
      $SUDO systemctl enable --now chronyd || true
    fi
  elif command -v pacman >/dev/null 2>&1; then
    info "Memasang dependensi sistem via pacman..."
    local pkgs=(base-devel python curl git sqlite ca-certificates)
    [ "$need_chrony" = "true" ] && pkgs+=(chrony)
    $SUDO pacman -Sy --noconfirm --needed "${pkgs[@]}"
  else
    warn "Package manager tidak dikenali. Pastikan gcc/build-tools, python3-venv, dan NTP aktif secara manual."
  fi
}

# Parse argumen CLI opsional
INSTALL_MODE=""
for arg in "$@"; do
  case "$arg" in
    --local) INSTALL_MODE="local" ;;
    --bare-metal) INSTALL_MODE="bare-metal" ;;
    --uninstall)
      exec bash "$SCRIPT_DIR/uninstall.sh"
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      err "Argumen tidak dikenal: $arg"
      usage
      exit 1
      ;;
  esac
done

print_banner

if [ ! -f "$SCRIPT_DIR/main.py" ] || [ ! -f "$SCRIPT_DIR/requirements.txt" ]; then
  err "Jalankan skrip ini dari direktori binance_custom_bot/ (main.py atau requirements.txt tidak ditemukan)."
  exit 1
fi

# ------------------------------------------------------------------------------
# LANGKAH 1: PILIH MODE INSTALASI
# ------------------------------------------------------------------------------
step "[1/7] Pemilihan Mode Instalasi"
if [ -z "$INSTALL_MODE" ]; then
  echo "  1) Lokal / User-Space  — Virtualenv di direktori saat ini (cepat, cocok untuk testing/dev)"
  echo "  2) Produksi Bare-Metal — Systemd service + user non-root di /opt/binance_bot (rekomendasi VPS Linux)"
  echo ""
  choice="$(prompt_default "Pilih mode instalasi (1 atau 2)" "1")"
  case "$choice" in
    2|bare-metal|prod) INSTALL_MODE="bare-metal" ;;
    *) INSTALL_MODE="local" ;;
  esac
fi

if [ "$INSTALL_MODE" = "bare-metal" ]; then
  require_sudo
  APP_DIR="$(prompt_default "Direktori instalasi produksi" "/opt/binance_bot")"
  SVC_USER="$(prompt_default "User Linux non-root untuk service" "binancebot")"
  SQLITE_PATH="$APP_DIR/data/bot_audit.db"
  ok "Mode terpilih: Produksi Bare-Metal ($APP_DIR, user=$SVC_USER)"
else
  SUDO=""
  APP_DIR="$SCRIPT_DIR"
  SVC_USER="$(id -un)"
  SQLITE_PATH="$APP_DIR/data/bot_audit.db"
  ok "Mode terpilih: Lokal User-Space ($APP_DIR)"
fi

# ------------------------------------------------------------------------------
# LANGKAH 2: CEK PYTHON & DEPENDENSI SISTEM
# ------------------------------------------------------------------------------
step "[2/7] Pemeriksaan Python & Dependensi Sistem"
if [ "$INSTALL_MODE" = "bare-metal" ]; then
  if prompt_yn "Pasang dependensi sistem (build-essential, python3-dev, python3-venv, chrony NTP)?" "y"; then
    install_system_packages "true"
  fi
else
  if ! python3 -m venv --help >/dev/null 2>&1; then
    warn "Modul python3-venv belum tersedia di sistem Anda."
    if command -v sudo >/dev/null 2>&1 && prompt_yn "Pasang dependensi sistem (build-essential, python3-dev, python3-venv) via sudo?" "y"; then
      SUDO="sudo"
      install_system_packages "false"
      SUDO=""
    fi
  fi
fi

PYTHON_BIN="$(detect_python)"
ok "Python terdeteksi: $PYTHON_BIN ($("$PYTHON_BIN" --version 2>&1))"

# ------------------------------------------------------------------------------
# LANGKAH 3: WIZARD KONFIGURASI INTERAKTIF
# ------------------------------------------------------------------------------
step "[3/7] Wizard Konfigurasi Trading & Kredensial"

CONFIGURE_FILES="true"
if [ -f "$APP_DIR/config/creds.yaml" ] && [ -f "$APP_DIR/config/config.yaml" ]; then
  warn "File config/config.yaml dan config/creds.yaml sudah ada di $APP_DIR/config/."
  if ! prompt_yn "Apakah Anda ingin menimpa konfigurasi & kredensial melalui wizard?" "n"; then
    CONFIGURE_FILES="false"
    info "Mempertahankan konfigurasi yang sudah ada."
  fi
fi

if [ "$CONFIGURE_FILES" = "true" ]; then
  echo ""
  echo "  Pilih lingkungan eksekusi Binance:"
  echo "    1) TESTNET (Direkomendasikan — dana simulasi di testnet.binance.vision)"
  echo "    2) MAINNET (Dana riil — pastikan API Key tanpa izin Withdraw & IP ter-whitelist)"
  env_choice="$(prompt_default "Pilihan lingkungan (1 atau 2)" "1")"
  USE_TESTNET="true"
  if [ "$env_choice" = "2" ]; then
    warn "PERINGATAN: Anda memilih BINANCE MAINNET (DANA RIIL)!"
    if prompt_yn "Yakin ingin mengaktifkan MAINNET sekarang?" "n"; then
      USE_TESTNET="false"
    else
      info "Kembali ke mode aman: TESTNET."
      USE_TESTNET="true"
    fi
  fi

  echo ""
  info "Masukkan kredensial Binance Spot API (input rahasia disembunyikan):"
  BINANCE_API_KEY="$(prompt_default "Binance API Key (kosongkan untuk diisi nanti)" "")"
  if [ -n "$BINANCE_API_KEY" ]; then
    BINANCE_API_SECRET="$(prompt_secret "Binance API Secret" "false")"
  else
    BINANCE_API_KEY="YOUR_BINANCE_SPOT_API_KEY"
    BINANCE_API_SECRET="YOUR_BINANCE_SPOT_API_SECRET"
    warn "Placeholder API Key disimpan. Anda wajib mengisi config/creds.yaml sebelum menjalankan bot."
  fi

  echo ""
  info "Keamanan WebUI Operator Console:"
  JWT_SECRET="$("$PYTHON_BIN" -c 'import secrets; print(secrets.token_hex(32))')"
  ok "JWT Secret acak (64 karakter hex) otomatis dibuat."
  echo -e "${C_DIM}  Masukkan Operator Passcode (min. 10 karakter) atau tekan Enter untuk generate otomatis.${C_RESET}"
  OPERATOR_PASSCODE=""
  while true; do
    read -r -s -p "$(echo -e "${C_BOLD}Operator Passcode${C_RESET} [Enter = auto-generate]: ")" p1
    echo ""
    if [ -z "$p1" ]; then
      OPERATOR_PASSCODE="$("$PYTHON_BIN" -c 'import secrets; print(secrets.token_urlsafe(16))')"
      AUTO_GEN_PASSCODE="true"
      ok "Operator Passcode kuat otomatis dibuat (akan ditampilkan satu kali di ringkasan akhir)."
      break
    fi
    if [ "${#p1}" -lt 10 ]; then
      warn "Passcode minimal 10 karakter demi keamanan."
      continue
    fi
    read -r -s -p "$(echo -e "${C_BOLD}Ulangi Operator Passcode${C_RESET}: ")" p2
    echo ""
    if [ "$p1" != "$p2" ]; then
      warn "Passcode tidak cocok. Silakan ulangi."
      continue
    fi
    OPERATOR_PASSCODE="$p1"
    AUTO_GEN_PASSCODE="false"
    break
  done

  echo ""
  TG_ENABLED="false"
  TG_BOT_TOKEN=""
  TG_CHAT_ID=""
  if prompt_yn "Aktifkan Telegram RPC Bot (notifikasi & kontrol jarak jauh)?" "n"; then
    TG_ENABLED="true"
    TG_BOT_TOKEN="$(prompt_secret "Telegram Bot Token (dari @BotFather)" "false")"
    TG_CHAT_ID="$(prompt_default "Telegram Allowed Chat ID (angka)" "")"
  fi

  echo ""
  info "Parameter Strategi & Risiko Dasar:"
  PAIRS_CSV="$(prompt_default "Daftar pair trading (pisahkan koma)" "BTCUSDT,ETHUSDT,SOLUSDT,BNBUSDT,XRPUSDT")"
  echo "  Preset strategi: 1) VOLATILITY_BREAKOUT  2) EMA_MACD_TREND  3) BB_MEAN_REVERSION"
  preset_ch="$(prompt_default "Pilih preset strategi (1/2/3)" "1")"
  case "$preset_ch" in
    2) STRAT_PRESET="EMA_MACD_TREND" ;;
    3) STRAT_PRESET="BB_MEAN_REVERSION" ;;
    *) STRAT_PRESET="VOLATILITY_BREAKOUT" ;;
  esac
  QUOTE_USDT="$(prompt_default "Nominal order per entry (USDT)" "100.0")"
  TP_PCT="$(prompt_default "Target Take-Profit (%)" "4.5")"
  TSL_PCT="$(prompt_default "Trailing Stop-Loss (%)" "1.5")"
  MAX_DAILY_LOSS="$(prompt_default "Batas rugi harian Circuit Breaker (USDT)" "150.0")"
  WEB_PORT="$(prompt_default "Port lokal FastAPI WebUI (bind 127.0.0.1)" "8000")"
fi

# ------------------------------------------------------------------------------
# LANGKAH 4: SALIN FILE PROYEK & BUAT DIREKTORI DATA
# ------------------------------------------------------------------------------
step "[4/7] Menyiapkan Direktori Aplikasi & Hak Akses"
if [ "$INSTALL_MODE" = "bare-metal" ]; then
  id -u "$SVC_USER" >/dev/null 2>&1 || $SUDO useradd --system --create-home --shell /usr/sbin/nologin "$SVC_USER"
  $SUDO mkdir -p "$APP_DIR/data/backups" "$APP_DIR/config"
  if [ "$SCRIPT_DIR" != "$APP_DIR" ]; then
    info "Menyalin kode bot ke $APP_DIR ..."
    # Salin tanpa menimpa creds.yaml/data/venv yang sudah ada
    $SUDO tar -C "$SCRIPT_DIR" \
      --exclude='./venv' --exclude='./.venv' --exclude='./__pycache__' \
      --exclude='./data' --exclude='./config/creds.yaml' \
      -cf - . | $SUDO tar -C "$APP_DIR" -xf -
  fi
else
  mkdir -p "$APP_DIR/data/backups" "$APP_DIR/config"
fi
ok "Struktur direktori siap di $APP_DIR"

# ------------------------------------------------------------------------------
# LANGKAH 5: VIRTUAL ENVIRONMENT & INSTALL SEMUA DEPENDENSI TERBARU
# ------------------------------------------------------------------------------
step "[5/7] Membuat Virtual Environment & Memasang Paket Python Terbaru (Tanpa Pin Versi)"
VENV_DIR="$APP_DIR/venv"

if [ "$INSTALL_MODE" = "bare-metal" ]; then
  $SUDO chown -R "$SVC_USER:$SVC_USER" "$APP_DIR"
  if [ ! -d "$VENV_DIR" ]; then
    $SUDO -u "$SVC_USER" "$PYTHON_BIN" -m venv "$VENV_DIR"
  fi
  info "Upgrade pip, setuptools, wheel ke versi terbaru..."
  $SUDO -u "$SVC_USER" "$VENV_DIR/bin/pip" install --upgrade pip setuptools wheel
  info "Memasang seluruh dependensi dari requirements.txt (versi terbaru)..."
  $SUDO -u "$SVC_USER" "$VENV_DIR/bin/pip" install --upgrade -r "$APP_DIR/requirements.txt"
else
  if [ ! -d "$VENV_DIR" ]; then
    "$PYTHON_BIN" -m venv "$VENV_DIR"
  fi
  info "Upgrade pip, setuptools, wheel ke versi terbaru..."
  "$VENV_DIR/bin/pip" install --upgrade pip setuptools wheel
  info "Memasang seluruh dependensi dari requirements.txt (versi terbaru)..."
  "$VENV_DIR/bin/pip" install --upgrade -r "$APP_DIR/requirements.txt"
fi
ok "Seluruh dependensi Python versi terbaru berhasil dipasang!"

# ------------------------------------------------------------------------------
# LANGKAH 6: TULIS CONFIG.YAML & CREDS.YAML SECARA AMAN
# ------------------------------------------------------------------------------
step "[6/7] Menulis Konfigurasi & Mengunci Izin File Rahasia"
if [ "$CONFIGURE_FILES" = "true" ]; then
  # Gunakan PyYAML dari venv agar karakter khusus pada secret/passcode di-escape aman 100%
  write_configs_py='
import os, yaml

app_dir = os.environ["INST_APP_DIR"]
cfg_path = os.path.join(app_dir, "config", "config.yaml")
creds_path = os.path.join(app_dir, "config", "creds.yaml")

with open(cfg_path, "r", encoding="utf-8") as fh:
    cfg = yaml.safe_load(fh) or {}

pairs = [p.strip().upper() for p in os.environ["INST_PAIRS"].split(",") if p.strip()]
cfg.setdefault("exchange", {})
cfg["exchange"]["testnet"] = os.environ["INST_TESTNET"].lower() == "true"
cfg["exchange"]["pairs"] = pairs or ["BTCUSDT", "ETHUSDT", "SOLUSDT"]

cfg.setdefault("strategy", {})
cfg["strategy"]["preset"] = os.environ["INST_PRESET"]
cfg["strategy"]["quote_order_usdt"] = float(os.environ["INST_QUOTE_USDT"])
cfg["strategy"]["take_profit_pct"] = float(os.environ["INST_TP_PCT"])
cfg["strategy"]["trailing_stop_pct"] = float(os.environ["INST_TSL_PCT"])

cfg.setdefault("risk_guardrails", {})
cfg["risk_guardrails"]["max_daily_loss_usdt"] = float(os.environ["INST_MAX_DAILY_LOSS"])

cfg.setdefault("server", {})
cfg["server"]["host"] = "127.0.0.1"
cfg["server"]["allow_remote_bind"] = False
cfg["server"]["port"] = int(os.environ["INST_WEB_PORT"])

cfg.setdefault("database", {})
cfg["database"]["sqlite_path"] = os.environ["INST_SQLITE_PATH"]

with open(cfg_path, "w", encoding="utf-8") as fh:
    yaml.safe_dump(cfg, fh, sort_keys=False, allow_unicode=True)

creds = {
    "binance": {
        "api_key": os.environ["INST_API_KEY"],
        "api_secret": os.environ["INST_API_SECRET"],
    },
    "security": {
        "jwt_secret": os.environ["INST_JWT_SECRET"],
        "operator_passcode": os.environ["INST_PASSCODE"],
    },
    "telegram": {
        "enabled": os.environ["INST_TG_ENABLED"].lower() == "true",
        "bot_token": os.environ["INST_TG_TOKEN"],
        "allowed_chat_id": os.environ["INST_TG_CHAT_ID"],
    },
}
with open(creds_path, "w", encoding="utf-8") as fh:
    yaml.safe_dump(creds, fh, sort_keys=False, allow_unicode=True)
'

  INST_APP_DIR="$APP_DIR" \
  INST_PAIRS="$PAIRS_CSV" \
  INST_TESTNET="$USE_TESTNET" \
  INST_PRESET="$STRAT_PRESET" \
  INST_QUOTE_USDT="$QUOTE_USDT" \
  INST_TP_PCT="$TP_PCT" \
  INST_TSL_PCT="$TSL_PCT" \
  INST_MAX_DAILY_LOSS="$MAX_DAILY_LOSS" \
  INST_WEB_PORT="$WEB_PORT" \
  INST_SQLITE_PATH="$SQLITE_PATH" \
  INST_API_KEY="$BINANCE_API_KEY" \
  INST_API_SECRET="$BINANCE_API_SECRET" \
  INST_JWT_SECRET="$JWT_SECRET" \
  INST_PASSCODE="$OPERATOR_PASSCODE" \
  INST_TG_ENABLED="$TG_ENABLED" \
  INST_TG_TOKEN="$TG_BOT_TOKEN" \
  INST_TG_CHAT_ID="$TG_CHAT_ID" \
  "$VENV_DIR/bin/python" -c "$write_configs_py"

  if [ "$INSTALL_MODE" = "bare-metal" ]; then
    $SUDO chown "$SVC_USER:$SVC_USER" "$APP_DIR/config/config.yaml" "$APP_DIR/config/creds.yaml"
    $SUDO chmod 600 "$APP_DIR/config/creds.yaml"
    $SUDO chmod 640 "$APP_DIR/config/config.yaml"
  else
    chmod 600 "$APP_DIR/config/creds.yaml"
    chmod 640 "$APP_DIR/config/config.yaml"
  fi
  ok "config/config.yaml & config/creds.yaml berhasil dibuat (izin creds.yaml dikunci 600)."
fi

# ------------------------------------------------------------------------------
# LANGKAH 7: VERIFIKASI OTOMATIS, SYSTEMD / LAUNCHER & RINGKASAN
# ------------------------------------------------------------------------------
step "[7/7] Verifikasi Instalasi, Unit Test & Layanan"

info "Menjalankan validasi sintaks Python & unit test inti..."
"$VENV_DIR/bin/python" -m py_compile \
  "$APP_DIR/main.py" "$APP_DIR"/core/*.py "$APP_DIR"/server/*.py "$APP_DIR"/strategy/*.py "$APP_DIR"/tests/*.py
"$VENV_DIR/bin/python" -m unittest discover -s "$APP_DIR/tests" -v
ok "Seluruh unit test Python lulus!"

info "Memvalidasi config.yaml & kebijakan keamanan startup..."
"$VENV_DIR/bin/python" -c "
import sys, yaml
sys.path.insert(0, '$APP_DIR')
from core.validation import validate_config, validate_non_loopback_bind
with open('$APP_DIR/config/config.yaml', encoding='utf-8') as f:
    cfg = yaml.safe_load(f) or {}
with open('$APP_DIR/config/creds.yaml', encoding='utf-8') as f:
    creds = yaml.safe_load(f) or {}
issues = validate_config(cfg) + validate_non_loopback_bind(
    host=str(cfg.get('server', {}).get('host', '127.0.0.1')),
    allow_remote_bind=bool(cfg.get('server', {}).get('allow_remote_bind', False)),
    operator_passcode=str(creds.get('security', {}).get('operator_passcode', '')),
)
if issues:
    for i in issues:
        print('  [VALIDASI GAGAL]', i['field'], ':', i['message'])
    sys.exit(1)
print('Konfigurasi valid 100%.')
"
ok "Validasi konfigurasi startup berhasil."

if prompt_yn "Lakukan tes koneksi langsung ke server waktu Binance & autentikasi API sekarang?" "y"; then
  "$VENV_DIR/bin/python" -c "
import hashlib, hmac, json, time, urllib.parse, urllib.request, yaml
with open('$APP_DIR/config/config.yaml', encoding='utf-8') as f:
    cfg = yaml.safe_load(f) or {}
with open('$APP_DIR/config/creds.yaml', encoding='utf-8') as f:
    creds = yaml.safe_load(f) or {}
testnet = bool(cfg.get('exchange', {}).get('testnet', True))
base = 'https://testnet.binance.vision' if testnet else 'https://api.binance.com'
with urllib.request.urlopen(f'{base}/api/v3/time', timeout=8) as r:
    st = json.loads(r.read().decode())['serverTime']
skew = int(time.time() * 1000) - int(st)
print(f'Koneksi publik ({(\"Testnet\" if testnet else \"Mainnet\")}) OK | Clock skew: {skew} ms')
key = str(creds.get('binance', {}).get('api_key', ''))
sec = str(creds.get('binance', {}).get('api_secret', ''))
if key and not key.startswith('YOUR_'):
    qs = f'recvWindow=5000&timestamp={int(time.time() * 1000)}'
    sig = hmac.new(sec.encode(), qs.encode(), hashlib.sha256).hexdigest()
    req = urllib.request.Request(f'{base}/api/v3/account?{qs}&signature={sig}', headers={'X-MBX-APIKEY': key})
    with urllib.request.urlopen(req, timeout=8) as r:
        acct = json.loads(r.read().decode())
        usdt = next((float(b['free']) for b in acct.get('balances', []) if b.get('asset') == 'USDT'), 0.0)
        print(f'Autentikasi API OK | canTrade={acct.get(\"canTrade\")} | Saldo USDT bebas: {usdt:.2f}')
else:
    print('Lewati tes autentikasi (API Key masih placeholder).')
" || warn "Tes koneksi gagal — periksa jaringan/API Key Anda di $APP_DIR/config/creds.yaml."
fi

if [ "$INSTALL_MODE" = "bare-metal" ]; then
  info "Memasang unit systemd (/etc/systemd/system/binance-bot.service)..."
  $SUDO tee /etc/systemd/system/binance-bot.service >/dev/null <<EOF
[Unit]
Description=Binance Modular Full-Stack Trading Bot Service (Bare-Metal v3)
After=network-online.target chrony.service
Wants=network-online.target chrony.service

[Service]
Type=simple
User=${SVC_USER}
Group=${SVC_USER}
WorkingDirectory=${APP_DIR}
ExecStart=${APP_DIR}/venv/bin/python main.py
Restart=always
RestartSec=5
LimitNOFILE=65535
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ReadWritePaths=${APP_DIR}/data
Environment=PYTHONUNBUFFERED=1
Environment=ENVIRONMENT=production

[Install]
WantedBy=multi-user.target
EOF
  $SUDO systemctl daemon-reload
  $SUDO systemctl enable binance-bot
  ok "Service systemd binance-bot terdaftar & enabled."
  if prompt_yn "Jalankan service binance-bot sekarang?" "y"; then
    $SUDO systemctl restart binance-bot
    sleep 2
    $SUDO systemctl --no-pager status binance-bot || true
  fi
else
  # Buat skrip peluncur praktis untuk mode lokal
  cat > "$APP_DIR/run_bot.sh" <<EOF
#!/usr/bin/env bash
set -euo pipefail
cd "$APP_DIR"
exec "$VENV_DIR/bin/python" main.py
EOF
  chmod +x "$APP_DIR/run_bot.sh"
  ok "Peluncur cepat dibuat: $APP_DIR/run_bot.sh"
fi

echo ""
echo -e "${C_GREEN}${C_BOLD}======================================================================${C_RESET}"
echo -e "${C_GREEN}${C_BOLD}  INSTALASI BOT PYTHON SELESAI!${C_RESET}"
echo -e "${C_GREEN}${C_BOLD}======================================================================${C_RESET}"
echo -e "  Direktori  : ${C_BOLD}${APP_DIR}${C_RESET}"
echo -e "  Mode       : ${C_BOLD}${INSTALL_MODE}${C_RESET}"
if [ "${AUTO_GEN_PASSCODE:-false}" = "true" ]; then
  echo -e "  WebUI Pass : ${C_YELLOW}${C_BOLD}${OPERATOR_PASSCODE}${C_RESET}  (catat sekarang, juga tersimpan di config/creds.yaml)"
fi
echo ""
if [ "$INSTALL_MODE" = "bare-metal" ]; then
  echo "  Perintah Operasional:"
  echo "    sudo systemctl start|stop|restart|status binance-bot"
  echo "    journalctl -u binance-bot -f -o cat"
  echo "  Akses WebUI Aman (SSH Tunnel dari laptop Anda):"
  echo "    ssh -L ${WEB_PORT:-8000}:127.0.0.1:${WEB_PORT:-8000} user@IP_VPS_ANDA"
  echo "    Buka browser: http://localhost:${WEB_PORT:-8000}/ui"
else
  echo "  Jalankan Bot:"
  echo "    cd \"$APP_DIR\" && ./run_bot.sh"
  echo "  Buka WebUI Console:"
  echo "    http://127.0.0.1:${WEB_PORT:-8000}/ui"
fi
echo "  Untuk menghapus instalasi kapan saja:"
echo "    bash \"$APP_DIR/uninstall.sh\""
echo ""
