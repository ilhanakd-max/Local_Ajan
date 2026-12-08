import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

import { getProfileForModel } from "../src/llm/modelProfiles.js";
import { getSystemPrompt, pickExtraTools, CORE_TOOLS } from "../src/agent/prompt.js";
import { validateToolArgs, diagnoseToolCallText, suggestTools } from "../src/agent/repair.js";
import { compactOldMessages, prepareContext } from "../src/agent/context.js";
import { verifyWrittenFile } from "../src/agent/autoVerify.js";
import { buildToolCallSchema, parseConstrainedOutput } from "../src/agent/constrained.js";
import { EditFileTool } from "../src/tools/fsTools.js";
import { registry } from "../src/tools/index.js";
import { AgentLoop } from "../src/agent/loop.js";

const tmpdir = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

test("profile tiers: tiny <=1.2B, constrained_recovery <=2.5B, cloud excluded", () => {
  assert.equal(getProfileForModel("qwen3:0.6b").tiny, true);
  assert.equal(getProfileForModel("qwen3.5:0.8b").tiny, true);
  assert.equal(getProfileForModel("qwen3:1.7b").tiny, false);
  assert.equal(getProfileForModel("qwen3:1.7b").constrained_recovery, true);
  assert.equal(getProfileForModel("qwen3:8b").tiny, false);
  assert.equal(getProfileForModel("qwen3:8b").constrained_recovery, false);
  assert.equal(getProfileForModel("groq/llama-3.2-1b").tiny, false);
  assert.equal(getProfileForModel("qwen3:0.6b").keep_alive, "30m");
});

test("tiny prompt lists only core tools and is much shorter than minimal", () => {
  const tiny = getSystemPrompt({ tiny: true });
  const minimal = getSystemPrompt({ promptLevel: "minimal" });
  for (const t of CORE_TOOLS) assert.ok(tiny.includes(`- ${t}(`), t);
  assert.ok(!tiny.includes("report_finding"));
  assert.ok(!tiny.includes("git_diff"));
  assert.ok(tiny.length < minimal.length);
  assert.match(tiny, /<tool_call>/);
});

test("extra tools are added only when the request mentions them", () => {
  assert.deepEqual(pickExtraTools("index.html oluştur"), []);
  assert.deepEqual(pickExtraTools("git diff göster").sort(), ["git_diff", "git_status"]);
  assert.ok(pickExtraTools("bu kodu review et").includes("report_finding"));
  const p = getSystemPrompt({ tiny: true, extraTools: ["git_diff"] });
  assert.ok(p.includes("- git_diff("));
});

test("validateToolArgs names the missing parameter and shows an example", () => {
  const w = registry.get("write_file");
  const msg = validateToolArgs(w, { path: "a.txt" });
  assert.match(msg, /missing 'content'/);
  assert.match(msg, /<tool_call>/);
  assert.equal(validateToolArgs(w, { path: "a.txt", content: "" }), null); // boş dosya geçerli
  assert.match(validateToolArgs(registry.get("read_file"), {}), /missing 'path'/);
  assert.match(validateToolArgs(registry.get("run_shell"), { command: "  ".trim() }), /empty/);
});

test("diagnoseToolCallText: unknown tool gets suggestions, broken JSON gets a specific hint", () => {
  const valid = new Set(["read_file", "write_file", "list_dir", "glob", "grep", "run_shell"]);
  const unk = diagnoseToolCallText('<tool_call>{"name": "web_search", "arguments": {"q": "x"}}</tool_call>', valid);
  assert.match(unk, /'web_search' does not exist/);
  assert.match(unk, /Available tools/);
  const sugg = diagnoseToolCallText('<tool_call>{"name": "read_fil", "arguments": {}}</tool_call>', new Set(["read_file", "grep"]));
  assert.ok(suggestTools("web_grep", valid).includes("grep"));
  assert.equal(sugg, null); // read_fil fuzzy-çözülür, teşhis gerekmez
  const bad = diagnoseToolCallText('<tool_call>{"name": "write_file", "arguments": {"path": "a", "content": "x\ny"}}', valid);
  assert.match(bad, /not valid JSON/);
  assert.match(bad, /\\n/);
});

