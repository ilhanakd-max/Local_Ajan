import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  cosineSimilarity,
  DOC_PREFIX,
  embedTexts,
  NOMIC_EMBED_MODEL,
  QUERY_PREFIX,
} from "../llm/embeddingClient.js";

const SUPPORTED_EXTS = new Set([
  ".py", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx",
  ".html", ".css", ".json", ".md", ".yaml", ".yml", ".toml",
  ".kt", ".java", ".c", ".cpp", ".h", ".hpp", ".sh",
]);

const IGNORE_DIRS = new Set([
  ".git", "node_modules", ".venv", "venv", "__pycache__",
  "dist", "build", ".pytest_cache", ".lokal_ajan", ".locai",
  "graphify-out", ".next", "coverage",
]);

const IGNORE_FILES = new Set([
  "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "poetry.lock", "Cargo.lock",
]);

const SECRET_FILE_RE = /(?:^\.env(?:\.|$)|\.pem$|\.key$|^id_rsa|secrets?\.)/i;
const MAX_FILE_BYTES = 256 * 1024;

const DEF_BOUNDARY_RE =
  /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:def|class|function|const|let|fn|struct|impl|interface|type)\s+([a-zA-Z0-9_$]+)/;

function tokenize(text) {
  const rawTokens = String(text || "").match(/[a-zA-Z0-9_]+/g) || [];
  const out = [];
  for (const raw of rawTokens) {
    const parts = raw
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .replace(/_/g, " ")
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    out.push(...parts);
  }
  return out;
}

function loadGitignorePatterns(workdir) {
  const giPath = path.join(workdir, ".gitignore");
  if (!fs.existsSync(giPath)) return [];
  try {
    return fs
      .readFileSync(giPath, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"))
      .map((l) => l.replace(/\/$/, ""));
  } catch {
    return [];
  }
}

function isIgnoredByGitignore(relPath, patterns) {
  const norm = relPath.replace(/\\/g, "/");
  const parts = norm.split("/");
  for (const pat of patterns) {
    if (!pat || pat.startsWith("!")) continue;
    if (pat.startsWith("*.")) {
      if (norm.endsWith(pat.slice(1))) return true;
    } else if (parts.includes(pat) || norm === pat || norm.startsWith(`${pat}/`)) {
      return true;
    }
  }
  return false;
}

export function chunkSourceFile(relPath, content, maxChunkChars = 1400, maxChunkLines = 45) {
  const lines = String(content || "").split(/\r?\n/);
  if (!lines.length) return [];

  const chunks = [];
  let start = 0;
  let currentSymbol = "";
  let charCount = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = DEF_BOUNDARY_RE.exec(line);
    const isBoundary = Boolean(m) && i > start && i - start >= 6;
    const tooLong = i - start >= maxChunkLines || charCount + line.length > maxChunkChars;

    if (i > start && (isBoundary || tooLong)) {
      const text = lines.slice(start, i).join("\n").trim();
      if (text) {
        chunks.push({
          line_start: start + 1,
          line_end: i,
          symbol: currentSymbol,
          content: `File: ${relPath} (L${start + 1}-${i})\n${text}`,
        });
      }
      start = i;
      charCount = 0;
      currentSymbol = m ? m[1] : "";
    } else if (i === start && m) {
      currentSymbol = m[1];
    }
    charCount += line.length + 1;
  }

  if (start < lines.length) {
    const text = lines.slice(start).join("\n").trim();
    if (text) {
      chunks.push({
        line_start: start + 1,
        line_end: lines.length,
        symbol: currentSymbol,
        content: `File: ${relPath} (L${start + 1}-${lines.length})\n${text}`,
      });
    }
  }
  return chunks;
}

