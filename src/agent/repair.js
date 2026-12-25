// Küçük modellerin araç adı / parametre hatalarını onarır (Python: agent/repair.py ile aynı mantık).

export const TOOL_ALIASES = {
  create_file: "write_file", createfile: "write_file", save_file: "write_file", writefile: "write_file",
  write: "write_file", new_file: "write_file", make_file: "write_file",
  update_file: "edit_file", modify_file: "edit_file", replace_in_file: "edit_file", str_replace: "edit_file",
  editfile: "edit_file", edit: "edit_file",
  open_file: "read_file", cat: "read_file", view_file: "read_file", readfile: "read_file", read: "read_file",
  ls: "list_dir", list_files: "list_dir", list_directory: "list_dir", listdir: "list_dir", dir: "list_dir",
  find_files: "glob", search_files: "glob", search: "grep", find_text: "grep",
  shell: "run_shell", bash: "run_shell", run_command: "run_shell", execute: "run_shell",
  exec: "run_shell", terminal: "run_shell", cmd: "run_shell", run: "run_shell",
  delegate: "delegate_task",
};

export const ARG_ALIASES = {
  path: ["file_path", "filepath", "filename", "file_name", "file", "dir", "directory", "folder", "dir_path", "name"],
  content: ["text", "code", "contents", "data", "body", "file_content", "file_contents", "source"],
  old_str: ["old", "old_string", "old_text", "search", "find", "original", "target", "before"],
  new_str: ["new", "new_string", "new_text", "replace", "replacement", "replace_with", "after", "content", "code", "text", "updated"],
  command: ["cmd", "shell_command", "bash", "script", "commands"],
  pattern: ["query", "regex", "glob_pattern", "search", "text", "keyword"],
  task: ["description", "instruction", "prompt", "goal", "request"],
  task_description: ["task", "description", "instruction", "prompt", "goal"],
  query: ["q", "search", "text", "question", "pattern"],
};

const norm = (s) => String(s).trim().toLowerCase().replace(/[-\s]/g, "_").replace(/[^a-z0-9_]/g, "");

function similarity(a, b) {
  // Basit Levenshtein tabanlı benzerlik (0..1)
  const m = a.length, n = b.length;
  if (!m || !n) return 0;
  const dp = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return 1 - dp[m][n] / Math.max(m, n);
}

export function resolveToolName(name, validNames) {
  if (typeof name !== "string" || !name.trim()) return null;
  const valid = [...validNames];
  if (valid.includes(name)) return name;
  const n = norm(name);
  for (const v of valid) if (norm(v) === n) return v;
  const alias = TOOL_ALIASES[n];
  if (alias && valid.includes(alias)) return alias;
  const squashed = n.replace(/_/g, "");
  for (const v of valid) if (v.replace(/_/g, "") === squashed) return v;
  let best = null, bestScore = 0.82;
  for (const v of valid) {
    const s = similarity(n, norm(v));
    if (s >= bestScore) { best = v; bestScore = s; }
  }
  return best;
}

function propType(schema) {
  if (schema?.type) return schema.type;
  for (const sub of schema?.anyOf || []) if (sub.type && sub.type !== "null") return sub.type;
  return "any";
}

function coerce(value, type) {
  try {
    if (type === "integer" && typeof value === "string" && /^-?\d+$/.test(value.trim())) return parseInt(value.trim(), 10);
    if (type === "integer" && typeof value === "number" && Number.isInteger(value)) return value;
    if (type === "number" && typeof value === "string" && value.trim() !== "" && !Number.isNaN(Number(value))) return Number(value);
    if (type === "boolean" && typeof value === "string") {
      const low = value.trim().toLowerCase();
      if (["true", "evet", "yes", "1"].includes(low)) return true;
      if (["false", "hayır", "hayir", "no", "0"].includes(low)) return false;
    }
    if (type === "string" && typeof value === "number") return String(value);
    if (type === "string" && Array.isArray(value) && value.every((v) => typeof v === "string")) return value.join("\n");
    if ((type === "array" || type === "object") && typeof value === "string") return JSON.parse(value);
  } catch { /* değeri olduğu gibi bırak */ }
  return value;
}

export function repairArgs(args, schema) {
  const params = schema?.parameters || {};
  const props = params.properties || {};
  const required = params.required || [];
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    if (typeof args === "string" && required.length === 1) return { [required[0]]: args };
    return {};
  }
  if (!Object.keys(props).length) return args;

  const fixed = {};
  const leftovers = {};
  for (const [k, v] of Object.entries(args)) (k in props ? fixed : leftovers)[k] = v;

  for (const real of Object.keys(props)) {
    if (real in fixed) continue;
    let hit = (ARG_ALIASES[real] || []).find((a) => a in leftovers);
    if (!hit) hit = Object.keys(leftovers).find((k) => norm(k) === norm(real));
    if (hit) { fixed[real] = leftovers[hit]; delete leftovers[hit]; }
  }

  const missing = required.filter((r) => !(r in fixed));
  const left = Object.keys(leftovers);
  if (missing.length === 1 && left.length === 1) {
    fixed[missing[0]] = leftovers[left[0]];
  }
  for (const [k, v] of Object.entries(fixed)) fixed[k] = coerce(v, propType(props[k]));
  return fixed;
}

