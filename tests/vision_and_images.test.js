import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  extractImagePathsFromText,
  formatImageToken,
  getImageMimeType,
  isImagePath,
  readImageFileAsAttachment,
} from "../src/ui/clipboardImage.js";
import { getProfileForModel, supportsVision } from "../src/llm/modelProfiles.js";
import { formatOpenAIMessages } from "../src/llm/openaiCompatClient.js";
import { compactOldMessages } from "../src/agent/context.js";
import { AgentLoop } from "../src/agent/loop.js";

test("clipboardImage helpers detect image paths and load attachments", () => {
  assert.equal(isImagePath("screenshot.png"), true);
  assert.equal(isImagePath("photo.JPEG"), true);
  assert.equal(isImagePath("notes.txt"), false);
  assert.equal(getImageMimeType("a.jpg"), "image/jpeg");
  assert.equal(getImageMimeType("a.webp"), "image/webp");
  assert.equal(formatImageToken(1, 20480), "[Image #1 ~20KB]");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "locai-img-"));
  try {
    const imgPath = path.join(tmpDir, "shot.png");
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    fs.writeFileSync(imgPath, fakePng);

    const att = readImageFileAsAttachment(`file://${imgPath}`, tmpDir);
    assert.ok(att);
    assert.equal(att.name, "shot.png");
    assert.equal(att.mimeType, "image/png");
    assert.equal(att.base64, fakePng.toString("base64"));

    const extracted = extractImagePathsFromText(`Bu ekran görüntüsünü incele: '${imgPath}'`, tmpDir);
    assert.equal(extracted.length, 1);
    assert.equal(extracted[0].name, "shot.png");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("supportsVision identifies vision-capable models vs text-only models", () => {
  assert.equal(supportsVision("evren/deepseek-v4.1-flash"), true);
  assert.equal(supportsVision("qwen3-vl:8b"), true);
  assert.equal(supportsVision("gemma3:4b"), true);
  assert.equal(supportsVision("llava:latest"), true);
  assert.equal(supportsVision("openrouter/free"), true);

  assert.equal(supportsVision("qwen3:1.7b"), false);
  assert.equal(supportsVision("qwen2.5-coder:1.5b"), false);
  assert.equal(getProfileForModel("evren/deepseek-v4.1-flash").supports_vision, true);
  assert.equal(getProfileForModel("qwen3:1.7b").supports_vision, false);
});

test("formatOpenAIMessages converts image attachments into image_url content parts", () => {
  const formatted = formatOpenAIMessages([
    { role: "system", content: "sys" },
    {
      role: "user",
      content: "Describe this",
      images: [{ mimeType: "image/png", base64: "AAAA", name: "shot.png" }],
    },
  ]);
  assert.equal(formatted[0].content, "sys");
  assert.ok(Array.isArray(formatted[1].content));
  assert.deepEqual(formatted[1].content[0], { type: "text", text: "Describe this" });
  assert.deepEqual(formatted[1].content[1], {
    type: "image_url",
    image_url: { url: "data:image/png;base64,AAAA" },
  });
});

test("compactOldMessages drops images from older turns while keeping recent images", () => {
  const msgs = [
    { role: "user", content: "old", images: [{ base64: "OLD" }] },
    { role: "assistant", content: "ok" },
    { role: "user", content: "recent", images: [{ base64: "NEW" }] },
  ];
  const compacted = compactOldMessages(msgs, 2);
  assert.equal(compacted[0].images, undefined);
  assert.deepEqual(compacted[2].images, [{ base64: "NEW" }]);
});

test("AgentLoop attaches images only when active model supports vision", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "locai-vision-loop-"));
  try {
    let seenVisionImgs = null;
    const visionAgent = new AgentLoop({
      modelName: "evren/deepseek-v4.1-flash",
      workdir: tmpDir,
      autoConfirm: true,
      quiet: true,
      streamFn: async function* ({ messages }) {
        const userMsg = messages.find((m) => m.role === "user");
        seenVisionImgs = userMsg?.images || null;
        yield "Görselde bir buton var.";
      },
    });
    await visionAgent.runTurn("Ne görüyorsun?", {
      images: [{ name: "clip.png", mimeType: "image/png", base64: "QUJD", bytes: 3 }],
    });
    assert.equal(seenVisionImgs?.length, 1);
    assert.equal(seenVisionImgs[0].base64, "QUJD");

    let seenNonVisionImgs = "unset";
    const textAgent = new AgentLoop({
      modelName: "qwen3:1.7b",
      workdir: tmpDir,
      autoConfirm: true,
      quiet: true,
      streamFn: async function* ({ messages }) {
        const userMsg = messages.find((m) => m.role === "user");
        seenNonVisionImgs = userMsg?.images;
        yield "Metin yanıtı.";
      },
    });
    await textAgent.runTurn("Ne görüyorsun?", {
      images: [{ name: "clip.png", mimeType: "image/png", base64: "QUJD", bytes: 3 }],
    });
    assert.equal(seenNonVisionImgs, undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
