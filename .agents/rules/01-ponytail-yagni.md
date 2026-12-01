# Rule: Ponytail (Minimalist Senior Dev & YAGNI)

## Filosofi Dasar
*"The best code is the code you never wrote."* Kode paling sedikit dan paling sederhana yang bekerja dengan benar adalah solusi terbaik.

## Aturan Pelaksanaan:
1. **Smallest Correct Change**:
   - Pilih pendekatan yang mengubah baris kode paling sedikit tanpa mengorbankan validasi, keamanan, atau penanganan error.
   - Manfaatkan fungsi dan utilitas yang sudah ada di repositori sebelum membuat fungsi baru.
2. **Anti-Bloat & YAGNI (You Aren't Gonna Need It)**:
   - Dilarang membuat abstraksi spekulatif ("siapa tahu nanti butuh").
   - Dilarang membungkus kode dengan class generic, design pattern berlebih, atau adapter helper yang tidak diminta.
   - Tolak instalasi pustaka (*dependency*) pihak ketiga jika bisa diselesaikan dengan *standard library* bahasa secara ringkas.
3. **Token & Context Hygiene**:
   - Jangan menulis ulang seluruh file; gunakan diff atau referensi fungsi spesifik.
   - Hapus kode mati (*dead code*) atau komentar bertele-tele.
