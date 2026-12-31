#!/bin/bash
# Local-only push health for maintenance reports; no fetch or network calls.
# Usage: bash "$CLAUDE_CONFIG_DIR/scripts/push-health.sh" [brain_dir]
# Defaults to the brain cwd. Git failures produce nulls + error and exit 0.
node - "${1:-.}" <<'NODE'
const { execFileSync } = require('node:child_process')
const empty = {
  branch: null,
  upstream: null,
  unpushedCommits: null,
  upstreamRefMissing: null,
  lastPushOkAt: null,
  oldestUnpushedAt: null,
  oversizedBlobs: null,
  pushBlockedReason: null,
}
// Test-only variables can lower the limits, never raise them.
const limit = (name, max) => {
  const value = Number(process.env[name])
  return Number.isInteger(value) && value > 0 && value < max ? value : max
}
const blobLimit = limit('PUSH_HEALTH_TEST_BLOB_LIMIT_BYTES', 50 * 1024 * 1024)
const scanTimeoutMs = limit('PUSH_HEALTH_TEST_SCAN_TIMEOUT_MS', 10000)
const gitEnv = { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' }
const git = (...args) => execFileSync('git', args, {
  cwd: process.argv[2], encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  env: gitEnv,
}).trim()
// Largest blobs over the limit in tip..head that upstream history never had.
const scanBlobs = (tip, head) => {
  const deadline = Date.now() + scanTimeoutMs
  const run = (args, input) => {
    const timeout = deadline - Date.now()
    if (timeout <= 0) throw new Error('blob scan timed out')
    return execFileSync('git', args, {
      cwd: process.argv[2], encoding: 'utf8', input, env: gitEnv,
      timeout, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'],
    })
  }
  // NUL-delimited raw diffs keep unusual paths intact. Each parent of a merge is diffed.
  const changes = (range, ...options) => {
    const tokens = run(['log', '--format=', '--raw', '-z', '--no-abbrev', '--no-renames',
      '--no-relative', '--no-show-signature', '--root', '--diff-merges=separate',
      ...options, range, '--']).split('\0')
    const found = []
    for (let i = 0; i < tokens.length; i++) {
      const meta = tokens[i].match(/^\n*:\d+ \d+ ([0-9a-f]+) ([0-9a-f]+) [A-Z]$/)
      if (meta) found.push({ before: meta[1], after: meta[2], path: tokens[++i] })
    }
    return found
  }
  const paths = new Map(changes(`${tip}..${head}`).map(change => [change.after, change.path]))
  if (!paths.size) return []
  const large = run(['cat-file', '--batch-check'], `${[...paths.keys()].join('\n')}\n`)
    .split('\n').map(line => line.split(' '))
    .filter(([, type, size]) => type === 'blob' && Number(size) > blobLimit)
    .map(([oid, , size]) => ({ oid, sizeBytes: Number(size) }))
  if (!large.length) return []
  // A blob that upstream already has (for example a restored file) is not pushed again.
  const pushed = new Set(changes(tip, ...large.map(({ oid }) => `--find-object=${oid}`))
    .flatMap(change => [change.before, change.after]))
  return large.filter(({ oid }) => !pushed.has(oid))
    .sort((a, b) => b.sizeBytes - a.sizeBytes).slice(0, 5)
    .map(({ oid, sizeBytes }) => ({ path: paths.get(oid), sizeBytes }))
}
let health
try {
  health = { ...empty, branch: git('rev-parse', '--abbrev-ref', 'HEAD'), upstreamRefMissing: false }
  // for-each-ref retains the configured upstream name even if its ref is gone.
  const ref = git('symbolic-ref', '-q', 'HEAD')
  const upstream = git('for-each-ref', '--format=%(upstream)', ref)
  health.upstream = upstream || null
  health.upstreamRefMissing = !upstream
  if (upstream) {
    // An absent ref is expected state, while other Git errors must fail open.
    const refs = git('for-each-ref', '--format=%(refname)', upstream).split('\n')
    health.upstreamRefMissing = !refs.includes(upstream)
    if (!health.upstreamRefMissing) {
      const tip = git('rev-parse', '--verify', `${upstream}^{commit}`)
      const head = git('rev-parse', '--verify', 'HEAD^{commit}')
      health.lastPushOkAt = new Date(git('show', '-s', '--format=%cI', tip)).toISOString()
      const dates = git('log', '--format=%cI', `${tip}..${head}`)
      const unpushed = dates ? dates.split('\n') : []
      health.unpushedCommits = unpushed.length
      // Minimum commit timestamp, independent of traversal order or clock skew.
      health.oldestUnpushedAt = unpushed.length
        ? new Date(unpushed.reduce((oldest, date) => Math.min(oldest, Date.parse(date)), Infinity)).toISOString() : null
      try {
        health.oversizedBlobs = unpushed.length ? scanBlobs(tip, head) : []
        if (health.oversizedBlobs.length) health.pushBlockedReason = 'blob_too_large'
      } catch {
        // Unknown stays null; the fields above remain valid.
      }
    }
  }
} catch (error) {
  health = { ...empty, error: String(error.stderr || error.message).trim() }
}
console.log(`PUSH_HEALTH_JSON: ${JSON.stringify(health)}`)
NODE
