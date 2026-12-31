// Regression tests for poller-brain#794: `**bold**` and backtick-wrapped links.
// Load the server prelude and mock fetch; no Slack/network calls are made.
// Run: node --test mcp/__tests__/slack-markdown-repair.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'

process.env.SLACK_CHANNEL = 'C_DEFAULT'
process.env.SLACK_THREAD_TS = '1000.0001'
process.env.SLACK_BOT_TOKEN = 'xoxb-test'

const serverPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'slack.mjs')
const prelude = readFileSync(serverPath, 'utf8').split('// --- stdio transport ---')[0]
  .replace(/'\.\/lib\/([^']+)'/g, (_, file) => JSON.stringify(pathToFileURL(join(dirname(serverPath), 'lib', file)).href))
const { buildSendPayload, handleRequest } = await import('data:text/javascript,' +
  encodeURIComponent(prelude + '\nexport { buildSendPayload, handleRequest }\n'))

const URL_A = 'https://example.com/a'
const repair = (text) => buildSendPayload({ text }).effectiveText

test('both repairs: start, mid-sentence, before punctuation', () => {
  for (const [input, expected] of [
    ['**Done** today', '*Done* today'],
    ['It is **done** today', 'It is *done* today'],
    ['It is **done**. **Really**, (**yes**): **ok**!', 'It is *done*. *Really*, (*yes*): *ok*!'],
    ['**Note:** text', '*Note:* text'],
    ['**a** **b**\n- **two words**', '*a* *b*\n- *two words*'],
    ['run **`npm test`** now', 'run *`npm test`* now'],
    [`\`${URL_A}\` is up`, `${URL_A} is up`],
    [`open \`${URL_A}\` now`, `open ${URL_A} now`],
    [`open \`${URL_A}\`. Or \`${URL_A}\`, (\`${URL_A}\`)`, `open ${URL_A}. Or ${URL_A}, (${URL_A})`],
  ]) assert.equal(repair(input), expected, input)
})

test('code, other inline code, globs, powers and unpaired markers stay unchanged', () => {
  for (const input of [
    '```\n**x** `https://example.com/a`\n```',
    '```js\nunclosed **x**',
    '``` **x** ```',
    'use `**x**` here',
    'use ``a ` **x**`` here',
    `run \`curl ${URL_A}\` now`,
    `\`${URL_A} ${URL_A}\``,
    'route `https://example.com/*` and `https://example.com/{id}`',
    'files src/**/x.ts',
    'src/**/a.ts and lib/**/b.ts',
    '**/*.ts and docs/**',
    'match **/build and dist/** only',
    '**.js and **.ts',
    '2**3 and 4**5',
    'a ** b ** c',
    'an unpaired ** marker, **open',
    '**two\nlines**',
    '** spaced ** and ***triple***',
    `x\`${URL_A}\`y`,
  ]) {
    const r = buildSendPayload({ text: input })
    assert.equal(r.effectiveText, input)
    assert.equal(r.transformed, null, input)
  }
})

test('existing URL repairs are unchanged and combine with the new ones', () => {
  for (const [input, expected] of [
    [`*${URL_A}*`, URL_A],
    [`*see ${URL_A}*`, `*see <${URL_A}>*`],
    [`**${URL_A}**`, URL_A],
    [`**${URL_A}**: ok`, `${URL_A}: ok`],
    [`**see ${URL_A}**: ok`, `*see <${URL_A}>*: ok`],
    [`**\`${URL_A}\`**.`, `*<${URL_A}>*.`],
    [`*\`${URL_A}\`*:`, `*<${URL_A}>*:`],
    [`*see \`${URL_A}\`*`, `*see <${URL_A}>*`],
  ]) {
    assert.equal(repair(input), expected, input)
  }
  const r = buildSendPayload({ text: `*${URL_A}* **b** \`${URL_A}\` *see ${URL_A}*` })
  assert.equal(r.effectiveText, `${URL_A} *b* ${URL_A} *see <${URL_A}>*`)
  assert.deepEqual(r.transformed, {
    reason: 'bold_wrapped_url_in_text', code_wrapped_url_unwrapped: true,
    double_asterisk_bold_fixed: true, bold_url_stripped: true, bold_url_wrapped: true,
  })
})

