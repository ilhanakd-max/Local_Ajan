#!/usr/bin/env -S node --no-warnings
const _origEmitWarning = process.emitWarning.bind(process);
process.emitWarning = (warning, ...args) => {
  const msg = typeof warning === "string" ? warning : warning?.message || "";
  if (msg.includes("SQLite is an experimental feature")) return;
  return _origEmitWarning(warning, ...args);
};

import { main } from "../src/cli.js";

main().catch((err) => {
  console.error("Fatal error:", err?.message || err);
  process.exit(1);
});
