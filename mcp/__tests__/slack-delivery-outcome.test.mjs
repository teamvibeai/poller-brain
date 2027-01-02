// send_message says whether the message was posted, not posted or unknown.
// Loads the server prelude with a fake fetch and shortened limits; no network calls.
// Run: node --test mcp/__tests__/slack-delivery-outcome.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

process.env.SLACK_CHANNEL = 'C_DEFAULT'
process.env.SLACK_THREAD_TS = '1000.0001'
process.env.SLACK_MESSAGE_TS = '1000.0001'
process.env.SLACK_BOT_TOKEN = 'xoxb-secret-token'

const serverUrl = new URL('../slack.mjs', import.meta.url)
const source = readFileSync(serverUrl, 'utf8')
  .split('// --- stdio transport ---')[0]
  .replace(/'(\.\/lib\/[^']+)'/g, (_, path) => JSON.stringify(new URL(path, serverUrl).href))

const LONG = 'This is an invented status update that is long enough.'
const POSTED_TS = '1000.000200'
const reply = (data, status = 200) => ({ ok: status < 300, status, json: async () => data })
const notJson = (status) => ({ ok: status < 300, status, json: async () => { throw new SyntaxError('SECRET_BODY <html>') } })
const hang = () => new Promise(() => {})
const accepted = () => reply({ ok: true, ts: POSTED_TS })
const READS = {
  'conversations.info': () => reply({ ok: true, channel: { is_channel: true } }),
  'auth.test': () => reply({ ok: true, user_id: 'U_SELF', bot_id: 'B_SELF' }),
  'conversations.replies': () => reply({ ok: true, messages: [{ user: 'U_OTHER', ts: '1000.0001', text: 'hi' }] }),
}
let instance = 0

// A fresh server instance per test, so no records or caches leak between tests.
async function fixture() {
  const { handleRequest, sendLimits } = await import('data:text/javascript,' + encodeURIComponent(source + '\nexport { handleRequest, sendLimits }\n') + `#${instance++}`)
  const state = { post: accepted, reads: { ...READS }, posts: [] }
  globalThis.fetch = async (url, options) => {
    const method = url.split('/api/')[1]
    if (method !== 'chat.postMessage') return state.reads[method](options)
    state.posts.push(options)
    return state.post(options)
  }
  const send = async (args = { text: LONG }) => {
    const response = JSON.parse(await handleRequest({
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'send_message', arguments: args },
    }))
    return { isError: Boolean(response.result.isError), ...JSON.parse(response.result.content[0].text) }
  }
  return { send, state, sendLimits }
}

const duplicate = (result) => Boolean(result.warning_codes?.includes('duplicate_recent_message'))

test('limits default to 30 s for the post and 5 s for the reads', async () => {
  const { sendLimits } = await fixture()
  assert.deepEqual(sendLimits, { postMs: 30_000, warningReadsMs: 5_000 })
})

test('an accepted post reports ts, channel and thread_ts as used', async () => {
  const { send } = await fixture()
  const inThread = await send()
  assert.equal(inThread.ok, true)
  assert.equal(inThread.ts, POSTED_TS)
  assert.equal(inThread.channel, 'C_DEFAULT')
  assert.equal(inThread.thread_ts, '1000.0001')
  assert.deepEqual(inThread.warning_codes, ['missing_recipient_tag'])
  assert.equal(inThread.warnings.length, 1)
  const root = await send({ text: 'Root post', channel: 'C_OTHER', thread_ts: null })
  assert.deepEqual(root, { isError: false, ok: true, ts: POSTED_TS, channel: 'C_OTHER', thread_ts: null })
})

const unknownCases = [
  ['network error', () => { throw new TypeError('SECRET_BODY socket hang up') }],
  ['timeout', hang],
  ['stalled body', () => ({ ok: true, status: 200, json: hang })],
  ['non-JSON answer', () => notJson(200)],
  ['non-JSON 429', () => notJson(429)],
  ['5xx HTML page', () => notJson(502)],
  ['5xx with ok:false', () => reply({ ok: false, error: 'SECRET_BODY' }, 503)],
  ['5xx with ok:true', () => reply({ ok: true, ts: POSTED_TS }, 500)],
  ['non-success status with ok:true', () => reply({ ok: true, ts: POSTED_TS }, 404)],
  ['JSON without ok', () => reply({ message: 'SECRET_BODY' })],
  ['JSON null', () => reply(null)],
  ['truthy ok', () => reply({ ok: 'true', ts: POSTED_TS })],
  ['ok without ts', () => reply({ ok: true, note: 'SECRET_BODY' })],
  ['ok with numeric ts', () => reply({ ok: true, ts: 1000.0002 })],
  ['ok with malformed ts', () => reply({ ok: true, ts: 'SECRET_BODY' })],
]

for (const [label, post] of unknownCases) {
  test(`delivery_unknown: ${label}`, async () => {
    const { send, state, sendLimits } = await fixture()
    sendLimits.postMs = 20
    state.post = post
    const result = await send()
    assert.deepEqual(result, {
      isError: true,
      ok: false,
      error: 'delivery_unknown',
      detail: 'The message may have been posted. Read the thread (the channel for a root post) before sending it again.',
    })
    assert.equal(state.posts.length, 1)
    state.post = accepted
    assert.equal(duplicate(await send()), true)
  })
}

test('the post limit aborts the request', async () => {
  const { send, state, sendLimits } = await fixture()
  sendLimits.postMs = 20
  state.post = hang
  await send()
  assert.equal(state.posts[0].signal.aborted, true)
})

for (const [label, status, error] of [['200', 200, 'invalid_blocks'], ['429', 429, 'ratelimited'], ['400', 400, 'invalid_arguments']]) {
  test(`ok:false with status ${label} is a failure, not unknown, and is not recorded`, async () => {
    const { send, state } = await fixture()
    state.post = () => reply({ ok: false, error }, status)
    assert.deepEqual(await send(), { isError: true, ok: false, error: `Slack API chat.postMessage: ${error}` })
    assert.equal(state.posts.length, 1)
    state.post = accepted
    assert.equal(duplicate(await send()), false)
  })
}

for (const method of Object.keys(READS)) {
  test(`a hanging ${method} after the post returns the accepted result`, { timeout: 2000 }, async () => {
    const { send, state, sendLimits } = await fixture()
    sendLimits.warningReadsMs = 20
    state.reads[method] = hang
    const result = await send()
    assert.deepEqual(result, { isError: false, ok: true, ts: POSTED_TS, channel: 'C_DEFAULT', thread_ts: '1000.0001' })
  })
}

test('the reads share one limit and a finished warning is kept', { timeout: 2000 }, async () => {
  const { send, state, sendLimits } = await fixture()
  sendLimits.warningReadsMs = 100
  // Only the trigger-message read of the override check hangs.
  state.reads['conversations.replies'] = (options) =>
    String(options.body).includes('latest=') ? hang() : READS['conversations.replies']()
  const result = await send({ text: LONG, thread_ts: '2000.0001' })
  assert.equal(result.ok, true)
  assert.equal(result.thread_ts, '2000.0001')
  assert.deepEqual(result.warning_codes, ['missing_recipient_tag'])
})

test('a failed thread read after the post drops the tag warning', async () => {
  const { send, state } = await fixture()
  state.reads['conversations.replies'] = () => { throw new TypeError('offline') }
  const result = await send()
  assert.deepEqual(result, { isError: false, ok: true, ts: POSTED_TS, channel: 'C_DEFAULT', thread_ts: '1000.0001' })
})
