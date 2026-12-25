import { ansi, padRightVisible, renderPanelRow, stripAnsi, truncateVisible } from "./ansi.js";

export function formatHeaderRows(
  { title = "Yeni Oturum", usedTokens = 0, maxCtx = 4096, version = "" } = {},
  cols = 80
) {
  const w = Math.max(44, cols);
  const cleanTitle = String(title || "Yeni Oturum").replace(/\s+/g, " ").trim();
  const pct = Math.min(100, Math.round((Math.max(0, usedTokens) / Math.max(1, maxCtx)) * 100));
  const tokStr = `${(Math.max(0, usedTokens) / 1000).toFixed(1)}K (${pct}%)`;
  const rightRaw = `${ansi.gray(tokStr)}  ${ansi.accentBlue("LocAi")}${version ? ` ${ansi.gray(version)}` : ""} `;
  const rightLen = stripAnsi(rightRaw).length;
  const maxLeft = Math.max(10, w - rightLen - 4);
  const clippedTitle = cleanTitle.length > maxLeft ? `${cleanTitle.slice(0, maxLeft - 1)}…` : cleanTitle;
  const leftRaw = ` ${ansi.boldWhite(clippedTitle)} ${ansi.gray("+")}`;
  const gap = Math.max(1, w - stripAnsi(leftRaw).length - rightLen);
  const row1Content = `${leftRaw}${" ".repeat(gap)}${rightRaw}`;
  const row1 = process.stdout.isTTY && !process.env.NO_COLOR
    ? `\x1b[48;5;235m${padRightVisible(truncateVisible(row1Content, w), w).replace(/\x1b\[0m/g, "\x1b[0m\x1b[48;5;235m")}\x1b[0m`
    : padRightVisible(truncateVisible(row1Content, w), w);
  const row2 = ansi.gray("─".repeat(w));
  return [row1, row2];
}

export function formatStatusLine(leftText = "", rightText = "", cols = 80) {
  const w = Math.max(40, cols - 2);
  const right = String(rightText ?? "");
  const rightLen = stripAnsi(right).length;
  const maxLeft = Math.max(8, w - rightLen - 2);
  const left = truncateVisible(String(leftText ?? ""), maxLeft);
  const leftLen = stripAnsi(left).length;
  const gap = Math.max(1, w - leftLen - rightLen);
  return `${left}${" ".repeat(gap)}${right}`;
}

