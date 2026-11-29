#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Binance Modular Trading Bot (Python) — Interactive Uninstaller
# Menghapus instalasi Lokal (venv) atau Produksi Bare-Metal (systemd /opt) secara bersih
# ==============================================================================

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [ -t 1 ]; then
  C_RESET='\033[0m'; C_BOLD='\033[1m'; C_RED='\033[0;31m'
  C_GREEN='\033[0;32m'; C_YELLOW='\033[1;33m'; C_CYAN='\033[0;36m'
else
  C_RESET=''; C_BOLD=''; C_RED=''; C_GREEN=''; C_YELLOW=''; C_CYAN=''
fi

info() { echo -e "${C_CYAN}[INFO]${C_RESET} $*"; }
ok()   { echo -e "${C_GREEN}[OK]${C_RESET} $*"; }
warn() { echo -e "${C_YELLOW}[WARN]${C_RESET} $*"; }
err()  { echo -e "${C_RED}[ERROR]${C_RESET} $*" >&2; }

prompt_yn() {
  local prompt_text="$1"
  local default_yn="${2:-n}"
  local hint="y/N"
  [ "$default_yn" = "y" ] && hint="Y/n"
  local ans=""
  read -r -p "$(echo -e "${C_BOLD}${prompt_text}${C_RESET} (${hint}): ")" ans
  ans="${ans:-$default_yn}"
  case "${ans,,}" in
    y|yes|ya) return 0 ;;
    *) return 1 ;;
  esac
}

prompt_default() {
  local prompt_text="$1"
  local default_val="$2"
  local input_val=""
  read -r -p "$(echo -e "${C_BOLD}${prompt_text}${C_RESET} [${default_val}]: ")" input_val
  echo "${input_val:-$default_val}"
}

echo -e "${C_YELLOW}${C_BOLD}"
echo "======================================================================"
echo "  Binance Modular Trading Bot (Python) — Interactive Uninstaller"
echo "======================================================================"
echo -e "${C_RESET}"

echo "  1) Uninstall Lokal (hapus venv, run_bot.sh, cache, opsional data & creds.yaml)"
echo "  2) Uninstall Produksi Bare-Metal (hentikan systemd service, hapus /opt/binance_bot)"
echo ""
mode_ch="$(prompt_default "Pilih target uninstall (1 atau 2)" "1")"

if [ "$mode_ch" = "2" ]; then
  if [ "$(id -u)" -eq 0 ]; then
    SUDO=""
  elif command -v sudo >/dev/null 2>&1; then
    SUDO="sudo"
    $SUDO -v
  else
    err "Uninstall Bare-Metal memerlukan hak akses root atau sudo."
    exit 1
  fi

  APP_DIR="$(prompt_default "Direktori instalasi yang akan dihapus" "/opt/binance_bot")"
  SVC_USER="$(prompt_default "Nama user systemd service" "binancebot")"

  # Pengaman agar tidak pernah menghapus path sistem kritis
  if [ -z "$APP_DIR" ] || [ "$APP_DIR" = "/" ] || [ "$APP_DIR" = "/opt" ] || [ "$APP_DIR" = "/home" ]; then
    err "Path tidak aman untuk dihapus: $APP_DIR"
    exit 1
  fi

  if [ -f "$APP_DIR/data/bot_audit.db" ]; then
    if prompt_yn "Buat salinan backup database SQLite ke $HOME sebelum menghapus?" "y"; then
      ts="$(date +%Y%m%d_%H%M%S)"
      backup_dest="$HOME/bot_audit_backup_${ts}.db"
      if command -v sqlite3 >/dev/null 2>&1; then
        $SUDO sqlite3 "$APP_DIR/data/bot_audit.db" ".backup '$backup_dest'"
      else
        $SUDO cp "$APP_DIR/data/bot_audit.db" "$backup_dest"
      fi
      $SUDO chown "$(id -un):$(id -gn)" "$backup_dest" 2>/dev/null || true
      ok "Backup tersimpan di: $backup_dest"
    fi
  fi

  if prompt_yn "KONFIRMASI: Hentikan service binance-bot dan hapus direktori $APP_DIR?" "n"; then
    if command -v systemctl >/dev/null 2>&1 && systemctl list-unit-files | grep -q '^binance-bot\.service'; then
      info "Menghentikan & menonaktifkan service binance-bot..."
      $SUDO systemctl stop binance-bot || true
      $SUDO systemctl disable binance-bot || true
      $SUDO rm -f /etc/systemd/system/binance-bot.service
      $SUDO systemctl daemon-reload
      $SUDO systemctl reset-failed || true
      ok "Unit systemd binance-bot dihapus."
    fi

    if [ -d "$APP_DIR" ]; then
      info "Menghapus $APP_DIR ..."
      $SUDO rm -rf "$APP_DIR"
      ok "Direktori $APP_DIR dihapus."
    else
      warn "Direktori $APP_DIR tidak ditemukan."
    fi

    if id -u "$SVC_USER" >/dev/null 2>&1; then
      if prompt_yn "Hapus juga user Linux sistem '$SVC_USER'?" "n"; then
        $SUDO userdel -r "$SVC_USER" 2>/dev/null || $SUDO userdel "$SVC_USER" || true
        ok "User '$SVC_USER' dihapus."
      fi
    fi

    ok "Uninstall Bare-Metal selesai dengan bersih."
  else
    info "Uninstall dibatalkan."
  fi
else
  # Mode Lokal
  info "Target direktori lokal: $SCRIPT_DIR"
  if [ -f "$SCRIPT_DIR/data/bot_audit.db" ]; then
    if prompt_yn "Simpan salinan backup database SQLite sebelum membersihkan?" "y"; then
      ts="$(date +%Y%m%d_%H%M%S)"
      cp "$SCRIPT_DIR/data/bot_audit.db" "$HOME/bot_audit_local_backup_${ts}.db"
      ok "Backup tersimpan di: $HOME/bot_audit_local_backup_${ts}.db"
    fi
  fi

  if [ -d "$SCRIPT_DIR/venv" ] || [ -d "$SCRIPT_DIR/.venv" ]; then
    if prompt_yn "Hapus Python virtual environment (venv/.venv)?" "y"; then
      rm -rf "$SCRIPT_DIR/venv" "$SCRIPT_DIR/.venv"
      ok "Virtual environment dihapus."
    fi
  fi

  if [ -f "$SCRIPT_DIR/run_bot.sh" ]; then
    rm -f "$SCRIPT_DIR/run_bot.sh"
    ok "Peluncur run_bot.sh dihapus."
  fi

  find "$SCRIPT_DIR" -type d -name "__pycache__" -exec rm -rf {} + 2>/dev/null || true
  rm -rf "$SCRIPT_DIR/.pytest_cache" "$SCRIPT_DIR/.mypy_cache" 2>/dev/null || true
  ok "Cache Python (__pycache__, .pytest_cache) dibersihkan."

  if [ -f "$SCRIPT_DIR/config/creds.yaml" ]; then
    if prompt_yn "Hapus file kredensial rahasia config/creds.yaml?" "n"; then
      rm -f "$SCRIPT_DIR/config/creds.yaml"
      ok "config/creds.yaml dihapus."
    fi
  fi

  if [ -d "$SCRIPT_DIR/data" ]; then
    if prompt_yn "Hapus folder data/ (database audit & backup lokal)?" "n"; then
      rm -rf "$SCRIPT_DIR/data"
      ok "Folder data/ dihapus."
    fi
  fi

  ok "Uninstall lokal selesai. (Kode sumber proyek tetap utuh; hapus folder proyek manual jika diinginkan.)"
fi
