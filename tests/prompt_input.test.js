import test from "node:test";
import assert from "node:assert/strict";

import {
  shouldCollapsePaste,
  formatPasteToken,
  expandPastes,
  wrapInputLines,
} from "../src/ui/promptInput.js";
import { colorizeAssistantText, renderLocAiLogo, renderPanelRow, renderScannerBar, renderSessionHeader, renderUserMessageCard, stripAnsi } from "../src/ui/ansi.js";

test("shouldCollapsePaste collapses multi-line or long text but keeps short single-line inline", () => {
  assert.equal(shouldCollapsePaste("merhaba dünya"), false);
  assert.equal(shouldCollapsePaste("satır 1\nsatır 2"), true);
  assert.equal(shouldCollapsePaste("satır 1\r\nsatır 2"), true);
  assert.equal(shouldCollapsePaste("a".repeat(101)), true);
});

test("formatPasteToken formats line and char counts like OpenCode pills", () => {
  assert.equal(formatPasteToken(1, "a\nb\nc"), "[Pasted #1 ~3 lines]");
  assert.equal(formatPasteToken(2, "x".repeat(150)), "[Pasted #2 ~150 chars]");
});

test("expandPastes restores all paste pills back to full pasted content", () => {
  const pastes = new Map([
    ["[Pasted #1 ~2 lines]", "const a = 1;\nconst b = 2;"],
    ["[Pasted #2 ~3 lines]", "line1\nline2\nline3"],
  ]);
  const buf = "Şunu incele: [Pasted #1 ~2 lines] ve [Pasted #2 ~3 lines]";
  assert.equal(
    expandPastes(buf, pastes),
    "Şunu incele: const a = 1;\nconst b = 2; ve line1\nline2\nline3"
  );
});

test("wrapInputLines wraps long lines and tracks cursorRow/cursorCol", () => {
  const res = wrapInputLines("abcdefghij", 8, 9);
  assert.deepEqual(res.lines, ["abcdefgh", "ij"]);
  assert.equal(res.cursorRow, 1);
  assert.equal(res.cursorCol, 1);

  const multi = wrapInputLines("hello\nworld", 20, 8);
  assert.deepEqual(multi.lines, ["hello", "world"]);
  assert.equal(multi.cursorRow, 1);
  assert.equal(multi.cursorCol, 2);
});

test("renderPanelRow preserves exact visible width and renderLocAiLogo returns 5 rows", () => {
  const row = renderPanelRow("Build · qwen3:1.7b", 40);
  assert.equal(stripAnsi(row).length, 40);
  assert.ok(row.startsWith("┃"));

  const logo = renderLocAiLogo(80);
  assert.equal(logo.length, 5);

  const header = renderSessionHeader("Sample text in test.txt", 60);
  assert.ok(stripAnsi(header).includes("Sample text in test.txt"));

  const card = renderUserMessageCard("Create a text file and save it as test.txt.", 36);
  const cardLines = card.split("\n");
  assert.ok(cardLines.length >= 4);
  for (const line of cardLines) {
    assert.equal(stripAnsi(line).length, 36);
    assert.ok(line.startsWith("┃"));
  }

  const sample = 'test.txt dosyası oluşturuldu ve içine "Bu bir denemedir" yazıldı.';
  assert.equal(stripAnsi(colorizeAssistantText(sample)), sample);

  const f0 = stripAnsi(renderScannerBar(0, 8));
  const f3 = stripAnsi(renderScannerBar(3, 8));
  assert.equal(f0.length, 8);
  assert.equal(f3.length, 8);
  assert.notEqual(f0, f3);
});
