import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync, spawnSync } from 'node:child_process'

const script = fileURLToPath(new URL('../mem-active-count.mjs', import.meta.url))
const skill = fileURLToPath(new URL('../../consolidate/SKILL.md', import.meta.url))
const dated = 'MEM-2026-01-02-030405-11111111-2222-3333-4444-555555555555'

const table = rows => '| Key | Status | Created | Obsoleted | Description |\n|---|---|---|---|---|\n' +
  rows.map(([key, status]) => `| ${key} | ${status} | 2026-01-01 | — | placeholder |`).join('\n') + '\n'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mem-active-count-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'memory'))
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' })
  git('init', '-q')
  const registry = rows => writeFileSync(join(dir, 'memory/MEM_REGISTRY.md'), table(rows))
  const archive = rows => writeFileSync(join(dir, 'memory/MEM_REGISTRY_ARCHIVE.md'), table(rows))
  const commit = subject => {
    git('add', '-A')
    git('commit', '-q', '--allow-empty', '-m', subject)
    return git('rev-parse', 'HEAD').trim()
  }
  const final = date => commit(`chore: consolidate memory (${date})`)
  const checkpoint = date => commit(`chore: consolidate memory checkpoint (${date}) — step 0`)
  const run = (...args) => spawnSync(process.execPath, [script, dir, ...args], { encoding: 'utf8' })
  const ok = (...args) => {
    const result = run(...args)
    assert.equal(result.status, 0, result.stdout + result.stderr)
    return result.stdout
  }
  return { dir, git, registry, archive, commit, final, checkpoint, run, ok }
}

const counts = (before, after, added, reactivated, obsolete, removed) =>
  `before ${before}, after ${after}, added ${added}, reactivated ${reactivated}, ` +
  `retired OBSOLETE ${obsolete}, retired REMOVED ${removed}\n`

/** Baseline: four ACTIVE keys, one OBSOLETE, one archived REMOVED. */
function cycle(t) {
  const f = fixture(t)
  f.registry([['MEM-1', 'ACTIVE'], ['MEM-2', 'ACTIVE'], ['MEM-3', 'ACTIVE'], [dated, 'ACTIVE'], ['MEM-4', 'OBSOLETE']])
  f.archive([['MEM-5', 'REMOVED']])
  const base = f.final('2026-01-01')
  // MEM-1 is an old, unused preference and stays; MEM-4 and MEM-5 are restored.
  f.registry([['MEM-1', 'ACTIVE'], ['MEM-2', 'OBSOLETE'], [dated, 'ACTIVE'], ['MEM-4', 'ACTIVE'],
    ['MEM-5', 'ACTIVE'], ['MEM-6', 'ACTIVE'], ['MEM-6', 'ACTIVE']])
  f.archive([['MEM-3', 'REMOVED'], ['MEM-5', 'REMOVED']])
  return { ...f, base }
}

test('counts additions, reactivations and both retirements across registry and archive', t => {
  const f = cycle(t)
  assert.equal(f.ok(), `MEM ACTIVE since ${f.base.slice(0, 12)}: ${counts(4, 5, 1, 2, 1, 1)}`)
})

test('reruns give the same numbers, before and after the cycle commits', t => {
  const f = cycle(t)
  const first = f.ok()
  f.checkpoint('2026-01-02')
  assert.equal(f.ok(), first)
  f.final('2026-01-02')
  assert.equal(f.ok(), first)
  f.commit('later session work')
  assert.equal(f.ok(), first)
})

test('compares two explicit revisions and ignores the working tree', t => {
  const f = cycle(t)
  const to = f.commit('cycle result')
  f.registry([])
  assert.equal(f.ok('--from', f.base, '--to', to), `MEM ACTIVE since ${f.base.slice(0, 12)}: ${counts(4, 5, 1, 2, 1, 1)}`)
})

test('a commit that only quotes the final subject in its body is not a baseline', t => {
  const f = cycle(t)
  f.commit('notes\n\nchore: consolidate memory (2026-01-02)')
  assert.match(f.ok(), new RegExp(`since ${f.base.slice(0, 12)}:`))
})

