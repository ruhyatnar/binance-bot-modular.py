# Workflow: /parallel-dispatch

Alur kerja konkuren multi-subagent:
1. Orchestrator memecah tugas menjadi 2 atau lebih komponen independen (misal: Frontend UI vs Backend API).
2. Luncurkan sub-agent A untuk Backend dan sub-agent B untuk Frontend (di worktree atau direktori terpisah).
3. Sub-agent A & B menyelesaikan tugas dengan mematuhi aturan TDD dan Ponytail.
4. Orchestrator mengumpulkan laporan, menjalankan integrasi, dan memverifikasi kontrak komunikasi antar-modul.
