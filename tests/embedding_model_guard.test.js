import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { isEmbeddingOnlyModel } from "../src/llm/modelProfiles.js";
import { buildModelChoices, pickFallbackChatModel } from "../src/cli.js";
import { chatStreamOllama } from "../src/llm/ollamaClient.js";

test("isEmbeddingOnlyModel identifies embedding-only models and allows chat models", () => {
  const embeddingModels = [
    "qwen3-embedding:0.6b",
    "qwen3-embedding",
    "hf.co/nomic-ai/nomic-embed-text-v2-moe-GGUF:Q4_K_M",
    "nomic-embed-text:latest",
    "mxbai-embed-large",
    "bge-m3:latest",
    "all-minilm:l6-v2",
    "snowflake-arctic-embed2:latest",
  ];
  for (const name of embeddingModels) {
    assert.equal(isEmbeddingOnlyModel(name), true, `Expected embedding-only: ${name}`);
  }

  const chatModels = [
    "qwen3:0.6b",
    "qwen3:1.7b",
    "qwen2.5-coder:1.5b",
    "hf.co/unsloth/Qwen3-4B-Instruct-2507-GGUF:Q4_K_M",
    "openrouter/free",
    "groq/llama-3.3-70b-versatile",
  ];
  for (const name of chatModels) {
    assert.equal(isEmbeddingOnlyModel(name), false, `Expected chat model: ${name}`);
  }
});

test("buildModelChoices excludes embedding models even when currentModel is an embedding model", () => {
  const choices = buildModelChoices(
    {},
    [
      "qwen3-embedding:0.6b",
      "hf.co/nomic-ai/nomic-embed-text-v2-moe-GGUF:Q4_K_M",
      "qwen3:1.7b",
    ],
    "qwen3-embedding:0.6b"
  );
  const values = choices.map((c) => c.value);
  assert.deepEqual(values, ["qwen3:1.7b", "evren/deepseek-v4.1-flash"]);
});

test("pickFallbackChatModel skips embedding models and selects first installed chat model", () => {
  const installed = [
    "qwen3-embedding:0.6b",
    "hf.co/nomic-ai/nomic-embed-text-v2-moe-GGUF:Q4_K_M",
    "qwen2.5-coder:1.5b",
    "qwen3:0.6b",
  ];
  assert.equal(pickFallbackChatModel(installed, "qwen3-embedding:0.6b"), "qwen2.5-coder:1.5b");
  assert.equal(pickFallbackChatModel(installed, "not-installed:1b"), "qwen2.5-coder:1.5b");
  assert.equal(pickFallbackChatModel(installed, "qwen3:0.6b"), "qwen3:0.6b");
});

test("chatStreamOllama returns actionable error on 400 does not support chat without retrying", async () => {
  let reqCount = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    reqCount += 1;
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: '"qwen3-embedding:0.6b" does not support chat' }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const host = `http://127.0.0.1:${server.address().port}`;

  try {
    const consume = async () => {
      for await (const _chunk of chatStreamOllama({
        model: "qwen3-embedding:0.6b",
        messages: [{ role: "user", content: "hi" }],
        host,
        think: false,
      })) {
        // no-op
      }
    };
    await assert.rejects(consume, /sohbet \(chat\) desteklemeyen bir embedding modelidir/);
    assert.equal(reqCount, 1);
  } finally {
    server.close();
  }
});
