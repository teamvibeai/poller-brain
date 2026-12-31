#!/bin/bash
# Read-only completion check shared by Step 0 and maintenance-guard.sh.
# The durable start marker precedes checkpoints, reports and cadence.
# Exit 0 = complete/no unfinished evidence, 1 = unfinished, 2 = inspect unknown history.
# JSON is consumed by the platform. Evidence may live in Step 12a's checkpoint
# even when the final marker's tree no longer contains the JSON.
BRAIN_DIR="${1:-.}"
export GIT_OPTIONAL_LOCKS=0  # detection must not refresh or rewrite the index
SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPAIR_GUIDANCE='unfinished consolidation cycle — inspect, then run `consolidation-marker.sh repair`'
unknown() {
  local guidance='inspect before citing'
  if [ "${MARKER_STATUS:-0}" -ne 0 ]; then
    guidance=$REPAIR_GUIDANCE
  fi
  echo "consolidation_state: unknown ($1; $guidance)"
  exit 2
}
unfinished() {
  if [ "$MARKER_STATUS" -eq 1 ]; then
    echo "consolidation_state: blocked ($1; $2; $REPAIR_GUIDANCE)"
  else
    echo "consolidation_state: blocked (unfinished consolidation cycle — inspect checkpoint history and reports; $1; $2)"
  fi
  exit 1
}
pair_in_commit() {
  git -C "$BRAIN_DIR" cat-file -e "$1:reports/$2-memory-consolidation.md" 2>/dev/null &&
    git -C "$BRAIN_DIR" cat-file -e "$1:reports/$2-memory-consolidation.json" 2>/dev/null
}
history_in_commit() {
  node "$SCRIPT_DIR/consolidation-history.mjs" "$BRAIN_DIR" "$3" --committed "$1" "$2" "${START_HEAD:-}" 2>&1
}
final_for_date() {
  local candidates
  candidates=$(git -C "$BRAIN_DIR" log --format='%H %s' --extended-regexp \
    --grep="^chore: consolidate memory \($1\)$" "${2:-HEAD}" 2>/dev/null) || return 2
  printf '%s\n' "$candidates" | awk -v subject="chore: consolidate memory ($1)" \
    'substr($0, index($0, " ") + 1) == subject { print $1; exit }'
}
if ! git -C "$BRAIN_DIR" rev-parse --verify HEAD >/dev/null 2>&1; then
  unknown "git history unavailable"
fi
MARKER_OUTPUT=$(bash "$(dirname "${BASH_SOURCE[0]}")/consolidation-marker.sh" inspect "$BRAIN_DIR")
MARKER_STATUS=$?
HISTORY_RANGE=HEAD
if [ "$MARKER_STATUS" -eq 1 ]; then
  read -r _ MARKER_DATE START_HEAD _ <<< "$MARKER_OUTPUT"
  if ! git -C "$BRAIN_DIR" cat-file -e "$START_HEAD^{commit}" 2>/dev/null ||
     ! git -C "$BRAIN_DIR" merge-base --is-ancestor "$START_HEAD" HEAD 2>/dev/null; then
    unknown "start marker HEAD unavailable or outside current history; do not start a fresh cycle"
  fi
  HISTORY_RANGE="$START_HEAD..HEAD"
elif [ "$MARKER_STATUS" -ne 0 ]; then
  unknown "$MARKER_OUTPUT; do not start a fresh cycle"
fi
# An automatic recovery commit closes the reports it holds and, without a
# marker, all earlier checkpoints and finals.
RECOVERIES=$(git -C "$BRAIN_DIR" log --format='%H %s' --extended-regexp \
  --grep='^chore: consolidate memory recovery \(' HEAD 2>/dev/null) || unknown "cannot read recovery history"
RECOVERED=$(printf '%s\n' "$RECOVERIES" | sed -nE '/^[0-9a-f]+ chore: consolidate memory recovery \([0-9-]+\) from [0-9a-f]+$/{s/ .*//;p;q;}')
if [ "$MARKER_STATUS" -eq 0 ] && [ -n "$RECOVERED" ]; then
  HISTORY_RANGE="$RECOVERED..HEAD"
