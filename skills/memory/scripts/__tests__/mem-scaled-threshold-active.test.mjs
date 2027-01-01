import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const script = fileURLToPath(new URL('../mem-scaled-threshold.ts', import.meta.url))
const dated = n => `MEM-2026-01-02-030405-11111111-2222-3333-4444-${String(n).padStart(12, '0')}`

// CI runs *.test.mjs before installing packages. Let Node load the TypeScript
// sources directly, and stub the Markdown parser that the registry mode never calls.
const loader = `
import { registerHooks } from 'node:module'
registerHooks({ resolve(specifier, context, next) {
  if (specifier === 'mdast-util-from-markdown')
    return { url: 'data:text/javascript,export const fromMarkdown = null', shortCircuit: true }
  if (specifier.startsWith('.') && specifier.endsWith('.js') && context.parentURL?.endsWith('.ts'))
    return next(specifier.slice(0, -3) + '.ts', context)
  return next(specifier, context)
} })`

function run(t, registry) {
  const dir = mkdtempSync(join(tmpdir(), 'mem-threshold-active-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'memory'))
  writeFileSync(join(dir, 'CLAUDE.md'), '# Placeholder brain\n')
  if (registry !== null) writeFileSync(join(dir, 'memory/MEM_REGISTRY.md'), registry)
  const child = spawnSync(process.execPath,
    ['--import', `data:text/javascript,${encodeURIComponent(loader)}`, script, '--mode', 'registry'],
    { env: { ...process.env, BRAIN_ROOT: dir }, encoding: 'utf8' })
  assert.equal(child.status, 0, child.stderr)
  return JSON.parse(child.stdout.trim().split('\n').at(-1))
}

for (const columns of [4, 5]) {
  test(`counts ACTIVE and ACTIVE pointer rows in the ${columns}-column form`, t => {
    const row = (key, status, pointer) => {
      const middle = columns === 5 ? `| ${pointer ? 'core/rules.md:3' : '—'} ` : ''
      return `| ${key} | ${status} | 2026-01-01 ${middle}| ${pointer ? 'see core/rules.md — Placeholder rule' : 'placeholder'} |\n`
    }
    const result = run(t, `| Key | Status | Created | ${columns === 5 ? 'Obsoleted | ' : ''}Description |\n` +
      `|---|---|---|${columns === 5 ? '---|' : ''}---|\n` +
      row('MEM-1', 'ACTIVE', false) + row('MEM-2', 'ACTIVE', true) +
      row(dated(3), 'ACTIVE', false) + row(dated(4), 'ACTIVE', true) + row(dated(5), 'ACTIVE', true) +
      row('MEM-6', 'OBSOLETE', true) + row('MEM-7', 'REMOVED', false) + row(dated(8), 'REMOVED', true))
    assert.equal(result.activeRows, 5)
    assert.equal(result.activePointerRows, 3)
    assert.equal(result.entryCount, 8)
    assert.equal(result.pointerRows, 5)
  })
}

test('a missing or empty registry has no active rows', t => {
  for (const registry of [null, '']) {
    const result = run(t, registry)
    assert.equal(result.activeRows, 0)
    assert.equal(result.activePointerRows, 0)
  }
})

test('a malformed row is not counted and keeps its diagnostic', t => {
  const result = run(t, '| MEM-1 | ACTIVE | 2026-01-01 | extra | extra | see core/rules.md — Placeholder |\n')
  assert.equal(result.activeRows, 0)
  assert.equal(result.activePointerRows, 0)
  assert.deepEqual(result.diagnostics, [{ line: 1, reason: 'expected four or five bounded cells; using 150B row allowance' }])
})
