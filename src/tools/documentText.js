import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export const SPREADSHEET_EXTENSIONS = new Set([".xlsx", ".xlsm", ".xls", ".ods"]);
const DOCUMENT_EXTENSIONS = new Set([".pdf", ...SPREADSHEET_EXTENSIONS]);
const MAX_DOCUMENT_CHARS = 120_000;

export function isSpreadsheetPath(filePath) {
  return SPREADSHEET_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

export function isDocumentPath(filePath) {
  return DOCUMENT_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

function decodeXmlEntities(text) {
  return String(text)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function truncateDocument(text) {
  if (text.length <= MAX_DOCUMENT_CHARS) return text;
  return (
    text.slice(0, MAX_DOCUMENT_CHARS) +
    `\n... [kısaltıldı: toplam ${text.length} karakter. Belirli bir bölüm için start_line/end_line kullanın.]`
  );
}

export function readPdfText(safePath) {
  let text;
  try {
    text = execFileSync("pdftotext", ["-layout", safePath, "-"], {
      encoding: "utf8",
      maxBuffer: 20 * 1024 * 1024,
    });
  } catch (err) {
    if (err.code === "ENOENT") {
      throw new Error(
        "PDF okumak için 'pdftotext' bulunamadı. 'poppler-utils' kurun (Ubuntu: sudo apt install poppler-utils)."
      );
    }
    throw new Error(`PDF metni çıkarılamadı: ${err.message}`);
  }
  if (!text.trim()) {
    throw new Error(
      "PDF metin içermiyor (taranmış/görüntü tabanlı olabilir). OCR için 'tesseract' veya 'ocrmypdf' kullanın."
    );
  }
  return text;
}

// xlsx/xlsm dosyalarından sayfa sırasını okur (LibreOffice'in ürettiği CSV adlarını sıralamak için).
function spreadsheetSheetOrder(safePath) {
  try {
    const xml = execFileSync("unzip", ["-p", safePath, "xl/workbook.xml"], {
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
    });
    return [...xml.matchAll(/<sheet\b[^>]*\bname="([^"]*)"/g)].map((m) => decodeXmlEntities(m[1]));
  } catch {
    return [];
  }
}

export function readSpreadsheetText(safePath) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "locai-sheet-"));
  try {
    const profileUrl = pathToFileURL(path.join(tmpDir, "lo-profile")).href;
    const base = path.basename(safePath, path.extname(safePath));
    // -1: tüm sayfaları ayrı CSV dosyaları olarak dışa aktar (LibreOffice 7.2+).
    const csvFilter =
      "csv:Text - txt - csv (StarCalc):59,34,76,1,,0,false,true,false,false,false,-1";
    try {
      execFileSync(
        "soffice",
        [
          "--headless",
          `-env:UserInstallation=${profileUrl}`,
          "--convert-to",
          csvFilter,
          "--outdir",
          tmpDir,
          safePath,
        ],
        { encoding: "utf8", timeout: 120_000, maxBuffer: 20 * 1024 * 1024, stdio: "pipe" }
      );
    } catch (err) {
      if (err.code === "ENOENT") {
        throw new Error(
          "Excel/Calc dosyası okumak için 'soffice' (LibreOffice) bulunamadı. Ubuntu: sudo apt install libreoffice-calc."
        );
      }
      throw new Error(`Elektronik tablo dönüştürülemedi: ${err.message}`);
    }

    const csvFiles = fs
      .readdirSync(tmpDir)
      .filter((f) => f.toLowerCase().endsWith(".csv"))
      .map((f) => ({ file: f, stem: f.replace(/\.csv$/i, "") }));
    if (!csvFiles.length) {
      throw new Error("Elektronik tablodan okunabilir sayfa çıkarılamadı.");
    }

    const order = spreadsheetSheetOrder(safePath);
    const rank = (item) => {
      const idx = order.findIndex((name) => item.stem.includes(name.trim()));
      return idx === -1 ? order.length : idx;
    };
    csvFiles.sort((a, b) => rank(a) - rank(b) || a.file.localeCompare(b.file));

    const sections = csvFiles.map(({ file, stem }) => {
      const sheetName = stem.startsWith(`${base}-`) ? stem.slice(base.length + 1) : stem;
      const csv = fs.readFileSync(path.join(tmpDir, file), "utf8").replace(/\s+$/, "");
      return `## Sayfa: ${sheetName.trim()}\n${csv}`;
    });

    return truncateDocument(sections.join("\n\n"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// PDF / Excel gibi ikili belgeleri düz metne çevirir; desteklenmeyen uzantıda null döner.
export function extractDocumentText(safePath) {
  const ext = path.extname(safePath).toLowerCase();
  if (ext === ".pdf") return readPdfText(safePath);
  if (SPREADSHEET_EXTENSIONS.has(ext)) return truncateDocument(readSpreadsheetText(safePath));
  return null;
}