test('lost keys and unknown statuses are a mismatch with their own exit code', t => {
  const f = fixture(t)
  f.registry([['MEM-1', 'ACTIVE'], ['MEM-2', 'ACTIVE'], [dated, 'ACTIVE']])
  f.final('2026-01-01')
  f.registry([['MEM-1', 'ACTIVE'], ['MEM-2', 'PROMOTED']])
  const result = f.run()
  assert.equal(result.status, 3, result.stdout + result.stderr)
  assert.ok(result.stdout.endsWith(
    `retired OBSOLETE 0, retired REMOVED 0; MISMATCH 2 (missing: ${dated}; other status: MEM-2)\n`), result.stdout)
  assert.match(result.stdout, /before 3, after 1, added 0, reactivated 0,/)
})

test('without a previous consolidation commit prints only the current count', t => {
  const f = fixture(t)
  f.registry([['MEM-1', 'ACTIVE'], ['MEM-1', 'ACTIVE'], [dated, 'ACTIVE'], ['MEM-2', 'REMOVED']])
  f.checkpoint('2026-01-01')
  assert.equal(f.ok(), 'MEM ACTIVE: no previous consolidation commit, current count 2\n')
})

const parseJson = stdout => {
  const match = /^MEM_ACTIVE_JSON: (\{.*\})\n$/.exec(stdout)
  assert.ok(match, stdout)
  return JSON.parse(match[1])
}

test('--json prints only the numbers of a reconciled result, the same on reruns', t => {
  const f = cycle(t)
  const expected = { baselineFound: true, before: 4, after: 5, added: 1, reactivated: 2,
    retiredObsolete: 1, retiredRemoved: 1, reconciled: true }
  const first = f.ok('--json')
  assert.deepEqual(parseJson(first), expected)
  assert.equal(f.ok('--json'), first)
  f.checkpoint('2026-01-02')
  assert.equal(f.ok('--json'), first)
  f.final('2026-01-02')
  assert.equal(f.ok('--json'), first)
})

test('--json reports a mismatch with exit code 3 and without keys, paths or commit ids', t => {
  const f = fixture(t)
  f.registry([['MEM-1', 'ACTIVE'], ['MEM-2', 'ACTIVE'], [dated, 'ACTIVE']])
  f.final('2026-01-01')
  f.registry([['MEM-1', 'ACTIVE'], ['MEM-2', 'PROMOTED']])
  const result = f.run('--json')
  assert.equal(result.status, 3, result.stdout + result.stderr)
  // The exact key set and value types leave no room for a key, path or commit id.
  assert.deepEqual(parseJson(result.stdout), { baselineFound: true, before: 3, after: 1, added: 0,
    reactivated: 0, retiredObsolete: 0, retiredRemoved: 0, reconciled: false })
  assert.equal(result.stderr, '')
})

test('--json without a baseline sets only the current count', t => {
  const f = fixture(t)
  f.registry([['MEM-1', 'ACTIVE'], [dated, 'ACTIVE'], ['MEM-2', 'REMOVED']])
  f.checkpoint('2026-01-01')
  assert.deepEqual(parseJson(f.ok('--json')), { baselineFound: false, before: null, after: 2, added: null,
    reactivated: null, retiredObsolete: null, retiredRemoved: null, reconciled: null })
})

test('the report step copies the object and omits the field when the script fails', () => {
  const text = readFileSync(skill, 'utf8')
  const step = text.slice(text.indexOf('### 12. Produce Report'), text.indexOf('### 12a.'))
  assert.match(step, /mem-active-count\.mjs" \. --json[^\n]*`memActiveChange`/)
  assert.match(step, /If the script fails[^\n]*omit the field[^\n]*continue the run/)
  assert.doesNotMatch(text, /no new JSON report fields/)
})

test('bad revisions and arguments fail without printing numbers', t => {
  const f = cycle(t)
  for (const [args, status] of [[['--from', 'missing-rev'], 1], [['--from'], 2], [['--bogus'], 2]]) {
    const result = f.run(...args)
    assert.equal(result.status, status, result.stderr)
    assert.equal(result.stdout, '')
  }
})

test('the consolidation integrity step runs the script and records its line', () => {
  const text = readFileSync(skill, 'utf8')
  const step = text.slice(text.indexOf('#### 9a. MEM Integrity Check'), text.indexOf('#### 9a-catalog.'))
  assert.match(step, /npx tsx "\$CLAUDE_CONFIG_DIR\/skills\/memory\/scripts\/mem-active-count\.mjs" \./)
  assert.match(step, /## MEM Audit[\s\S]*- MEM ACTIVE since /)
})
