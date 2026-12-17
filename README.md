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

**LocAi v0.6.0-js**, harici npm bağımlılığı olmadan saf **Node.js 22+ (ESM)** ile çalışan, özellikle **0.6B–4B** arası küçük yerel modellerin gerçek projelerde güvenle kod yazabilmesi, dosya okuyabilmesi ve komut çalıştırabilmesi için tasarlanmış terminal tabanlı bir yapay zeka kodlama ajanıdır.

📦 **Version:** `0.6.0-js` • 📝 **Changelog:** [CHANGES_qwen3.md](CHANGES_qwen3.md) • 📦 **Kurulum:** [INSTALL.md](INSTALL.md)

[🇹🇷 Türkçe Kılavuz](#türkçe-kılavuz) • [🇬🇧 English Guide](#english-guide) • [📦 Kurulum / Install](INSTALL.md) • [🤝 Katkı / Contribute](CONTRIBUTING.md)

</div>

---

<h2 id="türkçe-kılavuz">🇹🇷 Türkçe Kılavuz</h2>

### ✨ Neden LocAi (Node.js v0.6.0-js)?

- **OpenCode Tarzı Tam Ekran TUI**: Alternatif ekran tamponu (`\x1b[?1049h`), mavi/turuncu geometrik `LocAi` logosu, pencere boyutuna göre tam ekrana yayılan duyarlı giriş kartı ve renkli araç/yanıt çıktıları.
- **Otomatik Bağlam Sıfırlama (Auto-Rollover & Checkpoint)**: Küçük modellerde bağlam dolduğunda ilerlemeyi `.locai/checkpoint.json` dosyasına kaydeder, tokenleri sıfırlar ve görev bitene kadar kaldığı yerden devam eder (`/autorollover`, `/resume`, `--no-auto-rollover`).
- **Panodan Görsel Yapıştırma (`Ctrl+V`) & Vision Desteği**: Kopyalanan ekran görüntülerini veya sürükle-bırak görsel dosyalarını (`[Image #1 ~KB]`) görsel destekli modellere (`evren/deepseek-v4.1-flash`, `qwen3-vl`, `gemma3`, `llava`) doğrudan gönderir.
- **EVREN & Hibrit Sağlayıcı Desteği (`Ctrl+P`)**: Yerel **Ollama** modelleri ile **EVREN** (`evren/deepseek-v4.1-flash` — ilk kullanımda API anahtarı ister ve `config.toml`'a kaydeder), **OpenRouter**, **Groq**, **NVIDIA NIM** ve **NineRouter** arasında anında geçiş.

- **Sıfır Bağımlılık, Anında Kurulum**: Saf Node.js 22+ ESM mimarisi (`npm link` ile saniyeler içinde `locai` komutu hazır).
- **OpenCode Tarzı Yapıştırma (Bracketed Paste)**: Çok satırlı veya uzun metinleri terminale yapıştırdığınızda satır sonlarında erken gönderim yapmaz; `[Pasted #1 ~N lines]` pill'i olarak gösterir ve gönderimde tam metne açar.
- **Sürükle-Bırak Dosya Ekleme**: Terminale bıraktığınız dosya yollarını (`'/yol/Plan.md'`) çalışma dizini sandbox'ı içinde otomatik okuyup bağlama ekler (`.pdf` dosyaları `pdftotext` ile, `.xlsx/.xls/.ods` dosyaları LibreOffice ile metne çevrilir).
- **Kalıcı Çalışma Günlüğü (`WorkLog`) & Nomic Semantik Bellek**:
  - `.locai/worklog.jsonl` ile oturum içi adımları kaydeder (`/log`).
  - **Nomic Embed Text V2 MoE** (`hf.co/nomic-ai/nomic-embed-text-v2-moe-GGUF:Q4_K_M`) ile ilk açılışta otomatik kurulur, SQLite (`.locai/semantic_memory.db`) üzerinde artımlı indeksleme, hibrit arama ve kalıcı proje belleği sunar (`/memory`, `/semantic`).
- **Dinamik Ollama `num_ctx` Ölçekleme**: Proje büyüklüğüne ve sohbet yüküne göre bağlam penceresini otomatik `4K → 8K / 16K / 32K` arasında ölçekler.
- **`Ctrl+P` Orkestratör Modu & `/nothink` Modu**: `Ctrl+P` menüsünden **Başlat / İptal Et** ile 1. Beyin + 2. İşçi model seçebilir; `/nothink` veya `--nothink` ile `<think>` düşünme bloklarını kapatabilirsiniz.
- **Küçük Model Onarım & Doğrulama Katmanı**: Bozuk `<tool_call>` etiketlerini, hatalı JSON'ları, eşanlamlı araç adlarını (`repair.js`), kayıp `</think>` bloklarını ve araç çağırmadan *"oluşturuldu/değiştirildi"* diyen halüsinasyonları otomatik yakalayıp düzeltir.
- **Otomatik Onay & Akıcı REPL**: Araç çağrıları varsayılan olarak otomatik onaylanır (`--no-auto-confirm` ile kapatılabilir), görev tamamlandığında yeni komut bekler ve `/exit` ile temiz şekilde kapanır.
- **Hibrit Sağlayıcı Desteği (`Ctrl+P`)**: Yerel **Ollama** modelleri (Qwen3, Gemma 4, LFM3, DeepSeek) ile **OpenRouter**, **Groq**, **NVIDIA NIM** ve **NineRouter** arasında anında geçiş.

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
| `Ctrl+P` | Ok tuşlarıyla interaktif model seçici |
| `Shift+Tab` | Standart / ponytail minimalist mod arasında geçiş |
| `Ctrl+V` | Panodaki görüntüyü prompt'a yapıştır (Vision modelleri) |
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

### 🎯 What is LocAi v0.6.0-js?
LocAi is a **zero-dependency Node.js (ESM)** local AI coding agent engineered specifically to make small local LLMs (`0.6B–4B`) reliable on real codebases — now featuring an OpenCode-style full-screen TUI, Auto-Rollover checkpointing, `Ctrl+V` clipboard image paste (Vision), and EVREN (`evren/deepseek-v4.1-flash`) support.

### ⚡ Quick Start

> **Prerequisite:** Make sure **Node.js 22+** is installed (`node -v`). If not: Linux (`nvm install 22`), macOS (`brew install node@22`), Windows (`winget install OpenJS.NodeJS.LTS` or [nodejs.org](https://nodejs.org/)).

```bash
git clone https://github.com/ilhanakd-max/Local_Ajan.git
cd Local_Ajan
npm link          # installs global `locai`, `lokal-ajan`, `localajan`
locai --version   # LocAi (Node.js) v0.6.0-js
locai
```

### 🧩 Key Capabilities
- **OpenCode-Style Bracketed Paste**: Multi-line pastes collapse into `[Pasted #N ~M lines]` pills and expand cleanly on submit.
- **Auto-Attached Local Files**: Drag-and-drop file paths into the terminal (`'/path/to/Plan.md'`) to auto-attach contents (including `.pdf` via `pdftotext` and `.xlsx/.xls/.ods` via LibreOffice).
- **Persistent `WorkLog` & Nomic Semantic Memory**: `.locai/worklog.jsonl` + **Nomic Embed Text V2 MoE** (`hf.co/nomic-ai/nomic-embed-text-v2-moe-GGUF:Q4_K_M`) with SQLite incremental indexing (`.locai/semantic_memory.db`), hybrid retrieval, and `/memory` / `/semantic` commands.
- **Dynamic Ollama `num_ctx` Auto-Scaling**: Automatically scales context (`4K → 8K / 16K / 32K`) based on workspace size and prompt load.
- **Interactive Orchestrator (`Ctrl+P`) & `/nothink` Mode**: Start/Cancel Brain + Worker 2-step selection from `Ctrl+P`, and toggle `<think>` suppression with `/nothink` or `--nothink`.
- **Tool-Call Repair & Guards**: Handles malformed XML/JSON tool tags, tool/arg aliases (`src/agent/repair.js`), closest-line hints on failed `edit_file`, `keepTail` shell output truncation, hallucinated write/edit nudges, and `RepetitionLoopGuard`.
- **Tests**: Run `npm test` (97 unit tests via Node's built-in `node --test` runner).

---

<div align="center">
  <sub>MIT License • Built with pure Node.js ESM • <a href="INSTALL.md">Full Installation Guide</a></sub>
</div>