export function formatSidebarRows(state = {}, sidebarWidth = 30, totalRows = 22) {
  const w = Math.max(18, sidebarWidth);
  const inner = Math.max(10, w - 3);
  const count = Math.max(6, totalRows);
  const useBg = process.stdout.isTTY && !process.env.NO_COLOR;
  const paintRow = (text = "") => {
    const clipped = truncateVisible(String(text ?? ""), inner);
    const body = `  ${padRightVisible(clipped, inner)} `;
    if (!useBg) return body;
    return `\x1b[48;5;234m${body.replace(/\x1b\[0m/g, "\x1b[0m\x1b[48;5;234m")}\x1b[0m`;
  };

  const title = String(state.title || "Yeni Oturum").replace(/\s+/g, " ").trim();
  const usedTokens = Math.max(0, Number(state.usedTokens || 0));
  const maxCtx = Math.max(1, Number(state.maxCtx || 4096));
  const pct = Math.min(100, Math.round((usedTokens / maxCtx) * 100));
  const rawModel = String(state.modelName || "").replace(/^hf\.co\/[^/]+\//i, "");
  const [mBase, mTag] = rawModel.split(":");
  const modelShort = mTag && mTag.length <= 10 && !/\.gguf$/i.test(mTag) ? `${mBase}:${mTag}` : mBase;

  const top = [
    "",
    ansi.boldWhite(title),
    "",
    ansi.boldWhite("Context"),
    ansi.gray(`${usedTokens.toLocaleString("en-US")} tokens`),
    ansi.gray(`${pct}% used`),
    "",
    ansi.boldWhite("Durum"),
    `${ansi.green("•")} ${ansi.white(modelShort || "model")}`,
    `${ansi.green("•")} ${ansi.gray(`Mod: ${state.modeLabel || "Standart"}`)}`,
    `${ansi.green("•")} ${ansi.gray(`Plan: ${state.planMode === false ? "Kapalı" : "Açık"}`)}`,
    `${ansi.green("•")} ${ansi.gray(`Öz-denetim: ${state.selfReview ? "Açık" : "Kapalı"}`)}`,
    `${ansi.green("•")} ${ansi.gray(`Rollover: ${state.autoRollover ? "Açık" : "Kapalı"}`)}`,
  ];

  if (state.workerModel) {
    top.push(`${ansi.yellow("•")} ${ansi.gray(`İşçi: ${state.workerModel}`)}`);
  }

  const files = Array.isArray(state.modifiedFiles) ? state.modifiedFiles.slice(-4) : [];
  if (files.length) {
    top.push("", ansi.boldWhite("Dosyalar"));
    for (const f of files) {
      top.push(`${ansi.accentBlue("•")} ${ansi.gray(String(f))}`);
    }
  }

  const bottomText = state.workdir ? ansi.gray(String(state.workdir)) : "";
  const contentTop = top.slice(0, Math.max(1, count - 1));
  const padCount = Math.max(0, count - 1 - contentTop.length);
  const rows = [];
  for (const line of contentTop) rows.push(paintRow(line));
  for (let i = 0; i < padCount; i++) rows.push(paintRow(""));
  rows.push(paintRow(bottomText));
  return rows;
}

export class LocAiTui {
  constructor({ input = process.stdin, output = process.stdout } = {}) {
    this.input = input;
    this.output = output;
    this.active = false;
    this.chatMode = false;
    this.headerState = {};
    this.dockState = {};
    this.sidebarState = {};
    this.resizeHandler = null;
    this._busyGuardListener = null;
    this._busyPrevRaw = false;
    this._lastInfo = "";
    this._liveTick = 0;
    this._lastDockTop = 0;
    this._lastRows = 0;
    this._lastMainWidth = 0;
    this._cursorRow = 3;
    this._internalWrite = false;
    this._promptActive = false;
    this._origWrite = null;
    this._rawWriteFn = null;
    this._sidebarTimer = null;
  }

  _writeRaw(seq) {
    if (!this.output) return;
    const prev = this._internalWrite;
    this._internalWrite = true;
    try {
      (this._origWrite || this.output.write).call(this.output, seq);
    } finally {
      this._internalWrite = prev;
    }
  }

  setPromptActive(flag) {
    this._promptActive = Boolean(flag);
  }

  getLayout() {
    const cols = Math.max(44, this.output?.columns || 80);
    const rows = Math.max(14, this.output?.rows || 24);
    const headerRows = 2;
    const dockRows = 6;
    const scrollTop = 3;
    const scrollBottom = Math.max(4, rows - dockRows);
    const dockTop = scrollBottom + 1;
    const showSidebar = cols >= 108;
    const sidebarWidth = showSidebar ? Math.min(34, Math.max(26, Math.floor(cols * 0.24))) : 0;
    const mainWidth = showSidebar ? cols - sidebarWidth - 2 : Math.max(44, cols - 2);
    const sidebarCol = showSidebar ? mainWidth + 3 : 0;
    return {
      cols,
      rows,
      headerRows,
      dockRows,
      scrollTop,
      scrollBottom,
      dockTop,
      showSidebar,
      sidebarWidth,
      mainWidth,
      sidebarCol,
    };
  }

  enter() {
    if (!this.output?.isTTY || this.active) return;
    if (!this._origWrite && typeof this.output.write === "function") {
      this._rawWriteFn = this.output.write;
      this._origWrite = this._rawWriteFn.bind(this.output);
      this.output.write = (chunk, encoding, cb) => {
        if (this.chatMode && !this._internalWrite && !this._promptActive) {
          const text = typeof chunk === "string" ? chunk : chunk?.toString?.("utf8") || "";
          const nl = (text.match(/\n/g) || []).length;
          if (nl > 0) {
            const { scrollTop, scrollBottom, showSidebar } = this.getLayout();
            const cur = this._cursorRow || scrollTop;
            const willScroll = cur + nl > scrollBottom;
            this._cursorRow = Math.min(scrollBottom, Math.max(scrollTop, cur + nl));
            if (willScroll && showSidebar && !this._sidebarTimer) {
              this._sidebarTimer = setTimeout(() => {
                this._sidebarTimer = null;
                if (this.active && this.chatMode) this.renderSidebar();
              }, 16);
              this._sidebarTimer.unref?.();
            }
          }
        }
        return this._origWrite(chunk, encoding, cb);
      };
    }
    this._writeRaw("\x1b[?1049h\x1b[?1007l\x1b[2J\x1b[H");
    this.active = true;
  }

  leave() {
    if (!this.active) return;
    this.stopBusyInputGuard();
    if (this._sidebarTimer) {
      clearTimeout(this._sidebarTimer);
      this._sidebarTimer = null;
    }
    if (this.resizeHandler && this.output?.removeListener) {
      this.output.removeListener("resize", this.resizeHandler);
      this.resizeHandler = null;
    }
    this._writeRaw("\x1b[?1007h\x1b[r\x1b[?25h\x1b[?1049l");
    if (this._rawWriteFn) {
      this.output.write = this._rawWriteFn;
      this._rawWriteFn = null;
      this._origWrite = null;
    }
    this.active = false;
    this.chatMode = false;
  }

  startBusyInputGuard(onInterrupt = null) {
    if (!this.active || !this.input?.isTTY || this._busyGuardListener) return;
    this._busyPrevRaw = Boolean(this.input.isRaw);
    try {
      this.input.setRawMode?.(true);
    } catch {
      // ignore
    }
    this.input.resume?.();
    this._writeRaw("\x1b[?25l");
    this._busyGuardListener = (buf) => {
      const s = buf.toString("utf8");
      if (s.includes("\x03") || s === "\x1b") {
        if (typeof onInterrupt === "function") {
          onInterrupt();
        } else {
          this.leave();
          process.exit(130);
        }
      }
    };
    this.input.on("data", this._busyGuardListener);
  }

  stopBusyInputGuard() {
    if (!this._busyGuardListener) return;
    this.input?.removeListener?.("data", this._busyGuardListener);
    this._busyGuardListener = null;
    try {
      this.input?.setRawMode?.(Boolean(this._busyPrevRaw));
    } catch {
      // ignore
    }
    this._writeRaw("\x1b[?25h");
    this.input?.pause?.();
  }

  renderSidebar(state = null) {
    if (state) this.sidebarState = { ...this.sidebarState, ...state };
    if (!this.active || !this.chatMode || !this.output?.isTTY) return;
    const { showSidebar, sidebarWidth, sidebarCol, rows } = this.getLayout();
    if (!showSidebar) return;
    const lines = formatSidebarRows(this.sidebarState, sidebarWidth, rows - 1);
    let seq = "\x1b7";
    for (let i = 0; i < lines.length; i++) {
      seq += `\x1b[${2 + i};${sidebarCol}H${lines[i]}`;
    }
    seq += "\x1b8";
    this._writeRaw(seq);
  }

  renderHeaderBar(opts = {}) {
    this.headerState = { ...this.headerState, ...opts };
    if (!this.active || !this.output?.isTTY) return;
    const { cols, showSidebar, mainWidth } = this.getLayout();
    const [row1, row2] = formatHeaderRows(this.headerState, showSidebar ? mainWidth : cols);
    if (showSidebar) {
      const leftSep = ansi.gray("─".repeat(mainWidth));
      this._writeRaw(`\x1b7\x1b[1;1H${row1}\x1b[2;1H${leftSep}\x1b8`);
      return;
    }
    this._writeRaw(`\x1b7\x1b[1;1H\x1b[K${row1}\x1b[2;1H\x1b[K${row2}\x1b8`);
  }

  renderStatusRow(leftText = "", rightText = "") {
    if (!this.active || !this.output?.isTTY) return;
    const { rows, showSidebar, mainWidth } = this.getLayout();
    const line = formatStatusLine(leftText, rightText, mainWidth);
    const padded = showSidebar ? padRightVisible(truncateVisible(line, mainWidth), mainWidth) : line;
    const clear = showSidebar ? "" : "\x1b[K";
    this._writeRaw(`\x1b7\x1b[${rows};1H${clear}${padded}\x1b8`);
  }

  updateLiveStatus({ active = true, bar = "", label = "", info = null, rightText = null } = {}) {
    const infoChanged = typeof info === "string" && info !== this._lastInfo;
    if (typeof info === "string") {
      this._lastInfo = info;
    } else if (!active && info === null) {
      this._lastInfo = "";
    }
    if (!this.active || !this.chatMode || !this.output?.isTTY) return;
    const { dockTop, rows, showSidebar, mainWidth } = this.getLayout();
    const width = mainWidth;
    const accent = this.dockState.accent || ansi.accentBlue;
    const right = rightText ?? this.dockState.statusRight ?? "";

    const dockText = info || label || this._lastInfo || "Ajan çalışıyor...";
    const dockLine = active
      ? renderPanelRow(`  ${ansi.cyan("▸")} ${ansi.white(dockText)}`, width, { accent })
      : renderPanelRow(ansi.gray(this.dockState.placeholder ?? "  Ajan çalışıyor..."), width, { accent });
    const statusLeft = active
      ? `  ${bar || ansi.accentBlue("···")}  ${ansi.gray("ctrl+c iptal")}`
      : (this.dockState.statusLeft || "");
    const statusLine = formatStatusLine(statusLeft, right, width);
    const paddedStatus = showSidebar ? padRightVisible(truncateVisible(statusLine, width), width) : statusLine;
    const clear = showSidebar ? "" : "\x1b[K";
    this._lastDockTop = dockTop;
    this._lastRows = rows;
    this._lastMainWidth = mainWidth;
    this._writeRaw(`\x1b7\x1b[${dockTop + 1};1H${clear}${dockLine}\x1b[${rows};1H${clear}${paddedStatus}\x1b8`);
    this._liveTick += 1;
    if (showSidebar && (infoChanged || this._liveTick % 4 === 0 || !active)) {
      this.renderSidebar();
    }
  }

  renderWorkingDock(opts = {}) {
    this.dockState = { ...this.dockState, ...opts };
    if (!this.active || !this.output?.isTTY) return;
    const { dockTop, rows, showSidebar, mainWidth } = this.getLayout();
    const width = mainWidth;
    const accent = this.dockState.accent || ansi.accentBlue;
    const metaLine = this.dockState.metaLine || "";
    const placeholder = this.dockState.placeholder ?? "  Ajan çalışıyor...";

    const dockLines = [
      renderPanelRow("", width, { accent }),
      renderPanelRow(ansi.gray(placeholder), width, { accent }),
      renderPanelRow("", width, { accent }),
      renderPanelRow(metaLine, width, { accent }),
      renderPanelRow("", width, { accent }),
    ];

    const clear = showSidebar ? "" : "\x1b[K";
    let seq = "\x1b7";
    for (let i = 0; i < dockLines.length; i++) {
      seq += `\x1b[${dockTop + i};1H${clear}${dockLines[i]}`;
    }
    const statusLine = formatStatusLine(this.dockState.statusLeft || "", this.dockState.statusRight || "", width);
    const paddedStatus = showSidebar ? padRightVisible(truncateVisible(statusLine, width), width) : statusLine;
    seq += `\x1b[${rows};1H${clear}${paddedStatus}\x1b8`;
    this._lastDockTop = dockTop;
    this._lastRows = rows;
    this._lastMainWidth = mainWidth;
    this._writeRaw(seq);
  }

  enterChatMode(headerOpts = {}, dockOpts = {}, sidebarOpts = {}) {
    this.chatMode = true;
    this.sidebarState = { ...this.sidebarState, ...sidebarOpts };
    if (!this.active || !this.output?.isTTY) return;
    const { scrollTop, scrollBottom } = this.getLayout();
    this._cursorRow = scrollTop;
    this._writeRaw(`\x1b[2J\x1b[H\x1b[${scrollTop};${scrollBottom}r`);
    this.renderHeaderBar(headerOpts);
    this.renderWorkingDock(dockOpts);
    this.renderSidebar(this.sidebarState);
    this._writeRaw(`\x1b[${scrollTop};1H`);
  }

  advanceCursor(lines = 1) {
    const { scrollTop, scrollBottom } = this.getLayout();
    const next = (this._cursorRow || scrollTop) + Math.max(0, Number(lines || 0));
    this._cursorRow = Math.min(scrollBottom, Math.max(scrollTop, next));
  }

  focusScrollArea() {
    if (!this.active || !this.chatMode || !this.output?.isTTY) return;
    const { scrollTop, scrollBottom } = this.getLayout();
    const row = Math.min(scrollBottom, Math.max(scrollTop, this._cursorRow || scrollTop));
    this._writeRaw(`\x1b[${row};1H`);
  }

  reapplyScrollRegion() {
    if (!this.active || !this.chatMode || !this.output?.isTTY) return;
    const { scrollTop, scrollBottom } = this.getLayout();
    this._writeRaw(`\x1b[${scrollTop};${scrollBottom}r`);
    this.renderHeaderBar(this.headerState);
    this.renderWorkingDock(this.dockState);
    this.renderSidebar(this.sidebarState);
    this.focusScrollArea();
  }

  attachResize(onResize = null) {
    if (!this.output?.isTTY || !this.output?.on) return;
    if (this.resizeHandler && this.output.removeListener) {
      this.output.removeListener("resize", this.resizeHandler);
    }
    this.resizeHandler = () => {
      if (!this.active) return;
      if (this.chatMode) {
        let clearSeq = "\x1b[r\x1b[1;1H\x1b[K\x1b[2;1H\x1b[K";
        if (this._lastDockTop > 0 && this._lastRows >= this._lastDockTop) {
          for (let r = this._lastDockTop; r <= this._lastRows; r++) {
            clearSeq += `\x1b[${r};1H\x1b[K`;
          }
        }
        const { scrollTop, scrollBottom, mainWidth } = this.getLayout();
        clearSeq += `\x1b[${scrollTop};${scrollBottom}r`;
        this._writeRaw(clearSeq);
        this.renderHeaderBar(this.headerState);
        this.renderWorkingDock({ ...this.dockState, width: mainWidth });
        if (this._lastInfo) {
          this.updateLiveStatus({ active: true, info: this._lastInfo });
        }
        this.renderSidebar(this.sidebarState);
        const targetRow = Math.min(scrollBottom, Math.max(scrollTop, this._cursorRow || scrollTop));
        this._writeRaw(`\x1b[${targetRow};1H`);
      }
      if (typeof onResize === "function") onResize();
    };
    this.output.on("resize", this.resizeHandler);
  }
}
