import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp)$/i;
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;

const MIME_MAP = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
};

export function isImagePath(filePath) {
  return IMAGE_EXT_RE.test(String(filePath || "").trim());
}

export function getImageMimeType(filePath) {
  const ext = path.extname(String(filePath || "").trim()).toLowerCase();
  return MIME_MAP[ext] || "image/png";
}

export function resolveImageFilePath(rawPath, workdir = process.cwd()) {
  let s = String(rawPath || "").trim();
  if (!s) return null;
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  if (s.startsWith("file://")) {
    try {
      s = decodeURIComponent(new URL(s).pathname);
    } catch {
      s = s.slice(7);
    }
  }
  if (s.startsWith("~/")) {
    s = path.join(os.homedir(), s.slice(2));
  }
  const resolved = path.isAbsolute(s) ? s : path.resolve(workdir, s);
  if (!isImagePath(resolved)) return null;
  try {
    const st = fs.statSync(resolved);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_IMAGE_BYTES) return null;
    return resolved;
  } catch {
    return null;
  }
}

export function readImageFileAsAttachment(rawPath, workdir = process.cwd()) {
  const resolved = resolveImageFilePath(rawPath, workdir);
  if (!resolved) return null;
  try {
    const buf = fs.readFileSync(resolved);
    if (!buf.length || buf.length > MAX_IMAGE_BYTES) return null;
    return {
      name: path.basename(resolved),
      mimeType: getImageMimeType(resolved),
      base64: buf.toString("base64"),
      bytes: buf.length,
    };
  } catch {
    return null;
  }
}

export function extractImagePathsFromText(text, workdir = process.cwd()) {
  const raw = String(text || "");
  if (!raw) return [];
  const candidates = new Set();
  for (const m of raw.matchAll(/['"]([^'"]+)['"]/g)) {
    candidates.add(m[1].trim());
  }
  for (const m of raw.matchAll(/(?:^|\s)((?:file:\/\/|\/|\.\/|\.\.\/|~\/)?[\w.\-/\\~:]+\.(?:png|jpe?g|webp|gif|bmp))(?=$|\s)/gi)) {
    candidates.add(m[1].trim());
  }
  const results = [];
  const seen = new Set();
  for (const cand of candidates) {
    const resolved = resolveImageFilePath(cand, workdir);
    if (!resolved || seen.has(resolved)) continue;
    seen.add(resolved);
    const att = readImageFileAsAttachment(resolved, workdir);
    if (att) results.push(att);
  }
  return results;
}

export function formatImageToken(id, bytes) {
  const kb = Math.max(1, Math.round((bytes || 0) / 1024));
  return `[Image #${id} ~${kb}KB]`;
}

function tryExecBuffer(cmd, args) {
  try {
    const out = execFileSync(cmd, args, {
      timeout: 3000,
      maxBuffer: MAX_IMAGE_BYTES + 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out && out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

export function readClipboardImage() {
  const platform = process.platform;
  let pngBuf = null;

  if (platform === "linux") {
    if (process.env.WAYLAND_DISPLAY) {
      pngBuf = tryExecBuffer("wl-paste", ["--no-newline", "--type", "image/png"]);
    }
    if (!pngBuf) {
      pngBuf = tryExecBuffer("xclip", ["-selection", "clipboard", "-t", "image/png", "-o"]);
    }
    if (!pngBuf) {
      const pyScript = [
        "import base64, sys",
        "import gi",
        "gi.require_version('Gtk', '3.0')",
        "from gi.repository import Gtk, Gdk",
        "cb = Gtk.Clipboard.get(Gdk.SELECTION_CLIPBOARD)",
        "pb = cb.wait_for_image()",
        "if pb is None: sys.exit(1)",
        "ok, buf = pb.save_to_bufferv('png', [], [])",
        "if not ok: sys.exit(1)",
        "sys.stdout.write(base64.b64encode(buf).decode('ascii'))",
      ].join("\n");
      const b64Out = tryExecBuffer("python3", ["-c", pyScript]);
      if (b64Out) {
        const b64Str = b64Out.toString("utf8").trim();
        if (b64Str) pngBuf = Buffer.from(b64Str, "base64");
      }
    }
  } else if (platform === "darwin") {
    const tmpFile = path.join(os.tmpdir(), `locai-clip-${process.pid}.png`);
    try {
      const script = `try\nset img to (the clipboard as «class PNGf»)\nset f to open for access POSIX file "${tmpFile}" with write permission\nwrite img to f\nclose access f\non error\nerror "no image"\nend try`;
      execFileSync("osascript", ["-e", script], { timeout: 3000, stdio: "ignore" });
      if (fs.existsSync(tmpFile)) pngBuf = fs.readFileSync(tmpFile);
    } catch {
      // ignore
    } finally {
      try {
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
      } catch {
        // ignore
      }
    }
  } else if (platform === "win32") {
    const psScript = [
      "Add-Type -AssemblyName System.Windows.Forms;",
      "Add-Type -AssemblyName System.Drawing;",
      "$img = [System.Windows.Forms.Clipboard]::GetImage();",
      "if ($null -eq $img) { exit 1 }",
      "$ms = New-Object System.IO.MemoryStream;",
      "$img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png);",
      "[Convert]::ToBase64String($ms.ToArray())",
    ].join(" ");
    const b64Out = tryExecBuffer("powershell", ["-NoProfile", "-Command", psScript]);
    if (b64Out) {
      const b64Str = b64Out.toString("utf8").trim();
      if (b64Str) pngBuf = Buffer.from(b64Str, "base64");
    }
  }

  if (!pngBuf || pngBuf.length === 0 || pngBuf.length > MAX_IMAGE_BYTES) return null;
  return {
    name: "clipboard.png",
    mimeType: "image/png",
    base64: pngBuf.toString("base64"),
    bytes: pngBuf.length,
  };
}
