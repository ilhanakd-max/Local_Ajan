import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { AgentLoop, loadProjectInstructions } from "../src/agent/loop.js";
import { extractAllToolCalls } from "../src/agent/parser.js";
import { exportHistoryToMarkdown } from "../src/cli.js";
import { RunShellTool } from "../src/tools/shellTool.js";

test("@file mention attaches referenced file content into prompt", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "locai-atfile-"));
  let seenUserMsg = "";
  try {
    fs.writeFileSync(path.join(dir, "notes.txt"), "SPECIAL_AT_CONTENT", "utf8");
    const agent = new AgentLoop({
      modelName: "qwen3:1.7b",
      workdir: dir,
      autoConfirm: true,
      quiet: true,
      selfReview: false,
      streamFn: async function* ({ messages }) {
        seenUserMsg = messages[messages.length - 1]?.content || "";
        yield "ok";
      },
    });
    await agent.runTurn("Lütfen @notes.txt dosyasını özetle");
    assert.match(seenUserMsg, /<attached_file path="notes\.txt">/);
    assert.match(seenUserMsg, /SPECIAL_AT_CONTENT/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("loadProjectInstructions reads AGENTS.md / LOCAI.md and injects into static system prompt", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "locai-agentsmd-"));
  try {
    assert.equal(loadProjectInstructions(dir), null);
    fs.writeFileSync(path.join(dir, "LOCAI.md"), "Use concise Turkish.", "utf8");
    assert.equal(loadProjectInstructions(dir).filename, "LOCAI.md");

    fs.writeFileSync(path.join(dir, "AGENTS.md"), "Always follow AGENTS rules.", "utf8");
    const agent = new AgentLoop({
      modelName: "qwen3:1.7b",
      workdir: dir,
      quiet: true,
      streamFn: async function* () { yield "ok"; },
    });
    const sys = agent.history.getMessages()[0].content;
    assert.match(sys, /<project_instructions file="AGENTS\.md">/);
    assert.match(sys, /Always follow AGENTS rules\./);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AgentLoop undoLastTurn and redoLastTurn restore both files and chat history", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "locai-undoredo-"));
  const existingPath = path.join(dir, "a.txt");
  const createdPath = path.join(dir, "b.txt");
  fs.writeFileSync(existingPath, "OLD", "utf8");

  let call = 0;
  try {
    const agent = new AgentLoop({
      modelName: "qwen3:1.7b",
      workdir: dir,
      autoConfirm: true,
      quiet: true,
      selfReview: false,
      streamFn: async function* () {
        call += 1;
        if (call === 1) {
          yield '<tool_call>{"name":"edit_file","arguments":{"path":"a.txt","old_str":"OLD","new_str":"NEW"}}</tool_call>';
          return;
        }
        if (call === 2) {
          yield '<tool_call>{"name":"write_file","arguments":{"path":"b.txt","content":"CREATED"}}</tool_call>';
          return;
        }
        yield "Yapıldı.";
      },
    });
    const countBefore = agent.history.getMessages().length;
    await agent.runTurn("a.txt güncelle ve b.txt oluştur");
    assert.equal(fs.readFileSync(existingPath, "utf8"), "NEW");
    assert.equal(fs.readFileSync(createdPath, "utf8"), "CREATED");
    assert.ok(agent.history.getMessages().length > countBefore);

    const undoRes = agent.undoLastTurn();
    assert.equal(undoRes.ok, true);
    assert.equal(fs.readFileSync(existingPath, "utf8"), "OLD");
    assert.equal(fs.existsSync(createdPath), false);
    assert.equal(agent.history.getMessages().length, countBefore);

    const redoRes = agent.redoLastTurn();
    assert.equal(redoRes.ok, true);
    assert.equal(fs.readFileSync(existingPath, "utf8"), "NEW");
    assert.equal(fs.readFileSync(createdPath, "utf8"), "CREATED");
    assert.ok(agent.history.getMessages().length > countBefore);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AgentLoop compactContext advances compactCut and reduces estimated tokens", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "locai-compact-"));
  try {
    const agent = new AgentLoop({
      modelName: "qwen3:1.7b",
      workdir: dir,
      quiet: true,
      streamFn: async function* () { yield "ok"; },
    });
    agent.history.addUser("start");
    agent.history.addToolResult("read_file", "line\n".repeat(400));
    agent.history.addAssistant("ok1");
    agent.history.addUser("m2");
    agent.history.addAssistant("ok2");
    agent.history.addUser("m3");
    agent.history.addAssistant("ok3");

    const res = agent.compactContext();
    assert.ok(res.compactedUpTo > 0);
    assert.ok(res.savedTokens > 0);
    assert.ok(res.afterTokens < res.beforeTokens);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("exportHistoryToMarkdown formats turns without system prompt and RunShellTool handles ! commands safely", () => {
  const md = exportHistoryToMarkdown(
    [
      { role: "system", content: "SECRET_SYS" },
      { role: "user", content: "Merhaba" },
      { role: "assistant", content: "Selam!" },
    ],
    { modelName: "qwen3:1.7b", workdir: "/tmp/proj" }
  );
  assert.doesNotMatch(md, /SECRET_SYS/);
  assert.match(md, /# LocAi Oturum Dışa Aktarımı/);
  assert.match(md, /## Kullanıcı\n\nMerhaba/);
  assert.match(md, /## Asistan\n\nSelam!/);

  const shell = new RunShellTool(process.cwd());
  assert.equal(shell.run({ command: "echo hi" }), "hi");
  assert.match(shell.run({ command: "rm -rf /" }), /Blocked dangerous/);
});

test("AgentLoop nudges tiny model that gives up after read_file does not exist on a create task", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "locai-tiny-missing-"));
  let call = 0;
  try {
    const agent = new AgentLoop({
      modelName: "qwen2.5:0.5b",
      workdir: dir,
      autoConfirm: true,
      quiet: true,
      selfReview: false,
      streamFn: async function* () {
        call += 1;
        if (call === 1) {
          yield '<tool_call>{"name":"read_file","arguments":{"path":"saat.html"}}</tool_call>';
          return;
        }
        if (call === 2) {
          yield "I'm sorry, please provide the saat.html file so I can continue.";
          return;
        }
        if (call === 3) {
          yield '<tool_call>{"name":"write_file","arguments":{"path":"saat.html","content":"<h1>Clock</h1>"}}</tool_call>';
          return;
        }
        yield "saat.html oluşturuldu.";
      },
    });
    const out = await agent.runTurn("Create a digital clock HTML file saved as saat.html");
    assert.equal(out, "saat.html oluşturuldu.");
    assert.equal(fs.readFileSync(path.join(dir, "saat.html"), "utf8"), "<h1>Clock</h1>");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("parser recovers malformed edit_file and converts content-only edit_file to write_file", () => {
  const malformed = `<tool_call>{"name":"edit_file","arguments":{"path":"saat.html","old_str":"color: white;","new_str":"color: #39ff14;\n}</tool_call>`;
  const calls1 = extractAllToolCalls(malformed);
  assert.equal(calls1.length, 1);
  assert.equal(calls1[0].name, "edit_file");
  assert.equal(calls1[0].args.old_str, "color: white;");
  assert.match(calls1[0].args.new_str, /#39ff14/);

  const contentAlias = `<tool_call>{"name":"edit_file","arguments":{"path":"saat.html","old_str":"color: white;","content":"color: #39ff14;"}}</tool_call>`;
  const calls2 = extractAllToolCalls(contentAlias);
  assert.equal(calls2[0].name, "edit_file");
  assert.equal(calls2[0].args.new_str, "color: #39ff14;");

  const fullBody = "<!DOCTYPE html><html><body><div style=\"color:#39ff14\">12:00</div></body></html>";
  const rewriteFallback = `<tool_call>{"name":"edit_file","arguments":{"path":"saat.html","content":${JSON.stringify(fullBody)}}}</tool_call>`;
  const calls3 = extractAllToolCalls(rewriteFallback);
  assert.equal(calls3[0].name, "write_file");
  assert.equal(calls3[0].args.content, fullBody);
});

test("AgentLoop nudges small model that stops after read_file on a modify task", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "locai-edit-nudge-"));
  const filePath = path.join(dir, "saat.html");
  fs.writeFileSync(filePath, "<html><body><div style='color:#fff'>12:00</div></body></html>", "utf8");
  let call = 0;
  try {
    const agent = new AgentLoop({
      modelName: "qwen3.5:2b",
      workdir: dir,
      autoConfirm: true,
      quiet: true,
      selfReview: false,
      streamFn: async function* () {
        call += 1;
        if (call === 1) {
          yield '<tool_call>{"name":"read_file","arguments":{"path":"saat.html"}}</tool_call>';
          return;
        }
        if (call === 2) {
          yield "Rakamlar yeşil neon olacak şekilde saat.html dosyasını güncelle.";
          return;
        }
        if (call === 3) {
          yield '<tool_call>{"name":"edit_file","arguments":{"path":"saat.html","old_str":"color:#fff","new_str":"color:#39ff14"}}</tool_call>';
          return;
        }
        yield "saat.html yeşil neon olarak güncellendi.";
      },
    });
    const out = await agent.runTurn("Rakamlar yeşil neon olacak şekilde saat.html dosyasını güncelle.");
    assert.equal(out, "saat.html yeşil neon olarak güncellendi.");
    assert.match(fs.readFileSync(filePath, "utf8"), /#39ff14/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
