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
  timeoutMs = 0,
}) {
  const payload = {
    model,
    messages,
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

  const url = `${host.replace(/\/$/, "")}/api/chat`;
  // CPU'da büyük istemler (PDF/Excel içeriği) ve model yükleme ilk bayttan önce
  // uzun sürebilir; varsayılan üst sınır cömert tutulur ve ayarlanabilir.
  const effectiveTimeoutMs =
    Number(timeoutMs) > 0
      ? Number(timeoutMs)
      : Number(process.env.LOCAI_OLLAMA_TIMEOUT_MS) > 0
        ? Number(process.env.LOCAI_OLLAMA_TIMEOUT_MS)
        : 600000;
  let res;
  let lastErr;
  let timedOut = false;
  const startedAt = Date.now();
  for (let attempt = 0; attempt < 3; attempt++) {
    const ac = new AbortController();
    let timerFired = false;
    const connectTimer = setTimeout(() => {
      timerFired = true;
      ac.abort(new Error("Ollama connection timeout"));
    }, effectiveTimeoutMs);
    try {
      res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Connection: "close",
        },
        body: JSON.stringify(payload),
        signal: ac.signal,
      });
      clearTimeout(connectTimer);
      lastErr = null;
      break;
    } catch (err) {
      clearTimeout(connectTimer);
      lastErr = err;
      // Zaman aşımında tekrar denemek sadece beklemeyi ikiye katlar.
      if (timerFired) {
        timedOut = true;
        break;
      }
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 350 * (attempt + 1)));
      }
    }
  }
  if (lastErr) {
    if (timedOut) {
      const secs = Math.round((Date.now() - startedAt) / 1000);
      throw new Error(
        `Ollama ${secs} sn içinde yanıt vermedi (${url}). Model yükleniyor ya da büyük istem (${Math.round(
          JSON.stringify(messages).length / 3.5
        )}~ token) CPU'da işleniyor olabilir. Süreyi artırmak için: LOCAI_OLLAMA_TIMEOUT_MS=1800000 ` +
          "veya config.toml içine ollama_timeout = 1800 (saniye) yazın. Daha küçük bir bağlam için daha küçük dosyalar/bölümler okuyun (read_file start_line/end_line)."
      );
    }
    const detail = lastErr?.cause?.code || lastErr?.cause?.message || lastErr?.message || String(lastErr);
    throw new Error(`Ollama bağlantı hatası (${url}): ${detail}`);
  }

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Ollama API hatası (${res.status}): ${text || res.statusText}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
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
      if (obj?.message?.content) yield obj.message.content;
    } catch {
      // ignore
    }
  }
}
