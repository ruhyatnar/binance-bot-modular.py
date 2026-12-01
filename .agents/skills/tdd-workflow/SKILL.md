---
name: tdd-workflow
description: Alur Test-Driven Development (RED-GREEN-REFACTOR) untuk memastikan kebenaran kode sebelum commit.
---

# Superpowers TDD Workflow

## Tahapan Eksekusi:
1. **Definisikan Interface & Kebutuhan**:
   - Tentukan input, output, dan tipe data yang diharapkan.
2. **Fase RED (Failing Test)**:
   - Tulis unit test di folder tests/ yang memanggil fitur baru atau skenario bug.
   - Jalankan test runner (`npm test`, `pytest`, `go test`, dsb).
   - Pastikan test GAGAL dengan pesan kegagalan yang tepat (bukan kegagalan syntax).
3. **Fase GREEN (Minimal Code)**:
   - Tulis kode implementasi produksi seminimal mungkin hingga test lolos.
4. **Fase REFACTOR**:
   - Rapikan struktur kode dengan tetap mempertahankan test dalam status GREEN.
5. **Verifikasi Cakupan (Coverage)**:
   - Pastikan minimal 80% alur logika penting teruji dengan baik.
