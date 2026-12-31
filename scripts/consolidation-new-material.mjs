// Forward signal for maintenance-guard.sh's idle-skip. Read-only.
// Usage: node consolidation-new-material.mjs BRAIN_DIR REPORT_PATH MAX_NEW_LINES
// REPORT_PATH (relative to BRAIN_DIR) is the newest consolidation report; the
// last commit touching it is the baseline.
// Exit 0 only when no new material is positively confirmed. Otherwise exit 1
// with the reason on stdout, including on any error or unknown state.
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const [brain, report, max] = process.argv.slice(2)

// Lines and files that maintenance writes itself, or that are counted below.
const clock = '(?:[01]\\d|2[0-3]):[0-5]\\d'
const maintenanceLine = new RegExp(`^(?:\\s*|# \\d{4}-\\d{2}-\\d{2}(?: \\(\\w+\\))?|- (?:${clock} — |\\[${clock}\\] )(?:memory consolidation (?:started|completed)|maintenance: consolidation session)|- \\(backfilled from git\\) (?:${clock} )?— .*|- \\[${clock}\\] \\[\\d{4}-\\d{2}-\\d{2} retrospective\\] .*)$`)
const bookkeepingSubject = /^chore: (?:consolidate memory|memory reflection|memory reflection checkpoint) \(\d{4}-\d{2}-\d{2}\)(?: — checklist)?$/
const bookkeepingPath = /^memory\/(?:TODAY\.md|SUMMARY\.md|daily\/[^/]+\.md|\.last_consolidation|\.trim-review-state\.json|episodic\/consolidation-progress-\d{4}-\d{2}-\d{2}\.md|episodic\/archive\/consolidation-history-\d{4}-H[12]\.md)$/

function git(...args) {
  const result = spawnSync('git', ['-c', 'core.quotePath=false', ...args], {
    cwd: brain, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  })
  if (result.error || result.status !== 0) throw new Error(`git ${args[0]} failed`)
  return result.stdout
}

// Only a path that does not exist is empty; anything unreadable throws.
function optional(path, read) {
  try {
    lstatSync(path)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  return read(path)
}

const materialLines = text => text.split(/\r?\n/).filter(line => !maintenanceLine.test(line))

function newMaterial() {
  if (!/^\d+$/.test(max ?? '')) return 'cannot parse new-line limit'
  if (git('rev-parse', '--is-shallow-repository').trim() !== 'false') return 'shallow git history'
  const base = git('log', '-1', '--format=%H', '--', report).trim()
  if (!base) return 'newest report has no git history'

  // Compare TODAY.md and daily files as one pool, so archiving is not new.
  const known = new Map()
  const tracked = git('ls-tree', '-z', '--name-only', base, '--', 'memory/TODAY.md', 'memory/daily/')
  for (const path of tracked.split('\0').filter(path => path.endsWith('.md'))) {
    for (const line of materialLines(git('show', `${base}:./${path}`))) known.set(line, (known.get(line) ?? 0) + 1)
  }
  const daily = join(brain, 'memory', 'daily')
  const files = [join(brain, 'memory', 'TODAY.md'),
    ...(optional(daily, readdirSync) ?? []).filter(name => name.endsWith('.md')).map(name => join(daily, name))]
  let added = 0
  for (const file of files) {
    for (const line of materialLines(optional(file, path => readFileSync(path, 'utf8')) ?? '')) {
      if (known.get(line) > 0) known.set(line, known.get(line) - 1)
      else added++
    }
  }
  if (added > Number(max)) return `${added} new lines in TODAY.md/daily files since last report`

  // -c also lists conflict resolutions made in merge commits.
  const log = git('log', '-c', '--no-renames', '--relative', '--name-only', '--format=%x01%s', `${base}..HEAD`, '--', 'memory')
  for (const commit of log.split('\x01').slice(1)) {
    const [subject, ...paths] = commit.split('\n')
    if (bookkeepingSubject.test(subject)) continue
    if (paths.some(path => path && !bookkeepingPath.test(path))) return 'memory commit since last report'
  }
  return ''
}

let reason
try {
  reason = newMaterial()
} catch {
  reason = 'cannot verify new material'
}
if (reason) {
  console.log(reason)
  process.exitCode = 1
}
