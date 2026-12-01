# Workflow: /orchestrate

Alur kerja standar untuk penambahan fitur atau refactor besar:

```
[User Prompt]
     │
     ▼
[Phase 1: Scoping] ──► Panggil 'architect' untuk memetakan dependensi & terapkan aturan 'ponytail'
     │
     ▼
[Phase 2: Test First] ──► Panggil 'tester' untuk membuat failing test (Superpowers RED)
     │
     ▼
[Phase 3: Implementation] ──► Panggil 'coder' untuk menulis perubahan kode paling ringkas (Ponytail GREEN)
     │
     ▼
[Phase 4: Audit & Review] ──► Panggil 'reviewer' & 'security-reviewer' untuk verifikasi diff
     │
     ▼
[Deliver to User]
```

## Eksekusi Teknis:
1. **Scoping**: Verifikasi file target dan buat daftar 3-5 langkah eksekusi.
2. **Testing**: Jalankan runner test lokal untuk memvalidasi test gagal.
3. **Coding**: Edit file target. Dilarang menambah file utilitas jika tidak mutlak diperlukan.
4. **Review**: Jalankan test suite lengkap. Tampilkan diff ringkas ke pengguna.
