import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const script = fileURLToPath(new URL('../mem-blocked-items.mjs', import.meta.url))
const repo = fileURLToPath(new URL('../../../../', import.meta.url))

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mem-blocked-items-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const write = (path, content) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), content)
  }
  const run = () => {
    const result = spawnSync(process.execPath, [script, dir], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    const lines = result.stdout.trimEnd().split('\n')
    assert.equal(lines.length, 2)
    assert.ok(lines[0].startsWith('BLOCKED_ITEMS_JSON: ['))
    assert.ok(lines[1].startsWith('BLOCKED_ITEMS_COUNTS_JSON: {'))
    const [items, counts] = lines.map(line => JSON.parse(line.slice(line.indexOf(': ') + 2)))
    return { items, ...counts }
  }
  return { write, run }
}

test('scans episodic notes, not SUMMARY, oldest first with one-line items', t => {
  const f = fixture(t)
  f.write('memory/SUMMARY.md', '- Summary only (blocked since 2020-01-01)\n')
  f.write('memory/semantic/note.md', '- Semantic only (blocked since 2020-01-01)\n')
  f.write('memory/episodic/a.md', '- [ ] Newer   example item (blocked since 2021-03-02)\r\n')
  f.write('memory/episodic/archive/b.md', '## Older example item (blocked since 2021-01-05)\n')
  assert.deepEqual(f.run(), {
    items: [
      { item: 'Older example item', blockedSince: '2021-01-05' },
      { item: 'Newer example item', blockedSince: '2021-03-02' },
    ],
    total: 2,
    skipped: 0,
  })
})

test('limits entries to 10 and items to 120 characters, keeping the total', t => {
  const f = fixture(t)
  const lines = Array.from({ length: 12 }, (_, i) =>
    `- item ${i} ${'x'.repeat(200)} (blocked since 2021-01-${String(i + 1).padStart(2, '0')})`)
  f.write('memory/episodic/many.md', lines.reverse().join('\n'))
  const result = f.run()
  assert.equal(result.items.length, 10)
  assert.equal(result.total, 12)
  assert.equal(result.items[0].blockedSince, '2021-01-01')
  assert.equal(result.items[9].blockedSince, '2021-01-10')
  assert.ok(result.items.every(entry => entry.item.length === 120))
})

test('skips and counts invalid and future dates', t => {
  const f = fixture(t)
  f.write('memory/episodic/dates.md', [
    '- valid (blocked since 2021-02-28)',
    '- no such day (blocked since 2021-02-29)',
    '- wrong shape (blocked since 1.2.2021)',
    '- empty (blocked since )',
    '- future (blocked since 9999-01-01)',
  ].join('\n'))
  assert.deepEqual(f.run(), { items: [{ item: 'valid', blockedSince: '2021-02-28' }], total: 1, skipped: 4 })
})

test('counts verbatim copies once and ignores quoted markers and maintenance output', t => {
  const f = fixture(t)
  f.write('memory/episodic/source.md', '- Example item (blocked since 2021-04-01)\n')
  f.write('memory/episodic/copy.md', [
    '- Example item (blocked since 2021-05-01)',
    'Use `(blocked since YYYY-MM-DD)` for blocked items.',
    '```',
    '- fenced (blocked since 2021-01-01)',
    '```',
  ].join('\n'))
  for (const name of ['reflection-2021-06-01.md', 'consolidation-progress-2021-06-01.md',
    'archive/consolidation-history-2021-H1.md']) {
    f.write(`memory/episodic/${name}`, '- quoted elsewhere (blocked since 2021-01-01)\n')
  }
  assert.deepEqual(f.run(), { items: [{ item: 'Example item', blockedSince: '2021-04-01' }], total: 1, skipped: 0 })
})

test('a missing directory gives an empty list', t => {
  assert.deepEqual(fixture(t).run(), { items: [], total: 0, skipped: 0 })
})

test('documents the marker, the report field and the ramp-up caveat', () => {
  const flat = path => readFileSync(join(repo, path), 'utf8').replace(/\s+/g, ' ')
  const skill = flat('skills/memory/consolidate/SKILL.md')
  assert.match(skill, /known to be blocked gets `\(blocked since YYYY-MM-DD\)` in its `memory\/episodic\/` source text/)
  assert.match(skill, /Relocation keeps the marker verbatim/)
  assert.match(skill, /already blocked item without a marker gets today's UTC date when it is first recognised/)
  assert.match(skill, /mem-blocked-items\.mjs" \./)

  const maintenance = readFileSync(join(repo, 'MAINTENANCE.md'), 'utf8')
  const rows = maintenance.split('\n').filter(line => /^\| `(heartbeatStatus|reflectionStatus|blockedItems)` /.test(line))
  assert.deepEqual(rows.map(row => row.split('`')[1]), ['heartbeatStatus', 'reflectionStatus', 'blockedItems'])
  assert.match(rows[2], /Optional.*BLOCKED_ITEMS_JSON.*Reports without it stay valid/)

  for (const text of [skill, maintenance.replace(/\s+/g, ' ')]) {
    assert.match(text, /Ages start at first detection, so a zero in the first weeks is not a health signal/)
  }
})
