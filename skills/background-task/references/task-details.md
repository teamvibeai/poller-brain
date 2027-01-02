# Background task details

Reference text for the [background-task skill](../SKILL.md). Each section is linked from there with
the situation in which to read it; the basic rules for launching and for reading a drop are in the
skill itself.

## Hook limits

**Known limits:** the hook denies command-position `coproc` as backgrounding, but
allows EOF-terminated expandable heredoc substitutions, exotic ANSI-C/Unicode
heredoc delimiters, and syntax the lexer cannot parse (including unmodeled function
compound bodies) by design. Unclassified array words containing bare brackets also
allow their segment, potentially missing executable
substitutions in sibling elements. The scanner denies only when certain so valid
foreground work is not blocked; the Stop hook and this background-task skill remain
the real safety net.

## Process-group cleanup

Completion waits for cleanup of the workload's own process group, even when the direct
command exits normally. If group members remain, the runner sends SIGTERM, allows a
five-second grace, then sends SIGKILL if the group still exists before recording the
terminal result. A timeout's pending escalation keeps its original deadline when the
leader exits. The runner signals only the group created for that workload at spawn;
the launcher still detaches the runner so it survives the launching session ending.

`status` records `workload_pgid=`, `residual_descendants=found` when members remain after
leader exit, and `residual_cleanup_signals=` with the signals delivered to the group.
The terminal drop also reports residual cleanup. These fields describe group cleanup
separately from the leader's exit code and signal; no descendant count is collected.
An already-gone group (`ESRCH`) needs no signal. Permission failures (`EPERM`) and other
cleanup errors are recorded as `group_cleanup_error=` and included in the residual
cleanup report, rather than claiming the descendants were killed.

Descendants that start a new session (for example via `setsid`) escape process-group
cleanup. The runner also cannot reap orphaned zombies; that requires the container's
init/subreaper. Group signals are cleanup attempts, not proof that every process was
reaped. Runner/container death remains subject to the best-effort limits in the skill's [reliability bar](../SKILL.md#reliability-bar-best-effort).

## Opt-in task outcome contract (slice 1)

Process exit, task outcome and notification delivery are independent facts. `rc=0`
means only that the workload exited zero. The launcher returning zero means admission;
the runner returning zero means its own machinery finished. Neither verifies the work.
`terminal_drop` / `WAKE` describes an inbox write, never consumption or downstream work.

Omit `--completion-contract` to retain the existing arbitrary-command behavior,
checkpoint policy, terminal prompt and process/WAKE status bytes. Legacy-only `--list`
output stays unchanged; use `--list --outcomes` to see the explicit `not verified` label.
A mixed listing shows the extra columns for every row, including legacy tasks.

Pass a regular JSON file (at most 64 KiB, no symlink) with this exact supported shape:

```json
{
  "schemaVersion": 1,
  "mode": "evidence-v1",
  "scope": "Prepare the requested local report",
  "expectedOutput": "Report and supporting check results",
  "allowedWorkArea": "/absolute/work/area",
  "acceptance": [{ "id": "report", "required": true, "rule": "manual-review" }],
  "producer": { "adapter": "receipt-v1", "version": "1" },
  "verifierPolicy": "deferred-v1"
}
```

```bash
node bg-task.mjs --name report --completion-contract /absolute/contract.json -- your-command
```

Unknown fields, unsupported versions/policies, wrong types and invalid paths fail
admission before spawn. Scope and expected output must be nonempty single-line strings
of at most 1000 characters. Paths must be absolute and at most 4096 characters.
Acceptance has 1–64 unique IDs (1–64 letters/digits/underscore/hyphen), boolean `required`
values, at least one required criterion, and only `manual-review` rules. Optional
`repository` is exactly `{ "path": "/absolute/repo", "baseHead": "<40 lowercase hex>" }`.
Keep prompts, secrets and environment values out of the contract.

The launcher freezes sanitized scope, policy and optional repository identity in
`contract.json`, with task ID, fresh attempt nonce, a SHA-256 digest of the normalized
contract, and fixed task-relative `completion.v1.json` / `assessment.v1.json` locations.
This record survives launching-session teardown; the runner gets it through the private
spec and exposes its path to the workload as `BG_TASK_CONTRACT_PATH`. Changing/deleting
the original input file cannot redefine the launch. Work-area and repository fields
record intent; this slice does not enforce a filesystem sandbox or verify repository heads.
The nonce prevents accidental mixing; shared-user storage is not authentication.