// ---------------------------------------------------------------------------
// v0.5: doğrulama + anlaşılır hata mesajları (ufak modeller hatadan öğrenir,
// ama yalnızca hata mesajı NE yapacağını açıkça söylüyorsa).
// ---------------------------------------------------------------------------

const EXAMPLE_VALUES = {
  path: "src/app.js", content: "...", old_str: "eski metin", new_str: "yeni metin",
  command: "ls", pattern: "*.js", start_line: 1, end_line: 40, task_description: "...", query: "login",
};

export function usageExample(tool) {
  const props = tool?.parameters?.properties || {};
  const required = tool?.parameters?.required || [];
  const args = {};
  for (const k of required) args[k] = EXAMPLE_VALUES[k] ?? "...";
  if (!Object.keys(args).length) {
    const first = Object.keys(props)[0];
    if (first) args[first] = EXAMPLE_VALUES[first] ?? ".";
  }
  return `<tool_call>\n${JSON.stringify({ name: tool.name, arguments: args })}\n</tool_call>`;
}

// Çağrıyı çalıştırmadan önce eksik/boş/yanlış tipli zorunlu parametreleri yakalar.
// Sorun yoksa null, varsa modele gösterilecek mesajı döndürür.
export function validateToolArgs(tool, args) {
  const props = tool?.parameters?.properties || {};
  const required = tool?.parameters?.required || [];
  const a = args && typeof args === "object" ? args : {};
  const problems = [];
  for (const k of required) {
    const v = a[k];
    if (v === undefined || v === null) problems.push(`missing '${k}'`);
    else if (typeof v === "string" && v === "" && k !== "content" && k !== "new_str") problems.push(`'${k}' is empty`);
  }
  for (const [k, v] of Object.entries(a)) {
    const t = props[k]?.type;
    if (t === "string" && v !== undefined && v !== null && typeof v !== "string") problems.push(`'${k}' must be a string`);
    if (t === "integer" && v !== undefined && v !== null && !Number.isInteger(v)) problems.push(`'${k}' must be an integer`);
  }
  if (!problems.length) return null;
  const sig = Object.keys(props).map((k) => (required.includes(k) ? k : `${k}?`)).join(", ");
  return (
    `Error: invalid arguments for '${tool.name}': ${problems.join("; ")}.\n` +
    `Usage: ${tool.name}(${sig})\nExample:\n${usageExample(tool)}`
  );
}

export function suggestTools(name, validNames, max = 3) {
  const n = norm(name);
  const scored = [...validNames]
    .map((v) => ({ v, s: similarity(n, norm(v)) + (norm(v).includes(n) || n.includes(norm(v)) ? 0.3 : 0) }))
    .sort((x, y) => y.s - x.s)
    .filter((x) => x.s >= 0.4)
    .slice(0, max)
    .map((x) => x.v);
  return scored;
}

// Ayrıştırılamayan bir araç çağrısı için modele ÖZGÜL bir düzeltme mesajı üretir.
// (Genel "geçersiz biçim" yerine: hangi araç yok / JSON neden bozuk.)
export function diagnoseToolCallText(text, validNames) {
  const valid = [...validNames];
  const nameM = /["']?(?:name|tool|function)["']?\s*[:=]\s*["']([A-Za-z0-9_\-. ]+)["']/i.exec(text)
    || /<function\s*=\s*([A-Za-z0-9_]+)/i.exec(text);
  if (nameM) {
    const raw = nameM[1].trim();
    if (!resolveToolName(raw, valid)) {
      const sugg = suggestTools(raw, valid);
      const hint = sugg.length ? ` Did you mean ${sugg.map((s) => `'${s}'`).join(" or ")}?` : "";
      return `Error: tool '${raw}' does not exist.${hint} Available tools: ${valid.slice(0, 8).join(", ")}. Call one of them using <tool_call>{"name": "...", "arguments": {...}}</tool_call>.`;
    }
  }
  const body = (/<tool_call>([\s\S]*)$/i.exec(text)?.[1] || "").trim();
  if (body.startsWith("{")) {
    try { JSON.parse(body.replace(/<\/tool_call>[\s\S]*$/i, "")); }
    catch (e) {
      const multi = /"(?:content|new_str|command)"\s*:\s*"[^"]*\n/.test(body);
      return (
        `Error: your tool call is not valid JSON (${String(e.message).slice(0, 80)}). ` +
        (multi ? "Do not put real line breaks inside strings: write \\n instead. " : "") +
        'Escape double quotes inside strings as \\". Return ONE <tool_call> with {"name": ..., "arguments": {...}}.'
      );
    }
  }
  return null;
}
