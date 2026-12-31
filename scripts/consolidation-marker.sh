#!/bin/bash
# Durable local cycle lifecycle. Git metadata keeps the marker out of commits
# and gives linked worktrees their own marker. Inspect never changes anything.
# Usage: bash consolidation-marker.sh start|inspect|clear [BRAIN_DIR] [YYYY-MM-DD]
# inspect: 0 absent, 1 valid marker, 2 inspection required.
# Repair: repair [BRAIN_DIR] INSPECT_CAPTURE REVIEW_NOTES (paths relative to BRAIN_DIR).
# auto-recover [BRAIN_DIR] INSPECTION: maintenance-guard.sh only. Under the same
#   lock, closes (never resumes) a broken cycle, at most once per 24 hours.
#   Its recovery commit holds any uncommitted report drafts.
# alarm [BRAIN_DIR] REASON: records an integrity alarm that blocks auto-recovery.
set -uo pipefail
ACTION=${1:-}
BRAIN_DIR=${2:-.}
SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
fail() { echo "consolidation_marker: inspect required ($1; do not start a fresh cycle)"; exit 2; }
cd "$BRAIN_DIR" 2>/dev/null || fail "cannot access brain directory"
MARKER=$(git rev-parse --git-path consolidation-start 2>/dev/null) || fail "git metadata unavailable"
valid_date() {
  [[ "$1" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || return 1
  local parsed
  parsed=$(date -u -d "$1" +%F 2>/dev/null) || parsed=$(date -u -j -f '%Y-%m-%d' "$1" +%F 2>/dev/null) || return 1
  [ "$parsed" = "$1" ]
}
load_record() {
  local path=$1
  [ -f "$path" ] && [ -r "$path" ] && [ ! -L "$path" ] || fail "unreadable start marker: $path"
  RECORD=$(cat "$path" 2>/dev/null | LC_ALL=C tr -d '\000') || fail "cannot read start marker: $path"
  if [[ "$RECORD" =~ ^v1\ ([0-9]{4}-[0-9]{2}-[0-9]{2})\ ([0-9a-f]{40}|[0-9a-f]{64})$ ]]; then
    CYCLE_DATE=${BASH_REMATCH[1]} START_HEAD=${BASH_REMATCH[2]}
  elif [[ "$RECORD" =~ ^v2\ ([0-9]{4}-[0-9]{2}-[0-9]{2})\ ([0-9a-f]{40}|[0-9a-f]{64})\ ([a-zA-Z0-9._:@-]+)\ ([1-9][0-9]{0,9})\ ([a-zA-Z0-9._-]+)\ ([1-9][0-9]{0,9})$ ]]; then
    CYCLE_DATE=${BASH_REMATCH[1]} START_HEAD=${BASH_REMATCH[2]}
    # Read older v2 records for inspection/clear; extra metadata grants no authority.
  else
    fail "malformed start marker: $path"
  fi
  valid_date "$CYCLE_DATE" || fail "malformed start marker date: $path"
  # Require one canonical line, including its newline, rejecting binary bytes.
  printf '%s\n' "$RECORD" | cmp -s - "$path" || fail "malformed start marker bytes: $path"
}
inspect() {
  if [ ! -e "$MARKER" ] && [ ! -L "$MARKER" ]; then
    [ ! -e "$MARKER.lock" ] || fail "start marker lifecycle lock exists; inspect existing work and lock"
    echo 'consolidation_marker: none'
    return 0
  fi
  load_record "$MARKER"
  echo "$RECORD"
  return 1
}
# Shared by manual and automatic repair.
prepare_backup() {
  local inspection=$1 notes=$2
  STAMP=$(date -u +%Y%m%dT%H%M%SZ) || fail 'cannot timestamp repair'
  BACKUP="$MARKER.$STAMP.$$.broken"
  [ ! -e "$BACKUP" ] && [ ! -L "$BACKUP" ] && [ ! -e "$BACKUP.audit" ] || fail 'repair backup already exists'
  # Persist the audit before moving the original bytes. A failed move leaves
  # the marker untouched and an audit of the attempted repair, never a reset.
  TMP=$(mktemp "$MARKER.tmp.XXXXXX") || fail 'cannot create repair audit'
  printf 'Repair requested: %s\n%s\n%s\nBackup: %s\n' \
    "$STAMP" "$inspection" "$notes" "$BACKUP" > "$TMP" || fail 'cannot write repair audit'
  mv -- "$TMP" "$BACKUP.audit" || fail 'cannot publish repair audit'
  TMP=''
  printf '%s repair requested: %s (audit %s.audit)\n' "$STAMP" "$BACKUP" "$BACKUP" >> "$MARKER.repair.log" || fail 'cannot log repair request'
}
move_aside() {
  mv -- "$MARKER" "$BACKUP" || fail 'cannot move start marker aside'
  printf '%s repaired: %s\n' "$STAMP" "$BACKUP" >> "$MARKER.repair.log" || fail "marker preserved at $BACKUP but cannot log repair completion"
}
refuse() { echo "consolidation_marker: auto-recovery refused ($1)"; exit 2; }
# Automatic repair. The caller holds the lifecycle lock; every condition is
# checked before the first write. No process, host or lease heuristics.
auto_recover() {
  local observed=$1 inspection status state dirty alarm_status json pattern found recoveries now stamp_epoch subject done_already=false reports path
  local drafts=()
  [ -e "$MARKER" ] || [ -L "$MARKER" ] || refuse 'no start marker'
  inspection=$(inspect)
  status=$?
  [ "$status" -eq 1 ] || refuse "no readable starting commit: $inspection"
  [ "$inspection" = "$observed" ] || refuse 'start marker changed since it was inspected'
  load_record "$MARKER"
  { git cat-file -e "$START_HEAD^{commit}" && git merge-base --is-ancestor "$START_HEAD" HEAD; } 2>/dev/null ||
    refuse "HEAD does not contain the starting commit $START_HEAD"
  state=$(bash "$SCRIPT_DIR/consolidation-state.sh" .) && refuse "cycle needs no repair: $state"

  # Machine state files are the only tolerated memory/ changes. TODAY.md, daily
  # archives and SUMMARY.md can hold a half-applied step.
  dirty=$(GIT_OPTIONAL_LOCKS=0 git status --porcelain --untracked-files=all -- ':(top)memory/' \
    ':(top,exclude)memory/.last_consolidation' ':(top,exclude)memory/.trim-review-state.json' 2>/dev/null) ||
    refuse 'cannot inspect changes under memory/'
  [ -z "$dirty" ] || refuse "unfinished changes under memory/: $(printf '%s' "$dirty" | tr '\n' ';')"

  if [ -e "$MARKER.alarm" ] || [ -L "$MARKER.alarm" ]; then
    grep -q "^$START_HEAD " "$MARKER.alarm" 2>/dev/null
    alarm_status=$?
    [ "$alarm_status" -eq 1 ] || refuse "integrity alarm recorded in $MARKER.alarm"
  fi
  pattern='"mem-integrity-check"[[:space:]]*:[[:space:]]*false'
  # Report drafts of the broken cycle would block every later start, so the
  # recovery commit keeps them as they are (nothing is discarded).
  reports=$(GIT_OPTIONAL_LOCKS=0 git status --porcelain --no-renames --untracked-files=all -- ':(top)reports/' 2>/dev/null) ||
    refuse 'cannot inspect report changes'
  while IFS= read -r path; do
    [[ "${path:3}" =~ ^reports/[0-9]{4}-[0-9]{2}-[0-9]{2}-memory-consolidation\.(md|json)$ ]] || continue
    # A deleted JSON report was consumed by the platform and blocks nothing.
    [[ "${path:0:2}" =~ ^(\ D|D\ )$ && "$path" = *.json ]] && continue
    path=${path:3}
    if [[ "$path" = *.json ]] && [ -e "$path" ]; then
      grep -Eq "$pattern" "$path" 2>/dev/null
      [ $? -eq 1 ] || refuse "integrity alarm recorded in $path (mem-integrity-check)"
    fi
    drafts+=(":(top)$path")
  done <<< "$reports"
  json="reports/$CYCLE_DATE-memory-consolidation.json"
  if [ -e "$json" ]; then
    grep -Eq "$pattern" "$json" 2>/dev/null
    [ $? -eq 1 ] || refuse "integrity alarm recorded in $json (mem-integrity-check)"
  fi
  found=$(git log --format=%H --diff-filter=AM -G"$pattern" "$START_HEAD..HEAD" -- reports/ 2>/dev/null) ||
    refuse 'cannot inspect committed reports for integrity alarms'
  [ -z "$found" ] || refuse "integrity alarm recorded in a committed report (mem-integrity-check, commit ${found%%$'\n'*})"

  # The recovery commit closes the broken cycle's checkpoints and is the only
  # record of the limit. One for this same start means an interrupted repair.
  recoveries=$(git log --format='%ct %s' --grep='^chore: consolidate memory recovery (' HEAD 2>/dev/null) ||
    refuse 'cannot read recovery history'
  now=$(date -u +%s) || refuse 'cannot determine current time'
  while read -r stamp_epoch subject; do
    [[ "$subject" =~ ^chore:\ consolidate\ memory\ recovery\ \([0-9-]+\)\ from\ ([0-9a-f]+)$ ]] || continue
    if [ "${BASH_REMATCH[1]}" = "$START_HEAD" ]; then
      done_already=true
    elif [ $((now - stamp_epoch)) -lt 86400 ]; then
      refuse 'an automatic repair already ran in the last 24 hours; repair manually'
    fi
  done <<< "$recoveries"

  prepare_backup "$inspection" "Reason: auto-recovery
Checked: HEAD contains the starting commit; no unfinished memory/ changes; no recorded integrity alarm"
  if [ "${#drafts[@]}" -gt 0 ]; then
    git add -A -- "${drafts[@]}" >/dev/null 2>&1 || refuse 'cannot stage report drafts'
  fi
  if [ "$done_already" = false ] || [ "${#drafts[@]}" -gt 0 ]; then
    env -u GIT_AUTHOR_DATE -u GIT_COMMITTER_DATE git -c core.hooksPath=/dev/null \
      commit -q --only --allow-empty --no-verify --no-gpg-sign \
      -m "chore: consolidate memory recovery ($CYCLE_DATE) from $START_HEAD" -- ${drafts[@]+"${drafts[@]}"} >/dev/null 2>&1 ||
      refuse 'cannot commit the recovery record'
  fi
  move_aside
  echo "consolidation_marker: auto-recovery closed the unfinished cycle $CYCLE_DATE (not resumed; $BACKUP; audit $BACKUP.audit)"
}
case "$ACTION" in
  inspect) inspect; exit $? ;;
  start|clear|repair|auto-recover|alarm) ;;
  *) fail 'usage: consolidation-marker.sh start|inspect|clear|repair|auto-recover|alarm [BRAIN_DIR] [YYYY-MM-DD | INSPECT_CAPTURE REVIEW_NOTES | INSPECTION | REASON]' ;;
