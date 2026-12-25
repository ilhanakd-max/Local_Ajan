import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { LocAiTui, formatHeaderRows, formatSidebarRows, formatStatusLine } from "../src/ui/tui.js";
import { applyToggleKey } from "../src/ui/selector.js";
import { filterThinkingStream } from "../src/agent/thinking.js";
import { stripAnsi } from "../src/ui/ansi.js";
import { AgentLoop } from "../src/agent/loop.js";

test("formatHeaderRows produces 2 rows of exact visible width with title, token percentage, and LocAi badge", () => {
  const [row1, row2] = formatHeaderRows(
    { title: "Analog clock with digital time", usedTokens: 6600, maxCtx: 16384, version: "0.6.0-js" },
    64
  );
  assert.equal(stripAnsi(row1).length, 64);
  assert.equal(stripAnsi(row2).length, 64);
  assert.match(stripAnsi(row1), /Analog clock/);
  assert.match(stripAnsi(row1), /6\.6K \(40%\)/);
  assert.match(stripAnsi(row1), /LocAi/);
});

test("formatStatusLine clips long left status labels without exceeding cols while preserving rightText", () => {
  const line = formatStatusLine(
    "  ■■■··  düşünüyor... çok uzun bir durum mesajı burada yer alıyor",
    "ctrl+p komutlar",
    50
  );
  assert.ok(stripAnsi(line).length <= 50);
  assert.match(stripAnsi(line), /ctrl\+p komutlar$/);
});

test("LocAiTui manages alt-screen, scroll region, header/status DECSC/DECRC, and clean leave", () => {
  const writes = [];
  const rawCalls = [];
  const mockIn = {
    isTTY: true,
    isRaw: false,
    setRawMode: (v) => rawCalls.push(v),
    resume: () => {},
    pause: () => {},
    on: () => {},
    removeListener: () => {},
  };
  const mockOut = {
    isTTY: true,
    columns: 80,
    rows: 24,
    write: (chunk) => writes.push(chunk),
    on: () => {},
    removeListener: () => {},
  };
  const tui = new LocAiTui({ input: mockIn, output: mockOut });
  tui.enter();
  assert.equal(tui.active, true);
  assert.ok(writes.join("").includes("\x1b[?1049h\x1b[?1007l"));

  tui.startBusyInputGuard();
  tui.stopBusyInputGuard();
  assert.deepEqual(rawCalls, [true, false]);

  tui.enterChatMode(
    { title: "Test Oturumu", usedTokens: 1200, maxCtx: 8192, version: "0.6.0-js" },
    { metaLine: "Build · qwen3:1.7b", statusLeft: "~/proj", statusRight: "ctrl+p komutlar" }
  );
  assert.equal(tui.chatMode, true);
  const all = writes.join("");
  assert.ok(all.includes("\x1b[3;18r"));
  assert.ok(all.includes("\x1b7"));
  assert.ok(all.includes("\x1b8"));

  writes.length = 0;
  tui.updateLiveStatus({
    active: true,
    bar: "■■■",
    label: "düşünüyor...",
    info: "Öz-denetim yapılıyor",
    rightText: "ctrl+p komutlar",
  });
  const live = writes.join("");
  assert.ok(live.includes("\x1b7"));
  assert.ok(live.includes("\x1b[20;1H")); // dockTop (19) + 1
  assert.ok(live.includes("Öz-denetim yapılıyor"));
  assert.ok(live.includes("\x1b[24;1H")); // bottom status row
  assert.ok(live.includes("\x1b8"));

  tui.leave();
  assert.equal(tui.active, false);
  assert.equal(tui.chatMode, false);
  assert.ok(writes.join("").includes("\x1b[?1007h\x1b[r\x1b[?25h\x1b[?1049l"));
});

