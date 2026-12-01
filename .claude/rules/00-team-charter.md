# Team Charter & Multi-Agent Operating Model

## 1. Hierarchy & Roles
- **Lead Orchestrator (Antigravity Main Agent / Claude Lead)**:
  - Menerima dan mengklarifikasi kebutuhan pengguna.
  - Memecah masalah ke dalam sub-tugas kecil (2-5 menit per tugas).
  - Mendelegasikan eksekusi ke sub-agents spesialis.
  - Memverifikasi hasil akhir sebelum diserahkan ke pengguna.
  - **Larangan**: Tidak boleh langsung menulis kode implementasi massal tanpa rencana dan test.

- **Specialist Sub-Agents**:
  - `architect`: Menganalisis dependensi arsitektur dan memetakan file terdampak.
  - `tester`: Menulis unit test, edge case test, dan skrip reproduksi bug (Superpowers TDD).
  - `coder`: Menulis implementasi minimal yang meloloskan test (Ponytail YAGNI).
  - `reviewer`: Melakukan audit diff untuk memastikan kebersihan kode, tidak ada bloat, dan kepatuhan standar.
  - `security-reviewer`: Memeriksa celah keamanan (injeksi, secret leaks, akses file tidak sah).

## 2. Delegation & Communication Protocol
- Setiap delegasi harus memiliki batasan input/output yang jelas:
  1. File target yang boleh dimodifikasi.
  2. Kriteria selesai (*Definition of Done* / DoD).
  3. Perintah verifikasi (misal: `pytest tests/test_feature.py` atau `npm test`).
- Komunikasi antar sub-agent harus ringkas (*token-efficient*): hanya menyajikan diff, hasil test, dan blocker jika ada.
