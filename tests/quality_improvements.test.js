import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { getProfileForModel } from "../src/llm/modelProfiles.js";
import { verifyWrittenFile } from "../src/agent/autoVerify.js";
import { AgentLoop } from "../src/agent/loop.js";
import { chatStreamOllama } from "../src/llm/ollamaClient.js";

test("getProfileForModel recognizes gemma-4-E2B with 16K ctx, constrained_recovery, and vision", () => {
  const p = getProfileForModel("hf.co/turintech/gemma-4-E2B-it-Artemis-GGUF:gemma-4-E2B-it-Artemis-Q3_K_L.gguf");
  assert.equal(p.num_ctx, 16384);
  assert.equal(p.constrained_recovery, true);
  assert.equal(p.supports_vision, true);
  assert.equal(p.keep_alive, "30m");
});

test("verifyWrittenFile validates HTML inline scripts, styles, and closing tags", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "locai-html-"));
  try {
    const okPath = path.join(tmpDir, "ok.html");
    fs.writeFileSync(okPath, "<!DOCTYPE html><html><head><style>body{color:#fff;}</style></head><body><script>const x = 1;</script></body></html>", "utf8");
    assert.equal(verifyWrittenFile("ok.html", tmpDir), "Syntax check: OK (.html).");

    const badJsPath = path.join(tmpDir, "badjs.html");
    fs.writeFileSync(badJsPath, "<html><body><script>const x = ;</script></body></html>", "utf8");
    const badJsRes = verifyWrittenFile("badjs.html", tmpDir);
    assert.match(badJsRes, /Syntax check FAILED \(\.html\)/);
    assert.match(badJsRes, /Inline <script> JS error/);

    const badCssPath = path.join(tmpDir, "badcss.html");
    fs.writeFileSync(badCssPath, "<html><head><style>body { color: red;</style></head></html>", "utf8");
    const badCssRes = verifyWrittenFile("badcss.html", tmpDir);
    assert.match(badCssRes, /Syntax check FAILED/);
    assert.match(badCssRes, /Unbalanced CSS braces/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("AgentLoop selfReview triggers once after write_file on HTML and attaches visual screenshot", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "locai-sr-"));
  let turn = 0;
  let reviewUserMsg = null;

  try {
    const agent = new AgentLoop({
      modelName: "gemma-4-E2B",
      workdir: tmpDir,
      autoConfirm: true,
      quiet: true,
      selfReview: true,
      visualVerify: true,
      visualCaptureFn: () => ({
        name: "index.html.preview.png",
        mimeType: "image/png",
        base64: "RkFLRV9QTkc=",
        bytes: 8,
      }),
      streamFn: async function* ({ messages }) {
        turn += 1;
        if (turn === 1) {
          yield '<tool_call>{"name":"write_file","arguments":{"path":"index.html","content":"<html><body><script>const deg = 90;</script></body></html>"}}</tool_call>';
          return;
        }
        if (turn === 2) {
          yield "index.html oluşturuldu.";
          return;
        }
        if (turn === 3) {
          reviewUserMsg = messages[messages.length - 1];
          yield '<tool_call>{"name":"edit_file","arguments":{"path":"index.html","old_str":"const deg = 90;","new_str":"const deg = 0;"}}</tool_call>';
          return;
        }
        yield "Saat açısı düzeltildi.";
      },
    });

    const out = await agent.runTurn("Saat yap");
    assert.equal(out, "Saat açısı düzeltildi.");
    assert.ok(reviewUserMsg);
    assert.match(reviewUserMsg.content, /ÖZ-DENETİM/);
    assert.equal(reviewUserMsg.images?.length, 1);
    assert.equal(reviewUserMsg.images[0].base64, "RkFLRV9QTkc=");
    assert.ok(fs.readFileSync(path.join(tmpDir, "index.html"), "utf8").includes("const deg = 0;"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("chatStreamOllama strips images and retries once if model rejects image input", async () => {
  let reqCount = 0;
  let secondHadImages = true;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    reqCount += 1;
    if (reqCount === 1) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "this model does not support images / mmproj missing" }));
      return;
    }
    secondHadImages = body.messages.some((m) => Array.isArray(m.images) && m.images.length > 0);
    res.writeHead(200, { "Content-Type": "application/x-ndjson" });
    res.end(JSON.stringify({ message: { content: "ok" } }) + "\n");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const host = `http://127.0.0.1:${server.address().port}`;

  try {
    let out = "";
    for await (const ch of chatStreamOllama({
      model: "gemma-4-E2B",
      messages: [{ role: "user", content: "hi", images: ["QUJD"] }],
      host,
    })) {
      out += ch;
    }
    assert.equal(reqCount, 2);
    assert.equal(secondHadImages, false);
    assert.equal(out, "ok");
  } finally {
    server.close();
  }
});