test("AgentLoop invokes onStatus callback during streaming without breaking runTurn output", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "locai-tui-status-"));
  const events = [];
  try {
    const agent = new AgentLoop({
      modelName: "qwen3:1.7b",
      workdir: tmpDir,
      autoConfirm: true,
      quiet: false,
      selfReview: false,
      onStatus: (ev) => events.push(ev),
      streamFn: async function* () {
        yield "Merhaba!";
      },
    });
    const out = await agent.runTurn("Selam");
    assert.equal(out, "Merhaba!");
    assert.ok(events.some((e) => e.active === true && typeof e.label === "string"));
    assert.ok(events.some((e) => e.active === false));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("applyToggleKey toggles mode items on Left/Right arrows and ignores unrelated keys", () => {
  const dirs = [];
  const item = { value: "__SELFREVIEW__", onToggle: (dir) => dirs.push(dir) };
  assert.equal(applyToggleKey(item, "\x1b[D"), true);
  assert.equal(applyToggleKey(item, "\x1bOD"), true);
  assert.equal(applyToggleKey(item, "\x1b[C"), true);
  assert.equal(applyToggleKey(item, "\x1bOC"), true);
  assert.equal(applyToggleKey(item, "a"), false);
  assert.equal(applyToggleKey({ value: "__HELP__" }, "\x1b[C"), false);
  assert.deepEqual(dirs, [-1, -1, 1, 1]);
});

test("LocAiTui enables responsive right sidebar on wide/fullscreen terminals without erasing it", () => {
  const narrow = new LocAiTui({ output: { isTTY: true, columns: 80, rows: 24 } }).getLayout();
  assert.equal(narrow.showSidebar, false);

  const writes = [];
  const wideOut = {
    isTTY: true,
    columns: 140,
    rows: 30,
    write: (chunk) => writes.push(chunk),
    on: () => {},
    removeListener: () => {},
  };
  const tui = new LocAiTui({ input: {}, output: wideOut });
  const layout = tui.getLayout();
  assert.equal(layout.showSidebar, true);
  assert.equal(layout.mainWidth + layout.sidebarWidth + 2, 140);

  const sbRows = formatSidebarRows(
    {
      title: "Digital clock UI for saat.html",
      usedTokens: 9767,
      maxCtx: 32768,
      modelName: "evren/deepseek-v4.1-flash",
      modeLabel: "Standart",
      selfReview: true,
      autoRollover: true,
      workdir: "~/PROJELER/test3",
    },
    layout.sidebarWidth,
    29
  );
  assert.equal(sbRows.length, 29);
  for (const r of sbRows) {
    assert.equal(stripAnsi(r).length, layout.sidebarWidth);
  }
  const plainSb = sbRows.map(stripAnsi).join("\n");
  assert.match(plainSb, /Digital clock UI/);
  assert.match(plainSb, /Context/);
  assert.match(plainSb, /9,767 tokens/);
  assert.match(plainSb, /30% used/);
  assert.match(plainSb, /Durum/);
  assert.match(plainSb, /~\/PROJELER\/test3/);

  tui.enter();
  writes.length = 0;
  tui.enterChatMode(
    { title: "Test", usedTokens: 100, maxCtx: 4096 },
    { metaLine: "Build · qwen3:1.7b", statusLeft: "~/proj", statusRight: "ctrl+p komutlar" },
    { title: "Test", workdir: "~/PROJELER/test3" }
  );
  const frame = writes.join("");
  assert.ok(frame.includes(`;${layout.sidebarCol}H`), "sidebar must be rendered at sidebarCol");
  assert.ok(!frame.includes(`\x1b[${layout.dockTop};1H\x1b[K`), "dock must not emit \\x1b[K when sidebar is visible");
});

test("LocAiTui clears old dock rows on resize/maximize so no duplicate thinking box remains", () => {
  const writes = [];
  let onResizeCb = null;
  const out = {
    isTTY: true,
    columns: 80,
    rows: 24,
    write: (chunk) => writes.push(chunk),
    on: (ev, cb) => {
      if (ev === "resize") onResizeCb = cb;
    },
    removeListener: () => {},
  };
  const tui = new LocAiTui({ input: {}, output: out });
  tui.enter();
  tui.attachResize();
  tui.enterChatMode(
    { title: "Clock", usedTokens: 100, maxCtx: 4096 },
    { metaLine: "Build · qwen", statusLeft: "~/proj", statusRight: "ctrl+p komutlar" },
    { title: "Clock", workdir: "~/proj" }
  );
  tui.updateLiveStatus({ active: true, info: "düşünüyor... (3.4s)" });

  writes.length = 0;
  out.columns = 140;
  out.rows = 36;
  onResizeCb();

  const resized = writes.join("");
  // Old 80x24 dock rows (19..24) must be explicitly wiped
  for (let r = 19; r <= 24; r++) {
    assert.ok(resized.includes(`\x1b[${r};1H\x1b[K`), `expected old dock row ${r} to be cleared`);
  }
  assert.ok(resized.includes("\x1b[3;30r"), "expected new scroll region 3..30");
  assert.ok(resized.includes("\x1b[31;1H"), "expected new dock starting at row 31");
  assert.ok(resized.includes("\x1b[3;1H"), "expected cursor parked at tracked row, not (1,1)");
});

test("filterThinkingStream streams thought chunks to onThought and resize tracks cursorRow", async () => {
  const thoughts = [];
  let visible = "";
  async function* src() {
    yield "Ön <thi";
    yield "nk>düşünü";
    yield "yorum</think> Son";
  }
  for await (const ch of filterThinkingStream(src(), { onThought: (t) => thoughts.push(t) })) {
    visible += ch;
  }
  assert.equal(thoughts.join(""), "düşünüyorum");
  assert.equal(visible, "Ön  Son");

  const writes = [];
  let onResizeCb = null;
  const out = {
    isTTY: true,
    columns: 80,
    rows: 24,
    write: (chunk) => writes.push(chunk),
    on: (ev, cb) => { if (ev === "resize") onResizeCb = cb; },
    removeListener: () => {},
  };
  const tui = new LocAiTui({ input: {}, output: out });
  tui.enter();
  tui.attachResize();
  tui.enterChatMode({ title: "A" }, { metaLine: "B" }, { title: "A" });
  tui.advanceCursor(6);
  writes.length = 0;
  out.columns = 140;
  out.rows = 36;
  onResizeCb();
  assert.ok(writes.join("").endsWith("\x1b[9;1H"), "cursor must stay right below card at row 9");
  tui.leave();
});

test("LocAiTui auto-tracks external output newlines and restores output.write on leave", () => {
  const writes = [];
  const origWrite = (chunk) => writes.push(chunk);
  const out = {
    isTTY: true,
    columns: 140,
    rows: 36,
    write: origWrite,
    on: () => {},
    removeListener: () => {},
  };
  const tui = new LocAiTui({ input: {}, output: out });
  tui.enter();
  assert.notEqual(out.write, origWrite);

  tui.enterChatMode({ title: "A" }, { metaLine: "B" }, { title: "A" });
  out.write("line1\nline2\nline3\n");
  assert.equal(tui._cursorRow, 6);

  tui.setPromptActive(true);
  out.write("prompt\nline\n");
  assert.equal(tui._cursorRow, 6, "prompt redraws must not advance scroll cursor");
  tui.setPromptActive(false);

  tui.leave();
  assert.equal(out.write, origWrite);
});
