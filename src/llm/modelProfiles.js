import fs from "node:fs";
import path from "node:path";

const PROFILES = [
  { name_pattern: /^evren\//i, num_ctx: 32768, temperature: 0.1, native_tool_call: true, prompt_level: "standard", max_tool_output: 30000, supports_think_control: false, disable_thinking: true, repeat_penalty: 1.1, parse_retry_limit: 2 },
  { name_pattern: /^groq\//i, num_ctx: 32768, temperature: 0.1, native_tool_call: true, prompt_level: "standard", max_tool_output: 30000, supports_think_control: false, disable_thinking: true, repeat_penalty: 1.1, parse_retry_limit: 2 },
  { name_pattern: /^openrouter\//i, num_ctx: 32768, temperature: 0.1, native_tool_call: true, prompt_level: "standard", max_tool_output: 30000, supports_think_control: false, disable_thinking: true, repeat_penalty: 1.1, parse_retry_limit: 2 },
  { name_pattern: /^ninerouter\//i, num_ctx: 8192, temperature: 0.1, native_tool_call: true, prompt_level: "standard", max_tool_output: 15000, supports_think_control: false, disable_thinking: true, repeat_penalty: 1.1, parse_retry_limit: 2 },
  { name_pattern: /^nvidia\//i, num_ctx: 32768, temperature: 0.1, native_tool_call: true, prompt_level: "standard", max_tool_output: 30000, supports_think_control: false, disable_thinking: true, repeat_penalty: 1.1, parse_retry_limit: 2 },
  { name_pattern: /qwen3(?:\.\d+)?[.:\-]?\s*0\.[5-9]b/i, num_ctx: 4096, temperature: 0.15, native_tool_call: false, prompt_level: "minimal", max_tool_output: 4000, supports_think_control: true, disable_thinking: true, repeat_penalty: 1.1, parse_retry_limit: 3, num_predict: 3072, top_k: 20, top_p: 0.8 },
  { name_pattern: /qwen3(?:\.\d+)?[.:\-]?\s*1\.[5-9]b/i, num_ctx: 8192, temperature: 0.15, native_tool_call: false, prompt_level: "minimal", max_tool_output: 8000, supports_think_control: true, disable_thinking: true, repeat_penalty: 1.1, parse_retry_limit: 3, num_predict: 4096, top_k: 20, top_p: 0.8 },
  { name_pattern: /qwen3(?:\.\d+)?[.:\-]?\s*(?:2|3)(?:\.\d+)?b/i, num_ctx: 8192, temperature: 0.15, native_tool_call: false, prompt_level: "minimal", max_tool_output: 8000, supports_think_control: true, disable_thinking: true, repeat_penalty: 1.1, parse_retry_limit: 3, num_predict: 4096, top_k: 20, top_p: 0.8 },
  { name_pattern: /qwen3(?:\.\d+)?[.:\-]?\s*4b/i, num_ctx: 16384, temperature: 0.2, native_tool_call: true, prompt_level: "minimal", max_tool_output: 8000, supports_think_control: true, disable_thinking: true, repeat_penalty: 1.1, parse_retry_limit: 2 },
  { name_pattern: /qwen3(?:\.\d+)?[.:\-]?\s*(?:8|14|32)b/i, num_ctx: 32768, temperature: 0.2, native_tool_call: true, prompt_level: "standard", max_tool_output: 35000, supports_think_control: true, disable_thinking: true, repeat_penalty: 1.1, parse_retry_limit: 2 },
  { name_pattern: /qwen3(?:\.\d+)?/i, num_ctx: 16384, temperature: 0.2, native_tool_call: true, prompt_level: "standard", max_tool_output: 20000, supports_think_control: true, disable_thinking: true, repeat_penalty: 1.1, parse_retry_limit: 2 },
  { name_pattern: /qwen2\.5.*(?:0\.5|1\.5|3)b/i, num_ctx: 4096, temperature: 0.1, native_tool_call: false, prompt_level: "minimal", max_tool_output: 4000, supports_think_control: false, disable_thinking: true, repeat_penalty: 1.1, parse_retry_limit: 3, num_predict: 3072, top_k: 20, top_p: 0.8 },
  { name_pattern: /qwen2\.5/i, num_ctx: 16384, temperature: 0.15, native_tool_call: true, prompt_level: "standard", max_tool_output: 20000, supports_think_control: false, disable_thinking: true, repeat_penalty: 1.1, parse_retry_limit: 2 },
  { name_pattern: /deepseek-r1/i, num_ctx: 16384, temperature: 0.2, native_tool_call: false, prompt_level: "standard", max_tool_output: 15000, supports_think_control: false, disable_thinking: false, repeat_penalty: 1.1, parse_retry_limit: 2 },
  { name_pattern: /gemma[-_.: ]?(?:3|4).*(?:^|[^a-z0-9])e?[1-4](?:\.\d+)?b/i, num_ctx: 16384, temperature: 0.15, native_tool_call: false, prompt_level: "standard", max_tool_output: 8000, supports_think_control: false, disable_thinking: true, repeat_penalty: 1.1, parse_retry_limit: 3, top_p: 0.9 },
  { name_pattern: /llama3\.[1-3]|gemma|phi|mistral|codellama/i, num_ctx: 8192, temperature: 0.15, native_tool_call: false, prompt_level: "standard", max_tool_output: 10000, supports_think_control: false, disable_thinking: true, repeat_penalty: 1.15, parse_retry_limit: 2 },
];

function extractSizeB(modelName) {
  const m = /(?:^|[^a-z0-9])e?(\d+(?:\.\d+)?)\s*b\b/i.exec(modelName);
  return m ? Number(m[1]) : null;
}

const CLOUD_RE = /^(groq|openrouter|ninerouter|nvidia|evren)\//i;

const EMBEDDING_ONLY_RE =
  /(?:^|[/:._-])(?:embed(?:ding|dings)?\d*|nomic-embed|mxbai-embed|all-minilm|snowflake-arctic-embed\d*|bge-(?:small|base|large|m3)|e5-(?:small|base|large|mistral)|gte-(?:small|base|large|qwen)|jina-embeddings|paraphrase-multilingual)(?:$|[/:._-])/i;

export function isEmbeddingOnlyModel(modelName) {
  return EMBEDDING_ONLY_RE.test(String(modelName || "").trim());
}

const VISION_RE =
  /(?:vl\b|vision|llava|bakllava|moondream|minicpm-v|cogvlm|gemma[-_.: ]?(?:3|4)|deepseek-v4\.1-flash|mimo-v2\.6|qwen3\.8|pixtral|gpt-4o|gpt-4\.1|claude-|gemini-)/i;

export function supportsVision(modelName) {
  const name = String(modelName || "").trim();
  if (!name || isEmbeddingOnlyModel(name)) return false;
  if (/^openrouter\//i.test(name)) return true;
  return VISION_RE.test(name);
}

// Boyuta göre katman bilgisi ekler (mevcut alanlara dokunmaz):
//   tiny                 : <=1.2B — kısa "tiny" prompt, çalışma alanı özeti, daha sıkı bağlam
//   constrained_recovery : <=2.5B — bozuk araç çağrısında JSON-şemalı kısıtlı yeniden çözümleme
//   keep_alive           : modeli RAM'de tut (adımlar arası yeniden yükleme maliyetini önler)
function applyTier(profile, modelName) {
  const name = String(modelName || "");
  const sizeB = CLOUD_RE.test(name) ? null : extractSizeB(name);
  const tiny = sizeB !== null && sizeB <= 1.2;
  const small = sizeB !== null && sizeB <= 2.5;
  const out = { ...profile, tiny, constrained_recovery: small };
  if (sizeB !== null) out.keep_alive = "30m";
  return out;
}

function baseProfileForModel(modelName) {
  for (const profile of PROFILES) {
    if (profile.name_pattern.test(modelName)) {
      return { ...profile };
    }
  }
  const sizeB = extractSizeB(modelName);
  if (sizeB !== null && sizeB <= 3.5) {
    return {
      name_pattern: "fallback-small",
      num_ctx: 4096,
      temperature: 0.15,
      native_tool_call: false,
      prompt_level: "minimal",
      max_tool_output: 4000,
      supports_think_control: false,
      disable_thinking: true,
      repeat_penalty: 1.1,
      parse_retry_limit: 3,
      num_predict: 3072,
      top_k: 20,
      top_p: 0.8,
    };
  }
  return {
    name_pattern: "fallback-standard",
    num_ctx: 8192,
    temperature: 0.15,
    native_tool_call: false,
    prompt_level: "standard",
    max_tool_output: 12000,
    supports_think_control: false,
    disable_thinking: true,
    repeat_penalty: 1.15,
    parse_retry_limit: 2,
  };
}

export function getProfileForModel(modelName) {
  const name = String(modelName || "");
  const out = applyTier(baseProfileForModel(name), name);
  out.supports_vision = supportsVision(name);
  return out;
}

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".locai",
  ".lokal_ajan",
  "dist",
  "build",
  "graphify-out",
  ".venv",
  "__pycache__",
]);

export function scanWorkspaceSize(workdir, maxFiles = 200) {
  let files = 0;
  let totalBytes = 0;
  if (!workdir || !fs.existsSync(workdir)) return { files, totalBytes };

  const stack = [workdir];
  while (stack.length && files < maxFiles) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (files >= maxFiles) break;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith(".")) {
          stack.push(path.join(dir, entry.name));
        }
      } else if (entry.isFile()) {
        try {
          const st = fs.statSync(path.join(dir, entry.name));
          files += 1;
          totalBytes += st.size;
        } catch {
          // ignore
        }
      }
    }
  }
  return { files, totalBytes };
}

