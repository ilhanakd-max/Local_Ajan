const useColor = process.stdout.isTTY && !process.env.NO_COLOR;

const wrap = (code) => (text) => (useColor ? `\x1b[${code}m${text}\x1b[0m` : String(text));

export const ansi = {
  bold: wrap("1"),
  dim: wrap("2"),
  italic: wrap("3"),
  red: wrap("31"),
  green: wrap("32"),
  yellow: wrap("33"),
  blue: wrap("34"),
  magenta: wrap("35"),
  cyan: wrap("36"),
  gray: wrap("90"),
  white: wrap("97"),
  boldRed: wrap("1;31"),
  boldGreen: wrap("1;32"),
  boldYellow: wrap("1;33"),
  boldBlue: wrap("1;34"),
  boldCyan: wrap("1;36"),
  boldMagenta: wrap("1;35"),
  boldWhite: wrap("1;97"),
  bgDark: wrap("48;5;236"),
  bgPanel: wrap("48;5;234"),
  accentBlue: wrap("38;5;111"),
  muted: wrap("38;5;245"),
  c256: (n) => wrap(`38;5;${n}`),
};

export function renderPanelRow(content = "", width = 78, { accent = null } = {}) {
  const inner = Math.max(4, width - 1);
  const clipped = truncateVisible(String(content ?? ""), inner);
  const padded = padRightVisible(clipped, inner);
  const barFn = accent || ansi.accentBlue;
  if (!useColor) return `┃${padded}`;
  const restored = padded.replace(/\x1b\[0m/g, "\x1b[0m\x1b[48;5;234m");
  return `${barFn("┃")}\x1b[48;5;234m${restored}\x1b[0m`;
}

export function renderSessionHeader(title = "", width = 78) {
  const clean = String(title || "Yeni Oturum").replace(/\s+/g, " ").trim();
  const maxTitle = Math.max(12, Math.min(48, width - 8));
  const clipped = clean.length > maxTitle ? `${clean.slice(0, maxTitle - 1)}…` : clean;
  if (!useColor) return ` ${clipped}  +`;
  return `\x1b[48;5;235m ${ansi.boldWhite(clipped)} \x1b[0m ${ansi.gray("+")}`;
}

export function renderUserMessageCard(text = "", width = 78, { accent = null } = {}) {
  const innerTextWidth = Math.max(16, width - 5);
  const lines = [];
  for (const rawLine of String(text ?? "").split(/\r?\n/)) {
    if (!rawLine) {
      lines.push("");
      continue;
    }
    const words = rawLine.split(/\s+/);
    let cur = "";
    for (const w of words) {
      if (!cur) {
        if (w.length <= innerTextWidth) {
          cur = w;
        } else {
          for (let i = 0; i < w.length; i += innerTextWidth) {
            lines.push(w.slice(i, i + innerTextWidth));
          }
        }
      } else if (cur.length + 1 + w.length <= innerTextWidth) {
        cur += ` ${w}`;
      } else {
        lines.push(cur);
        if (w.length <= innerTextWidth) {
          cur = w;
        } else {
          for (let i = 0; i < w.length; i += innerTextWidth) {
            lines.push(w.slice(i, i + innerTextWidth));
          }
          cur = "";
        }
      }
    }
    if (cur) lines.push(cur);
  }
  if (!lines.length) lines.push("");

  const out = [renderPanelRow("", width, { accent })];
  for (const line of lines) {
    out.push(renderPanelRow(`  ${ansi.white(line)}`, width, { accent }));
  }
  out.push(renderPanelRow("", width, { accent }));
  return out.join("\n");
}

const ASSISTANT_TOKEN_RE =
  /(`[^`\n]+`|"[^"\n]+"|\*\*[^*\n]+\*\*|\b[\w./-]+\.(?:txt|js|ts|tsx|jsx|py|json|md|html|css|toml|ya?ml|sh|sql|go|rs|java|c|cpp|h)\b)/g;

export function colorizeAssistantText(text = "") {
  const s = String(text ?? "");
  if (!useColor || !s) return s;
  return s
    .split("\n")
    .map((line) => {
      if (/^\s*#{1,6}\s+/.test(line)) {
        return ansi.boldCyan(line);
      }
      let out = "";
      let last = 0;
      ASSISTANT_TOKEN_RE.lastIndex = 0;
      let m;
      while ((m = ASSISTANT_TOKEN_RE.exec(line)) !== null) {
        if (m.index > last) {
          out += ansi.white(line.slice(last, m.index));
        }
        const tok = m[0];
        if (tok.startsWith("`")) {
          out += ansi.cyan(tok);
        } else if (tok.startsWith('"')) {
          out += ansi.yellow(tok);
        } else if (tok.startsWith("**")) {
          out += ansi.boldWhite(tok.slice(2, -2));
        } else {
          out += ansi.boldGreen(tok);
        }
        last = m.index + tok.length;
      }
      if (last < line.length) {
        out += ansi.white(line.slice(last));
      }
      return out || line;
    })
    .join("\n");
}

