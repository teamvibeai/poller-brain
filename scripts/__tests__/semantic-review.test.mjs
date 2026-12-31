import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'

const script = fileURLToPath(new URL('../semantic-review.mjs', import.meta.url))
const apply = fileURLToPath(new URL('../consolidation-apply.sh', import.meta.url))
const LEDGER = 'memory/.semantic-review-state.json'
const hash = text => createHash('sha256').update(text).digest('hex')
const daysAgo = n => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10)
const today = daysAgo(0)
const kept = 'memory/semantic/kept.md'
const other = 'memory/semantic/topics/other.md'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'semantic-review-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' }
  const git = (args, extra = {}) => {
    const r = spawnSync('git', args, { cwd: dir, env: { ...env, ...extra }, encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    return r.stdout.trim()
  }
  const write = (path, content) => writeFileSync(join(dir, path), content)
  const commit = (ageDays = 0) => {
    const when = `${daysAgo(ageDays)}T00:00:00Z`
    git(['add', '-A'])
    git(['commit', '-qm', 'change'], { GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when })
  }
  git(['init', '-q'])
  mkdirSync(join(dir, 'memory/semantic/topics'), { recursive: true })
  write(kept, 'kept\n')
  write(other, 'other\n')
  commit(90)
  write('.git/consolidation-start', `v1 ${today} ${git(['rev-parse', 'HEAD'])}\n`)
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { env, encoding: 'utf8' })
  const list = () => {
    const r = run('list', dir)
    assert.equal(r.status, 0, r.stderr)
    return { stale: [...r.stdout.matchAll(/^stale (\S+)/gm)].map(m => m[1]), stderr: r.stderr, stdout: r.stdout }
  }
  const keep = (path = kept, date = today) => run('keep', dir, date, path)
  const ledger = () => JSON.parse(readFileSync(join(dir, LEDGER), 'utf8')).reviews
  const ledgerWith = (reviewed, content = 'kept\n') => {
    write(LEDGER, JSON.stringify({ version: 1, reviews: { [kept]: { hash: hash(content), reviewed } } }))
    commit()
  }
  return { dir, env, git, write, commit, list, keep, ledger, ledgerWith }
}

test('KEEP hides an unchanged file without editing it and prints the report line', t => {
  const { dir, git, list, keep, ledger } = fixture(t)
  assert.deepEqual(list().stale, [kept, other])
  const r = keep()
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout, `- KEEP ${kept} (reviewed ${today})\n`)
  assert.deepEqual(ledger(), { [kept]: { hash: hash('kept\n'), reviewed: today } })
  assert.equal(git(['show', '--format=', '--name-only', 'HEAD']), LEDGER)
  assert.equal(git(['status', '--porcelain']), '')
  assert.equal(readFileSync(join(dir, kept), 'utf8'), 'kept\n')
  assert.deepEqual(list().stale, [other])
})

test('a KEEP lasts until the limit passes', t => {
  const { list, ledgerWith } = fixture(t)
  ledgerWith(daysAgo(29))
  assert.deepEqual(list().stale, [other])
  ledgerWith(daysAgo(30))
  assert.deepEqual(list().stale, [kept, other])
})

test('a changed file ignores its old entry', t => {
  const { write, list, ledgerWith } = fixture(t)
  ledgerWith(today)
  assert.deepEqual(list().stale, [other])
  write(kept, 'changed\n')
  assert.deepEqual(list().stale, [kept, other])
})

test('missing, broken and future-dated ledgers fall back to Git history with a warning', t => {
  const { write, list, ledgerWith } = fixture(t)
  const fallback = reason => {
    const r = list()
    assert.deepEqual(r.stale, [kept, other])
    assert.match(r.stderr, new RegExp(`warning: ${reason} ledger`))
  }
  fallback('missing')
  for (const broken of ['{', 'null', '{"version":2,"reviews":{}}', `{"version":1,"reviews":{"${kept}":{"reviewed":"${today}"}}}`]) {
    write(LEDGER, broken)
    fallback('broken')
  }
  ledgerWith(daysAgo(-2))
  fallback('future-dated')
})

test('recording the same decision again changes nothing', t => {
  const { dir, git, keep } = fixture(t)
  assert.equal(keep().status, 0)
  const head = git(['rev-parse', 'HEAD'])
  const bytes = readFileSync(join(dir, LEDGER), 'utf8')
  const again = keep()
  assert.equal(again.status, 0, again.stderr)
  assert.equal(again.stdout, `- KEEP ${kept} (reviewed ${today})\n`)
  assert.equal(git(['rev-parse', 'HEAD']), head)
  assert.equal(readFileSync(join(dir, LEDGER), 'utf8'), bytes)
  assert.equal(git(['status', '--porcelain']), '')
})

test('recording drops deleted files and replaces a broken ledger', t => {
  const { dir, write, commit, keep, ledger } = fixture(t)
  write(LEDGER, '{')
  commit()
  assert.equal(keep().status, 0)
  assert.equal(keep(other).status, 0)
  rmSync(join(dir, other))
  commit()
  assert.equal(keep().status, 0)
  assert.deepEqual(Object.keys(ledger()), [kept])
})

test('keep rejects other paths, other dates and a missing cycle marker without writing', t => {
  const { dir, git, keep } = fixture(t)
  const head = git(['rev-parse', 'HEAD'])
  for (const r of [keep('memory/semantic/absent.md'), keep('memory/semantic/../semantic/kept.md'), keep(kept, daysAgo(1))]) {
    assert.equal(r.status, 2, r.stdout)
  }
  rmSync(join(dir, '.git/consolidation-start'))
  assert.equal(keep().status, 2)
  assert.equal(git(['rev-parse', 'HEAD']), head)
  assert.equal(git(['status', '--porcelain']), '')
})

test('the transaction accepts the ledger only as a step 5b write', t => {
  const { dir, env, git } = fixture(t)
  const baseline = git(['rev-parse', 'HEAD'])
  const submit = (step, path) => spawnSync('bash', [apply, dir, today, step], { env, encoding: 'utf8',
    input: JSON.stringify({ version: 1, baseline, validation: { alarms: [] }, mutations: [{ op: 'write', path, before: null, content: '{}' }] }) })
  assert.equal(submit('step 5c', LEDGER).status, 2)
  assert.equal(submit('step 5b', 'memory/.other.json').status, 2)
  assert.equal(git(['rev-parse', 'HEAD']), baseline)
})
