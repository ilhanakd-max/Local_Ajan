const PROVIDERS = {
  "openrouter/": {
    baseUrl: "https://openrouter.ai/api/v1",
    envKey: "OPENROUTER_API_KEY",
    configKey: "openrouter_api_key",
    displayName: "OpenRouter",
    extraHeaders: { "HTTP-Referer": "https://github.com/ilhanakd-max/Local_Ajan", "X-Title": "LocAi-JS" },
  },
  "groq/": {
    baseUrl: "https://api.groq.com/openai/v1",
    envKey: "GROQ_API_KEY",
    configKey: "groq_api_key",
    displayName: "Groq",
    extraHeaders: {},
  },
  "ninerouter/": {
    baseUrl: "http://localhost:20128/v1",
    envKey: "NINEROUTER_API_KEY",
    configKey: "ninerouter_api_key",
    displayName: "NineRouter",
    extraHeaders: {},
  },
  "nvidia/": {
    baseUrl: "https://integrate.api.nvidia.com/v1",
    envKey: "NVIDIA_API_KEY",
    configKey: "nvidia_api_key",
    displayName: "NVIDIA",
    extraHeaders: {},
  },
  "evren/": {
    baseUrl: "https://evren-llmapi.ssyz.org.tr/v1",
    envKey: "EVREN_API_KEY",
    configKey: "evren_api_key",
    displayName: "EVREN",
    extraHeaders: {},
  },
};

export function resolveProvider(modelName, config = {}) {
  for (const [prefix, info] of Object.entries(PROVIDERS)) {
    if (modelName.startsWith(prefix)) {
      const apiModel = modelName === "openrouter/free" ? "openrouter/free" : modelName.slice(prefix.length);
      const baseUrl = prefix === "ninerouter/" ? config.ninerouter_host || info.baseUrl : info.baseUrl;
      const apiKey =
        process.env[info.envKey] ||
        config[info.configKey] ||
        (prefix === "ninerouter/" ? "ninerouter" : "");
      return {
        prefix,
        apiModel,
        baseUrl,
        apiKey,
        envKey: info.envKey,
        configKey: info.configKey,
        displayName: info.displayName,
        extraHeaders: info.extraHeaders,
      };
    }
  }
  return null;
}

export function formatOpenAIMessages(messages = []) {
  return messages.map((m) => {
    if (Array.isArray(m?.images) && m.images.length) {
      const parts = [{ type: "text", text: String(m.content ?? "") }];
      for (const img of m.images) {
        const mime = img?.mimeType || "image/png";
        const b64 = typeof img === "string" ? img : img?.base64;
        if (b64) {
          parts.push({
            type: "image_url",
            image_url: { url: `data:${mime};base64,${b64}` },
          });
        }
      }
      return { role: m.role, content: parts };
    }
    return { role: m.role, content: m.content ?? "" };
  });
}

export async function* chatStreamOpenAICompat({
  model,
  messages,
  config = {},
  temperature = 0.1,
}) {
  const prov = resolveProvider(model, config);
  if (!prov) throw new Error(`Bilinmeyen bulut sağlayıcı öneki: ${model}`);
  if (!prov.apiKey && prov.prefix !== "ninerouter/") {
    throw new Error(`${prov.prefix} için API anahtarı eksik.`);
  }

  const headers = {
    "Content-Type": "application/json",
    ...(prov.apiKey ? { Authorization: `Bearer ${prov.apiKey}` } : {}),
    ...prov.extraHeaders,
  };

  const res = await fetch(`${prov.baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: prov.apiModel,
      messages: formatOpenAIMessages(messages),
      temperature,
      stream: true,
    }),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`API Hatası (${res.status}): ${text || res.statusText}`);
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
      if (!trimmed.startsWith("data:")) continue;
      const dataStr = trimmed.slice(5).trim();
      if (dataStr === "[DONE]") return;
      try {
        const obj = JSON.parse(dataStr);
        const delta = obj?.choices?.[0]?.delta?.content;
        if (delta) yield delta;
      } catch {
        // ignore malformed chunk
      }
    }
  }
}
