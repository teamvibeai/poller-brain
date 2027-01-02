// get_feedback: schema, returned fields, fixed error codes and path encoding,
// through tools/call with a fake API. No stdio or live API.
// Like teamvibe-api-delivery.test.mjs, loads the server via a data URL.
// Run: node mcp/__tests__/teamvibe-api-get-feedback.test.mjs
import { readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'

const API = 'https://api.invalid/base'
const TOKEN = 'SECRET_TOKEN'

let pass = 0, fail = 0
const ok = (n, c) => { if (c) { pass++; console.log('  ✓', n) } else { fail++; console.log('  ✗ FAIL', n) } }

const mcpDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const prelude = readFileSync(join(mcpDir, 'teamvibe-api.mjs'), 'utf8')
  .split('// --- stdio transport ---')[0]
  .replace("'./lib/validate-args.mjs'", JSON.stringify(pathToFileURL(join(mcpDir, 'lib', 'validate-args.mjs')).href))

let instance = 0
async function loadServer(url, token) {
  process.env.TEAMVIBE_API_URL = url
  process.env.TEAMVIBE_POLLER_TOKEN = token
  const source = `${prelude}\nexport { handleRequest }\n// ${instance++}\n`
  return (await import('data:text/javascript,' + encodeURIComponent(source))).handleRequest
}

let calls = []
let reply
const realFetch = globalThis.fetch
globalThis.fetch = async (url, opts) => { calls.push({ url, opts }); return reply() }
const json = (status, body) => () => new Response(JSON.stringify(body), { status })

try {
  const handleRequest = await loadServer(API, TOKEN)
  const call = async (args, name = 'get_feedback') => {
    calls = []
    const response = JSON.parse(await handleRequest({ id: 1, method: 'tools/call', params: { name, arguments: args } }))
    const text = response.result.content[0].text
    return { text, body: JSON.parse(text), isError: response.result.isError === true }
  }

  const tools = JSON.parse(await handleRequest({ id: 1, method: 'tools/list' })).result.tools
  const schema = tools.find((t) => t.name === 'get_feedback')?.inputSchema
  ok('tool is listed', !!schema)
  ok('schema is strict', schema?.additionalProperties === false && JSON.stringify(schema?.required) === '["feedbackId"]')

  for (const [label, args, expected] of [
    ['missing ID', {}, 'Missing required parameter `feedbackId` for get_feedback'],
    ['empty ID', { feedbackId: '' }, 'Invalid value for parameter `feedbackId` for get_feedback: minimum length 1'],
    ['non-string ID', { feedbackId: 4 }, 'Invalid type for parameter `feedbackId` for get_feedback: expected string, got number'],
    ['unknown argument', { feedbackId: 'F1', extra: 1 }, 'Unknown parameter `extra` for get_feedback. Allowed parameters: feedbackId.'],
  ]) {
    const r = await call(args)
    ok(`${label} is refused`, r.isError && r.body.ok === false && r.body.error === expected && calls.length === 0)
  }

  const stored = { feedbackId: 'F1', status: 'open', updatedAt: '2000-01-01T00:00:00.000Z', issueUrl: null, issueSyncedAt: null }
  reply = json(200, { ...stored, context: 'private text', channelId: 'C_OTHER' })
  const success = await call({ feedbackId: 'F1' })
  ok('success returns exactly the five fields', !success.isError && success.text === JSON.stringify(stored))
  ok('success reads the right path with the token', calls.length === 1 && calls[0].url === `${API}/feedback/F1`
    && (calls[0].opts.method ?? 'GET') === 'GET' && calls[0].opts.headers.Authorization === `Bearer ${TOKEN}`)

  const leak = `LEAK ${TOKEN} ${API}`
  for (const [label, fake, code] of [
    ['404', json(404, { error: 'Feedback not found', detail: leak }), 'not_found'],
    ['503', json(503, { error: leak }), 'unavailable'],
    ['500 non-JSON', () => new Response(leak, { status: 500 }), 'unavailable'],
    ['other refusal', json(401, { error: leak }), 'unavailable'],
    ['network error', () => { throw new TypeError(leak) }, 'unavailable'],
    ['200 non-JSON', () => new Response(leak, { status: 200 }), 'unavailable'],
    ['200 without a state', json(200, { error: leak }), 'unavailable'],
    ['200 null', json(200, null), 'unavailable'],
  ]) {
    reply = fake
    const r = await call({ feedbackId: 'F1' })
    ok(`${label} gives ${code} only`, r.text === JSON.stringify({ ok: false, error: code }))
  }

  reply = json(404, {})
  for (const feedbackId of ['a/b', 'a?b=1', 'a#b', '../secrets', '..\\secrets', '%2e%2e', './x']) {
    await call({ feedbackId })
    const url = calls.length === 1 ? new URL(calls[0].url) : null
    ok(`${JSON.stringify(feedbackId)} stays one path segment`,
      url?.pathname === `/base/feedback/${encodeURIComponent(feedbackId)}` && url.search === '' && url.hash === '')
  }
  for (const feedbackId of ['.', '..', '\ud800']) {
    const r = await call({ feedbackId })
    ok(`${JSON.stringify(feedbackId)} sends no request`, r.body.error === 'not_found' && calls.length === 0)
  }

  // The other tools keep reporting the platform's own error text.
  reply = json(404, { error: 'Schedule not found' })
  const other = await call({ scheduleId: 'S1' }, 'delete_scheduled_message')
  ok('other tools report errors as before', other.isError && other.body.error === 'Schedule not found')

  const unconfigured = await loadServer('', '')
  calls = []
  const response = JSON.parse(await unconfigured({ id: 1, method: 'tools/call', params: { name: 'get_feedback', arguments: { feedbackId: 'F1' } } }))
  ok('unconfigured API gives unavailable', response.result.content[0].text === '{"ok":false,"error":"unavailable"}' && calls.length === 0)
} finally {
  globalThis.fetch = realFetch
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
