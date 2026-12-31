// get_user_info: resolves one user ID via users.info (form-encoded, cached) and
// returns a fixed set of fields. Loads the prelude of slack.mjs (importing the
// file would start the stdio server) and mocks fetch.
// Run: node mcp/__tests__/slack-user-info.test.mjs
import { readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import assert from 'node:assert/strict'

process.env.SLACK_BOT_TOKEN = 'xoxb-test'

const here = dirname(fileURLToPath(import.meta.url))
const src = readFileSync(join(here, '..', 'slack.mjs'), 'utf8')
const prelude = src.split('// --- stdio transport ---')[0]
  .replace(/'\.\/lib\/([^']+)'/g, (_, file) => JSON.stringify(pathToFileURL(join(here, '..', 'lib', file)).href))
const exports = '\nexport { handleTool, handleRequest, resolveDisplayName, TOOLS }\n'
const { handleTool, handleRequest, resolveDisplayName, TOOLS } =
  await import('data:text/javascript,' + encodeURIComponent(prelude + exports))

// Each user ID maps to the Slack response served for it.
const responses = new Map()
const calls = []
globalThis.fetch = async (url, opts) => {
  calls.push({ url, ...opts })
  const id = new URLSearchParams(opts.body).get('user')
  return { json: async () => responses.get(id) }
}
console.error = () => {}

const slackUser = (id, extra = {}, profile = {}) => ({
  ok: true,
  user: {
    id,
    name: 'handle',
    real_name: 'Example Person',
    is_bot: false,
    deleted: false,
    tz: 'Etc/UTC',
    tz_offset: 0,
    is_admin: true,
    ...extra,
    profile: {
      display_name: 'Example',
      real_name: 'Example Person',
      email: 'person@example.com',
      phone: '000',
      title: 'Title',
      ...profile,
    },
  },
})
const info = (user_id) => handleTool('get_user_info', { user_id })

const tool = TOOLS.find((t) => t.name === 'get_user_info')
assert.ok(tool, 'get_user_info is registered')
assert.deepEqual(tool.inputSchema.required, ['user_id'])

// person, bot, deactivated user; deepEqual also proves no other field leaks
responses.set('U0PERSON', slackUser('U0PERSON'))
responses.set('U0BOT', slackUser('U0BOT', { is_bot: true, real_name: 'Example Bot', tz: undefined }, { display_name: 'Bot' }))
responses.set('W0GONE', slackUser('W0GONE', { deleted: true }))
const person = { ok: true, user_id: 'U0PERSON', display_name: 'Example', real_name: 'Example Person', is_bot: false, deleted: false, tz: 'Etc/UTC' }
assert.deepEqual(await info('U0PERSON'), person)
assert.deepEqual(await info('U0BOT'), { ok: true, user_id: 'U0BOT', display_name: 'Bot', real_name: 'Example Bot', is_bot: true, deleted: false, tz: null })
assert.deepEqual(await info('W0GONE'), { ...person, user_id: 'W0GONE', deleted: true })
assert.equal(calls[0].url, 'https://slack.com/api/users.info')
assert.equal(calls[0].headers['Content-Type'], 'application/x-www-form-urlencoded')
assert.equal(calls[0].body, 'user=U0PERSON')

// empty or blank display name falls back to the real name
responses.set('U0EMPTY', slackUser('U0EMPTY', {}, { display_name: '' }))
responses.set('U0BLANK', slackUser('U0BLANK', { real_name: undefined }, { display_name: '  ' }))
assert.equal((await info('U0EMPTY')).display_name, 'Example Person')
assert.equal((await info('U0BLANK')).display_name, 'Example Person')

// invalid IDs are refused before any request
calls.length = 0
for (const bad of ['', 'someone', 'u0person', 'C0CHANNEL', 'B0BOT', 'U', '<@U0PERSON', 'U0PERSON>', '<#U0PERSON>', 'U0PERSON,U0BOT', ['U0PERSON'], 5, undefined]) {
  await assert.rejects(info(bad), /invalid user_id/, `refused: ${JSON.stringify(bad)}`)
}
assert.equal(calls.length, 0)

// Slack refusals: distinct clear errors, never the ID returned as a name
responses.set('U0MISSING', { ok: false, error: 'user_not_found' })
responses.set('U0NOSCOPE', { ok: false, error: 'missing_scope' })
responses.set('U0LIMITED', { ok: false, error: 'ratelimited' })
await assert.rejects(info('U0MISSING'), /user_not_found, Slack has no user U0MISSING/)
await assert.rejects(info('U0NOSCOPE'), /missing_scope.*users:read/)
await assert.rejects(info('U0LIMITED'), /ratelimited/)
const response = JSON.parse(await handleRequest({ id: 1, method: 'tools/call', params: { name: 'get_user_info', arguments: { user_id: 'U0MISSING' } } }))
assert.equal(response.result.isError, true)
assert.match(JSON.parse(response.result.content[0].text).error, /user_not_found/)

// a failed name lookup elsewhere (list_thread_participants) must not turn into
// a name here, and failures are not cached
responses.set('U0LATER', { ok: false, error: 'user_not_found' })
assert.equal(await resolveDisplayName('U0LATER'), 'U0LATER')
await assert.rejects(info('U0LATER'), /user_not_found/)
responses.set('U0LATER', slackUser('U0LATER'))
assert.equal((await info('U0LATER')).display_name, 'Example')

// repeated calls send one request, in either input form, also when parallel
calls.length = 0
responses.set('U0REPEAT', slackUser('U0REPEAT'))
const [a, b] = await Promise.all([info('U0REPEAT'), info('<@U0REPEAT>')])
assert.deepEqual(await info('U0REPEAT'), a)
assert.deepEqual(b, a)
assert.equal(await resolveDisplayName('U0REPEAT'), 'Example')
assert.equal(calls.length, 1)

console.log('get_user_info: passed')
