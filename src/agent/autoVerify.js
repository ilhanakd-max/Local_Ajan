import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { execFileSync } from "node:child_process";
import { getSafePath } from "../safety/sandbox.js";

// write_file / edit_file sonrası hızlı, GÜVENLİ (kodu ÇALIŞTIRMAYAN) sözdizimi kontrolü.
// Ufak modeller "çalıştırıp doğrulamayı" nadiren kendiliğinden yapar; sonucu araç çıktısına
// ekleyerek hatayı aynı turda görmesini ve düzeltmesini sağlarız.
//   .json        -> JSON.parse
//   .js/.mjs/.cjs-> node --check   (yalnızca derler, çalıştırmaz)
//   .py          -> python3 ast.parse (pyc üretmez, çalıştırmaz)
// Araç bulunamazsa / desteklenmeyen uzantıysa null döner (sessizce atlanır).

const TIMEOUT_MS = 5000;

function firstLines(text, n = 4) {
  return String(text || "").trim().split("\n").filter(Boolean).slice(0, n).join("\n").slice(0, 400);
}

function lastLines(text, n = 3) {
  return String(text || "").trim().split("\n").filter(Boolean).slice(-n).join("\n").slice(0, 400);
}

function runCheck(cmd, args, { tail = false } = {}) {
  try {
    execFileSync(cmd, args, { stdio: ["ignore", "pipe", "pipe"], timeout: TIMEOUT_MS, encoding: "utf8" });
    return { ok: true };
  } catch (err) {
    if (err.code === "ENOENT") return null; // araç yok
    const raw = err.stderr || err.stdout || err.message;
    return { ok: false, detail: tail ? lastLines(raw) : firstLines(raw) };
  }
}

export function verifyWrittenFile(targetPath, workdir) {
  let safe;
  try {
    safe = getSafePath(targetPath, workdir);
  } catch {
    return null;
  }
  if (!fs.existsSync(safe) || !fs.statSync(safe).isFile()) return null;
  const ext = path.extname(safe).toLowerCase();

  if (ext === ".json") {
    try {
      JSON.parse(fs.readFileSync(safe, "utf8"));
      return "Syntax check: OK (valid JSON).";
    } catch (e) {
      return `Syntax check FAILED (invalid JSON): ${e.message}. Fix the file with edit_file.`;
    }
  }

  if (ext === ".html" || ext === ".htm") {
    const html = fs.readFileSync(safe, "utf8");
    const issues = [];
    const openScripts = (html.match(/<script\b/gi) || []).length;
    const closeScripts = (html.match(/<\/script>/gi) || []).length;
    if (openScripts !== closeScripts) {
      issues.push(`Unclosed <script> tag (${openScripts} opened, ${closeScripts} closed).`);
    }
    const openStyles = (html.match(/<style\b/gi) || []).length;
    const closeStyles = (html.match(/<\/style>/gi) || []).length;
    if (openStyles !== closeStyles) {
      issues.push(`Unclosed <style> tag (${openStyles} opened, ${closeStyles} closed).`);
    }
    if (/<html\b/i.test(html) && !/<\/html>/i.test(html)) {
      issues.push("Missing closing </html> tag.");
    }
    for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      if (/\bsrc\s*=/i.test(m[1] || "")) continue;
      const code = (m[2] || "").trim();
      if (!code) continue;
      try {
        new vm.Script(code);
      } catch (e) {
        issues.push(`Inline <script> JS error: ${e.message}`);
      }
    }
    for (const m of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
      const css = m[1] || "";
      const opens = (css.match(/\{/g) || []).length;
      const closes = (css.match(/\}/g) || []).length;
      if (opens !== closes) {
        issues.push(`Unbalanced CSS braces in <style> (${opens} '{', ${closes} '}').`);
      }
    }
    return issues.length
      ? `Syntax check FAILED (${ext}):\n${issues.join("\n")}\nFix the error with edit_file, then continue.`
      : `Syntax check: OK (${ext}).`;
  }

  let res = null;
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
    res = runCheck(process.execPath, ["--check", safe]);
  } else if (ext === ".py") {
    res = runCheck("python3", ["-c", "import ast,sys; ast.parse(open(sys.argv[1], encoding='utf-8').read())", safe], { tail: true });
  }
  if (!res) return null;
  return res.ok
    ? `Syntax check: OK (${ext}).`
    : `Syntax check FAILED (${ext}):\n${res.detail}\nFix the error with edit_file, then continue.`;
}

let _cachedChromeBin;
function findChromeBinary() {
  if (_cachedChromeBin !== undefined) return _cachedChromeBin;
  const candidates = ["google-chrome", "chromium", "chromium-browser"];
  for (const bin of candidates) {
    try {
      execFileSync("which", [bin], { stdio: "ignore", timeout: 1500 });
      _cachedChromeBin = bin;
      return bin;
    } catch {
      // try next
    }
  }
  _cachedChromeBin = null;
  return null;
}

export function captureHtmlScreenshot(targetPath, workdir) {
  let safe;
  try {
    safe = getSafePath(targetPath, workdir);
  } catch {
    return null;
  }
  if (!fs.existsSync(safe) || !fs.statSync(safe).isFile()) return null;
  const ext = path.extname(safe).toLowerCase();
  if (ext !== ".html" && ext !== ".htm") return null;

  const chromeBin = findChromeBinary();
  if (!chromeBin) return null;

  const tmpPng = path.join(os.tmpdir(), `locai-vis-${process.pid}-${Date.now()}.png`);
  try {
    execFileSync(
      chromeBin,
      [
        "--headless",
        "--disable-gpu",
        "--no-sandbox",
        "--window-size=900,700",
        "--virtual-time-budget=1200",
        `--screenshot=${tmpPng}`,
        `file://${safe}`,
      ],
      { timeout: 8000, stdio: "ignore" }
    );
    if (!fs.existsSync(tmpPng)) return null;
    const buf = fs.readFileSync(tmpPng);
    if (!buf.length) return null;
    return {
      name: `${path.basename(safe)}.preview.png`,
      mimeType: "image/png",
      base64: buf.toString("base64"),
      bytes: buf.length,
    };
  } catch {
    return null;
  } finally {
    try {
      if (fs.existsSync(tmpPng)) fs.unlinkSync(tmpPng);
    } catch {
      // ignore
    }
  }
}
