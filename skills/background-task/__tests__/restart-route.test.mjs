// The route of a task on disk, and how --list shows a task that a restart interrupted.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { taskRow } from '../scripts/bg-task.mjs'

const RUNNER = fileURLToPath(new URL('../scripts/bg-task-runner.mjs', import.meta.url))
const THREAD = 'BOT:CHANNEL:1.001'

// Runs the runner on its own spec. The command copies what it finds at route.json when
// it starts, so the test sees the file as it was before the command ran.
function run(t, { dryRun = false, brain = true, blockRoute = false } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bg-route-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, 'task'), brainPath = join(root, 'brain'), seen = join(root, 'seen.json')
  mkdirSync(dir)
  mkdirSync(brainPath)
  if (blockRoute) mkdirSync(join(dir, 'route.json'))
  const script = `
    const fs = require('node:fs')
    const file = ${JSON.stringify(join(dir, 'route.json'))}
    const route = fs.existsSync(file) && fs.statSync(file).isFile()
      ? { mode: fs.statSync(file).mode & 0o777, text: fs.readFileSync(file, 'utf8') } : null
    fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ route }))
  `
  const specPath = join(dir, 'spec.json')
  writeFileSync(specPath, JSON.stringify({
    dir, cmd: [process.execPath, '-e', script], ttl: 30, name: 'route', threadId: THREAD, dryRun, cwd: root,
  }), { mode: 0o600 })
  const env = { PATH: process.env.PATH, ...(brain ? { POLLER_BRAIN_PATH: brainPath } : {}) }
  const result = spawnSync(process.execPath, [RUNNER, specPath], { cwd: root, env, encoding: 'utf8', timeout: 10000 })
  assert.equal(result.status, 0, result.stderr)
  return {
    root, dir, brainPath,
    seen: JSON.parse(readFileSync(seen, 'utf8')).route,
    status: readFileSync(join(dir, 'status'), 'utf8'),
  }
}

test('route.json is there with mode 0600 before the command starts', t => {
  const r = run(t)
  assert.equal(r.seen.mode, 0o600)
  assert.deepEqual(JSON.parse(r.seen.text), { version: 1, threadId: THREAD, brainPath: r.brainPath })
  assert.equal(statSync(join(r.dir, 'route.json')).mode & 0o777, 0o600)
  assert.match(r.status, /^terminal_drop=ok$/m)
  assert.doesNotMatch(r.status, /route_error/)
})

test('without POLLER_BRAIN_PATH the route names the same directory as the drop', t => {
  const r = run(t, { brain: false })
  assert.equal(JSON.parse(r.seen.text).brainPath, r.root)
  assert.ok(existsSync(join(r.root, '.inbox', THREAD, 'new')))
})

test('a failed route write is noted in status and the task still runs', t => {
  const r = run(t, { blockRoute: true })
  assert.equal(r.seen, null)
  assert.match(r.status, /^route_error=E[A-Z]+$/m)
  assert.match(r.status, /^state=finished$/m)
  assert.match(r.status, /^terminal_drop=ok$/m)
})

test('a dry run writes no route.json', t => {
  const r = run(t, { dryRun: true })
  assert.equal(r.seen, null)
  assert.equal(existsSync(join(r.dir, 'route.json')), false)
})

const row = status => taskRow('20260101T000000Z-1-x', status, { alive: () => false })
const STARTED = 'started=2026-01-01T00:00:00Z\npid=4242\nttl=900s\n'

test('a restart mark without a terminal state lists as interrupted and not delivered', () => {
  const r = row(`${STARTED}runner_crashed=container_restart\n`)
  assert.equal(r.state, 'interrupted')
  assert.equal(r.wake, 'NONE')
})

test('any other runner_crashed value still lists as crashed', () => {
  const r = row(`${STARTED}runner_crashed=2026-01-01T00:00:30Z\n`)
  assert.equal(r.state, 'crashed')
  assert.equal(r.wake, 'FAILED')
})

test('a task with its own terminal state keeps it and its drop verdict', () => {
  for (const state of ['finished', 'timed-out']) {
    const r = row(`${STARTED}state=${state}\nterminal_drop=ok\nrunner_crashed=container_restart\n`)
    assert.equal(r.state, state)
    assert.equal(r.wake, 'dropped')
  }
})
