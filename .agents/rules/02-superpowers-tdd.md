# Rule: Superpowers (Software Development Methodology)

## 1. Perencanaan Terstruktur (Planning First)
- Sebelum menulis atau memodifikasi kode, buat ringkasan rencana:
  - Masalah apa yang diselesaikan?
  - File apa saja yang disentuh?
  - Bagaimana cara memverifikasinya?
- Jika ada ambiguitas besar pada instruksi, tanyakan klarifikasi sebelum bertindak.

## 2. Siklus Wajib TDD (Test-Driven Development)
- Dilarang menulis kode implementasi sebelum test dibuat dan diverifikasi gagal.
- Siklus:
  1. **RED**: Buat unit test yang mencakup fitur baru atau skenario kegagalan bug. Jalankan test -> pastikan gagal.
  2. **GREEN**: Tulis kode implementasi seminimal mungkin hingga test lulus.
  3. **REFACTOR**: Rapikan kode tanpa mengubah perilaku dan pastikan test tetap lulus.

## 3. Systematic Debugging
- Dilarang menebak-nebak (*trial-and-error* / *guess-and-check*).
- Jika terjadi error:
  1. Kumpulkan bukti dari log dan stack trace.
  2. Bentuk satu hipotesis akar masalah (*root cause*).
  3. Buat test minimal yang mereproduksi error tersebut.
  4. Perbaiki hanya penyebab tersebut, lalu uji kembali.
