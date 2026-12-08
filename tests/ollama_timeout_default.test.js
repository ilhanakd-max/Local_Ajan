import test from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_OLLAMA_TIMEOUT_MS,
  resolveOllamaTimeoutMs,
} from "../src/llm/ollamaClient.js";

test("varsayılan Ollama ilk-yanıt süresi 30 dakikadır", () => {
  assert.equal(DEFAULT_OLLAMA_TIMEOUT_MS, 30 * 60 * 1000);
});

test("açık timeoutMs değeri ortam değişkeninden ve varsayılandan önce gelir", () => {
  const previous = process.env.LOCAI_OLLAMA_TIMEOUT_MS;
  process.env.LOCAI_OLLAMA_TIMEOUT_MS = "900000";
  try {
    assert.equal(resolveOllamaTimeoutMs(1234), 1234);
    assert.equal(resolveOllamaTimeoutMs(0), 900000);
  } finally {
    if (previous === undefined) delete process.env.LOCAI_OLLAMA_TIMEOUT_MS;
    else process.env.LOCAI_OLLAMA_TIMEOUT_MS = previous;
  }
});

test("geçersiz ortam değişkeni varsayılana döner", () => {
  const previous = process.env.LOCAI_OLLAMA_TIMEOUT_MS;
  process.env.LOCAI_OLLAMA_TIMEOUT_MS = "gecersiz";
  try {
    assert.equal(resolveOllamaTimeoutMs(0), DEFAULT_OLLAMA_TIMEOUT_MS);
  } finally {
    if (previous === undefined) delete process.env.LOCAI_OLLAMA_TIMEOUT_MS;
    else process.env.LOCAI_OLLAMA_TIMEOUT_MS = previous;
  }
});
