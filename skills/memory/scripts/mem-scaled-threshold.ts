#!/usr/bin/env npx tsx
/**
 * Compute the structural/entry-count-scaled byte threshold for MEM_REGISTRY.md,
 * LEARNINGS.md or PREFERENCES.md and report whether the file is currently over it.
 * See lib/mem-scaled-threshold-core.ts for the rationale
 * (poller-brain#324, poller-brain#300, poller-brain#536).
 *
 * Read-only — never writes. Used by consolidate SKILL.md Step 5c (preflight)
 * and Step 9b (Memory Metrics table) in place of the old flat "wc -c vs
 * 5000" check for these files. For PREFERENCES.md the result is advisory only.
 *
 * Usage:
 *   npx tsx mem-scaled-threshold.ts --mode registry   # memory/MEM_REGISTRY.md
 *   npx tsx mem-scaled-threshold.ts --mode learnings  # memory/core/LEARNINGS.md
 *   npx tsx mem-scaled-threshold.ts --mode preferences  # memory/core/PREFERENCES.md
 */

import * as fs from "fs";
import { brainPath } from "./lib/brain-root.js";
import { countLearningsEntries } from "./lib/mem-learnings-trim-core.js";
import {
  evaluateRegistry,
  evaluate,
  countPreferencesEntries,
  PREFERENCES_OVERHEAD_BYTES,
  PREFERENCES_PER_ENTRY_BYTES,
  BASE_FLOOR_BYTES,
  LEARNINGS_OVERHEAD_BYTES,
  LEARNINGS_PER_ENTRY_BYTES,
  REGISTRY_OVERHEAD_BYTES,
} from "./lib/mem-scaled-threshold-core.js";

const mode = process.argv.includes("--mode")
  ? process.argv[process.argv.indexOf("--mode") + 1]
  : null;

if (mode !== "registry" && mode !== "learnings" && mode !== "preferences") {
  console.error('Usage: mem-scaled-threshold.ts --mode registry|learnings|preferences');
  process.exit(1);
}

const label = {
  registry: "MEM_REGISTRY.md",
  learnings: "LEARNINGS.md",
  preferences: "PREFERENCES.md",
}[mode];
const filePath = brainPath(mode === "registry" ? `memory/${label}` : `memory/core/${label}`);

if (!fs.existsSync(filePath)) {
  const result = mode === "registry" ? evaluateRegistry("")
    : { sizeBytes: 0, entryCount: 0, threshold: BASE_FLOOR_BYTES, overCap: false };
  console.log(`${label}: does not exist — skip.`);
  console.log(JSON.stringify(result));
  process.exit(0);
}

const text = fs.readFileSync(filePath, "utf-8");
if (mode === "preferences") {
  const result = evaluate(text, countPreferencesEntries(text),
    PREFERENCES_OVERHEAD_BYTES, PREFERENCES_PER_ENTRY_BYTES);
  const note = text.trim() === "" ? " File is empty."
    : result.entryCount === 0 ? ` No recognisable entries; the ${BASE_FLOOR_BYTES}B floor applies.`
    : "";
  console.log(`${label}: ${result.sizeBytes}B, ${result.entryCount} entries, threshold ${result.threshold}B ` +
    `(= max(${BASE_FLOOR_BYTES}, ${PREFERENCES_OVERHEAD_BYTES} + ${result.entryCount}*${PREFERENCES_PER_ENTRY_BYTES})) — ` +
    `${result.overCap ? "OVER CAP ⚠️ review with the owner of the brain, do not trim" : "OK ✅"}.${note}`);
  console.log(JSON.stringify(result));
} else if (mode === "registry") {
  const result = evaluateRegistry(text);
  console.log(`${label}: ${result.sizeBytes}B, ${result.entryCount} rows, threshold ${result.threshold}B ` +
    `(= max(${BASE_FLOOR_BYTES}, ${REGISTRY_OVERHEAD_BYTES} + ${result.rowBudgetBytes} row budget); ${result.pointerRows} pointer rows, ` +
    `${result.structuralExtraBytes}B structural extra) — ${result.overCap ? "OVER CAP ⚠️" : "OK ✅"}`);
  for (const diagnostic of result.diagnostics) console.log(`Line ${diagnostic.line}: ${diagnostic.reason}`);
  console.log(JSON.stringify(result));
} else {
  const result = evaluate(text, countLearningsEntries(text), LEARNINGS_OVERHEAD_BYTES, LEARNINGS_PER_ENTRY_BYTES);
  console.log(`${label}: ${result.sizeBytes}B, ${result.entryCount} entries, threshold ${result.threshold}B ` +
    `(= max(5000, ${LEARNINGS_OVERHEAD_BYTES} + ${result.entryCount}*${LEARNINGS_PER_ENTRY_BYTES})) — ${result.overCap ? "OVER CAP ⚠️" : "OK ✅"}`);
  console.log(JSON.stringify(result));
}
