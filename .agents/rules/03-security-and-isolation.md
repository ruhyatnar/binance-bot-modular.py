# Rule: Security & Sub-Agent Isolation

## 1. Isolasi Sub-Agent
- Sub-agent yang melakukan penulisan kode harus bekerja pada direktori file yang terisolasi atau git branch/worktree terpisah jika berjalan secara konkuren.
- Sub-agent yang bertindak sebagai reviewer atau auditor harus dijalankan dalam mode *read-only* (tidak boleh memodifikasi file).

## 2. Keamanan Kode
- Tidak boleh mengekspos API keys, passwords, atau tokens ke dalam file kode atau log.
- Seluruh input eksternal wajib divalidasi dan disanitasi.
- Hindari eksekusi shell command yang tidak aman (*command injection risk*).
