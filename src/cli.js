import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { parseArgs } from "node:util";
import { loadConfig, loadState, saveConfigValue, saveState } from "./config.js";
import { listOllamaModels } from "./llm/ollamaClient.js";
import { resolveProvider } from "./llm/openaiCompatClient.js";
import { isEmbeddingOnlyModel } from "./llm/modelProfiles.js";
import { AgentLoop } from "./agent/loop.js";
import { buildResumePrompt, estimateTokens, loadCheckpoint } from "./agent/checkpoint.js";
import { saveSession, loadSession, listSessions } from "./agent/session.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getSafePath } from "./safety/sandbox.js";
import { RunShellTool } from "./tools/shellTool.js";
import {
  ansi,
  getTermWidth,
  padRightVisible,
  renderLocAiLogo,
  renderSessionHeader,
  renderUserMessageCard,
  stripAnsi,
  truncateVisible,
} from "./ui/ansi.js";
import { selectWithArrows } from "./ui/selector.js";
import { readPromptInput } from "./ui/promptInput.js";
import { LocAiTui } from "./ui/tui.js";
import { checkOllamaEmbeddingStatus, ensureEmbeddingModel } from "./llm/embeddingClient.js";

const VERSION = "0.7.0-js";

function printHelp() {
  console.log(`
${ansi.boldCyan("LocAi (Node.js)")} v${VERSION} — Gizlilik odaklı yerel AI kodlama ajanı

Kullanım:
  locai [seçenekler]

Seçenekler:
  -m, --model <ad>       Kullanılacak model (örn. qwen3:1.7b, evren/deepseek-v4.1-flash, openrouter/free, groq/...)
  -w, --worker <ad>      Orkestratör modu için alt-işçi (worker) modeli
      --host <url>       Ollama adresi (varsayılan: http://localhost:11434)
      --workdir <dizin>  Çalışma dizini (varsayılan: mevcut dizin)
  -p, --prompt <metin>   Tek seferlik görev çalıştır ve çık
  -y, --auto-confirm     Dosya yazma/düzenleme ve shell komutlarını otomatik onayla (varsayılan: açık; kapatmak için --no-auto-confirm)
      --ponytail         Minimalist kodlama modu (sıfır aşırı mühendislik)
      --nothink          Düşünme (<think>) modunu kapat (/no_think)
      --no-plan-mode     Hafif planlama modunu kapat (varsayılan: açık)
      --no-auto-rollover Bağlam dolduğunda otomatik checkpoint & sıfırlamayı kapat (varsayılan: açık)
      --no-self-review   Kod yazma sonrası otomatik öz-denetimi kapat (varsayılan: açık)
      --session <ad>     Kayıtlı oturumu yükle
  -v, --version          Sürüm bilgisini göster
  -h, --help             Yardım mesajını göster

REPL Komutları:
  /help                  Komutları listele
  /model [ad]            Model seçiciyi aç (veya Ctrl+P) / model değiştir
  /clear                 Sohbet geçmişini temizle
  /undo                  Son turdaki dosya ve mesaj değişikliğini geri al
  /redo                  Geri alınan son turu yeniden uygula
  /compact               Eski araç çıktılarını sıkıştırıp bağlamı hafiflet
  /export [dosya.md]     Sohbeti Markdown dosyası olarak dışa aktar
  !<komut>               Modeli kullanmadan doğrudan terminal komutu çalıştır
  @<dosya>               Dosya içeriğini isteme otomatik ekle
  /history               Mesaj sayısını ve aktif modeli göster
  /save <ad>             Oturumu kaydet
  /load <ad>             Oturumu yükle
  /sessions              Kayıtlı oturumları listele
  /ponytail              Ponytail (minimalist) modunu aç/kapat
  /plan [on|off]         Hafif planlama modunu aç/kapat
  /nothink               Düşünme (<think>) modunu aç/kapat
  /autorollover [on|off] Bağlam dolduğunda otomatik sıfırlama & devam etmeyi aç/kapat
  /selfreview [on|off]   Kod yazma sonrası otomatik öz-denetimi aç/kapat
  /resume                Son kaydedilen checkpoint'ten devam et
  /log [clear]           Çalışma günlüğünü göster (veya temizle)
  /memory <alt-komut>    Semantik bellek (status|index|rebuild|clear|search|enable|disable)
  /semantic <alt-komut>  Semantik arama (status|search <sorgu>)
  /exit                  Çıkış yap
`);
}

export function buildModelChoices(config, ollamaModels, currentModel) {
  const seen = new Set();
  const items = [];
  const pushItem = (value, tag = "") => {
    if (!value || seen.has(value)) return;
    seen.add(value);
    items.push({
      value,
      label: tag ? `${value} ${ansi.dim(`[${tag}]`)}` : value,
    });
  };

  for (const m of ollamaModels) {
    if (isEmbeddingOnlyModel(m)) continue;
    pushItem(m, "Ollama");
  }
  if (config.openrouter_api_key) pushItem("openrouter/free", "OpenRouter");
  if (config.groq_api_key) pushItem("groq/llama-3.3-70b-versatile", "Groq");
  if (config.ninerouter_api_key) pushItem("ninerouter/default", "NineRouter");
  if (config.nvidia_api_key) pushItem("nvidia/meta/llama-3.3-70b-instruct", "NVIDIA");
  pushItem("evren/deepseek-v4.1-flash", config.evren_api_key ? "EVREN" : "EVREN · API");
  if (!isEmbeddingOnlyModel(currentModel)) pushItem(currentModel, "Aktif");

  return items;
}

function persistModeSetting(config, key, value) {
  if (config) config[key] = value;
  try {
    saveConfigValue(key, value);
  } catch {
    // ignore config write errors
  }
}