export function getMaxAutoCtxForModel(modelName) {
  const sizeB = extractSizeB(modelName);
  if (sizeB !== null && sizeB <= 1.0) return 8192;
  if (sizeB !== null && sizeB <= 4.5) return 16384;
  return 32768;
}

const CTX_TIERS = [4096, 8192, 16384, 32768];

const EDIT_INTENT_RE =
  /\b(?:edit|update|modify|refactor|fix|patch|change|replace|improve|extend|rewrite|adjust|güncelle|değiştir|düzenle|düzelt|ekle|iyileştir|genişlet|revize|uyarla|çevir)\b/i;

const RICH_CODE_INTENT_RE =
  /\b(?:html|css|javascript|typescript|react|vue|canvas|svg|animation|animasyon|responsive|dashboard|game|oyun|arayüz|uygulama|fullstack|api|server|sqlite|database|tabl[eo]|rapor)\b/i;

const FILE_REF_RE = /(?:@|['"]|\b)([\w./\\-]+\.[a-zA-Z0-9]{1,10})\b/g;

export function nextCtxTier(currentCtx, maxCap) {
  const cur = Number(currentCtx) || 4096;
  const cap = Math.max(cur, Number(maxCap) || cur);
  for (const tier of CTX_TIERS) {
    if (tier > cur && tier <= cap) return tier;
  }
  return cap;
}

export function estimatePromptNumCtx({
  modelName,
  baseNumCtx = 4096,
  currentNumCtx = 4096,
  userInput = "",
  messagesChars = 0,
  workdir = null,
  workspaceStats = { files: 0, totalBytes: 0 },
  trackedFiles = [],
  reserveRatio = 0.35,
} = {}) {
  if (CLOUD_RE.test(String(modelName || ""))) {
    return baseNumCtx;
  }

  const promptText = String(userInput || "");
  const isEdit = EDIT_INTENT_RE.test(promptText);
  const isRichCode = RICH_CODE_INTENT_RE.test(promptText) || promptText.length > 320;

  const candidateFiles = new Set();
  if (Array.isArray(trackedFiles)) {
    for (const f of trackedFiles) {
      if (f) candidateFiles.add(String(f));
    }
  }
  for (const m of promptText.matchAll(FILE_REF_RE)) {
    if (m[1]) candidateFiles.add(m[1]);
  }

  let referencedBytes = 0;
  let existingTargetCount = 0;
  if (workdir && candidateFiles.size > 0) {
    const rootResolved = path.resolve(workdir);
    for (const rel of candidateFiles) {
      try {
        const resolved = path.resolve(workdir, rel);
        if (resolved !== rootResolved && !resolved.startsWith(rootResolved + path.sep)) continue;
        const st = fs.statSync(resolved);
        if (st.isFile()) {
          existingTargetCount += 1;
          referencedBytes += Math.min(st.size, 40000);
        }
      } catch {
        // ignore missing or unreadable files
      }
    }
  }

  let expectedExtraChars = 1800;
  if (isEdit || existingTargetCount > 0) {
    const editFootprint =
      referencedBytes > 0
        ? Math.max(7000, Math.round(referencedBytes * 2.4))
        : Math.max(7000, Math.min(20000, workspaceStats.totalBytes || 0));
    expectedExtraChars = Math.max(expectedExtraChars, Math.min(48000, editFootprint));
  }
  if (isRichCode) {
    expectedExtraChars = Math.max(expectedExtraChars, 10000);
  }
  if (candidateFiles.size >= 2) {
    expectedExtraChars += Math.min(16000, candidateFiles.size * 3500);
  }

  return resolveDynamicNumCtx({
    modelName,
    baseNumCtx: Math.max(baseNumCtx, currentNumCtx || 0),
    workspaceStats,
    messagesChars: Math.max(0, messagesChars) + expectedExtraChars,
    reserveRatio,
  });
}

export function resolveDynamicNumCtx({
  modelName,
  baseNumCtx = 4096,
  workspaceStats = { files: 0, totalBytes: 0 },
  messagesChars = 0,
  reserveRatio = 0.35,
} = {}) {
  if (CLOUD_RE.test(String(modelName || ""))) {
    return baseNumCtx;
  }

  let projectFloor = baseNumCtx;
  if (workspaceStats.files > 60 || workspaceStats.totalBytes > 120000) {
    projectFloor = Math.max(projectFloor, 16384);
  } else if (workspaceStats.files > 15 || workspaceStats.totalBytes > 25000) {
    projectFloor = Math.max(projectFloor, 8192);
  }

  const neededTokens = messagesChars > 0 ? Math.ceil(messagesChars / 3.5 / (1 - reserveRatio)) : 0;
  const target = Math.max(baseNumCtx, projectFloor, neededTokens);
  const cap = Math.max(baseNumCtx, getMaxAutoCtxForModel(modelName));

  for (const tier of CTX_TIERS) {
    if (tier >= target && tier <= cap) return tier;
  }
  return cap;
}
