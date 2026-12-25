import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  estimatePromptNumCtx,
  resolveDynamicNumCtx,
  scanWorkspaceSize,
} from "../src/llm/modelProfiles.js";
import { AgentLoop } from "../src/agent/loop.js";

test("resolveDynamicNumCtx scales 4K model to 8K or 16K based on project size", () => {
  // Small project -> stays at 4096
  assert.equal(
    resolveDynamicNumCtx({
      modelName: "qwen3:0.6b",
      baseNumCtx: 4096,
      workspaceStats: { files: 4, totalBytes: 5000 },
    }),
    4096
  );

  // Medium project -> scales 4096 -> 8192
  assert.equal(
    resolveDynamicNumCtx({
      modelName: "qwen3:0.6b",
      baseNumCtx: 4096,
      workspaceStats: { files: 22, totalBytes: 30000 },
    }),
    8192
  );

  // Large project with 1.7b/3b model -> scales up to 16384
  assert.equal(
    resolveDynamicNumCtx({
      modelName: "hf.co/LiquidAI/LFM3-1.7B-GGUF:Q8_0",
      baseNumCtx: 4096,
      workspaceStats: { files: 75, totalBytes: 150000 },
    }),
    16384
  );

  // Cloud models keep their configured num_ctx
  assert.equal(
    resolveDynamicNumCtx({
      modelName: "groq/llama-3.3-70b-versatile",
      baseNumCtx: 32768,
      workspaceStats: { files: 200, totalBytes: 900000 },
    }),
    32768
  );
});

test("scanWorkspaceSize counts project files and ignores node_modules/.git", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "locai-scan-"));
  try {
    fs.writeFileSync(path.join(tmp, "a.js"), "console.log(1);", "utf8");
    fs.mkdirSync(path.join(tmp, "node_modules"));
    fs.writeFileSync(path.join(tmp, "node_modules", "ignored.js"), "x".repeat(50000), "utf8");

    const stats = scanWorkspaceSize(tmp);
    assert.equal(stats.files, 1);
    assert.equal(stats.totalBytes, 15);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("AgentLoop dynamically scales activeNumCtx when prompt load exceeds 4K", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "locai-dynctx-"));
  let observedCtx = 0;
  try {
    const agent = new AgentLoop({
      modelName: "hf.co/LiquidAI/LFM3-1.7B-GGUF:Q8_0",
      workdir: tmp,
      autoConfirm: true,
      quiet: true,
      streamFn: async function* ({ numCtx }) {
        observedCtx = numCtx;
        yield "Tamamlandı.";
      },
    });
    assert.equal(agent.activeNumCtx, 4096);

    // Send a large prompt (~20k chars > 4096 token budget)
    await agent.runTurn("x".repeat(20000));
    assert.ok(observedCtx >= 8192, `Expected numCtx >= 8192, got ${observedCtx}`);
    assert.equal(agent.activeNumCtx, observedCtx);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("estimatePromptNumCtx pre-scales based on prompt intent and referenced file size", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "locai-prectx-"));
  try {
    // 1) Simple prompt -> stays 4096
    assert.equal(
      estimatePromptNumCtx({
        modelName: "hf.co/LiquidAI/LFM3-1.7B-GGUF:Q8_0",
        baseNumCtx: 4096,
        currentNumCtx: 4096,
        userInput: "Merhaba, nasılsın?",
        messagesChars: 2000,
        workdir: tmp,
      }),
      4096
    );

    // 2) Rich HTML/CSS UI prompt -> pre-scales to 8192
    assert.equal(
      estimatePromptNumCtx({
        modelName: "hf.co/LiquidAI/LFM3-1.7B-GGUF:Q8_0",
        baseNumCtx: 4096,
        currentNumCtx: 4096,
        userInput: "Modern responsive HTML CSS JavaScript dijital saat arayüzü oluştur.",
        messagesChars: 2500,
        workdir: tmp,
      }),
      8192
    );

    // 3) Edit prompt referencing an existing ~9 KB saat.html -> pre-scales to 16384
    fs.writeFileSync(path.join(tmp, "saat.html"), "<div>".repeat(1800), "utf8");
    assert.equal(
      estimatePromptNumCtx({
        modelName: "hf.co/LiquidAI/LFM3-1.7B-GGUF:Q8_0",
        baseNumCtx: 4096,
        currentNumCtx: 8192,
        userInput: "Rakamlar yeşil neon olacak şekilde saat.html dosyasını güncelle.",
        messagesChars: 2500,
        workdir: tmp,
      }),
      16384
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("AgentLoop pre-scales before step 0 and escalates on follow-up edit prompt", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "locai-prectx-loop-"));
  const seenCtx = [];
  try {
    const agent = new AgentLoop({
      modelName: "hf.co/LiquidAI/LFM3-1.7B-GGUF:Q8_0",
      workdir: tmp,
      autoConfirm: true,
      quiet: true,
      streamFn: async function* ({ numCtx }) {
        seenCtx.push(numCtx);
        yield "Tamamlandı.";
      },
    });

    await agent.runTurn("Create a modern responsive HTML CSS JavaScript digital clock UI.");
    assert.equal(seenCtx[0], 8192, `Expected pre-scaled ctx 8192, got ${seenCtx[0]}`);

    fs.writeFileSync(path.join(tmp, "saat.html"), "<div>".repeat(1800), "utf8");
    await agent.runTurn("Rakamlar yeşil neon olacak şekilde saat.html dosyasını güncelle.");
    assert.equal(seenCtx[1], 16384, `Expected escalated ctx 16384 for edit turn, got ${seenCtx[1]}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("AgentLoop escalates mid-turn when tool output crosses 72% context usage", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "locai-midctx-"));
  const seenCtx = [];
  let callIndex = 0;
  try {
    fs.writeFileSync(path.join(tmp, "notes1.txt"), "A".repeat(5000), "utf8");
    fs.writeFileSync(path.join(tmp, "notes2.txt"), "B".repeat(5000), "utf8");

    const agent = new AgentLoop({
      modelName: "hf.co/LiquidAI/LFM3-1.7B-GGUF:Q8_0",
      workdir: tmp,
      autoConfirm: true,
      quiet: true,
      maxSteps: 5,
      streamFn: async function* ({ numCtx }) {
        seenCtx.push(numCtx);
        callIndex += 1;
        if (callIndex === 1) {
          yield JSON.stringify({ name: "read_file", arguments: { path: "notes1.txt" } });
        } else if (callIndex === 2) {
          yield JSON.stringify({ name: "read_file", arguments: { path: "notes2.txt" } });
        } else {
          yield "Dosyalar incelendi.";
        }
      },
    });

    await agent.runTurn("oku");
    assert.ok(seenCtx.length >= 3, `Expected at least 3 LLM calls, got ${seenCtx.length}`);
    assert.equal(seenCtx[0], 4096, `Expected initial ctx 4096, got ${seenCtx[0]}`);
    assert.ok(seenCtx[2] >= 8192, `Expected mid-turn escalated ctx >= 8192, got ${seenCtx[2]}`);
    assert.equal(agent.rolloverCount, 0, "Expected no premature rollover");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
