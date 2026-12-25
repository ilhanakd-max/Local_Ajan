import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { ansi, padRightVisible, renderPanelRow, stripAnsi, truncateVisible } from "./ansi.js";
import {
  formatImageToken,
  readClipboardImage,
  readImageFileAsAttachment,
} from "./clipboardImage.js";

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

/**
 * Normalize line endings and decide whether pasted text should be collapsed
 * into an OpenCode-style paste pill token.
 */
export function shouldCollapsePaste(text) {
  const normalized = String(text ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return normalized.includes("\n") || normalized.length > 100;
}

export function formatPasteToken(id, text) {
  const normalized = String(text ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n").length;
  if (lines > 1) {
    return `[Pasted #${id} ~${lines} lines]`;
  }
  return `[Pasted #${id} ~${normalized.length} chars]`;
}

export function expandPastes(buffer, pastes) {
  let out = String(buffer ?? "");
  for (const [token, text] of pastes.entries()) {
    out = out.split(token).join(text);
  }
  return out;
}

function findTokenEndingAt(buffer, cursor, pastes, images = null) {
  for (const token of pastes.keys()) {
    if (cursor >= token.length && buffer.slice(cursor - token.length, cursor) === token) {
      return token;
    }
  }
  if (images) {
    for (const token of images.keys()) {
      if (cursor >= token.length && buffer.slice(cursor - token.length, cursor) === token) {
        return token;
      }
    }
  }
  return null;
}

function findTokenStartingAt(buffer, cursor, pastes, images = null) {
  for (const token of pastes.keys()) {
    if (buffer.slice(cursor, cursor + token.length) === token) {
      return token;
    }
  }
  if (images) {
    for (const token of images.keys()) {
      if (buffer.slice(cursor, cursor + token.length) === token) {
        return token;
      }
    }
  }
  return null;
}

export function wrapInputLines(text = "", maxWidth = 70, cursor = 0) {
  const s = String(text ?? "");
  const w = Math.max(8, maxWidth);
  const clampedCursor = Math.max(0, Math.min(s.length, cursor));
  const lines = [];
  let line = "";
  let cursorRow = 0;
  let cursorCol = 0;
  let cursorSet = false;

  for (let i = 0; i <= s.length; i++) {
    if (!cursorSet && i === clampedCursor) {
      cursorRow = lines.length;
      cursorCol = line.length;
      cursorSet = true;
    }
    if (i === s.length) break;
    const ch = s[i];
    if (ch === "\n") {
      lines.push(line);
      line = "";
      continue;
    }
    if (line.length >= w) {
      lines.push(line);
      line = ch;
      if (cursorSet && i === clampedCursor) {
        cursorRow = lines.length;
        cursorCol = 0;
      }
    } else {
      line += ch;
    }
  }
  lines.push(line);
  return { lines, cursorRow, cursorCol };
}

function renderBufferWithPills(buffer, pastes, images = null) {
  if (!pastes.size && (!images || !images.size)) return buffer;
  let rendered = buffer;
  for (const token of pastes.keys()) {
    if (rendered.includes(token)) {
      rendered = rendered.split(token).join(ansi.bgDark(ansi.boldCyan(token)));
    }
  }
  if (images) {
    for (const token of images.keys()) {
      if (rendered.includes(token)) {
        rendered = rendered.split(token).join(ansi.bgDark(ansi.boldYellow(token)));
      }
    }
  }
  return rendered;
}

/**
 * OpenCode-style interactive prompt input with bracketed paste support.
 * - Multi-line or long pastes collapse into `[Pasted #N ~M lines]` pills.
 * - Backspace/Delete removes whole paste pills cleanly.
 * - Supports Ctrl+P (model selector), Up/Down history, Left/Right/Home/End, Ctrl+U/Ctrl+W.
 * - Falls back to standard readline when stdin is not a TTY.
 */
export async function readPromptInput({
  headerLine,
  promptPrefix = `${ansi.accentBlue("┃")} ${ansi.boldGreen("❯")} `,
  history = [],
  onCtrlP = null,
  onShiftTab = null,
  panel = null,
} = {}) {
  if (!input.isTTY) {
    const rl = readline.createInterface({ input, output });
    try {
      if (headerLine) output.write(`\n${headerLine}\n`);
      const line = await rl.question(promptPrefix);
      return { type: "submit", value: line };
    } catch {
      return { type: "eof" };
    } finally {
      rl.close();
    }
  }

  return await new Promise((resolve) => {
    let buffer = "";
    let cursor = 0;
    let historyIdx = history.length;
    let draftBeforeHistory = "";
    let pasteSeq = 0;
    let imageSeq = 0;
    const pastes = new Map();
    const images = new Map();

    let inPaste = false;
    let pasteBuf = "";
    let chunkCarry = "";
    let prevVisualLines = 1;
    let prevCursorRow = 0;
    let prevTotalRows = 0;
    let settled = false;

    const prefixVisibleLen = stripAnsi(promptPrefix).length;

    const getVisualRows = (buf, cur) => {
      const cols = Math.max(20, output.columns || 80);
      const totalLen = prefixVisibleLen + buf.length;
      const totalRows = Math.max(1, Math.ceil(totalLen / cols));
      const curPos = prefixVisibleLen + cur;
      const curRow = Math.floor(curPos / cols);
      const curCol = curPos % cols;
      return { cols, totalRows, curRow, curCol };
    };

    const activePanel = () => (typeof panel === "function" ? panel() : panel);

    const buildPanelFrame = () => {
      const p = activePanel();
      const width = p.width || Math.max(46, (output.columns || 80) - 4);
      const leftPad = p.leftPad || "";
      const accent = p.accent || ansi.accentBlue;
      const textWidth = Math.max(12, width - 5);

      const rows = [];
      rows.push(`${leftPad}${renderPanelRow("", width, { accent })}`);

      let inputCursorRow = 1;
      let inputCursorCol = leftPad.length + 3;

      if (buffer.length === 0) {
        const ph = truncateVisible(p.placeholder || "", textWidth);
        rows.push(`${leftPad}${renderPanelRow(`  ${ansi.gray(ph)}`, width, { accent })}`);
      } else {
        const wrapped = wrapInputLines(buffer, textWidth, cursor);
        inputCursorRow = 1 + wrapped.cursorRow;
        inputCursorCol = leftPad.length + 3 + wrapped.cursorCol;
        for (const wLine of wrapped.lines) {
          rows.push(`${leftPad}${renderPanelRow(`  ${renderBufferWithPills(wLine, pastes, images)}`, width, { accent })}`);
        }
      }

      rows.push(`${leftPad}${renderPanelRow("", width, { accent })}`);
      rows.push(`${leftPad}${renderPanelRow(p.metaLine || "", width, { accent })}`);
      rows.push(`${leftPad}${renderPanelRow("", width, { accent })}`);

      const hintLeft = p.hintLeft || "";
      const hintRight = p.hintRight || "";
      const gap = Math.max(2, width - stripAnsi(hintLeft).length - stripAnsi(hintRight).length);
      rows.push(`${leftPad}${padRightVisible(truncateVisible(`${hintLeft}${" ".repeat(gap)}${hintRight}`, width), width)}`);

      if (p.footerLine) {
        const gapRows = Math.max(1, p.footerGapRows || 1);
        for (let g = 0; g < gapRows; g++) rows.push("");
        rows.push(p.footerLine);
      }

      return { rows, inputCursorRow, inputCursorCol };
    };

    const redraw = (isInitial = false) => {
      if (panel) {
        const p = activePanel();
        const { rows, inputCursorRow, inputCursorCol } = buildPanelFrame();
        if (p?.fixedDockTop) {
          const dockTop = Math.max(3, (output.rows || 24) - rows.length + 1);
          let seq = "";
          for (let i = 0; i < rows.length; i++) {
            seq += `\x1b[${dockTop + i};1H${rows[i]}`;
          }
          seq += `\x1b[${dockTop + inputCursorRow};${inputCursorCol + 1}H`;
          output.write(seq);
          prevCursorRow = inputCursorRow;
          prevTotalRows = rows.length;
          return;
        }
        if (!isInitial && prevCursorRow > 0) {
          output.write(`\x1b[${prevCursorRow}A`);
        }
        if (!isInitial) {
          output.write("\r\x1b[J");
        }
        output.write(rows.join("\n"));
        const rowsBelowCursor = rows.length - 1 - inputCursorRow;
        if (rowsBelowCursor > 0) {
          output.write(`\x1b[${rowsBelowCursor}A`);
        }
        output.write("\r");
        if (inputCursorCol > 0) {
          output.write(`\x1b[${inputCursorCol}C`);
        }
        prevCursorRow = inputCursorRow;
        prevTotalRows = rows.length;
        return;
      }

      // Move to start of current prompt block and clear downward
      if (prevVisualLines > 1) {
        output.write(`\x1b[${prevVisualLines - 1}F`);
      }
      output.write("\r\x1b[J");
      const styledBuf = renderBufferWithPills(buffer, pastes, images);
      output.write(`${promptPrefix}${styledBuf}`);

      const { totalRows, curRow, curCol } = getVisualRows(buffer, cursor);
      prevVisualLines = totalRows;

      // Move cursor to exact (curRow, curCol)
      const endRow = totalRows - 1;
      if (endRow > curRow) {
        output.write(`\x1b[${endRow - curRow}A`);
      }
      output.write("\r");
      if (curCol > 0) {
        output.write(`\x1b[${curCol}C`);
      }
    };

    const onResize = () => {
      if (settled || !panel) return;
      const p = activePanel();
      if (typeof p?.onResize === "function") {
        p.onResize();
        prevCursorRow = 0;
        redraw(true);
      } else {
        redraw(false);
      }
    };

    const cleanup = () => {
      if (settled) return;
      settled = true;
      input.off("data", onData);
      output.off("resize", onResize);
      output.write("\x1b[?2004l");
      if (input.isTTY) {
        try {
          input.setRawMode(false);
        } catch {
          // ignore if stream already closed
        }
        input.pause();
      }
    };

    const finish = (result) => {
      cleanup();
      resolve(result);
    };

    const insertText = (txt) => {
      buffer = buffer.slice(0, cursor) + txt + buffer.slice(cursor);
      cursor += txt.length;
    };

    const attachImage = (img) => {
      if (!img) return false;
      imageSeq += 1;
      const token = formatImageToken(imageSeq, img.bytes);
      images.set(token, img);
      insertText(`${token} `);
      return true;
    };

    const commitPaste = (rawText) => {
      const normalized = rawText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      if (!normalized) {
        const clipImg = readClipboardImage();
        if (clipImg) attachImage(clipImg);
        return;
      }
      const trimmed = normalized.trim();
      if (!trimmed.includes("\n")) {
        const fileImg = readImageFileAsAttachment(trimmed);
        if (fileImg) {
          attachImage(fileImg);
          return;
        }
      }
      if (shouldCollapsePaste(normalized)) {
        pasteSeq += 1;
        const token = formatPasteToken(pasteSeq, normalized);
        pastes.set(token, normalized);
        insertText(token);
      } else {
        insertText(normalized);
      }
    };

    const handleKeySequence = (seq) => {
      if (/^\x1b\[(?:<\d+;\d+;\d+[Mm]|M[\s\S]{0,3})$/.test(seq)) {
        return;
      }
      if (seq === "\x03") {
        // Ctrl+C
        if (buffer.length > 0) {
          buffer = "";
          cursor = 0;
          pastes.clear();
          images.clear();
          redraw();
          return;
        }
        if (!activePanel()?.fixedDockTop) output.write("\n");
        finish({ type: "eof" });
        return;
      }

      if (seq === "\x04") {
        // Ctrl+D on empty line -> exit
        if (buffer.length === 0) {
          if (!activePanel()?.fixedDockTop) output.write("\n");
          finish({ type: "eof" });
          return;
        }
        return;
      }

      if (seq === "\x10") {
        // Ctrl+P -> model selector
        if (onCtrlP) {
          if (!activePanel()?.fixedDockTop) {
            if (panel && prevTotalRows > prevCursorRow + 1) {
              output.write(`\x1b[${prevTotalRows - 1 - prevCursorRow}B`);
            }
            output.write("\n");
          }
          finish({ type: "ctrl_p" });
        }
        return;
      }

      if (seq === "\x1b[Z") {
        // Shift+Tab -> mode toggle
        if (onShiftTab) {
          if (!activePanel()?.fixedDockTop) {
            if (panel && prevTotalRows > prevCursorRow + 1) {
              output.write(`\x1b[${prevTotalRows - 1 - prevCursorRow}B`);
            }
            output.write("\n");
          }
          finish({ type: "shift_tab" });
        }
        return;
      }

      if (seq === "\x16") {
        // Ctrl+V -> try pasting clipboard image
        const clipImg = readClipboardImage();
        if (clipImg && attachImage(clipImg)) {
          redraw();
        }
        return;
      }

      if (seq === "\r" || seq === "\n") {
        // Submit
        if (!activePanel()?.fixedDockTop) {
          if (panel && prevTotalRows > prevCursorRow + 1) {
            output.write(`\x1b[${prevTotalRows - 1 - prevCursorRow}B`);
          }
          output.write("\n");
        }
        const attachedImages = [];
        let cleanedBuf = buffer;
        for (const [token, img] of images.entries()) {
          if (cleanedBuf.includes(token)) {
            attachedImages.push(img);
            cleanedBuf = cleanedBuf.split(token).join("").replace(/\s{2,}/g, " ");
          }
        }
        const expanded = expandPastes(cleanedBuf, pastes).trim();
        finish({ type: "submit", value: expanded, images: attachedImages });
        return;
      }

      if (seq === "\x1b\r" || seq === "\x1b\n" || seq === "\x1b[13;2u") {
        // Alt+Enter / Shift+Enter -> insert newline as a paste-safe line break
        insertText("\n");
        redraw();
        return;
      }

      if (seq === "\x7f" || seq === "\b") {
        // Backspace
        if (cursor === 0) return;
        const token = findTokenEndingAt(buffer, cursor, pastes, images);
        if (token) {
          buffer = buffer.slice(0, cursor - token.length) + buffer.slice(cursor);
          cursor -= token.length;
          if (!buffer.includes(token)) {
            pastes.delete(token);
            images.delete(token);
          }
        } else {
          buffer = buffer.slice(0, cursor - 1) + buffer.slice(cursor);
          cursor -= 1;
        }
        redraw();
        return;
      }

      if (seq === "\x1b[3~") {
        // Delete
        if (cursor >= buffer.length) return;
        const token = findTokenStartingAt(buffer, cursor, pastes, images);
        if (token) {
          buffer = buffer.slice(0, cursor) + buffer.slice(cursor + token.length);
          if (!buffer.includes(token)) {
            pastes.delete(token);
            images.delete(token);
          }
        } else {
          buffer = buffer.slice(0, cursor) + buffer.slice(cursor + 1);
        }
        redraw();
        return;
      }

      if (seq === "\x1b[D") {
        // Left
        if (cursor > 0) {
          const token = findTokenEndingAt(buffer, cursor, pastes, images);
          cursor -= token ? token.length : 1;
          redraw();
        }
        return;
      }

      if (seq === "\x1b[C") {
        // Right
        if (cursor < buffer.length) {
          const token = findTokenStartingAt(buffer, cursor, pastes, images);
          cursor += token ? token.length : 1;
          redraw();
        }
        return;
      }

      if (seq === "\x01" || seq === "\x1b[H" || seq === "\x1b[1~") {
        // Home / Ctrl+A
        cursor = 0;
        redraw();
        return;
      }

      if (seq === "\x05" || seq === "\x1b[F" || seq === "\x1b[4~") {
        // End / Ctrl+E
        cursor = buffer.length;
        redraw();
        return;
      }

      if (seq === "\x15") {
        // Ctrl+U: clear to start
        buffer = buffer.slice(cursor);
        cursor = 0;
        redraw();
        return;
      }

      if (seq === "\x17") {
        // Ctrl+W: delete previous word
        if (cursor === 0) return;
        const before = buffer.slice(0, cursor).replace(/\s+$/, "");
        const lastSpace = before.lastIndexOf(" ");
        const nextCursor = lastSpace === -1 ? 0 : lastSpace + 1;
        buffer = buffer.slice(0, nextCursor) + buffer.slice(cursor);
        cursor = nextCursor;
        redraw();
        return;
      }

      if (seq === "\x1b[A") {
        // Up arrow: history previous
        if (!history.length || historyIdx <= 0) return;
        if (historyIdx === history.length) draftBeforeHistory = buffer;
        historyIdx -= 1;
        buffer = history[historyIdx];
        cursor = buffer.length;
        pastes.clear();
        redraw();
        return;
      }

      if (seq === "\x1b[B") {
        // Down arrow: history next
        if (historyIdx >= history.length) return;
        historyIdx += 1;
        buffer = historyIdx === history.length ? draftBeforeHistory : history[historyIdx];
        cursor = buffer.length;
        pastes.clear();
        redraw();
        return;
      }

      // Ignore other ANSI escape sequences
      if (seq.startsWith("\x1b")) return;

      // Normal printable text
      insertText(seq);
      redraw();
    };

    const processInputString = (raw) => {
      let data = chunkCarry + raw;
      chunkCarry = "";

      while (data.length > 0 && !settled) {
        if (inPaste) {
          const endIdx = data.indexOf(PASTE_END);
          if (endIdx !== -1) {
            pasteBuf += data.slice(0, endIdx);
            commitPaste(pasteBuf);
            pasteBuf = "";
            inPaste = false;
            data = data.slice(endIdx + PASTE_END.length);
            redraw();
            continue;
          }
          // Check if data ends with a partial PASTE_END prefix
          let partialLen = 0;
          for (let k = Math.min(PASTE_END.length - 1, data.length); k >= 1; k--) {
            if (PASTE_END.startsWith(data.slice(-k))) {
              partialLen = k;
              break;
            }
          }
          if (partialLen > 0) {
            pasteBuf += data.slice(0, -partialLen);
            chunkCarry = data.slice(-partialLen);
          } else {
            pasteBuf += data;
          }
          break;
        }

        const startIdx = data.indexOf(PASTE_START);
        if (startIdx !== -1) {
          if (startIdx > 0) {
            processNonPasteChars(data.slice(0, startIdx));
          }
          inPaste = true;
          pasteBuf = "";
          data = data.slice(startIdx + PASTE_START.length);
          continue;
        }

        // Check for partial PASTE_START at end of chunk
        let partialStart = 0;
        for (let k = Math.min(PASTE_START.length - 1, data.length); k >= 1; k--) {
          if (PASTE_START.startsWith(data.slice(-k))) {
            partialStart = k;
            break;
          }
        }
        if (partialStart > 0) {
          processNonPasteChars(data.slice(0, -partialStart));
          chunkCarry = data.slice(-partialStart);
          break;
        }

        processNonPasteChars(data);
        break;
      }
    };

    const processNonPasteChars = (str) => {
      let i = 0;
      while (i < str.length && !settled) {
        if (str[i] === "\x1b") {
          // Match common CSI or Alt+Enter sequences
          const rest = str.slice(i);
          const csiMatch = rest.match(/^\x1b\[[0-9;]*[A-Za-z~]/);
          if (csiMatch) {
            handleKeySequence(csiMatch[0]);
            i += csiMatch[0].length;
            continue;
          }
          if (rest.length >= 2 && (rest[1] === "\r" || rest[1] === "\n")) {
            handleKeySequence(rest.slice(0, 2));
            i += 2;
            continue;
          }
          handleKeySequence("\x1b");
          i += 1;
          continue;
        }
        handleKeySequence(str[i]);
        i += 1;
      }
    };

    const onData = (buf) => {
      const str = typeof buf === "string" ? buf : buf.toString("utf8");
      processInputString(str);
    };

    if (panel) {
      redraw(true);
    } else {
      if (headerLine) output.write(`\n${headerLine}\n`);
      output.write(promptPrefix);
    }
    output.write("\x1b[?2004h");
    input.setEncoding("utf8");
    input.setRawMode(true);
    input.resume();
    input.on("data", onData);
    if (panel) output.on("resize", onResize);
  });
}