export async function ensureProviderApiKey(
  modelName,
  config,
  { promptFn = null, saveConfigFn = saveConfigValue, configPath = null, quiet = false } = {}
) {
  const prov = resolveProvider(modelName, config);
  if (!prov || prov.apiKey || prov.prefix === "ninerouter/") return true;

  let rawKey = "";
  if (promptFn) {
    rawKey = await promptFn(prov);
  } else if (input.isTTY) {
    input.resume();
    const rl = readline.createInterface({ input, output });
    try {
      rawKey = await rl.question(
        `${ansi.boldYellow("🔑")} ${prov.displayName} API anahtarını girin (iptal için boş bırakın): `
      );
    } finally {
      rl.close();
    }
  }

  const key = String(rawKey || "").trim();
  if (!key) {
    if (!quiet) {
      if (!input.isTTY && !promptFn) {
        console.log(
          ansi.red(
            `✗ ${prov.displayName} API anahtarı eksik. ${prov.envKey} ortam değişkenini ayarlayın veya config.toml dosyasına ${prov.configKey} ekleyin.`
          )
        );
      } else {
        console.log(ansi.yellow(`! ${prov.displayName} API anahtarı girilmedi.`));
      }
    }
    return false;
  }

  config[prov.configKey] = key;
  const savedPath = saveConfigFn(prov.configKey, key, configPath);
  if (!quiet) {
    console.log(ansi.green(`✓ ${prov.displayName} API anahtarı kaydedildi (${savedPath}).`));
  }
  return true;
}

export function pickFallbackChatModel(ollamaModels = [], preferred = "qwen3:1.7b") {
  const chatModels = ollamaModels.filter((m) => m && !isEmbeddingOnlyModel(m));
  const cleanPreferred = isEmbeddingOnlyModel(preferred) ? "" : String(preferred || "").trim();
  if (cleanPreferred && /^(groq|openrouter|ninerouter|nvidia|evren)\//i.test(cleanPreferred)) {
    return cleanPreferred;
  }
  if (cleanPreferred && (chatModels.includes(cleanPreferred) || chatModels.length === 0)) {
    return cleanPreferred;
  }
  return chatModels[0] || cleanPreferred || "qwen3:1.7b";
}

async function openInteractiveModelSelector(agent, config, pauseReadline, { maxWidth = 76 } = {}) {
  const ollamaModels = await listOllamaModels(config.ollama_host);
  const modelChoices = buildModelChoices(config, ollamaModels, agent.modelName);
  if (!modelChoices.length) {
    console.log(ansi.dim("  (Ollama'ya ulaşılamadı veya yüklü model yok)"));
    return;
  }

  if (input.isTTY) {
    if (pauseReadline) pauseReadline();
    const orchStatus = agent.workerModel
      ? ansi.boldGreen(`Aktif · İşçi: ${agent.workerModel}`)
      : ansi.dim("Kapalı");
    const menuChoices = [
      {
        value: "__ORCHESTRATOR_MENU__",
        label: `${ansi.boldYellow("⚡ Orkestratör Modu")} [${orchStatus}]`,
      },
      ...modelChoices,
    ];

    const chosen = await selectWithArrows("Model Seçin:", menuChoices, agent.modelName, { maxWidth });
    if (chosen === "__ORCHESTRATOR_MENU__") {
      const action = await selectWithArrows("Orkestratör Modu:", [
        { value: "start", label: `${ansi.boldGreen("▶ Başlat")} ${ansi.dim("(1. Beyin · 2. İşçi model seç)")}` },
        { value: "cancel", label: `${ansi.red("✕ İptal Et")} ${ansi.dim("(Orkestratör modunu kapat)")}` },
      ], null, { maxWidth });
      if (action === "cancel") {
        agent.setWorkerModel(null);
        saveState({ worker_model: null });
        console.log(ansi.green(`✓ Orkestratör modu kapatıldı (tekli model: ${agent.modelName}).`));
        return;
      }
      if (action === "start") {
        const brain = await selectWithArrows("1/2 · Beyin (Brain) Modeli Seçin:", modelChoices, agent.modelName, { maxWidth });
        if (!brain) {
          console.log(ansi.dim("Orkestratör seçimi iptal edildi."));
          return;
        }
        if (!(await ensureProviderApiKey(brain, config))) return;
        const worker = await selectWithArrows(
          "2/2 · İşçi (Worker) Modeli Seçin:",
          modelChoices,
          agent.workerModel || brain,
          { maxWidth }
        );
        if (!worker) {
          console.log(ansi.dim("Orkestratör seçimi iptal edildi."));
          return;
        }
        if (!(await ensureProviderApiKey(worker, config))) return;
        agent.setModel(brain);
        agent.setWorkerModel(worker);
        saveState({ model: brain, worker_model: worker });
        console.log(ansi.green("✓ Orkestratör modu başlatıldı!"));
        console.log(`  ${ansi.cyan("Beyin:")} ${brain}`);
        console.log(`  ${ansi.yellow("İşçi:")}  ${worker}`);
      } else {
        console.log(ansi.dim("Orkestratör menüsünden çıkıldı."));
      }
      return;
    }

    if (chosen) {
      if (!(await ensureProviderApiKey(chosen, config))) return;
      agent.setModel(chosen);
      saveState({ model: chosen });
      console.log(ansi.green(`✓ Model değiştirildi: ${chosen}`));
    } else {
      console.log(ansi.dim("Model seçimi iptal edildi."));
    }
    return;
  }

  console.log(ansi.boldCyan("Kullanılabilir Modeller:"));
  for (const c of modelChoices) {
    const mark = c.value === agent.modelName ? ansi.boldGreen(" ◄ aktif") : "";
    console.log(`  - ${c.label}${mark}`);
  }
  console.log(ansi.dim("Değiştirmek için: /model <model_adı>"));
}

