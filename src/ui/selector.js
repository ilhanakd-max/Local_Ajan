import { stdin, stdout } from "node:process";
import { ansi, getTermWidth, padRightVisible, renderBox, stripAnsi } from "./ansi.js";

/**
 * OpenCode-style framed arrow-key selector using raw stdin (zero dependencies).
 * Returns the selected item's `value`, or `null` if cancelled (Esc / Ctrl+C / q).
 */
export function applyToggleKey(item, key) {
  if (!item || typeof item.onToggle !== "function") return false;
  if (key === "\x1b[D" || key === "\x1bOD") {
    item.onToggle(-1);
    return true;
  }
  if (key === "\x1b[C" || key === "\x1bOC") {
    item.onToggle(1);
    return true;
  }
  return false;
}

export async function selectWithArrows(
  title,
  items,
  currentValue = null,
  { searchable = true, placeholder = "Ara...", maxWidth = 76 } = {}
) {
  if (!items || !items.length) return null;
  if (!stdin.isTTY) return null;

  const hasToggleable = items.some((it) => typeof it.onToggle === "function");
  let query = "";
  const getFiltered = () => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (it) =>
        String(it.label || "").toLowerCase().includes(q) ||
        String(it.value || "").toLowerCase().includes(q)
    );
  };

  let index = Math.max(
    0,
    items.findIndex((it) => it.value === currentValue)
  );
  let renderedLines = 0;
  let lastBoxWidth = 0;

  const clearModal = () => {
    if (renderedLines > 0) {
      const bw = Math.max(10, lastBoxWidth || getTermWidth(maxWidth));
      const blank = " ".repeat(bw);
      stdout.write(
        `\x1b[${renderedLines}A` +
          Array.from({ length: renderedLines }, () => `\r${blank}\n`).join("") +
          `\x1b[${renderedLines}A\r`
      );
      renderedLines = 0;
    }
  };

  const render = () => {
    clearModal();
    const filtered = getFiltered();
    if (index >= filtered.length) index = Math.max(0, filtered.length - 1);

    const boxWidth = getTermWidth(maxWidth);
    lastBoxWidth = boxWidth;
    const inner = boxWidth - 4;
    const maxVisible = 12;
    const start = Math.max(0, Math.min(index - Math.floor(maxVisible / 2), Math.max(0, filtered.length - maxVisible)));
    const visible = filtered.slice(start, start + maxVisible);

    const rows = [];
    if (searchable) {
      const searchText = query ? ansi.boldWhite(query) : ansi.gray(placeholder);
      rows.push(padRightVisible(`${ansi.accentBlue("🔍")} ${searchText}`, inner));
      rows.push(ansi.gray("─".repeat(inner)));
    }

    if (!visible.length) {
      rows.push(padRightVisible(ansi.dim("  Eşleşen öğe bulunamadı"), inner));
    } else {
      for (let vi = 0; vi < visible.length; vi++) {
        const it = visible[vi];
        const i = start + vi;
        const isSelected = i === index;
        const isCurrent = it.value === currentValue;
        const pointer = isSelected ? ansi.boldCyan("❯") : " ";
        const rawLabel =
          typeof it.getLabel === "function" ? String(it.getLabel()) : String(it.label || it.value);
        const match = rawLabel.match(/^(.*?)\s+(\[[^\]]+\])$/);
        const namePart = match ? match[1] : rawLabel;
        const providerPart = match ? match[2] : "";
        const activeBadge = isCurrent ? ansi.boldGreen(" ● aktif") : "";
        const rightText = `${providerPart ? (providerPart.includes("\x1b[") ? providerPart : ansi.dim(providerPart)) : ""}${activeBadge}`;
        const rightLen = stripAnsi(rightText).length;
        const maxNameLen = Math.max(12, inner - rightLen - 4);
        const clippedName =
          stripAnsi(namePart).length > maxNameLen ? namePart.slice(0, maxNameLen - 1) + "…" : namePart;
        const styledName = isSelected ? ansi.boldWhite(clippedName) : ansi.dim(clippedName);
        const leftText = `${pointer} ${styledName}`;
        const gap = Math.max(1, inner - stripAnsi(leftText).length - rightLen);
        rows.push(padRightVisible(`${leftText}${" ".repeat(gap)}${rightText}`, inner));
      }
    }

    let hint;
    if (hasToggleable) {
      hint = searchable
        ? "Yaz: ara · ↑/↓ gez · ←/→ değiştir · Enter seç · Esc kapat"
        : "↑/↓ gez · ←/→ değiştir · Enter seç · Esc kapat";
    } else {
      hint = searchable
        ? "Yaz: ara · ↑/↓ gez · Enter seç · Esc iptal"
        : "↑/↓ gez · Enter seç · Esc/q iptal";
    }
    const boxLines = renderBox(title, rows, hint, maxWidth);
    stdout.write(boxLines.join("\n") + "\n");
    renderedLines = boxLines.length;
  };

  return new Promise((resolve) => {
    const wasRaw = Boolean(stdin.isRaw);
    stdin.setRawMode(true);
    stdin.resume();
    stdout.write("\x1b[?25l");
    render();

    const cleanup = () => {
      stdin.removeListener("data", onData);
      clearModal();
      try {
        stdin.setRawMode(wasRaw);
      } catch {
        // ignore
      }
      stdout.write("\x1b[?25h");
    };

    const onData = (buf) => {
      const key = buf.toString("utf8");
      const filtered = getFiltered();

      if (key === "\x03" || key === "\x1b" || (!searchable && key === "q")) {
        cleanup();
        resolve(null);
        return;
      }

      if (key === "\r" || key === "\n") {
        const picked = filtered[index] ? filtered[index].value : null;
        cleanup();
        resolve(picked);
        return;
      }

      if (key === "\x1b[A" || key === "\x1bOA" || (!searchable && key === "k")) {
        if (filtered.length) index = (index - 1 + filtered.length) % filtered.length;
        render();
        return;
      }

      if (key === "\x1b[B" || key === "\x1bOB" || (!searchable && key === "j")) {
        if (filtered.length) index = (index + 1) % filtered.length;
        render();
        return;
      }

      if (applyToggleKey(filtered[index], key)) {
        render();
        return;
      }

      if (key.startsWith("\x1b")) {
        return;
      }

      if (searchable && (key === "\x7f" || key === "\b")) {
        if (query.length > 0) {
          query = query.slice(0, -1);
          index = 0;
          render();
        }
        return;
      }

      if (searchable && key.length === 1 && key >= " " && key !== "\x7f") {
        query += key;
        index = 0;
        render();
      }
    };

    stdin.on("data", onData);
  });
}
