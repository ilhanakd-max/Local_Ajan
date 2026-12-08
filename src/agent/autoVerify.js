import fs from "node:fs";
import path from "node:path";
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
