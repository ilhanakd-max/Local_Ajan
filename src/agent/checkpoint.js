import fs from "node:fs";
import path from "node:path";

const CHARS_PER_TOKEN = 3.5;

export function estimateTokens(messages = []) {
  let chars = 0;
  for (const m of messages) {
    chars += m?.content?.length || 0;
  }
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

export function shouldRollover({
  messages,
  activeNumCtx,
  thresholdRatio = 0.8,
  reserveForOutputRatio = 0.35,
} = {}) {
  if (!Array.isArray(messages) || messages.length <= 4 || !activeNumCtx) return false;
  const usableTokens = Math.max(256, Math.floor(activeNumCtx * (1 - reserveForOutputRatio)));
  return estimateTokens(messages) >= Math.floor(usableTokens * thresholdRatio);
}

export function getCheckpointPath(workdir) {
  return path.join(workdir || process.cwd(), ".locai", "checkpoint.json");
}

export function saveCheckpoint(workdir, data) {
  const file = getCheckpointPath(workdir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const payload = {
    version: 1,
    updatedAt: new Date().toISOString(),
    ...data,
  };
  fs.writeFileSync(file, JSON.stringify(payload, null, 2), "utf8");
  return file;
}

export function loadCheckpoint(workdir) {
  const file = getCheckpointPath(workdir);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function clearCheckpoint(workdir) {
  const file = getCheckpointPath(workdir);
  try {
    if (fs.existsSync(file)) fs.unlinkSync(file);
  } catch {
    // ignore cleanup errors
  }
}

export function buildResumePrompt(checkpoint = {}) {
  const count = checkpoint.rolloverCount || 1;
  const files = Array.isArray(checkpoint.modifiedFiles) && checkpoint.modifiedFiles.length
    ? checkpoint.modifiedFiles.map((f) => `- ${f}`).join("\n")
    : "(henüz yok)";
  const actions = Array.isArray(checkpoint.recentActions) && checkpoint.recentActions.length
    ? checkpoint.recentActions.map((e, i) => `${i + 1}. [${e.ts}] [${e.kind}] ${e.summary}`).join("\n")
    : "(kayıt yok)";

  const parts = [
    `[OTOMATİK BAĞLAM YENİLEME — Checkpoint #${count}]`,
    `HEDEF (Orijinal İstek):\n${checkpoint.goal || "(belirtilmedi)"}`,
    `DEĞİŞTİRİLEN / OLUŞTURULAN DOSYALAR:\n${files}`,
    `ŞİMDİYE KADAR YAPILAN İŞLEMLER:\n${actions}`,
  ];

  if (checkpoint.lastError) {
    parts.push(`SON HATA / UYARI:\n${checkpoint.lastError}`);
  }
  if (checkpoint.workspaceFiles) {
    parts.push(`ÇALIŞMA ALANI:\n${checkpoint.workspaceFiles}`);
  }

  parts.push(
    [
      "TALİMAT:",
      "1. Yukarıda tamamlanmış adımları tekrarlama.",
      "2. Gerekirse mevcut dosyaları `read_file` veya `list_dir` ile kontrol et.",
      "3. Hedef tamamen bitene kadar kaldığın yerden devam et; iş bitince kısa bir özet ver.",
    ].join("\n")
  );

  return parts.join("\n\n");
}