fi
# True when this date's report is unchanged since the recovery commit.
closed_by_recovery() {
  local report="reports/$1-memory-consolidation.md"
  [ -n "$RECOVERED" ] && git -C "$BRAIN_DIR" cat-file -e "$RECOVERED:$report" 2>/dev/null &&
    git -C "$BRAIN_DIR" diff --quiet "$RECOVERED" HEAD -- "$report" 2>/dev/null
}
# git --grep also searches commit bodies; filter subjects before selecting.
if ! CANDIDATES=$(git -C "$BRAIN_DIR" log --format='%H %s' --extended-regexp \
  --grep='^chore: consolidate memory checkpoint \([0-9]{4}-[0-9]{2}-[0-9]{2}\)' "$HISTORY_RANGE" 2>/dev/null); then
  unknown "cannot read checkpoint history"
fi
CHECKPOINT=$(printf '%s\n' "$CANDIDATES" | sed -nE '/^[0-9a-f]+ chore: consolidate memory checkpoint \([0-9]{4}-[0-9]{2}-[0-9]{2}\)/{p;q;}') || unknown "cannot parse checkpoint history"
if [ -z "$CHECKPOINT" ] && [ "$MARKER_STATUS" -eq 0 ] && [ -z "$RECOVERED" ]; then
  SHALLOW=$(git -C "$BRAIN_DIR" rev-parse --is-shallow-repository 2>/dev/null) || unknown "cannot determine history depth"
  if [ "$SHALLOW" = true ]; then
    unknown "shallow history without a visible checkpoint"
  fi
  [ "$SHALLOW" = false ] || unknown "cannot determine history depth"
fi

