#!/usr/bin/env bash
# Pasang git pre-commit hook dari .githooks/ secara idempoten.
# Penggunaan: npm run hooks:install  atau  bash scripts/install-hooks.sh

set -euo pipefail

root="$(git rev-parse --show-toplevel 2>/dev/null)" || {
  echo "install-hooks: bukan di dalam repositori git." >&2
  exit 1
}

cd "$root"
src=".githooks/pre-commit"
dst=".git/hooks/pre-commit"

[ -f "$src" ] || {
  echo "install-hooks: $src tidak ditemukan." >&2
  exit 1
}

chmod +x "$src"
mkdir -p .git/hooks

if [ -e "$dst" ] && [ ! -L "$dst" ]; then
  backup="$dst.bak-$(date +%Y%m%d%H%M%S)"
  mv "$dst" "$backup"
  echo "install-hooks: hook lama dipindahkan ke $backup"
fi

if ln -sfn "../../$src" "$dst" 2>/dev/null && [ -x "$dst" ] && [ -L "$dst" ]; then
  echo "install-hooks: $dst -> $src (symlink)"
else
  cp "$src" "$dst"
  chmod +x "$dst"
  echo "install-hooks: $dst (salinan dari $src)"
fi

echo "install-hooks: selesai — commit akan menjalankan config drift check (bypass: git commit --no-verify)"