test("compactOldMessages shrinks old tool results/file bodies, keeps recent ones, does not mutate input", () => {
  const big = "satır\n".repeat(400);
  const msgs = [
    { role: "system", content: "SYS" },
    { role: "user", content: `Tool Result (read_file):\n${big}` },
    { role: "assistant", content: `<tool_call>{"name":"write_file","arguments":{"path":"a.js","content":"${"x".repeat(2000)}"}}</tool_call>` },
    { role: "user", content: `Tool Result (run_shell):\n${"log\n".repeat(300)}HATA_SONDA` },
    { role: "user", content: "a" }, { role: "assistant", content: "b" }, { role: "user", content: "c" }, { role: "assistant", content: "d" },
  ];
  const snapshot = JSON.stringify(msgs);
  const out = compactOldMessages(msgs, 4);
  assert.equal(JSON.stringify(msgs), snapshot);
  assert.ok(out[1].content.length < 300 && out[1].content.includes("özetlendi"));
  assert.ok(out[2].content.includes('"path": "a.js"') && out[2].content.length < 300);
  assert.ok(out[3].content.includes("HATA_SONDA"));
  assert.equal(out[7].content, "d");
});

test("prepareContext compacts before dropping: old read_file result no longer pushes out the task", () => {
  const msgs = [
    { role: "system", content: "SYS" },
    { role: "user", content: "GÖREV: style.css içindeki rengi değiştir" },
    { role: "assistant", content: '<tool_call>{"name":"read_file","arguments":{"path":"style.css"}}</tool_call>' },
    { role: "user", content: `Tool Result (read_file):\n${"a { color: red; }\n".repeat(120)}` },
    { role: "assistant", content: "tamam" },
    { role: "user", content: "devam" },
    { role: "assistant", content: "ok" },
    { role: "user", content: "son" },
  ];
  const prepared = prepareContext(msgs, 1000, 0.35);
  assert.ok(prepared.some((m) => m.content.includes("GÖREV: style.css")), "görev mesajı atılmamalı");
  assert.ok(prepared.some((m) => m.content.includes("özetlendi")));
});

test("edit_file: whitespace/indent-tolerant fallback re-applies real indentation", () => {
  const dir = tmpdir("locai-fz-");
  const file = path.join(dir, "a.js");
  fs.writeFileSync(file, "function f() {\n    if (x) {\n        return 1;\n    }\n}\n");
  const res = new EditFileTool(dir).run({ path: "a.js", old_str: "if (x) {\nreturn 1;\n}", new_str: "if (x) {\nreturn 2;\n}" });
  assert.match(res, /Successfully edited/);
  assert.equal(fs.readFileSync(file, "utf8"), "function f() {\n    if (x) {\n        return 2;\n    }\n}\n");
  // belirsiz eşleşme -> değiştirme
  fs.writeFileSync(file, "  a\nb\n  a\n");
  assert.match(new EditFileTool(dir).run({ path: "a.js", old_str: "\ta", new_str: "z" }), /multiple places/);
  assert.equal(fs.readFileSync(file, "utf8"), "  a\nb\n  a\n");
});

test("verifyWrittenFile: json/js/py syntax checks without executing code", () => {
  const dir = tmpdir("locai-av-");
  fs.writeFileSync(path.join(dir, "ok.json"), '{"a":1}');
  fs.writeFileSync(path.join(dir, "bad.json"), "{a:1}");
  fs.writeFileSync(path.join(dir, "bad.js"), "const a = ;");
  fs.writeFileSync(path.join(dir, "marker.js"), "require('fs').writeFileSync('PWNED','x')");
  fs.writeFileSync(path.join(dir, "n.txt"), "x");
  assert.match(verifyWrittenFile("ok.json", dir), /OK/);
  assert.match(verifyWrittenFile("bad.json", dir), /FAILED/);
  assert.match(verifyWrittenFile("bad.js", dir), /FAILED/);
  assert.match(verifyWrittenFile("marker.js", dir), /OK/);
  assert.equal(fs.existsSync(path.join(dir, "PWNED")), false, "kontrol kodu çalıştırmamalı");
  assert.equal(verifyWrittenFile("n.txt", dir), null);
  assert.equal(verifyWrittenFile("../../etc/passwd", dir), null);
});

