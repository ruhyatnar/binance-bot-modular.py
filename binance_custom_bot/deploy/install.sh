#!/usr/bin/env bash
set -euo pipefail

# Bare-Metal Installer for Ubuntu 22.04/24.04 LTS & Debian 12
APP_DIR="/opt/binance_bot"
SVC_USER="binancebot"

echo "[1/6] Memasang dependensi sistem, kompiler C (picows), dan chrony NTP..."
sudo apt update && sudo apt install -y \
  build-essential python3-dev python3-venv chrony curl git

echo "[2/6] Mengaktifkan sinkronisasi waktu NTP chrony (recvWindow Binance)..."
sudo systemctl enable --now chrony
sudo chronyc tracking

echo "[3/6] Membuat user non-root khusus ($SVC_USER) dan direktori kerja..."
id -u "$SVC_USER" &>/dev/null || sudo useradd --system --create-home --shell /usr/sbin/nologin "$SVC_USER"
sudo mkdir -p "$APP_DIR/data"
sudo cp -r ./* "$APP_DIR/"

if [ ! -f "$APP_DIR/config/creds.yaml" ]; then
  sudo cp "$APP_DIR/config/creds.yaml.example" "$APP_DIR/config/creds.yaml"
  echo "PENTING: Edit $APP_DIR/config/creds.yaml dengan API Key & Token Telegram Anda!"
fi

sudo chown -R "$SVC_USER:$SVC_USER" "$APP_DIR"
sudo chmod 600 "$APP_DIR/config/creds.yaml"

echo "[4/6] Menyiapkan Python virtual environment & dependensi..."
sudo -u "$SVC_USER" python3 -m venv "$APP_DIR/venv"
sudo -u "$SVC_USER" "$APP_DIR/venv/bin/pip" install --upgrade pip setuptools wheel
sudo -u "$SVC_USER" "$APP_DIR/venv/bin/pip" install -r "$APP_DIR/requirements.txt"

echo "[5/6] Memasang unit systemd..."
sudo cp "$APP_DIR/deploy/binance-bot.service" /etc/systemd/system/binance-bot.service
sudo systemctl daemon-reload
sudo systemctl enable binance-bot

echo "[6/6] Selesai! Isi config/creds.yaml lalu jalankan:"
echo "  sudo systemctl start binance-bot"
echo "  journalctl -u binance-bot -f -o cat"
echo "Akses WebUI aman via SSH Tunnel:"
echo "  ssh -L 8000:127.0.0.1:8000 user@IP_VPS_ANDA -> http://localhost:8000/ui"
