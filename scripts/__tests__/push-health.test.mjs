// Run: node --test scripts/__tests__/push-health.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync, spawnSync } from 'node:child_process'

const script = fileURLToPath(new URL('../push-health.sh', import.meta.url))
const baseDate = '2026-01-01T12:00:00.000Z'
const gitEnv = dir => ({ ...process.env, GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null', HOME: dir })
function brain(t) {
  const dir = mkdtempSync(join(tmpdir(), 'push-health-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, {
    cwd: dir, encoding: 'utf8',
    env: { ...gitEnv(dir),
      GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_AUTHOR_DATE: baseDate, GIT_COMMITTER_DATE: baseDate },
  }).trim()
  git('init', '-q', '-b', 'main')
  git('commit', '-q', '--allow-empty', '-m', 'base')
  return { dir, git }
}
function report(dir, env = {}) {
  const result = spawnSync('bash', [script], { cwd: dir, encoding: 'utf8',
    env: { ...gitEnv(dir), ...env } })
  assert.equal(result.status, 0)
  assert.equal(result.stderr, '')
  assert.match(result.stdout, /^PUSH_HEALTH_JSON: [^\n]+\n$/)
  return JSON.parse(result.stdout.slice('PUSH_HEALTH_JSON: '.length))
}
function upstream(git) {
  git('remote', 'add', 'origin', 'https://invalid.example/never-contact')
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  git('config', 'branch.main.remote', 'origin')
  git('config', 'branch.main.merge', 'refs/heads/main')
}
test('no upstream', t => {
  const { dir } = brain(t)
  assert.deepEqual(report(dir), { branch: 'main', upstream: null, unpushedCommits: null,
    upstreamRefMissing: true, lastPushOkAt: null, oldestUnpushedAt: null,
    oversizedBlobs: null, pushBlockedReason: null })
})
test('clean upstream', t => {
  const { dir, git } = brain(t)
  upstream(git)
  assert.deepEqual(report(dir), { branch: 'main', upstream: 'refs/remotes/origin/main',
    unpushedCommits: 0, upstreamRefMissing: false, lastPushOkAt: baseDate, oldestUnpushedAt: null,
    oversizedBlobs: [], pushBlockedReason: null })
})
test('N commits ahead', t => {
  const { dir, git } = brain(t)
  upstream(git)
  for (let i = 0; i < 3; i++) git('commit', '-q', '--allow-empty', '-m', `ahead ${i}`)
  assert.deepEqual(report(dir), { branch: 'main', upstream: 'refs/remotes/origin/main',
    unpushedCommits: 3, upstreamRefMissing: false, lastPushOkAt: baseDate, oldestUnpushedAt: baseDate,
    oversizedBlobs: [], pushBlockedReason: null })
})
test('configured upstream ref missing', t => {
  const { dir, git } = brain(t)
  upstream(git)
  git('update-ref', '-d', 'refs/remotes/origin/main')
  assert.deepEqual(report(dir), { branch: 'main', upstream: 'refs/remotes/origin/main',
    unpushedCommits: null, upstreamRefMissing: true, lastPushOkAt: null, oldestUnpushedAt: null,
    oversizedBlobs: null, pushBlockedReason: null })
})
test('git error fails open with nulls and error', t => {
  const { dir } = brain(t)
  rmSync(join(dir, '.git'), { recursive: true })
  const { error, ...health } = report(dir)
  assert.match(error, /not a git repository/)
  assert.deepEqual(health, { branch: null, upstream: null, unpushedCommits: null,
    upstreamRefMissing: null, lastPushOkAt: null, oldestUnpushedAt: null,
    oversizedBlobs: null, pushBlockedReason: null })
})

const limitEnv = { PUSH_HEALTH_TEST_BLOB_LIMIT_BYTES: '1000' }
function commitFile({ dir, git }, path, size, fill = 'x') {
  writeFileSync(join(dir, path), fill.repeat(size))
  git('add', '--', path)
  git('commit', '-q', '-m', 'add file')
}
function removeFile({ git }, path) {
  git('rm', '-q', '--', path)
  git('commit', '-q', '-m', 'remove file')
}
function blocked(dir) {
  const { oversizedBlobs, pushBlockedReason } = report(dir, limitEnv)
  return { oversizedBlobs, pushBlockedReason }
}
const clear = { oversizedBlobs: [], pushBlockedReason: null }
const unknown = { oversizedBlobs: null, pushBlockedReason: null }
const tooLarge = (...entries) => ({ pushBlockedReason: 'blob_too_large',
  oversizedBlobs: entries.map(([path, sizeBytes]) => ({ path, sizeBytes })) })

test('small files only, including one exactly at the limit', t => {
  const repo = brain(t)
  upstream(repo.git)
  commitFile(repo, 'small', 10)
  commitFile(repo, 'exact', 1000)
  assert.deepEqual(blocked(repo.dir), clear)
})
test('one large file', t => {
  const repo = brain(t)
  upstream(repo.git)
  commitFile(repo, 'large', 1001)
  commitFile(repo, 'small', 10)
  assert.deepEqual(blocked(repo.dir), tooLarge(['large', 1001]))
})
test('large file deleted by a later commit', t => {
  const repo = brain(t)
  upstream(repo.git)
  commitFile(repo, 'gone', 2000)
  removeFile(repo, 'gone')
  assert.deepEqual(blocked(repo.dir), tooLarge(['gone', 2000]))
})
test('large file already in upstream history is not reported', t => {
  const repo = brain(t)
  commitFile(repo, 'old', 2000)
  removeFile(repo, 'old')
  upstream(repo.git)
  commitFile(repo, 'restored', 2000)
  assert.deepEqual(blocked(repo.dir), clear)
})
test('large file added while resolving a merge', t => {
  const repo = brain(t)
  upstream(repo.git)
  repo.git('checkout', '-q', '-b', 'side')
  commitFile(repo, 'side', 10)
  repo.git('checkout', '-q', 'main')
  repo.git('merge', '-q', '--no-ff', '--no-commit', 'side')
  commitFile(repo, 'merged', 2000)
  removeFile(repo, 'merged')
  assert.deepEqual(blocked(repo.dir), tooLarge(['merged', 2000]))
})
test('at most five entries, largest first', t => {
  const repo = brain(t)
  upstream(repo.git)
  for (const size of [1003, 1007, 1001, 1005, 1002, 1006, 1004]) commitFile(repo, `f${size}`, size)
  assert.deepEqual(blocked(repo.dir),
    tooLarge(...[1007, 1006, 1005, 1004, 1003].map(size => [`f${size}`, size])))
})
test('spaces, non-ASCII and newline in paths', t => {
  const repo = brain(t)
  upstream(repo.git)
  const paths = ['with space', 'žluťoučký kůň', 'new\nline "quoted"']
  paths.forEach((path, i) => commitFile(repo, path, 3000 - i))
  assert.deepEqual(blocked(repo.dir), tooLarge(...paths.map((path, i) => [path, 3000 - i])))
})
test('missing upstream leaves the scan unknown', t => {
  const repo = brain(t)
  commitFile(repo, 'large', 2000)
  assert.deepEqual(blocked(repo.dir), unknown)
  upstream(repo.git)
  repo.git('update-ref', '-d', 'refs/remotes/origin/main')
  assert.deepEqual(blocked(repo.dir), unknown)
})
function assertFailedScan(repo, env) {
  const { oversizedBlobs, pushBlockedReason, ...health } = report(repo.dir, env)
  assert.deepEqual({ oversizedBlobs, pushBlockedReason }, unknown)
  assert.deepEqual(health, { branch: 'main', upstream: 'refs/remotes/origin/main',
    unpushedCommits: 1, upstreamRefMissing: false, lastPushOkAt: baseDate, oldestUnpushedAt: baseDate })
}
test('failed scan keeps the other fields', t => {
  const repo = brain(t)
  upstream(repo.git)
  commitFile(repo, 'large', 2000)
  const tree = repo.git('rev-parse', 'HEAD^{tree}')
  rmSync(join(repo.dir, '.git', 'objects', tree.slice(0, 2), tree.slice(2)))
  assertFailedScan(repo, limitEnv)
})
test('scan over the time limit is stopped', t => {
  const repo = brain(t)
  upstream(repo.git)
  commitFile(repo, 'large', 2000)
  // A git wrapper that stalls only in the blob size lookup.
  const bin = join(repo.dir, 'bin')
  mkdirSync(bin)
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
  writeFileSync(join(bin, 'git'),
    `#!/bin/sh\n[ "$1" = cat-file ] && exec sleep 30\nexec '${real}' "$@"\n`)
  chmodSync(join(bin, 'git'), 0o755)
  const started = Date.now()
  assertFailedScan(repo, { ...limitEnv, PATH: `${bin}:${process.env.PATH}`,
    PUSH_HEALTH_TEST_SCAN_TIMEOUT_MS: '2000' })
  assert.ok(Date.now() - started < 20000)
})
