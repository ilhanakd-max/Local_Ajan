import fs from "node:fs";
import path from "node:path";
import {
  estimatePromptNumCtx,
  getMaxAutoCtxForModel,
  getProfileForModel,
  nextCtxTier,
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
import { ansi, colorizeAssistantText, renderScannerBar, truncateVisible } from "../ui/ansi.js";
import { extractImagePathsFromText } from "../ui/clipboardImage.js";
import { ChatHistory } from "./history.js";
import { applyStableCompaction, contextBudgetChars, prepareContext, truncateToolOutput } from "./context.js";
import { extractAllToolCalls, extractRequestedFilenames } from "./parser.js";
import { CORE_TOOLS, getSystemPrompt, pickExtraTools } from "./prompt.js";
import { diagnoseToolCallText, validateToolArgs } from "./repair.js";
import { buildToolCallSchema, parseConstrainedOutput, toolCallText } from "./constrained.js";
import { captureHtmlScreenshot, verifyWrittenFile } from "./autoVerify.js";
import { filterThinkingStream, stripThinking } from "./thinking.js";
import { WorkLog } from "./workLog.js";
import { SemanticMemory } from "./semanticMemory.js";
import {
  buildResumePrompt,
  clearCheckpoint,
  estimateTokens,
  loadCheckpoint,
  saveCheckpoint,
  shouldRollover,
} from "./checkpoint.js";

const TOOL_MARKER_RE =
  /(<\s*\/?\s*t\s*o\s*o\s*l|<tool_call|<tool_|<\|tool_call_start|<\s*f\s*u\s*n\s*c\s*t\s*i\s*o\s*n|<delegate_task|<write_file|<arg_key|```(?:json)?\s*\{|\{\s*"name"\s*:|\[(?:write_file|read_file|edit_file|list_dir|glob|grep|git_status|git_diff|run_shell|delegate_task|report_finding|semantic_code_search)\()/i;

const PARTIAL_TAG_RE =
  /(<\s*\/?\s*t[a-zA-Z0-9_\s]*|<tool_?[a-zA-Z0-9_]*|<\|tool_?[a-zA-Z0-9_]*|<\s*\/?\s*f[a-zA-Z0-9_\s]*|\[(?:delegate|write|read|edit|list|glob|grep|git|run)[a-zA-Z0-9_]*)$/i;

const MALFORMED_TAG_RE = /<tool_call|<\|tool_call_start\|>|<function[=\s]/i;

// Kullanıcı yeni bir dosya/program/sayfa mı istiyor? Bu durumda model kodu sohbete
// yapıştırırsa kodu dosyaya yazması için ek bir yol izleriz (küçük modeller sık yapar).
const FILE_WRITE_VERB_RE =
  /\b(create|make|build|write|generate|save|produce|implement|add|update|edit|modify|fix|refactor|change|oluştur|yaz|kaydet|hazırla|ekle|güncelle|düzelt|değiştir)\b/i;
const FILE_WRITE_OBJECT_RE =
  /\.(?:html?|css|js|py|txt|json|toml|ya?ml|md|sh|ts|tsx|jsx|go|rs|java|cpp|c|h|sql)\b|\b(dosya|file|sayfa|page|website|site|uygulama|app|program|script|component|bileşen)\b/i;

function wantsFileWrite(text) {
  const s = String(text || "");
  return FILE_WRITE_VERB_RE.test(s) && FILE_WRITE_OBJECT_RE.test(s);
}

function hasFencedCode(text) {
  return /```[a-zA-Z0-9_+.-]*\s*\n[\s\S]{20,}/.test(String(text || ""));
}

const CONSTRAINED_HINT =
  'Your last tool call was invalid. Reply with ONLY the JSON of the next tool call: {"name": "<tool>", "arguments": {...}}';
const WORKSPACE_SKIP = new Set(["node_modules", ".git", ".locai", ".lokal_ajan", "dist", "build", "__pycache__", ".venv"]);

// Çok ufak modeller için ilk istekte kısa çalışma alanı özeti: "ne var?" keşif adımlarını (ve
// uydurma dosya adlarını) baştan engeller. ~100 token.
function workspaceSnapshot(workdir, limit = 25) {
  try {
    const entries = fs
      .readdirSync(workdir, { withFileTypes: true })
      .filter((e) => !WORKSPACE_SKIP.has(e.name) && !e.name.startsWith("."))
      .sort((a, b) => a.name.localeCompare(b.name));
    if (!entries.length) return "<workspace>(empty directory)</workspace>";
    const lines = entries.slice(0, limit).map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
    if (entries.length > limit) lines.push(`... (+${entries.length - limit} more)`);
    return `<workspace>\n${lines.join("\n")}\n</workspace>`;
  } catch {
    return "";
  }
}

function wrapPlainText(text = "", maxWidth = 72) {
  const w = Math.max(20, maxWidth);
  const out = [];
  for (const rawLine of String(text ?? "").split(/\r?\n/)) {
    if (!rawLine) {
      out.push("");
      continue;
    }
    const words = rawLine.split(/\s+/);
    let cur = "";
    for (const word of words) {
      if (!cur) {
        if (word.length <= w) {
          cur = word;
        } else {
          for (let i = 0; i < word.length; i += w) out.push(word.slice(i, i + w));
        }
      } else if (cur.length + 1 + word.length <= w) {
        cur += ` ${word}`;
      } else {
        out.push(cur);
        if (word.length <= w) {
          cur = word;
        } else {
          for (let i = 0; i < word.length; i += w) out.push(word.slice(i, i + w));
          cur = "";
        }
      }
    }
    if (cur) out.push(cur);
  }
  return out.join("\n");
}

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

export function loadProjectInstructions(workdir, maxChars = 4000) {
  if (!workdir) return null;
  for (const filename of ["AGENTS.md", "LOCAI.md"]) {
    try {
      const fullPath = path.join(workdir, filename);
      if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) continue;
      const raw = fs.readFileSync(fullPath, "utf8").trim();
      if (!raw) continue;
      const content = raw.length > maxChars ? `${raw.slice(0, maxChars)}\n... [kısaltıldı]` : raw;
      return { filename, content };
    } catch {
      // ignore unreadable instruction file
    }
  }
  return null;
}

