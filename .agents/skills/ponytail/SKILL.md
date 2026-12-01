---
name: ponytail
description: Disiplin minimalis senior developer untuk memangkas over-engineering, bloat, dan pemborosan token.
---

# Ponytail Skill: Minimalist Engineering

## The Ladder of Laziness:
Sebelum menulis solusi baru, jalankan tangga berpikir ini secara berurutan:
1. **Tolak**: Apakah fitur ini benar-benar dibutuhkan sekarang? Jika tidak, buang (YAGNI).
2. **Reuse**: Apakah ada fungsi, class, atau komponen di repo yang sudah melakukan hal serupa? Gunakan itu.
3. **Standard Library**: Bisakah diselesaikan dengan fungsi bawaan bahasa pemrograman tanpa menambah package baru?
4. **Smallest Diff**: Tulis kode implementasi paling ringkas yang benar. Jangan pernah menyentuh file yang tidak relevan.

## Audit Checklist:
- [ ] Apakah ada class/abstraksi yang bisa diganti dengan fungsi murni sederhana?
- [ ] Apakah ada dependensi baru yang sebenarnya tidak esensial?
- [ ] Apakah komentar kode ringkas dan hanya menjelaskan "mengapa", bukan menceritakan ulang kode yang sudah jelas?
- [ ] Apakah ada dead code yang tertinggal?
