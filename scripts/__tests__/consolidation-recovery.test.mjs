// Run: node --test scripts/__tests__/consolidation-recovery.test.mjs
// Automatic recovery of a crashed consolidation cycle (#606).
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'

const scripts = fileURLToPath(new URL('../', import.meta.url))
const isolated = {
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com',
}
const day = (ago = 0) => new Date(Date.now() - ago * 86400000).toISOString().slice(0, 10)
const run = (script, args, env = {}) => spawnSync('bash', [join(scripts, script), ...args],
  { encoding: 'utf8', env: { ...process.env, ...isolated, TZ: 'UTC', ...env } })
const guard = (dir, env) => run('maintenance-guard.sh', [dir], env)
const state = dir => run('consolidation-state.sh', [dir])
const marker = (dir, action, ...args) => run('consolidation-marker.sh', [action, dir, ...args])

function brain(t, { start = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'consolidation-recovery-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const git = (args, env = {}) => {
    const result = spawnSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, ...isolated, ...env } })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  const write = (path, content) => {
    mkdirSync(join(dir, path, '..'), { recursive: true })
    writeFileSync(join(dir, path), content)
  }
  const commit = (subject, env) => {
    git(['add', '-A'])
    git(['commit', '-qm', subject, '--allow-empty'], env)
  }
  git(['init', '-q'])
  // The recovery commit uses the brain's own identity.
  git(['config', 'user.name', 'Test'])
  git(['config', 'user.email', 'test@example.com'])
  write('memory/TODAY.md', '# log\n')
  commit('session')
  const path = join(dir, '.git', 'consolidation-start')
  if (start) assert.equal(marker(dir, 'start').status, 0)
  const files = () => readdirSync(join(dir, '.git')).filter(name => name.startsWith('consolidation-start')).sort()
  const snapshot = () => ({
    head: git(['rev-parse', 'HEAD']), status: git(['status', '--porcelain', '--untracked-files=all']),
    index: readFileSync(join(dir, '.git', 'index')), marker: readFileSync(path), files: files(),
  })
  const recoveries = () => git(['log', '--format=%s']).split('\n').filter(s => s.startsWith('chore: consolidate memory recovery '))
  return { dir, git, write, commit, path, files, snapshot, recoveries }
}

// The parallel case failed once in CI with an unknown cause (#808), so a failure
// must carry the evidence. Two "repair requested" lines in the repair log mean
// that two repairs got past all checks.
function assertOneRepair({ git, path, files, recoveries }, results) {
  const report = [
    ...results.map((r, i) => `session ${i + 1}: exit ${r.status}, signal ${r.signal}\n${r.stdout}${r.stderr}`),
    `git log:\n${git(['log', '--format=%H %ct %s'])}`,
    `git metadata: ${files().join(', ')}`,
    `repair log:\n${existsSync(`${path}.repair.log`) ? readFileSync(`${path}.repair.log`, 'utf8') : '(none)'}`,
  ].join('\n')
  const output = results.map(r => r.stdout).join('')
  assert.equal(output.match(/auto-recovery closed/g)?.length, 1, report)
  assert.equal(recoveries().length, 1, report)
  assert.equal(files().filter(name => name.endsWith('.broken')).length, 1, report)
  assert.equal(output.match(/consolidation_marker: started/g)?.length, 1, report)
}

