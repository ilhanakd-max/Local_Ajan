import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

import { ReadFileTool } from "../src/tools/fsTools.js";
import {
  isDocumentPath,
  isSpreadsheetPath,
  extractDocumentText,
} from "../src/tools/documentText.js";

function hasCommand(cmd) {
  try {
    execFileSync("which", [cmd], { stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

test("document helpers detect PDF and spreadsheet extensions", () => {
  assert.equal(isSpreadsheetPath("plan.XLSX"), true);
  assert.equal(isSpreadsheetPath("plan.xls"), true);
  assert.equal(isSpreadsheetPath("plan.pdf"), false);
  assert.equal(isDocumentPath("plan.pdf"), true);
  assert.equal(isDocumentPath("plan.md"), false);
  assert.equal(extractDocumentText("plan.md"), null);
});

test("ReadFileTool returns readable sheet text for .xlsx instead of raw zip bytes", (t) => {
  if (!hasCommand("soffice")) return t.skip("LibreOffice (soffice) yüklü değil");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "locai-xlsx-"));
  try {
    const csvPath = path.join(tmp, "veri.csv");
    fs.writeFileSync(csvPath, "Ad,Soyad,Not\nZEBRA123,Deneme,42\n");
    execFileSync(
      "soffice",
      [
        "--headless",
        `-env:UserInstallation=${pathToFileURL(path.join(tmp, "lo-profile")).href}`,
        "--convert-to",
        "xlsx",
        "--outdir",
        tmp,
        csvPath,
      ],
      { stdio: "pipe", timeout: 120_000 }
    );

    const rf = new ReadFileTool(tmp);
    const out = rf.run({ path: "veri.xlsx" });
    assert.doesNotMatch(out, /^PK/);
    assert.match(out, /ZEBRA123/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ReadFileTool extracts text from PDF via pdftotext", (t) => {
  if (!hasCommand("pdftotext") || !hasCommand("soffice")) {
    return t.skip("pdftotext veya LibreOffice yüklü değil");
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "locai-pdf-"));
  try {
    const txtPath = path.join(tmp, "belge.txt");
    fs.writeFileSync(txtPath, "LocAi PDF okuma testi\n");
    execFileSync(
      "soffice",
      [
        "--headless",
        `-env:UserInstallation=${pathToFileURL(path.join(tmp, "lo-profile")).href}`,
        "--convert-to",
        "pdf",
        "--outdir",
        tmp,
        txtPath,
      ],
      { stdio: "pipe", timeout: 120_000 }
    );

    const rf = new ReadFileTool(tmp);
    const out = rf.run({ path: "belge.pdf" });
    assert.match(out, /LocAi PDF okuma testi/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
