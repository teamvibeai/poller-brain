import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync, spawnSync } from 'node:child_process'

const LOG = 'teamvibe-memory-writes.log'
const LINE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z (log|mem) (written|refused_cap|error)$/

// Runs the TypeScript writers with plain Node: strip types, and map their ".js" imports to ".ts".
const resolver = `import { registerHooks } from 'node:module'
registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context) } catch (error) {
    if (specifier.startsWith('.') && specifier.endsWith('.js')) return next(specifier.slice(0, -3) + '.ts', context)
    throw error
  }
} })`

function run(cwd, name, args, env = {}) {
  const script = fileURLToPath(new URL(`../${name}.ts`, import.meta.url))
  const childEnv = { ...process.env, BRAIN_ROOT: cwd, TODAY_MD_MAX_BYTES: '', ...env }
  return spawnSync(process.execPath, ['--no-warnings', '--experimental-strip-types', '--import',
    `data:text/javascript,${encodeURIComponent(resolver)}`, script, ...args], { cwd, env: childEnv, encoding: 'utf8' })
}

const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@invalid',
  '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' })

function brain(t, { repo = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'memory-write-log-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'CLAUDE.md'), 'placeholder\n')
  mkdirSync(join(dir, 'memory'))
  writeFileSync(join(dir, 'memory/.keep'), '')
  if (repo) git(dir, 'init', '-q')
  return dir
}

const logPath = dir => join(dir, '.git', LOG)

/** Every line as "script outcome"; fails on any incomplete or foreign line. */
function outcomes(file) {
  const text = readFileSync(file, 'utf8')
  assert.ok(text.endsWith('\n'))
  return text.slice(0, -1).split('\n').map(line => {
    assert.match(line, LINE)
    return line.slice(line.indexOf(' ') + 1)
  })
}

test('each call adds one line with its outcome and never the note', t => {
  const dir = brain(t)
  const marker = 'MARKER-placeholder-note'
  assert.equal(run(dir, 'log-write', [marker]).status, 0)
  assert.deepEqual(outcomes(logPath(dir)), ['log written'])
  const tracked = run(dir, 'mem-write', [marker])
  assert.equal(tracked.status, 0, tracked.stderr)
  assert.deepEqual(outcomes(logPath(dir)), ['log written', 'mem written'])

  const full = `# 2000-01-01\n${'x'.repeat(15360)}\n`
  writeFileSync(join(dir, 'memory/TODAY.md'), full)
  const refused = run(dir, 'log-write', [marker])
  assert.equal(refused.status, 2)
  assert.equal(refused.stdout, '')
  assert.match(refused.stderr, /^TODAY\.md is .* KB \(cap 15\.00 KB\); entry NOT written\./)
  assert.equal(readFileSync(join(dir, 'memory/TODAY.md'), 'utf8'), full)
  assert.deepEqual(outcomes(logPath(dir)), ['log written', 'mem written', 'log refused_cap'])
  assert.ok(!readFileSync(logPath(dir), 'utf8').includes(marker))
})

test('usage errors and failed writes are recorded as error', t => {
  const dir = brain(t)
  assert.equal(run(dir, 'log-write', []).status, 1)
  assert.equal(run(dir, 'mem-write', ['--id', 'garbage', 'note']).status, 2)
  mkdirSync(join(dir, 'memory/TODAY.md'))
  const failed = run(dir, 'log-write', ['note'])
  assert.equal(failed.status, 1)
  assert.match(failed.stderr, /EISDIR/)
  assert.deepEqual(outcomes(logPath(dir)), ['log error', 'mem error', 'log error'])
})

test('a linked worktree records in the common git directory and stays clean', t => {
  const dir = brain(t)
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'init')
  const parent = mkdtempSync(join(tmpdir(), 'memory-write-log-wt-'))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  const tree = join(parent, 'tree')
  git(dir, 'worktree', 'add', '-q', tree)
  // A full, committed TODAY.md makes the refusal leave the worktree untouched.
  writeFileSync(join(tree, 'memory/TODAY.md'), 'x'.repeat(100))
  git(tree, 'add', '-A')
  git(tree, 'commit', '-q', '-m', 'today')
  assert.equal(run(tree, 'log-write', ['note'], { TODAY_MD_MAX_BYTES: '64' }).status, 2)
  assert.deepEqual(outcomes(logPath(dir)), ['log refused_cap'])
  assert.equal(git(tree, 'status', '--porcelain'), '')
})

function assertUnaffected(dir, env) {
  const written = run(dir, 'log-write', ['note'], env)
  assert.equal(written.status, 0, written.stderr)
  assert.equal(written.stderr, '')
  assert.match(written.stdout, /^Logged to .*TODAY\.md\n$/)
  const tracked = run(dir, 'mem-write', ['note'], env)
  assert.equal(tracked.status, 0, tracked.stderr)
  assert.match(tracked.stderr, /^MEM_ID=MEM-\S+\n$/)
  assert.match(tracked.stdout, /^Written \[MEM-[^\]]+\] to /)
  const refused = run(dir, 'log-write', ['note'], { ...env, TODAY_MD_MAX_BYTES: '1' })
  assert.equal(refused.status, 2)
  assert.match(refused.stderr, /^TODAY\.md is .*entry NOT written\./)
}

test('a brain that is not a git repository behaves as before', t => {
  const dir = brain(t, { repo: false })
  assertUnaffected(dir, { GIT_CEILING_DIRECTORIES: tmpdir() })
  assert.ok(!existsSync(join(dir, '.git')))
})

test('a missing git executable changes nothing', t => {
  const dir = brain(t)
  assertUnaffected(dir, { PATH: join(dir, 'no-such-bin') })
  assert.ok(!existsSync(logPath(dir)))
})

test('a read-only git directory changes nothing', { skip: process.getuid?.() === 0 }, t => {
  const dir = brain(t)
  chmodSync(join(dir, '.git'), 0o555)
  try {
    assertUnaffected(dir)
    assert.ok(!existsSync(logPath(dir)))
  } finally { chmodSync(join(dir, '.git'), 0o755) }
})

test('the file stays bounded and every remaining line is complete', t => {
  const dir = brain(t)
  const old = '2000-01-01T00:00:00.000Z mem error\n'
  const newer = '2000-01-02T00:00:00.000Z log error\n'
  const count = Math.ceil(32 * 1024 / newer.length) + 1
  writeFileSync(logPath(dir), old.repeat(count) + newer.repeat(count))
  assert.equal(run(dir, 'log-write', ['note']).status, 0)
  const trimmed = outcomes(logPath(dir))
  assert.ok(readFileSync(logPath(dir)).length < 33 * 1024)
  assert.ok(trimmed.length >= count - 1 && trimmed.length <= count + 1)
  assert.ok(!trimmed.includes('mem error'), 'the older half is dropped')

  for (let i = 0; i < 3; i++) assert.equal(run(dir, 'log-write', ['note']).status, 0)
  assert.equal(outcomes(logPath(dir)).length, trimmed.length + 3)
})
