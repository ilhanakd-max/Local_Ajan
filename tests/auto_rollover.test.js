import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  buildResumePrompt,
  clearCheckpoint,
  loadCheckpoint,
  saveCheckpoint,
  shouldRollover,
} from "../src/agent/checkpoint.js";
import { AgentLoop } from "../src/agent/loop.js";
import { loadConfig } from "../src/config.js";
import { getMaxAutoCtxForModel, getProfileForModel } from "../src/llm/modelProfiles.js";

test("shouldRollover respects message count and token threshold", () => {
  const shortMsgs = [
    { role: "system", content: "sys" },
    { role: "user", content: "x".repeat(20000) },
  ];
  assert.equal(shouldRollover({ messages: shortMsgs, activeNumCtx: 4096 }), false);

  const manySmallMsgs = [
    { role: "system", content: "sys" },
    { role: "user", content: "hi" },
    { role: "assistant", content: "ok" },
    { role: "user", content: "next" },
    { role: "assistant", content: "done" },
  ];
  assert.equal(shouldRollover({ messages: manySmallMsgs, activeNumCtx: 4096 }), false);

  const heavyMsgs = [
    { role: "system", content: "sys" },
    { role: "user", content: "a".repeat(3000) },
    { role: "assistant", content: "b".repeat(3000) },
    { role: "user", content: "c".repeat(3000) },
    { role: "assistant", content: "d".repeat(3000) },
  ];
  assert.equal(shouldRollover({ messages: heavyMsgs, activeNumCtx: 4096, thresholdRatio: 0.8 }), true);
});

