// Guards the generalizability gate that consolidation applies before promoting memory.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const read = path => readFileSync(join(root, path), 'utf8')
const skill = read('skills/memory/consolidate/SKILL.md')
const between = (from, to) => {
  const start = skill.indexOf(`\n${from}`)
  const end = skill.indexOf(`\n${to}`)
  assert.ok(start >= 0 && end > start, `missing section: ${from}`)
  return skill.slice(start, end)
}
const step4 = between('### 4. Promote to Long-Term Memory', '### 4a.')
const step5 = between('### 5. Promote Mistakes', '### 5b.')
const gate = step4.slice(step4.indexOf('#### Generalizability gate'))
const question = 'does this hold beyond the one event, person or thread it came from?'
const link = '[Generalizability gate](#generalizability-gate)'

test('steps 4 and 5 each contain the check once, spelled out only in step 4', () => {
  assert.equal(step4.split('#### Generalizability gate').length, 2)
  assert.equal(skill.split(question).length, 2)
  assert.ok(gate.includes(question))
  assert.equal(step5.split(link).length, 2)
  assert.ok(step5.indexOf(link) < step5.indexOf('**Determine the promotion path:**'))
  assert.ok(step5.includes('a rejected entry stays unchanged with status `new`'))
})

test('the gate keeps one-offs low, passes standing wishes, orders by cost and reports rejections', () => {
  for (const phrase of [
    'stays in the daily or episodic tier',
    'explicit standing wish ("always", "from now on") passes without repetition',
    'break ties, by the cost of being wrong',
    'one line per rejected candidate, with the reason, in the report\'s `decisions`',
    'at most ten, plus one line counting the rest',
  ]) assert.ok(gate.includes(phrase), `missing: ${phrase}`)
})

test('the gate shows one pass and one rejection', () => {
  assert.equal(gate.match(/^- Pass: /gm)?.length, 1)
  assert.equal(gate.match(/^- Reject: /gm)?.length, 1)
})

test('the addition stays within 1.5 KB and defers to Rule Placement Before Capture', () => {
  const lines = (text, marker) => text.split('\n').filter(line => line.includes(marker)).join('\n')
  const added = [gate, lines(step5, link), lines(read('MAINTENANCE.md'), '**Promotion gate**')]
  assert.ok(added.every(Boolean))
  assert.ok(Buffer.byteLength(added.join('\n')) <= 1536, `${Buffer.byteLength(added.join('\n'))} bytes`)
  assert.ok(gate.includes('[Rule Placement Before Capture](../SKILL.md#rule-placement-before-capture) still applies'))
  assert.ok(gate.includes('existing pointers and pending lessons stay'))
  assert.match(read('skills/memory/SKILL.md'), /^### Rule Placement Before Capture$/m)
})

test('MAINTENANCE.md points to the gate in one sentence', () => {
  const line = read('MAINTENANCE.md').split('\n').filter(l => l.includes('consolidate/SKILL.md#generalizability-gate'))
  assert.equal(line.length, 1)
  assert.ok(line[0].includes('do not count toward the 5-item cap'))
})