export function exportHistoryToMarkdown(messages = [], { modelName = "", workdir = "" } = {}) {
  const lines = ["# LocAi Oturum Dışa Aktarımı", ""];
  if (modelName) lines.push(`- **Model:** \`${modelName}\``);
  if (workdir) lines.push(`- **Dizin:** \`${workdir}\``);
  lines.push(`- **Tarih:** ${new Date().toISOString()}`, "");

  for (const msg of messages) {
    if (!msg || msg.role === "system") continue;
    const heading = msg.role === "user" ? "## Kullanıcı" : "## Asistan";
    lines.push(heading, "", String(msg.content ?? "").trim(), "");
  }
  return lines.join("\n").trim() + "\n";
}

async function handleSlashCommand(line, agent, config, pauseReadline) {
  const parts = line.trim().split(/\s+/);
  const cmd = parts[0].toLowerCase();
  const arg = parts.slice(1).join(" ").trim();

  if (cmd === "/exit" || cmd === "/quit") return "EXIT";
  if (cmd === "/help") {
    printHelp();
    return "HANDLED";
  }
  if (cmd === "/clear") {
    agent.history.clear();
    console.log(ansi.green("✓ Sohbet geçmişi temizlendi."));
    return "HANDLED";
  }
  if (cmd === "/undo") {
    const res = agent.undoLastTurn();
    if (!res.ok) {
      console.log(ansi.yellow("Geri alınacak işlem yok."));
      return "HANDLED";
    }
    const fileNote = res.restoredFiles.length
      ? ` (${res.restoredFiles.length} dosya geri yüklendi: ${res.restoredFiles.join(", ")})`
      : "";
    console.log(ansi.green(`✓ Son tur geri alındı${fileNote}.`));
    return "HANDLED";
  }
  if (cmd === "/redo") {
    const res = agent.redoLastTurn();
    if (!res.ok) {
      console.log(ansi.yellow("Yinelenecek işlem yok."));
      return "HANDLED";
    }
    const fileNote = res.restoredFiles.length
      ? ` (${res.restoredFiles.length} dosya güncellendi: ${res.restoredFiles.join(", ")})`
      : "";
    console.log(ansi.green(`✓ Son tur yeniden uygulandı${fileNote}.`));
    return "HANDLED";
  }
  if (cmd === "/compact") {
    const res = agent.compactContext();
    console.log(ansi.green(`✓ Bağlam sıkıştırıldı: ~${res.beforeTokens} → ~${res.afterTokens} token (tasarruf: ~${res.savedTokens} token).`));
    return "HANDLED";
  }
  if (cmd === "/export") {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const defaultName = `locai-chat-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}.md`;
    const targetName = arg || defaultName;
    try {
      const safePath = getSafePath(targetName, agent.workdir);
      fs.mkdirSync(path.dirname(safePath), { recursive: true });
      const md = exportHistoryToMarkdown(agent.history.getMessages(), {
        modelName: agent.modelName,
        workdir: agent.workdir,
      });
      fs.writeFileSync(safePath, md, "utf8");
      const rel = path.relative(agent.workdir, safePath) || path.basename(safePath);
      console.log(ansi.green(`✓ Sohbet dışa aktarıldı: ${rel}`));
    } catch (err) {
      console.log(ansi.red(`✗ Dışa aktarma hatası: ${err.message}`));
    }
    return "HANDLED";
  }
  if (cmd === "/history") {
    console.log(
      `${ansi.cyan("Model:")} ${agent.modelName} | ${ansi.cyan("Mesajlar:")} ${agent.history.getMessages().length} | ${ansi.cyan("Ponytail:")} ${agent.ponytailMode ? "Açık" : "Kapalı"} | ${ansi.cyan("Auto-Rollover:")} ${agent.autoRollover ? "Açık" : "Kapalı"}`
    );
    return "HANDLED";
  }
  if (cmd === "/ponytail") {
    agent.setPonytailMode(!agent.ponytailMode);
    persistModeSetting(config, "ponytail_mode", agent.ponytailMode);
    console.log(ansi.green(`✓ Ponytail modu: ${agent.ponytailMode ? "Açık" : "Kapalı"}`));
    return "HANDLED";
  }
  if (cmd === "/plan") {
    const sub = arg.toLowerCase();
    if (sub === "on" || sub === "aç" || sub === "ac") {
      agent.setPlanMode(true);
    } else if (sub === "off" || sub === "kapat") {
      agent.setPlanMode(false);
    } else {
      agent.setPlanMode(!agent.planMode);
    }
    persistModeSetting(config, "plan_mode", agent.planMode);
    console.log(ansi.green(`✓ Ön planlama (Plan modu): ${agent.planMode ? "Açık" : "Kapalı"}`));
    return "HANDLED";
  }
  if (cmd === "/nothink") {
    agent.setNothinkMode(!agent.nothinkMode);
    persistModeSetting(config, "nothink_mode", agent.nothinkMode);
    console.log(ansi.green(`✓ Nothink modu: ${agent.nothinkMode ? "Açık (düşünme kapalı)" : "Kapalı"}`));
    return "HANDLED";
  }
  if (cmd === "/autorollover") {
    const sub = arg.toLowerCase();
    if (sub === "on" || sub === "aç" || sub === "ac") {
      agent.setAutoRollover(true);
    } else if (sub === "off" || sub === "kapat") {
      agent.setAutoRollover(false);
    } else if (sub === "status" || sub === "durum") {
      console.log(ansi.cyan(`Auto-Rollover: ${agent.autoRollover ? "Açık" : "Kapalı"} (eşik: %${Math.round(agent.rolloverThreshold * 100)}, maks: ${agent.maxRollovers})`));
      return "HANDLED";
    } else {
      agent.setAutoRollover(!agent.autoRollover);
    }
    persistModeSetting(config, "auto_rollover", agent.autoRollover);
    console.log(ansi.green(`✓ Auto-Rollover: ${agent.autoRollover ? "Açık" : "Kapalı"}`));
    return "HANDLED";
  }
  if (cmd === "/selfreview") {
    const sub = arg.toLowerCase();
    if (sub === "on" || sub === "aç" || sub === "ac") {
      agent.setSelfReview(true);
    } else if (sub === "off" || sub === "kapat") {
      agent.setSelfReview(false);
    } else {
      agent.setSelfReview(!agent.selfReview);
    }
    persistModeSetting(config, "self_review", agent.selfReview);
    console.log(ansi.green(`✓ Öz-denetim (Self-Review): ${agent.selfReview ? "Açık" : "Kapalı"}`));
    return "HANDLED";
  }
  if (cmd === "/resume") {
    const cp = loadCheckpoint(agent.workdir);
    if (!cp) {
      console.log(ansi.yellow("Kaydedilmiş bir checkpoint bulunamadı."));
      return "HANDLED";
    }
    agent.history.clear();
    console.log(ansi.boldCyan(`↻ Checkpoint #${cp.rolloverCount || 1} yüklendi, kaldığı yerden devam ediliyor...`));
    await agent.runTurn(buildResumePrompt(cp));
    return "HANDLED";
  }
  if (cmd === "/log") {
    if (arg.toLowerCase() === "clear") {
      agent.workLog.clear();
      console.log(ansi.green("✓ Çalışma günlüğü temizlendi."));
      return "HANDLED";
    }
    const entries = agent.workLog.getEntries(20);
    if (!entries.length) {
      console.log(ansi.dim("  (Çalışma günlüğü henüz boş)"));
      return "HANDLED";
    }
    console.log(ansi.boldCyan("Çalışma Günlüğü (son 20 kayıt):"));
    for (const e of entries) {
      console.log(`  ${ansi.gray(`[${e.ts}]`)} ${ansi.boldYellow(`[${e.kind}]`)} ${e.summary}`);
    }
    return "HANDLED";
  }
  if (cmd === "/memory" || cmd === "/semantic") {
    const subParts = arg.split(/\s+/).filter(Boolean);
    const sub = (subParts[0] || "status").toLowerCase();
    const rest = subParts.slice(1).join(" ").trim();
    const mem = agent.semanticMemory;

    if (sub === "enable") {
      mem.enabled = true;
      console.log(ansi.green("✓ Semantik bellek etkinleştirildi."));
      return "HANDLED";
    }
    if (sub === "disable") {
      mem.enabled = false;
      console.log(ansi.yellow("✓ Semantik bellek devre dışı bırakıldı."));
      return "HANDLED";
    }
    if (sub === "clear") {
      mem.clearAll();
      console.log(ansi.green("✓ Proje semantik indeksi ve belleği temizlendi."));
      return "HANDLED";
    }
    if (sub === "index" || sub === "rebuild") {
      const init = await ensureEmbeddingModel({
        model: mem.model,
        host: mem.host,
        autoInstall: config.embedding?.auto_install ?? true,
        quiet: false,
      });
      if (!init.ok) return "HANDLED";
      const res = await mem.indexWorkspace({ force: sub === "rebuild" });
      if (res.ok) {
        console.log(
          ansi.green(
            `✓ İndeksleme tamamlandı: ${res.indexed} yeni/güncel, ${res.skipped} değişmedi, ${res.deleted} silindi (${res.chunks} parça).`
          )
        );
      } else {
        console.log(ansi.yellow(`! İndeksleme durduruldu: ${res.reason}`));
      }
      return "HANDLED";
    }
    if (sub === "search") {
      if (!rest) {
        console.log(ansi.dim(`Kullanım: ${cmd} search <sorgu>`));
        return "HANDLED";
      }
      const hits = await mem.search(rest);
      if (!hits.length) {
        console.log(ansi.dim("  (Eşleşen sonuç bulunamadı)"));
        return "HANDLED";
      }
      console.log(ansi.boldCyan(`Semantik Sonuçlar ('${rest}'):`));
      for (const h of hits) {
        const snippet = h.content.split("\n").slice(0, 2).join(" ").trim().slice(0, 110);
        console.log(`  ${ansi.green(h.file_path)}:${h.line_start}-${h.line_end} ${ansi.dim(`(${h.score.toFixed(2)})`)} ${snippet}`);
      }
      return "HANDLED";
    }
    // status
    const st = mem.getStatus();
    const ollamaSt = await checkOllamaEmbeddingStatus({ model: mem.model, host: mem.host });
    console.log(ansi.boldCyan("Semantik Bellek Durumu:"));
    console.log(`  Durum:          ${st.enabled ? ansi.green("Etkin") : ansi.yellow("Devre dışı")}`);
    console.log(`  Embedding Model:${st.model}`);
    console.log(`  Ollama:         ${ollamaSt.reachable ? (ollamaSt.installed ? ansi.green("Bağlı & Hazır") : ansi.yellow("Bağlı (Model eksik)")) : ansi.red("Ulaşılamıyor")}`);
    console.log(`  İndekslenen:    ${st.indexedFiles} dosya, ${st.indexedChunks} parça, ${st.memories} proje belleği`);
    console.log(`  Son İndeks:     ${st.lastIndexedAt || "Henüz yok"}`);
    console.log(`  Depolama:       ${(st.storageBytes / 1024).toFixed(1)} KB (${st.dbPath})`);
    return "HANDLED";
  }
  if (cmd === "/save") {
    if (!arg) {
      console.log(ansi.yellow("Kullanım: /save <oturum_adı>"));
      return "HANDLED";
    }
    const file = saveSession(arg, {
      model: agent.modelName,
      messages: agent.history.getMessages(),
      workdir: agent.workdir,
    });
    console.log(ansi.green(`✓ Oturum kaydedildi: ${file}`));
    return "HANDLED";
  }
  if (cmd === "/load") {
    if (!arg) {
      console.log(ansi.yellow("Kullanım: /load <oturum_adı>"));
      return "HANDLED";
    }
    const data = loadSession(arg);
    if (!data) {
      console.log(ansi.red(`✗ Oturum bulunamadı: ${arg}`));
      return "HANDLED";
    }
    agent.history.messages = data.messages || [];
    agent.history.compactCut = 0;
    if (data.model && !isEmbeddingOnlyModel(data.model)) agent.setModel(data.model);
    console.log(ansi.green(`✓ Oturum yüklendi: ${arg} (${agent.history.getMessages().length} mesaj)`));
    return "HANDLED";
  }
  if (cmd === "/sessions") {
    const items = listSessions();
    if (!items.length) {
      console.log(ansi.dim("Kayıtlı oturum yok."));
    } else {
      for (const s of items) {
        console.log(`- ${ansi.boldCyan(s.name)} (${s.model}, ${s.messageCount} mesaj)`);
      }
    }
    return "HANDLED";
  }
  if (cmd === "/model") {
    if (arg) {
      if (isEmbeddingOnlyModel(arg)) {
        console.log(
          ansi.red(
            `✗ '${arg}' bir embedding (vektör) modelidir, sohbet/kodlama desteklemez. Lütfen bir sohbet modeli seçin (/model).`
          )
        );
        return "HANDLED";
      }
      if (!(await ensureProviderApiKey(arg, config))) return "HANDLED";
      agent.setModel(arg);
      saveState({ model: arg });
      console.log(ansi.green(`✓ Model değiştirildi: ${arg}`));
      return "HANDLED";
    }
    await openInteractiveModelSelector(agent, config, pauseReadline);
    return "HANDLED";
  }

  console.log(ansi.yellow(`Bilinmeyen komut: ${cmd}. Yardım için /help yazın.`));
  return "HANDLED";
}

