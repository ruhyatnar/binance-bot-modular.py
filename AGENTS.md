# Universal Agent Configuration (Google Antigravity & Multi-Agent Harnesses)

Workspace ini telah dikonfigurasi sebagai **Multi-Agent Orchestrated Environment** dengan penegakan metodologi ganda:
1. **Superpowers**: Metodologi TDD (*Test-Driven Development*), *systematic debugging*, dan *planning-first*.
2. **Ponytail**: Disiplin minimalis *senior developer* (YAGNI, *Smallest Correct Change*, dan *anti-bloat*).

---

## Struktur Konfigurasi:
- **Team Rules**: `.agents/rules/`
- **Sub-Agent Personas**: `.agents/agents/` (`architect`, `tester`, `coder`, `reviewer`, `security-reviewer`)
- **Loaded Skills**: `.agents/skills/` (`ponytail`, `tdd-workflow`, `systematic-debugging`, `brainstorming`, `subagent-driven-development`)
- **Execution Workflows**: `.agents/workflows/` (`orchestrate.md`, `review.md`, `bugfix-loop.md`, `parallel-dispatch.md`)

---

## Aturan Utama yang Wajib Ditaati Semua Agent:
1. **Perencanaan Sebelum Kode**: Dilarang langsung mengubah kode implementasi tanpa membuat rencana terverifikasi dan skenario pengujian terlebih dahulu.
2. **TDD Wajib**: Sub-agent `tester` wajib membuat test yang gagal (RED) sebelum sub-agent `coder` membuat kode implementasi (GREEN).
3. **Smallest Correct Change**: Jangan menambahkan abstraksi, generic layer, atau library eksternal jika masalah dapat diselesaikan dengan kode minimal di tempat yang sudah ada.
4. **Isolasi File**: Sub-agent latar belakang hanya boleh bekerja pada file yang ditugaskan secara eksplisit atau di git worktree terpisah.