While running, task outcome is `pending`. After workload exit and existing group cleanup,
the runner writes a separate atomic `assessment.v1.json` bound to the frozen identity:

- Nonzero workload exit, actual signal, timeout or startup failure yields `failed`, even
  if a receipt claims completion. Existing `rc`, `child_rc` and signal meanings stay intact.
- Zero exit without a receipt yields `unverified` / `receipt_missing`.
- Any present receipt yields `unverified` / `verifier_unavailable`. `deferred-v1` does
  **not** parse or validate receipts, artifacts, Codex events, or producer claims. There
  is no `verified_success` path in this slice; `receipt-v1` names the reserved handoff
  protocol, not an installed producer adapter. Manual review is still required.
- Assessment write failure remains bounded (`assessment_write_failed` unless process
  failure takes precedence), and terminal notification is still attempted. A missing
  final assessment from a vanished runner reads as `unverified` / `runner_unavailable`.

Opted-in terminal prompts put the outcome/reason and assessment reference above output;
`--list` shows `MODE`, `TASK_OUTCOME`, `REASON`, `ASSESSMENT` alongside process and `WAKE`.
No receipt content or log text becomes policy. No retry, downstream authorization,
restart attribution or durability guarantee follows from this contract. Verification,
Codex adapters and live/fleet rollout are outside this slice.

## Limiting the log size

One command emitting hundreds of MB fills the shared volume in a single run, while only
~1500 bytes reach any checkpoint or the terminal drop. Redirect or filter the bulk, or cap
the log:

```bash
node "$CLAUDE_CONFIG_DIR/skills/background-task/scripts/bg-task.mjs" \
  --name scrape --ttl 3600 --max-log 5M -- ./chatty-scrape.sh
```

`K` is 1024 bytes and `M` is 1024 K. The command keeps running past the limit and its exit
code is its own. `output.log` keeps the first `--max-log` bytes and a rolling tail of the
last 64 KB, with a line between them saying how many bytes were dropped, so the file can
exceed the limit by 64 KB plus that line. Dropped bytes are gone for good. Truncation is
reported in `status` (`log_dropped_bytes=`), in the `LOG` column of `--list` and in the
terminal message. While a task runs, the `status` and `--list` counts may lag by about 10 s.
`--notify-on` still sees all output, including what the log later drops.

With `--max-log` the command writes into a pipe rather than a file. The limit covers only
what goes to stdout and stderr, not files the command writes itself. A descendant that
leaves the process group and is still writing after the task ends gets a broken pipe.

## Finding tasks you weren't told about

```
$ node bg-task.mjs --list
NAME        STATE     RC  RAN  ENDED                     WAKE     LOG
demo-build  finished  3   0s   2026-07-28T08:23:37.776Z  dropped  42B

1 task, 0 still running
```

Two reasons to reach for this:

- **The drop can fail.** If the terminal write doesn't get through, the task still ran and
  its output is still on disk — but nothing tells you. The `WAKE` column is the one that
  makes that visible:

  | `WAKE` | Meaning |
  |---|---|
  | `dropped` | The terminal write into `.inbox/` succeeded. Either a running session picks it up on its own next check, or the inbox watcher starts one — still not proof it was *read*, that is the strongest claim available. |
  | `FAILED` | The write itself threw — permissions, disk full, missing `.inbox/` parent. We have an answer and it is bad. |
  | `pending` | Terminal state reached, verdict not recorded yet — the write is synchronous, so this is process-scheduling slack, not a network round trip. |
  | `NONE` | The runner is gone and never recorded a verdict — no drop is coming. Not "not yet". Either it vanished mid-command (`STATE=abandoned` or `interrupted`), or it recorded the end and died before writing the drop. Read the result out of the task dir. |
  | `dry-run` | `--dry-run`; nothing was written to the real inbox. |

  The `STATE` column answers a different question — whether the task is still alive:

  | `STATE` | Meaning |
  |---|---|
  | `running` | No terminal line yet **and** the runner's pid is alive, within its TTL. |
  | `finished` / `timed-out` | The runner said so itself. |
  | `crashed` | The runner failed after the command ran; no terminal drop was sent. |
  | `interrupted` | The poller marked it at boot: a restart killed it before it ended. |
  | `abandoned` | No terminal line and no runner behind it — usually a poller restart, which takes in-flight tasks with it. Whatever the command wrote before the kill is still on disk. |
  | `unknown` | No status file at all: either a task milliseconds old, or one orphaned before it wrote a line. |

  `abandoned` exists because the absence of a terminal line does **not** mean "still
  running". A restarted poller leaves dirs no runner will ever finish; reading those as
  running would make them running forever, and the number would grow with every restart —
  including in the "N other background tasks" line of every terminal drop.

  Process completion, verified task outcome and notification delivery are separate
  facts. An old task directory supplies no task verification, even when `RC=0`.
