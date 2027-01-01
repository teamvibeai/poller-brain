#!/usr/bin/env npx tsx
// Read-only net change of unique ACTIVE MEM keys between two brain revisions.
//   npx tsx mem-active-count.mjs [BRAIN_DIR] [--from REV] [--to REV] [--json]
// Defaults: from the previous completed consolidation commit to the working tree.
// --json prints only `MEM_ACTIVE_JSON: {...}`: numbers and flags, no keys, paths or commit ids.
// Exit 0: reconciled (or no baseline), 1: cannot read, 2: usage, 3: mismatch.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { MEM_ID_PATTERN, compareMemIds } from './lib/mem-id.ts'

const files = ['memory/MEM_REGISTRY.md', 'memory/MEM_REGISTRY_ARCHIVE.md']
const rowRe = new RegExp(String.raw`^\|\s*(${MEM_ID_PATTERN})\s*\|([^|\n]*)`, 'gm')
const finalRe = /^chore: consolidate memory \(\d{4}-\d{2}-\d{2}\)$/
const checkpointRe = /^chore: consolidate memory checkpoint \(\d{4}-\d{2}-\d{2}\)/

const usage = () => {
  console.error('usage: mem-active-count.mjs [BRAIN_DIR] [--from REV] [--to REV] [--json]')
  process.exit(2)
}

const args = process.argv.slice(2)
const options = {}
let brain
let json = false
while (args.length) {
  const arg = args.shift()
  if ((arg === '--from' || arg === '--to') && args[0] && !args[0].startsWith('-')) options[arg.slice(2)] = args.shift()
  else if (arg === '--json') json = true
  else if (!arg.startsWith('-') && brain === undefined) brain = arg
  else usage()
}
const root = resolve(brain ?? '.')

const git = (...argv) => execFileSync('git', ['-C', root, ...argv], {
  encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'],
})
const commit = rev => git('rev-parse', '--verify', `${rev}^{commit}`).trim()

/** Newest commit reachable from `rev` whose subject (never body) matches. */
function newest(pattern, rev) {
  const line = git('log', '--format=%H %s', rev).split('\n')
    .find(entry => pattern.test(entry.slice(entry.indexOf(' ') + 1)))
  return line?.slice(0, line.indexOf(' '))
}

/**
 * The last final commit older than the newest checkpoint: the running cycle's
 * predecessor, and still the same one after that cycle's own final commit.
 */
function previousConsolidation() {
  const head = commit(options.to ?? 'HEAD')
  return newest(finalRe, newest(checkpointRe, head) ?? head)
}

function read(path, rev) {
  if (rev === undefined) {
    return existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : ''
  }
  return git('ls-tree', rev, '--', path) ? git('show', `${rev}:./${path}`) : ''
}

/** One status per key. The live registry wins over the archive; a duplicated row counts as ACTIVE if any copy is. */
function statuses(rev) {
  const result = new Map()
  for (const path of files) {
    const found = new Map()
    for (const [, key, cell] of read(path, rev).matchAll(rowRe)) {
      const status = cell.trim()
      const rank = value => ['ACTIVE', 'REMOVED', 'OBSOLETE'].indexOf(value) >>> 0
      if (!found.has(key) || rank(status) < rank(found.get(key))) found.set(key, status)
    }
    for (const [key, status] of found) if (!result.has(key)) result.set(key, status)
  }
  return result
}

const printJson = values => console.log(`MEM_ACTIVE_JSON: ${JSON.stringify(values)}`)
const activeKeys = map => [...map.keys()].filter(key => map.get(key) === 'ACTIVE')

try {
  if (!existsSync(root)) throw new Error(`no such brain directory: ${root}`)
  const to = options.to === undefined ? undefined : commit(options.to)
  const from = options.from === undefined ? previousConsolidation() : commit(options.from)
  const after = statuses(to)
  const activeAfter = activeKeys(after)

  if (!from) {
    if (json) printJson({ baselineFound: false, before: null, after: activeAfter.length, added: null,
      reactivated: null, retiredObsolete: null, retiredRemoved: null, reconciled: null })
    else console.log(`MEM ACTIVE: no previous consolidation commit, current count ${activeAfter.length}`)
  } else {
    const before = statuses(from)
    const activeBefore = activeKeys(before)
    const entered = activeAfter.filter(key => before.get(key) !== 'ACTIVE')
    const added = entered.filter(key => !before.has(key)).length
    const left = activeBefore.filter(key => after.get(key) !== 'ACTIVE')
    const obsolete = left.filter(key => after.get(key) === 'OBSOLETE').length
    const removed = left.filter(key => after.get(key) === 'REMOVED').length
    const unexplained = left.filter(key => !['OBSOLETE', 'REMOVED'].includes(after.get(key))).sort(compareMemIds)

    let line = `MEM ACTIVE since ${from.slice(0, 12)}: before ${activeBefore.length}, after ${activeAfter.length}, ` +
      `added ${added}, reactivated ${entered.length - added}, retired OBSOLETE ${obsolete}, retired REMOVED ${removed}`
    if (unexplained.length) {
      const list = keys => keys.join(', ') || 'none'
      line += `; MISMATCH ${unexplained.length} (missing: ${list(unexplained.filter(key => !after.has(key)))}; ` +
        `other status: ${list(unexplained.filter(key => after.has(key)))})`
      process.exitCode = 3
    }
    if (json) printJson({ baselineFound: true, before: activeBefore.length, after: activeAfter.length, added,
      reactivated: entered.length - added, retiredObsolete: obsolete, retiredRemoved: removed,
      reconciled: unexplained.length === 0 })
    else console.log(line)
  }
} catch (error) {
  console.error(`mem-active-count failed: ${String(error.stderr || error.message).trim()}`)
  process.exitCode = 1
}
