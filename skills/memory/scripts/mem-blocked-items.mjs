#!/usr/bin/env node
// Read-only scan of memory/episodic/ for `(blocked since YYYY-MM-DD)` markers.
// Run from the brain root: node mem-blocked-items.mjs .
// SUMMARY.md is never read: a trimmed section would give a false zero.
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const MAX_ITEMS = 10
const MAX_ITEM_LENGTH = 120
const MARKER = /\(blocked since\b([^)]*)\)/g
// Maintenance output that may quote a marked line; not a source note.
const BOOKKEEPING = /^(consolidation-progress-.*|consolidation-history-.*|reflection-\d{4}-\d{2}-\d{2})\.md$/

function markdownFiles(directory) {
  let entries
  try {
    entries = readdirSync(directory, { withFileTypes: true })
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  return entries
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap(entry => {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) return markdownFiles(path)
      return entry.isFile() && entry.name.endsWith('.md') && !BOOKKEEPING.test(entry.name) ? [path] : []
    })
}

function isPastOrToday(date, today) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false
  const parsed = new Date(`${date}T00:00:00Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(date) && date <= today
}

function itemText(line) {
  return line
    .replace(MARKER, ' ')
    .replace(/^\s*(?:(?:>|[-*+]|#{1,6}|\d+\.|\[[ xX]\])\s+)*/, '')
    .replace(/\s+/g, ' ')
    .trim()
}

export function blockedItems(brain, today = new Date().toISOString().slice(0, 10)) {
  const root = join(resolve(brain), 'memory', 'episodic')
  const found = new Map()
  let skipped = 0
  for (const file of markdownFiles(root)) {
    let fence = null
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const delimiter = line.match(/^\s*(`{3,}|~{3,})/)?.[1]
      if (fence) {
        if (delimiter?.startsWith(fence)) fence = null
        continue
      }
      if (delimiter) {
        fence = delimiter
        continue
      }
      // A marker inside inline code is a mention of the convention.
      const prose = line.replace(/(`+)[\s\S]*?\1/g, span => (span.match(MARKER) ? ' ' : span))
      for (const match of prose.matchAll(MARKER)) {
        const blockedSince = match[1].trim()
        if (!isPastOrToday(blockedSince, today)) {
          skipped++
          continue
        }
        const text = itemText(prose) || file.slice(root.length + 1)
        const previous = found.get(text)
        // Verbatim copies count once, with the oldest date.
        if (!previous || blockedSince < previous.blockedSince) {
          const item = Array.from(text).slice(0, MAX_ITEM_LENGTH).join('').trimEnd()
          found.set(text, { item, blockedSince })
        }
      }
    }
  }
  const all = [...found.values()].sort((a, b) =>
    a.blockedSince !== b.blockedSince ? (a.blockedSince < b.blockedSince ? -1 : 1) : a.item < b.item ? -1 : 1)
  return { items: all.slice(0, MAX_ITEMS), total: all.length, skipped }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { items, total, skipped } = blockedItems(process.argv[2] ?? '.')
  console.log(`BLOCKED_ITEMS_JSON: ${JSON.stringify(items)}`)
  console.log(`BLOCKED_ITEMS_COUNTS_JSON: ${JSON.stringify({ total, skipped })}`)
}
