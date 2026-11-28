import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  DOC_PREFIX,
  embedTexts,
  ensureEmbeddingModel,
  NOMIC_EMBED_MODEL,
  prepareEmbedInput,
  QUERY_PREFIX,
} from "../src/llm/embeddingClient.js";
import { chunkSourceFile, SemanticMemory } from "../src/agent/semanticMemory.js";
import { loadConfig } from "../src/config.js";

function makeDeterministicVector(text) {
  const s = String(text || "").toLowerCase();
  return [
    s.includes("auth") || s.includes("token") ? 0.95 : 0.05,
    s.includes("database") || s.includes("sqlite") ? 0.95 : 0.05,
    s.includes("file") || s.includes("sandbox") ? 0.95 : 0.05,
    0.1,
  ];
}

function makeMockFetch({ installed = true, failTags = false, badDim = false } = {}) {
  return async (url, opts = {}) => {
    if (String(url).endsWith("/api/tags")) {
      if (failTags) throw new Error("ECONNREFUSED");
      return {
        ok: true,
        json: async () => ({
          models: installed ? [{ name: NOMIC_EMBED_MODEL }] : [{ name: "qwen3:1.7b" }],
        }),
      };
    }
    if (String(url).endsWith("/api/embed")) {
      const body = JSON.parse(opts.body || "{}");
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      const embeddings = inputs.map((inp) => (badDim ? [] : makeDeterministicVector(inp)));
      return {
        ok: true,
        json: async () => ({ embeddings }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
}

test("prepareEmbedInput enforces Nomic prefixes and 512-token char cap", () => {
  assert.equal(prepareEmbedInput("hello", DOC_PREFIX), "search_document: hello");
  assert.equal(prepareEmbedInput("where?", QUERY_PREFIX), "search_query: where?");
  const longDoc = prepareEmbedInput("x".repeat(3000), DOC_PREFIX);
  assert.ok(longDoc.length <= 1600 + DOC_PREFIX.length);
});

test("embedTexts validates dimensions and rejects empty/mismatched responses", async () => {
  const ok = await embedTexts(["auth handler"], {
    prefix: QUERY_PREFIX,
    fetchFn: makeMockFetch(),
  });
  assert.equal(ok.dimension, 4);
  assert.equal(ok.embeddings.length, 1);

  const bad = await embedTexts(["auth handler"], {
    prefix: QUERY_PREFIX,
    fetchFn: makeMockFetch({ badDim: true }),
  });
  assert.equal(bad, null);
});

test("ensureEmbeddingModel detects existing, installs missing, and handles failures safely", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "locai-emb-state-"));
  const statePath = path.join(tmp, "state.json");
  try {
    // 1. Existing model detected
    const r1 = await ensureEmbeddingModel({
      quiet: true,
      fetchFn: makeMockFetch({ installed: true }),
      statePath,
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.downloaded, false);

    // 2. First-time installation when missing
    let pulledModel = null;
    const r2 = await ensureEmbeddingModel({
      quiet: true,
      fetchFn: makeMockFetch({ installed: false }),
      execPullFn: async (m) => {
        pulledModel = m;
      },
      statePath,
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.downloaded, true);
    assert.equal(pulledModel, NOMIC_EMBED_MODEL);

    // 3. Failed download handling
    const r3 = await ensureEmbeddingModel({
      quiet: true,
      fetchFn: makeMockFetch({ installed: false }),
      execPullFn: async () => {
        throw new Error("network timeout");
      },
      statePath,
    });
    assert.equal(r3.ok, false);
    assert.equal(r3.reason, "download_failed");

    // 4. Ollama unavailable
    const r4 = await ensureEmbeddingModel({
      quiet: true,
      fetchFn: makeMockFetch({ failTags: true }),
      statePath,
    });
    assert.equal(r4.ok, false);
    assert.equal(r4.reason, "ollama_unavailable");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("chunkSourceFile preserves symbols and line ranges", () => {
  const code = [
    "export function validateAuth(token) {",
    "  return Boolean(token);",
    "}",
    "",
    "export function connectDatabase() {",
    "  return true;",
    "}",
  ].join("\n");
  const chunks = chunkSourceFile("src/auth.js", code, 1400, 45);
  assert.ok(chunks.length >= 1);
  assert.equal(chunks[0].line_start, 1);
  assert.match(chunks[0].content, /File: src\/auth\.js/);
});

test("SemanticMemory supports incremental indexing, deletion cleanup, hybrid search, and project isolation", async () => {
  const projA = fs.mkdtempSync(path.join(os.tmpdir(), "locai-mem-a-"));
  const projB = fs.mkdtempSync(path.join(os.tmpdir(), "locai-mem-b-"));
  try {
    fs.writeFileSync(path.join(projA, "auth.js"), "export function verifyAuthToken(t) { return t === 'ok'; }\n", "utf8");
    fs.writeFileSync(path.join(projA, "db.js"), "export function querySqlite() { return []; }\n", "utf8");
    fs.writeFileSync(path.join(projA, ".env"), "SECRET_KEY=do_not_index\n", "utf8");

    const memA = new SemanticMemory(projA, loadConfig(), { fetchFn: makeMockFetch() });
    const idx1 = await memA.indexWorkspace();
    assert.equal(idx1.ok, true);
    assert.equal(idx1.indexed, 2); // .env excluded!

    // Unchanged run skips all files
    const idx2 = await memA.indexWorkspace();
    assert.equal(idx2.indexed, 0);
    assert.equal(idx2.skipped, 2);

    // Modify one file -> re-indexes only modified file
    fs.writeFileSync(path.join(projA, "auth.js"), "export function verifyAuthToken(t) { return Boolean(t); }\n", "utf8");
    const idx3 = await memA.indexWorkspace();
    assert.equal(idx3.indexed, 1);
    assert.equal(idx3.skipped, 1);

    // Delete one file -> cleans up obsolete chunks
    fs.unlinkSync(path.join(projA, "db.js"));
    const idx4 = await memA.indexWorkspace();
    assert.equal(idx4.deleted, 1);

    // Hybrid search retrieves auth.js
    const hits = await memA.search("where is auth token verified?");
    assert.ok(hits.length >= 1);
    assert.equal(hits[0].file_path, "auth.js");

    // Project memory persistence & isolation
    await memA.addMemory("architecture", "Auth uses verifyAuthToken in auth.js", "test");
    const memHitsA = await memA.searchMemories("auth token");
    assert.equal(memHitsA.length, 1);

    const memB = new SemanticMemory(projB, loadConfig(), { fetchFn: makeMockFetch() });
    assert.equal(memB.getStatus().memories, 0);
    assert.equal(memB.getStatus().indexedFiles, 0);

    memA.close();
    memB.close();
  } finally {
    fs.rmSync(projA, { recursive: true, force: true });
    fs.rmSync(projB, { recursive: true, force: true });
  }
});
