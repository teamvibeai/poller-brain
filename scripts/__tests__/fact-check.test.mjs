import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, symlinkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const script = fileURLToPath(new URL('../fact-check.mjs', import.meta.url))
const NOTE = 'memory/semantic/note.md'
const DATE = '2030-03-10'

function fixture(t, files = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fact-check-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const write = (path, content = 'x\n') => {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), content)
  }
  for (const [path, content] of Object.entries(files)) write(path, content)
  const run = (date = DATE) => {
    const r = spawnSync(process.execPath, [script, dir, date], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    return r.stdout
  }
  const results = date => [...run(date).matchAll(/^(ok|missing) (\S+):(\d+) (.*)$/gm)]
    .map(m => ({ status: m[1], file: m[2], line: Number(m[3]), claim: m[4] }))
  const statuses = () => Object.fromEntries(results().map(r => [r.claim, r.status]))
  return { dir, write, run, results, statuses }
}

test('existing and missing paths are recognised with anchors, line numbers and quotes', t => {
  const lines = [
    'See `tools/a.sh:12` and `tools/gone.sh:3-9`.',
    'Read [guide](../procedural/guide.md#setup) and [old](../procedural/old.md#setup).',
    'Run "tools/b.py" or \'tools/lost.py\'.',
    'Also tools/c.ts#L4, and (tools/nope.ts:7:2).',
    'Run `bash "$CLAUDE_CONFIG_DIR/scripts/consolidation-apply.sh" .` or `$CLAUDE_CONFIG_DIR/scripts/not-here.sh`.',
    'Helpers `consolidation-commit.sh` and `not-a-helper.sh`.',
    'Check `semantic/other.md:entry_point` and [next](other.md).',
  ]
  const { results, statuses } = fixture(t, {
    [NOTE]: `${lines.join('\n')}\n`, 'memory/semantic/other.md': 'x\n', 'memory/procedural/guide.md': 'x\n',
    'tools/a.sh': '', 'tools/b.py': '', 'tools/c.ts': '',
  })
  const all = []
  for (let day = 10; day < 14; day++) all.push(...results(`2030-03-${day}`))
  const found = Object.fromEntries(all.map(r => [r.claim, r.status]))
  assert.deepEqual(found, {
    'tools/a.sh:12': 'ok', 'tools/gone.sh:3-9': 'missing',
    '../procedural/guide.md#setup': 'ok', '../procedural/old.md#setup': 'missing',
    'tools/b.py': 'ok', 'tools/lost.py': 'missing',
    'tools/c.ts#L4': 'ok', 'tools/nope.ts:7:2': 'missing',
    '$CLAUDE_CONFIG_DIR/scripts/consolidation-apply.sh': 'ok', '$CLAUDE_CONFIG_DIR/scripts/not-here.sh': 'missing',
    'consolidation-commit.sh': 'ok', 'not-a-helper.sh': 'missing',
    'semantic/other.md:entry_point': 'ok', 'other.md': 'ok',
  })
  assert.equal(all.find(r => r.claim === 'tools/gone.sh:3-9').line, 1)
  assert.equal(all.find(r => r.claim === 'tools/nope.ts:7:2').file, NOTE)
  assert.ok(Object.keys(statuses()).length <= 10)
})

test('code blocks, placeholders, globs, retired entries and outside paths are not reported', t => {
  const text = [
    '```bash', 'bash memory/gone-fenced.sh', '```',
    '- item', '  ~~~', '  memory/gone-tilde.md', '  ~~~',
    '> ```', '> memory/gone-quoted.md', '> ```',
    '', '    memory/gone-indented.md', '',
    'Placeholders `memory/semantic/<name>.md`, `memory/daily/YYYY-MM-DD.md`, memory/{a,b}.md, path/to/file.md.',
    'Globs `memory/semantic/*.md`, memory/**/x.md, `memory/file?.md`.',
    'Outside `/etc/gone.sh`, `~/gone.sh`, `../../../gone.md`, `$HOME/gone.sh`, [up](../../../gone.md).',
    'Elsewhere `src/app.ts`, acme/portal:memory/gone.md, https://example.com/memory/gone.md and Node.js.',
    '- [MEM-1:obsolete] `memory/gone-mem.md`',
    '- OBSOLETE: replaced, `memory/gone-old.md`',
  ].join('\n')
  const { run } = fixture(t, { [NOTE]: `${text}\n` })
  assert.equal(run(), 'fact_check: no checkable claims\n')
})