test("buildToolCallSchema restricts names to an enum per tool; parseConstrainedOutput repairs and validates", () => {
  const schema = buildToolCallSchema(["read_file", "write_file"]);
  assert.equal(schema.anyOf.length, 2);
  assert.deepEqual(schema.anyOf[1].properties.name.enum, ["write_file"]);
  assert.deepEqual(schema.anyOf[1].properties.arguments.required, ["path", "content"]);
  const names = new Set(["read_file", "write_file"]);
  assert.deepEqual(
    parseConstrainedOutput('{"name":"create_file","arguments":{"file_path":"a","text":"b"}}', names),
    { name: "write_file", args: { path: "a", content: "b" } }
  );
  assert.equal(parseConstrainedOutput('{"name":"write_file","arguments":{"path":"a"}}', names), null);
  assert.equal(parseConstrainedOutput("not json", names), null);
});

test("AgentLoop (tiny): workspace snapshot is attached to the first request only", async () => {
  const dir = tmpdir("locai-snap-");
  fs.writeFileSync(path.join(dir, "index.html"), "<h1>x</h1>");
  fs.mkdirSync(path.join(dir, "src"));
  const seen = [];
  const agent = new AgentLoop({
    modelName: "qwen3:0.6b", workdir: dir, autoConfirm: true, quiet: true,
    streamFn: async function* ({ messages }) {
      seen.push(messages.filter((m) => m.role === "user").map((m) => m.content));
      yield "Tamam.";
    },
  });
  await agent.runTurn("merhaba");
  await agent.runTurn("tekrar");
  assert.match(seen[0][0], /<workspace>[\s\S]*index\.html[\s\S]*src\/[\s\S]*<\/workspace>/);
  assert.ok(!seen[1][1].includes("<workspace>"));
  assert.ok(!agent.history.messages[0].content.includes("git_diff"));
});

test("AgentLoop (tiny): git keywords add git tools to the system prompt for that request", async () => {
  const dir = tmpdir("locai-extra-");
  const agent = new AgentLoop({
    modelName: "qwen3:0.6b", workdir: dir, autoConfirm: true, quiet: true,
    streamFn: async function* () { yield "ok"; },
  });
  await agent.runTurn("git diff göster");
  assert.ok(agent.history.messages[0].content.includes("git_diff("));
});

test("AgentLoop: invalid args are NOT executed (and never prompt for confirmation); model gets usage + example", async () => {
  const dir = tmpdir("locai-inv-");
  let turn = 0;
  let toolResultSeen = "";
  const agent = new AgentLoop({
    modelName: "qwen3:1.7b", workdir: dir, autoConfirm: false, quiet: true,
    streamFn: async function* ({ messages }) {
      turn++;
      if (turn === 1) yield '<tool_call>{"name":"write_file","arguments":{"path":"a.txt"}}</tool_call>';
      else if (turn === 2) {
        toolResultSeen = messages[messages.length - 1].content;
        yield "Bitti.";
      }
    },
  });
  const out = await agent.runTurn("a.txt yaz");
  assert.equal(out, "Bitti.");
  assert.match(toolResultSeen, /missing 'content'/);
  assert.match(toolResultSeen, /Example:/);
  assert.equal(fs.existsSync(path.join(dir, "a.txt")), false);
});

test("AgentLoop: unknown tool name gets a targeted correction listing real tools", async () => {
  const dir = tmpdir("locai-unk-");
  let turn = 0;
  let nudge = "";
  const agent = new AgentLoop({
    modelName: "qwen3:1.7b", workdir: dir, autoConfirm: true, quiet: true,
    streamFn: async function* ({ messages }) {
      turn++;
      if (turn === 1) yield '<tool_call>{"name":"web_search","arguments":{"query":"x"}}</tool_call>';
      else { nudge = messages[messages.length - 1].content; yield "Peki."; }
    },
  });
  await agent.runTurn("internette ara");
  assert.match(nudge, /'web_search' does not exist/);
  assert.match(nudge, /read_file/);
});

