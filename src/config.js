import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isEmbeddingOnlyModel } from "./llm/modelProfiles.js";

export function getConfigPath() {
  return process.env.LOKAL_AJAN_CONFIG || path.join(os.homedir(), ".config", "lokal-ajan", "config.toml");
}

export function getStatePath() {
  return process.env.LOKAL_AJAN_STATE || path.join(os.homedir(), ".config", "lokal-ajan", "state.json");
}

function parseSimpleToml(text) {
  const result = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("[")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      result[key] = val.slice(1, -1);
    } else if (val === "true") {
      result[key] = true;
    } else if (val === "false") {
      result[key] = false;
    } else if (/^-?\d+(\.\d+)?$/.test(val)) {
      result[key] = Number(val);
    } else if (val.startsWith("[") && val.endsWith("]")) {
      try {
        result[key] = JSON.parse(val.replace(/'/g, '"'));
      } catch {
        // ignore malformed array
      }
    }
  }
  return result;
}

export function loadState(customPath = null) {
  const stateFile = customPath || getStatePath();
  if (!fs.existsSync(stateFile)) return {};
  try {
    return JSON.parse(fs.readFileSync(stateFile, "utf8"));
  } catch {
    return {};
  }
}

export function saveState(state, customPath = null) {
  const stateFile = customPath || getStatePath();
  try {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    const current = loadState(stateFile);
    Object.assign(current, state);
    fs.writeFileSync(stateFile, JSON.stringify(current, null, 2), "utf8");
  } catch {
    // ignore state write failures
  }
}

export function saveConfigValue(key, value, customPath = null) {
  const configFile = customPath || getConfigPath();
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  const serialized =
    typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))
      ? String(value)
      : JSON.stringify(String(value));
  const formatted = `${key} = ${serialized}`;
  const keyRe = new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&")}\\s*=`);

  let lines = [];
  if (fs.existsSync(configFile)) {
    const raw = fs.readFileSync(configFile, "utf8");
    lines = raw.split(/\r?\n/);
    while (lines.length && lines[lines.length - 1] === "") {
      lines.pop();
    }
  }

  const idx = lines.findIndex((line) => !line.trim().startsWith("#") && keyRe.test(line));
  if (idx !== -1) {
    lines[idx] = formatted;
  } else {
    lines.push(formatted);
  }

  fs.writeFileSync(configFile, `${lines.join("\n")}\n`, "utf8");
  try {
    fs.chmodSync(configFile, 0o600);
  } catch {
    // ignore chmod failures on unsupported platforms
  }
  return configFile;
}

export function loadConfig(customPath = null) {
  const configFile = customPath || getConfigPath();
  let data = {};
  if (fs.existsSync(configFile)) {
    try {
      data = parseSimpleToml(fs.readFileSync(configFile, "utf8"));
    } catch {
      data = {};
    }
  }

  if (data.default_model && isEmbeddingOnlyModel(data.default_model)) {
    delete data.default_model;
  }

  if (!data.default_model) {
    const state = loadState();
    const saved = state.model || state.last_model;
    if (saved && !isEmbeddingOnlyModel(saved)) {
      data.default_model = saved;
    }
  }

  return {
    default_model: data.default_model || "qwen3:1.7b",
    ollama_host: process.env.OLLAMA_HOST || data.ollama_host || "http://localhost:11434",
    ollama_timeout: data.ollama_timeout ?? null,
    openrouter_api_key: process.env.OPENROUTER_API_KEY || data.openrouter_api_key || "",
    groq_api_key: process.env.GROQ_API_KEY || data.groq_api_key || "",
    ninerouter_host: process.env.NINEROUTER_HOST || data.ninerouter_host || "http://localhost:20128/v1",
    ninerouter_api_key: process.env.NINEROUTER_API_KEY || data.ninerouter_api_key || "",
    nvidia_api_key: process.env.NVIDIA_API_KEY || data.nvidia_api_key || "",
    evren_api_key: process.env.EVREN_API_KEY || data.evren_api_key || "",
    max_steps: Number(data.max_steps ?? 20),
    worker_max_retries: Number(data.worker_max_retries ?? 2),
    auto_rollover: data.auto_rollover ?? true,
    rollover_threshold: Number(data.rollover_threshold ?? 0.8),
    max_rollovers: Number(data.max_rollovers ?? 5),
    self_review: data.self_review ?? true,
    visual_verify: data.visual_verify ?? true,
    ponytail_mode: data.ponytail_mode ?? false,
    nothink_mode: data.nothink_mode ?? false,
    plan_mode: data.plan_mode ?? true,
    require_confirm_for: Array.isArray(data.require_confirm_for)
      ? data.require_confirm_for
      : ["write_file", "edit_file", "run_shell"],
    shell_timeout: Number(data.shell_timeout ?? 120),
    embedding: {
      enabled: data.embedding_enabled ?? true,
      provider: data.embedding_provider || "ollama",
      model: data.embedding_model || "hf.co/nomic-ai/nomic-embed-text-v2-moe-GGUF:Q4_K_M",
      auto_install: data.embedding_auto_install ?? true,
      auto_index: data.embedding_auto_index ?? false,
      background_indexing: data.embedding_background_indexing ?? true,
      max_chunk_tokens: Number(data.embedding_max_chunk_tokens ?? 450),
      retrieval_top_k: Number(data.embedding_retrieval_top_k ?? 5),
      min_similarity: Number(data.embedding_min_similarity ?? 0.25),
      batch_size: Number(data.embedding_batch_size ?? 8),
    },
  };
}
