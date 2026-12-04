import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { chatStreamOllama } from "../src/llm/ollamaClient.js";

function startSilentServer() {
  const sockets = new Set();
  const server = http.createServer(() => {
    // Kasıtlı olarak yanıt vermez (model yükleniyor senaryosu).
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        host: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise((done) => {
            for (const socket of sockets) socket.destroy();
            server.close(done);
          }),
      });
    });
  });
}

test("chatStreamOllama times out with an actionable message and does not retry", async () => {
  const { host, close } = await startSilentServer();
  const startedAt = Date.now();
  try {
    const iterator = chatStreamOllama({
      model: "test-model",
      messages: [{ role: "user", content: "merhaba" }],
      host,
      timeoutMs: 250,
    });
    await assert.rejects(
      (async () => {
        for await (const _chunk of iterator) {
          // beklenmiyor
        }
      })(),
      (err) => {
        assert.match(err.message, /yanıt vermedi/);
        assert.match(err.message, /LOCAI_OLLAMA_TIMEOUT_MS/);
        assert.doesNotMatch(err.message, /bağlantı hatası/);
        return true;
      }
    );
    // Yeniden deneme olmadığı için toplam süre ~timeout civarında kalmalı.
    assert.ok(Date.now() - startedAt < 3000, "timeout sonrası tekrar deneme yapılmamalı");
  } finally {
    await close();
  }
});

test("chatStreamOllama reports real connection failures separately", async () => {
  await assert.rejects(
    (async () => {
      for await (const _chunk of chatStreamOllama({
        model: "test-model",
        messages: [{ role: "user", content: "merhaba" }],
        host: "http://127.0.0.1:9",
        timeoutMs: 2000,
      })) {
        // beklenmiyor
      }
    })(),
    /Ollama bağlantı hatası/
  );
});
