// Per-brain send rules (.teamvibe/send-rules.json) for send_message. Loads the
// server prelude with mocked fetch; no network calls are made.
// Run: node --test mcp/__tests__/slack-send-rules.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.SLACK_CHANNEL = 'C_DEFAULT'
process.env.SLACK_BOT_TOKEN = 'xoxb-test'
delete process.env.SLACK_THREAD_TS

const serverUrl = new URL('../slack.mjs', import.meta.url)
const source = readFileSync(serverUrl, 'utf8')
  .split('// --- stdio transport ---')[0]
  .replace(/'(\.\/lib\/[^']+)'/g, (_, path) => JSON.stringify(new URL(path, serverUrl).href))
const { handleRequest } = await import('data:text/javascript,' + encodeURIComponent(source + '\nexport { handleRequest }\n'))

// `rules` is written as JSON; a string is written as it is; undefined = no file.
function fixture(t, rules) {
  const dir = mkdtempSync(join(tmpdir(), 'send-rules-'))
  const brain = join(dir, 'brain')
  mkdirSync(join(brain, '.teamvibe'), { recursive: true })
  const file = join(brain, '.teamvibe', 'send-rules.json')
  const write = (value) => writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value))
  if (rules !== undefined) write(rules)
  const previous = process.env.POLLER_BRAIN_PATH
  process.env.POLLER_BRAIN_PATH = brain
  t.after(() => {
    if (previous === undefined) delete process.env.POLLER_BRAIN_PATH
    else process.env.POLLER_BRAIN_PATH = previous
    rmSync(dir, { recursive: true, force: true })
  })
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url) => {
    calls.push(url)
    return { json: async () => ({ ok: true, ts: '1000.0002', channel: { is_im: true } }) }
  })
  const send = async (text, extra = {}) => {
    const response = JSON.parse(await handleRequest({
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'send_message', arguments: { text, ...extra } },
    }))
    return { ...JSON.parse(response.result.content[0].text), isError: Boolean(response.result.isError) }
  }
  return { dir, brain, file, write, send, calls }
}

const posts = (calls) => calls.filter((url) => url.endsWith('/chat.postMessage')).length
const rule = (check, extra = {}) => ({ id: 'r1', message: 'Invented rule text.', ...check, ...extra })

const CASES = {
  forbid_regex: { check: { forbid_regex: 'secret' }, good: 'all clear', bad: 'a secret word' },
  require_regex_when: {
    check: { require_regex_when: { when: 'ticket', require: 'https://example\\.com/' } },
    good: 'ticket https://example.com/1',
    bad: 'ticket one',
  },
  max_length: { check: { max_length: 5 }, good: '12345', bad: '123456' },
}

for (const [name, { check, good, bad }] of Object.entries(CASES)) {
  for (const level of [undefined, 'warn', 'block']) {
    test(`${name} passes and fails with level ${level ?? 'default'}`, async (t) => {
      const { send, calls } = fixture(t, [rule(check, level ? { level } : {})])

      const passed = await send(good)
      assert.equal(passed.ok, true)
      assert.equal(passed.warning_codes, undefined)
      assert.equal(posts(calls), 1)

      calls.length = 0
      const failed = await send(bad)
      if (level === 'block') {
        assert.equal(failed.isError, true)
        assert.equal(failed.ok, false)
        assert.equal(failed.error, 'send_rule_blocked')
        assert.match(failed.detail, /Nothing was sent/)
        assert.deepEqual(failed.rules, [{ id: 'r1', message: 'Invented rule text.' }])
        assert.equal(calls.length, 0, 'no request at all')
      } else {
        assert.equal(failed.ok, true)
        assert.deepEqual(failed.warning_codes, ['send_rule_failed'])
        assert.deepEqual(failed.warnings[0].rules, [{ id: 'r1', message: 'Invented rule text.' }])
        assert.equal(posts(calls), 1)
      }
    })
  }
}

test('the final repaired text is checked', async (t) => {
  const { send } = fixture(t, [rule({ forbid_regex: '\\*\\*' }, { level: 'block' })])
  assert.equal((await send('some **bold** words')).ok, true)
})

test('without the file nothing changes and nothing is logged', async (t) => {
  const { send, calls } = fixture(t)
  const logs = ['log', 'warn', 'error'].map((name) => t.mock.method(console, name, () => {}))
  const stderr = t.mock.method(process.stderr, 'write', () => true)
  const result = await send('a secret word')
  const preview = await send('a secret word', { dry_run: true })
  const stderrCalls = stderr.mock.callCount()
  stderr.mock.restore()
  assert.deepEqual(result, { ok: true, ts: '1000.0002', isError: false })
  assert.equal(preview.warning_codes, undefined)
  assert.equal(preview.would_be_blocked, undefined)
  assert.equal(posts(calls), 1)
  assert.equal(stderrCalls, 0)
  for (const log of logs) assert.equal(log.mock.callCount(), 0)
})

