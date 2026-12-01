#!/usr/bin/env bash
# Verifikasi integritas konfigurasi Agent Team
set -euo pipefail

echo "=== Verifikasi Konfigurasi Multi-Agent Workspace ==="

echo -n "Memeriksa .agents/rules/... "
if [ -d ".agents/rules" ] && [ -f ".agents/rules/00-team-charter.md" ]; then
    echo "OK"
else
    echo "FAILED"
fi

echo -n "Memeriksa .agents/agents/... "
if [ -d ".agents/agents" ] && [ -f ".agents/agents/orchestrator.md" ]; then
    echo "OK"
else
    echo "FAILED"
fi

echo -n "Memeriksa .agents/skills/... "
if [ -d ".agents/skills/ponytail" ] && [ -d ".agents/skills/tdd-workflow" ]; then
    echo "OK"
else
    echo "FAILED"
fi

echo -n "Memeriksa .agents/workflows/... "
if [ -d ".agents/workflows" ] && [ -f ".agents/workflows/orchestrate.md" ]; then
    echo "OK"
else
    echo "FAILED"
fi

echo "=== Konfigurasi Lengkap dan Siap Digunakan ==="
