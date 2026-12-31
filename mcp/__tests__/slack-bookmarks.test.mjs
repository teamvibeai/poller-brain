// list_bookmarks: bookmarks.list goes out form-encoded (no JSON exception was
// ever confirmed for it) and the tool result keeps its shape.
// Loads the prelude of slack.mjs (importing the file would start the stdio
// server) and mocks fetch. Run: node mcp/__tests__/slack-bookmarks.test.mjs
import { readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import assert from 'node:assert/strict'

process.env.SLACK_CHANNEL = 'C_DEFAULT'
process.env.SLACK_BOT_TOKEN = 'xoxb-test'

const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'slack.mjs'), 'utf8')
const prelude = src.split('// --- stdio transport ---')[0]
  .replace(/'\.\/lib\/([^']+)'/g, (_, file) => JSON.stringify(pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'lib', file)).href))
const exports = '\nexport { handleTool }\n'
const { handleTool } = await import('data:text/javascript,' + encodeURIComponent(prelude + exports))

const calls = []
globalThis.fetch = async (url, opts) => {
  calls.push({ url, ...opts })
  return {
    json: async () => ({
      ok: true,
      bookmarks: [
        { id: 'Bk1', title: 'Docs', link: 'https://example.com/docs', emoji: ':book:', type: 'link', date_created: 1700000000, channel_id: 'C1' },
      ],
    }),
  }
}

const expected = {
  ok: true,
  bookmarks: [
    { id: 'Bk1', title: 'Docs', link: 'https://example.com/docs', emoji: ':book:', type: 'link', created: 1700000000 },
  ],
}

// explicit channel, then the default one from the environment
for (const [args, channel] of [[{ channel: 'C1' }, 'C1'], [{}, 'C_DEFAULT']]) {
  calls.length = 0
  const result = await handleTool('list_bookmarks', args)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://slack.com/api/bookmarks.list')
  assert.equal(calls[0].headers['Content-Type'], 'application/x-www-form-urlencoded')
  assert.equal(calls[0].body, `channel_id=${channel}`)
  assert.deepEqual(result, expected)
}

console.log('list_bookmarks: passed')
