/**
 * Local count of memory write outcomes: one "<UTC time> <script> <outcome>" line
 * per call in `teamvibe-memory-writes.log` in the brain's common git directory.
 * Never add the note, a key, a path or an error text. Best effort: any failure
 * here is swallowed so the calling script behaves as without it.
 */

import * as fs from "fs";
import * as path from "path";
import { execFileSync } from "node:child_process";
import { resolveBrainRoot } from "./brain-root.js";

const LOG_NAME = "teamvibe-memory-writes.log";
const MAX_BYTES = 64 * 1024;

export function recordWrite(
  script: "log" | "mem",
  outcome: "written" | "refused_cap" | "error"
): void {
  try {
    const root = resolveBrainRoot();
    // An inherited GIT_DIR would point at some other repository than the brain.
    const env = { ...process.env };
    delete env.GIT_DIR;
    delete env.GIT_COMMON_DIR;
    const gitDir = execFileSync("git", ["-C", root, "rev-parse", "--git-common-dir"], {
      env, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000,
    }).replace(/\r?\n$/, "");
    const file = path.resolve(root, gitDir, LOG_NAME);
    const line = `${new Date().toISOString()} ${script} ${outcome}\n`;

    if (!fs.existsSync(file) || fs.statSync(file).size <= MAX_BYTES) {
      fs.appendFileSync(file, line);
      return;
    }

    // Keep the newest half, cut at a line boundary; rename so no reader or
    // writer ever sees a partly rewritten file.
    const old = fs.readFileSync(file, "utf-8");
    const kept = old.slice(old.indexOf("\n", Math.floor(old.length / 2)) + 1);
    const temp = `${file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(temp, kept + line);
      fs.renameSync(temp, file);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  } catch {
    // Best effort by design.
  }
}
