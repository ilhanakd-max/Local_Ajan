import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { chatStreamOllama } from "../src/llm/ollamaClient.js";

function startFake(handler) {
  return new Promise((resolve) => {
    const requests = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const payload = JSON.parse(body || "{}");
        requests.push(payload);
        handler(payload, res, requests.length);
      });
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, requests, host: `http://127.0.0.1:${server.address().port}` }));
  });
}

const ndjson = (res, parts) => {
  res.writeHead(200, { "Content-Type": "application/x-ndjson" });
  for (const p of parts) res.write(JSON.stringify({ message: { content: p } }) + "\n");
  res.end();
};

async function collect(gen) {
  let out = "";
  for await (const c of gen) out += c;
  return out;
}

test("chatStreamOllama sends format schema and keep_alive", async () => {
  const { server, requests, host } = await startFake((_p, res) => ndjson(res, ['{"name":', '"read_file"}']));
  try {
    const schema = { type: "object", properties: { name: { type: "string" } } };
    const out = await collect(chatStreamOllama({ model: "qwen3:0.6b", messages: [], host, format: schema, keepAlive: "30m", think: false }));
    assert.equal(out, '{"name":"read_file"}');
    assert.deepEqual(requests[0].format, schema);
    assert.equal(requests[0].keep_alive, "30m");
    assert.equal(requests[0].think, false);
  } finally {
    server.close();
  }
});

test("chatStreamOllama omits format/keep_alive when not requested", async () => {
  const { server, requests, host } = await startFake((_p, res) => ndjson(res, ["ok"]));
  try {
    await collect(chatStreamOllama({ model: "x", messages: [], host }));
    assert.equal("format" in requests[0], false);
    assert.equal("keep_alive" in requests[0], false);
  } finally {
    server.close();
  }
});

test("chatStreamOllama retries once without `think` when the model rejects it (400)", async () => {
  const { server, requests, host } = await startFake((p, res) => {
    if ("think" in p) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: '"foo" does not support thinking' }));
    } else ndjson(res, ["merhaba"]);
  });
  try {
    const out = await collect(chatStreamOllama({ model: "foo", messages: [], host, think: false }));
    assert.equal(out, "merhaba");
    assert.equal(requests.length, 2);
    assert.equal("think" in requests[1], false);
  } finally {
    server.close();
  }
});

test("chatStreamOllama still surfaces unrelated 400 errors", async () => {
  const { server, host } = await startFake((_p, res) => {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "bad request" }));
  });
  try {
    await assert.rejects(collect(chatStreamOllama({ model: "foo", messages: [], host, think: false })), /Ollama API hatası \(400\)/);
  } finally {
    server.close();
  }
});
