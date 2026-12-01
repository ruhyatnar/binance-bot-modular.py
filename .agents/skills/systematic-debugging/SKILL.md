---
name: systematic-debugging
description: 4 fase investigasi akar masalah secara ilmiah tanpa tebak-tebakan.
---

# Systematic Debugging Skill

## 4 Fase Eliminasi Bug:
1. **Fase 1: Bukti & Reproduksi**:
   - Dapatkan stack trace lengkap, error log, dan input spesifik yang memicu error.
   - Buat skrip reproduksi atau unit test otomatis yang dapat dijalankan ulang secara deterministik.
2. **Fase 2: Hipotesis Tunggal**:
   - Identifikasi titik kegagalan di dalam kode.
   - Formulasikan satu hipotesis penyebab utama (*root cause*).
3. **Fase 3: Perbaikan Terisolasi**:
   - Ubah hanya bagian kode yang berhubungan langsung dengan hipotesis tersebut.
4. **Fase 4: Verifikasi & Regresi**:
   - Jalankan kembali skrip reproduksi (pastikan lulus).
   - Jalankan seluruh rangkaian test suite untuk memastikan perbaikan tidak memicu bug lain.
