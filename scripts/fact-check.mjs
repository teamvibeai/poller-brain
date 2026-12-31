#!/usr/bin/env node
// Fact check of promoted memory (consolidate step 5b-facts). Read-only.
//   fact-check.mjs BRAIN_DIR [YYYY-MM-DD]
// Prints up to LIMIT file path claims as `ok|missing FILE:LINE CLAIM`. It only
// looks names up on disk: nothing from a memory file is executed or opened.
import { readFileSync, readdirSync, lstatSync, realpathSync } from 'node:fs'
import { join, resolve, relative, dirname, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const LIMIT = 10
const TIERS = ['memory/core', 'memory/procedural', 'memory/semantic']
const EXT = 'md|sh|mjs|cjs|js|jsx|ts|tsx|py|rb|go|json|ya?ml|toml|txt|csv|sql|html|css'
// A path, optionally followed by :line, :line-line, :symbol or an #anchor.
const PATH = new RegExp(`^(.*?\\.(?:${EXT}))(?:(?::[\\w.-]+)+|#.*)?$`)
// Names without a directory are only checked for scripts (not .js: "Node.js").
const SCRIPT = /^[\w.-]*\w\.(?:sh|mjs|cjs|ts|py)$/
const PLACEHOLDER = /[<>{}*?[\]$…\\]|\.\.\.|YYYY|MM-DD|HHMMSS|NNN|XXX|(?:^|\/)path\/to\//
const BASE_PREFIX = /^\$(?:CLAUDE_CONFIG_DIR|\{CLAUDE_CONFIG_DIR\})\//
const base = fileURLToPath(new URL('..', import.meta.url))

const stat = path => { try { return lstatSync(path) } catch (e) { if (['ENOENT', 'ENOTDIR', 'ENAMETOOLONG'].includes(e.code)) return null; throw e } }

// 'file', 'dir', null (absent) or 'outside': leaves root, or passes a symlink.
function lookup(root, path) {
  const rel = relative(root, path)
  if (rel === '..' || rel.startsWith(`..${sep}`)) return 'outside'
  let current = root
  let info = stat(root)
  for (const part of rel.split(sep)) {
    current = join(current, part)
    info = stat(current)
    if (!info) return null
    if (info.isSymbolicLink()) return 'outside'
  }
  return info.isDirectory() ? 'dir' : 'file'
}

// Symlinked entries are neither entered nor read.
function entries(dir) {
  return readdirSync(dir, { withFileTypes: true }).filter(e => !['.git', 'node_modules'].includes(e.name))
}

function memoryFiles(root, dir) {
  if (lookup(root, join(root, dir)) !== 'dir') return []
  return entries(join(root, dir)).flatMap(e => {
    const path = `${dir}/${e.name}`
    if (e.name.startsWith('.')) return []
    if (e.isDirectory()) return memoryFiles(root, path)
    return e.isFile() && e.name.endsWith('.md') ? [path] : []
  })
}

function names(dir, found = new Set()) {
  for (const e of entries(dir)) {
    if (e.isDirectory()) names(join(dir, e.name), found)
    else found.add(e.name)
  }
  return found
}

// Lines outside fenced and indented code blocks.
function prose(text) {
  let fence = null
  let boundary = true // an indented code block may start: it cannot interrupt a paragraph
  let code = false
  const items = [] // content columns of the open list items
  const close = indent => { while (items.at(-1) > indent) items.pop() }
  return text.split('\n').map((raw, i) => {
    const line = raw.replace(/\r$/, '').replace(/^(?:\s{0,3}>\s?)+/, '')
      .replace(/^[ \t]+/, space => space.replace(/\t/g, '    '))
    const marker = /^\s*(?:(?:[-+*]|\d+[.)])\s+)?(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      if (marker && marker[1].startsWith(fence) && !marker[2].trim()) { fence = null; boundary = true }
      return null
    }
    if (!line.trim()) { boundary = true; return null }
    const indent = line.search(/\S/)
    if (boundary) close(indent)
    // Indented code is four columns past the enclosing list item, if any.
    const depth = indent - (items.findLast(column => column <= indent) ?? 0)
    code = depth >= 4 && (boundary || code)
    boundary = false
    if (code) return null
    const rule = depth < 4 && /^\s*(?:#{1,6}(?:\s|$)|(?:=+|-{2,})\s*$|([-_*])(?:\s*\1){2,}\s*$)/.test(line)
    const item = !rule && /^\s*(?:[-+*]|\d+[.)])(\s+|$)/.exec(line)
    if (item) {
      close(indent)
      // Five or more spaces after the marker start a code block inside the item.
      items.push(item[0].length - (item[1].length > 4 ? item[1].length - 1 : item[1] ? 0 : -1))
    }
    if (marker && depth < 4 && !(marker[1][0] === '`' && marker[2].includes('`'))) {
      fence = marker[1]
      if (!item) close(indent)
      return null
    }
    if (rule) { close(indent); boundary = true }
    if (item && item[1].length > 4) { code = true; return null }
    return { line, number: i + 1 }
  }).filter(Boolean)
}

