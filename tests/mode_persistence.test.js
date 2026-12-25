import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { loadConfig, saveConfigValue } from "../src/config.js";
import { getSystemPrompt } from "../src/agent/prompt.js";
import { AgentLoop } from "../src/agent/loop.js";

test("saveConfigValue and loadConfig round-trip boolean mode settings and strings", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "locai-modecfg-"));
  const cfgPath = path.join(tmp, "config.toml");
  try {
    saveConfigValue("plan_mode", false, cfgPath);
    saveConfigValue("ponytail_mode", true, cfgPath);
    saveConfigValue("nothink_mode", true, cfgPath);
    saveConfigValue("auto_rollover", false, cfgPath);
    saveConfigValue("self_review", false, cfgPath);
    saveConfigValue("evren_api_key", "sk-test-123", cfgPath);

    const cfg = loadConfig(cfgPath);
    assert.equal(cfg.plan_mode, false);
    assert.equal(cfg.ponytail_mode, true);
    assert.equal(cfg.nothink_mode, true);
    assert.equal(cfg.auto_rollover, false);
    assert.equal(cfg.self_review, false);
    assert.equal(cfg.evren_api_key, "sk-test-123");

    const raw = fs.readFileSync(cfgPath, "utf8");
    assert.match(raw, /^plan_mode = false$/m);
    assert.match(raw, /^ponytail_mode = true$/m);
    assert.match(raw, /^evren_api_key = "sk-test-123"$/m);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("getSystemPrompt includes lightweight plan directive only when planMode is true", () => {
  const stdOn = getSystemPrompt({ promptLevel: "standard", planMode: true });
  const stdOff = getSystemPrompt({ promptLevel: "standard", planMode: false });
  assert.match(stdOn, /PLANNING MODE ACTIVE/);
  assert.doesNotMatch(stdOff, /PLANNING MODE ACTIVE/);

  const minOn = getSystemPrompt({ promptLevel: "minimal", planMode: true });
  const minOff = getSystemPrompt({ promptLevel: "minimal", planMode: false });
  assert.match(minOn, /PLANNING MODE ACTIVE/);
  assert.doesNotMatch(minOff, /PLANNING MODE ACTIVE/);

  const tinyOn = getSystemPrompt({ tiny: true, planMode: true });
  const tinyOff = getSystemPrompt({ tiny: true, planMode: false });
  assert.match(tinyOn, /PLANNING:/);
  assert.doesNotMatch(tinyOff, /PLANNING:/);
  assert.ok(tinyOn.length < minOn.length);
});

test("AgentLoop defaults planMode from config and toggles via setPlanMode", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "locai-planloop-"));
  try {
    const a1 = new AgentLoop({ modelName: "qwen3:1.7b", workdir: tmp, quiet: true });
    assert.equal(a1.planMode, true);
    assert.match(a1.history.getMessages()[0].content, /PLANNING MODE ACTIVE/);

    a1.setPlanMode(false);
    assert.equal(a1.planMode, false);
    assert.doesNotMatch(a1.history.getMessages()[0].content, /PLANNING MODE ACTIVE/);

    a1.setPlanMode(true);
    assert.equal(a1.planMode, true);
    assert.match(a1.history.getMessages()[0].content, /PLANNING MODE ACTIVE/);

    const a2 = new AgentLoop({
      modelName: "qwen3:1.7b",
      workdir: tmp,
      quiet: true,
      config: { plan_mode: false },
    });
    assert.equal(a2.planMode, false);
    assert.doesNotMatch(a2.history.getMessages()[0].content, /PLANNING MODE ACTIVE/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("AgentLoop nudges model to call write_file when it stops after writing a plan", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "locai-plannudge-"));
  let callIndex = 0;
  try {
    const agent = new AgentLoop({
      modelName: "qwen3:1.7b",
      workdir: tmp,
      autoConfirm: true,
      quiet: true,
      maxSteps: 4,
      streamFn: async function* () {
        callIndex += 1;
        if (callIndex === 1) {
          yield [
            "### Step 1: Generate the HTML Structure",
            "### Step 2: Add CSS styling",
            "### Step 3: Add minimal JavaScript",
            "",
            "I will now proceed to generate the full code.",
          ].join("\n");
        } else if (callIndex === 2) {
          yield '<tool_call>{"name": "write_file", "arguments": {"path": "index.html", "content": "<!doctype html><html><body>OK</body></html>"}}</tool_call>';
        } else {
          yield "index.html oluşturuldu.";
        }
      },
    });

    await agent.runTurn("Create a premium MMORPG game website inspired by classic aesthetics.");
    assert.equal(callIndex, 3);
    assert.ok(fs.existsSync(path.join(tmp, "index.html")));
    assert.match(fs.readFileSync(path.join(tmp, "index.html"), "utf8"), /<!doctype html>/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
