import fs from "node:fs";
import path from "node:path";
import { getSafePath } from "../safety/sandbox.js";
import { extractDocumentText, isSpreadsheetPath } from "./documentText.js";
import {
  checkShellDeleteBypass,
  clearShellDeletesForPath,
  isProtectedWritePath,
} from "../safety/guards.js";

const HIDDEN_INTERNAL_DIRS = new Set([".locai", ".lokal_ajan"]);

function formatDirEntries(dirPath, limit = 200) {
  const entries = fs
    .readdirSync(dirPath, { withFileTypes: true })
    .filter((e) => !(e.isDirectory() && HIDDEN_INTERNAL_DIRS.has(e.name)))
    .sort((a, b) => a.name.localeCompare(b.name));
  const lines = entries.slice(0, limit).map((e) => (e.isDirectory() ? `[DIR]  ${e.name}` : `[FILE] ${e.name}`));
  if (entries.length > limit) {
    lines.push(`... (${entries.length - limit} more entries omitted; pass a more specific path)`);
  }
  return lines.join("\n") || "(empty directory)";
}

function lineSimilarity(a, b) {
  // Ortak karakter dizisi oranı (hafif): iki satırın benzerliği 0..1
  if (!a.length || !b.length) return 0;
  const shorter = a.length < b.length ? a : b;
  const longer = a.length < b.length ? b : a;
  let matches = 0, pos = 0;
  for (const ch of shorter) {
    const idx = longer.indexOf(ch, pos);
    if (idx !== -1) { matches++; pos = idx + 1; }
  }
  return (2 * matches) / (a.length + b.length);
}

// edit_file eşleşme bulamayınca modele dosyadaki EN YAKIN satırları göster.
function editNotFoundMessage(targetPath, content, oldStr) {
  const firstLine = (oldStr.split("\n").find((l) => l.trim()) || oldStr).trim();
  const lines = content.split("\n");
  const scored = lines
    .map((l, i) => ({ i, l, score: lineSimilarity(firstLine, l.trim()) }))
    .filter((x) => x.l.trim() && x.score >= 0.6)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);
  let msg = `Error: 'old_str' not found in '${targetPath}'.`;
  if (scored.length) {
    msg += " Closest lines in the file:\n" + scored.map((x) => `  line ${x.i + 1}: ${x.l.slice(0, 160)}`).join("\n");
    msg += "\nCopy old_str EXACTLY from the file (including spaces), or call read_file first.";
  } else {
    msg += " Call read_file to see the real content, then copy old_str EXACTLY from it.";
  }
  return msg;
}


// Küçük modeller girintiyi/satır sonu boşluğunu sık bozar. Birebir eşleşme yoksa, satırları
// baş/son boşluktan arındırarak karşılaştır; TEK bir pencere eşleşirse onu değiştir.
function fuzzyLineReplace(content, oldStr, newStr) {
  const nl = content.includes("\r\n") ? "\r\n" : "\n";
  const fileLines = content.split(/\r?\n/);
  const oldLines = oldStr.split(/\r?\n/);
  while (oldLines.length && !oldLines[0].trim()) oldLines.shift();
  while (oldLines.length && !oldLines[oldLines.length - 1].trim()) oldLines.pop();
  if (!oldLines.length || oldLines.length > fileLines.length) return null;
  const want = oldLines.map((l) => l.trim());
  const hits = [];
  for (let i = 0; i + want.length <= fileLines.length; i++) {
    let ok = true;
    for (let j = 0; j < want.length; j++) {
      if (fileLines[i + j].trim() !== want[j]) { ok = false; break; }
    }
    if (ok) hits.push(i);
  }
  if (hits.length !== 1) return { ambiguous: hits.length > 1 };
  const at = hits[0];
  const lead = (l) => /^\s*/.exec(l)[0];
  const fileWin = fileLines.slice(at, at + want.length);
  const newRaw = newStr.split(/\r?\n/);
  const indentByText = new Map();
  want.forEach((t, j) => { if (!indentByText.has(t)) indentByText.set(t, lead(fileWin[j])); });
  const samePositions = newRaw.length === oldLines.length;
  let prevInd = lead(fileWin[0]);
  let prevOwn = lead(newRaw[0] || "");
  const newLines = newRaw.map((l, k) => {
    const t = l.trim();
    if (!t) return "";
    const own = lead(l);
    let ind;
    if (samePositions) {
      const base = lead(fileWin[k]);
      const oldOwn = lead(oldLines[k]);
      ind = own.length > oldOwn.length ? base + own.slice(oldOwn.length) : base;
    } else if (indentByText.has(t)) {
      ind = indentByText.get(t);
    } else if (own.length > prevOwn.length) {
      ind = prevInd + own.slice(prevOwn.length);
    } else {
      ind = prevInd.slice(0, Math.max(0, prevInd.length - (prevOwn.length - own.length)));
    }
    prevInd = ind;
    prevOwn = own;
    return ind + t;
  });
  const out = [...fileLines.slice(0, at), ...newLines, ...fileLines.slice(at + want.length)];
  return { updated: out.join(nl) };
}