function formatShortDir(dir) {
  const home = os.homedir();
  return dir.startsWith(home) ? "~" + dir.slice(home.length) : dir;
}

function buildPanelConfig(agent, { isHome = false, tui = null } = {}) {
  const cols = output.columns || 80;
  const rows = output.rows || 24;
  const width = isHome ? Math.max(46, cols - 4) : (tui ? tui.getLayout().mainWidth : Math.max(46, cols - 2));
  const leftPad = isHome ? "  " : "";
  const accent = agent.ponytailMode ? ansi.magenta : ansi.accentBlue;
  const modeLabel = agent.ponytailMode ? "ponytail" : "standart";

  let metaLine = `  ${accent(agent.ponytailMode ? "Ponytail" : "Build")} ${ansi.gray("·")} ${ansi.boldWhite(agent.modelName)} ${ansi.gray(modeLabel)}`;
  if (agent.workerModel) metaLine += ` ${ansi.gray("·")} ${ansi.yellow(`orch:${agent.workerModel}`)}`;
  if (agent.nothinkMode) metaLine += ` ${ansi.gray("·")} ${ansi.cyan("nothink")}`;

  const hintLeft = ansi.gray(formatShortDir(agent.workdir));
  let hintRight;
  if (isHome) {
    hintRight = `${ansi.boldWhite("shift+tab")} ${ansi.gray("mod")}   ${ansi.boldWhite("ctrl+p")} ${ansi.gray("komutlar")}`;
  } else {
    const usedTokens = estimateTokens(agent.history.getMessages());
    const maxCtx = Math.max(1, agent.activeNumCtx || 4096);
    const pct = Math.min(100, Math.round((usedTokens / maxCtx) * 100));
    const kStr = `${(usedTokens / 1000).toFixed(1)}K (${pct}%)`;
    hintRight = `${ansi.gray(kStr)}   ${ansi.boldWhite("ctrl+p")} ${ansi.gray("komutlar")}`;
  }

  const cfg = {
    width,
    leftPad,
    accent,
    placeholder: isHome ? 'Herhangi bir şey sor... "kodu incele" veya "/help"' : "",
    metaLine,
    hintLeft,
    hintRight,
    fixedDockTop: !isHome && tui ? tui.getLayout().dockTop : null,
  };

  if (isHome && input.isTTY && output.isTTY) {
    const topPad = Math.max(1, Math.floor((rows - 15) / 2));
    const footerGapRows = Math.max(1, rows - topPad - 15);
    const rolloverNote = agent.autoRollover ? "" : ansi.gray(" · rollover:off");
    const footLeft = `  ${ansi.green("◉")} ${ansi.boldWhite("Hazır")} ${ansi.gray("/help")}${rolloverNote}`;
    const footRight = ansi.gray(VERSION);
    const footGap = Math.max(2, cols - 2 - stripAnsi(footLeft).length - stripAnsi(footRight).length);
    cfg.footerGapRows = footerGapRows;
    cfg.footerLine = `${footLeft}${" ".repeat(footGap)}${footRight}`;
    cfg.onResize = () => renderHomeScreenHeader(agent);
  }

  return cfg;
}

