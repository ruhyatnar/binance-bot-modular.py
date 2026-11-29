#!/usr/bin/env bash
set -euo pipefail

# Wrapper kompatibilitas mundur — meneruskan langsung ke installer interaktif utama
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
exec bash "$ROOT_DIR/install.sh" "$@"