export class ReadFileTool {
  constructor(workdir = null) {
    this.name = "read_file";
    this.description =
      "Reads the contents of a file (text files, PDF via pdftotext, Excel/Calc .xlsx/.xls/.ods via LibreOffice)";
    this.requiresConfirm = false;
    this.workdir = workdir;
    this.parameters = {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to the file" },
        start_line: { type: "integer", description: "Optional 1-indexed start line" },
        end_line: { type: "integer", description: "Optional 1-indexed end line" },
      },
      required: ["path"],
    };
  }

  run({ path: targetPath, start_line = null, end_line = null }) {
    let safePath;
    try {
      safePath = getSafePath(targetPath, this.workdir);
    } catch (e) {
      return `Error: ${e.message}`;
    }

    if (!fs.existsSync(safePath)) {
      return `Error: File '${targetPath}' does not exist. If you need to CREATE '${targetPath}', call write_file({"path": "${targetPath}", "content": "..."}) directly — do NOT ask the user for the file. Otherwise call list_dir to see existing files.`;
    }

    try {
      const stat = fs.statSync(safePath);
      if (stat.isDirectory()) {
        const limit = Number(process.env.LOCAI_READ_DIR_LIMIT || 200);
        const listing = formatDirEntries(safePath, limit);
        return `Note: '${targetPath}' is a directory, not a file. Use 'list_dir' next time.\nDirectory contents:\n${listing}`;
      }

      let content;
      const ext = path.extname(safePath).toLowerCase();
      if (ext === ".pdf" || isSpreadsheetPath(safePath)) {
        try {
          content = extractDocumentText(safePath);
        } catch (docErr) {
          return `Error reading '${targetPath}': ${docErr.message}`;
        }
      } else {
        content = fs.readFileSync(safePath, "utf8");
      }
      const lines = content.split(/\r?\n/);
      if (start_line !== null || end_line !== null) {
        const s = Math.max(0, (start_line ?? 1) - 1);
        const e = end_line !== null ? Math.min(lines.length, end_line) : lines.length;
        return lines
          .slice(s, e)
          .map((line, i) => `${s + i + 1}: ${line}`)
          .join("\n");
      }
      return content;
    } catch (err) {
      return `Error reading file '${targetPath}': ${err.message}`;
    }
  }
}

export class WriteFileTool {
  constructor(workdir = null) {
    this.name = "write_file";
    this.description = "Creates a NEW file with content (use edit_file for existing files)";
    this.requiresConfirm = true;
    this.workdir = workdir;
    this.parameters = {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to the new file" },
        content: { type: "string", description: "Full content to write" },
      },
      required: ["path", "content"],
    };
  }

  run({ path: targetPath, content }) {
    let safePath;
    try {
      safePath = getSafePath(targetPath, this.workdir);
    } catch (e) {
      return `Error: ${e.message}`;
    }

    if (isProtectedWritePath(safePath)) {
      return `Error: Writing to protected directory '${targetPath}' is blocked.`;
    }

    const bypassMsg = checkShellDeleteBypass(safePath);
    if (bypassMsg) return bypassMsg;

    if (fs.existsSync(safePath) && fs.statSync(safePath).isFile()) {
      const existing = fs.readFileSync(safePath, "utf8");
      const newText = String(content ?? "");
      const hasLazyPlaceholder = /(?:\/\/|\/\*|#|<!--)\s*\.\.\.\s*(?:existing|rest|unchanged|mevcut|kalan)/i.test(newText);
      const isTinyStub = existing.length > 400 && newText.trim().length < Math.floor(existing.length * 0.35);
      if (hasLazyPlaceholder || isTinyStub) {
        return (
          `Error: File '${targetPath}' already exists and new content looks truncated (${newText.length} vs ${existing.length} chars). ` +
          "Do not overwrite with partial placeholders; either pass the COMPLETE updated file to 'write_file' or use 'edit_file(path, old_str, new_str)' for targeted changes."
        );
      }
    }

    try {
      fs.mkdirSync(path.dirname(safePath), { recursive: true });
      fs.writeFileSync(safePath, content, "utf8");
      clearShellDeletesForPath(safePath);
      return `Successfully wrote to '${targetPath}'.`;
    } catch (err) {
      return `Error writing to '${targetPath}': ${err.message}`;
    }
  }
}