test('a crashed cycle with checkpoints is closed, audited, and a new one can start', t => {
  const { dir, git, commit, path, files, recoveries, write } = brain(t)
  const start = git(['rev-parse', 'HEAD'])
  commit(`chore: consolidate memory checkpoint (${day()}) — step 0`)
  write('unrelated.txt', 'staged\n')
  git(['add', 'unrelated.txt'])
  const result = guard(dir)
  assert.match(result.stdout, /auto-recovery closed the unfinished cycle/)
  assert.match(result.stdout, /consolidation_needed: true/)
  assert.equal(result.status, 0, result.stdout)
  assert.ok(!existsSync(path))
  assert.deepEqual(recoveries(), [`chore: consolidate memory recovery (${day()}) from ${start}`])
  const audit = files().find(name => name.endsWith('.broken.audit'))
  assert.match(readFileSync(join(dir, '.git', audit), 'utf8'), /Reason: auto-recovery/)
  assert.match(readFileSync(`${path}.repair.log`, 'utf8'), /repaired:.*\.broken/)
  assert.equal(git(['diff', '--cached', '--name-only']), 'unrelated.txt', 'staged work is not swept into the record')
  assert.match(state(dir).stdout, /consolidation_state: none/)
  assert.equal(marker(dir, 'start').status, 0)
})

test('two parallel sessions: exactly one repairs and at most one new cycle starts', async t => {
  for (let attempt = 0; attempt < 4; attempt++) {
    const b = brain(t)
    const session = () => new Promise((resolve, reject) => {
      const child = spawn('bash', ['-c', 'bash "$0/maintenance-guard.sh" "$1" && bash "$0/consolidation-marker.sh" start "$1"', scripts, b.dir],
        { env: { ...process.env, ...isolated } })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', chunk => { stdout += chunk })
      child.stderr.on('data', chunk => { stderr += chunk })
      child.on('error', reject)
      child.on('close', (status, signal) => resolve({ status, signal, stdout, stderr }))
    })
    assertOneRepair(b, await Promise.all([session(), session()]))
  }
})

test('a failed parallel check reports both sessions, the history and the repair log', t => {
  const b = brain(t)
  const closed = guard(b.dir)
  b.commit(`chore: consolidate memory recovery (${day()}) from ${'0'.repeat(40)}`)
  const results = [
    { status: closed.status, signal: null, stdout: `${closed.stdout}consolidation_marker: started\n`, stderr: '' },
    { status: 7, signal: null, stdout: 'second stdout\n', stderr: 'second stderr\n' },
  ]
  assert.throws(() => assertOneRepair(b, results), ({ message, actual, expected }) => {
    assert.deepEqual([actual, expected], [2, 1])
    for (const part of ['session 1: exit 0', 'auto-recovery closed', 'session 2: exit 7',
      'second stdout', 'second stderr', b.git(['log', '--format=%H %ct %s']), 'repair requested:']) {
      assert.ok(message.includes(part), `missing ${part} in:\n${message}`)
    }
    return true
  })
})

const refusals = [
  ['a modified memory file', b => b.write('memory/TODAY.md', 'half-applied reset\n'), /unfinished changes under memory\/.*TODAY\.md/],
  ['an untracked memory file', b => b.write('memory/daily/x.md', 'archive\n'), /unfinished changes under memory\/.*daily/],
  ['a staged memory file', b => { b.write('memory/SUMMARY.md', 'draft\n'); b.git(['add', 'memory']) }, /unfinished changes under memory\/.*SUMMARY/],
  ['a missing starting commit', b => writeFileSync(b.path, `v1 ${day()} ${'0'.repeat(40)}\n`), /HEAD does not contain the starting commit/],
  ['a starting commit outside HEAD', b => {
    const tree = b.git(['rev-parse', 'HEAD^{tree}'])
    writeFileSync(b.path, `v1 ${day()} ${b.git(['commit-tree', tree, '-m', 'unrelated'])}\n`)
  }, /HEAD does not contain the starting commit/],
  ['a malformed marker', b => writeFileSync(b.path, 'truncated\n'), /no readable starting commit/],
  ['a recorded alarm', b => assert.equal(marker(b.dir, 'alarm', 'missing ACTIVE key').status, 0), /integrity alarm recorded/],
  ['a failed integrity check in a report draft', b => b.write(`reports/${day()}-memory-consolidation.json`,
    '{"selfAssessment":{"mem-integrity-check": false}}\n'), /integrity alarm recorded in reports\//],
  ['a failed integrity check in a committed, consumed report', b => {
    const json = `reports/${day()}-memory-consolidation.json`
    b.write(json, '{"selfAssessment":{"mem-integrity-check": false}}\n')
    b.commit('report')
    rmSync(join(b.dir, json))
    b.commit('consumed')
  }, /integrity alarm recorded in a committed report/],
]
for (const [name, arrange, message] of refusals) {
  test(`no repair with ${name}: names the condition and changes nothing`, t => {
    const b = brain(t)
    arrange(b)
    const before = b.snapshot()
    const result = guard(b.dir)
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stdout, /auto-recovery refused/)
    assert.match(result.stdout, message)
    assert.doesNotMatch(result.stdout, /consolidation_needed: true/)
    assert.deepEqual(b.snapshot(), before)
  })
}

