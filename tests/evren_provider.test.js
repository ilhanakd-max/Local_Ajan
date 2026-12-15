import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { loadConfig, saveConfigValue } from "../src/config.js";
import { resolveProvider } from "../src/llm/openaiCompatClient.js";
import { getProfileForModel, resolveDynamicNumCtx } from "../src/llm/modelProfiles.js";
import { buildModelChoices, ensureProviderApiKey, pickFallbackChatModel } from "../src/cli.js";

test("resolveProvider resolves evren/deepseek-v4.1-flash to EVREN endpoint", () => {
  const prevEnv = process.env.EVREN_API_KEY;
  delete process.env.EVREN_API_KEY;
  try {
    const prov = resolveProvider("evren/deepseek-v4.1-flash", { evren_api_key: "evren_test_key" });
    assert.ok(prov);
    assert.equal(prov.prefix, "evren/");
    assert.equal(prov.apiModel, "deepseek-v4.1-flash");
    assert.equal(prov.baseUrl, "https://evren-llmapi.ssyz.org.tr/v1");
    assert.equal(prov.apiKey, "evren_test_key");
    assert.equal(prov.configKey, "evren_api_key");
    assert.equal(prov.displayName, "EVREN");
  } finally {
    if (prevEnv !== undefined) process.env.EVREN_API_KEY = prevEnv;
  }
});

test("evren/deepseek-v4.1-flash uses cloud model profile without dynamic ctx scaling", () => {
  const profile = getProfileForModel("evren/deepseek-v4.1-flash");
  assert.equal(profile.num_ctx, 32768);
  assert.equal(profile.native_tool_call, true);
  assert.equal(profile.tiny, false);
  assert.equal(profile.constrained_recovery, false);

  const ctx = resolveDynamicNumCtx({
    modelName: "evren/deepseek-v4.1-flash",
    baseNumCtx: profile.num_ctx,
    workspaceStats: { files: 100, totalBytes: 500000 },
    messagesChars: 50000,
  });
  assert.equal(ctx, 32768);
});

test("saveConfigValue writes and updates evren_api_key while preserving other keys", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "locai-cfg-"));
  const cfgPath = path.join(tmpDir, "config.toml");
  try {
    fs.writeFileSync(cfgPath, '# comment\ngroq_api_key = "gsk_123"\n', "utf8");
    saveConfigValue("evren_api_key", "evren_first", cfgPath);
    let cfg = loadConfig(cfgPath);
    assert.equal(cfg.groq_api_key, "gsk_123");
    assert.equal(cfg.evren_api_key, "evren_first");

    saveConfigValue("evren_api_key", "evren_second", cfgPath);
    cfg = loadConfig(cfgPath);
    assert.equal(cfg.evren_api_key, "evren_second");
    const raw = fs.readFileSync(cfgPath, "utf8");
    assert.equal(raw.match(/evren_api_key/g)?.length, 1);
    assert.ok(raw.includes("# comment"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ensureProviderApiKey prompts on first use, saves key, and skips prompt afterwards", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "locai-key-"));
  const cfgPath = path.join(tmpDir, "config.toml");
  const prevEnv = process.env.EVREN_API_KEY;
  delete process.env.EVREN_API_KEY;
  try {
    const config = { evren_api_key: "" };
    let promptCalls = 0;

    const cancelled = await ensureProviderApiKey("evren/deepseek-v4.1-flash", config, {
      promptFn: async () => {
        promptCalls += 1;
        return "   ";
      },
      configPath: cfgPath,
      quiet: true,
    });
    assert.equal(cancelled, false);
    assert.equal(promptCalls, 1);
    assert.equal(config.evren_api_key, "");
    assert.equal(fs.existsSync(cfgPath), false);

    const ok = await ensureProviderApiKey("evren/deepseek-v4.1-flash", config, {
      promptFn: async () => {
        promptCalls += 1;
        return "evren_secret_key";
      },
      configPath: cfgPath,
      quiet: true,
    });
    assert.equal(ok, true);
    assert.equal(promptCalls, 2);
    assert.equal(config.evren_api_key, "evren_secret_key");
    assert.equal(loadConfig(cfgPath).evren_api_key, "evren_secret_key");

    const second = await ensureProviderApiKey("evren/deepseek-v4.1-flash", config, {
      promptFn: async () => {
        promptCalls += 1;
        return "should_not_be_called";
      },
      configPath: cfgPath,
      quiet: true,
    });
    assert.equal(second, true);
    assert.equal(promptCalls, 2);
  } finally {
    if (prevEnv !== undefined) process.env.EVREN_API_KEY = prevEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("buildModelChoices includes evren/deepseek-v4.1-flash and pickFallbackChatModel preserves it", () => {
  const withoutKey = buildModelChoices({ evren_api_key: "" }, [], "qwen3:1.7b");
  const evrenNoKey = withoutKey.find((c) => c.value === "evren/deepseek-v4.1-flash");
  assert.ok(evrenNoKey);
  assert.ok(evrenNoKey.label.includes("EVREN · API"));

  const withKey = buildModelChoices({ evren_api_key: "evren_key" }, [], "qwen3:1.7b");
  const evrenKey = withKey.find((c) => c.value === "evren/deepseek-v4.1-flash");
  assert.ok(evrenKey);
  assert.ok(evrenKey.label.includes("[EVREN]"));

  assert.equal(pickFallbackChatModel(["qwen3:1.7b"], "evren/deepseek-v4.1-flash"), "evren/deepseek-v4.1-flash");
});