export class EditFileTool {
  constructor(workdir = null) {
    this.name = "edit_file";
    this.description = "Replaces an exact string in an existing file";
    this.requiresConfirm = true;
    this.workdir = workdir;
    this.parameters = {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to the existing file" },
        old_str: { type: "string", description: "Exact string to replace" },
        new_str: { type: "string", description: "Replacement string" },
      },
      required: ["path", "old_str", "new_str"],
    };
  }

  run({ path: targetPath, old_str, new_str }) {
    let safePath;
    try {
      safePath = getSafePath(targetPath, this.workdir);
    } catch (e) {
      return `Error: ${e.message}`;
    }

    if (!fs.existsSync(safePath)) {
      return `Error: File '${targetPath}' does not exist. If you need to CREATE '${targetPath}', call write_file({"path": "${targetPath}", "content": "..."}) directly — do NOT ask the user for the file. Otherwise call list_dir to see existing files.`;
    }

    try {
      const content = fs.readFileSync(safePath, "utf8");
      if (!content.includes(old_str)) {
        const fz = fuzzyLineReplace(content, old_str, new_str);
        if (fz?.updated !== undefined) {
          fs.writeFileSync(safePath, fz.updated, "utf8");
          return `Successfully edited '${targetPath}' (old_str matched ignoring whitespace/indentation differences).`;
        }
        if (fz?.ambiguous) {
          return `Error: 'old_str' matches multiple places in '${targetPath}' (ignoring whitespace). Include more surrounding lines.`;
        }
        return editNotFoundMessage(targetPath, content, old_str);
      }
      const count = content.split(old_str).length - 1;
      if (count > 1) {
        return `Error: 'old_str' matches ${count} locations in '${targetPath}'. Include more surrounding context.`;
      }
      const updated = content.replace(old_str, () => new_str);
      fs.writeFileSync(safePath, updated, "utf8");
      return `Successfully edited '${targetPath}'.`;
    } catch (err) {
      return `Error editing '${targetPath}': ${err.message}`;
    }
  }
}

export class ListDirTool {
  constructor(workdir = null) {
    this.name = "list_dir";
    this.description = "Lists files and directories in a path";
    this.requiresConfirm = false;
    this.workdir = workdir;
    this.parameters = {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory path (default: '.')" },
      },
      required: [],
    };
  }

  run({ path: targetPath = "." } = {}) {
    let safePath;
    try {
      safePath = getSafePath(targetPath, this.workdir);
    } catch (e) {
      return `Error: ${e.message}`;
    }
    if (!fs.existsSync(safePath)) return `Error: Directory '${targetPath}' does not exist.`;
    if (!fs.statSync(safePath).isDirectory()) return `Error: '${targetPath}' is not a directory.`;
    return formatDirEntries(safePath);
  }
}

export class GlobTool {
  constructor(workdir = null) {
    this.name = "glob";
    this.description = "Finds files matching a glob pattern (e.g. '**/*.js')";
    this.requiresConfirm = false;
    this.workdir = workdir;
    this.parameters = {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Glob pattern" },
        path: { type: "string", description: "Base directory (default: '.')" },
      },
      required: ["pattern"],
    };
  }

  run({ pattern, path: targetPath = "." }) {
    let safeBase;
    try {
      safeBase = getSafePath(targetPath, this.workdir);
    } catch (e) {
      return `Error: ${e.message}`;
    }
    try {
      const matches = fs.globSync(pattern, {
        cwd: safeBase,
        exclude: (name) => name === "node_modules" || name === ".git" || name === ".venv",
      });
      if (!matches.length) return `No files matched '${pattern}'.`;
      return matches.slice(0, 100).join("\n");
    } catch (err) {
      return `Error running glob: ${err.message}`;
    }
  }
}

export class GrepTool {
  constructor(workdir = null) {
    this.name = "grep";
    this.description = "Searches for a regex or text pattern across files";
    this.requiresConfirm = false;
    this.workdir = workdir;
    this.parameters = {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Regex or substring to search for" },
        path: { type: "string", description: "Directory or file to search (default: '.')" },
      },
      required: ["pattern"],
    };
  }

  run({ pattern, path: targetPath = "." }) {
    let safePath;
    try {
      safePath = getSafePath(targetPath, this.workdir);
    } catch (e) {
      return `Error: ${e.message}`;
    }

    let regex;
    try {
      regex = new RegExp(pattern, "i");
    } catch (err) {
      return `Error: Invalid regex '${pattern}': ${err.message}`;
    }

    const results = [];
    const walk = (dir) => {
      if (results.length >= 60) return;
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const e of entries) {
        if (results.length >= 60) break;
        if (e.name === ".git" || e.name === "node_modules" || e.name === ".venv" || e.name === "__pycache__") {
          continue;
        }
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          walk(full);
        } else if (e.isFile()) {
          try {
            if (fs.statSync(full).size > 512_000) continue;
            const lines = fs.readFileSync(full, "utf8").split(/\r?\n/);
            const rel = path.relative(safePath, full) || e.name;
            for (let i = 0; i < lines.length; i++) {
              if (regex.test(lines[i])) {
                results.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 160)}`);
                if (results.length >= 60) break;
              }
            }
          } catch {
            // ignore unreadable binary files
          }
        }
      }
    };

    if (fs.statSync(safePath).isFile()) {
      const lines = fs.readFileSync(safePath, "utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (regex.test(lines[i])) {
          results.push(`${targetPath}:${i + 1}: ${lines[i].trim().slice(0, 160)}`);
        }
      }
    } else {
      walk(safePath);
    }

    return results.length ? results.join("\n") : `No matches found for '${pattern}'.`;
  }
}
