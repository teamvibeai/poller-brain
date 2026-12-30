// Output budget of read_thread / read_channel, through the real MCP boundary.
// Run: node --test mcp/__tests__/slack-read-budget.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const mcpDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const source = readFileSync(join(mcpDir, 'slack.mjs'), 'utf8')
  .split('// --- stdio transport ---')[0]
  .replace(/'\.\/lib\/([^']+)'/g, (_, file) => JSON.stringify(pathToFileURL(join(mcpDir, 'lib', file)).href))
const BUDGET = 60_000
const PARENT = '1000.000001'
let instance = 0

// `respond(params)` plays Slack and returns the response body.
async function fixture(respond, run) {
  const originalEnv = { ...process.env }
  const originalFetch = globalThis.fetch
  Object.assign(process.env, { SLACK_BOT_TOKEN: 'xoxb-mock', SLACK_CHANNEL: 'CDEFAULT', SLACK_THREAD_TS: PARENT })
  const calls = []
  globalThis.fetch = async (url, options) => {
    const params = Object.fromEntries(new URLSearchParams(options.body))
    calls.push(params)
    return { ok: true, json: async () => respond(params, url) }
  }
  try {
    const { handleRequest } = await import('data:text/javascript,' + encodeURIComponent(source + '\nexport { handleRequest }\n') + `#${instance++}`)
    const call = async (name, args = {}) => {
      const before = calls.length
      const response = JSON.parse(await handleRequest({
        jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
      }))
      const { text } = response.result.content[0]
      const result = JSON.parse(text)
      if (!response.result.isError) assert.equal(calls.length, before + 1, 'exactly one Slack request per call')
      return { result, text, isError: Boolean(response.result.isError) }
    }
    await run({ call, calls })
  } finally {
    globalThis.fetch = originalFetch
    for (const key of Object.keys(process.env)) if (!Object.hasOwn(originalEnv, key)) delete process.env[key]
    Object.assign(process.env, originalEnv)
  }
}

const ts = (n) => `${1000 + n}.000001`
const msg = (n, chars) => ({ user: 'U1', text: 'x'.repeat(chars), ts: ts(n) })
const micros = (value) => Number(value.replace('.', ''))

// Mimics Slack's bounds and ordering over a fixed set of messages.
function slackPage(all, { oldest, latest, inclusive, limit }, newestFirst) {
  const inRange = all.filter((m) =>
    (!oldest || micros(m.ts) > micros(oldest) || (inclusive === 'true' && m.ts === oldest)) &&
    (!latest || micros(m.ts) < micros(latest) || (inclusive === 'true' && m.ts === latest)))
  if (newestFirst) inRange.reverse()
  return inRange.slice(0, Number(limit))
}
const thread = (all) => (params) => {
  const replies = slackPage(all.slice(1), params, false)
  const messages = [all[0], ...replies].slice(0, Number(params.limit))
  return { ok: true, messages, has_more: replies.length + 1 > messages.length }
}
const channel = (all) => (params) => ({ ok: true, messages: slackPage(all, params, true) })

// Follows each hint literally until a page is not shortened.
async function followHints(call, name, firstArgs) {
  const seen = []
  let args = firstArgs
  for (let i = 0; i < 100; i++) {
    const { result, text } = await call(name, args)
    assert.ok(text.length <= BUDGET, `result of ${text.length} characters`)
    assert.ok(result.messages, result.error)
    seen.push(...result.messages)
    if (!result.truncated) return seen
    const next = args.limit ? { limit: args.limit } : {}
    for (const [, key, value] of result.hint.matchAll(/(\w+)="([^"]*)"/g)) next[key] = value
    if (result.hint.includes('inclusive=false')) next.inclusive = false
    args = next
  }
  assert.fail('no progress while following hints')
}

