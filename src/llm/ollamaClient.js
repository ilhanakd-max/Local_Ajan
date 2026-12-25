import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";

export async function listOllamaModels(host = "http://localhost:11434") {
  try {
    const res = await fetch(`${host.replace(/\/$/, "")}/api/tags`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data.models) ? data.models.map((m) => m.name) : [];
  } catch {
    return [];
  }
}

// Yerel CPU çıkarımında büyük PDF/Excel istemlerinin işlenmesi uzun sürebilir.
// 30 dakika, 10 dakikalık eski sınırın aksine tipik 4B CPU yüklerini kapsar.
export const DEFAULT_OLLAMA_TIMEOUT_MS = 30 * 60 * 1000;

export function resolveOllamaTimeoutMs(timeoutMs = 0) {
  const explicit = Number(timeoutMs);
  if (explicit > 0) return explicit;
  const fromEnv = Number(process.env.LOCAI_OLLAMA_TIMEOUT_MS);
  if (fromEnv > 0) return fromEnv;
  return DEFAULT_OLLAMA_TIMEOUT_MS;
}

export async function* chatStreamOllama({
  model,
  messages,
  host = "http://localhost:11434",
  numCtx = 4096,
  temperature = 0.1,
  repeatPenalty = 1.15,
  numPredict = 0,
  topK = 0,
  topP = 0,
  think = null,
  format = null,
  keepAlive = null,
  timeoutMs = 0,
  signal = null,
  onThinking = null,
}) {
  const formattedMessages = (messages || []).map((m) => {
    if (Array.isArray(m?.images) && m.images.length) {
      return {
        role: m.role,
        content: m.content ?? "",
        images: m.images.map((img) => (typeof img === "string" ? img : img.base64)).filter(Boolean),
      };
    }
    return { role: m.role, content: m.content ?? "" };
  });

  const payload = {
    model,
    messages: formattedMessages,
    stream: true,
    options: {
      num_ctx: numCtx,
      temperature,
      repeat_penalty: repeatPenalty,
    },
  };
  if (numPredict > 0) payload.options.num_predict = numPredict;
  if (topK > 0) payload.options.top_k = topK;
  if (topP > 0) payload.options.top_p = topP;
  if (think !== null) {
    payload.think = think;
  }
  // JSON şeması: çıktıyı dilbilgisiyle kısıtlar (bozuk araç çağrısı kurtarma için).
  if (format) payload.format = format;
  if (keepAlive) payload.keep_alive = keepAlive;

  const url = `${host.replace(/\/$/, "")}/api/chat`;
  // CPU'da büyük istemler (PDF/Excel içeriği) ve model yükleme ilk bayttan önce
  // uzun sürebilir; varsayılan üst sınır cömert tutulur ve ayarlanabilir.
  const effectiveTimeoutMs = resolveOllamaTimeoutMs(timeoutMs);
  const startedAt = Date.now();
  const timeoutError = () => {
    const secs = Math.round((Date.now() - startedAt) / 1000);
    return new Error(
      `Ollama ${secs} sn içinde yanıt vermedi (${url}). Tanımlı ilk-yanıt süresi ${Math.round(
        effectiveTimeoutMs / 60000
      )} dakikadır; model yükleme veya büyük istem (${Math.round(
        JSON.stringify(messages).length / 3.5
      )}~ token) CPU'da bu süreyi aşmış olabilir. Süreyi artırmak için: LOCAI_OLLAMA_TIMEOUT_MS=3600000 ` +
        "veya config.toml içine ollama_timeout = 3600 (saniye) yazın. Daha hızlı yanıt için daha küçük bir model (ör. qwen3:1.7b) kullanın ya da dosyaları start_line/end_line ile bölerek okuyun. Not: iptal edilse bile Ollama arka planda hesaplamaya devam edebilir; 'ollama ps' ile kontrol edin."
    );
  };
  const makeAbortError = () => {
    const e = new Error("İstek iptal edildi.");
    e.name = "AbortError";
    return e;
  };
  const fetchWithTimeout = async () => {
    if (signal?.aborted) {
      throw makeAbortError();
    }
    const u = new URL(url);
    const transport = u.protocol === "https:" ? https : http;
    const bodyStr = JSON.stringify(payload);
    return await new Promise((resolve, reject) => {
      let timerFired = false;
      let onAbort = null;
      const cleanupAbort = () => {
        if (signal && onAbort) {
          signal.removeEventListener("abort", onAbort);
          onAbort = null;
        }
      };
      const req = transport.request(
        u,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(bodyStr),
            Connection: "close",
          },
          timeout: 0,
        },
        (incoming) => {
          clearTimeout(timer);
          cleanupAbort();
          const status = incoming.statusCode || 0;
          const statusText = incoming.statusMessage || "";
          const webStream = Readable.toWeb(incoming);
          const response = {
            ok: status >= 200 && status < 300,
            status,
            statusText,
            body: webStream,
            text: async () => {
              const chunks = [];
              for await (const ch of incoming) chunks.push(ch);
              return Buffer.concat(chunks).toString("utf8");
            },
          };
          resolve({ response, timedOut: false });
        }
      );
      const timer = setTimeout(() => {
        timerFired = true;
        cleanupAbort();
        req.destroy(new Error("Ollama connection timeout"));
      }, effectiveTimeoutMs);
      if (signal) {
        onAbort = () => {
          clearTimeout(timer);
          cleanupAbort();
          req.destroy(makeAbortError());
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }
      req.on("error", (err) => {
        clearTimeout(timer);
        cleanupAbort();
        if (timerFired) resolve({ response: null, err, timedOut: true });
        else reject(err);
      });
      req.write(bodyStr);
      req.end();
    });
  };

  let res;
  let lastErr;
  let timedOut = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const out = await fetchWithTimeout();
      if (out.timedOut) {
        lastErr = out.err;
        timedOut = true;
        break;
      }
      res = out.response;
      lastErr = null;
      break;
    } catch (err) {
      if (err?.name === "AbortError" || signal?.aborted) {
        throw makeAbortError();
      }
      lastErr = err;
      // Zaman aşımında tekrar denemek sadece beklemeyi ikiye katlar.
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 350 * (attempt + 1)));
      }
    }
  }
  if (lastErr) {
    if (timedOut) throw timeoutError();
    const detail = lastErr?.cause?.code || lastErr?.cause?.message || lastErr?.message || String(lastErr);
    throw new Error(`Ollama bağlantı hatası (${url}): ${detail}`);
  }

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    if (res.status === 400 && /does not support chat/i.test(text)) {
      throw new Error(
        `Ollama API hatası (400): Seçili model ('${model}') sohbet (chat) desteklemeyen bir embedding modelidir. Ctrl+P veya '/model' komutuyla bir kodlama/sohbet modeli seçin.`
      );
    }
    // Model "think" alanını desteklemiyorsa (400) alanı çıkarıp bir kez daha dene.
    if (res.status === 400 && "think" in payload && /think/i.test(text)) {
      delete payload.think;
      const retry = await fetchWithTimeout();
      if (retry.timedOut) throw timeoutError();
      res = retry.response;
      if (!res.ok) {
        const t2 = await res.text().catch(() => "");
        throw new Error(`Ollama API hatası (${res.status}): ${t2 || res.statusText}`);
      }
    } else if (
      res.status === 400 &&
      payload.messages.some((m) => Array.isArray(m.images) && m.images.length) &&
      /(?:image|vision|multimodal|mmproj|does not support)/i.test(text)
    ) {
      payload.messages = payload.messages.map(({ images: _img, ...rest }) => rest);
      const retry = await fetchWithTimeout();
      if (retry.timedOut) throw timeoutError();
      res = retry.response;
      if (!res.ok) {
        const t2 = await res.text().catch(() => "");
        throw new Error(`Ollama API hatası (${res.status}): ${t2 || res.statusText}`);
      }
    } else {
      throw new Error(`Ollama API hatası (${res.status}): ${text || res.statusText}`);
    }
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    if (signal?.aborted) {
      try {
        await reader.cancel();
      } catch {
        // ignore
      }
      break;
    }
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed);
        if (obj?.message?.thinking && onThinking) onThinking(obj.message.thinking);
        const content = obj?.message?.content;
        if (content) yield content;
      } catch {
        // ignore partial JSON line
      }
    }
  }
  if (buffer.trim()) {
    try {
      const obj = JSON.parse(buffer.trim());
      if (obj?.message?.thinking && onThinking) onThinking(obj.message.thinking);
      if (obj?.message?.content) yield obj.message.content;
    } catch {
      // ignore
    }
  }
}