async function openCommandPalette(agent, config, pauseReadline, { maxWidth = 76 } = {}) {
  const badge = (on, onLabel = "Açık", offLabel = "Kapalı") =>
    on ? ansi.boldGreen(`[◀ ${onLabel} ▶]`) : ansi.gray(`[◀ ${offLabel} ▶]`);
  const items = [
    { value: "__MODEL__", label: `Model Değiştir ${ansi.dim(`[${agent.modelName}]`)}` },
    {
      value: "__PONYTAIL__",
      label: "Mod Değiştir: Build / Ponytail standart",
      getLabel: () => `Mod: Build / Ponytail ${badge(agent.ponytailMode, "Ponytail", "Standart")}`,
      onToggle: () => {
        agent.setPonytailMode(!agent.ponytailMode);
        persistModeSetting(config, "ponytail_mode", agent.ponytailMode);
      },
    },
    {
      value: "__PLAN__",
      label: "Ön Planlama (Plan Modu) plan",
      getLabel: () => `Ön Planlama (Plan) ${badge(agent.planMode)}`,
      onToggle: () => {
        agent.setPlanMode(!agent.planMode);
        persistModeSetting(config, "plan_mode", agent.planMode);
      },
    },
    {
      value: "__SELFREVIEW__",
      label: "Öz-Denetim (Self-Review)",
      getLabel: () => `Öz-Denetim (Self-Review) ${badge(agent.selfReview)}`,
      onToggle: () => {
        agent.setSelfReview(!agent.selfReview);
        persistModeSetting(config, "self_review", agent.selfReview);
      },
    },
    {
      value: "__NOTHINK__",
      label: "Düşünme (<think>) nothink",
      getLabel: () => `Düşünme (<think>) ${badge(!agent.nothinkMode)}`,
      onToggle: () => {
        agent.setNothinkMode(!agent.nothinkMode);
        persistModeSetting(config, "nothink_mode", agent.nothinkMode);
      },
    },
    {
      value: "__ROLLOVER__",
      label: "Otomatik Bağlam Yenileme rollover",
      getLabel: () => `Otomatik Bağlam Yenileme ${badge(agent.autoRollover)}`,
      onToggle: () => {
        agent.setAutoRollover(!agent.autoRollover);
        persistModeSetting(config, "auto_rollover", agent.autoRollover);
      },
    },
    { value: "__CLEAR__", label: "Yeni Oturum (/clear)" },
    { value: "__UNDO__", label: "Geri Al (/undo)" },
    { value: "__REDO__", label: "Yinele (/redo)" },
    { value: "__COMPACT__", label: "Bağlamı Sıkıştır (/compact)" },
    { value: "__EXPORT__", label: "Markdown Dışa Aktar (/export)" },
    { value: "__LOG__", label: "Çalışma Günlüğü (/log)" },
    { value: "__HELP__", label: "Yardım (/help)" },
    { value: "__EXIT__", label: "Çıkış (/exit)" },
  ];
  const picked = await selectWithArrows("Komutlar (Ctrl+P)", items, null, {
    searchable: true,
    placeholder: "Komut ara...",
    maxWidth,
  });
  if (!picked) return "HANDLED";
  if (picked === "__MODEL__") {
    await openInteractiveModelSelector(agent, config, pauseReadline, { maxWidth });
    return "HANDLED";
  }
  if (picked === "__PONYTAIL__") {
    agent.setPonytailMode(!agent.ponytailMode);
    persistModeSetting(config, "ponytail_mode", agent.ponytailMode);
    console.log(ansi.green(`✓ Ponytail modu: ${agent.ponytailMode ? "Açık" : "Kapalı"}`));
    return "HANDLED";
  }
  if (picked === "__PLAN__") {
    agent.setPlanMode(!agent.planMode);
    persistModeSetting(config, "plan_mode", agent.planMode);
    console.log(ansi.green(`✓ Ön planlama (Plan modu): ${agent.planMode ? "Açık" : "Kapalı"}`));
    return "HANDLED";
  }
  if (picked === "__SELFREVIEW__") {
    agent.setSelfReview(!agent.selfReview);
    persistModeSetting(config, "self_review", agent.selfReview);
    console.log(ansi.green(`✓ Öz-denetim: ${agent.selfReview ? "Açık" : "Kapalı"}`));
    return "HANDLED";
  }
  if (picked === "__NOTHINK__") {
    agent.setNothinkMode(!agent.nothinkMode);
    persistModeSetting(config, "nothink_mode", agent.nothinkMode);
    console.log(ansi.green(`✓ Düşünme (<think>): ${agent.nothinkMode ? "Kapalı" : "Açık"}`));
    return "HANDLED";
  }
  if (picked === "__ROLLOVER__") {
    agent.setAutoRollover(!agent.autoRollover);
    persistModeSetting(config, "auto_rollover", agent.autoRollover);
    console.log(ansi.green(`✓ Otomatik bağlam yenileme: ${agent.autoRollover ? "Açık" : "Kapalı"}`));
    return "HANDLED";
  }
  if (picked === "__CLEAR__") {
    await handleSlashCommand("/clear", agent, config, pauseReadline);
    return "CLEAR";
  }
  if (picked === "__UNDO__") {
    await handleSlashCommand("/undo", agent, config, pauseReadline);
    return "HANDLED";
  }
  if (picked === "__REDO__") {
    await handleSlashCommand("/redo", agent, config, pauseReadline);
    return "HANDLED";
  }
  if (picked === "__COMPACT__") {
    await handleSlashCommand("/compact", agent, config, pauseReadline);
    return "HANDLED";
  }
  if (picked === "__EXPORT__") {
    await handleSlashCommand("/export", agent, config, pauseReadline);
    return "HANDLED";
  }
  if (picked === "__LOG__") {
    await handleSlashCommand("/log", agent, config, pauseReadline);
    return "HANDLED";
  }
  if (picked === "__HELP__") {
    printHelp();
    return "HANDLED";
  }
  if (picked === "__EXIT__") {
    return "EXIT";
  }
  return "HANDLED";
}

