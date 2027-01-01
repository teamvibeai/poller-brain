// duplicate_recent_message warning for send_message. Loads the server prelude
// with mocked fetch and clock; no network calls are made.
// Run: node --test mcp/__tests__/slack-duplicate-warning.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRecentSends } from '../lib/recent-sends.mjs'

process.env.SLACK_CHANNEL = 'C_DEFAULT'
process.env.SLACK_THREAD_TS = '1000.0001'
process.env.SLACK_BOT_TOKEN = 'xoxb-test'

const serverUrl = new URL('../slack.mjs', import.meta.url)
const source = readFileSync(serverUrl, 'utf8')
  .split('// --- stdio transport ---')[0]
  .replace(/'(\.\/lib\/[^']+)'/g, (_, path) => JSON.stringify(new URL(path, serverUrl).href))

const MINUTE = 60 * 1000
const START = Date.UTC(2030, 0, 1)
const LONG = 'This is an invented status update that is long enough.'
let instance = 0

// A fresh server instance per test, so no records leak between tests.
async function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: START })
  const { handleRequest } = await import('data:text/javascript,' + encodeURIComponent(source + '\nexport { handleRequest }\n') + `#${instance++}`)
  const state = { posts: 0, failPost: false }
  t.mock.method(globalThis, 'fetch', async (url) => {
    const post = url.endsWith('/chat.postMessage')
    if (post && state.failPost) return { json: async () => ({ ok: false, error: 'invalid_blocks' }) }
    if (post) state.posts++
    return { json: async () => ({ ok: true, ts: '1000.0002', channel: { is_im: true } }) }
  })
  const send = async (args) => {
    const response = JSON.parse(await handleRequest({
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'send_message', arguments: args },
    }))
    return JSON.parse(response.result.content[0].text)
  }
  return { send, state }
}

const warned = (result) => Boolean(result.warning_codes?.includes('duplicate_recent_message'))

test('repeat to the same thread warns with the first send time and is still sent', async (t) => {
  const { send, state } = await fixture(t)
  assert.equal(warned(await send({ text: LONG })), false)
  t.mock.timers.tick(9 * MINUTE)
  const result = await send({ text: `  ${LONG.replaceAll(' ', '\n ')} ` })
  assert.equal(result.ok, true)
  assert.equal(warned(result), true)
  assert.equal(result.warnings.find((w) => w.code === 'duplicate_recent_message').first_sent_at, new Date(START).toISOString())
  assert.equal(state.posts, 2)
})

test('another thread, channel, root, text or blocks does not warn', async (t) => {
  const { send } = await fixture(t)
  await send({ text: LONG })
  for (const args of [
    { text: LONG, thread_ts: '2000.0001' },
    { text: LONG, thread_ts: null },
    { text: LONG, channel: 'C_OTHER' },
    { text: `${LONG} And one more sentence.` },
    { text: LONG, blocks: [{ type: 'divider' }] },
  ]) {
    assert.equal(warned(await send(args)), false, JSON.stringify(args))
  }
})

test('a repeat after 10 minutes does not warn', async (t) => {
  const { send } = await fixture(t)
  await send({ text: LONG })
  t.mock.timers.tick(10 * MINUTE + 1)
  assert.equal(warned(await send({ text: LONG })), false)
})

test('texts under 40 characters never warn, 40 characters do', async (t) => {
  const { send } = await fixture(t)
  for (const text of ['Done.', 'x'.repeat(39), `${' '.repeat(40)}Done.`]) {
    await send({ text })
    assert.equal(warned(await send({ text })), false, JSON.stringify(text))
  }
  await send({ text: 'x'.repeat(40) })
  assert.equal(warned(await send({ text: 'x'.repeat(40) })), true)
})

test('a failed send is not recorded', async (t) => {
  const { send, state } = await fixture(t)
  state.failPost = true
  assert.equal((await send({ text: LONG })).ok, false)
  state.failPost = false
  assert.equal(warned(await send({ text: LONG })), false)
})

test('dry_run warns before sending and records nothing', async (t) => {
  const { send, state } = await fixture(t)
  assert.equal(warned(await send({ text: LONG, dry_run: true })), false)
  assert.equal(warned(await send({ text: LONG, dry_run: true })), false)
  assert.equal(warned(await send({ text: LONG })), false)
  const preview = await send({ text: LONG, dry_run: true })
  assert.equal(preview.dry_run, true)
  assert.equal(warned(preview), true)
  assert.equal(state.posts, 1)
})

test('the warning and the process output do not carry the message text', async (t) => {
  const { send } = await fixture(t)
  const written = []
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream)
    t.mock.method(stream, 'write', (chunk, ...rest) => { written.push(String(chunk)); return write(chunk, ...rest) })
  }
  await send({ text: LONG })
  const result = await send({ text: LONG })
  assert.equal(warned(result), true)
  assert.equal(JSON.stringify(result).includes(LONG), false)
  assert.equal(written.join('').includes(LONG), false)
})

test('a record holds only the hash and the send time', () => {
  const recent = createRecentSends({ now: () => START })
  recent.record({ channel: 'C1', text: LONG, blocks: [{ type: 'section', text: { type: 'mrkdwn', text: LONG } }] })
  const [entry, ...rest] = recent.entries()
  assert.deepEqual(rest, [])
  assert.deepEqual(Object.keys(entry).sort(), ['at', 'hash'])
  assert.match(entry.hash, /^[0-9a-f]{64}$/)
  assert.equal(entry.at, START)
})

test('a posted message is recorded even when modal registration then fails', async (t) => {
  process.env.TEAMVIBE_API_URL = 'https://platform.test'
  process.env.TEAMVIBE_POLLER_TOKEN = 'test-token'
  t.after(() => {
    delete process.env.TEAMVIBE_API_URL
    delete process.env.TEAMVIBE_POLLER_TOKEN
  })
  const { send } = await fixture(t)
  const modals = [{ view: { type: 'modal', title: { type: 'plain_text', text: 'Form' }, blocks: [] } }]
  // The mocked platform returns no modalDefId, so registration fails.
  const failed = await send({ text: LONG, modals })
  assert.equal(failed.ok, false)
  assert.equal(failed.message_posted, true)
  assert.equal(warned(await send({ text: LONG })), true)
})

test('at most 50 records are kept, oldest dropped first', () => {
  const recent = createRecentSends({ now: () => START })
  const message = (n) => ({ channel: 'C1', text: `Invented message number ${n}, padded to be long enough.` })
  for (let n = 0; n < 50; n++) recent.record(message(n))
  assert.notEqual(recent.check(message(0)), null)
  recent.record(message(50))
  assert.equal(recent.check(message(0)), null)
  assert.equal(recent.entries().length, 50)
  assert.notEqual(recent.check(message(1)), null)
  assert.notEqual(recent.check(message(50)), null)
})

test('age limit applies per record and a repeat reports the oldest live one', () => {
  let time = START
  const recent = createRecentSends({ now: () => time })
  const message = { channel: 'C1', text: LONG }
  recent.record(message)
  time += 9 * MINUTE
  recent.record(message)
  time = START + 10 * MINUTE
  assert.equal(recent.check(message).first_sent_at, new Date(START).toISOString())
  time += 1
  assert.equal(recent.check(message).first_sent_at, new Date(START + 9 * MINUTE).toISOString())
  time = START + 20 * MINUTE
  assert.equal(recent.check(message), null)
})
