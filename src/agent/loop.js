import fs from "node:fs";
import path from "node:path";
import {
  getProfileForModel,
  resolveDynamicNumCtx,
  scanWorkspaceSize,
} from "../llm/modelProfiles.js";
import { chatStreamOllama } from "../llm/ollamaClient.js";
import { chatStreamOpenAICompat, resolveProvider } from "../llm/openaiCompatClient.js";
import { registry } from "../tools/index.js";
import { confirmAction } from "../safety/confirm.js";
import { RepetitionLoopGuard, detectTextRepetition } from "../safety/guards.js";
import { getSafePath } from "../safety/sandbox.js";
import { extractDocumentText, isDocumentPath } from "../tools/documentText.js";
import { ansi } from "../ui/ansi.js";
import { ChatHistory } from "./history.js";
import { prepareContext, truncateToolOutput } from "./context.js";
import { extractAllToolCalls } from "./parser.js";
import { getSystemPrompt } from "./prompt.js";
import { filterThinkingStream, stripThinking } from "./thinking.js";
import { WorkLog } from "./workLog.js";
import { SemanticMemory } from "./semanticMemory.js";

const TOOL_MARKER_RE =
  /(<\s*\/?\s*t\s*o\s*o\s*l|<tool_call|<tool_|<\|tool_call_start|<\s*f\s*u\s*n\s*c\s*t\s*i\s*o\s*n|<delegate_task|<write_file|<arg_key|```(?:json)?\s*\{|\{\s*"name"\s*:|\[(?:write_file|read_file|edit_file|list_dir|glob|grep|git_status|git_diff|run_shell|delegate_task|report_finding|semantic_code_search)\()/i;

const PARTIAL_TAG_RE =
  /(<\s*\/?\s*t[a-zA-Z0-9_\s]*|<tool_?[a-zA-Z0-9_]*|<\|tool_?[a-zA-Z0-9_]*|<\s*\/?\s*f[a-zA-Z0-9_\s]*|\[(?:delegate|write|read|edit|list|glob|grep|git|run)[a-zA-Z0-9_]*)$/i;

const MALFORMED_TAG_RE = /<tool_call|<\|tool_call_start\|>|<function[=\s]/i;

function formatArgsPreview(args = {}) {
  const preview = {};
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === "string" && v.length > 140) {
      preview[k] = `${v.slice(0, 140)}... (${v.length} krk)`;
    } else if (Array.isArray(v) && v.length > 5) {
      preview[k] = [...v.slice(0, 5), `... (${v.length} öğe)`];
    } else {
      preview[k] = v;
    }
  }
  return JSON.stringify(preview);
}

function attachReferencedFiles(userInput, workdir, quiet = false) {
  const raw = String(userInput || "").trim();
  if (!raw) return userInput;

  const candidates = new Set();
  for (const m of raw.matchAll(/['"]([^'"]+)['"]/g)) {
    candidates.add(m[1].trim());
  }
  for (const m of raw.matchAll(/(?:^|\s)((?:\/|\.\/|\.\.\/)?[\w.\-/\\]+\.[a-zA-Z0-9]{1,10})(?=$|\s)/g)) {
    candidates.add(m[1].trim());
  }

  const attached = [];
  const seenFiles = new Set();
  for (const cand of candidates) {
    if (!cand || cand.includes("://")) continue;
    try {
      const safe = getSafePath(cand, workdir);
      if (seenFiles.has(safe) || !fs.existsSync(safe)) continue;
      const stat = fs.statSync(safe);
      if (!stat.isFile()) continue;
      let text;
      if (isDocumentPath(safe)) {
        try {
          text = extractDocumentText(safe);
        } catch {
          continue; // okunamayan belgeyi sessizce atla
        }
      } else {
        const buf = fs.readFileSync(safe);
        if (buf.includes(0)) continue; // skip binary files
        text = buf.toString("utf8");
      }
      seenFiles.add(safe);
      const rel = path.relative(workdir, safe) || path.basename(safe);
      const maxChars = 12000;
      const body = text.length > maxChars
        ? `${text.slice(0, maxChars)}\n... [kısaltıldı: toplam ${text.length} karakter]`
        : text;
      attached.push({ rel, body, chars: text.length });
    } catch {
      // ignore invalid or out-of-workdir paths
    }
  }

  if (!attached.length) return userInput;

  if (!quiet) {
    for (const f of attached) {
      console.log(ansi.dim(`  📎 ${f.rel} (${f.chars} krk) otomatik eklendi`));
    }
  }

  const strippedOnlyPaths = raw
    .replace(/['"][^'"]+['"]/g, "")
    .replace(/(?:^|\s)(?:\/|\.\/|\.\.\/)?[\w.\-/\\]+\.[a-zA-Z0-9]{1,10}(?=$|\s)/g, "")
    .trim();

  const blocks = attached
    .map((f) => `<attached_file path="${f.rel}">\n${f.body}\n</attached_file>`)
    .join("\n\n");

  if (!strippedOnlyPaths) {
    return `Kullanıcı aşağıdaki yerel dosyayı paylaştı. İçeriğini incele, ne istendiğini özetle veya uygulanması gereken adımları belirt:\n\n${blocks}`;
  }
  return `${userInput}\n\n${blocks}`;
}

export class AgentLoop {
  constructor({
    modelName,
    host = "http://localhost:11434",
    workdir = null,
    autoConfirm = false,
    maxSteps = 20,
    config = {},
    workerModel = null,
    ponytailMode = false,
    nothinkMode = false,
    streamFn = null,
    quiet = false,
  }) {
    this.modelName = modelName;
    this.host = host;
    this.workdir = workdir || process.cwd();
    this.autoConfirm = autoConfirm;
    this.maxSteps = maxSteps;
    this.config = config;
    this.workerModel = workerModel;
    this.ponytailMode = ponytailMode;
    this.nothinkMode = Boolean(nothinkMode);
    this.streamFn = streamFn;
    this.quiet = quiet;

    registry.setWorkdir(this.workdir);
    this.profile = getProfileForModel(modelName);
    this.workspaceStats = scanWorkspaceSize(this.workdir);
    this.activeNumCtx = resolveDynamicNumCtx({
      modelName: this.modelName,
      baseNumCtx: this.profile.num_ctx,
      workspaceStats: this.workspaceStats,
    });
    this.history = new ChatHistory(this._buildPrompt());
    this.workLog = new WorkLog(this.workdir);
    this.semanticMemory = new SemanticMemory(this.workdir, this.config);
  }

  _buildPrompt() {
    return getSystemPrompt({
      promptLevel: this.profile.prompt_level,
      orchestratorMode: Boolean(this.workerModel),
      workerModel: this.workerModel,
      ponytailMode: this.ponytailMode,
      nothinkMode: this.nothinkMode,
    });
  }

  refreshPrompt() {
    this.profile = getProfileForModel(this.modelName);
    this.activeNumCtx = resolveDynamicNumCtx({
      modelName: this.modelName,
      baseNumCtx: this.profile.num_ctx,
      workspaceStats: this.workspaceStats,
    });
    this.history.updateSystemPrompt(this._buildPrompt());
  }

  setModel(newModel) {
    this.modelName = newModel;
    this.refreshPrompt();
  }

  setWorkerModel(workerModel) {
    this.workerModel = workerModel || null;
    this.refreshPrompt();
  }

  setPonytailMode(enabled) {
    this.ponytailMode = Boolean(enabled);
    this.refreshPrompt();
  }

  setNothinkMode(enabled) {
    this.nothinkMode = Boolean(enabled);
    this.refreshPrompt();
  }

  async *_streamModel(messages) {
    if (this.streamFn) {
      yield* this.streamFn({
        model: this.modelName,
        messages,
        profile: this.profile,
        numCtx: this.activeNumCtx,
      });
      return;
    }

    if (resolveProvider(this.modelName, this.config)) {
      yield* chatStreamOpenAICompat({
        model: this.modelName,
        messages,
        config: this.config,
        temperature: this.profile.temperature,
      });
      return;
    }

    const thinkOpt = this.nothinkMode
      ? false
      : this.profile.supports_think_control
        ? !this.profile.disable_thinking
        : null;
    const cfgTimeoutSec = Number(this.config?.ollama_timeout);
    yield* chatStreamOllama({
      model: this.modelName,
      messages,
      host: this.host,
      numCtx: this.activeNumCtx,
      temperature: this.profile.temperature,
      repeatPenalty: this.profile.repeat_penalty,
      numPredict: this.profile.num_predict || 0,
      topK: this.profile.top_k || 0,
      topP: this.profile.top_p || 0,
      think: thinkOpt,
      timeoutMs: cfgTimeoutSec > 0 ? cfgTimeoutSec * 1000 : 0,
    });
  }

  async _delegateTask({ task_description, context_files = [] }) {
    if (!this.workerModel) {
      return "Error: Worker model is not configured.";
    }
    if (!this.quiet) {
      console.log(`  ${ansi.gray("├─")} ${ansi.boldYellow("🤝 delegate_task")} → ${ansi.cyan(this.workerModel)}`);
    }
    const worker = new AgentLoop({
      modelName: this.workerModel,
      host: this.host,
      workdir: this.workdir,
      autoConfirm: this.autoConfirm,
      maxSteps: 12,
      config: this.config,
      ponytailMode: this.ponytailMode,
      nothinkMode: this.nothinkMode,
      streamFn: this.streamFn,
      quiet: true,
    });
    let filesList = Array.isArray(context_files) ? context_files : [];
    if (typeof context_files === "string") {
      try {
        const parsed = JSON.parse(context_files);
        filesList = Array.isArray(parsed) ? parsed : [context_files];
      } catch {
        filesList = context_files.trim() ? [context_files.trim()] : [];
      }
    }
    const ctxNote = filesList.length ? `\nRelevant files: ${filesList.join(", ")}` : "";
    let timer = null;
    if (!this.quiet) {
      let elapsed = 0;
      timer = setInterval(() => {
        elapsed += 5;
        process.stdout.write(ansi.dim(`  ⏳ İşçi (${this.workerModel}) çalışıyor... (${elapsed}s)\n`));
      }, 5000);
    }
    let out;
    try {
      out = await worker.runTurn(`${task_description}${ctxNote}`);
    } finally {
      if (timer) clearInterval(timer);
    }
    if (!this.quiet) {
      const preview = String(out || "").split("\n")[0].slice(0, 100);
      console.log(`  ${ansi.gray("└─")} ${ansi.green("✓")} ${ansi.dim(`İşçi (${this.workerModel}): ${preview}`)}`);
    }
    return `${out}\n\n[ORCHESTRATOR CHECK: Verify the worker's output using read_file/list_dir. If anything is missing, empty, or broken, call delegate_task again with exact fix instructions. Only confirm completion to the user once verified.]`;
  }

  async runTurn(userInput) {
    let enrichedInput = attachReferencedFiles(userInput, this.workdir, this.quiet);

    // Compact semantic retrieval for small coding models (only when index exists)
    if (this.semanticMemory?.enabled && !this.quiet) {
      try {
        const st = this.semanticMemory.getStatus();
        if (st.indexedChunks > 0 || st.memories > 0) {
          const [codeHits, memHits] = await Promise.all([
            st.indexedChunks > 0 ? this.semanticMemory.search(userInput, { topK: 3 }) : [],
            st.memories > 0 ? this.semanticMemory.searchMemories(userInput, 2) : [],
          ]);
          const hints = [];
          for (const m of memHits) {
            hints.push(`[Memory:${m.kind}] ${m.content.slice(0, 180)}`);
          }
          for (const h of codeHits) {
            const preview = h.content.split("\n").slice(0, 4).join("\n").slice(0, 260);
            hints.push(`${h.file_path}:${h.line_start}-${h.line_end} (score=${h.score.toFixed(2)})\n${preview}`);
          }
          if (hints.length) {
            enrichedInput += `\n\n<semantic_context>\n${hints.join("\n---\n").slice(0, 1500)}\n</semantic_context>`;
          }
        }
      } catch {
        // non-fatal
      }
    }

    this.history.addUser(enrichedInput);
    this.workLog.add("GÖREV", String(userInput || "").slice(0, 160));
    if (this.history.getMessages().length > 40 && !this._historyWarned && !this.quiet) {
      console.log(ansi.dim("💡 İpucu: Oturum geçmişi uzadı. Belleği tazelemek için '/save <ad>' ardından '/clear' yapabilirsiniz."));
      this._historyWarned = true;
    }

    const loopGuard = new RepetitionLoopGuard();
    const extraNames = this.workerModel ? new Set(["delegate_task"]) : null;
    const retryLimit = this.profile.parse_retry_limit ?? 2;
    let parseFailCount = 0;
    let emptyWriteNudgeCount = 0;
    let consecutiveToolErrors = 0;
    let hasWrittenFile = false;
    let ranMkdir = false;
    let finalResponse = "";

    for (let step = 0; step < this.maxSteps; step++) {
      const workLogSummary = this.workLog.formatForPrompt(12);
      const msgs = this.history.getMessages();
      const messagesChars = msgs.reduce((acc, m) => acc + (m.content?.length || 0), 0) + workLogSummary.length;
      const nextCtx = resolveDynamicNumCtx({
        modelName: this.modelName,
        baseNumCtx: this.profile.num_ctx,
        workspaceStats: this.workspaceStats,
        messagesChars,
      });
      if (nextCtx > this.activeNumCtx) {
        if (!this.quiet) {
          console.log(ansi.dim(`  ⚡ Bağlam penceresi otomatik artırıldı: ${this.activeNumCtx} → ${nextCtx} token`));
        }
        this.activeNumCtx = nextCtx;
      }
      const prepared = prepareContext(
        msgs,
        this.activeNumCtx,
        0.35,
        workLogSummary,
        step >= 3
      );
      let rawOutput = "";
      let printedLen = 0;
      let tokenCount = 0;
      let inToolMode = false;
      let spinnerActive = false;
      let repetitionAborted = false;
      const isTTY = Boolean(process.stdout.isTTY);
      const spinnerChars = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

      if (!this.quiet) {
        process.stdout.write(`\n${ansi.boldCyan("◆ LocAi")} ${ansi.gray("·")} ${ansi.dim(this.modelName)}\n`);
      }

      // Ollama ilk baytı gönderene kadar (model yükleme + büyük istem işleme) sessiz kalır;
      // kullanıcıya takılmış gibi görünmemesi için geçen süreyi bildir.
      const waitStartedAt = Date.now();
      let waitNotice = null;
      if (!this.quiet) {
        waitNotice = setInterval(() => {
          const secs = Math.round((Date.now() - waitStartedAt) / 1000);
          const msg = `⏳ yanıt bekleniyor (${secs} sn · bağlam ${this.activeNumCtx} token)`;
          if (isTTY) {
            process.stdout.write(`\r\x1b[K  ${ansi.dim(msg)}`);
            spinnerActive = true;
          } else {
            console.log(`  ${ansi.dim(msg)}`);
          }
        }, 10000);
      }

      try {
        for await (const chunk of filterThinkingStream(this._streamModel(prepared))) {
          if (waitNotice) {
            clearInterval(waitNotice);
            waitNotice = null;
          }
          rawOutput += chunk;
          tokenCount++;

          if (tokenCount % 25 === 0 && detectTextRepetition(rawOutput)) {
            repetitionAborted = true;
            break;
          }

          if (this.quiet) continue;

          const marker = TOOL_MARKER_RE.exec(rawOutput);
          if (marker) {
            const cutIndex = marker.index;
            if (printedLen < cutIndex) {
              const pending = rawOutput.slice(printedLen, cutIndex);
              if (pending) {
                if (spinnerActive) {
                  if (isTTY) process.stdout.write("\r\x1b[K");
                  else process.stdout.write("\n");
                  spinnerActive = false;
                }
                process.stdout.write(pending);
                printedLen = cutIndex;
              }
            }
            if (!inToolMode) {
              inToolMode = true;
              if (printedLen > 0 && !rawOutput.slice(0, printedLen).endsWith("\n")) {
                process.stdout.write("\n");
              }
            }
            const sp = spinnerChars[tokenCount % spinnerChars.length];
            if (isTTY) {
              process.stdout.write(`\r\x1b[K  ${sp} ${ansi.boldCyan(`⚡ Kod / Araç çağrısı üretiliyor (${tokenCount} parça)...`)}`);
              spinnerActive = true;
            } else if (!spinnerActive || tokenCount % 30 === 0) {
              console.log(`  ${sp} ${ansi.boldCyan(`⚡ Kod / Araç çağrısı üretiliyor (${tokenCount} parça)...`)}`);
              spinnerActive = true;
            }
          } else {
            const tail = rawOutput.slice(printedLen);
            const partial = PARTIAL_TAG_RE.exec(tail);
            if (partial && tail.length - partial.index < 35) {
              const safeLen = printedLen + partial.index;
              if (safeLen > printedLen) {
                if (spinnerActive) {
                  if (isTTY) process.stdout.write("\r\x1b[K");
                  else process.stdout.write("\n");
                  spinnerActive = false;
                }
                process.stdout.write(rawOutput.slice(printedLen, safeLen));
                printedLen = safeLen;
              }
            } else if (tail) {
              if (spinnerActive) {
                if (isTTY) process.stdout.write("\r\x1b[K");
                else process.stdout.write("\n");
                spinnerActive = false;
              }
              process.stdout.write(tail);
              printedLen = rawOutput.length;
            }
          }
        }
      } finally {
        if (waitNotice) {
          clearInterval(waitNotice);
          waitNotice = null;
        }
      }

      if (!this.quiet) {
        if (spinnerActive) {
          if (isTTY) process.stdout.write("\r\x1b[K\n");
          else process.stdout.write("\n");
        } else if (printedLen > 0 && !rawOutput.slice(0, printedLen).endsWith("\n")) {
          process.stdout.write("\n");
        } else if (printedLen === 0) {
          process.stdout.write("\n");
        }
      }

      const cleaned = stripThinking(rawOutput);
      this.history.addAssistant(cleaned);

      if (repetitionAborted) {
        const msg = "[Döngü Koruması: Model aynı metni tekrarlamaya başladığı için yanıt durduruldu.]";
        if (!this.quiet) console.log(ansi.yellow(msg));
        return cleaned || msg;
      }

      const calls = extractAllToolCalls(cleaned, extraNames);

      // Flush unprinted normal text if no tool calls were detected
      if (!this.quiet && !calls.length && cleaned.trim() && printedLen < rawOutput.length) {
        const rest = rawOutput.slice(printedLen);
        if (rest.trim()) console.log(rest);
      }

      // Small-model recovery 1: Empty / think-only output
      if (!calls.length && !cleaned.trim()) {
        parseFailCount++;
        if (parseFailCount <= retryLimit) {
          if (!this.quiet) {
            console.log(ansi.dim(`Yanıt boş geldi, düzeltme isteği gönderiliyor (${parseFailCount}/${retryLimit})...`));
          }
          this.history.addUser(
            "Yanıtın boş geldi. Ya bir <tool_call> bloğu üret ya da kullanıcıya kısa, normal bir cevap yaz. Başka bir şey yazma."
          );
          continue;
        }
        if (!this.quiet) console.log(ansi.red("Model tekrar tekrar boş yanıt üretti, döngü durduruldu."));
        break;
      }

      // Small-model recovery 2: Empty LFM tool tags
      const withoutEmptyLfm = cleaned.replace(/<\|tool_call_start\|>\s*<\|tool_call_end\|>/g, "").trim();
      if (!calls.length && !withoutEmptyLfm) {
        parseFailCount++;
        if (parseFailCount <= retryLimit) {
          if (!this.quiet) {
            console.log(ansi.dim(`Model boş tool etiketi üretti, düzeltme gönderiliyor (${parseFailCount}/${retryLimit})...`));
          }
          this.history.addUser(
            "You produced empty tool call tags with no content. Either produce a valid <tool_call> block with a tool name and arguments, or write a short answer to the user."
          );
          continue;
        }
        if (!this.quiet) console.log(ansi.red("Model tekrar tekrar boş tool etiketi üretti, döngü durduruldu."));
        break;
      }

      // Small-model recovery 3: Malformed / unparsed tool call tags
      if (!calls.length && MALFORMED_TAG_RE.test(cleaned)) {
        parseFailCount++;
        if (parseFailCount <= retryLimit) {
          if (!this.quiet) {
            console.log(ansi.dim(`Bozuk araç çağrısı algılandı, düzeltme gönderiliyor (${parseFailCount}/${retryLimit})...`));
          }
          this.history.addUser(
            'Araç çağrın geçersiz biçimdeydi ve çalıştırılamadı. Lütfen geçerli bir JSON formatında <tool_call>{"name": "tool_name", "arguments": {...}}</tool_call> bloğu üret ve devam et.'
          );
          continue;
        }
        if (!this.quiet) console.log(ansi.red("Model tekrar tekrar bozuk araç çağrısı üretti, döngü durduruldu."));
        break;
      }

      if (!calls.length) {
        const claimsFileCreated =
          !hasWrittenFile &&
          (ranMkdir ||
            (/(?:oluşturuldu|yerleştirildi|kaydedildi|yazıldı|güncellendi|değiştirildi|eklendi|oldu|created|saved|wrote|updated|changed|modified)\b/i.test(
              cleaned
            ) &&
              (/\.(?:html|css|js|ts|py|json|md|txt)\b/i.test(cleaned) || /```[a-zA-Z0-9]*\n/.test(cleaned))));
        if (claimsFileCreated && emptyWriteNudgeCount < 2) {
          emptyWriteNudgeCount++;
          this.history.addUser(
            'HATA: Henüz hiçbir dosya yazmadın (`write_file` / `edit_file` çağrılmadı). `grep` veya `list_dir` çağırma — doğrudan `write_file` (yeni dosya için) veya `edit_file` (mevcut dosya için) aracını `<tool_call>` içinde çağır: <tool_call>{"name":"write_file","arguments":{"path":"...","content":"..."}}</tool_call>'
          );
          continue;
        }
        finalResponse = cleaned;
        if (finalResponse.trim()) {
          this.workLog.add("YANIT", finalResponse.slice(0, 160));
          if (hasWrittenFile && this.semanticMemory?.enabled) {
            this.semanticMemory
              .addMemory("task", `Goal: ${String(userInput).slice(0, 120)} | Result: ${finalResponse.slice(0, 220)}`, "agent")
              .catch(() => {});
          }
        }
        break;
      }

      parseFailCount = 0;

      for (const call of calls) {
        if (!this.quiet) {
          console.log(`  ${ansi.gray("├─")} ${ansi.boldMagenta("⚙ " + call.name)} ${ansi.dim(formatArgsPreview(call.args))}`);
        }

        const guardRes = loopGuard.recordAndCheck(call.name, call.args);
        if (guardRes.blocked) {
          const warn = `Loop guard blocked '${call.name}': ${guardRes.reason}. Change approach or answer directly.`;
          this.history.addToolResult(call.name, warn);
          if (!this.quiet) console.log(ansi.yellow(`⚠ ${warn}`));
          if (guardRes.shouldAbort) {
            return `Stopped after repeated tool-call loop: ${guardRes.reason}`;
          }
          continue;
        }

        if (call.name === "delegate_task") {
          const workerOut = await this._delegateTask(call.args || {});
          const truncated = truncateToolOutput(workerOut, this.profile.max_tool_output);
          this.history.addToolResult("delegate_task", truncated);
          continue;
        }

        const tool = registry.get(call.name);
        if (!tool) {
          this.history.addToolResult(call.name, `Error: Unknown tool '${call.name}'.`);
          continue;
        }

        if (this.workerModel && ["write_file", "edit_file", "run_shell"].includes(tool.name)) {
          this.history.addToolResult(
            tool.name,
            `Error: Orkestratör modu aktif! '${tool.name}' aracını doğrudan kullanma; bu işi 'delegate_task' ile işçi modele ('${this.workerModel}') devret.`
          );
          continue;
        }

        const needsConfirm =
          tool.requiresConfirm &&
          (this.config.require_confirm_for || ["write_file", "edit_file", "run_shell"]).includes(tool.name);

        if (needsConfirm) {
          const ok = await confirmAction(`'${tool.name}' çalıştırılsın mı?`, this.autoConfirm);
          if (!ok) {
            this.history.addToolResult(tool.name, "User declined tool execution.");
            if (!this.quiet) console.log(ansi.dim("  (Kullanıcı tarafından reddedildi)"));
            continue;
          }
        }

        let result;
        try {
          result = await tool.run(call.args || {});
          const isErrResult = /^(Error|Hata)/i.test(String(result ?? ""));
          if (!isErrResult) {
            consecutiveToolErrors = 0;
            if (tool.name === "write_file" || tool.name === "edit_file") {
              hasWrittenFile = true;
            }
          } else {
            consecutiveToolErrors++;
          }
          if (tool.name === "run_shell" && /\bmkdir\b/i.test(String(call.args?.command || ""))) {
            ranMkdir = true;
          }
        } catch (err) {
          consecutiveToolErrors++;
          result = `Error executing '${tool.name}': ${err.message}`;
        }

        const truncated = truncateToolOutput(
          String(result ?? ""),
          this.profile.max_tool_output,
          tool.name === "run_shell" ? Math.floor(this.profile.max_tool_output / 4) : 0
        );
        const previewLine = truncated.split("\n")[0].slice(0, 120);
        this.workLog.add(tool.name, `${formatArgsPreview(call.args || {})} -> ${previewLine}`);
        this.history.addToolResult(
          tool.name,
          `${truncated}\n(Kalan başka işlem yoksa görevi bitir; kodu tekrar yazma, 1 kısa cümleyle ne yapıldığını söyle ve dur.)`
        );
        if (!this.quiet) {
          const preview = truncated.split("\n")[0].slice(0, 120);
          const isErr = /^(Error|Hata)/i.test(preview);
          const badge = isErr ? ansi.red("✗") : ansi.green("✓");
          console.log(`  ${ansi.gray("└─")} ${badge} ${ansi.dim(preview)}`);
        }
        if (hasWrittenFile && consecutiveToolErrors >= 3) {
          const stopMsg = "Görev tamamlandı (dosya başarıyla yazıldı; tekrarlayan hatalı araç çağrıları durduruldu).";
          if (!this.quiet) console.log(ansi.yellow(`  ⚠ ${stopMsg}`));
          return stopMsg;
        }
      }
    }

    return finalResponse;
  }
}