function renderHomeScreenHeader(agent) {
  if (!input.isTTY || !output.isTTY) {
    console.log(`LocAi v${VERSION} · ${agent.modelName} (${formatShortDir(agent.workdir)})`);
    return;
  }
  const cols = output.columns || 80;
  const rows = output.rows || 24;
  const topPad = Math.max(1, Math.floor((rows - 15) / 2));

  output.write("\x1b[2J\x1b[H");
  if (topPad > 0) output.write("\n".repeat(topPad));
  for (const row of renderLocAiLogo(cols)) {
    output.write(`${row}\n`);
  }
  output.write("\n\n");
}

export async function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      model: { type: "string", short: "m" },
      worker: { type: "string", short: "w" },
      host: { type: "string" },
      workdir: { type: "string" },
      prompt: { type: "string", short: "p" },
      "auto-confirm": { type: "boolean", short: "y", default: true },
      ponytail: { type: "boolean" },
      nothink: { type: "boolean" },
      "plan-mode": { type: "boolean" },
      "auto-rollover": { type: "boolean" },
      "self-review": { type: "boolean" },
      session: { type: "string" },
      version: { type: "boolean", short: "v", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: true,
    allowNegative: true,
  });

  if (values.version) {
    console.log(`LocAi (Node.js) v${VERSION}`);
    return;
  }
  if (values.help) {
    printHelp();
    return;
  }

  const config = loadConfig();
  const host = values.host || config.ollama_host;
  const workdir = values.workdir || process.cwd();

  const savedState = loadState();
  const rawSavedModel = savedState.model || savedState.last_model || "";
  let modelName = values.model || config.default_model;
  const hadEmbeddingModel =
    isEmbeddingOnlyModel(modelName) || (!values.model && isEmbeddingOnlyModel(rawSavedModel));

  if (hadEmbeddingModel || (!values.model && !/^(groq|openrouter|ninerouter|nvidia|evren)\//i.test(modelName))) {
    const ollamaModels = await listOllamaModels(host);
    const resolved = pickFallbackChatModel(ollamaModels, modelName);
    if (hadEmbeddingModel) {
      const badName = isEmbeddingOnlyModel(modelName) ? modelName : rawSavedModel;
      console.log(
        ansi.yellow(`⚠ '${badName}' bir embedding modeli olduğu için sohbet modeline geçildi: ${resolved}`)
      );
      saveState({ model: resolved });
    } else if (resolved !== modelName) {
      saveState({ model: resolved });
    }
    modelName = resolved;
  }

  let workerModel = values.worker || null;
  if (workerModel && isEmbeddingOnlyModel(workerModel)) {
    console.log(
      ansi.yellow(`⚠ İşçi olarak embedding modeli ('${workerModel}') kullanılamaz; orkestratör devre dışı bırakıldı.`)
    );
    workerModel = null;
  }

  const agent = new AgentLoop({
    modelName,
    host,
    workdir,
    autoConfirm: values["auto-confirm"],
    maxSteps: config.max_steps,
    config,
    workerModel,
    ponytailMode: values.ponytail ?? config.ponytail_mode,
    nothinkMode: values.nothink ?? config.nothink_mode,
    planMode: values["plan-mode"] ?? config.plan_mode,
    autoRollover: values["auto-rollover"] ?? config.auto_rollover,
    selfReview: values["self-review"] ?? config.self_review,
    visualVerify: config.visual_verify,
  });

  if (values.session) {
    const data = loadSession(values.session);
    if (data && Array.isArray(data.messages)) {
      agent.history.messages = data.messages;
      agent.history.compactCut = 0;
      if (data.model && !isEmbeddingOnlyModel(data.model)) agent.setModel(data.model);
      console.log(ansi.green(`✓ Oturum yüklendi: ${values.session}`));
    }
  }

  if (values.prompt) {
    if (!(await ensureProviderApiKey(modelName, config))) return;
    if (workerModel && !(await ensureProviderApiKey(workerModel, config))) return;
    await agent.runTurn(values.prompt);
    return;
  }

  const bgIndexAc = new AbortController();
  if (config.embedding?.enabled && config.embedding?.auto_index) {
    (async () => {
      const init = await ensureEmbeddingModel({
        model: config.embedding.model,
        host: config.ollama_host,
        autoInstall: config.embedding.auto_install,
        quiet: true,
      });
      if (init.ok && !bgIndexAc.signal.aborted) {
        await agent.semanticMemory.indexWorkspace({ signal: bgIndexAc.signal });
      }
    })().catch(() => {});
  }

  const promptHistory = [];
  const pauseReadline = () => {};
  const isInteractiveTTY = Boolean(input.isTTY && output.isTTY);
  let isHomeScreen = isInteractiveTTY;
  let sessionTitle = "";
  const tui = new LocAiTui({ input, output });

  const buildDockOpts = () => {
    const cfg = buildPanelConfig(agent, { isHome: false, tui });
    return {
      width: cfg.width,
      accent: cfg.accent,
      metaLine: cfg.metaLine,
      statusLeft: cfg.hintLeft,
      statusRight: cfg.hintRight,
    };
  };

  const buildHeaderOpts = () => ({
    title: sessionTitle || "Yeni Oturum",
    usedTokens: estimateTokens(agent.history.getMessages()),
    maxCtx: agent.activeNumCtx || 4096,
    version: VERSION,
  });

  const buildSidebarOpts = () => ({
    title: sessionTitle || "Yeni Oturum",
    usedTokens: estimateTokens(agent.history.getMessages()),
    maxCtx: agent.activeNumCtx || 4096,
    modelName: agent.modelName,
    modeLabel: agent.ponytailMode ? "Ponytail" : "Standart",
    planMode: agent.planMode,
    selfReview: agent.selfReview,
    autoRollover: agent.autoRollover,
    workerModel: agent.workerModel,
    modifiedFiles: [...(agent.sessionModifiedFiles || [])],
    workdir: formatShortDir(agent.workdir),
  });

  const leaveAltScreen = () => {
    tui.leave();
  };

  if (isInteractiveTTY) {
    tui.enter();
    tui.attachResize();
    agent.getDisplayWidth = () =>
      tui.active && tui.chatMode ? tui.getLayout().mainWidth : Math.max(44, (output.columns || 80) - 2);
    agent.onStatus = ({ active = false, bar = "", label = "", info = null }) => {
      if (!tui.chatMode) return;
      const cfg = buildPanelConfig(agent, { isHome: false, tui });
      tui.updateLiveStatus({ active, bar, label, info, rightText: cfg.hintRight });
      if (info && info.includes("Bağlam penceresi")) {
        tui.renderHeaderBar(buildHeaderOpts());
        tui.renderSidebar(buildSidebarOpts());
      }
    };
    process.once("SIGINT", leaveAltScreen);
    process.once("SIGTERM", leaveAltScreen);
  } else {
    renderHomeScreenHeader(agent);
  }

  try {
    while (true) {
      if (isHomeScreen) {
        renderHomeScreenHeader(agent);
      }

      let resInput;
      tui.setPromptActive(true);
      try {
        resInput = await readPromptInput({
          panel: isInteractiveTTY ? () => buildPanelConfig(agent, { isHome: isHomeScreen, tui }) : null,
          promptPrefix: `${ansi.accentBlue("┃")} ${ansi.boldGreen("❯")} `,
          history: promptHistory,
          onCtrlP: () => {},
          onShiftTab: () => {},
        });
      } finally {
        tui.setPromptActive(false);
      }

      if (resInput.type === "ctrl_p") {
        const modalMaxWidth = tui.chatMode ? Math.min(76, tui.getLayout().mainWidth) : 76;
        if (tui.chatMode) tui.focusScrollArea();
        const palRes = await openCommandPalette(agent, config, pauseReadline, { maxWidth: modalMaxWidth });
        if (palRes === "EXIT") {
          bgIndexAc.abort();
          agent.semanticMemory?.close();
          break;
        }
        if (palRes === "CLEAR") {
          sessionTitle = "";
          agent.sessionModifiedFiles?.clear();
          isHomeScreen = isInteractiveTTY;
          tui.chatMode = false;
          if (isInteractiveTTY) output.write("\x1b[r");
        } else if (tui.chatMode) {
          tui.reapplyScrollRegion();
          tui.renderSidebar(buildSidebarOpts());
        }
        continue;
      }
      if (resInput.type === "shift_tab") {
        agent.setPonytailMode(!agent.ponytailMode);
        persistModeSetting(config, "ponytail_mode", agent.ponytailMode);
        if (!isHomeScreen) {
          if (tui.chatMode) tui.focusScrollArea();
          console.log(ansi.green(`✓ Ponytail modu: ${agent.ponytailMode ? "Açık" : "Kapalı"}`));
          if (tui.chatMode) tui.renderSidebar(buildSidebarOpts());
        }
        continue;
      }
      if (resInput.type === "eof") {
        break;
      }

      const attachedImages = resInput.images || [];
      let trimmed = resInput.value.trim();
      if (!trimmed && !attachedImages.length) continue;
      if (!trimmed && attachedImages.length) {
        trimmed = "Bu görseli incele.";
      }
      promptHistory.push(trimmed);

      if (trimmed.startsWith("!")) {
        const shellCmd = trimmed.slice(1).trim();
        if (tui.chatMode) tui.focusScrollArea();
        if (!shellCmd) {
          console.log(ansi.dim("Kullanım: !<komut>  (ör. !git status)"));
          continue;
        }
        console.log(`${ansi.yellow("$")} ${ansi.boldWhite(shellCmd)}`);
        const out = new RunShellTool(agent.workdir).run({ command: shellCmd });
        console.log(out);
        continue;
      }

      if (trimmed.startsWith("/")) {
        if (tui.chatMode) tui.focusScrollArea();
        const res = await handleSlashCommand(trimmed, agent, config, pauseReadline);
        if (res === "EXIT") {
          bgIndexAc.abort();
          agent.semanticMemory?.close();
          break;
        }
        if (trimmed.toLowerCase() === "/clear") {
          sessionTitle = "";
          agent.sessionModifiedFiles?.clear();
          isHomeScreen = isInteractiveTTY;
          tui.chatMode = false;
          if (isInteractiveTTY) output.write("\x1b[r");
        }
        continue;
      }
      if (isInteractiveTTY) {
        const cardWidth = tui.getLayout().mainWidth;
        const accent = agent.ponytailMode ? ansi.magenta : ansi.accentBlue;
        if (isHomeScreen) {
          isHomeScreen = false;
          sessionTitle = trimmed;
          tui.enterChatMode(buildHeaderOpts(), buildDockOpts(), buildSidebarOpts());
        } else {
          tui.renderWorkingDock(buildDockOpts());
          tui.renderSidebar(buildSidebarOpts());
          tui.focusScrollArea();
          console.log("");
        }
        const cardText = attachedImages.length
          ? `${trimmed}\n${attachedImages.map((img) => `[🖼 ${img.name}]`).join(" ")}`
          : trimmed;
        const cardRendered = renderUserMessageCard(cardText, cardWidth, { accent });
        console.log(`${cardRendered}\n`);
      }
      try {
        if (!(await ensureProviderApiKey(agent.modelName, config))) continue;
        if (agent.workerModel && !(await ensureProviderApiKey(agent.workerModel, config))) continue;
        if (isInteractiveTTY && agent.autoConfirm) tui.startBusyInputGuard(() => agent.abortTurn());
        try {
          await agent.runTurn(trimmed, { images: attachedImages });
        } finally {
          tui.stopBusyInputGuard();
        }
        if (tui.chatMode) {
          tui.renderHeaderBar(buildHeaderOpts());
          tui.renderSidebar(buildSidebarOpts());
        }
      } catch (err) {
        console.log(ansi.red(`Hata: ${err.message}`));
      }
    }
  } finally {
    bgIndexAc.abort();
    agent.semanticMemory?.close();
    leaveAltScreen();
  }
}
