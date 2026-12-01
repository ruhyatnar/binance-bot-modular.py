# Claude Code Project Configuration

Proyek ini menggunakan konfigurasi multi-agent hybrid terintegrasi dengan Google Antigravity.

## Perintah Tersedia (Slash Commands):
- `/orchestrate <tugas>`: Mengaktifkan orkestrasi tim multi-agent (Scoping -> TDD Test -> Minimal Code -> Audit Review).
- `/review`: Menjalankan audit diff gabungan (cek kelengkapan test + audit eliminasi bloat Ponytail).
- `/tdd`: Menjalankan siklus murni Red-Green-Refactor untuk tugas saat ini.

## Aturan Inti:
- Patuhi `.claude/rules/00-team-charter.md` untuk delegasi peran.
- Patuhi `.claude/rules/01-ponytail-yagni.md` untuk efisiensi kode dan token.
- Patuhi `.claude/rules/02-superpowers-tdd.md` untuk keharusan TDD dan penanganan bug.
