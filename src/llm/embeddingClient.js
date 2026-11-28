import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { loadState, saveState } from "../config.js";
import { ansi } from "../ui/ansi.js";

const execFileAsync = promisify(execFile);

export const NOMIC_EMBED_MODEL = "hf.co/nomic-ai/nomic-embed-text-v2-moe-GGUF:Q4_K_M";
export const DOC_PREFIX = "search_document: ";
export const QUERY_PREFIX = "search_query: ";
const MAX_EMBED_CHARS = 1600; // ~450 tokens, safely under Nomic's 512-token limit

export function prepareEmbedInput(text, prefix = DOC_PREFIX) {
  const clean = String(text ?? "").trim();
  const body = clean.length > MAX_EMBED_CHARS ? clean.slice(0, MAX_EMBED_CHARS) : clean;
  return `${prefix}${body}`;
}

export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length === 0) {
    return 0;
  }
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

export async function embedTexts(
  texts,
  {
    model = NOMIC_EMBED_MODEL,
    host = "http://localhost:11434",
    prefix = DOC_PREFIX,
    timeoutMs = 20000,
    fetchFn = fetch,
  } = {}
) {
  if (!Array.isArray(texts) || texts.length === 0) {
    return { embeddings: [], dimension: 0 };
  }

  const inputs = texts.map((t) => prepareEmbedInput(t, prefix));
  const url = `${host.replace(/\/$/, "")}/api/embed`;

  try {
    const res = await fetchFn(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Connection: "close",
      },
      body: JSON.stringify({ model, input: inputs }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const embs = data?.embeddings;
    if (!Array.isArray(embs) || embs.length !== inputs.length) return null;

    const dim = Array.isArray(embs[0]) ? embs[0].length : 0;
    if (dim === 0) return null;

    for (const vec of embs) {
      if (!Array.isArray(vec) || vec.length !== dim || typeof vec[0] !== "number") {
        return null;
      }
    }
    return { embeddings: embs, dimension: dim };
  } catch {
    return null;
  }
}

export async function checkOllamaEmbeddingStatus({
  model = NOMIC_EMBED_MODEL,
  host = "http://localhost:11434",
  fetchFn = fetch,
} = {}) {
  try {
    const res = await fetchFn(`${host.replace(/\/$/, "")}/api/tags`, {
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return { reachable: false, installed: false };
    const data = await res.json();
    const models = Array.isArray(data?.models) ? data.models.map((m) => m.name) : [];
    const base = model.split(":")[0];
    const installed = models.some((m) => m === model || m.startsWith(base));
    return { reachable: true, installed, models };
  } catch {
    return { reachable: false, installed: false };
  }
}

async function defaultExecPull(model) {
  await execFileAsync("ollama", ["pull", model], { timeout: 300000 });
}

export async function ensureEmbeddingModel({
  model = NOMIC_EMBED_MODEL,
  host = "http://localhost:11434",
  autoInstall = true,
  quiet = false,
  fetchFn = fetch,
  execPullFn = defaultExecPull,
  statePath = null,
} = {}) {
  const log = (msg) => {
    if (!quiet) console.log(ansi.dim(msg));
  };

  log("[LocAi] Initializing semantic memory...");
  log("[LocAi] Checking Nomic embedding model...");

  const status = await checkOllamaEmbeddingStatus({ model, host, fetchFn });
  if (!status.reachable) {
    log("[LocAi] Ollama is not reachable; continuing with lexical fallback.");
    return { ok: false, reason: "ollama_unavailable" };
  }

  if (status.installed) {
    log("[LocAi] Nomic embedding engine ready.");
    saveState({ embedding_installed: true, embedding_model: model }, statePath);
    return { ok: true, installed: true, downloaded: false };
  }

  if (!autoInstall) {
    log("[LocAi] Nomic embedding model not installed (auto_install disabled).");
    return { ok: false, reason: "auto_install_disabled" };
  }

  const prevState = loadState(statePath);
  if (prevState.embedding_install_failed && !quiet) {
    log("[LocAi] Retrying Nomic embedding model download...");
  }

  log(`[LocAi] Model not found. Downloading Nomic Embed Text V2 MoE Q4_K_M...`);
  try {
    await execPullFn(model);
  } catch (err) {
    saveState({ embedding_installed: false, embedding_install_failed: true }, statePath);
    log(`[LocAi] Download failed (${err?.message || "unknown error"}). Continuing without blocking CLI.`);
    return { ok: false, reason: "download_failed", error: err?.message };
  }

  log("[LocAi] Download completed.");

  const verify = await embedTexts(["LocAi semantic memory health check"], {
    model,
    host,
    prefix: DOC_PREFIX,
    fetchFn,
  });

  if (!verify || !verify.dimension) {
    saveState({ embedding_installed: false, embedding_install_failed: true }, statePath);
    log("[LocAi] Embedding verification failed. You can retry later with /memory index.");
    return { ok: false, reason: "verification_failed" };
  }

  saveState(
    {
      embedding_installed: true,
      embedding_install_failed: false,
      embedding_model: model,
      embedding_dim: verify.dimension,
    },
    statePath
  );
  log("[LocAi] Embedding engine successfully initialized.");
  return { ok: true, installed: true, downloaded: true, dimension: verify.dimension };
}