export function renderLocAiLogo(termWidth = 78) {
  const rows = [
    ["██       ", "██████   ", "██████    ", " █████  ", "██"],
    ["██      ", "██    ██ ", "██        ", "██   ██ ", "▀▀"],
    ["██      ", "██    ██ ", "██        ", "███████ ", "██"],
    ["██      ", "██    ██ ", "██        ", "██   ██ ", "██"],
    ["███████  ", "██████   ", "██████    ", "██   ██ ", "██"],
  ];
  const gradients = [
    [45, 39, 33, 27, 26],     // L: mavi
    [45, 39, 33, 27, 26],     // o: mavi
    [45, 39, 33, 27, 26],     // c: mavi
    [214, 208, 202, 166, 166],// A: turuncu
    [214, 208, 202, 166, 166],// i: turuncu
  ];
  const rawLen = rows[0].reduce((acc, part) => acc + part.length, 0);
  const leftPad = " ".repeat(Math.max(0, Math.floor((termWidth - rawLen) / 2)));

  return rows.map((parts, rowIdx) => {
    const colored = parts
      .map((part, colIdx) => ansi.c256(gradients[colIdx][rowIdx])(part))
      .join("");
    return `${leftPad}${colored}`;
  });
}

export function renderScannerBar(frame = 0, width = 8) {
  const w = Math.max(4, width);
  const period = (w - 1) * 2;
  const step = Math.abs(Math.floor(frame)) % period;
  const head = step < w ? step : period - step;

  if (!useColor) {
    return `${"·".repeat(head)}■${"·".repeat(w - 1 - head)}`;
  }

  let out = "";
  for (let i = 0; i < w; i++) {
    const dist = Math.abs(i - head);
    if (dist === 0) out += ansi.c256(111)("■");
    else if (dist === 1) out += ansi.c256(75)("■");
    else if (dist === 2) out += ansi.c256(61)("■");
    else if (dist === 3) out += ansi.c256(239)("▪");
    else out += ansi.c256(237)("·");
  }
  return out;
}

export function stripAnsi(str = "") {
  return String(str).replace(/\x1b\[[0-9;]*m/g, "");
}

export function getTermWidth(maxWidth = 84) {
  const cols = process.stdout.columns || 76;
  return Math.max(44, Math.min(cols - 2, maxWidth));
}

export function padRightVisible(str, width) {
  const visible = stripAnsi(str).length;
  if (visible >= width) return str;
  return str + " ".repeat(width - visible);
}

export function truncateVisible(str, maxWidth) {
  if (stripAnsi(str).length <= maxWidth) return str;
  let visible = 0;
  let out = "";
  let i = 0;
  const s = String(str);
  while (i < s.length) {
    if (s[i] === "\x1b" && s[i + 1] === "[") {
      const end = s.indexOf("m", i);
      if (end !== -1) {
        out += s.slice(i, end + 1);
        i = end + 1;
        continue;
      }
    }
    if (visible >= maxWidth - 1) {
      out += "…\x1b[0m";
      break;
    }
    out += s[i];
    visible++;
    i++;
  }
  return out;
}

export function printRule(title = "") {
  const width = getTermWidth(80);
  if (!title) {
    console.log(ansi.gray("─".repeat(width)));
    return;
  }
  const pad = Math.max(2, Math.floor((width - stripAnsi(title).length - 2) / 2));
  console.log(`${ansi.gray("─".repeat(pad))} ${ansi.boldCyan(title)} ${ansi.gray("─".repeat(pad))}`);
}

export function renderBox(title, lines, footer = "", maxWidth = 78) {
  const width = getTermWidth(maxWidth);
  const inner = width - 4;
  const titleStr = title ? ` ${ansi.boldCyan(title)} ` : "";
  const titleLen = stripAnsi(titleStr).length;
  const topDashes = Math.max(2, width - 3 - titleLen);

  const out = [];
  out.push(`${ansi.gray("╭─")}${titleStr}${ansi.gray("─".repeat(topDashes) + "╮")}`);
  for (const line of lines) {
    const clipped = truncateVisible(line, inner);
    out.push(`${ansi.gray("│")} ${padRightVisible(clipped, inner)} ${ansi.gray("│")}`);
  }
  if (footer) {
    const footStr = ` ${ansi.gray(footer)} `;
    const footLen = stripAnsi(footStr).length;
    const botDashes = Math.max(2, width - 3 - footLen);
    out.push(`${ansi.gray("╰─")}${footStr}${ansi.gray("─".repeat(botDashes) + "╯")}`);
  } else {
    out.push(ansi.gray("╰" + "─".repeat(width - 2) + "╯"));
  }
  return out;
}