// Raw candidates of one line. kind: link (Markdown target), code (inline) or text.
function candidates(line) {
  const found = []
  const link = (_, angled, plain) => {
    let target = angled ?? plain
    try { target = decodeURIComponent(target) } catch {}
    found.push({ raw: target, kind: 'link' })
    return '] '
  }
  const words = (text, kind) => {
    for (const raw of text.replace(/[a-z][\w+.-]*:\/\/[^\s`"'<>)]*/gi, ' ').split(/[\s|,;=]+/)) {
      if (raw) found.push({ raw, kind })
    }
  }
  const rest = line
    .replace(/(`+)(.+?)\1/g, (_, ticks, span) => { words(span, 'code'); return ' ' })
    .replace(/\]\(\s*(?:<([^>]*)>|([^()\s]+))(?:\s+["'][^)]*)?\s*\)/g, link)
    .replace(/^\s*\[[^\]^]+\]:\s+(?:<([^>]*)>|(\S+))/, link)
  words(rest, 'text')
  return found
}

function clean(raw) {
  let text = raw
  let before
  do {
    before = text
    text = text.replace(/^["'“”„‘’([]+|["'“”„‘’)\].,;:!?]+$/g, '').replace(/^(\*\*|__|~~|\*|_)(.*)\1$/, '$2')
  } while (text !== before)
  return text
}

// Returns null when the candidate is not a checkable claim, else 'ok' or 'missing'.
function check({ raw, kind }, root, file, allNames) {
  const text = kind === 'link' ? raw : clean(raw)
  const fromBase = BASE_PREFIX.test(text)
  const path = PATH.exec(text.replace(BASE_PREFIX, ''))?.[1]
  if (!path || /^[/~-]/.test(path) || /[:\0]/.test(path) || PLACEHOLDER.test(path)) return null
  const parts = path.split('/')
  if (!fromBase && kind !== 'link' && parts.length === 1) {
    if (kind !== 'code' || !SCRIPT.test(path)) return null
    return allNames().has(path) ? 'ok' : 'missing'
  }
  const here = dirname(join(root, file))
  let places = fromBase ? [[base, base]] : [[root, root], [root, join(root, 'memory')], [root, here], [base, base]]
  if (!fromBase && ['.', '..'].includes(parts[0])) places = [[root, here]]
  else if (!fromBase && kind !== 'link' && parts[0] !== 'memory') {
    // `src/app.ts` of some other project is not a claim about this brain.
    places = places.filter(([boundary, from]) => lookup(boundary, join(from, parts[0])) === 'dir')
  } else if (fromBase && parts.length > 1 && lookup(base, join(base, parts[0])) !== 'dir') return null
  const results = places.map(([boundary, from]) => lookup(boundary, resolve(from, path)))
  if (results.includes('file')) return 'ok'
  return results.length && results.every(r => r === null) ? 'missing' : null
}

function claims(root) {
  let cache
  const allNames = () => (cache ??= names(base, names(root)))
  return TIERS.flatMap(tier => memoryFiles(root, tier)).sort().flatMap(file => {
    const seen = new Set()
    return prose(readFileSync(join(root, file), 'utf8')).flatMap(({ line, number }) => {
      // Entries already retired are not claims any more.
      if (/:obsolete\]|\bOBSOLETE:/.test(line)) return []
      return candidates(line).flatMap(candidate => {
        const claim = candidate.kind === 'link' ? candidate.raw : clean(candidate.raw)
        if (seen.has(claim)) return []
        const status = check(candidate, root, file, allNames)
        if (!status) return []
        seen.add(claim)
        return [{ status, file, number, claim }]
      })
    })
  })
}

// One page of LIMIT claims per day. The extra shift per completed round keeps a
// weekly (or other fixed interval) schedule from always landing on the same pages.
function select(all, date) {
  const pages = Math.ceil(all.length / LIMIT)
  const day = Date.parse(date) / 86400000
  const page = (day + Math.floor(day / pages)) % pages
  return all.slice(page * LIMIT, (page + 1) * LIMIT)
}

try {
  const [brain, date = new Date().toISOString().slice(0, 10)] = process.argv.slice(2)
  if (!brain) throw new Error('usage: fact-check.mjs BRAIN_DIR [YYYY-MM-DD]')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) ||
      new Date(date).toISOString().slice(0, 10) !== date) throw new Error(`invalid date: ${date}`)
  const all = claims(realpathSync(brain))
  if (!all.length) process.stdout.write('fact_check: no checkable claims\n')
  else {
    const picked = select(all, date)
    for (const c of picked) process.stdout.write(`${c.status} ${c.file}:${c.number} ${c.claim}\n`)
    const missing = picked.filter(c => c.status === 'missing').length
    process.stdout.write(`fact_check: claims ${all.length}, checked ${picked.length}, missing ${missing}\n`)
  }
} catch (error) {
  process.stderr.write(`fact_check: ${error.message}\n`)
  process.exitCode = 2
}