export class SemanticMemory {
  constructor(workdir, config = {}, { fetchFn = fetch } = {}) {
    this.workdir = path.resolve(workdir || process.cwd());
    this.config = config;
    this.fetchFn = fetchFn;
    const emb = config.embedding || {};
    this.enabled = emb.enabled ?? true;
    this.model = emb.model || NOMIC_EMBED_MODEL;
    this.host = config.ollama_host || "http://localhost:11434";
    this.batchSize = Number(emb.batch_size ?? 8);
    this.maxChunkChars = Math.max(400, Number(emb.max_chunk_tokens ?? 450) * 3);
    this.topK = Number(emb.retrieval_top_k ?? 5);
    this.minSimilarity = Number(emb.min_similarity ?? 0.25);

    this.dbPath = path.join(this.workdir, ".locai", "semantic_memory.db");
    this.db = null;
  }

  _ensureDb() {
    if (this.db) return this.db;
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS indexed_files (
        path TEXT PRIMARY KEY,
        hash TEXT NOT NULL,
        mtime_ms INTEGER NOT NULL,
        chunk_count INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        model TEXT NOT NULL,
        dim INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS code_chunks (
        id TEXT PRIMARY KEY,
        file_path TEXT NOT NULL,
        line_start INTEGER NOT NULL,
        line_end INTEGER NOT NULL,
        symbol TEXT NOT NULL,
        content TEXT NOT NULL,
        embedding_json TEXT NOT NULL,
        model TEXT NOT NULL,
        dim INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS project_memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        content TEXT NOT NULL,
        source TEXT NOT NULL,
        embedding_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    return this.db;
  }

  close() {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  _scanProjectFiles() {
    const giPatterns = loadGitignorePatterns(this.workdir);
    const results = [];
    const stack = [this.workdir];

    while (stack.length) {
      const dir = stack.pop();
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        const rel = path.relative(this.workdir, full);
        if (entry.isDirectory()) {
          if (!IGNORE_DIRS.has(entry.name) && !isIgnoredByGitignore(rel, giPatterns)) {
            stack.push(full);
          }
        } else if (entry.isFile()) {
          if (IGNORE_FILES.has(entry.name) || SECRET_FILE_RE.test(entry.name)) continue;
          if (!SUPPORTED_EXTS.has(path.extname(entry.name).toLowerCase())) continue;
          if (isIgnoredByGitignore(rel, giPatterns)) continue;
          try {
            const st = fs.statSync(full);
            if (st.size === 0 || st.size > MAX_FILE_BYTES) continue;
            const buf = fs.readFileSync(full);
            if (buf.includes(0)) continue;
            const hash = crypto.createHash("sha256").update(buf).digest("hex");
            results.push({ rel, full, hash, mtimeMs: Math.floor(st.mtimeMs), text: buf.toString("utf8") });
          } catch {
            // skip unreadable
          }
        }
      }
    }
    return results;
  }

  async indexWorkspace({ force = false, signal = null } = {}) {
    if (!this.enabled) return { ok: false, reason: "disabled" };
    const db = this._ensureDb();

    if (force) {
      db.exec("DELETE FROM code_chunks; DELETE FROM indexed_files;");
    } else {
      const existingModel = db.prepare("SELECT model FROM indexed_files LIMIT 1").get();
      if (existingModel && existingModel.model !== this.model) {
        db.exec("DELETE FROM code_chunks; DELETE FROM indexed_files;");
      }
    }

    const diskFiles = this._scanProjectFiles();
    const diskMap = new Map(diskFiles.map((f) => [f.rel, f]));
    const dbRows = db.prepare("SELECT path, hash FROM indexed_files").all();
    const dbMap = new Map(dbRows.map((r) => [r.path, r.hash]));

    // Remove deleted files
    let deleted = 0;
    const delChunks = db.prepare("DELETE FROM code_chunks WHERE file_path = ?");
    const delFile = db.prepare("DELETE FROM indexed_files WHERE path = ?");
    for (const oldPath of dbMap.keys()) {
      if (!diskMap.has(oldPath)) {
        delChunks.run(oldPath);
        delFile.run(oldPath);
        deleted++;
      }
    }

    const toIndex = diskFiles.filter((f) => dbMap.get(f.rel) !== f.hash);
    const skipped = diskFiles.length - toIndex.length;
    if (!toIndex.length) {
      return { ok: true, indexed: 0, skipped, deleted, chunks: 0 };
    }

    let indexedFilesCount = 0;
    let totalChunks = 0;
    const now = new Date().toISOString();

    const insertChunk = db.prepare(`
      INSERT OR REPLACE INTO code_chunks
      (id, file_path, line_start, line_end, symbol, content, embedding_json, model, dim, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const upsertFile = db.prepare(`
      INSERT OR REPLACE INTO indexed_files
      (path, hash, mtime_ms, chunk_count, updated_at, model, dim)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    for (const file of toIndex) {
      if (signal?.aborted) {
        return { ok: false, reason: "cancelled", indexed: indexedFilesCount, skipped, deleted, chunks: totalChunks };
      }

      const chunks = chunkSourceFile(file.rel, file.text, this.maxChunkChars);
      if (!chunks.length) continue;

      const allEmbeddings = [];
      let dim = 0;
      let failed = false;

      for (let i = 0; i < chunks.length; i += this.batchSize) {
        if (signal?.aborted) {
          return { ok: false, reason: "cancelled", indexed: indexedFilesCount, skipped, deleted, chunks: totalChunks };
        }
        const batch = chunks.slice(i, i + this.batchSize);
        const res = await embedTexts(
          batch.map((c) => c.content),
          { model: this.model, host: this.host, prefix: DOC_PREFIX, fetchFn: this.fetchFn }
        );
        if (!res) {
          failed = true;
          break;
        }
        dim = res.dimension;
        allEmbeddings.push(...res.embeddings);
      }

      if (failed || allEmbeddings.length !== chunks.length) {
        return {
          ok: false,
          reason: "embedding_failed",
          indexed: indexedFilesCount,
          skipped,
          deleted,
          chunks: totalChunks,
        };
      }

      delChunks.run(file.rel);
      for (let i = 0; i < chunks.length; i++) {
        const ch = chunks[i];
        const id = `${file.rel}:${ch.line_start}-${ch.line_end}`;
        insertChunk.run(
          id,
          file.rel,
          ch.line_start,
          ch.line_end,
          ch.symbol || "",
          ch.content,
          JSON.stringify(allEmbeddings[i]),
          this.model,
          dim,
          now
        );
      }
      upsertFile.run(file.rel, file.hash, file.mtimeMs, chunks.length, now, this.model, dim);
      indexedFilesCount++;
      totalChunks += chunks.length;
    }

    return { ok: true, indexed: indexedFilesCount, skipped, deleted, chunks: totalChunks };
  }

  async search(query, { topK = this.topK, minSimilarity = this.minSimilarity } = {}) {
    if (!this.enabled || !query) return [];
    const db = this._ensureDb();
    const rows = db
      .prepare("SELECT file_path, line_start, line_end, symbol, content, embedding_json FROM code_chunks")
      .all();
    if (!rows.length) return [];

    const qTokens = new Set(tokenize(query));
    const qEmbRes = await embedTexts([query], {
      model: this.model,
      host: this.host,
      prefix: QUERY_PREFIX,
      fetchFn: this.fetchFn,
    });
    const qVec = qEmbRes?.embeddings?.[0] || null;

    const scored = [];
    for (const row of rows) {
      let semScore = 0;
      if (qVec) {
        try {
          const vec = JSON.parse(row.embedding_json);
          semScore = cosineSimilarity(qVec, vec);
        } catch {
          semScore = 0;
        }
      }

      // Hybrid lexical & exact symbol/filename boost
      const cTokens = tokenize(`${row.file_path} ${row.symbol} ${row.content}`);
      let overlap = 0;
      for (const qt of qTokens) {
        if (cTokens.includes(qt)) overlap += 1;
      }
      const lexScore = qTokens.size > 0 ? overlap / qTokens.size : 0;
      const symbolBoost = row.symbol && qTokens.has(row.symbol.toLowerCase()) ? 0.2 : 0;

      const score = qVec ? 0.72 * semScore + 0.28 * lexScore + symbolBoost : lexScore + symbolBoost;
      if (score >= minSimilarity || symbolBoost > 0) {
        scored.push({
          file_path: row.file_path,
          line_start: row.line_start,
          line_end: row.line_end,
          symbol: row.symbol,
          content: row.content,
          score,
        });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, topK);
  }

  async addMemory(kind, content, source = "session") {
    if (!this.enabled || !content) return false;
    const db = this._ensureDb();
    const res = await embedTexts([content], {
      model: this.model,
      host: this.host,
      prefix: DOC_PREFIX,
      fetchFn: this.fetchFn,
    });
    const vec = res?.embeddings?.[0] || [];
    db.prepare(
      "INSERT INTO project_memories (kind, content, source, embedding_json, created_at) VALUES (?, ?, ?, ?, ?)"
    ).run(kind, String(content).slice(0, 1000), source, JSON.stringify(vec), new Date().toISOString());
    return true;
  }

  async searchMemories(query, topK = 3) {
    if (!this.enabled || !query) return [];
    const db = this._ensureDb();
    const rows = db
      .prepare("SELECT id, kind, content, source, embedding_json, created_at FROM project_memories ORDER BY id DESC LIMIT 100")
      .all();
    if (!rows.length) return [];

    const qEmbRes = await embedTexts([query], {
      model: this.model,
      host: this.host,
      prefix: QUERY_PREFIX,
      fetchFn: this.fetchFn,
    });
    const qVec = qEmbRes?.embeddings?.[0] || null;
    const qTokens = new Set(tokenize(query));

    const scored = rows.map((r) => {
      let sim = 0;
      if (qVec) {
        try {
          const vec = JSON.parse(r.embedding_json);
          if (Array.isArray(vec) && vec.length === qVec.length) {
            sim = cosineSimilarity(qVec, vec);
          }
        } catch {
          sim = 0;
        }
      }
      const mTokens = tokenize(r.content);
      let overlap = 0;
      for (const qt of qTokens) {
        if (mTokens.includes(qt)) overlap++;
      }
      const lex = qTokens.size ? overlap / qTokens.size : 0;
      return { ...r, score: qVec ? 0.75 * sim + 0.25 * lex : lex };
    });

    scored.sort((a, b) => b.score - a.score);
    return scored.filter((m) => m.score >= 0.2).slice(0, topK);
  }

  getStatus() {
    const db = this._ensureDb();
    const filesRow = db.prepare("SELECT COUNT(*) AS cnt, MAX(updated_at) AS last_at, MAX(model) AS model, MAX(dim) AS dim FROM indexed_files").get();
    const chunksRow = db.prepare("SELECT COUNT(*) AS cnt FROM code_chunks").get();
    const memRow = db.prepare("SELECT COUNT(*) AS cnt FROM project_memories").get();
    let dbBytes = 0;
    try {
      dbBytes = fs.statSync(this.dbPath).size;
    } catch {
      dbBytes = 0;
    }
    return {
      enabled: this.enabled,
      model: filesRow?.model || this.model,
      dimension: filesRow?.dim || 0,
      indexedFiles: filesRow?.cnt || 0,
      indexedChunks: chunksRow?.cnt || 0,
      memories: memRow?.cnt || 0,
      lastIndexedAt: filesRow?.last_at || null,
      storageBytes: dbBytes,
      dbPath: this.dbPath,
    };
  }

  clearAll() {
    const db = this._ensureDb();
    db.exec("DELETE FROM code_chunks; DELETE FROM indexed_files; DELETE FROM project_memories;");
  }
}