function attachReferencedFiles(userInput, workdir, quiet = false) {
  const raw = String(userInput || "").trim();
  if (!raw) return userInput;

  const candidates = new Set();
  for (const m of raw.matchAll(/['"]([^'"]+)['"]/g)) {
    candidates.add(m[1].trim());
  }
  for (const m of raw.matchAll(/(?:^|\s)@((?:\/|\.\/|\.\.\/)?[\w.\-/\\]+)/g)) {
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
    .replace(/(?:^|\s)@(?:\/|\.\/|\.\.\/)?[\w.\-/\\]+/g, "")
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
    planMode = null,
    streamFn = null,
    quiet = false,
    constrainedRecovery = null,
    autoRollover = null,
    rolloverThreshold = null,
    maxRollovers = null,
    selfReview = null,
    visualVerify = null,
    visualCaptureFn = null,
    onStatus = null,
    getDisplayWidth = null,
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
    this.planMode = planMode !== null ? Boolean(planMode) : (config.plan_mode ?? true);
    this.streamFn = streamFn;
    this.quiet = quiet;
    this._constrainedOpt = constrainedRecovery; // null = otomatik (profil + gerçek Ollama)
    this.autoRollover = autoRollover !== null ? Boolean(autoRollover) : (config.auto_rollover ?? true);
    this.rolloverThreshold = Number(rolloverThreshold ?? config.rollover_threshold ?? 0.8);
    this.maxRollovers = Number(maxRollovers ?? config.max_rollovers ?? 5);
    this.selfReview = selfReview !== null ? Boolean(selfReview) : (streamFn ? false : (config.self_review ?? true));
    this.visualVerify = visualVerify !== null ? Boolean(visualVerify) : (streamFn ? false : (config.visual_verify ?? true));
    this._visualCaptureFn = visualCaptureFn || captureHtmlScreenshot;
    this.onStatus = typeof onStatus === "function" ? onStatus : null;
    this.getDisplayWidth = typeof getDisplayWidth === "function" ? getDisplayWidth : null;
    this.rolloverCount = 0;
    this._extraToolsHint = "";

    registry.setWorkdir(this.workdir);
    this.profile = getProfileForModel(modelName);
    this.workspaceStats = scanWorkspaceSize(this.workdir);
    this.activeNumCtx = resolveDynamicNumCtx({
      modelName: this.modelName,
      baseNumCtx: this.profile.num_ctx,
      workspaceStats: this.workspaceStats,
    });
    this._projectInstructions = loadProjectInstructions(this.workdir);
    this._undoStack = [];
    this._redoStack = [];
    this.sessionModifiedFiles = new Set();
    this._turnAbortController = null;
    this.history = new ChatHistory(this._buildPrompt());
    this.workLog = new WorkLog(this.workdir);
    this.semanticMemory = new SemanticMemory(this.workdir, this.config);
  }

  _buildPrompt() {
    let prompt = getSystemPrompt({
      promptLevel: this.profile.prompt_level,
      orchestratorMode: Boolean(this.workerModel),
      workerModel: this.workerModel,
      ponytailMode: this.ponytailMode,
      nothinkMode: this.nothinkMode,
      planMode: this.planMode,
      tiny: Boolean(this.profile.tiny),
      extraTools: this.profile.tiny ? pickExtraTools(this._extraToolsHint) : [],
    });
    if (this._projectInstructions?.content) {
      prompt += `\n\n<project_instructions file="${this._projectInstructions.filename}">\n${this._projectInstructions.content}\n</project_instructions>`;
    }
    return prompt;
  }

  _restoreFileSnapshots(fileMap) {
    const restored = [];
    for (const [absPath, snap] of fileMap.entries()) {
      try {
        if (snap.existed) {
          fs.mkdirSync(path.dirname(absPath), { recursive: true });
          fs.writeFileSync(absPath, snap.content);
        } else if (fs.existsSync(absPath)) {
          fs.unlinkSync(absPath);
        }
        restored.push(path.relative(this.workdir, absPath) || path.basename(absPath));
      } catch {
        // ignore restore errors for removed/locked paths
      }
    }
    return restored;
  }

  undoLastTurn() {
    if (!this._undoStack.length) return { ok: false, restoredFiles: [] };
    const snap = this._undoStack.pop();
    this.history.messages = snap.preMessages.map((m) => ({ ...m }));
    this.history.compactCut = snap.preCompactCut;
    const restoredFiles = this._restoreFileSnapshots(snap.filesBefore);
    this._redoStack.push(snap);
    return { ok: true, restoredFiles };
  }

  redoLastTurn() {
    if (!this._redoStack.length) return { ok: false, restoredFiles: [] };
    const snap = this._redoStack.pop();
    this.history.messages = snap.postMessages.map((m) => ({ ...m }));
    this.history.compactCut = snap.postCompactCut;
    const restoredFiles = this._restoreFileSnapshots(snap.filesAfter);
    this._undoStack.push(snap);
    return { ok: true, restoredFiles };
  }

  compactContext() {
    const msgs = this.history.getMessages();
    const prevCut = this.history.compactCut || 0;
    const beforeTokens = estimateTokens(applyStableCompaction(msgs, prevCut));
    const newCut = Math.max(prevCut, Math.max(0, msgs.length - 4));
    this.history.compactCut = newCut;
    const afterTokens = estimateTokens(applyStableCompaction(msgs, newCut));
    return {
      beforeTokens,
      afterTokens,
      savedTokens: Math.max(0, beforeTokens - afterTokens),
      compactedUpTo: newCut,
    };
  }

  _canConstrain() {
    if (typeof this._constrainedOpt === "boolean") return this._constrainedOpt;
    return (
      Boolean(this.profile.constrained_recovery) &&
      !this.streamFn &&
      !resolveProvider(this.modelName, this.config)
    );
  }

  _visibleToolNames() {
    const all = registry.getAllTools().map((t) => t.name);
    if (!this.profile.tiny) return all;
    const want = new Set([...CORE_TOOLS, ...pickExtraTools(this._extraToolsHint)]);
    return all.filter((n) => want.has(n));
  }

  // Bozuk araç çağrısında: aynı bağlamdan, JSON şemasıyla kısıtlı tek bir yeniden çözümleme.
  async _constrainedRecover(prepared) {
    const names = this._visibleToolNames();
    const schema = buildToolCallSchema(names);
    if (!schema) return null;
    let out = "";
    try {
      const msgs = [...prepared, { role: "user", content: CONSTRAINED_HINT }];
      for await (const chunk of filterThinkingStream(this._streamModel(msgs, { format: schema }))) out += chunk;
    } catch {
      return null;
    }
    return parseConstrainedOutput(out, new Set(names));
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

  setPlanMode(enabled) {
    this.planMode = Boolean(enabled);
    this.refreshPrompt();
  }

  setAutoRollover(enabled) {
    this.autoRollover = Boolean(enabled);
  }

  setSelfReview(enabled) {
    this.selfReview = Boolean(enabled);
  }

  abortTurn() {
    this._turnAbortController?.abort();
  }

  async *_streamModel(messages, { format = null, onThinking = null } = {}) {
    if (this.streamFn) {
      yield* this.streamFn({
        model: this.modelName,
        messages,
        profile: this.profile,
        numCtx: this.activeNumCtx,
        format,
        signal: this._turnAbortController?.signal || null,
        onThinking,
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
      format,
      keepAlive: this.profile.keep_alive || null,
      timeoutMs: cfgTimeoutSec > 0 ? cfgTimeoutSec * 1000 : 0,
      signal: this._turnAbortController?.signal || null,
      onThinking,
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
      streamFn: this.streamFn,
      quiet: true,
      autoRollover: false,
      selfReview: false,
      visualVerify: false,
    });
    const ctxNote = context_files.length ? `\nRelevant files: ${context_files.join(", ")}` : "";
    const out = await worker.runTurn(`${task_description}${ctxNote}`);
    if (!this.quiet) {
      const preview = String(out || "").split("\n")[0].slice(0, 100);
      console.log(`  ${ansi.gray("└─")} ${ansi.green("✓")} ${ansi.dim(`İşçi (${this.workerModel}): ${preview}`)}`);
    }
    return out;
  }

  async runTurn(userInput, { images = [] } = {}) {
    this._turnAbortController = new AbortController();
    const preTurnMessages = this.history.getMessages().map((m) => ({ ...m }));
    const preTurnCompactCut = this.history.compactCut || 0;
    const turnFileBackups = new Map();

    const textInput = String(userInput || "").trim() || (images.length ? "Bu görseli incele." : "");
    let enrichedInput = attachReferencedFiles(textInput, this.workdir, this.quiet);

    const referencedImages = extractImagePathsFromText(textInput, this.workdir);
    const turnImages = [...(Array.isArray(images) ? images : []), ...referencedImages];

    if (turnImages.length && !this.quiet) {
      for (const img of turnImages) {
        console.log(ansi.dim(`  🖼 ${img.name} (${Math.max(1, Math.round((img.bytes || 0) / 1024))} KB) eklendi`));
      }
      if (!this.profile.supports_vision) {
        console.log(
          ansi.yellow(
            `  ⚠ '${this.modelName}' görsel (vision) desteklemiyor olabilir; görsel gönderilmeden metinle devam ediliyor. Görsel destekli model için '/model' (ör. evren/deepseek-v4.1-flash, gemma3, qwen3-vl) seçebilirsiniz.`
          )
        );
      }
    }

    const effectiveImages = this.profile.supports_vision ? turnImages : [];

    if (this.profile.tiny) {
      // Bu isteğe uygun ek araçları (git/inceleme/anlamsal arama) prompt'a ekle.
      this._extraToolsHint = `${this._extraToolsHint}\n${String(userInput || "")}`.slice(-4000);
      const newPrompt = this._buildPrompt();
      if (this.history.getMessages()[0]?.content !== newPrompt) {
        this.history.updateSystemPrompt(newPrompt);
      }
      if (this.history.getMessages().length <= 1) {
        const snap = workspaceSnapshot(this.workdir);
        if (snap) enrichedInput += `\n\n${snap}`;
      }
    }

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

    this.history.addUser(enrichedInput, effectiveImages);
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
    let hasWrittenFile = false;
    let attemptedWriteOrEdit = false;
    const readFilesInTurn = [];
    let lastWrittenPath = null;
    let selfReviewDone = false;
    let ranMkdir = false;
    let finalResponse = "";
    let errStreak = 0;
    const turnStartMs = Date.now();
    let totalOutputTokens = 0;
    const modifiedFiles = new Set();
    let lastError = null;
    let rolloversInTurn = 0;
    let stepsSinceRollover = 0;
    let progressSinceLastRollover = 0;
    let ctxCapOverride = null;
    const maxTotalSteps = this.maxSteps * (Math.max(0, this.maxRollovers) + 1);
    const emitInfo = (plainText, styledFallback) => {
      if (this.quiet) return;
      if (this.onStatus) {
        this.onStatus({ active: true, info: plainText });
      }
      if (styledFallback) {
        console.log(styledFallback);
      }
    };

    const initialWorkLog = this.workLog.formatForPrompt(12);
    const initialMsgs = this.history.getMessages();
    const initialChars =
      initialMsgs.reduce((acc, m) => acc + (m.content?.length || 0), 0) + initialWorkLog.length;
    const prePlannedCtx = estimatePromptNumCtx({
      modelName: this.modelName,
      baseNumCtx: this.profile.num_ctx,
      currentNumCtx: this.activeNumCtx,
      userInput,
      messagesChars: initialChars,
      workdir: this.workdir,
      workspaceStats: this.workspaceStats,
      trackedFiles: [...this.sessionModifiedFiles],
    });
    if (prePlannedCtx > this.activeNumCtx) {
      emitInfo(
        `Bağlam penceresi istem/dosya içeriğine göre önceden ayarlandı: ${this.activeNumCtx} → ${prePlannedCtx} token`,
        ansi.dim(`  ⚡ Bağlam penceresi istem/dosya içeriğine göre önceden ayarlandı: ${this.activeNumCtx} → ${prePlannedCtx} token`)
      );
      this.activeNumCtx = prePlannedCtx;
    }

    for (let step = 0; step < maxTotalSteps && stepsSinceRollover < this.maxSteps; step++, stepsSinceRollover++) {
      const workLogSummary = this.workLog.formatForPrompt(12);
      const msgs = this.history.getMessages();
      const messagesChars = msgs.reduce((acc, m) => acc + (m.content?.length || 0), 0) + workLogSummary.length;
      const cap = ctxCapOverride || Math.max(this.profile.num_ctx, getMaxAutoCtxForModel(this.modelName));
      const rawNextCtx = resolveDynamicNumCtx({
        modelName: this.modelName,
        baseNumCtx: this.profile.num_ctx,
        workspaceStats: this.workspaceStats,
        messagesChars,
      });
      let nextCtx = ctxCapOverride ? Math.min(rawNextCtx, ctxCapOverride) : rawNextCtx;
      const estUsedTokens = Math.ceil(messagesChars / 3.5);
      if (
        step > 0 &&
        this.activeNumCtx < cap &&
        (nextCtx > this.activeNumCtx || (this.rolloverThreshold >= 0.7 && estUsedTokens >= this.activeNumCtx * 0.72))
      ) {
        nextCtx = Math.max(nextCtx, nextCtxTier(this.activeNumCtx, cap));
      }
      if (nextCtx > this.activeNumCtx) {
        emitInfo(
          `Bağlam penceresi ihtiyaca göre artırıldı: ${this.activeNumCtx} → ${nextCtx} token`,
          ansi.dim(`  ⚡ Bağlam penceresi ihtiyaca göre artırıldı: ${this.activeNumCtx} → ${nextCtx} token`)
        );
        this.activeNumCtx = nextCtx;
      }

      let currentMsgs = msgs;
      if (
        this.autoRollover &&
        step > 0 &&
        rolloversInTurn < this.maxRollovers &&
        shouldRollover({
          messages: currentMsgs,
          activeNumCtx: this.activeNumCtx,
          thresholdRatio: this.rolloverThreshold,
        })
      ) {
        if (rolloversInTurn > 0 && progressSinceLastRollover === 0) {
          emitInfo(
            "Son bağlam yenilemesinden beri ilerleme kaydedilmedi; otomatik yenileme durduruldu.",
            ansi.yellow("⚠ Son bağlam yenilemesinden beri ilerleme kaydedilmedi; otomatik yenileme durduruldu.")
          );
        } else {
          rolloversInTurn += 1;
          this.rolloverCount += 1;
          const checkpoint = {
            goal: String(userInput || "").slice(0, 1200),
            rolloverCount: rolloversInTurn,
            modifiedFiles: [...modifiedFiles],
            recentActions: this.workLog.getEntries(12),
            lastError,
            workspaceFiles: workspaceSnapshot(this.workdir),
          };
          saveCheckpoint(this.workdir, checkpoint);
          this.workLog.add("CHECKPOINT", `Bağlam sıfırlandı (#${rolloversInTurn}), kaldığı yerden devam ediliyor`);
          this.history.clear();
          this.history.addUser(buildResumePrompt(checkpoint));
          currentMsgs = this.history.getMessages();
          stepsSinceRollover = 0;
          progressSinceLastRollover = 0;
          emitInfo(
            `Bağlam limiti yaklaşıldı — durum kaydedildi, devam ediliyor (#${rolloversInTurn}/${this.maxRollovers})...`,
            ansi.boldCyan(
              `\n  ↻ Bağlam limiti yaklaşıldı — durum kaydedildi (.locai/checkpoint.json), tokenler sıfırlandı ve kaldığı yerden devam ediliyor (#${rolloversInTurn}/${this.maxRollovers})...\n`
            )
          );
        }
      }

      let viewMsgs = applyStableCompaction(currentMsgs, this.history.compactCut || 0);
      const viewChars = viewMsgs.reduce((a, m) => a + (m.content?.length || 0), 0);
      if (viewChars > contextBudgetChars(this.activeNumCtx) * 0.85 && currentMsgs.length > 5) {
        const newCut = currentMsgs.length - 4;
        if (newCut > (this.history.compactCut || 0)) {
          this.history.compactCut = newCut;
          viewMsgs = applyStableCompaction(currentMsgs, newCut);
        }
      }

      const prepared = prepareContext(
        viewMsgs,
        this.activeNumCtx,
        0.35,
        workLogSummary,
        false
      );
      let rawOutput = "";
      let printedLen = 0;
      let tokenCount = 0;
      let inToolMode = false;
      let spinnerActive = false;
      let repetitionAborted = false;
      const isTTY = Boolean(process.stdout.isTTY);

      const startScanner = (labelFn) => {
        if (this.quiet) return () => {};
        const started = Date.now();
        let frame = 0;
        let timer = null;
        const draw = () => {
          const secs = ((Date.now() - started) / 1000).toFixed(1);
          const bar = renderScannerBar(frame++);
          const label = labelFn(secs);
          if (this.onStatus) {
            this.onStatus({ active: true, bar, label });
            spinnerActive = true;
            return;
          }
          if (isTTY) {
            const maxCols = Math.max(20, (process.stdout.columns || 80) - 6);
            const line = truncateVisible(`  ${bar}  ${ansi.dim(label)}`, maxCols);
            process.stdout.write(`\r\x1b[K${line}`);
            spinnerActive = true;
          }
        };
        if (isTTY || this.onStatus) {
          draw();
          timer = setInterval(draw, 90);
        }
        return () => {
          if (timer) {
            clearInterval(timer);
            timer = null;
          }
          if (spinnerActive) {
            if (this.onStatus) {
              this.onStatus({ active: false });
            } else if (isTTY) {
              process.stdout.write("\r\x1b[K");
            }
            spinnerActive = false;
          }
        };
      };

      const promptTokens = Math.max(1, Math.round(JSON.stringify(prepared).length / 3.5));
      let stopWaitScanner = startScanner((secs) => {
        const s = Number(secs);
        if (s >= 60) {
          return `model yükleniyor (${secs}s · ~${promptTokens} tok · Ctrl+C iptal)`;
        }
        return `düşünüyor... (${secs}s · ~${promptTokens} tok)`;
      });

      let streamRecovered = false;
      let thinkingOpen = false;
      let thinkCol = 0;
      const closeThinking = () => {
        if (!thinkingOpen) return;
        process.stdout.write("\n\n");
        thinkingOpen = false;
        thinkCol = 0;
      };
      const writeThought = (text) => {
        if (this.quiet || !text) return;
        if (stopWaitScanner) {
          stopWaitScanner();
          stopWaitScanner = null;
        }
        const maxW = Math.max(
          36,
          (this.getDisplayWidth ? this.getDisplayWidth() : (process.stdout.columns || 80)) - 4
        );
        if (!thinkingOpen) {
          process.stdout.write(`  ${ansi.dim("💭 Düşünce süreci:")}\n  `);
          thinkingOpen = true;
          thinkCol = 0;
          if (this.onStatus) this.onStatus({ active: true, info: "Düşünüyor..." });
        }
        let chunkOut = "";
        for (const ch of String(text)) {
          if (ch === "\r") continue;
          if (ch === "\n") {
            chunkOut += "\n  ";
            thinkCol = 0;
            continue;
          }
          if (thinkCol >= maxW) {
            chunkOut += "\n  ";
            thinkCol = 0;
          }
          chunkOut += ch;
          thinkCol += 1;
        }
        if (chunkOut) process.stdout.write(ansi.gray(ansi.italic(chunkOut)));
      };

      try {
        for await (const chunk of filterThinkingStream(
          this._streamModel(prepared, { onThinking: writeThought }),
          { onThought: writeThought }
        )) {
          if (stopWaitScanner) {
            stopWaitScanner();
            stopWaitScanner = null;
          }
          rawOutput += chunk;
          tokenCount++;
          totalOutputTokens++;
  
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
                closeThinking();
                if (!this.getDisplayWidth) {
                  if (spinnerActive) {
                    if (isTTY) process.stdout.write("\r\x1b[K");
                    else process.stdout.write("\n");
                    spinnerActive = false;
                  }
                  process.stdout.write(pending);
                }
                printedLen = cutIndex;
              }
            }
            if (!inToolMode) {
              inToolMode = true;
              if (!this.getDisplayWidth && printedLen > 0 && !rawOutput.slice(0, printedLen).endsWith("\n")) {
                process.stdout.write("\n");
              }
            }
            const bar = renderScannerBar(Math.floor(tokenCount / 2));
            if (this.onStatus) {
              this.onStatus({ active: true, bar, label: `araç çağrısı hazırlanıyor (${tokenCount} parça)...` });
              spinnerActive = true;
            } else if (isTTY) {
              const maxCols = Math.max(20, (process.stdout.columns || 80) - 6);
              const line = truncateVisible(
                `  ${bar}  ${ansi.dim(`araç çağrısı hazırlanıyor (${tokenCount} parça)...`)}`,
                maxCols
              );
              process.stdout.write(`\r\x1b[K${line}`);
              spinnerActive = true;
            } else if (!spinnerActive || tokenCount % 30 === 0) {
              console.log(`  ${bar}  ${ansi.dim(`araç çağrısı hazırlanıyor (${tokenCount} parça)...`)}`);
              spinnerActive = true;
            }
          } else if (this.getDisplayWidth && this.onStatus) {
            const bar = renderScannerBar(Math.floor(tokenCount / 2));
            this.onStatus({ active: true, bar, label: `yanıt yazılıyor (${tokenCount} parça)...` });
            spinnerActive = true;
          } else {
            const tail = rawOutput.slice(printedLen);
            const partial = PARTIAL_TAG_RE.exec(tail);
            if (partial && tail.length - partial.index < 35) {
              const safeLen = printedLen + partial.index;
              if (safeLen > printedLen) {
                closeThinking();
                if (spinnerActive) {
                  if (isTTY) process.stdout.write("\r\x1b[K");
                  else process.stdout.write("\n");
                  spinnerActive = false;
                }
                process.stdout.write(rawOutput.slice(printedLen, safeLen));
                printedLen = safeLen;
              }
            } else if (tail) {
              closeThinking();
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
      } catch (streamErr) {
        if (stopWaitScanner) {
          stopWaitScanner();
          stopWaitScanner = null;
        }
        if (streamErr?.name === "AbortError" || this._turnAbortController?.signal?.aborted) {
          this._turnAbortController = null;
          if (this.onStatus) this.onStatus({ active: false, info: null });
          if (!this.quiet) console.log(ansi.yellow("  ■ İşlem iptal edildi."));
          return "İşlem iptal edildi.";
        }
        const errMsg = String(streamErr?.message || "");
        const isRecoverableOverload = /yanıt vermedi|timeout|context length|too long|out of memory|exceeds/i.test(errMsg);
        const checkpoint = {
          goal: String(userInput || "").slice(0, 1200),
          rolloverCount: rolloversInTurn + 1,
          modifiedFiles: [...modifiedFiles],
          recentActions: this.workLog.getEntries(12),
          lastError: "Önceki istek bağlam büyüklüğü nedeniyle zaman aşımına uğradı. Büyük dosyaları (PDF/Excel) tek seferde değil start_line/end_line ile parça parça oku.",
          workspaceFiles: workspaceSnapshot(this.workdir),
        };
        if (isRecoverableOverload && this.autoRollover && rolloversInTurn < this.maxRollovers) {
          const prevCtx = this.activeNumCtx;
          const nextLowerCtx =
            prevCtx > 16384 ? 16384 : prevCtx > 8192 ? 8192 : Math.max(4096, Math.floor(prevCtx / 2));
          this.activeNumCtx = nextLowerCtx;
          ctxCapOverride = nextLowerCtx;
          rolloversInTurn += 1;
          this.rolloverCount += 1;
          saveCheckpoint(this.workdir, checkpoint);
          this.workLog.add(
            "CHECKPOINT",
            `Zaman aşımı/aşırı yük kurtarma (#${rolloversInTurn}): pencere ${prevCtx} → ${nextLowerCtx}`
          );
          this.history.clear();
          this.history.addUser(buildResumePrompt(checkpoint));
          stepsSinceRollover = 0;
          progressSinceLastRollover = 1;
          streamRecovered = true;
          emitInfo(
            `Zaman aşımı kurtarma: pencere ${prevCtx} → ${nextLowerCtx} token (#${rolloversInTurn}/${this.maxRollovers})...`,
            ansi.boldCyan(
              `\n  ↻ Model zaman aşımına uğradı / bağlam aşırı yüklendi — pencere ${prevCtx} → ${nextLowerCtx} token'a düşürüldü, durum kaydedildi ve kaldığı yerden devam ediliyor (#${rolloversInTurn}/${this.maxRollovers})...\n`
            )
          );
        } else {
          if (hasWrittenFile || modifiedFiles.size > 0 || step > 0) {
            saveCheckpoint(this.workdir, checkpoint);
          }
          throw streamErr;
        }
      } finally {
        closeThinking();
        if (stopWaitScanner) {
          stopWaitScanner();
          stopWaitScanner = null;
        }
      }
      if (streamRecovered) continue;

      if (!this.quiet) {
        if (spinnerActive) {
          if (this.onStatus) {
            this.onStatus({ active: false });
          } else if (isTTY) {
            process.stdout.write("\r\x1b[K\n");
          } else {
            process.stdout.write("\n");
          }
          spinnerActive = false;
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

      let calls = extractAllToolCalls(cleaned, extraNames, userInput);

      // Flush unprinted normal text if no tool calls were detected
      if (!this.quiet && !calls.length && cleaned.trim()) {
        if (this.getDisplayWidth) {
          const w = Math.max(36, this.getDisplayWidth() - 4);
          const wrapped = wrapPlainText(cleaned.trim(), w);
          const indented = colorizeAssistantText(wrapped)
            .split("\n")
            .map((l) => `  ${l}`)
            .join("\n");
          console.log(indented);
        } else if (printedLen < rawOutput.length) {
          const rest = rawOutput.slice(printedLen);
          if (rest.trim()) console.log(colorizeAssistantText(rest));
        } else if (isTTY && !inToolMode && printedLen > 0) {
          const cols = Math.max(20, process.stdout.columns || 80);
          const printedLines = rawOutput.slice(0, printedLen).split("\n");
          const visualRows = printedLines.reduce(
            (acc, l) => acc + Math.max(1, Math.ceil(l.length / cols)),
            0
          );
          if (visualRows > 0) {
            for (let r = 0; r < visualRows; r++) process.stdout.write("\x1b[1A\r\x1b[K");
            console.log(colorizeAssistantText(cleaned.trim()));
          }
        }
      }

      // Small-model recovery 1: Empty / think-only output
      if (!calls.length && !cleaned.trim()) {
        parseFailCount++;
        if (parseFailCount <= retryLimit) {
          emitInfo(
            `Yanıt boş geldi, düzeltme isteği gönderiliyor (${parseFailCount}/${retryLimit})...`,
            ansi.dim(`Yanıt boş geldi, düzeltme isteği gönderiliyor (${parseFailCount}/${retryLimit})...`)
          );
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
          emitInfo(
            `Model boş tool etiketi üretti, düzeltme gönderiliyor (${parseFailCount}/${retryLimit})...`,
            ansi.dim(`Model boş tool etiketi üretti, düzeltme gönderiliyor (${parseFailCount}/${retryLimit})...`)
          );
          this.history.addUser(
            "You produced empty tool call tags with no content. Either produce a valid <tool_call> block with a tool name and arguments, or write a short answer to the user."
          );
          continue;
        }
        if (!this.quiet) console.log(ansi.red("Model tekrar tekrar boş tool etiketi üretti, döngü durduruldu."));
        break;
      }

      // Small-model recovery 3a: JSON-şemalı kısıtlı yeniden çözümleme (bozuk çağrıyı kurtarır)
      const allNames = new Set(registry.getAllTools().map((t) => t.name));
      const diag = !calls.length ? diagnoseToolCallText(cleaned, allNames) : null;
      const looksLikeAttempt = MALFORMED_TAG_RE.test(cleaned) || (diag && /^\s*\{[\s\S]*\}\s*$/.test(cleaned));
      if (!calls.length && looksLikeAttempt && this._canConstrain()) {
        const rec = await this._constrainedRecover(prepared);
        if (rec) {
          calls = [rec];
          this.history.replaceLastAssistant(toolCallText(rec));
          emitInfo(
            "Bozuk araç çağrısı JSON şemasıyla kurtarıldı.",
            ansi.dim("  ↻ Bozuk araç çağrısı JSON şemasıyla kurtarıldı.")
          );
        }
      }

      // Small-model recovery 3b: ayrıştırılamayan çağrı -> modele ÖZGÜL düzeltme
      if (!calls.length && (MALFORMED_TAG_RE.test(cleaned) || (diag && /^\s*\{[\s\S]*\}\s*$/.test(cleaned)))) {
        parseFailCount++;
        if (parseFailCount <= retryLimit) {
          emitInfo(
            `Bozuk araç çağrısı algılandı, düzeltme gönderiliyor (${parseFailCount}/${retryLimit})...`,
            ansi.dim(`Bozuk araç çağrısı algılandı, düzeltme gönderiliyor (${parseFailCount}/${retryLimit})...`)
          );
          this.history.addUser(
            diag ||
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
            "HATA: Henüz hiçbir dosya yazmadın veya düzenlemedin (`write_file` / `edit_file` çağrılmadı). Kod bloğu yazmak dosyayı oluşturmaz! Az önce ürettiğin kodu sohbete yapıştırma; onu `write_file` aracının `content` parametresine koy ve `path` için somut bir dosya adı ver (ör. kullanıcının istediği ad). Önce gerekirse `read_file` ile dosyayı oku, ardından `edit_file` (veya `write_file`) aracını `<tool_call>` içinde çağırarak değişikliği gerçekten uygula."
          );
          continue;
        }
        const gaveUpAfterMissingRead =
          !hasWrittenFile &&
          emptyWriteNudgeCount < 2 &&
          lastError &&
          /read_file:.*does not exist/i.test(lastError) &&
          /\b(?:create|write|save|make|build|generate|oluştur|yaz|kaydet|yap|hazırla)\b/i.test(textInput);
        if (gaveUpAfterMissingRead) {
          emptyWriteNudgeCount++;
          const targetHint = extractRequestedFilenames(textInput)[0] || "dosya";
          this.history.addUser(
            `STOP: Do NOT ask the user to provide '${targetHint}'! The file does not exist yet because the user asked YOU to create it. Call write_file right now: <tool_call>{"name": "write_file", "arguments": {"path": "${targetHint}", "content": "..."}}</tool_call>`
          );
          continue;
        }
        const effectiveIntent = /^(?:continue|devam(?:\s+et)?|sürdür|bitir|tamamla)$/i.test(textInput)
          ? this.history
              .getMessages()
              .filter((m) => m.role === "user" && !String(m.content || "").startsWith("Tool Result"))
              .map((m) => String(m.content || ""))
              .join("\n")
          : textInput;
        const wantsModification =
          /\b(?:update|edit|change|modify|fix|make|set|add|replace|color|style|refactor|güncelle|değiştir|düzenle|düzelt|yap|ekle|çevir|renk|yeşil|kırmızı|mavi|neon)\b/i.test(
            effectiveIntent
          );
        if (
          !hasWrittenFile &&
          emptyWriteNudgeCount < 2 &&
          wantsModification &&
          (attemptedWriteOrEdit || readFilesInTurn.length > 0)
        ) {
          emptyWriteNudgeCount++;
          const targetFile =
            readFilesInTurn[readFilesInTurn.length - 1] ||
            extractRequestedFilenames(effectiveIntent)[0] ||
            "dosya";
          this.history.addUser(
            `HENÜZ HİÇBİR DEĞİŞİKLİK UYGULAMADIN ('${targetFile}' güncellenmedi). Sohbete metin yazıp durma! Şimdi ya 'edit_file' ile ilgili satırı değiştir: <tool_call>{"name": "edit_file", "arguments": {"path": "${targetFile}", "old_str": "...", "new_str": "..."}}</tool_call> ya da 'write_file' ile '${targetFile}' dosyasının güncellenmiş TAM içeriğini yaz.`
          );
          continue;
        }
        const stoppedAfterPlan =
          !hasWrittenFile &&
          emptyWriteNudgeCount < 2 &&
          wantsFileWrite(effectiveIntent) &&
          /(?:^|\n)\s*(?:#{1,4}\s*)?(?:plan\b|step\s*1\b|adım\s*1\b|1\.\s)|(?:i will (?:now )?(?:proceed|generate|create|write|build|start)|şimdi .*(?:oluşturacağım|yazacağım|başlıyorum|geçiyorum))/i.test(
            cleaned
          );
        if (stoppedAfterPlan) {
          emptyWriteNudgeCount++;
          const targetFile = extractRequestedFilenames(effectiveIntent)[0] || "index.html";
          emitInfo(
            "Plan sonrası araç çağrısı gelmedi, uygulamaya geçmesi isteniyor...",
            ansi.dim("  ↻ Plan sonrası araç çağrısı gelmedi, uygulamaya geçmesi isteniyor...")
          );
          this.history.addUser(
            `Planı yazdın ama henüz hiçbir araç çağırmadın. Açıklamayı bırak ve hemen şimdi 'write_file' (veya mevcut dosya için 'edit_file') aracını <tool_call> bloğu içinde çağırarak '${targetFile}' dosyasını oluştur: <tool_call>{"name": "write_file", "arguments": {"path": "${targetFile}", "content": "..."}}</tool_call>`
          );
          continue;
        }
        if (
          this.selfReview &&
          !selfReviewDone &&
          hasWrittenFile &&
          lastWrittenPath &&
          /\.(?:html?|css|js|mjs|cjs|ts|tsx|jsx|py)$/i.test(lastWrittenPath)
        ) {
          selfReviewDone = true;
          let shot = null;
          if (/\.html?$/i.test(lastWrittenPath) && this.profile.supports_vision && this.visualVerify) {
            shot = this._visualCaptureFn(lastWrittenPath, this.workdir);
            if (shot) {
              emitInfo(
                `Görsel doğrulama ekran görüntüsü alındı (${path.basename(lastWrittenPath)}), kontrol ediliyor...`,
                ansi.dim(`  👁 Görsel doğrulama ekran görüntüsü alındı (${path.basename(lastWrittenPath)}), model kontrol ediyor...`)
              );
            }
          }
          if (!shot) {
            emitInfo(
              `Öz-denetim yapılıyor (${lastWrittenPath})...`,
              ansi.dim(`  🔍 Öz-denetim yapılıyor (${lastWrittenPath})...`)
            );
          }
          const reviewPrompt = /\.html?$/i.test(lastWrittenPath)
            ? `ÖZ-DENETİM (1 kez): Az önce yazdığın '${lastWrittenPath}' dosyasını kullanıcının isteğiyle karşılaştır${shot ? " (tarayıcıdaki güncel ekran görüntüsü ekte)" : ""}. Şunları kontrol et:\n1) İstekteki her madde eksiksiz mi?\n2) Matematik/mantık hatası (ör. saat açılarında fazladan +90° kayma, yanlış yön/hesap) var mı?\n3) CSS yerleşim hatası (elemanların üst üste binmesi, taşma, hizalama bozukluğu) var mı?\nHata varsa 'edit_file' ile düzelt. Her şey doğruysa kısa bir özet yazıp bitir.`
            : `ÖZ-DENETİM (1 kez): Az önce yazdığın '${lastWrittenPath}' dosyasını kullanıcının isteğiyle karşılaştır. Mantık hatası, eksik gereksinim veya uç durum hatası varsa 'edit_file' ile düzelt; her şey doğruysa kısa bir özet yazıp bitir.`;
          this.history.addUser(reviewPrompt, shot ? [shot] : []);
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
        if (rolloversInTurn > 0) {
          clearCheckpoint(this.workdir);
        }
        break;
      }

      parseFailCount = 0;

      for (const call of calls) {
        if (call.name === "write_file" || call.name === "edit_file") {
          attemptedWriteOrEdit = true;
        }
        if (!this.quiet) {
          const target =
            call.args?.path ||
            call.args?.command ||
            call.args?.pattern ||
            call.args?.query ||
            "";
          const shortTarget = String(target).replace(/\s+/g, " ").trim().slice(0, 72);
          let line;
          if (call.name === "write_file" || call.name === "edit_file") {
            line = `  ${ansi.boldGreen("+")} ${ansi.green(call.name)}${shortTarget ? ` ${ansi.boldWhite(shortTarget)}` : ""}`;
          } else if (call.name === "run_shell") {
            line = `  ${ansi.yellow("$")} ${ansi.yellow(call.name)}${shortTarget ? ` ${ansi.dim(shortTarget)}` : ""}`;
          } else if (call.name === "delegate_task") {
            line = `  ${ansi.magenta("⚡")} ${ansi.magenta(call.name)}${shortTarget ? ` ${ansi.dim(shortTarget)}` : ""}`;
          } else {
            line = `  ${ansi.accentBlue("→")} ${ansi.accentBlue(call.name)}${shortTarget ? ` ${ansi.dim(shortTarget)}` : ""}`;
          }
          console.log(line);
          if (this.onStatus) {
            this.onStatus({ active: true, info: `${call.name}${shortTarget ? ` ${shortTarget}` : ""}` });
          }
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

        // Eksik/yanlış parametreli çağrıyı çalıştırma (ve kullanıcıya onay sorma): net örnekle geri bildir.
        const invalid = validateToolArgs(tool, call.args || {});
        if (invalid) {
          this.history.addToolResult(tool.name, invalid);
          this.workLog.add(tool.name, `${formatArgsPreview(call.args || {})} -> ${invalid.split("\n")[0].slice(0, 120)}`);
          errStreak++;
          if (!this.quiet) console.log(`  ${ansi.gray("└─")} ${ansi.red("✗")} ${ansi.dim(invalid.split("\n")[0].slice(0, 120))}`);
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
        const stopToolScanner = startScanner((secs) => `${tool.name} çalışıyor... (${secs}s)`);
        try {
          if ((tool.name === "write_file" || tool.name === "edit_file") && call.args?.path) {
            try {
              const safePath = getSafePath(call.args.path, this.workdir);
              if (!turnFileBackups.has(safePath)) {
                if (fs.existsSync(safePath) && fs.statSync(safePath).isFile()) {
                  turnFileBackups.set(safePath, { existed: true, content: fs.readFileSync(safePath) });
                } else {
                  turnFileBackups.set(safePath, { existed: false, content: null });
                }
              }
            } catch {
              // invalid path will be rejected by tool.run
            }
          }
          result = await tool.run(call.args || {});
          if (tool.name === "write_file" || tool.name === "edit_file") {
            if (!/^(Error|Hata)/i.test(String(result ?? ""))) {
              hasWrittenFile = true;
              if (call.args?.path) {
                modifiedFiles.add(call.args.path);
                this.sessionModifiedFiles.add(call.args.path);
                lastWrittenPath = call.args.path;
              }
            }
          } else if (tool.name === "read_file" && call.args?.path && !/^(Error|Hata)/i.test(String(result ?? ""))) {
            readFilesInTurn.push(call.args.path);
          } else if (tool.name === "run_shell" && /\bmkdir\b/i.test(String(call.args?.command || ""))) {
            ranMkdir = true;
          }
        } catch (err) {
          result = `Error executing '${tool.name}': ${err.message}`;
        } finally {
          stopToolScanner();
        }

        // Yazma/düzenleme başarılıysa kodu ÇALIŞTIRMADAN sözdizimini kontrol et; sonucu araç çıktısına ekle.
        if (
          (tool.name === "write_file" || tool.name === "edit_file") &&
          this.config.auto_verify !== false &&
          !/^(Error|Hata)/i.test(String(result ?? "")) &&
          call.args?.path
        ) {
          const note = verifyWrittenFile(call.args.path, this.workdir);
          if (note) result = `${result}\n${note}`;
        }

        const truncated = truncateToolOutput(
          String(result ?? ""),
          this.profile.max_tool_output,
          tool.name === "run_shell" ? Math.floor(this.profile.max_tool_output / 4) : 0
        );
        const previewLine = truncated.split("\n")[0].slice(0, 120);
        this.workLog.add(tool.name, `${formatArgsPreview(call.args || {})} -> ${previewLine}`);
        const failed =
          /^(Error|Hata)/i.test(truncated) ||
          /Syntax check FAILED/.test(truncated) ||
          /^Command exited with code [1-9]/.test(truncated);
        errStreak = failed ? errStreak + 1 : 0;
        if (failed) {
          lastError = `${tool.name}: ${previewLine}`;
        } else {
          lastError = null;
          progressSinceLastRollover += 1;
        }
        let suffix;
        if (failed) {
          suffix = this.profile.tiny
            ? "(This step FAILED. Read the error, fix the arguments or the code, and call a tool again. Do not give up.)"
            : "(Bu adım BAŞARISIZ oldu. Hatayı oku, parametreleri/kodu düzelt ve aracı yeniden çağır; bırakma.)";
          if (errStreak >= 3 && errStreak % 3 === 0) {
            suffix += this.profile.tiny
              ? " You failed 3 times in a row: stop guessing, inspect the real state with list_dir or read_file first."
              : " Üst üste 3 hata aldın: tahmin etmeyi bırak, önce list_dir veya read_file ile gerçek durumu incele.";
          }
        } else {
          suffix = this.profile.tiny
            ? "(If nothing else remains: finish with ONE short sentence. Do not repeat code.)"
            : "(Kalan başka işlem yoksa görevi bitir; kodu tekrar yazma, 1 kısa cümleyle ne yapıldığını söyle ve dur.)";
        }
        this.history.addToolResult(tool.name, `${truncated}\n${suffix}`);
        if (!this.quiet) {
          const preview = truncated.split("\n")[0].slice(0, 120);
          if (failed) {
            console.log(`  ${ansi.gray("└─")} ${ansi.red("✗")} ${ansi.dim(preview)}`);
          } else {
            console.log(`  ${ansi.gray("└─")} ${ansi.green("✓")} ${ansi.dim(preview)}`);
          }
        }
      }
    }

    if (!this.quiet && finalResponse.trim()) {
      const elapsedSec = Math.max(0.1, (Date.now() - turnStartMs) / 1000);
      const tokPerSec = (totalOutputTokens / elapsedSec).toFixed(1);
      const modeTag = this.ponytailMode ? ansi.magenta("Ponytail") : ansi.accentBlue("Build");
      console.log(
        `\n  ${modeTag} ${ansi.gray("·")} ${ansi.boldWhite(this.modelName)} ${ansi.gray(`· ${elapsedSec.toFixed(1)}s · ${tokPerSec} tok/s`)}\n`
      );
    }

    const postTurnFiles = new Map();
    for (const absPath of turnFileBackups.keys()) {
      try {
        if (fs.existsSync(absPath) && fs.statSync(absPath).isFile()) {
          postTurnFiles.set(absPath, { existed: true, content: fs.readFileSync(absPath) });
        } else {
          postTurnFiles.set(absPath, { existed: false, content: null });
        }
      } catch {
        postTurnFiles.set(absPath, { existed: false, content: null });
      }
    }
    this._undoStack.push({
      preMessages: preTurnMessages,
      preCompactCut: preTurnCompactCut,
      postMessages: this.history.getMessages().map((m) => ({ ...m })),
      postCompactCut: this.history.compactCut || 0,
      filesBefore: turnFileBackups,
      filesAfter: postTurnFiles,
    });
    if (this._undoStack.length > 20) {
      this._undoStack.shift();
    }
    this._redoStack = [];

    this._turnAbortController = null;
    if (this.onStatus) {
      this.onStatus({ active: false, info: null });
    }

    return finalResponse;
  }
}