- **Running tasks are otherwise invisible.** Without this there is no way to see what is
  in flight for this channel short of reading `ps`.

`--list` is read-only and needs only `TEAMVIBE_CHANNEL_ID` — no API token, so it works
from any session.

## Interim output

**Checkpoints are quiet by default** ([poller-brain#549](https://github.com/teamvibeai/poller-brain/issues/549)).
With no checkpoint flags, there are **zero interim drops**, even for chatty tasks. Output
is still captured in full in `output.log`, and completion, failure, or timeout still gets
one terminal result through the existing best-effort delivery path.

Interim checkpoints use the same `.inbox/` mechanism as the terminal drop and can wake an
idle agent. Opt in only when the output is useful before the task ends:

- `--notify-on REGEX`: immediately flush new output when it matches a pattern. Unrelated
  chatter stays quiet unless you also enable interval or eager checkpoints.
- `--checkpoint-interval N`: flush new output no more often than every N seconds.
- `--eager-checkpoints`: flush after a quiet period or at the TTL-derived ceiling.

Checkpoint-driven custom `set_status` text cannot provide a persistent live progress
indicator: subsequent tool calls overwrite it, and checkpoints do not keep a session
active between wakes. Making `set_status` the final tool call of the turn only avoids
that later tool-call overwrite; it does not guarantee persistence after the turn ends
(see the Slack skill's [set_status section](../../slack/SKILL.md#set_status--set-typing-indicator)).
Keep quiet checkpoints as the default; opt in for useful interim output and send a normal
progress reply only when appropriate to the task's output instructions.

**Tasks awaiting device authentication or confirmation must explicitly request interim
visibility** with notify, eager, or interval checkpoints; otherwise the prompt stays in
`output.log` until the terminal result. For example:

```bash
node bg-task.mjs --name device-auth --ttl 900 --notify-on 'https://|code:|confirm' \
  -- your-device-auth-command
```

`--notify-on` is independent of the checkpoint mode and works with default quiet mode,
explicit `--quiet-checkpoints`, interval, or eager mode. Matches are checked on a short
poll (normally every 300 ms), and a match flushes immediately. No mode sends empty
checkpoints just because a timer expired.

All output is scanned once, independently of checkpoints, so a match is reported even when
much more output follows it at once. The checkpoint shows the matching line with a little
context, ahead of the latest output if the match is no longer in it. Several matches found in
one check share one checkpoint (with many, only some are shown). A match first seen after the
task ended arrives in the final result or in its own checkpoint just before it.

- `^` and `$` match at the start and end of each line.
- A line (or a multi-line match) longer than 4096 characters may be missed.
- One check scans at most 8 MB; the rest is scanned at the next check.

### Fast interim visibility: `--eager-checkpoints`

Opt into fast interim output: a checkpoint fires on whichever of these comes first,
and only when there is new output.

- **Quiet period.** Once 1.5 s pass with no new output, whatever accumulated is flushed
  immediately. This is what gets key data out fast — a device-auth URL, a confirmation
  prompt — because a command almost always pauses right after printing something that
  needs a reply.
- **Ceiling.** A command that never goes quiet would otherwise starve the quiet-period
  trigger forever, so there's also a hard cap: `clamp(--ttl / 8, 60s, 10min)`.
- **Nothing new → nothing sent.** Both triggers only fire when there's unflushed output.

Use this for a task whose caller actually reads along as it runs and wants the first
useful line soon after a pause in output.
Mutually exclusive with `--quiet-checkpoints` and `--checkpoint-interval` — pick one
trigger mode.

### Explicit quiet mode: `--quiet-checkpoints`

This explicitly selects the default: no automatic interim checkpoints. `--notify-on`
matches still flush immediately if you also pass it. Use notify-only or explicit quiet
plus notify when only a specific line is worth an interim wake.

Without `--notify-on`, both omitted checkpoint flags and `--quiet-checkpoints` mean
**zero interim checkpoints**. The full `output.log` record and the terminal result remain
available. Quiet mode is appropriate for builds, polling loops, and progress bars where
only completion matters.

Explicit `--quiet-checkpoints` is mutually exclusive with `--checkpoint-interval` and
`--eager-checkpoints`. The default does not conflict with either opt-in flag.

### Choosing your own cadence: `--checkpoint-interval SECONDS`

`--checkpoint-interval N` opts into periodic checkpoints: flush no more often than every
N seconds, and only when there is unflushed output. It uses neither the eager debounce
nor the TTL-derived ceiling. Use it for a long `codex exec` run where periodic status
every minute is useful.

- Must be a positive integer, and strictly less than `--ttl` — an interval that can only
  fire at or after the TTL kill isn't a periodic trigger, it's a confusing way to spell
  `--quiet-checkpoints`.
- `--notify-on` still bypasses it exactly as before — a pattern match flushes immediately
  regardless of how much of the interval has elapsed.
- The terminal drop is unaffected, as always.
- **Mutually exclusive with `--quiet-checkpoints` and `--eager-checkpoints`.** Passing more
  than one trigger-mode flag is a usage error at launch time (non-zero exit, clear message)
  rather than silently picking one — "suppress everything", "flush every N seconds", and
  "restore the eager debounce+ceiling" each answer a different question, and guessing which
  one you meant risks masking a copy-paste mistake in a task nobody is watching live.

```bash
node bg-task.mjs --name codex-run --ttl 3600 --checkpoint-interval 60 \
  --stdin-file /tmp/codex-prompt.txt -- codex exec -
```

Each checkpoint carries only what's new since the last one (capped like the terminal
tail — truncated from the middle, announced when it happens), not the whole log again, so
checkpoints don't grow relative to how long the task has been running. `output.log` always
has the full record regardless of what made it into a checkpoint.

## How delivery works (and what not to try)

Every drop — checkpoint or terminal — is a JSON file written straight into
`.inbox/<INBOX_THREAD_ID>/new/` in the brain's own working tree, the same envelope
`inbox-manager.ts`'s `writeMessage()` produces. From there it's the platform's normal inbox
path: a session still running for that thread picks it up on its own next check; an idle
one gets started by the poller's inbox watcher (`teamvibe.ai#250`) — no scheduled-message
API call, no artificial delay, no risk of a *guaranteed* second session the way the old
scheduled-message design had (the wake there always minted a fresh thread id — see
`teamvibe.ai#232` / root cause `teamvibe.ai#247` — a whole failure mode this design does
not have, because the drop and the running session share the same thread).

`INBOX_THREAD_ID` must be the exact value the poller stamped for this session
(`claude-spawner.ts`) — it's the only threadId shape the watcher's `parseSlackThreadId`
accepts. There is no override: the whole reason `--channel` used to exist (redirect the
reply elsewhere) doesn't apply anymore, since a drop can only ever land in the thread it's
written into.

## Self-test

```bash
cd "$CLAUDE_CONFIG_DIR/skills/background-task/scripts"
node bg-task.test.mjs                       # fast cases, ~5 s, no network
node bg-task-runner.test.mjs                # runner/launcher and inbox regressions
node __tests__/process-group-cleanup.test.mjs # fast process-group cleanup and TTL cases
node __tests__/completion-contract.test.mjs # opt-in admission/outcome/compatibility (CI-selected)
BG_TASK_TEST_SLOW=1 node bg-task.test.mjs   # + real TTL-kill case, ~35 s
```

All cases run with `--dry-run`; nothing is posted to the API.
