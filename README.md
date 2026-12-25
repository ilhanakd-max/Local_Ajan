<div align="center">

<img src="assets/locai-logo.png" alt="LocAi Logo" width="160" />

# LocAi
**Small Models. Real Agents.**  
*Zero-Dependency Node.js Local AI Coding Agent for Ollama & Cloud LLMs*

[![Node.js 22+](https://img.shields.io/badge/node.js-22+-339933.svg?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Ollama Supported](https://img.shields.io/badge/Ollama-Ready-black?logo=ollama)](https://ollama.ai)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-blue.svg)](package.json)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)

🌐 **Official Website:** [locai-cli.netlify.app](https://locai-cli.netlify.app/)

![LocAi Node.js CLI Preview](assets/nodejs_cli_preview.png)

![LocAi Active Agent Preview](assets/locai_agent_preview.png)

**LocAi v0.7.0-js**, harici npm bağımlılığı olmadan saf **Node.js 22+ (ESM)** ile çalışan, özellikle **0.5B–4B** arası küçük yerel modellerin gerçek projelerde güvenle kod yazabilmesi, dosya okuyabilmesi ve komut çalıştırabilmesi için tasarlanmış terminal tabanlı bir yapay zeka kodlama ajanıdır.

📦 **Version:** `0.7.0-js` • 📝 **Changelog:** [CHANGES_qwen3.md](CHANGES_qwen3.md) • 📦 **Kurulum:** [INSTALL.md](INSTALL.md)

[🇹🇷 Türkçe Kılavuz](#türkçe-kılavuz) • [🇬🇧 English Guide](#english-guide) • [📦 Kurulum / Install](INSTALL.md) • [🤝 Katkı / Contribute](CONTRIBUTING.md)

</div>

---

<h2 id="türkçe-kılavuz">🇹🇷 Türkçe Kılavuz</h2>

### ✨ Neden LocAi (Node.js v0.7.0-js)?

- **Duyarlı 2 Sütunlu Tam Ekran TUI & Canlı Yan Panel**: Alternatif ekran tamponu (`\x1b[?1049h`), mavi/turuncu geometrik `LocAi` logosu, sabit üst oturum çubuğu, orta alanda canlı düşünce süreci (`💭 Düşünce süreci`) ve araç sonuçları (`└─ ✓/✗`), sabit alt giriş/durum paneli ve geniş ekranlarda (`≥108` sütun) otomatik açılan sağ bilgi paneli (`Context`, `Durum`, `Dosyalar`, çalışma dizini).
- **Aranabilir `Ctrl+P` Komut & Ayarlar Paleti**: Yazarak komut ve model arama, `↑/↓` ile gezinme ve `←/→` ok tuşlarıyla menüden çıkmadan modları (`Standart/Ponytail`, `Öz-Denetim`, `<think>`, `Auto-Rollover`) canlı değiştirme.
- **Ollama KV Önbellek Koruma & Anlık İptal (`Ctrl+C` / `Esc`)**: `applyStableCompaction` ile adımlar arası istem önbelleğini koruyarak yerel CPU/GPU yanıt süresini hızlandırır; `Ctrl+C` veya `Esc` ile uygulamadan çıkmadan yalnızca aktif yanıt üretimini temizce durdurur.
- **`/undo` & `/redo` (Dosya + Sohbet Geri Alma)**: Son turlarda değiştirilen veya oluşturulan dosyaları ve mesaj geçmişini tek komutla geri alır ve yeniden uygular.
- **`!komut`, `@dosya`, `/compact`, `/export` ve `AGENTS.md` / `LOCAI.md`**: `!` ile doğrudan kabuk komutu çalıştırma, `@dosya` ile bağlama hızlı dosya ekleme, `/compact` ile bağlam hafifletme, `/export [dosya.md]` ile sohbeti Markdown'a aktarma ve proje kökündeki `AGENTS.md` / `LOCAI.md` talimatlarını otomatik okuma.
- **Otomatik Bağlam Sıfırlama (Auto-Rollover & Checkpoint)**: Küçük modellerde bağlam dolduğunda ilerlemeyi `.locai/checkpoint.json` dosyasına kaydeder, tokenleri sıfırlar ve görev bitene kadar kaldığı yerden devam eder (`/autorollover`, `/resume`, `--no-auto-rollover`).
- **Panodan Görsel Yapıştırma (`Ctrl+V`) & Vision Desteği**: Kopyalanan ekran görüntülerini veya sürükle-bırak görsel dosyalarını (`[Image #1 ~KB]`) görsel destekli modellere (`evren/deepseek-v4.1-flash`, `qwen3-vl`, `gemma3`, `llava`) doğrudan gönderir.
- **EVREN & Hibrit Sağlayıcı Desteği (`Ctrl+P`)**: Yerel **Ollama** modelleri ile **EVREN** (`evren/deepseek-v4.1-flash` — ilk kullanımda API anahtarı ister ve `config.toml`'a kaydeder), **OpenRouter**, **Groq**, **NVIDIA NIM** ve **NineRouter** arasında anında geçiş.

- **Sıfır Bağımlılık, Anında Kurulum**: Saf Node.js 22+ ESM mimarisi (`npm link` ile saniyeler içinde `locai` komutu hazır).
- **Gelişmiş Yapıştırma (Bracketed Paste)**: Çok satırlı veya uzun metinleri terminale yapıştırdığınızda satır sonlarında erken gönderim yapmaz; `[Pasted #1 ~N lines]` pill'i olarak gösterir ve gönderimde tam metne açar.
- **Sürükle-Bırak Dosya Ekleme**: Terminale bıraktığınız dosya yollarını (`'/yol/Plan.md'`) çalışma dizini sandbox'ı içinde otomatik okuyup bağlama ekler (`.pdf` dosyaları `pdftotext` ile, `.xlsx/.xls/.ods` dosyaları LibreOffice ile metne çevrilir).
- **Kalıcı Çalışma Günlüğü (`WorkLog`) & Nomic Semantik Bellek**:
  - `.locai/worklog.jsonl` ile oturum içi adımları kaydeder (`/log`).
  - **Nomic Embed Text V2 MoE** (`hf.co/nomic-ai/nomic-embed-text-v2-moe-GGUF:Q4_K_M`) ile SQLite (`.locai/semantic_memory.db`) üzerinde isteğe bağlı artımlı indeksleme, hibrit arama ve kalıcı proje belleği sunar (`/memory`, `/semantic`).
- **Dinamik Ollama `num_ctx` Ölçekleme**: Proje büyüklüğüne ve sohbet yüküne göre bağlam penceresini otomatik `4K → 8K / 16K / 32K` arasında ölçekler.
- **`Ctrl+P` Orkestratör Modu & `/nothink` Modu**: `Ctrl+P` menüsünden **Başlat / İptal Et** ile 1. Beyin + 2. İşçi model seçebilir; `/nothink` veya `--nothink` ile `<think>` düşünme bloklarını kapatabilirsiniz.
- **Gelişmiş Mikro Model (`0.5B–4B`) Onarım & Kurtarma Katmanı**: Bozuk `<tool_call>` etiketlerini, hatalı JSON'ları, eşanlamlı araç adlarını (`repair.js`), eksik dosya sonrası duraklayan oluşturma görevlerini ve araç çağırmadan *"oluşturuldu/değiştirildi"* diyen halüsinasyonları otomatik yakalayıp düzeltir (`116` birim testi).
- **Otomatik Onay & Akıcı REPL**: Araç çağrıları varsayılan olarak otomatik onaylanır (`--no-auto-confirm` ile kapatılabilir), görev tamamlandığında yeni komut bekler ve `/exit` ile temiz şekilde kapanır.

![LocAi Setup & Architecture](assets/nodejs_setup_flow.png)

### 🚀 Hızlı Kurulum ve Kullanım

> **Ön Koşul:** Sisteminizde **Node.js 22+** kurulu olmalıdır (`node -v` ile kontrol edin). Kurulu değilse:
> - **Linux:** `curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash && nvm install 22`
> - **macOS:** `brew install node@22`
> - **Windows:** `winget install OpenJS.NodeJS.LTS` (veya [nodejs.org](https://nodejs.org/))

```bash
# 1. Repoyu klonla ve global CLI olarak bağla
git clone https://github.com/ilhanakd-max/Local_Ajan.git
cd Local_Ajan
npm link

# 2. Ollama'yı başlat ve bir model indir
ollama pull qwen3:1.7b

# 3. Proje klasöründe başlat
cd /proje/klasorun
locai
```

### ⌨️ Temel Komutlar ve Kısayollar

| Komut / Kısayol | Açıklama |
|---|---|
| `Ctrl+P` | Aranabilir komut ve ayarlar paleti (`↑/↓` gez, `←/→` mod değiştir) |
| `Shift+Tab` | Standart / ponytail minimalist mod arasında geçiş |
| `Ctrl+V` | Panodaki görüntüyü prompt'a yapıştır (Vision modelleri) |
| `Ctrl+C` / `Esc` | Uygulamadan çıkmadan aktif yanıt üretimini iptal et |
| `!<komut>` | Modeli kullanmadan doğrudan terminal komutu çalıştır |
| `@<dosya>` | Dosya içeriğini isteme otomatik ekle |
| `/undo` / `/redo` | Son turdaki dosya ve mesaj değişikliğini geri al / yinele |
| `/compact` | Eski araç çıktılarını sıkıştırıp bağlamı hafiflet |
| `/export [dosya.md]` | Sohbeti Markdown dosyası olarak dışa aktar |
| `/autorollover [on\|off]` | Otomatik bağlam sıfırlama ve devam etmeyi aç/kapat |
| `/selfreview [on\|off]` | Kod yazma sonrası otomatik öz-denetimi aç/kapat |
| `/resume` | Son kaydedilen checkpoint'ten devam et |
| `/model [ad]` | Model listesi veya doğrudan model değiştirme |
| `/log` / `/log clear` | Küçük model çalışma günlüğünü görüntüle / temizle |
| `/memory` / `/semantic` | Nomic semantik bellek durumu, indeksleme (`index`/`rebuild`) ve arama (`search`) |
| `/nothink` | Düşünme (`<think>`) modunu aç/kapat (`--nothink` ile başlatılabilir) |
| `/ponytail` | Minimalist kodlama modunu aç/kapat |
| `/save <ad>` / `/load <ad>` | Oturum kaydet / yükle (`/sessions` ile listele) |
| `/clear` / `/history` | Sohbet geçmişini temizle / durumu gör |
| `/help` | Yardım menüsü |
| `/exit` | Uygulamadan çık |

### 🛠️ Yerleşik Araçlar (Sandbox Korumalı)

- **Dosya Sistemi**: `read_file` (PDF ve Excel/Calc destekli), `write_file`, `edit_file` (eşleşmeyen `old_str` için en yakın satır ipuçlu), `list_dir`, `glob`, `grep`
- **Semantik Arama & Git**: `semantic_code_search`, `git_status`, `git_diff`
- **Kabuk & Doğrulama**: `run_shell` (`keepTail` hata koruma + tehlikeli komut engelleme), `report_finding`

---

<h2 id="english-guide">🇬🇧 English Guide</h2>

### 🎯 What is LocAi v0.7.0-js?
LocAi is a **zero-dependency Node.js (ESM)** local AI coding agent engineered specifically to make small local LLMs (`0.5B–4B`) reliable on real codebases — featuring a responsive 2-column full-screen TUI, live thinking & tool trace, searchable `Ctrl+P` command palette with `←/→` mode toggles, Ollama KV-cache preservation, `/undo`/`/redo`, Auto-Rollover checkpointing, `Ctrl+V` clipboard image paste (Vision), and EVREN (`evren/deepseek-v4.1-flash`) support.

### ⚡ Quick Start

> **Prerequisite:** Make sure **Node.js 22+** is installed (`node -v`). If not: Linux (`nvm install 22`), macOS (`brew install node@22`), Windows (`winget install OpenJS.NodeJS.LTS` or [nodejs.org](https://nodejs.org/)).

```bash
git clone https://github.com/ilhanakd-max/Local_Ajan.git
cd Local_Ajan
npm link          # installs global `locai`, `lokal-ajan`, `localajan`
locai --version   # LocAi (Node.js) v0.7.0-js
locai
```

### 🧩 Key Capabilities
- **Responsive 2-Column Full-Screen TUI & Live Sidebar**: Sticky top session bar, scrollable middle area showing live thinking (`💭 Düşünce süreci`) and tool results (`└─ ✓/✗`), fixed bottom input/status dock, and an automatic right-hand sidebar (`Context`, `Durum`, `Dosyalar`, working directory) on wide terminals (`≥108` columns).
- **Searchable `Ctrl+P` Command & Settings Palette**: Filter commands and models as you type, navigate with `↑/↓`, and toggle modes live with `←/→` (`Standart/Ponytail`, `Self-Review`, `<think>`, `Auto-Rollover`).
- **Ollama KV-Cache Preservation & Clean Abort (`Ctrl+C` / `Esc`)**: `applyStableCompaction` keeps the prompt prefix stable across steps for faster local inference, while `Ctrl+C` / `Esc` aborts only the active generation cleanly without exiting LocAi.
- **Session Productivity Tools**: `/undo` & `/redo` (file + chat history snapshots), `!command` direct shell execution, `@file` context mentions, `/compact`, `/export [file.md]`, and automatic `AGENTS.md` / `LOCAI.md` project instruction loading.
- **Bracketed Paste**: Multi-line pastes collapse into `[Pasted #N ~M lines]` pills and expand cleanly on submit.
- **Auto-Attached Local Files**: Drag-and-drop file paths into the terminal (`'/path/to/Plan.md'`) to auto-attach contents (including `.pdf` via `pdftotext` and `.xlsx/.xls/.ods` via LibreOffice).
- **Persistent `WorkLog` & Nomic Semantic Memory**: `.locai/worklog.jsonl` + **Nomic Embed Text V2 MoE** (`hf.co/nomic-ai/nomic-embed-text-v2-moe-GGUF:Q4_K_M`) with SQLite incremental indexing (`.locai/semantic_memory.db`), hybrid retrieval, and `/memory` / `/semantic` commands.
- **Dynamic Ollama `num_ctx` Auto-Scaling**: Automatically scales context (`4K → 8K / 16K / 32K`) based on workspace size and prompt load.
- **Interactive Orchestrator (`Ctrl+P`) & `/nothink` Mode**: Start/Cancel Brain + Worker 2-step selection from `Ctrl+P`, and toggle `<think>` suppression with `/nothink` or `--nothink`.
- **Tool-Call Repair & Micro-Model Guards**: Handles malformed XML/JSON tool tags, tool/arg aliases (`src/agent/repair.js`), closest-line hints on failed `edit_file`, `keepTail` shell output truncation, missing-file create nudges for `0.5B–4B` models, and `RepetitionLoopGuard`.
- **Tests**: Run `npm test` (116 unit tests via Node's built-in `node --test` runner).

---

<div align="center">
  <sub>MIT License • Built with pure Node.js ESM • <a href="INSTALL.md">Full Installation Guide</a></sub>
</div>