esac
if [ "$ACTION" = start ]; then
  STATE=$(bash "$SCRIPT_DIR/consolidation-state.sh" .)
  STATUS=$?
  [ "$STATUS" -eq 0 ] || fail "prior state requires inspection: $STATE"
fi
# Serialize lifecycle writers. A killed writer leaves a lock for inspection,
# never permission to overwrite an existing marker. Readers take no lock.
mkdir "$MARKER.lock" 2>/dev/null || fail "cannot acquire start marker lifecycle lock: $MARKER.lock"
TMP=''
trap 'if [ -n "$TMP" ]; then rm -f "$TMP"; fi; rmdir "$MARKER.lock" 2>/dev/null' EXIT
if [ "$ACTION" = auto-recover ]; then
  auto_recover "${3:-}"
  exit 0
fi
if [ "$ACTION" = alarm ]; then
  RECORD_OUTPUT=$(inspect)
  [ $? -eq 1 ] || fail "no valid start marker to record an alarm for: $RECORD_OUTPUT"
  load_record "$MARKER"
  REASON=$(printf '%s' "${3:-}" | tr '\r\n' '  ')
  [ -n "$REASON" ] || fail 'alarm requires a reason'
  printf '%s %s\n' "$START_HEAD" "$REASON" >> "$MARKER.alarm" || fail 'cannot record integrity alarm'
  echo "consolidation_marker: integrity alarm recorded ($MARKER.alarm)"
  exit 0
