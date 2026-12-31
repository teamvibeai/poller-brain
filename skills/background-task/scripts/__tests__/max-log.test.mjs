import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { formatTaskList, listTasks, parseArgs, parseStatus, taskRow } from '../bg-task.mjs'

const launcher = fileURLToPath(new URL('../bg-task.mjs', import.meta.url))
const TAIL = 64 * 1024
const marker = /\n\[bg-task: log truncated by --max-log, (\d+) bytes dropped here\]\n/
const read = path => existsSync(path) ? readFileSync(path, 'utf8') : ''

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'bg-maxlog-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const env = {
    PATH: process.env.PATH, BG_TASK_ROOT: join(root, 'tasks'), BG_TASK_DRY: '1',
    TEAMVIBE_CHANNEL_ID: 'TEST', INBOX_THREAD_ID: 'BOT:CHANNEL:1.001',
    BG_TASK_CHECK_INTERVAL_MS: '30',
  }
  const tasks = join(root, 'tasks', 'TEST')
  const launch = args => spawnSync(process.execPath, [launcher, ...args], { cwd: root, env, encoding: 'utf8', timeout: 20000 })
  const run = async (args, script) => {
    const launched = launch([...args, '--', process.execPath, '-e', script])
    assert.equal(launched.status, 0, launched.stderr)
    const dir = /^dir=(.*) \(status/m.exec(launched.stdout)[1]
    for (let i = 0; i < 600; i++) {
      if (/^terminal_drop=/m.test(read(join(dir, 'status')))) {
        const drops = read(join(dir, 'inbox-drops.jsonl')).trim().split('\n').map(l => JSON.parse(l).text)
        return { dir, drops, final: drops.at(-1), status: parseStatus(read(join(dir, 'status'))), log: read(join(dir, 'output.log')) }
      }
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.fail('task did not finish')
  }
  return { root, tasks, env, launch, run }
}

// "HEAD" + 300000 x's + "END", then exit 7.
const chatty = `process.stdout.write('HEAD' + 'x'.repeat(300000) + 'END'); process.exitCode = 7`
const total = 300007

test('--max-log parses bytes with an optional K or M suffix', () => {
  const env = { INBOX_THREAD_ID: 'BOT:CHANNEL:1.001' }
  const max = value => parseArgs(['--max-log', value, '--', 'true'], env).opts.maxLog
  assert.equal(max('500'), 500)
  assert.equal(max('2K'), 2048)
  assert.equal(max('3M'), 3 * 1024 * 1024)
  assert.equal('maxLog' in parseArgs(['--', 'true'], env).opts, false)
})

test('an invalid --max-log is refused before the command starts', t => {
  const f = fixture(t)
  for (const value of ['', '0', '0K', '-1', '1.5M', '10G', '5KB', 'abc', '99999999999999999M']) {
    const result = f.launch(['--max-log', value, '--', 'true'])
    assert.equal(result.status, 2, value)
    assert.match(result.stderr, /--max-log must be/)
  }
  assert.match(f.launch(['--max-log']).stderr, /--max-log needs a value/)
  assert.equal(existsSync(f.tasks), false)
})

test('over the limit: head and tail are kept, exit code is unchanged, truncation is reported', async t => {
  const f = fixture(t)
  const { dir, final, status, log } = await f.run(['--max-log', '1K'], chatty)
  const dropped = total - 1024 - TAIL
  const [head, count, tail] = log.split(marker)
  assert.equal(head, 'HEAD' + 'x'.repeat(1020))
  assert.equal(Number(count), dropped)
  assert.equal(tail, 'x'.repeat(TAIL - 3) + 'END')
  assert.equal(status.rc, '7')
  assert.equal(status.state, 'finished')
  assert.equal(status.log_dropped_bytes, String(dropped))
  assert.match(final, new RegExp(`Log truncated: --max-log dropped ${dropped} bytes`))
  assert.ok(!final.includes('full output'))
  assert.match(final, /xEND$/)
  const listing = formatTaskList(listTasks(f.tasks))
  assert.match(listing, new RegExp(`LOG\\n.*\\(truncated, ${dropped} bytes dropped\\)`))
  assert.ok(existsSync(dir))
})

test('nothing is dropped up to the limit plus the tail', async t => {
  const f = fixture(t)
  const { final, status, log } = await f.run(['--max-log', '1K'], `process.stdout.write('y'.repeat(${1024 + TAIL}))`)
  assert.equal(log, 'y'.repeat(1024 + TAIL))
  assert.equal(status.log_dropped_bytes, undefined)
  assert.ok(!final.includes('truncated'))
})

test('without --max-log the log stays complete and --list shows its size', async t => {
  const f = fixture(t)
  const { final, status, log } = await f.run([], chatty)
  assert.equal(log, 'HEAD' + 'x'.repeat(300000) + 'END')
  assert.equal(status.max_log, undefined)
  assert.ok(!final.includes('truncated'))
  const [row] = listTasks(f.tasks)
  assert.equal(row.log, '293.0K')
})

test('stdout and stderr stay ordered in a capped log', async t => {
  const f = fixture(t)
  const { status, log } = await f.run(['--max-log', '1M'], `
    const { execSync } = require('node:child_process')
    execSync('echo one; echo two >&2; echo three; echo four >&2', { stdio: 'inherit' })`)
  assert.equal(status.rc, '0')
  assert.equal(log, 'one\ntwo\nthree\nfour\n')
})

// A socket (Node's stdio: 'pipe') would fail this on Linux.
test('/dev/stderr stays usable with --max-log', async t => {
  const f = fixture(t)
  const { status, log } = await f.run(['--max-log', '1M'], `
    const { execSync } = require('node:child_process')
    execSync('echo reopened > /dev/stderr', { stdio: 'inherit' })`)
  assert.equal(status.rc, '0')
  assert.equal(log, 'reopened\n')
})

// Keeps printing for longer than the drain window after the command itself has exited.
test('an escaped descendant holding the pipe does not delay the final message', async t => {
  const f = fixture(t)
  const { final, status } = await f.run(['--max-log', '1K'], `
    const { spawn } = require('node:child_process')
    spawn(process.execPath, ['-e', "process.stdout.on('error', () => process.exit()); setInterval(() => console.log('late'), 50); setTimeout(() => process.exit(), 8000)"],
      { detached: true, stdio: 'inherit' }).unref()`)
  assert.equal(status.rc, '0')
  const ran = Number(/Ran for: (\d+)s/.exec(final)[1])
  assert.ok(ran < 6, `${ran}s`)
})

test('--notify-on sees output that the log drops, and checkpoints say so', async t => {
  const f = fixture(t)
  const { drops, log } = await f.run(['--max-log', '10', '--notify-on', 'NEEDLE'], `
    process.stdout.write('a\\n'.repeat(50000) + 'NEEDLE\\n' + 'b\\n'.repeat(100000))
    setTimeout(() => {}, 300)`)
  assert.ok(!log.includes('NEEDLE'))
  assert.equal(drops.filter(d => d.includes('NEEDLE\n')).length, 1)
  assert.match(drops[0], /Log truncated: --max-log has dropped \d+ bytes/)
})

test('a missing command still ends with 127 and its message in the log', async t => {
  const f = fixture(t)
  const launched = f.launch(['--max-log', '1K', '--', 'bg-task-no-such-command'])
  const dir = /^dir=(.*) \(status/m.exec(launched.stdout)[1]
  for (let i = 0; i < 400 && !/^terminal_drop=/m.test(read(join(dir, 'status'))); i++) {
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.equal(parseStatus(read(join(dir, 'status'))).rc, '127')
  assert.match(read(join(dir, 'output.log')), /cannot start command/)
  assert.equal(readdirSync(f.tasks).length, 1)
})

test('--list marks a count from an unfinished task as a lower bound', () => {
  const row = taskRow('20260101T000000Z-1-x', 'pid=1\nlog_dropped_bytes=42\n', { alive: () => false, logBytes: 10 })
  assert.equal(row.log, '10B (truncated, at least 42 bytes dropped)')
})

test('a failing --max-log pipe setup does not start the command', async t => {
  const f = fixture(t)
  f.env.PATH = f.root // no mkfifo here
  const started = join(f.root, 'started')
  const { status, log, final } = await f.run(['--max-log', '1K'],
    `require('node:fs').writeFileSync(${JSON.stringify(started)}, '')`)
  assert.equal(existsSync(started), false)
  assert.equal(status.rc, '2')
  assert.equal(status.workload_pgid, undefined)
  assert.match(log, /cannot set up --max-log, command not started: .*mkfifo/)
  assert.match(final, /finished with exit code 2/)
})

test('a failing write to a capped log is reported and the command is unaffected', async t => {
  const f = fixture(t)
  // Preloaded into the runner: positioned writes to output.log fail like on a full disk.
  // A real full disk or file size limit cannot be set up portably without privileges.
  const preload = join(f.root, 'full-disk.mjs')
  writeFileSync(preload, `
    import fs from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    const { openSync, writeSync } = fs
    const logs = new Set()
    fs.openSync = (path, ...rest) => {
      const fd = openSync(path, ...rest)
      if (String(path).endsWith('output.log')) logs.add(fd); else logs.delete(fd)
      return fd
    }
    fs.writeSync = (fd, ...rest) => {
      if (logs.has(fd)) throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
      return writeSync(fd, ...rest)
    }
    syncBuiltinESMExports()
  `)
  f.env.NODE_OPTIONS = `--import=${pathToFileURL(preload).href}`
  const done = join(f.root, 'done')
  const { status, log, final } = await f.run(['--max-log', '1K'], `${chatty}
    setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(done)}, ''), 200)`)
  assert.equal(log, '')
  assert.equal(existsSync(done), true)
  assert.equal(status.state, 'finished')
  assert.equal(status.rc, '7')
  assert.equal(status.log_write_error, 'ENOSPC')
  assert.match(formatTaskList(listTasks(f.tasks)), /\(incomplete: write failed\)/)
  assert.match(final, /Log incomplete: writing output\.log failed \(ENOSPC\)/)
  assert.match(final, /\(incomplete log: /)
})
