import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const script = fileURLToPath(new URL('../mem-scaled-threshold.ts', import.meta.url))

// CI runs *.test.mjs before installing packages. Let Node load the TypeScript
// sources directly, and stub the Markdown parser that this mode never calls.
const loader = `
import { registerHooks } from 'node:module'
registerHooks({ resolve(specifier, context, next) {
  if (specifier === 'mdast-util-from-markdown')
    return { url: 'data:text/javascript,export const fromMarkdown = null', shortCircuit: true }
  if (specifier.startsWith('.') && specifier.endsWith('.js') && context.parentURL?.endsWith('.ts'))
    return next(specifier.slice(0, -3) + '.ts', context)
  return next(specifier, context)
} })`

function run(t, content, mode = 'preferences') {
  const dir = mkdtempSync(join(tmpdir(), 'mem-threshold-prefs-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'memory/core'), { recursive: true })
  writeFileSync(join(dir, 'CLAUDE.md'), '# Placeholder brain\n')
  const file = join(dir, 'memory/core/PREFERENCES.md')
  if (content !== null) writeFileSync(file, content)
  const child = spawnSync(process.execPath,
    ['--import', `data:text/javascript,${encodeURIComponent(loader)}`, script, '--mode', mode],
    { env: { ...process.env, BRAIN_ROOT: dir }, encoding: 'utf8' })
  assert.equal(child.status, 0, child.stderr)
  if (content !== null) assert.equal(readFileSync(file, 'utf8'), content, 'the CLI must not write')
  const lines = child.stdout.trim().split('\n')
  return { message: lines[0], ...JSON.parse(lines.at(-1)) }
}

// A file of exactly `bytes` bytes with `count` bullet entries under one category heading.
function sized(count, bytes) {
  const text = '## Style\n' + '- short\n'.repeat(count)
  return text + 'x'.repeat(bytes - Buffer.byteLength(text))
}

for (const [name, count, threshold] of [['few long entries', 3, 5000], ['many short entries', 40, 6300]]) {
  test(`${name}: equal to ${threshold}B is OK, one byte more is over`, t => {
    for (const [bytes, overCap] of [[threshold, false], [threshold + 1, true]]) {
      const result = run(t, sized(count, bytes))
      assert.equal(result.sizeBytes, bytes)
      assert.equal(result.entryCount, count)
      assert.equal(result.threshold, threshold)
      assert.equal(result.overCap, overCap)
      assert.match(result.message, new RegExp(`^PREFERENCES\\.md: ${bytes}B, ${count} entries, threshold ${threshold}B`))
      assert.equal(result.message.includes('review with the owner of the brain, do not trim'), overCap)
    }
  })
}

test('the same size is over with few long entries and OK with many short ones', t => {
  assert.equal(run(t, sized(3, 6000)).overCap, true)
  assert.equal(run(t, sized(60, 6000)).overCap, false)
})

test('counts list items and prose sections, not headings, nesting, code or comments', t => {
  const result = run(t, [
    '# Preferences', 'Intro prose.', '',
    '## Communication', '- one', '  - nested', '  continuation', '* two', '+ three', '1. four', '',
    '### Reports', '**Rule:** keep them short.', 'Second line.', '',
    '## Empty category', '', '---', '',
    '<!--', '- commented', '-->',
    '```', '- fenced', '## fenced heading', '```',
    '## Last', 'A paragraph.',
  ].join('\n'))
  assert.equal(result.entryCount, 6)
})

test('CRLF line endings and an unclosed fence are handled', t => {
  assert.equal(run(t, '## A\r\n- one\r\n```\r\n- fenced\r\n```\r\n- two\r\n').entryCount, 2)
  assert.equal(run(t, '- one\n```\n- fenced\n').entryCount, 1)
})

test('a comment marker quoted inside an entry does not hide later entries', t => {
  assert.equal(run(t, '- never write `<!--` in replies\n- two\n').entryCount, 2)
})

test('a missing file is reported and skipped', t => {
  const result = run(t, null)
  assert.equal(result.message, 'PREFERENCES.md: does not exist — skip.')
  assert.deepEqual([result.sizeBytes, result.entryCount, result.threshold, result.overCap], [0, 0, 5000, false])
})

test('an empty file is reported as empty', t => {
  const result = run(t, '')
  assert.match(result.message, /File is empty\./)
  assert.deepEqual([result.sizeBytes, result.entryCount, result.threshold, result.overCap], [0, 0, 5000, false])
})

test('a file without recognisable entries says so and uses the floor', t => {
  for (const [bytes, overCap] of [[5000, false], [5001, true]]) {
    const result = run(t, 'x'.repeat(bytes))
    assert.match(result.message, /No recognisable entries; the 5000B floor applies\./)
    assert.deepEqual([result.entryCount, result.threshold, result.overCap], [0, 5000, overCap])
  }
})
