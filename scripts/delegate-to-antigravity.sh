#!/usr/bin/env bash
# Helper script to dispatch a task to Google Antigravity CLI (agy) non-interactively
set -euo pipefail

TASK="${1:-}"
if [ -z "$TASK" ]; then
    echo "Usage: $0 '<task-description>'"
    exit 1
fi

echo "[Dispatch] Mengirim tugas ke Google Antigravity CLI..."
if command -v agy >/dev/null 2>&1; then
    agy -p "$TASK"
    echo "[Done] Tugas Antigravity selesai dieksekusi."
else
    echo "[Warning] Command 'agy' tidak ditemukan pada PATH sistem Anda."
    echo "Silakan install Antigravity CLI terlebih dahulu: https://antigravity.google/docs/cli/getting-started"
    exit 1
fi
