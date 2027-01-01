// Memory of recently sent messages, used to warn about an accidental repeat
// after a retry or resume. Lives only as long as the server process and holds
// hashes and send times, never message text.
import { createHash } from 'node:crypto'

const MAX_AGE_MS = 10 * 60 * 1000
const MAX_RECORDS = 50
const MIN_TEXT_LENGTH = 40

const normalize = (text) => String(text ?? '').replace(/\s+/g, ' ').trim()

export function createRecentSends({ now = Date.now } = {}) {
  let records = [] // oldest first: { hash, at }

  // null = too short to ever warn, so not worth a record either.
  function hashOf({ channel, threadTs, text, blocks }) {
    const normalized = normalize(text)
    if (normalized.length < MIN_TEXT_LENGTH) return null
    const key = JSON.stringify([channel, threadTs || null, normalized, blocks?.length ? blocks : null])
    return createHash('sha256').update(key).digest('hex')
  }

  function find(hash) {
    records = records.filter((r) => now() - r.at <= MAX_AGE_MS)
    const first = records.find((r) => r.hash === hash)
    if (!first) return null
    const firstSentAt = new Date(first.at).toISOString()
    return {
      code: 'duplicate_recent_message',
      first_sent_at: firstSentAt,
      detail: `The same message was already sent to this channel and thread at ${firstSentAt}. Sending is not blocked; if the repeat is an accident (retry or resume), do not send it again.`,
    }
  }

  return {
    // Copy of what is held, so tests can verify nothing but hash and time is.
    entries: () => records.map((r) => ({ ...r })),
    // Read-only lookup for dry_run.
    check(message) {
      const hash = hashOf(message)
      return hash && find(hash)
    },
    // Call only after a successful post. Returns the warning for an earlier
    // identical send, if any. Lookup and insert are one synchronous step, so
    // two concurrent sends cannot both miss each other.
    record(message) {
      const hash = hashOf(message)
      if (!hash) return null
      const warning = find(hash)
      records.push({ hash, at: now() })
      if (records.length > MAX_RECORDS) records.shift()
      return warning
    },
  }
}