const BLOCK_ALL = { forbid_regex: '.' }
const BROKEN = {
  'invalid JSON': '{not json',
  'not a list': { rules: [] },
  'unknown check': [rule({ min_length: 3 }, { level: 'block' })],
  'unknown extra field': [rule(BLOCK_ALL, { levle: 'block' })],
  'two checks': [rule({ ...BLOCK_ALL, max_length: 1 }, { level: 'block' })],
  'invalid pattern': [rule({ forbid_regex: '(' }, { level: 'block' })],
  'invalid required pattern': [rule({ require_regex_when: { when: 'nomatch', require: '(' } }, { level: 'block' })],
  'too long pattern': [rule({ forbid_regex: `.|${'a'.repeat(500)}` }, { level: 'block' })],
  'invalid level': [rule(BLOCK_ALL, { level: 'stop' })],
  'rule is not an object': [null],
  'oversized file': JSON.stringify([rule(BLOCK_ALL, { level: 'block' })]) + ' '.repeat(70000),
}

for (const [name, rules] of Object.entries(BROKEN)) {
  test(`${name} gives one warning and the message is sent`, async (t) => {
    const { send, calls } = fixture(t, rules)
    const result = await send('hello')
    assert.equal(result.ok, true)
    assert.deepEqual(result.warning_codes, ['send_rules_broken'])
    assert.equal(posts(calls), 1)
  })
}

test('broken rules share one warning and working rules still apply', async (t) => {
  const { send, calls } = fixture(t, [
    rule({ forbid_regex: '(' }, { id: 'bad-1' }),
    rule({ nothing: 1 }, { id: 'bad-2' }),
    rule({ forbid_regex: 'stop' }, { id: 'good', level: 'block' }),
  ])
  const result = await send('stop here')
  assert.equal(result.error, 'send_rule_blocked')
  assert.deepEqual(result.warning_codes, ['send_rule_failed', 'send_rules_broken'])
  assert.match(result.warnings[1].detail, /bad-1.*bad-2/)
  assert.equal(calls.length, 0)
})

test('only the first 20 rules are checked', async (t) => {
  const rules = Array.from({ length: 21 }, (_, i) => rule({ forbid_regex: 'hello' }, { id: `r${i + 1}` }))
  const result = await fixture(t, rules).send('hello')
  assert.deepEqual(result.warning_codes, ['send_rule_failed', 'send_rules_broken'])
  assert.equal(result.warnings[0].rules.length, 20)
})

test('catastrophic backtracking is cut off and the message is sent', { timeout: 10000 }, async (t) => {
  const { send, calls } = fixture(t, [rule({ forbid_regex: '^(a+)+$' }, { level: 'block' })])
  const started = Date.now()
  const result = await send('a'.repeat(60) + '!')
  assert.ok(Date.now() - started < 5000)
  assert.equal(result.ok, true)
  assert.deepEqual(result.warning_codes, ['send_rules_broken'])
  assert.match(result.warnings[0].detail, /time limit/)
  assert.equal(posts(calls), 1)
  assert.equal((await send('still alive')).ok, true)
})

test('the file is read again at each send', async (t) => {
  const { send, write } = fixture(t, [])
  assert.equal((await send('hello')).warning_codes, undefined)
  write([rule({ forbid_regex: 'hello' }, { level: 'block' })])
  assert.equal((await send('hello')).error, 'send_rule_blocked')
})

for (const linked of ['file', 'directory']) {
  test(`a ${linked} link leading outside the brain is refused`, async (t) => {
    const { dir, brain, file, send, calls } = fixture(t)
    const outside = join(dir, 'brain-outside')
    mkdirSync(outside)
    const target = join(outside, 'send-rules.json')
    writeFileSync(target, JSON.stringify([rule(BLOCK_ALL, { level: 'block' })]))
    if (linked === 'file') symlinkSync(target, file)
    else {
      rmSync(join(brain, '.teamvibe'), { recursive: true })
      symlinkSync(outside, join(brain, '.teamvibe'))
    }
    const result = await send('hello')
    assert.equal(result.ok, true)
    assert.deepEqual(result.warning_codes, ['send_rules_broken'])
    assert.match(result.warnings[0].detail, /outside the brain/)
    assert.equal(posts(calls), 1)
  })
}

test('a link that stays inside the brain is followed', async (t) => {
  const { brain, file, send } = fixture(t)
  writeFileSync(join(brain, 'rules.json'), JSON.stringify([rule(BLOCK_ALL, { level: 'block' })]))
  symlinkSync(join(brain, 'rules.json'), file)
  assert.equal((await send('hello')).error, 'send_rule_blocked')
})

for (const level of ['warn', 'block']) {
  test(`dry_run shows the result of a ${level} rule`, async (t) => {
    const { send, calls } = fixture(t, [rule({ forbid_regex: 'secret' }, { level })])
    const preview = await send('a secret word', { dry_run: true })
    assert.equal(preview.dry_run, true)
    assert.deepEqual(preview.warning_codes, ['send_rule_failed'])
    assert.equal(preview.warnings[0].rules[0].id, 'r1')
    assert.equal(preview.would_be_blocked, level === 'block' ? true : undefined)
    assert.equal(calls.length, 0)
  })
}

test('the documented pull request example works', async (t) => {
  const skill = readFileSync(new URL('../../skills/slack/SKILL.md', import.meta.url), 'utf8')
  const example = skill.split('#### Send rules checked by code')[1].split('```json\n')[1].split('```')[0]
  const { send } = fixture(t, example)
  assert.equal((await send('Please review PR #12')).error, 'send_rule_blocked')
  assert.equal((await send('Please review pull request 12')).error, 'send_rule_blocked')
  assert.equal((await send('Please review PR #12: https://github.com/example-org/example-repo/pull/12')).ok, true)
  assert.equal((await send('Please review <https://github.com/example-org/example-repo/pull/12|PR #12>')).ok, true)
})
