#!/usr/bin/env bash
set -euo pipefail

# WAL-Safe Online SQLite Backup Script with 7-file Retention
# Cron example (daily at 02:00 UTC):
#   0 2 * * * /opt/binance_bot/deploy/backup-sqlite.sh >> /opt/binance_bot/data/backup.log 2>&1

DB_PATH="${1:-/opt/binance_bot/data/bot_audit.db}"
BACKUP_DIR="${2:-/opt/binance_bot/data/backups}"
MAX_KEEP="${3:-7}"

if [ ! -f "$DB_PATH" ]; then
  echo "[BACKUP] Database tidak ditemukan di $DB_PATH" >&2
  exit 1
fi

mkdir -p "$BACKUP_DIR"
STAMP="$(date -u +%Y%m%d_%H%M%S)"
TARGET="$BACKUP_DIR/bot_audit_${STAMP}.db"

# Use SQLite online backup API so WAL transactions remain 100% consistent
sqlite3 "$DB_PATH" ".backup '$TARGET'"
gzip -f "$TARGET"
chmod 600 "${TARGET}.gz"

# Prune backups older than MAX_KEEP newest archives
ls -1t "$BACKUP_DIR"/bot_audit_*.db.gz 2>/dev/null | tail -n +"$((MAX_KEEP + 1))" | xargs -r rm -f

echo "[BACKUP] Selesai: ${TARGET}.gz (retensi maks ${MAX_KEEP} arsip)"
