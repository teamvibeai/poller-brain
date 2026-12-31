#!/usr/bin/env node
// Semantic file staleness (consolidate step 5b).
//   semantic-review.mjs list BRAIN_DIR
//   semantic-review.mjs keep BRAIN_DIR CYCLE_DATE memory/semantic/FILE.md
// A KEEP is recorded in a ledger, so the reviewed file itself stays untouched.
import { readFileSync, readdirSync, lstatSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'

const LEDGER = 'memory/.semantic-review-state.json'
const LIMIT_DAYS = 30
const DAY = 86400000

const [action, brain, date, file] = process.argv.slice(2)
const today = new Date().toISOString().slice(0, 10)
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const stat = path => { try { return lstatSync(path) } catch (e) { if (e.code === 'ENOENT') return null; throw e } }
const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const fail = message => { throw new Error(message) }
let root

function git(args) {
  const result = spawnSync('git', ['--literal-pathspecs', ...args], { cwd: root, encoding: 'utf8' })
  if (result.error || result.status !== 0) fail(`git ${args[0]} failed: ${result.error?.message || result.stderr.trim()}`)
  return result.stdout.trim()
}

// An unusable ledger is ignored as a whole: every file is then judged by Git alone.
function readLedger() {
  const info = stat(join(root, LEDGER))
  const ignore = reason => {
    process.stderr.write(`semantic_review: warning: ${reason} ledger ${LEDGER}; using Git history only\n`)
    return new Map()
  }
  if (!info) return ignore('missing')
  if (!info.isFile()) return ignore('broken')
  let entries
  try {
    const data = JSON.parse(readFileSync(join(root, LEDGER), 'utf8'))
    if (data.version !== 1 || !isObject(data.reviews)) return ignore('broken')
    entries = Object.entries(data.reviews)
  } catch { return ignore('broken') }
  if (!entries.every(([, e]) => isObject(e) && /^[a-f0-9]{64}$/.test(e.hash) && validDate(e.reviewed))) return ignore('broken')
  if (entries.some(([, e]) => e.reviewed > today)) return ignore('future-dated')
  return new Map(entries)
}

function semanticFiles(dir = 'memory/semantic') {
  if (!stat(join(root, dir))?.isDirectory()) return []
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap(entry => {
    if (entry.name.startsWith('.')) return []
    const path = `${dir}/${entry.name}`
    return entry.isDirectory() ? semanticFiles(path) : [path]
  }).sort()
}

function list() {
  const ledger = readLedger()
  const files = semanticFiles()
  const stale = []
  for (const path of files) {
    const committed = git(['log', '-1', '--format=%ct', '--', path])
    if (committed && Math.floor((Date.now() - committed * 1000) / DAY) < LIMIT_DAYS) continue
    const entry = ledger.get(path)
    if (entry && stat(join(root, path)).isFile() && entry.hash === sha(readFileSync(join(root, path))) &&
        (Date.parse(today) - Date.parse(entry.reviewed)) / DAY < LIMIT_DAYS) continue
    const history = committed ? `last commit ${new Date(committed * 1000).toISOString().slice(0, 10)}` : 'no git history'
    stale.push(`stale ${path} (${history})\n`)
  }
  process.stdout.write(`${stale.join('')}semantic_review: scanned ${files.length}, stale ${stale.length}\n`)
}

function keep() {
  if (!validDate(date) || date > today) fail(`invalid or future cycle date: ${date}`)
  if (!semanticFiles().includes(file) || !file.endsWith('.md') || !stat(join(root, file)).isFile()) {
    fail(`not a semantic Markdown file: ${file}`)
  }
  const reviews = readLedger()
  for (const path of reviews.keys()) if (!stat(join(root, path))) reviews.delete(path)
  reviews.set(file, { hash: sha(readFileSync(join(root, file))), reviewed: date })
  const content = `${JSON.stringify({ version: 1, reviews: Object.fromEntries([...reviews].sort()) }, null, 2)}\n`
  const before = stat(join(root, LEDGER)) ? sha(readFileSync(join(root, LEDGER))) : null
  // The consolidation transaction checks the marker and baseline, writes atomically
  // and commits. Identical committed content is accepted without a new commit.
  const manifest = { version: 1, baseline: git(['rev-parse', 'HEAD']), validation: { alarms: [] },
    mutations: [{ op: 'write', path: LEDGER, before, content }] }
  const applied = spawnSync(process.execPath, [fileURLToPath(new URL('consolidation-transaction.mjs', import.meta.url)),
    'apply', root, date, 'step 5b'], { input: JSON.stringify(manifest), encoding: 'utf8' })
  if (applied.status !== 0) fail(`ledger write failed: ${applied.error?.message || applied.stderr.trim()}`)
  process.stdout.write(`- KEEP ${file} (reviewed ${date})\n`)
}

try {
  if (!brain || !['list', 'keep'].includes(action)) fail('usage: semantic-review.mjs list BRAIN_DIR | keep BRAIN_DIR CYCLE_DATE PATH')
  root = realpathSync(brain)
  if (action === 'list') list()
  else keep()
} catch (error) {
  process.stderr.write(`semantic_review: ${error.message}\n`)
  process.exitCode = 2
}
