#!/bin/bash
# PreToolUse hook: deny Bash(run_in_background: true), manual setsid/disown
# detachment and plain shell backgrounding; use background-task (bg-task.mjs).
#
# Scanner contract: deny only when certain; uncertain segments allow silently.
# Lexing lives in lib/shell-tokenizer.mjs (scanCommandList, which documents the
# syntax it reads and its known limits); this file only decides. Deny:
# command-list &, command-position coproc, plus the independent setsid/disown
# text checks and run_in_background flag, which need no lexer. A lexer that
# cannot be loaded or fails allows the command. Denials keep exit 0 and stdout
# JSON; allowed calls emit nothing.
# Allowing uncertainty avoids blocking valid work; the Stop hook and
# background-task skill remain the safety net.
#
# Why: two independent bare `claude -p` tests (2026-09-22, poller-brain#478
# thread) confirmed run_in_background never survives past the end of the
# current turn -- Claude Code's own internal task manager kills it itself
# the moment the turn ends, regardless of our poller's watchdog or output
# format. An agent reaching for it to wait on something with an external
# waiting party (CI watch, deploy watch) silently loses the result. bg-task
# is the only path proven to survive, because it detaches via setsid into
# its own process group -- outside the reach of the session's own cleanup.
#
# setsid/disown typed directly into a plain Bash command is the same trick
# done by hand, without bg-task's safety net: no TTL, no tracking, no
# .inbox delivery. Worse than run_in_background -- it neither reports a
# result nor ever gets cleaned up, becoming a permanent untracked leak on
# shared poller storage. Plain shell backgrounding (including `nohup cmd &`)
# is blocked too (poller-brain#546): those children stay in the session's
# process group and die with turn/session cleanup, silently losing work.
# Foreground nohup alone is still allowed.
#
# Command-string pattern matching is not airtight (obfuscation is possible
# in principle) -- acceptable here since agents aren't adversarial, just
# reaching for familiar Unix patterns. See poller-brain#488.

case $0 in */*) dir=${0%/*} ;; *) dir=. ;; esac

node -e '
let data = "";
process.stdin.on("data", (d) => { data += d; });
process.stdin.on("end", async () => {
  let input;
  try {
    input = JSON.parse(data);
  } catch {
    process.exit(0);
  }

  if (input?.tool_name !== "Bash") process.exit(0);

  const toolInput = input.tool_input || {};
  if (typeof toolInput.command !== "string") process.exit(0);
  const command = toolInput.command;

  const deny = (reason) => {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    }));
    process.exit(0);
  };

  if (toolInput.run_in_background === true) {
    deny(
      "Bash(run_in_background: true) never survives past the end of this turn " +
      "-- Claude Code kills it itself the moment the turn ends (confirmed " +
      "empirically, poller-brain#478/#488). Use the background-task skill " +
      "(bg-task.mjs) for anything that needs to outlive this turn."
    );
    return;
  }

  if (/\bsetsid\b/.test(command) || /\bdisown\b/.test(command)) {
    deny(
      "setsid/disown manually re-implements the detachment trick bg-task " +
      "uses internally, without its safety net (no TTL, no tracking, no " +
      "delivery) -- the process escapes cleanup but never reports a " +
      "result, becoming a permanent untracked leak. Use the background-task " +
      "skill (bg-task.mjs) instead."
    );
    return;
  }

  let launches;
  try {
    const path = require("path").resolve(process.argv[1]);
    const { scanCommandList } = await import(require("url").pathToFileURL(path).href);
    launches = scanCommandList(command);
  } catch {
    process.exit(0);
  }

  // Every reported token ("&" or "coproc") launches a background job.
  if (launches.length > 0) {
    deny(
      "Plain shell backgrounding (cmd &, including nohup cmd &) dies with " +
      "turn/session cleanup and can silently lose work (poller-brain#546). " +
      "Use the background-task skill (bg-task.mjs) for anything that needs " +
      "to outlive this turn."
    );
    return;
  }

  process.exit(0);
});
' "$dir/lib/shell-tokenizer.mjs"
