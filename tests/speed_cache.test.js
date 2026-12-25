import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { applyStableCompaction } from "../src/agent/context.js";
import { ChatHistory } from "../src/agent/history.js";
import { AgentLoop } from "../src/agent/loop.js";

test("applyStableCompaction keeps already-sent prefix byte-identical as new messages arrive", () => {
  const bigRead = `Tool Result (read_file):\n${"line\n".repeat(400)}`;
  const msgs = [
    { role: "system", content: "SYS" },
    { role: "user", content: bigRead },
    { role: "assistant", content: "ok" },
    { role: "user", content: bigRead },
    { role: "assistant", content: "done" },
    { role: "user", content: "next" },
    { role: "assistant", content: "sure" },
  ];
  const snapshot = JSON.stringify(msgs);

  const a = applyStableCompaction(msgs, 3);
  msgs.push({ role: "user", content: "extra" });
  const b = applyStableCompaction(msgs, 3);

  assert.equal(JSON.stringify(a), JSON.stringify(b.slice(0, a.length)));
  assert.ok(a[1].content.includes("özetlendi"));
  assert.equal(a[3].content, bigRead);
  assert.equal(JSON.stringify(msgs.slice(0, -1)), snapshot);
});

test("ChatHistory.clear resets compactCut to 0", () => {
  const h = new ChatHistory("SYS");
  h.compactCut = 5;
  h.addUser("hi");
  h.clear();
  assert.equal(h.compactCut, 0);
  assert.equal(h.getMessages().length, 1);
});

test("AgentLoop keeps numCtx stable with at most 2 distinct non-decreasing values <= 16384", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "locai-ctx-stab-"));
  const seenCtx = [];
  let call = 0;
  try {
    const agent = new AgentLoop({
      modelName: "hf.co/LiquidAI/LFM3-1.7B-GGUF:Q8_0",
      workdir: dir,
      autoConfirm: true,
      quiet: true,
      selfReview: false,
      streamFn: async function* ({ numCtx }) {
        seenCtx.push(numCtx);
        call += 1;
        if (call === 1) {
          yield `<tool_call>{"name":"write_file","arguments":{"path":"a.txt","content":"${"y".repeat(15000)}"}}</tool_call>`;
          return;
        }
        yield "Bitti.";
      },
    });
    await agent.runTurn("a.txt oluştur");
    assert.ok(seenCtx.length >= 2);
    for (let i = 1; i < seenCtx.length; i++) {
      assert.ok(seenCtx[i] >= seenCtx[i - 1], "numCtx must be non-decreasing");
    }
    for (const c of seenCtx) {
      assert.ok(c <= 16384, `expected <= 16384, got ${c}`);
    }
    assert.ok(new Set(seenCtx).size <= 2, `expected <= 2 distinct ctx values, got ${seenCtx}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AgentLoop (tiny) keeps system prompt cumulative and stable across turns", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "locai-tiny-stab-"));
  try {
    const agent = new AgentLoop({
      modelName: "qwen3:0.6b",
      workdir: dir,
      autoConfirm: true,
      quiet: true,
      selfReview: false,
      streamFn: async function* () {
        yield "ok";
      },
    });
    await agent.runTurn("merhaba yardım et");
    const p1 = agent.history.getMessages()[0].content;
    await agent.runTurn("merhaba yardım et");
    const p2 = agent.history.getMessages()[0].content;
    assert.equal(p1, p2);

    await agent.runTurn("git diff göster");
    const p3 = agent.history.getMessages()[0].content;
    assert.ok(p3.includes("git_diff("));

    await agent.runTurn("merhaba");
    const p4 = agent.history.getMessages()[0].content;
    assert.ok(p4.includes("git_diff("));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
