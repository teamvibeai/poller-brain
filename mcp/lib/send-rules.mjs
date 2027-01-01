// Per-brain rules checked against an outgoing message, read from
// .teamvibe/send-rules.json in the brain at every send. Fail-soft: a broken file
// or rule only produces a warning; only a working `block` rule stops a message.
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join, sep } from 'node:path'
import vm from 'node:vm'

const RULES_PATH = join('.teamvibe', 'send-rules.json')
const MAX_FILE_BYTES = 64 * 1024
const MAX_RULES = 20
const MAX_ID = 64
const MAX_MESSAGE = 500
const MAX_PATTERN = 500
const PATTERN_TIMEOUT_MS = 200
const CHECKS = ['forbid_regex', 'require_regex_when', 'max_length']
const RULE_KEYS = new Set(['id', 'message', 'level', ...CHECKS])

// A regex can only be interrupted inside a vm script with a timeout.
const matchScript = new vm.Script('new RegExp(pattern).test(text)')

function matches(pattern, text) {
  return matchScript.runInNewContext({ pattern, text }, { timeout: PATTERN_TIMEOUT_MS })
}

const isString = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max

function compilable(pattern) {
  if (!isString(pattern, MAX_PATTERN)) throw new Error(`pattern must be a string of 1-${MAX_PATTERN} characters`)
  try {
    new RegExp(pattern)
  } catch {
    throw new Error('invalid pattern')
  }
  return pattern
}

const list = (value) => (Array.isArray(value) ? value : [])
const string = (value) => (typeof value === 'string' ? value : '')

// One line of rich text as it reads, followed by the addresses behind link labels.
function richLine(elements) {
  let line = ''
  const addresses = []
  for (const item of list(elements)) {
    if (item?.type === 'text') line += string(item.text)
    else if (item?.type === 'link') {
      const url = string(item.url)
      const label = string(item.text)
      line += label || url
      if (label && url) addresses.push(url)
    } else if (item?.type === 'emoji' && string(item.name)) line += `:${item.name}:`
    else if (item?.type === 'user' && string(item.user_id)) line += `<@${item.user_id}>`
    else if (item?.type === 'channel' && string(item.channel_id)) line += `<#${item.channel_id}>`
    else if (item?.type === 'usergroup' && string(item.usergroup_id)) line += `<!subteam^${item.usergroup_id}>`
    else if (item?.type === 'broadcast' && string(item.range)) line += `<!${item.range}>`
    else if (item?.type === 'date') {
      line += string(item.fallback)
      if (string(item.url)) addresses.push(item.url)
    }
  }
  return [line, ...addresses].filter(Boolean).join(' ')
}

// The text a reader sees in section, header, context and rich text blocks.
// Anything unknown or malformed is skipped.
function visibleBlockText(blocks) {
  const lines = []
  for (const block of list(blocks)) {
    if (block?.type === 'section') {
      lines.push(string(block.text?.text), ...list(block.fields).map((field) => string(field?.text)))
    } else if (block?.type === 'header') {
      lines.push(string(block.text?.text))
    } else if (block?.type === 'context') {
      // Images carry only alt_text, so they add nothing.
      lines.push(...list(block.elements).map((item) => string(item?.text)))
    } else if (block?.type === 'rich_text') {
      for (const part of list(block.elements)) {
        if (part?.type === 'rich_text_list') lines.push(...list(part.elements).map((item) => richLine(item?.elements)))
        else if (['rich_text_section', 'rich_text_quote', 'rich_text_preformatted'].includes(part?.type)) lines.push(richLine(part.elements))
      }
    }
  }
  return lines.filter(Boolean).join('\n')
}

// True when the message breaks the rule. Throws when the rule itself is unusable.
// `max_length` counts `text` only; patterns see `checked`, which adds the blocks.
function fails(rule, text, checked) {
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) throw new Error('rule must be an object')
  if (Object.keys(rule).some((key) => !RULE_KEYS.has(key))) throw new Error('unknown check or field')
  if (!isString(rule.id, MAX_ID)) throw new Error(`id must be a string of 1-${MAX_ID} characters`)
  if (!isString(rule.message, MAX_MESSAGE)) throw new Error(`message must be a string of 1-${MAX_MESSAGE} characters`)
  if (rule.level !== undefined && rule.level !== 'warn' && rule.level !== 'block') throw new Error('level must be "warn" or "block"')
  const checks = CHECKS.filter((key) => Object.hasOwn(rule, key))
  if (checks.length !== 1) throw new Error(`exactly one check is needed: ${CHECKS.join(', ')}`)

  if (checks[0] === 'max_length') {
    if (!Number.isInteger(rule.max_length) || rule.max_length < 1) throw new Error('max_length must be a positive integer')
    return [...text].length > rule.max_length
  }
  if (checks[0] === 'forbid_regex') return matches(compilable(rule.forbid_regex), checked)

  const pair = rule.require_regex_when
  if (!pair || typeof pair !== 'object' || Object.keys(pair).sort().join() !== 'require,when') {
    throw new Error('require_regex_when needs exactly "when" and "require"')
  }
  const when = compilable(pair.when)
  const required = compilable(pair.require)
  return matches(when, checked) && !matches(required, checked)
}

// null = the brain has no rules file.
function readRules(brainPath) {
  let root
  let path
  try {
    root = realpathSync(brainPath)
    path = join(root, RULES_PATH)
    lstatSync(path)
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null
    throw new Error('the file cannot be read')
  }
  let real
  let stat
  try {
    real = realpathSync(path)
    stat = statSync(real)
  } catch {
    throw new Error('the file cannot be read')
  }
  if (!real.startsWith(root.endsWith(sep) ? root : root + sep)) throw new Error('the file is a link leading outside the brain')
  // A FIFO or device would block the read.
  if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new Error(`the file must be a regular file of at most ${MAX_FILE_BYTES} bytes`)
  let rules
  try {
    rules = JSON.parse(readFileSync(real, 'utf8'))
  } catch {
    throw new Error('the file is not readable JSON')
  }
  if (!Array.isArray(rules)) throw new Error('the file must contain a JSON list of rules')
  return rules
}

// Returns { failed: [{ id, message }], blocked, warnings }.
export function checkSendRules(text, { brainPath, blocks }) {
  const failed = []
  const problems = []
  let blocked = false
  try {
    const rules = readRules(brainPath) ?? []
    if (rules.length > MAX_RULES) problems.push(`only the first ${MAX_RULES} rules are checked`)
    const own = String(text ?? '')
    const checked = [own, visibleBlockText(blocks)].filter(Boolean).join('\n')
    for (const [index, rule] of rules.slice(0, MAX_RULES).entries()) {
      try {
        if (!fails(rule, own, checked)) continue
        failed.push({ id: rule.id, message: rule.message })
        if (rule.level === 'block') blocked = true
      } catch (e) {
        const name = isString(rule?.id, MAX_ID) ? `"${rule.id}"` : `#${index + 1}`
        const reason = e.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' ? 'pattern check exceeded the time limit' : e.message
        problems.push(`rule ${name}: ${reason}`)
      }
    }
  } catch (e) {
    problems.push(e.message)
  }

  const warnings = []
  if (failed.length) {
    warnings.push({
      code: 'send_rule_failed',
      rules: failed,
      detail: failed.map((rule) => `${rule.id}: ${rule.message}`).join('; '),
    })
  }
  if (problems.length) {
    warnings.push({
      code: 'send_rules_broken',
      detail: `Some of .teamvibe/send-rules.json was not checked. ${problems.join('; ')}`,
    })
  }
  return { failed, blocked, warnings }
}
