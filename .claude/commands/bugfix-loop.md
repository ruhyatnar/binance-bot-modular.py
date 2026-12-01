# Workflow: /bugfix-loop

Alur perbaikan bug terarah:
1. Terima laporan bug dan log error.
2. `tester`: Buat unit test yang mereproduksi bug (status RED).
3. `architect` & `coder`: Temukan akar masalah dan lakukan perbaikan terkecil yang benar.
4. Jalankan kembali test reproduksi (harus GREEN).
5. Jalankan full test suite proyek untuk memastikan bebas efek samping.