test("AgentLoop: constrained recovery turns a broken call into a clean one (format schema sent)", async () => {
  const dir = tmpdir("locai-cons-");
  let turn = 0;
  let sawFormat = null;
  const agent = new AgentLoop({
    modelName: "qwen3:0.6b", workdir: dir, autoConfirm: true, quiet: true, constrainedRecovery: true,
    streamFn: async function* ({ format }) {
      turn++;
      if (turn === 1) yield "<tool_call>{name: write_file, arguments: {path: a.txt, content: hi}}</tool_call>"; // tırnaksız -> ayrıştırılamaz
      else if (turn === 2) {
        sawFormat = format;
        yield '{"name":"write_file","arguments":{"path":"a.txt","content":"merhaba"}}';
      } else yield "a.txt yazıldı.";
    },
  });
  const out = await agent.runTurn("a.txt dosyasına merhaba yaz");
  assert.ok(sawFormat?.anyOf?.length >= 7, "çekirdek araçlar için şema gönderilmeli");
  assert.equal(fs.readFileSync(path.join(dir, "a.txt"), "utf8"), "merhaba");
  assert.match(out, /yazıldı/);
  const assistantTexts = agent.history.messages.filter((m) => m.role === "assistant").map((m) => m.content);
  assert.ok(assistantTexts[0].startsWith("<tool_call>"), "history'de temiz çağrı olmalı");
  assert.ok(!assistantTexts[0].includes("content: hi"));
});

test("AgentLoop: constrained recovery failing falls back to the normal retry nudge (no crash)", async () => {
  const dir = tmpdir("locai-consfail-");
  let turn = 0;
  const agent = new AgentLoop({
    modelName: "qwen3:0.6b", workdir: dir, autoConfirm: true, quiet: true, constrainedRecovery: true,
    streamFn: async function* () {
      turn++;
      if (turn === 1) yield "<tool_call>{broken";
      else if (turn === 2) yield "saçma çıktı"; // kısıtlı çağrı da başarısız
      else yield "Tamam.";
    },
  });
  assert.equal(await agent.runTurn("selam"), "Tamam.");
});

test("AgentLoop: syntax check result is appended after write_file, and failures get the 'fix it' suffix", async () => {
  const dir = tmpdir("locai-sc-");
  let turn = 0;
  let seen = "";
  const agent = new AgentLoop({
    modelName: "qwen3:0.6b", workdir: dir, autoConfirm: true, quiet: true,
    streamFn: async function* ({ messages }) {
      turn++;
      if (turn === 1) yield '<tool_call>{"name":"write_file","arguments":{"path":"app.js","content":"const a = ;"}}</tool_call>';
      else if (turn === 2) {
        seen = messages[messages.length - 1].content;
        yield '<tool_call>{"name":"edit_file","arguments":{"path":"app.js","old_str":"const a = ;","new_str":"const a = 1;"}}</tool_call>';
      } else if (turn === 3) {
        seen += "\n=====\n" + messages[messages.length - 1].content;
        yield "app.js düzeltildi.";
      }
    },
  });
  await agent.runTurn("app.js yaz");
  const [first, second] = seen.split("\n=====\n");
  assert.match(first, /Syntax check FAILED/);
  assert.match(first, /FAILED\. Read the error/);
  assert.match(second, /Syntax check: OK/);
  assert.equal(fs.readFileSync(path.join(dir, "app.js"), "utf8"), "const a = 1;");
});

test("AgentLoop: failed run_shell does not tell the model to stop", async () => {
  const dir = tmpdir("locai-sh-");
  let turn = 0;
  let seen = "";
  const agent = new AgentLoop({
    modelName: "qwen3:1.7b", workdir: dir, autoConfirm: true, quiet: true,
    streamFn: async function* ({ messages }) {
      turn++;
      if (turn === 1) yield '<tool_call>{"name":"run_shell","arguments":{"command":"exit 3"}}</tool_call>';
      else { seen = messages[messages.length - 1].content; yield "Başarısız oldu."; }
    },
  });
  await agent.runTurn("çalıştır");
  assert.match(seen, /BAŞARISIZ/);
  assert.doesNotMatch(seen, /görevi bitir/);
});