fi
if [ "$ACTION" = repair ]; then
  [ -e "$MARKER" ] || [ -L "$MARKER" ] || fail 'no start marker to repair'
  INSPECTION=$(inspect)
  INSPECT_STATUS=$?
  [ "$INSPECT_STATUS" -eq 1 ] || [ "$INSPECT_STATUS" -eq 2 ] || fail 'no start marker to repair'
  CAPTURE=${3:-} NOTES_PATH=${4:-}
  [ -f "$CAPTURE" ] && [ -r "$CAPTURE" ] || fail 'repair requires captured inspect output'
  printf '%s\n' "$INSPECTION" | cmp -s - "$CAPTURE" || fail 'captured inspect output does not match current inspection'
  [ -f "$NOTES_PATH" ] && [ -r "$NOTES_PATH" ] || fail 'repair requires archive/report inspection notes'
  NOTES=$(cat "$NOTES_PATH") || fail 'cannot read repair review notes'
  printf '%s\n' "$NOTES" | LC_ALL=C grep -Eq '^Archives inspected: .+' || fail 'repair requires Archives inspected: details'
  printf '%s\n' "$NOTES" | LC_ALL=C grep -Eq '^Reports inspected: .+' || fail 'repair requires Reports inspected: details'
  prepare_backup "$INSPECTION" "$NOTES"
  move_aside
  echo "consolidation_marker: repaired ($BACKUP; audit $BACKUP.audit; inspect archives/reports and state before starting)"
  exit 0