test('indented code inside list items and after headings is not reported', t => {
  const text = [
    '- item', '', '      memory/gone-in-list.md', '', '      memory/gone-in-list-again.md',
    '1. step', '', '\t\tmemory/gone-tabbed.md',
    '- outer', '  - inner', '', '        memory/gone-nested.md',
    '-     memory/gone-after-marker.md',
    '## Heading', '    memory/gone-after-heading.md',
    '- item', '', '  ## Inner heading', '      memory/gone-after-inner-heading.md',
    'Title', '---', '    memory/gone-after-setext.md',
    '```', 'x', '```', '    memory/gone-after-fence.md',
  ].join('\n')
  assert.equal(fixture(t, { [NOTE]: `${text}\n` }).run(), 'fact_check: no checkable claims\n')
})

test('indented prose of list items and paragraphs is still checked', t => {
  const text = [
    '- item', '', '    memory/in-item.md',
    '  - nested', '', '      memory/in-nested.md',
    '', '  memory/back-in-outer.md',
    '10. step', '', '    memory/in-numbered.md',
    '', 'Paragraph', '    memory/continued.md',
    '## Heading', '- after `memory/after-heading.md`',
  ].join('\n')
  const { statuses } = fixture(t, { [NOTE]: `${text}\n` })
  assert.deepEqual(Object.keys(statuses()), ['memory/in-item.md', 'memory/in-nested.md', 'memory/back-in-outer.md',
    'memory/in-numbered.md', 'memory/continued.md', 'memory/after-heading.md'])
})

test('nothing in memory is executed and links leading outside the brain are not followed', t => {
  const outside = fixture(t, { 'secret.md': '`memory/from-outside.md`\n' })
  const { dir, write, statuses } = fixture(t)
  write(NOTE, [
    'Run `touch ran.sh` and `$(touch ran2.sh)`; then `tools/run.sh`.',
    '`linked/secret.md` `alias.md` [alias](../../alias.md) `memory/gone.md`',
  ].join('\n'))
  write('tools/run.sh', `#!/bin/sh\ntouch "${join(dir, 'ran3')}"\n`)
  symlinkSync(outside.dir, join(dir, 'linked'))
  symlinkSync(join(outside.dir, 'secret.md'), join(dir, 'alias.md'))
  symlinkSync(join(outside.dir, 'secret.md'), join(dir, 'memory/semantic/leak.md'))
  mkdirSync(join(dir, 'memory/core'))
  symlinkSync(outside.dir, join(dir, 'memory/core/leak'))
  const before = readdirSync(dir, { recursive: true }).sort()
  assert.deepEqual(statuses(), { 'ran.sh': 'missing', 'ran2.sh': 'missing', 'tools/run.sh': 'ok', 'memory/gone.md': 'missing' })
  assert.deepEqual(readdirSync(dir, { recursive: true }).sort(), before)
  assert.equal(existsSync(join(dir, 'ran3')), false)
})

test('selection is stable for a date and successive days cover every file without writing', t => {
  const files = {}
  for (let i = 0; i < 23; i++) files[`memory/${['core', 'semantic', 'procedural'][i % 3]}/f${i}.md`] = `\`memory/gone-${i}.md\`\n`
  const { dir, run, results } = fixture(t, files)
  assert.equal(run(), run())
  assert.match(run(), /^fact_check: claims 23, checked (10|3), missing (10|3)$/m)
  const start = Date.parse(DATE)
  const covered = days => new Set(days.flatMap(n => results(new Date(start + n * 86400000).toISOString().slice(0, 10)).map(r => r.file)))
  // Three pages: any five successive days contain one full round; so does a weekly schedule.
  for (let first = 0; first < 6; first++) assert.equal(covered([0, 1, 2, 3, 4].map(n => first + n)).size, 23)
  assert.equal(covered([0, 7, 14, 21, 28, 35, 42, 49, 56]).size, 23)
  for (const [path, content] of Object.entries(files)) assert.equal(readFileSync(join(dir, path), 'utf8'), content)
})

test('a brain without claims gives a clear empty result', t => {
  assert.equal(fixture(t).run(), 'fact_check: no checkable claims\n')
  assert.equal(fixture(t, { [NOTE]: 'The team prefers short updates.\n' }).run(), 'fact_check: no checkable claims\n')
})

test('consolidation runs the fact check after semantic lifecycle review', () => {
  const skill = readFileSync(new URL('../../skills/memory/consolidate/SKILL.md', import.meta.url), 'utf8')
  const at = heading => skill.indexOf(heading)
  assert.ok(at('### 5b. ') < at('### 5b-facts.') && at('### 5b-facts.') < at('### 5c.'))
  assert.match(skill.slice(at('### 5b-facts.'), at('### 5c.')), /scripts\/fact-check\.mjs" \. YYYY-MM-DD/)
})
