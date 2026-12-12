import { stdin as input, stdout as output } from "node:process";
import { parseArgs } from "node:util";
import { loadConfig, loadState, saveState } from "./config.js";
import { listOllamaModels } from "./llm/ollamaClient.js";
import { isEmbeddingOnlyModel } from "./llm/modelProfiles.js";
import { AgentLoop } from "./agent/loop.js";
import { saveSession, loadSession, listSessions } from "./agent/session.js";
import os from "node:os";
import {
  ansi,
  getTermWidth,
  padRightVisible,
  renderLocAiLogo,
  stripAnsi,
  truncateVisible,
} from "./ui/ansi.js";
import { selectWithArrows } from "./ui/selector.js";
import { readPromptInput } from "./ui/promptInput.js";
import { checkOllamaEmbeddingStatus, ensureEmbeddingModel } from "./llm/embeddingClient.js";

const VERSION = "0.5.0-js";

function printHelp() {
  console.log(`
${ansi.boldCyan("LocAi (Node.js)")} v${VERSION} — Gizlilik odaklı yerel AI kodlama ajanı

Kullanım:
  locai [seçenekler]

Seçenekler:
  -m, --model <ad>       Kullanılacak model (örn. qwen3:1.7b, openrouter/free, groq/...)
  -w, --worker <ad>      Orkestratör modu için alt-işçi (worker) modeli
      --host <url>       Ollama adresi (varsayılan: http://localhost:11434)
      --workdir <dizin>  Çalışma dizini (varsayılan: mevcut dizin)
  -p, --prompt <metin>   Tek seferlik görev çalıştır ve çık
  -y, --auto-confirm     Dosya yazma/düzenleme ve shell komutlarını otomatik onayla (varsayılan: açık; kapatmak için --no-auto-confirm)
      --ponytail         Minimalist kodlama modu (sıfır aşırı mühendislik)
      --nothink          Düşünme (<think>) modunu kapat (/no_think)
      --session <ad>     Kayıtlı oturumu yükle
  -v, --version          Sürüm bilgisini göster
  -h, --help             Yardım mesajını göster

REPL Komutları:
  /help                  Komutları listele
  /model [ad]            Model seçiciyi aç (veya Ctrl+P) / model değiştir
  /clear                 Sohbet geçmişini temizle
  /history               Mesaj sayısını ve aktif modeli göster
  /save <ad>             Oturumu kaydet
  /load <ad>             Oturumu yükle
  /sessions              Kayıtlı oturumları listele
  /ponytail              Ponytail (minimalist) modunu aç/kapat
  /nothink               Düşünme (<think>) modunu aç/kapat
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
  if (!isEmbeddingOnlyModel(currentModel)) pushItem(currentModel, "Aktif");

  return items;
}

export function pickFallbackChatModel(ollamaModels = [], preferred = "qwen3:1.7b") {
  const chatModels = ollamaModels.filter((m) => m && !isEmbeddingOnlyModel(m));
  const cleanPreferred = isEmbeddingOnlyModel(preferred) ? "" : String(preferred || "").trim();
  if (cleanPreferred && /^(groq|openrouter|ninerouter|nvidia)\//i.test(cleanPreferred)) {
    return cleanPreferred;
  }
  if (cleanPreferred && (chatModels.includes(cleanPreferred) || chatModels.length === 0)) {
    return cleanPreferred;
  }
  return chatModels[0] || cleanPreferred || "qwen3:1.7b";
}

async function openInteractiveModelSelector(agent, config, pauseReadline) {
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

    const chosen = await selectWithArrows("Model Seçin:", menuChoices, agent.modelName);
    if (chosen === "__ORCHESTRATOR_MENU__") {
      const action = await selectWithArrows("Orkestratör Modu:", [
        { value: "start", label: `${ansi.boldGreen("▶ Başlat")} ${ansi.dim("(1. Beyin · 2. İşçi model seç)")}` },
        { value: "cancel", label: `${ansi.red("✕ İptal Et")} ${ansi.dim("(Orkestratör modunu kapat)")}` },
      ]);
      if (action === "cancel") {
        agent.setWorkerModel(null);
        saveState({ worker_model: null });
        console.log(ansi.green(`✓ Orkestratör modu kapatıldı (tekli model: ${agent.modelName}).`));
        return;
      }
      if (action === "start") {
        const brain = await selectWithArrows("1/2 · Beyin (Brain) Modeli Seçin:", modelChoices, agent.modelName);
        if (!brain) {
          console.log(ansi.dim("Orkestratör seçimi iptal edildi."));
          return;
        }
        const worker = await selectWithArrows(
          "2/2 · İşçi (Worker) Modeli Seçin:",
          modelChoices,
          agent.workerModel || brain
        );
        if (!worker) {
          console.log(ansi.dim("Orkestratör seçimi iptal edildi."));
          return;
        }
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
  if (cmd === "/history") {
    console.log(
      `${ansi.cyan("Model:")} ${agent.modelName} | ${ansi.cyan("Mesajlar:")} ${agent.history.getMessages().length} | ${ansi.cyan("Ponytail:")} ${agent.ponytailMode ? "Açık" : "Kapalı"}`
    );
    return "HANDLED";
  }
  if (cmd === "/ponytail") {
    agent.setPonytailMode(!agent.ponytailMode);
    console.log(ansi.green(`✓ Ponytail modu: ${agent.ponytailMode ? "Açık" : "Kapalı"}`));
    return "HANDLED";
  }
  if (cmd === "/nothink") {
    agent.setNothinkMode(!agent.nothinkMode);
    console.log(ansi.green(`✓ Nothink modu: ${agent.nothinkMode ? "Açık (düşünme kapalı)" : "Kapalı"}`));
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

function printPanelLine(content, width) {
  const bar = ansi.accentBlue("┃");
  const inner = width - 2;
  const clipped = truncateVisible(content, inner);
  const padded = padRightVisible(clipped, inner);
  console.log(`${bar}${ansi.bgPanel(padded)}`);
}

function printWelcomeBanner(agent) {
  const width = getTermWidth(78);
  const modeTag = agent.ponytailMode ? ansi.magenta(" (ponytail)") : ansi.gray(" (standart)");
  const shortDir = formatShortDir(agent.workdir);

  console.log("");
  for (const row of renderLocAiLogo(width)) {
    console.log(row);
  }
  console.log("");

  printPanelLine("", width);
  printPanelLine(`  ${ansi.gray('Herhangi bir şey sor... "kodu incele" veya "/help"')}`, width);
  printPanelLine("", width);
  printPanelLine(
    `  ${ansi.accentBlue("Build")} ${ansi.gray("·")} ${ansi.boldWhite(agent.modelName)}${modeTag}`,
    width
  );

  const leftHint = `  ${ansi.dim(shortDir)}`;
  const rightHint = `${ansi.boldWhite("ctrl+p")} ${ansi.gray("model seç")}   ${ansi.boldWhite("/help")} ${ansi.gray("komutlar")}`;
  const gap1 = Math.max(2, width - stripAnsi(leftHint).length - stripAnsi(rightHint).length);
  console.log(`${leftHint}${" ".repeat(gap1)}${rightHint}`);
  console.log("");

  const footLeft = `  ${ansi.green("●")} ${ansi.boldWhite("Hazır")} ${ansi.gray("/help")}`;
  const footRight = ansi.gray(`v${VERSION}`);
  const gap2 = Math.max(2, width - stripAnsi(footLeft).length - stripAnsi(footRight).length);
  console.log(`${footLeft}${" ".repeat(gap2)}${footRight}`);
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
      ponytail: { type: "boolean", default: false },
      nothink: { type: "boolean", default: false },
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

  if (hadEmbeddingModel || (!values.model && !/^(groq|openrouter|ninerouter|nvidia)\//i.test(modelName))) {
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
    ponytailMode: values.ponytail,
    nothinkMode: values.nothink,
  });

  if (values.session) {
    const data = loadSession(values.session);
    if (data && Array.isArray(data.messages)) {
      agent.history.messages = data.messages;
      if (data.model && !isEmbeddingOnlyModel(data.model)) agent.setModel(data.model);
      console.log(ansi.green(`✓ Oturum yüklendi: ${values.session}`));
    }
  }

  if (values.prompt) {
    await agent.runTurn(values.prompt);
    return;
  }

  printWelcomeBanner(agent);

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

  while (true) {
    const modeTag = agent.ponytailMode ? ` ${ansi.gray("·")} ${ansi.magenta("ponytail")}` : "";
    const nothinkTag = agent.nothinkMode ? ` ${ansi.gray("·")} ${ansi.cyan("nothink")}` : "";
    const orchTag = agent.workerModel ? ` ${ansi.gray("·")} ${ansi.yellow(`orch:${agent.workerModel}`)}` : "";
    const headerLine = `${ansi.accentBlue("┃")} ${ansi.accentBlue("Build")} ${ansi.gray("·")} ${ansi.dim(agent.modelName)}${orchTag}${modeTag}${nothinkTag}`;
    const promptPrefix = `${ansi.accentBlue("┃")} ${ansi.boldGreen("❯")} `;

    const resInput = await readPromptInput({
      headerLine,
      promptPrefix,
      history: promptHistory,
      onCtrlP: () => {},
    });

    if (resInput.type === "ctrl_p") {
      await openInteractiveModelSelector(agent, config, pauseReadline);
      continue;
    }
    if (resInput.type === "eof") {
      break;
    }

    const trimmed = resInput.value.trim();
    if (!trimmed) continue;
    promptHistory.push(trimmed);

    if (trimmed.startsWith("/")) {
      const res = await handleSlashCommand(trimmed, agent, config, pauseReadline);
      if (res === "EXIT") {
        bgIndexAc.abort();
        agent.semanticMemory?.close();
        break;
      }
      continue;
    }
    try {
      await agent.runTurn(trimmed);
    } catch (err) {
      console.log(ansi.red(`Hata: ${err.message}`));
    }
  }
}