fi
if [ "$ACTION" = start ]; then
  [ ! -e "$MARKER" ] && [ ! -L "$MARKER" ] || fail 'start marker already exists; inspect, then run consolidation-marker.sh repair for an unfinished cycle'
  CYCLE_DATE=${3:-$(date -u +%F)}
  valid_date "$CYCLE_DATE" || fail 'invalid cycle date'
  START_HEAD=$(git rev-parse --verify HEAD 2>/dev/null) || fail 'starting HEAD unavailable'
  TMP=$(mktemp "$MARKER.tmp.XXXXXX") || fail 'cannot create start marker temporary file'
  printf 'v1 %s %s\n' "$CYCLE_DATE" "$START_HEAD" > "$TMP" || fail 'cannot write start marker'
  mv -- "$TMP" "$MARKER" || fail 'cannot publish start marker'
  TMP=''
  echo "consolidation_marker: started ($CYCLE_DATE; starting HEAD $START_HEAD)"
  exit 0
fi
RECORD_OUTPUT=$(inspect)
STATUS=$?
[ "$STATUS" -eq 1 ] || fail "no valid start marker to $ACTION: $RECORD_OUTPUT"
load_record "$MARKER"
STATE=$(bash "$SCRIPT_DIR/consolidation-state.sh" .)
STATUS=$?
[ "$STATUS" -eq 0 ] && [[ "$STATE" = "consolidation_state: complete ($CYCLE_DATE;"* ]] || fail "completion not verified: $STATE"
rm -- "$MARKER" || fail 'cannot clear verified start marker'
echo "consolidation_marker: cleared ($CYCLE_DATE; verified final commit/report evidence)"