# Uncommitted report drafts precede cadence even without a checkpoint. Ignore
# only the expected deletion of consumed JSON, never markdown or JSON edits.
REPORT_STATUS=$(git -C "$BRAIN_DIR" status --porcelain --untracked-files=all -- reports/ 2>/dev/null) || unknown "cannot inspect report changes"
DIRTY=""
if [ -n "$REPORT_STATUS" ]; then
  DIRTY=$(printf '%s\n' "$REPORT_STATUS" | awk '
  substr($0, 4) ~ /^reports\/[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]-memory-consolidation\.(md|json)$/ &&
  !(substr($0, 1, 2) ~ /^ D$|^D $/ && $0 ~ /\.json$/) { print }
') || unknown "cannot parse report changes"
fi
if [ -n "$DIRTY" ]; then
  unfinished "in progress" "uncommitted report changes; inspect and reconcile report drafts"
fi

CHECKPOINT_SHA=${CHECKPOINT%% *}
if [ "$MARKER_STATUS" -eq 1 ] && [ -n "$CHECKPOINT_SHA" ]; then
  git -C "$BRAIN_DIR" merge-base --is-ancestor "$START_HEAD" "$CHECKPOINT_SHA" 2>/dev/null ||
    unknown "checkpoint is outside the start marker's cycle history; do not start a fresh cycle"
fi
CYCLE_DATE=$(printf '%s\n' "$CHECKPOINT" | sed -nE 's/.*checkpoint \(([0-9]{4}-[0-9]{2}-[0-9]{2})\).*/\1/p') || unknown "cannot parse checkpoint date"
if [ "$MARKER_STATUS" -eq 1 ]; then
  if [ -n "$CYCLE_DATE" ] && [ "$CYCLE_DATE" != "$MARKER_DATE" ]; then
    unknown "checkpoint date conflicts with start marker; inspect existing work; do not start a fresh cycle"
  fi
  CYCLE_DATE=$MARKER_DATE
fi
TODAY=$(date -u +%F) || unknown "cannot determine report date"
# Support committed legacy completions without checkpoints, but a checkpoint-free
# report draft (even committed under another subject) is not completion evidence.
if [ "$CYCLE_DATE" != "$TODAY" ] && [ -f "$BRAIN_DIR/reports/$TODAY-memory-consolidation.md" ] &&
   ! closed_by_recovery "$TODAY"; then
  TODAY_FINAL=$(final_for_date "$TODAY") || unknown "cannot read today's final history"
  if [ -z "$TODAY_FINAL" ] || ! pair_in_commit "$TODAY_FINAL" "$TODAY"; then
    unfinished "$TODAY; in progress" "report without committed completion evidence; inspect and reconcile"
  fi
  HISTORY_CHECK=$(history_in_commit "$TODAY_FINAL" "$TODAY_FINAL" "$TODAY") ||
    unfinished "$TODAY; in progress" "$HISTORY_CHECK"
fi
if [ -z "$CHECKPOINT" ] && [ "$MARKER_STATUS" -eq 0 ]; then
  # Check versioned checkpoint-free completions too; legacy reports need no backfill.
  LATEST_FINAL=$(git -C "$BRAIN_DIR" log --format='%H %s' --extended-regexp \
    --grep='^chore: consolidate memory \([0-9]{4}-[0-9]{2}-[0-9]{2}\)$' "$HISTORY_RANGE" 2>/dev/null | \
    sed -nE '/^[0-9a-f]+ chore: consolidate memory \([0-9]{4}-[0-9]{2}-[0-9]{2}\)$/{p;q;}')
  if [ -n "$LATEST_FINAL" ]; then
    LEGACY_SHA=${LATEST_FINAL%% *}
    LEGACY_DATE=$(printf '%s\n' "$LATEST_FINAL" | sed -nE 's/.*\(([0-9-]+)\)$/\1/p')
    if pair_in_commit "$LEGACY_SHA" "$LEGACY_DATE"; then
      HISTORY_CHECK=$(history_in_commit "$LEGACY_SHA" "$LEGACY_SHA" "$LEGACY_DATE") ||
        unfinished "$LEGACY_DATE" "$HISTORY_CHECK"
    fi
  fi
  echo "consolidation_state: none (no checkpoint in available history; no unfinished report evidence)"
  exit 0
fi
FINAL=$(final_for_date "$CYCLE_DATE" "${CHECKPOINT_SHA:-$START_HEAD}..HEAD") || unknown "cannot read final history"
REASON="matching final commit missing after cycle start/checkpoint; expected exact subject: \`chore: consolidate memory ($CYCLE_DATE)\`; see MAINTENANCE.md#non-canonical-final-recovery"
if [ "$MARKER_STATUS" -eq 1 ]; then
  REASON+='; after archive/report audit, with marker present, matching INSPECT_CAPTURE and REVIEW_NOTES containing non-empty Archives inspected: and Reports inspected: lines, run `bash "$CLAUDE_CONFIG_DIR/scripts/consolidation-marker.sh" repair . INSPECT_CAPTURE REVIEW_NOTES`; repair does not establish completion'
else
  REASON+='; marker absent: manually reconcile checkpoint history, archives and reports; do not create a replacement marker or run repair'
fi
if [ -n "$FINAL" ]; then
  if [ "$MARKER_STATUS" -eq 1 ]; then
    git -C "$BRAIN_DIR" merge-base --is-ancestor "$START_HEAD" "$FINAL" 2>/dev/null ||
      unknown "final commit is outside the start marker's cycle history; do not start a fresh cycle"
    git -C "$BRAIN_DIR" merge-base --is-ancestor "${CHECKPOINT_SHA:-$START_HEAD}" "$FINAL" 2>/dev/null ||
      unknown "final commit is outside the start marker's cycle history; do not start a fresh cycle"
  fi
  REASON="report pair missing from final/Step 12a checkpoint history or markdown missing on disk"
  EVIDENCE=""
  if pair_in_commit "$FINAL" "$CYCLE_DATE"; then
    EVIDENCE=$FINAL
  elif [ "${CHECKPOINT#* }" = "chore: consolidate memory checkpoint ($CYCLE_DATE) — steps 10-12" ] &&
       git -C "$BRAIN_DIR" merge-base --is-ancestor "$CHECKPOINT_SHA" "$FINAL" 2>/dev/null &&
       pair_in_commit "$CHECKPOINT_SHA" "$CYCLE_DATE"; then
    EVIDENCE=$CHECKPOINT_SHA
  fi
  if [ -n "$EVIDENCE" ] && [ -f "$BRAIN_DIR/reports/$CYCLE_DATE-memory-consolidation.md" ]; then
    if HISTORY_CHECK=$(history_in_commit "$FINAL" "$EVIDENCE" "$CYCLE_DATE"); then
      echo "consolidation_state: complete ($CYCLE_DATE; final $FINAL; report pair committed at $EVIDENCE)"
      exit 0
    fi
    REASON=$HISTORY_CHECK
  fi
fi
if [ "$MARKER_STATUS" -eq 1 ]; then
  unfinished "$CYCLE_DATE; start marker at $START_HEAD" "$REASON; do not repeat archive/reset blindly"
fi
unfinished "$CYCLE_DATE; checkpoint $CHECKPOINT_SHA" "$REASON"
