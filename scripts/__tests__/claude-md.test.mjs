// Guards the always-loaded base CLAUDE.md: size budget, rules moved or condensed
// out of it, cross-file references, pinned safety text and the modal-forms skill.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const read = path => readFileSync(join(root, path), 'utf8')
const claude = read('CLAUDE.md')
const modalPath = 'skills/modal-forms/SKILL.md'

// Text from a heading up to the next heading of the same or a higher level.
function section(markdown, heading) {
  const lines = markdown.split('\n')
  const start = lines.indexOf(heading)
  assert.notEqual(start, -1, `missing heading: ${heading}`)
  const level = heading.indexOf(' ')
  let fenced = false
  let end = start + 1
  for (; end < lines.length; end++) {
    if (lines[end].startsWith('```')) fenced = !fenced
    const next = /^(#+) /.exec(lines[end])
    if (!fenced && next && next[1].length <= level) break
  }
  return lines.slice(start, end).join('\n').trim()
}

const requires = (text, phrases) => {
  for (const phrase of phrases) assert.ok(text.includes(phrase), `missing: ${phrase}`)
}

test('CLAUDE.md stays at least 5 KB below its 31043 byte size before the trim', () => {
  assert.ok(Buffer.byteLength(claude) <= 31043 - 5 * 1024, `${Buffer.byteLength(claude)} bytes`)
})

test('Modal Forms is a stub of at most five lines that names the skill path', () => {
  const stub = section(claude, '## Modal Forms')
  assert.ok(stub.split('\n').filter(Boolean).length <= 5)
  requires(stub, ['`modals`', '`send_message`', `$CLAUDE_CONFIG_DIR/${modalPath}`])
  requires(section(claude, '## Message Types'), ['`modal_submission`', '`view_closed`'])
})

test('modal rules live in the modal-forms skill', () => {
  requires(read(modalPath), [
    'each gets its own button',
    'identify which form was submitted',
    'Block Kit modal format',
    'unique `block_id`',
    'keys in the submission values',
    '1–24 characters',
    'at most 100 blocks',
    '`private_metadata` to 3000',
    'at most 150 characters',
    '`min_length` must be an integer',
    'checks all views before any API call',
    'Do not automatically resend or delete the message',
    'you receive a `view_closed` message',
  ])
})

test('condensed Channel Brain Isolation keeps rule, anti-pattern and data plane', () => {
  requires(section(claude, '## Channel Brain Isolation (read before designing cross-brain features)'), [
    "customer's GitHub organization",
    '**no read access**',
    'cannot enumerate',
    '`gh repo list`, `gh search`',
    'your own (CWD)',
    '**Anti-pattern (do not do this):**',
    'metric, dashboard or eval',
    '`HEARTBEAT.md`, `memory/`, `reports/`',
    '`gh api`, cloning or filesystem access',
    'data plane',
    '**a new report field**',
    'DynamoDB / AppSync GraphQL',
    'Poller `/events`',
    '200 brains across 10 customer orgs',
    'redesign before writing code',
  ])
})

test('heartbeat section keeps the handler without examples or recipe', () => {
  const heartbeat = section(claude, '## Task Scheduling & Heartbeat (deprecated)')
  assert.ok(!heartbeat.includes('```'), 'duplicate schedule examples are back')
  assert.ok(!heartbeat.includes('Migration recipe'))
  requires(heartbeat, [
    'Do not add new HEARTBEAT.md tasks',
    '`runAt` (one-time) or `cron` (recurring)',
    '`MAINTENANCE_DISABLED`',
    'scripts/maintenance-guard.sh',
    'items to scheduled messages',
    'delete each line once its message is created',
    'delete the file once it is empty',
    'Never depend on heartbeat for time-critical work',
  ])
})

test('Reporting Issues is a top-level section', () => {
  requires(section(claude, '## Reporting Issues'), ['mcp__teamvibe-api__submit_feedback', '`PENDING_ISSUES.md` is deprecated'])
})

const sha = text => createHash('sha256').update(text).digest('hex').slice(0, 16)
const paragraph = start => {
  const line = claude.split('\n').find(l => l.startsWith(start))
  assert.ok(line, `missing paragraph: ${start}`)
  return line
}

// Silence, sentinel, thread routing and secrets text is word for word. Change a
// hash only together with a deliberate change of that rule.
test('silence, sentinel, thread routing and secrets rules are unchanged', () => {
  assert.deepEqual({
    respond: sha(section(claude, '## CRITICAL: How to Respond')),
    reactions: sha(section(claude, '### When to react with emoji vs reply with text')),
    routing: sha(section(claude, '### Reply thread routing — `thread_ts` defaults')),
    secrets: sha(section(claude, '## Secrets')),
    optOut: sha(paragraph('Before any heartbeat')),
    heartbeatSilence: sha(paragraph('5. Never write to Slack')),
    pollingThread: sha(paragraph('3. **Thread targeting**')),
  }, {
    respond: 'c872c6219ff2729e',
    reactions: '2759d640a3061b92',
    routing: 'a64ee3d48d16f2d9',
    secrets: '64f5c3d21ba98dde',
    optOut: '82ceaf5e99c0299f',
    heartbeatSilence: 'a41126332535735a',
    pollingThread: '79aef56be800aded',
  })
  requires(claude, ['`NO_FURTHER_RESPONSE_NEEDED`'])
})

const markdownFiles = ['CLAUDE.md', 'MAINTENANCE.md', ...readdirSync(join(root, 'skills'), { recursive: true })
  .filter(f => f.endsWith('.md') && !f.includes('node_modules'))
  .map(f => join('skills', f))]
const slug = heading => heading.toLowerCase().replace(/[^\p{L}\p{N}_\- ]/gu, '').replaceAll(' ', '-')
const headings = markdown => markdown.split('\n').filter(l => /^#+ /.test(l)).map(l => l.replace(/^#+ /, ''))

// Inline-code paths under docs/, skills/ or scripts/. They are repo-root paths;
// inside a skill they may also be relative to the skill or one of its parents.
function missingCodePaths(file, markdown) {
  const bases = ['.']
  for (let dir = dirname(file); dir !== '.' && dir !== 'skills'; dir = dirname(dir)) bases.push(dir)
  const prose = markdown.replace(/^\s*```[\s\S]*?^\s*```/gm, '')
  return [...prose.matchAll(/`((?:docs|skills|scripts)\/(?:[\w./-]*[\w/])?)(?=[` #:])/g)]
    .map(([, path]) => path)
    .filter(path => !bases.some(base => existsSync(join(root, base, path))))
}

test('a broken inline path is reported in MAINTENANCE.md and in skills', () => {
  for (const file of ['MAINTENANCE.md', 'skills/memory/consolidate/SKILL.md']) {
    assert.deepEqual(
      missingCodePaths(file, 'from `skills/memory/no-such/SKILL.md`, run `scripts/no-such.sh --all` and `docs/no-such.md`'),
      ['skills/memory/no-such/SKILL.md', 'scripts/no-such.sh', 'docs/no-such.md'],
    )
  }
})

test('links and base-brain paths resolve', () => {
  const broken = []
  for (const file of markdownFiles) {
    const text = read(file)
    const prose = text.replace(/^```[\s\S]*?^```/gm, '').replace(/`[^`\n]*`/g, '')
    for (const [, target] of prose.matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^[a-z]+:/i.test(target)) continue
      const [path, anchor] = target.split('#')
      const full = path ? resolve(root, dirname(file), path) : join(root, file)
      if (!existsSync(full)) broken.push(`${file}: ${target}`)
      else if (anchor && !headings(readFileSync(full, 'utf8')).map(slug).includes(anchor)) broken.push(`${file}: ${target}`)
    }
    for (const path of missingCodePaths(file, text)) broken.push(`${file}: ${path}`)
    for (const [, path] of text.matchAll(/\$\{?CLAUDE_CONFIG_DIR\}?\/([\w./-]*\w)(?![\w./-]*[<{*])/g)) {
      if (!existsSync(join(root, path))) broken.push(`${file}: $CLAUDE_CONFIG_DIR/${path}`)
    }
  }
  for (const [, name] of claude.matchAll(/(?:the |The )`([a-z-]+)` skill/g)) {
    if (!existsSync(join(root, 'skills', name, 'SKILL.md'))) broken.push(`CLAUDE.md: skill ${name}`)
  }
  assert.deepEqual(broken, [])
})

test('named CLAUDE.md sections cited by MAINTENANCE.md and skills exist', () => {
  const titles = headings(claude)
  const broken = []
  let found = 0
  for (const file of markdownFiles.filter(f => f !== 'CLAUDE.md')) {
    const text = read(file).replace(/\s+/g, ' ')
    for (const m of text.matchAll(/CLAUDE\.md(?:'s)? (?:"([^"]+)"|(Reporting Issues) section)/g)) {
      const name = m[1] ?? m[2]
      found++
      if (!titles.some(title => title.startsWith(name))) broken.push(`${file}: ${name}`)
    }
  }
  assert.ok(found >= 5, `only ${found} section references found`)
  assert.deepEqual(broken, [])
})

test('modal-forms skill has valid frontmatter and valid JSON examples', () => {
  const skill = read(modalPath)
  const frontmatter = /^---\nname: modal-forms\ndescription: \|\n((?:  .+\n)+)---\n/.exec(skill)
  assert.ok(frontmatter, 'invalid frontmatter')
  requires(frontmatter[1], ['send a form', '`modals`', '`modal_submission`', '`view_closed`'])
  const examples = [...skill.matchAll(/^```json\n([\s\S]*?)^```$/gm)]
  assert.equal(examples.length, 2)
  for (const [, json] of examples) assert.ok(Array.isArray(JSON.parse(json).modals))
})
