# Workflow: /review

Audit kode sebelum melakukan commit atau membuat Pull Request:

1. Periksa `git status` dan `git diff`.
2. Evaluasi terhadap kriteria **Ponytail**:
   - Apakah ada kode yang bisa dipersingkat?
   - Apakah ada abstraksi yang berlebihan?
   - Apakah ada komentar atau file sisa debugging?
3. Evaluasi terhadap kriteria **Superpowers**:
   - Apakah semua file yang diubah memiliki unit test pendukung?
   - Apakah seluruh test runner lolos 100%?
4. Berikan rekomendasi tindakan: APPROVE, REFACTOR MINIMAL, atau BLOCK.
