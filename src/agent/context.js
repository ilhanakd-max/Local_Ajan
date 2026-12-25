const CHARS_PER_TOKEN = 3.5;

const TRUNCATION_NOTICE =
  "[Not: Bağlam penceresi sınırlı olduğu için önceki konuşmadan bazı eski mesajlar kırpıldı. Sistem talimatı ve en güncel mesajlar korunuyor.]";

export function truncateToolOutput(output, maxLength = 2000, keepTail = 0) {
  if (!output || output.length <= maxLength) return output;
  if (keepTail > 0 && keepTail < maxLength) {
    // Kabuk çıktılarında hata/stack-trace sondadır: baş + son kısmı koru.
    const head = output.slice(0, maxLength - keepTail);
    const tail = output.slice(-keepTail);
    const omitted = output.length - head.length - tail.length;
    return `${head}\n\n... (${omitted} karakter atlandı; baş ve son kısım gösteriliyor.) ...\n\n${tail}`;
  }
  return (
    output.slice(0, maxLength) +
    `\n\n... (Çıktı ${maxLength} karaktere kırpıldı. Devamını görmek için aracı tekrar, uygun parametrelerle çağırın.)`
  );
}


// ---------------------------------------------------------------------------
// v0.5: bağlam sıkıştırma. Bütçe aşılınca mesajları ATMADAN önce, eski ve büyük
// içerikleri (okunmuş dosyalar, modelin yazdığı dosya gövdeleri, eklenmiş dosyalar)
// kısa notlara çevirir. Girdi dizisi/mesajları DEĞİŞTİRİLMEZ (yeni nesneler döner).
// ---------------------------------------------------------------------------
const TOOL_RESULT_RE = /^Tool Result \(([A-Za-z0-9_]+)\):\n/;
const COMPACT_MIN = 600;

function lineCount(text) {
  return text ? text.split("\n").length : 0;
}

export function compactMessage(msg) {
  const text = msg?.content;
  if (typeof text !== "string" || text.length < COMPACT_MIN) return msg;

  if (msg.role === "user") {
    const tr = TOOL_RESULT_RE.exec(text);
    if (tr) {
      const tool = tr[1];
      const body = text.slice(tr[0].length);
      if (tool === "read_file") {
        const first = (body.split("\n").find((l) => l.trim()) || "").trim().slice(0, 80);
        return { ...msg, content: `Tool Result (read_file): [eski çıktı özetlendi: ${lineCount(body)} satır, ${body.length} krk; ilk satır: "${first}". Gerekirse dosyayı yeniden oku.]` };
      }
      if (tool === "run_shell") {
        // Hata genelde sondadır: son kısmı koru.
        return { ...msg, content: `Tool Result (run_shell): [eski çıktı kısaltıldı, ${body.length} krk; son kısım:]\n${body.slice(-300)}` };
      }
      if (tool === "grep" || tool === "glob" || tool === "list_dir" || tool === "semantic_code_search") {
        return { ...msg, content: `Tool Result (${tool}): [eski çıktı kısaltıldı, ${lineCount(body)} satır; ilk satırlar:]\n${body.split("\n").slice(0, 4).join("\n").slice(0, 300)}` };
      }
      return { ...msg, content: `Tool Result (${tool}): [eski çıktı kısaltıldı: ${body.length} krk]\n${body.slice(0, 200)}` };
    }
    if (text.includes("<attached_file ")) {
      const compacted = text.replace(
        /<attached_file path="([^"]*)">\n([\s\S]*?)\n<\/attached_file>/g,
        (_m, p, body) => `<attached_file path="${p}">[içerik bağlamdan çıkarıldı: ${body.length} krk; gerekirse read_file ile oku]</attached_file>`
      );
      if (compacted !== text) return { ...msg, content: compacted };
    }
    return msg;
  }

  if (msg.role === "assistant" && text.includes("write_file") && text.includes("<tool_call")) {
    const pathM = /["']path["']\s*:\s*["']([^"']+)["']/.exec(text);
    if (pathM) {
      return {
        ...msg,
        content: `<tool_call>{"name": "write_file", "arguments": {"path": "${pathM[1]}", "content": "[${text.length} karakterlik içerik yazıldı; bağlamdan çıkarıldı]"}}</tool_call>`,
      };
    }
  }
  return msg;
}

export function contextBudgetChars(maxContext = 4096, reserveForOutputRatio = 0.35) {
  return Math.max(500, Math.floor(Math.floor(maxContext * (1 - reserveForOutputRatio)) * CHARS_PER_TOKEN));
}

// Compacts only messages with index < cut (index into the full array incl. system).
// Cut only moves forward, so the already-sent prefix stays byte-identical between steps.
export function applyStableCompaction(messages, cut = 0) {
  if (!messages || cut <= 0) return messages;
  return messages.map((m, i) => {
    if (i >= cut || m.role === "system") return m;
    const c = compactMessage(m);
    if (c.images) { const { images: _d, ...rest } = c; return rest; }
    return c;
  });
}

export function compactOldMessages(messages, keepRecent = 4) {
  if (!messages || messages.length <= keepRecent) return messages;
  const cut = messages.length - keepRecent;
  return messages.map((m, i) => {
    if (i >= cut) return m;
    const compacted = compactMessage(m);
    if (compacted.images) {
      const { images: _dropped, ...rest } = compacted;
      return rest;
    }
    return compacted;
  });
}

export function prepareContext(
  messages,
  maxContext = 4096,
  reserveForOutputRatio = 0.35,
  workLogSummary = "",
  forceWorkLog = false
) {
  if (!messages || !messages.length) return messages;

  const systemMessages = messages.filter((m) => m.role === "system");
  let rest = messages.filter((m) => m.role !== "system");

  const budgetTokens = Math.floor(maxContext * (1 - reserveForOutputRatio));
  const budgetChars = Math.max(500, Math.floor(budgetTokens * CHARS_PER_TOKEN));

  const logBlock = workLogSummary ? String(workLogSummary).trim() : "";
  const reservedLogChars = logBlock ? Math.min(logBlock.length + 120, Math.floor(budgetChars * 0.25)) : 0;

  let used = systemMessages.reduce((acc, m) => acc + (m.content?.length || 0), 0);
  if (used >= budgetChars) {
    return [...systemMessages, ...rest];
  }

  const effectiveBudget = Math.max(500, budgetChars - reservedLogChars);

  // Bütçe aşılıyorsa önce eski/büyük içerikleri özetle; mesajı atmak son çare.
  const totalRest = rest.reduce((acc, m) => acc + (m.content?.length || 0), 0);
  if (used + totalRest > effectiveBudget) {
    rest = compactOldMessages(rest, 4);
  }

  const keptReversed = [];
  let dropped = false;
  for (let i = rest.length - 1; i >= 0; i--) {
    const msg = rest[i];
    const len = msg.content?.length || 0;
    if (used + len > effectiveBudget && keptReversed.length > 0) {
      dropped = true;
      continue;
    }
    keptReversed.push(msg);
    used += len;
  }

  let kept = keptReversed.reverse();
  if (dropped || (forceWorkLog && logBlock)) {
    const noticeParts = [];
    if (dropped) noticeParts.push(TRUNCATION_NOTICE);
    if (logBlock) noticeParts.push(logBlock);
    kept = [{ role: "user", content: noticeParts.join("\n\n") }, ...kept];
  }
  return [...systemMessages, ...kept];
}