test('table rows moved to a markdown block keep GFM bold', () => {
  const r = buildSendPayload({ text: '**Result**\n\n| **a** | b |\n|---|---|\n| 1 | 2 |' })
  assert.match(r.blocks.find((b) => b.type === 'markdown').text, /\| \*\*a\*\* \|/)
  assert.equal(r.blocks[0].text.text, '*Result*')
  assert.equal(r.transformed.reason, 'pipe_table_in_text')
  assert.equal(r.transformed.double_asterisk_bold_fixed, true)
})

async function callTool(name, args) {
  const calls = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, opts) => {
    let body = opts.body
    if (opts.headers?.['Content-Type']?.startsWith('application/json')) body = JSON.parse(body)
    else if (typeof body === 'string' || body instanceof URLSearchParams) body = Object.fromEntries(new URLSearchParams(body))
    calls.push({ url: String(url), body })
    return { ok: true, json: async () => ({ ok: true, ts: '1.2', upload_url: 'https://upload.test', file_id: 'F1', messages: [] }) }
  }
  try {
    const response = JSON.parse(await handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }))
    return { result: JSON.parse(response.result.content[0].text), calls }
  } finally {
    globalThis.fetch = realFetch
  }
}

const INPUT = `**Done**: \`${URL_A}\``
const OUTPUT = `*Done*: ${URL_A}`

test('dry_run shows the repaired text', async () => {
  const { result, calls } = await callTool('send_message', { text: INPUT, dry_run: true })
  assert.equal(result.payload.text, OUTPUT)
  assert.equal(result.transformed.double_asterisk_bold_fixed, true)
  assert.equal(result.transformed.code_wrapped_url_unwrapped, true)
  assert.equal(calls.length, 0)
})

test('update_message repairs text and section, leaving supplied blocks alone', async () => {
  const own = { type: 'section', text: { type: 'mrkdwn', text: '**mine**' } }
  const { result, calls } = await callTool('update_message', { ts: '1.1', text: INPUT, blocks: [own] })
  assert.equal(calls[0].body.text, OUTPUT)
  assert.equal(calls[0].body.blocks[0].text.text, OUTPUT)
  assert.deepEqual(calls[0].body.blocks[1], own)
  assert.equal(result.transformed.double_asterisk_bold_fixed, true)
})

test('upload comment is repaired and reported', async () => {
  const { result, calls } = await callTool('upload_file', { filepath: serverPath, initial_comment: INPUT })
  const complete = calls.find((c) => c.url.endsWith('/files.completeUploadExternal'))
  assert.equal(complete.body.initial_comment, OUTPUT)
  assert.equal(result.transformed.code_wrapped_url_unwrapped, true)
})

test('long asterisk- and backtick-heavy text is processed in linear time', () => {
  for (const unit of ['**a ', '** ', '*', '**a**', '`a ** ', '` `` ', '\n`', '``` ']) {
    const text = unit.repeat(Math.ceil(200_000 / unit.length))
    const start = performance.now()
    repair(text)
    assert.ok(performance.now() - start < 2000, `${JSON.stringify(unit)} took too long`)
  }
})

test('a repair does not suppress the table warning when the agent supplies blocks', async () => {
  const { result, calls } = await callTool('send_message', {
    text: '**Result**\n\n| a | b |\n| 1 | 2 |',
    blocks: [{ type: 'divider' }],
  })
  const post = calls.find((c) => c.url.endsWith('/chat.postMessage'))
  assert.match(post.body.text, /^\*Result\*/)
  assert.equal(result.transformed.double_asterisk_bold_fixed, true)
  assert.ok(result.warning_codes?.includes('ascii_table_in_text'))
})
