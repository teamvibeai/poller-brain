import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const skill = readFileSync(new URL('../../SKILL.md', import.meta.url), 'utf8')
const line = start => skill.split('\n').find(l => l.startsWith(start)) ?? ''
const rule = line('- `recommendations`:')

test('[base-brain] is chosen by the changed file as well as by who benefits', () => {
  assert.match(rule, /change is in a file that belongs to the base brain, even when only this channel benefits, or if it would benefit all agents/)
  assert.match(rule, /path is under `\$CLAUDE_CONFIG_DIR`, not under the current brain repository/)
})

test('a [base-brain] item is reported and submitted, not carried as a brain task', () => {
  assert.match(rule, /in the report and send it once with `mcp__teamvibe-api__submit_feedback`/)
  assert.match(rule, /do not carry it over as a task of this brain \(no `\(blocked since …\)` marker\)/)
  assert.match(line('Consult the brain\'s recommendation lifecycle'), /prior `\[base-brain\]` item is not this brain's task: once sent with `submit_feedback` it is `Moot`/)
})

test('an example names an existing base-brain file', () => {
  const path = skill.match(/^\s*- "\[base-brain\][^"\n]*\$CLAUDE_CONFIG_DIR\/([\w./-]+\.\w+)/m)?.[1]
  assert.ok(path, 'no [base-brain] example with a base-brain file path')
  assert.ok(existsSync(fileURLToPath(new URL(`../../../../../${path}`, import.meta.url))), path)
})