test("saveCheckpoint, loadCheckpoint, clearCheckpoint, and buildResumePrompt work end-to-end", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "locai-cp-"));
  try {
    const cpPath = saveCheckpoint(tmpDir, {
      goal: "Build a calculator CLI",
      rolloverCount: 2,
      modifiedFiles: ["calc.js"],
      recentActions: [{ ts: "12:00:00", kind: "write_file", summary: "calc.js created" }],
      lastError: "run_shell: exit 1",
    });
    assert.ok(fs.existsSync(cpPath));

    const loaded = loadCheckpoint(tmpDir);
    assert.equal(loaded.goal, "Build a calculator CLI");
    assert.equal(loaded.rolloverCount, 2);
    assert.deepEqual(loaded.modifiedFiles, ["calc.js"]);

    const prompt = buildResumePrompt(loaded);
    assert.ok(prompt.includes("Checkpoint #2"));
    assert.ok(prompt.includes("Build a calculator CLI"));
    assert.ok(prompt.includes("- calc.js"));
    assert.ok(prompt.includes("run_shell: exit 1"));

    clearCheckpoint(tmpDir);
    assert.equal(loadCheckpoint(tmpDir), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("AgentLoop auto-rollover resets context on threshold, continues, and cleans up checkpoint", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "locai-rollover-on-"));
  const bigContent = "line\n".repeat(1200);
  const seenPrompts = [];
  let callIndex = 0;

  try {
    const agent = new AgentLoop({
      modelName: "qwen3:1.7b",
      workdir: tmpDir,
      autoConfirm: true,
      quiet: true,
      maxSteps: 10,
      rolloverThreshold: 0.45,
      streamFn: async function* ({ messages }) {
        seenPrompts.push(messages);
        callIndex += 1;
        if (callIndex === 1) {
          yield `<tool_call>{"name": "write_file", "arguments": {"path": "step1.txt", "content": ${JSON.stringify(bigContent)}}}</tool_call>`;
          return;
        }
        if (callIndex === 2) {
          yield `<tool_call>{"name": "write_file", "arguments": {"path": "step2.txt", "content": ${JSON.stringify(bigContent)}}}</tool_call>`;
          return;
        }
        yield "Proje tamamlandı.";
      },
    });

    const res = await agent.runTurn("Create step1.txt and step2.txt");
    assert.equal(res, "Proje tamamlandı.");
    assert.equal(agent.rolloverCount, 1);
    assert.ok(fs.existsSync(path.join(tmpDir, "step1.txt")));
    assert.ok(fs.existsSync(path.join(tmpDir, "step2.txt")));
    assert.equal(loadCheckpoint(tmpDir), null);

    // The 3rd call should have received the fresh resume prompt after history.clear()
    const thirdCallMsgs = seenPrompts[2];
    assert.ok(thirdCallMsgs.length <= 3);
    assert.ok(thirdCallMsgs.some((m) => m.content.includes("OTOMATİK BAĞLAM YENİLEME")));
    assert.ok(thirdCallMsgs.some((m) => m.content.includes("Create step1.txt and step2.txt")));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("AgentLoop with autoRollover=false does not reset context", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "locai-rollover-off-"));
  const bigContent = "line\n".repeat(1200);
  let callIndex = 0;

  try {
    const agent = new AgentLoop({
      modelName: "qwen3:1.7b",
      workdir: tmpDir,
      autoConfirm: true,
      quiet: true,
      maxSteps: 10,
      autoRollover: false,
      rolloverThreshold: 0.45,
      streamFn: async function* () {
        callIndex += 1;
        if (callIndex === 1) {
          yield `<tool_call>{"name": "write_file", "arguments": {"path": "a.txt", "content": ${JSON.stringify(bigContent)}}}</tool_call>`;
          return;
        }
        if (callIndex === 2) {
          yield `<tool_call>{"name": "write_file", "arguments": {"path": "b.txt", "content": ${JSON.stringify(bigContent)}}}</tool_call>`;
          return;
        }
        yield "Bitti.";
      },
    });

    const res = await agent.runTurn("Create a.txt and b.txt");
    assert.equal(res, "Bitti.");
    assert.equal(agent.rolloverCount, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("loadConfig defaults auto_rollover to true and respects false", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "locai-cfg-roll-"));
  const cfgPath = path.join(tmpDir, "config.toml");
  try {
    const defCfg = loadConfig(cfgPath);
    assert.equal(defCfg.auto_rollover, true);
    assert.equal(defCfg.rollover_threshold, 0.8);
    assert.equal(defCfg.max_rollovers, 5);

    fs.writeFileSync(cfgPath, "auto_rollover = false\nrollover_threshold = 0.7\nmax_rollovers = 3\n", "utf8");
    const customCfg = loadConfig(cfgPath);
    assert.equal(customCfg.auto_rollover, false);
    assert.equal(customCfg.rollover_threshold, 0.7);
    assert.equal(customCfg.max_rollovers, 3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("4B local models cap auto ctx at 16384 and limit max_tool_output to 8000", () => {
  const model = "hf.co/unsloth/Qwen3-4B-Instruct-2507-GGUF:Q4_K_M-ctx32768";
  assert.equal(getMaxAutoCtxForModel(model), 16384);
  assert.equal(getProfileForModel(model).max_tool_output, 8000);
});

test("AgentLoop automatically recovers from Ollama timeout by stepping down ctx and resuming", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "locai-timeout-rec-"));
  let callIndex = 0;
  const observedCtxs = [];
  let sawChunkHint = false;

  try {
    const agent = new AgentLoop({
      modelName: "qwen3:4b",
      workdir: tmpDir,
      autoConfirm: true,
      quiet: true,
      autoRollover: true,
      streamFn: async function* ({ numCtx, messages }) {
        observedCtxs.push(numCtx);
        callIndex += 1;
        if (callIndex === 1) {
          yield '<tool_call>{"name":"write_file","arguments":{"path":"out.txt","content":"part1"}}</tool_call>';
          return;
        }
        if (callIndex === 2) {
          throw new Error("Ollama 1801 sn içinde yanıt vermedi (http://localhost:11434/api/chat).");
        }
        sawChunkHint = messages.some((m) => String(m.content || "").includes("start_line/end_line"));
        yield "Görev başarıyla tamamlandı.";
      },
    });

    const out = await agent.runTurn("Büyük dosyaları işle");
    assert.equal(out, "Görev başarıyla tamamlandı.");
    assert.equal(agent.rolloverCount, 1);
    assert.equal(observedCtxs[0], 16384);
    assert.equal(observedCtxs[2], 8192);
    assert.equal(sawChunkHint, true);
    assert.equal(loadCheckpoint(tmpDir), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("AgentLoop with autoRollover=false rethrows timeout but still saves checkpoint for /resume", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "locai-timeout-off-"));
  let callIndex = 0;

  try {
    const agent = new AgentLoop({
      modelName: "qwen3:4b",
      workdir: tmpDir,
      autoConfirm: true,
      quiet: true,
      autoRollover: false,
      streamFn: async function* () {
        callIndex += 1;
        if (callIndex === 1) {
          yield '<tool_call>{"name":"write_file","arguments":{"path":"out.txt","content":"part1"}}</tool_call>';
          return;
        }
        throw new Error("Ollama 1801 sn içinde yanıt vermedi");
      },
    });

    await assert.rejects(() => agent.runTurn("Büyük dosyaları işle"), /yanıt vermedi/);
    const cp = loadCheckpoint(tmpDir);
    assert.ok(cp);
    assert.deepEqual(cp.modifiedFiles, ["out.txt"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
