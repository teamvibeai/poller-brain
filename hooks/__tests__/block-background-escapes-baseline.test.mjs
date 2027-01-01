#!/usr/bin/env node
// The backgrounding hook on the shared lexer must decide as it did with its own
// inline lexer. Run: node hooks/__tests__/block-background-escapes-baseline.test.mjs
//
// fixtures/background-escapes-baseline.jsonl was recorded by running that
// earlier hook over every payload in its test tables and the commands of the
// deny-list, tokenizer and telemetry suites. The first line lists the denial
// reasons; each other line is [reason index, or null for allow, hook payload].
// Change a row only together with an intended change of the hook's rules.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { scanCommandList } from "../lib/shell-tokenizer.mjs";

const hook = fileURLToPath(new URL("../block-background-escapes.sh", import.meta.url));
const [{ reasons }, ...rows] = readFileSync(new URL("fixtures/background-escapes-baseline.jsonl", import.meta.url), "utf8")
  .trim().split("\n").map((line) => JSON.parse(line));
const bash = (command, extra = {}) => ({ tool_name: "Bash", tool_input: { command, ...extra } });

function run(path, payload) {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", [path]);
    let stdout = "", stderr = "";
    child.stdout.on("data", (data) => { stdout += data; });
    child.stderr.on("data", (data) => { stderr += data; });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(JSON.stringify(payload));
  });
}
const reasonOf = (stdout) => stdout ? JSON.parse(stdout).hookSpecificOutput.permissionDecisionReason : null;

// Old and new decision, including the reason, for every recorded payload.
assert.ok(rows.length > 1000, "baseline is complete");
const differences = [];
let next = 0;
await Promise.all(Array.from({ length: availableParallelism() }, async () => {
  while (next < rows.length) {
    const [index, payload] = rows[next++];
    const { status, stdout, stderr } = await run(hook, payload);
    const expected = index === null ? null : reasons[index];
    if (status !== 0 || stderr || reasonOf(stdout) !== expected) {
      differences.push({ payload, expected, status, stdout, stderr });
    }
  }
}));
assert.deepEqual(differences, [], "decisions differ from the earlier hook");
console.log(`OK: ${rows.length} recorded decisions unchanged`);

// A continuation inside double quotes is joined at the position being read.
for (const command of [
  "printf '%s' \"$\\\n{v:-\"a & b\"}\"",
  "printf '%s' \"$\\\n(\\\n( x & y ))\"",
]) assert.deepEqual(scanCommandList(command), [], command);

assert.deepEqual(scanCommandList("a & coproc b; echo \"$(c &)\""), ["&", "coproc", "&"]);
assert.deepEqual(scanCommandList("a && b |& c 2>&1 &>d; echo 'e &'"), []);
assert.deepEqual(scanCommandList("a & $(b &)", { dataOnly: true }), ["&"]);

// Without a loadable lexer the hook allows what only the lexer could classify.
const dir = mkdtempSync(join(tmpdir(), "background-escapes-"));
try {
  const isolated = join(dir, "with space", "block-background-escapes.sh");
  mkdirSync(join(dir, "with space", "lib"), { recursive: true });
  copyFileSync(hook, isolated);
  const module = join(dir, "with space", "lib", "shell-tokenizer.mjs");
  for (const [state, source] of [
    ["missing", null],
    ["unparseable", "export {"],
    ["without the entry point", "export const unrelated = 1;"],
    ["throwing", "export function scanCommandList() { throw new Error('x'); }"],
  ]) {
    if (source !== null) writeFileSync(module, source);
    for (const [payload, denied] of [
      [bash("cmd &"), false],
      [bash("coproc cmd"), false],
      [bash("cmd", { run_in_background: true }), true],
      [bash("setsid cmd"), true],
      [bash("disown"), true],
    ]) {
      const { status, stdout, stderr } = await run(isolated, payload);
      assert.equal(status, 0, state);
      assert.equal(stderr, "", state);
      assert.equal(stdout !== "", denied, `${state}: ${payload.tool_input.command}`);
    }
  }
  // A path relative to the hook's own directory also finds the module.
  copyFileSync(new URL("../lib/shell-tokenizer.mjs", import.meta.url), module);
  const relative = spawnSync("bash", ["block-background-escapes.sh"], {
    cwd: join(dir, "with space"), input: JSON.stringify(bash("cmd &")), encoding: "utf8",
  });
  assert.notEqual(reasonOf(relative.stdout), null, "relative invocation");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log("OK: lexer load failures fail open");
