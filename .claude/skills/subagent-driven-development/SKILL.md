---
name: subagent-driven-development
description: Pola delegasi tugas terpisah ke sub-agents dengan evaluasi berbasis bukti.
---

# Sub-Agent Driven Development

## Protokol:
1. Orchestrator menyusun tugas individual yang independen.
2. Delegasikan ke sub-agent (contoh: Antigravity CLI via background sub-process atau MCP).
3. Setiap sub-agent wajib mengembalikan bukti:
   - File diff.
   - Status eksekusi test runner.
4. Orchestrator memverifikasi bukti sebelum menggabungkan perubahan ke branch utama.