for (const name of ['read_thread', 'read_channel']) {
  const respond = name === 'read_thread' ? thread : channel

  test(`${name}: a page within the budget is unchanged`, () => {
    const all = [msg(0, 10), msg(1, 10)]
    return fixture(respond(all), async ({ call, calls }) => {
      const { result } = await call(name)
      assert.deepEqual(Object.keys(result), name === 'read_thread'
        ? ['ok', 'messages', 'channel', 'thread_ts', 'has_more'] : ['ok', 'messages'])
      assert.equal(result.messages.length, 2)
      assert.deepEqual(calls, [name === 'read_thread'
        ? { channel: 'CDEFAULT', ts: PARENT, limit: '20' } : { channel: 'CDEFAULT', limit: '20' }])
    })
  })

  test(`${name}: an oversized page keeps whole messages from the start`, () => {
    const all = Array.from({ length: 10 }, (_, n) => msg(n, 14_000))
    return fixture(respond(all), async ({ call }) => {
      const { result, text } = await call(name, { limit: 10 })
      const page = name === 'read_thread' ? all : [...all].reverse()
      assert.ok(text.length <= BUDGET)
      assert.equal(result.truncated, true)
      assert.equal(result.messages.length, 4)
      assert.equal(result.omitted_messages, 6)
      assert.deepEqual(result.messages.map((m) => [m.ts, m.text]), page.slice(0, 4).map((m) => [m.ts, m.text]))
      assert.ok(result.hint.includes(`${name === 'read_thread' ? 'oldest' : 'latest'}="${page[3].ts}"`))
      assert.ok(result.hint.includes('channel="CDEFAULT"'))
    })
  })

  test(`${name}: following the hints returns every message`, () => {
    const all = Array.from({ length: 40 }, (_, n) => msg(n, n % 7 === 3 ? 70_000 : 5_000 + (n % 5) * 9_000))
    return fixture(respond(all), async ({ call }) => {
      // The limit covers the whole range: unshortened pages are not traversed here.
      const seen = await followHints(call, name, { limit: 100 })
      const ids = [...new Set(seen.map((m) => m.ts))]
      assert.deepEqual(ids.sort(), all.map((m) => m.ts).sort())
      assert.ok(seen.filter((m) => m.ts !== PARENT).length === all.length - 1, 'only the parent repeats')
    })
  })

  test(`${name}: a single oversized message is reduced without splitting a surrogate pair`, async () => {
    for (const prefix of ['', 'a']) {
      const big = {
        user: 'U1', ts: PARENT, text: prefix + '😀'.repeat(40_000),
        blocks: [{ type: 'divider' }], attachments: [{ text: 'a' }],
      }
      await fixture(respond([big]), async ({ call }) => {
        const { result, text } = await call(name)
        assert.ok(text.length <= BUDGET && text.length > BUDGET - 10)
        const [m] = result.messages
        assert.equal(m.message_truncated, true)
        assert.ok(!('blocks' in m) && !('attachments' in m))
        assert.ok(m.text.isWellFormed?.() ?? !/[\ud800-\udbff]$/.test(m.text))
        assert.ok(big.text.startsWith(m.text))
        assert.ok(!('truncated' in result), 'nothing was left out')
      })
    }
  })

  test(`${name}: oversized blocks are dropped before the text is cut`, () => {
    const big = { ...msg(0, 100), blocks: [{ type: 'section', text: 'y'.repeat(BUDGET) }] }
    return fixture(respond([big]), async ({ call }) => {
      const { result } = await call(name)
      assert.equal(result.messages[0].text, big.text)
      assert.equal(result.messages[0].message_truncated, true)
    })
  })

  test(`${name}: huge reactions cannot exceed the budget`, () => {
    const big = { ...msg(0, 100), reactions: [{ name: 'eyes', count: 1, users: Array(10_000).fill('U000000') }] }
    return fixture(respond([big]), async ({ call }) => {
      const { result, text } = await call(name)
      assert.ok(text.length <= BUDGET)
      assert.equal(result.messages.length, 1)
    })
  })
}

test('read_thread: shortened page drops the cursor, unshortened keeps it', async () => {
  for (const [chars, shortened] of [[10, false], [40_000, true]]) {
    const page = { ok: true, messages: [msg(0, chars), msg(1, chars)], has_more: false, response_metadata: { next_cursor: 'abc' } }
    await fixture(() => page, async ({ call }) => {
      const { result } = await call('read_thread')
      assert.equal(result.has_more, true)
      assert.equal(result.next_cursor, shortened ? undefined : 'abc')
    })
  }
})

test('read_thread: a repeated parent does not block a new oversized message', () => {
  const all = [msg(0, 50_000), msg(1, 80_000)]
  return fixture(thread(all), async ({ call }) => {
    const seen = await followHints(call, 'read_thread', {})
    assert.ok(seen.some((m) => m.ts === ts(1) && m.message_truncated))
  })
})

test('read_thread: inclusive bounds neither stall nor skip', () => {
  const all = Array.from({ length: 6 }, (_, n) => msg(n, 40_000))
  return fixture(thread(all), async ({ call }) => {
    const seen = await followHints(call, 'read_thread', { oldest: ts(2), latest: ts(5), inclusive: true })
    for (const n of [2, 3, 4, 5]) assert.ok(seen.some((m) => m.ts === ts(n)), ts(n))
  })
})

test('read_channel: oldest/latest reach Slack and survive the hint', () => {
  const all = Array.from({ length: 10 }, (_, n) => msg(n, 25_000))
  return fixture(channel(all), async ({ call, calls }) => {
    const seen = await followHints(call, 'read_channel', { oldest: ts(1), latest: ts(8) })
    assert.deepEqual(seen.map((m) => m.ts), [7, 6, 5, 4, 3, 2].map(ts))
    assert.deepEqual(calls[0], { channel: 'CDEFAULT', limit: '20', oldest: ts(1), latest: ts(8) })
    assert.ok(calls.every((c) => c.oldest === ts(1)))
  })
})

for (const field of ['oldest', 'latest']) {
  test(`read_channel: rejects malformed ${field} before fetch`, () => fixture(channel([]), async ({ call, calls }) => {
    for (const value of [null, 1000.1, '', 'no-ts', '1', '1.1234567', '1.1\n', ' 1.1']) {
      const { result, isError } = await call('read_channel', { [field]: value })
      assert.equal(isError, true)
      assert.match(result.error, new RegExp(`^Invalid (type|value).*parameter \`${field}\``))
    }
    assert.deepEqual(calls, [])
  }))
}
