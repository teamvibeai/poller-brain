// Sizes (UTF-8 bytes) of the fixed text every session loads at startup.
// Usage: node "$CLAUDE_CONFIG_DIR/scripts/startup-context.mjs" [brain_dir]
// Prints `STARTUP_CONTEXT_JSON: {...}` with numbers only: never names or content.
// Reads only inside the brain directory and the base directory (this script's parent).
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const MAX_IMPORT_DEPTH = 5

const real = path => {
  try { return realpathSync(path) } catch { return null }
}
const base = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const brain = resolve(process.argv[2] ?? '.')
const roots = [real(base) ?? base, real(brain) ?? brain]
const inside = path => roots.some(root => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep))

// A missing path is judged by its spelling, an existing one by where it really leads.
const locate = path => {
  const target = real(path)
  return { path: target ?? path, exists: target !== null, outside: !inside(target ?? path) }
}

// Content of a regular file inside the roots; null when missing, unreadable or outside.
const read = found => {
  if (!found.exists || found.outside) return null
  try { return statSync(found.path).isFile() ? readFileSync(found.path) : null } catch { return null }
}

// `@path` references outside fenced blocks and code spans.
function imports(markdown) {
  const prose = []
  let fence = null
  for (const line of markdown.split('\n')) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]
    if (fence) {
      if (marker?.startsWith(fence)) fence = null
    } else if (marker) fence = marker
    else prose.push(line)
  }
  const text = prose.join('\n').replace(/(`+)[^`]*?\1/g, ' ')
  return [...text.matchAll(/(?:^|\s)@((?:\\ |[^\s\\])+)/g)]
    .map(match => match[1].split('#')[0].replaceAll('\\ ', ' '))
    .filter(target => /^(~\/|\/.|[A-Za-z0-9._-])/.test(target))
}

// Breadth first, so each file is counted once and at its shallowest depth.
function channelImports(entry, content, seen) {
  let bytes = 0
  const skipped = new Set()
  let level = content === null ? [] : [{ path: entry.path, content }]
  for (let depth = 1; depth <= MAX_IMPORT_DEPTH && level.length; depth++) {
    const next = []
    for (const file of level) {
      for (const target of imports(file.content.toString('utf8'))) {
        const path = target.startsWith('~/')
          ? join(homedir(), target.slice(2))
          : resolve(dirname(file.path), target)
        const found = locate(path)
        if (found.outside) {
          skipped.add(found.path)
          continue
        }
        if (seen.has(found.path)) continue
        const imported = read(found)
        if (imported === null) continue
        seen.add(found.path)
        bytes += imported.length
        next.push({ path: found.path, content: imported })
      }
    }
    level = next
  }
  return { bytes, skipped: skipped.size }
}

// Value of one top-level frontmatter key: plain, quoted or block (`|`, `>`) scalar.
function field(lines, key) {
  const start = lines.findIndex(line => line.startsWith(`${key}:`))
  if (start === -1) return ''
  const head = lines[start].slice(key.length + 1).trim()
  const rest = []
  for (const line of lines.slice(start + 1)) {
    if (line.trim() && !/^\s/.test(line)) break
    rest.push(line)
  }
  const block = /^([|>])[0-9+-]*$/.exec(head)?.[1]
  if (block) {
    const indents = rest.filter(line => line.trim()).map(line => line.length - line.trimStart().length)
    const indent = indents.length ? Math.min(...indents) : 0
    const text = rest.map(line => line.slice(indent)).join('\n').trim()
    return block === '|' ? text : text.replace(/([^\n])\n(?=[^\n\s])/g, '$1 ')
  }
  const value = [head, ...rest.map(line => line.trim())].filter(Boolean).join(' ')
  if (/^".*"$/.test(value)) return value.slice(1, -1).replace(/\\(["\\])/g, '$1')
  if (/^'.*'$/.test(value)) return value.slice(1, -1).replaceAll("''", "'")
  return value.replace(/(^|\s)#.*$/, '')
}

function skills(dir) {
  const total = { bytes: 0, count: 0 }
  const found = locate(dir)
  if (!found.exists || found.outside) return total
  let names = []
  try { names = readdirSync(found.path) } catch { return total }
  for (const name of names) {
    const content = read(locate(join(found.path, name, 'SKILL.md')))
    if (content === null) continue
    total.count++
    const lines = content.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/)
    const end = lines.indexOf('---', 1)
    if (lines[0] !== '---' || end === -1) continue
    const frontmatter = lines.slice(1, end)
    total.bytes += Buffer.byteLength(field(frontmatter, 'name')) + Buffer.byteLength(field(frontmatter, 'description'))
  }
  return total
}

const baseFile = locate(join(base, 'CLAUDE.md'))
const channelFile = locate(join(brain, 'CLAUDE.md'))
const baseClaude = read(baseFile)
const channelClaude = read(channelFile)
// Already loaded files are not counted again when imported.
const seen = new Set([baseClaude && baseFile.path, channelClaude && channelFile.path].filter(Boolean))
const imported = channelImports(channelFile, channelClaude, seen)
const baseSkills = skills(join(base, 'skills'))
const channelSkills = skills(join(brain, '.claude', 'skills'))

const sizes = {
  baseClaudeMdBytes: baseClaude?.length ?? 0,
  channelClaudeMdBytes: channelClaude?.length ?? 0,
  channelImportsBytes: imported.bytes,
  baseSkillsBytes: baseSkills.bytes,
  baseSkillsCount: baseSkills.count,
  channelSkillsBytes: channelSkills.bytes,
  channelSkillsCount: channelSkills.count,
  skippedImports: imported.skipped,
}
sizes.totalBytes = sizes.baseClaudeMdBytes + sizes.channelClaudeMdBytes + sizes.channelImportsBytes +
  sizes.baseSkillsBytes + sizes.channelSkillsBytes
console.log(`STARTUP_CONTEXT_JSON: ${JSON.stringify(sizes)}`)