test('unresolved alarms in a mutation manifest are recorded and block recovery', t => {
  const { dir, git, write } = brain(t)
  write('.git/manifest.json', JSON.stringify({ version: 1, baseline: git(['rev-parse', 'HEAD']),
    validation: { alarms: ['missing key'] }, mutations: [] }))
  assert.equal(run('consolidation-apply.sh', [dir, day(), 'step 1', join(dir, '.git', 'manifest.json')]).status, 2)
  assert.match(guard(dir).stdout, /auto-recovery refused \(integrity alarm recorded/)
})

test('an alarm recorded for an earlier cycle does not block a later one', t => {
  const { dir, commit, path } = brain(t)
  writeFileSync(`${path}.alarm`, `${'0'.repeat(40)} old\n`)
  commit('later session')
  assert.match(guard(dir).stdout, /auto-recovery closed/)
})

test('machine state files under memory/ do not block recovery', t => {
  const { dir, write } = brain(t)
  write('memory/.trim-review-state.json', '{}\n')
  write('memory/.last_consolidation', 'x\n')
  assert.match(guard(dir).stdout, /auto-recovery closed/)
})

test('a live cycle holding the lifecycle lock is never repaired', t => {
  const b = brain(t)
  mkdirSync(`${b.path}.lock`)
  const before = b.snapshot()
  const result = guard(b.dir)
  assert.equal(result.status, 1, result.stdout)
  assert.match(result.stdout, /cannot acquire start marker lifecycle lock/)
  assert.deepEqual(b.snapshot(), before)
})

test('a stale observation cannot repair a different marker', t => {
  const b = brain(t)
  const before = b.snapshot()
  assert.equal(marker(b.dir, 'auto-recover', `v1 ${day(1)} ${before.head}`).status, 2)
  assert.deepEqual(b.snapshot(), before)
})

test('the work of the closed cycle is refused afterwards', t => {
  const { dir, git } = brain(t)
  const baseline = git(['rev-parse', 'HEAD'])
  assert.equal(guard(dir).status, 0)
  assert.equal(marker(dir, 'start').status, 0)
  const manifest = join(dir, '.git', 'manifest.json')
  writeFileSync(manifest, JSON.stringify({ version: 1, baseline, validation: { alarms: [] }, mutations: [
    { op: 'write', path: 'memory/TODAY.md', before: createHash('sha256').update('# log\n').digest('hex'), content: 'late\n' }] }))
  assert.equal(run('consolidation-apply.sh', [dir, day(), 'step 1', manifest]).status, 2)
})

// Each shim fails one step of the repair, then the next attempt runs without it.
for (const [step, command, condition] of [
  ['audit publication', 'mv', '*.audit'],
  ['moving the marker', 'mv', '*.broken'],
  ['the recovery commit', 'git', ' commit '],
]) {
  test(`failure at ${step} leaves a state the next attempt handles`, t => {
    const b = brain(t)
    const real = spawnSync('bash', ['-c', `command -v ${command}`], { encoding: 'utf8' }).stdout.trim()
    const bin = join(b.dir, '.git', 'shim')
    mkdirSync(bin)
    const match = command === 'mv' ? `[[ "\${!#}" == ${condition} ]]` : `[[ " $* " == *"${condition}"* ]]`
    writeFileSync(join(bin, command), `#!/bin/bash\n${match} && exit 1\nexec ${real} "$@"\n`, { mode: 0o755 })
    const failed = guard(b.dir, { PATH: `${bin}:${process.env.PATH}` })
    assert.equal(failed.status, 1, failed.stdout)
    assert.match(failed.stdout, /consolidation_inspect: true/)
    assert.ok(existsSync(b.path))
    assert.ok(!existsSync(`${b.path}.lock`))
    const retried = guard(b.dir)
    assert.match(retried.stdout, /auto-recovery closed/)
    assert.equal(retried.status, 0, retried.stdout)
    assert.equal(b.recoveries().length, 1)
    assert.ok(!existsSync(b.path))
  })
}

// Commit timestamps stand in for the passage of time; no clock override is read.
const recoveredAt = (b, secondsAgo) => {
  const when = `@${Math.floor(Date.now() / 1000) - secondsAgo} +0000`
  b.commit(`chore: consolidate memory recovery (${day(1)}) from ${'0'.repeat(40)}`,
    { GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when })
}

test('a second crash after an automatic repair needs the manual way', t => {
  const b = brain(t)
  assert.equal(guard(b.dir).status, 0)
  assert.equal(marker(b.dir, 'start').status, 0)
  const before = b.snapshot()
  const result = guard(b.dir)
  assert.equal(result.status, 1, result.stdout)
  assert.match(result.stdout, /already ran in the last 24 hours; repair manually/)
  assert.deepEqual(b.snapshot(), before)
})

// A rolling 24h window: a repair just before midnight UTC still counts just after.
for (const [age, allowed] of [[60, false], [86400 - 300, false], [86400 + 300, true], [-3600, false]]) {
  test(`limit: previous automatic repair ${age}s ago ${allowed ? 'allows' : 'blocks'} another`, t => {
    const b = brain(t, { start: false })
    recoveredAt(b, age)
    assert.equal(marker(b.dir, 'start').status, 0)
    assert.match(guard(b.dir).stdout, allowed ? /auto-recovery closed/ : /already ran in the last 24 hours/)
  })
}

test('the recovery timestamp ignores date overrides from the environment', t => {
  const b = brain(t)
  assert.equal(guard(b.dir, { GIT_COMMITTER_DATE: '@0 +0000' }).status, 0)
  assert.ok(Number(b.git(['log', '-1', '--format=%ct'])) > 0)
})

test('checkpoints after the recovery commit still block', t => {
  const b = brain(t)
  assert.equal(guard(b.dir).status, 0)
  b.commit(`chore: consolidate memory checkpoint (${day()}) — step 0`)
  assert.equal(state(b.dir).status, 1)
})

test('disabled maintenance never repairs', t => {
  const b = brain(t)
  b.write('MAINTENANCE_DISABLED', '')
  const before = b.snapshot()
  assert.equal(guard(b.dir).status, 1)
  assert.deepEqual(b.snapshot(), before)
})

// A crash around report writing: recovery must leave a brain that can start again.
const report = (date, ext) => `reports/${date}-memory-consolidation.${ext}`
const final = date => `chore: consolidate memory (${date})`
const reportCrashes = [
  ['an untracked report draft', b => b.write(report(day(), 'md'), 'draft\n')],
  ['an untracked draft pair', b => { b.write(report(day(), 'md'), 'draft\n'); b.write(report(day(), 'json'), '{}\n') }],
  ['a staged report draft', b => { b.write(report(day(), 'md'), 'draft\n'); b.git(['add', 'reports']) }],
  ['a draft of an older date', b => b.write(report(day(3), 'md'), 'draft\n')],
  ['a modified committed report', b => {
    b.write(report(day(), 'md'), 'first\n'); b.commit('report'); b.write(report(day(), 'md'), 'second\n')
  }],
  ['a deleted committed report', b => {
    b.write(report(day(1), 'md'), 'first\n'); b.commit('report'); rmSync(join(b.dir, report(day(1), 'md')))
  }],
  ["today's committed report without a final commit", b => { b.write(report(day(), 'md'), 'done\n'); b.commit('report') }],
  ["today's report with a final commit but no pair", b => { b.write(report(day(), 'md'), 'done\n'); b.commit(final(day())) }],
  ['a final commit whose history check fails', b => {
    b.write(report(day(), 'md'), 'done\n')
    b.write(report(day(), 'json'), JSON.stringify({ operationType: 'consolidation',
      consolidationHistory: { version: 1, cycleDate: day(), startingHead: b.git(['rev-parse', 'HEAD']) } }))
    b.commit(final(day()))
  }],
]
for (const [name, arrange] of reportCrashes) {
  test(`recovery after ${name} allows a new cycle`, t => {
    const b = brain(t)
    arrange(b)
    const drafts = b.git(['status', '--porcelain', '--untracked-files=all'])
    const result = guard(b.dir)
    assert.match(result.stdout, /auto-recovery closed/)
    assert.doesNotMatch(result.stdout, /consolidation_inspect/)
    assert.equal(b.git(['status', '--porcelain', '--untracked-files=all']), '', drafts)
    assert.equal(state(b.dir).status, 0, state(b.dir).stdout)
    const started = marker(b.dir, 'start')
    assert.equal(started.status, 0, started.stdout)
  })
}

test('a report changed after the recovery commit blocks again', t => {
  const b = brain(t)
  b.write(report(day(), 'md'), 'draft\n')
  assert.equal(guard(b.dir).status, 1, 'the kept report counts for cadence')
  b.write(report(day(), 'md'), 'newer\n')
  b.commit('later report')
  assert.equal(state(b.dir).status, 1)
})

test('a failed integrity check in a draft of another date blocks recovery', t => {
  const b = brain(t)
  b.write(report(day(3), 'json'), '{"mem-integrity-check": false}\n')
  const before = b.snapshot()
  assert.match(guard(b.dir).stdout, /auto-recovery refused \(integrity alarm recorded in reports\//)
  assert.deepEqual(b.snapshot(), before)
})

test('a failure after the drafts are committed is finished by the next attempt', t => {
  const b = brain(t)
  b.write(report(day(), 'md'), 'draft\n')
  const real = spawnSync('bash', ['-c', 'command -v mv'], { encoding: 'utf8' }).stdout.trim()
  const bin = join(b.dir, '.git', 'shim')
  mkdirSync(bin)
  writeFileSync(join(bin, 'mv'), `#!/bin/bash\n[[ "\${!#}" == *.broken ]] && exit 1\nexec ${real} "$@"\n`, { mode: 0o755 })
  assert.equal(guard(b.dir, { PATH: `${bin}:${process.env.PATH}` }).status, 1)
  assert.match(guard(b.dir).stdout, /auto-recovery closed/)
  assert.equal(b.recoveries().length, 1)
  assert.equal(state(b.dir).status, 0)
})

// #604 review cases. Concurrent resume is covered by the parallel test above,
// env-override lease bypass by the date-override test; these are the rest.
test('#604: old owner metadata (PID, host, lease) never blocks or grants anything', t => {
  const b = brain(t, { start: false })
  writeFileSync(b.path, `v2 ${day()} ${b.git(['rev-parse', 'HEAD'])} prior-session ${process.pid} prior-host 1\n`)
  assert.match(guard(b.dir).stdout, /auto-recovery closed/)
})

test('#604: leftover files of an earlier recovery attempt do not strand the brain', t => {
  const b = brain(t)
  mkdirSync(`${b.path}.recovery`)
  writeFileSync(`${b.path}.tmp.leftover`, 'partial\n')
  assert.match(guard(b.dir).stdout, /auto-recovery closed/)
})
