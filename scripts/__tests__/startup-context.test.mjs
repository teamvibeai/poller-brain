import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

// Synthetic base and brain side by side; `outside` belongs to neither.
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'startup-context-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const put = (path, text) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
  for (const name of ['base/scripts', 'brain', 'outside']) mkdirSync(join(dir, name), { recursive: true })
  copyFileSync(join(root, 'scripts/startup-context.mjs'), join(dir, 'base/scripts/startup-context.mjs'))
  const run = () => {
    const out = execFileSync(process.execPath, [join(dir, 'base/scripts/startup-context.mjs'), join(dir, 'brain')], {
      encoding: 'utf8', env: { ...process.env, HOME: join(dir, 'outside'), USERPROFILE: join(dir, 'outside') },
    })
    const match = /^STARTUP_CONTEXT_JSON: (\{.*\})\n$/.exec(out)
    assert.ok(match, out)
    return { out, sizes: JSON.parse(match[1]) }
  }
  return { dir, put, run }
}

const bytes = text => Buffer.byteLength(text)
const zero = {
  baseClaudeMdBytes: 0, channelClaudeMdBytes: 0, channelImportsBytes: 0,
  baseSkillsBytes: 0, baseSkillsCount: 0, channelSkillsBytes: 0, channelSkillsCount: 0,
  skippedImports: 0, totalBytes: 0,
}

test('missing files count as 0', t => {
  assert.deepEqual(fixture(t).run().sizes, zero)
})

test('measures UTF-8 bytes of both CLAUDE.md files and recursive imports, each once', t => {
  const f = fixture(t)
  const base = 'Základ – žluťoučký kůň\n'
  const channel = 'Kanál\n@memory/A.md and @memory/missing.md\n@CLAUDE.md\n'
  const a = 'áčko\n@B.md\n'
  const b = 'béčko\n@A.md @../CLAUDE.md\n'
  f.put('base/CLAUDE.md', base)
  f.put('brain/CLAUDE.md', channel)
  f.put('brain/memory/A.md', a)
  f.put('brain/memory/B.md', b)
  assert.deepEqual(f.run().sizes, {
    ...zero,
    baseClaudeMdBytes: bytes(base),
    channelClaudeMdBytes: bytes(channel),
    channelImportsBytes: bytes(a) + bytes(b),
    totalBytes: bytes(base) + bytes(channel) + bytes(a) + bytes(b),
  })
})

test('stops following imports after five levels', t => {
  const f = fixture(t)
  f.put('brain/CLAUDE.md', '@1.md')
  for (let i = 1; i <= 7; i++) f.put(`brain/${i}.md`, `@${i + 1}.md`)
  assert.equal(f.run().sizes.channelImportsBytes, 5 * bytes('@2.md'))
})

test('ignores references in code spans, fenced blocks and addresses', t => {
  const f = fixture(t)
  f.put('brain/CLAUDE.md', '`@a.md`\n```\n@a.md\n```\n~~~~\n@a.md\n~~~~\nuser@a.md\n')
  f.put('brain/a.md', 'not imported')
  assert.equal(f.run().sizes.channelImportsBytes, 0)
})

test('does not read outside the brain and base directories and counts such imports', t => {
  const f = fixture(t)
  f.put('outside/secret.md', 'outside content')
  f.put('outside/home.md', 'outside content')
  f.put('outside/skill/SKILL.md', '---\nname: outside-skill\n---\n')
  f.put('base/shared.md', 'base')
  symlinkSync(join(f.dir, 'outside/secret.md'), join(f.dir, 'brain/link.md'))
  mkdirSync(join(f.dir, 'brain/.claude/skills'), { recursive: true })
  symlinkSync(join(f.dir, 'outside/skill'), join(f.dir, 'brain/.claude/skills/linked'))
  const channel = ['@../outside/secret.md', '@../outside/secret.md', `@${join(f.dir, 'outside/absent.md')}`,
    '@~/home.md', '@link.md', '@../base/shared.md'].join('\n')
  f.put('brain/CLAUDE.md', channel)
  assert.deepEqual(f.run().sizes, {
    ...zero,
    channelClaudeMdBytes: bytes(channel),
    channelImportsBytes: bytes('base'),
    // secret.md (also reached through the link), absent.md, home.md
    skippedImports: 3,
    totalBytes: bytes(channel) + bytes('base'),
  })
})

test('totals name and description of base and channel skills with counts', t => {
  const f = fixture(t)
  const skill = (path, frontmatter) => f.put(path, `---\n${frontmatter}\n---\n\n# Body is not counted\n`)
  skill('base/skills/one/SKILL.md', 'name: one\ndescription: |\n  První řádek\n  druhý\nallowed-tools: Read')
  skill('base/skills/two/SKILL.md', 'name: "two"\ndescription: >-\n  folded\n  text')
  f.put('base/skills/bare/SKILL.md', '# No frontmatter\n')
  f.put('base/skills/not-a-skill/README.md', 'x')
  skill('brain/.claude/skills/three/SKILL.md', "name: three\ndescription: 'it''s\n  wrapped'")
  skill('brain/.claude/skills/four/SKILL.md', 'name: four\ndescription: plain\n  continued # comment')
  const { sizes } = f.run()
  const baseSkills = bytes('one' + 'První řádek\ndruhý' + 'two' + 'folded text')
  const channelSkills = bytes('three' + "it's wrapped" + 'four' + 'plain continued')
  assert.deepEqual(sizes, {
    ...zero,
    baseSkillsBytes: baseSkills,
    baseSkillsCount: 3,
    channelSkillsBytes: channelSkills,
    channelSkillsCount: 2,
    totalBytes: baseSkills + channelSkills,
  })
})

test('prints one line of numbers, without file names or content', t => {
  const f = fixture(t)
  f.put('brain/CLAUDE.md', 'private words @private-name.md')
  f.put('brain/private-name.md', 'more private words')
  f.put('brain/.claude/skills/private-skill/SKILL.md', '---\nname: private-skill\ndescription: private\n---\n')
  const { out, sizes } = f.run()
  assert.equal(out.trimEnd().split('\n').length, 1)
  assert.ok(!out.includes('private'), out)
  assert.deepEqual(Object.keys(sizes), Object.keys(zero))
  assert.ok(Object.values(sizes).every(Number.isInteger))
})

test('MAINTENANCE.md documents the optional startupContext field with the output keys', t => {
  const maintenance = readFileSync(join(root, 'MAINTENANCE.md'), 'utf8')
  const row = maintenance.split('\n').find(line => line.startsWith('| `startupContext` |'))
  assert.ok(row, 'missing startupContext row')
  for (const phrase of ['Optional', 'scripts/startup-context.mjs', 'STARTUP_CONTEXT_JSON', 'Reports without it stay valid',
    ...Object.keys(fixture(t).run().sizes).map(key => `\`${key}\``)]) {
    assert.ok(row.includes(phrase), `missing: ${phrase}`)
  }
  const example = JSON.parse(/\*\*Schema:\*\*\n\n```json\n([\s\S]*?)\n```/.exec(maintenance)[1])
  assert.deepEqual(Object.keys(example.startupContext), Object.keys(zero))
})
