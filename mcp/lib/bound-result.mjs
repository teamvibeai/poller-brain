// Keeps read_thread / read_channel results within a size the agent can take in.
// Sizes are characters of the serialized JSON result.

export const MAX_READ_RESULT_CHARS = 60_000

const size = (value) => JSON.stringify(value).length

// Never ends on the first half of a surrogate pair.
function cutText(text, length) {
  const last = text.charCodeAt(length - 1)
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? length - 1 : length)
}

// `wrap(message)` builds the whole result around the reduced message.
function reduceMessage(message, wrap) {
  const fits = (candidate) => size(wrap(candidate)) <= MAX_READ_RESULT_CHARS
  const { blocks, attachments, ...rest } = message
  let reduced = { ...rest, message_truncated: true }
  if (fits(reduced)) return reduced
  // Huge reaction or file lists can exceed the budget even with no text at all.
  if (!fits({ ...reduced, text: '' })) {
    const { reactions, files, ...bare } = reduced
    reduced = bare
    if (fits(reduced)) return reduced
  }
  let low = 0
  let high = reduced.text.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (fits({ ...reduced, text: cutText(reduced.text, mid) })) low = mid
    else high = mid - 1
  }
  return { ...reduced, text: cutText(reduced.text, low) }
}

/**
 * Returns `result` untouched when it fits. Otherwise keeps whole messages from
 * the start of the page and says how to continue.
 *
 * `hint(lastTs)` gives the sentence naming the next call. `shortened` holds the
 * fields that replace the pagination fields once messages are left out.
 * `repeatedFirst` marks a first message the caller has already received; it is
 * left out when it would otherwise block every new message.
 */
export function boundResult(result, { hint, shortened = {}, repeatedFirst = false }) {
  if (size(result) <= MAX_READ_RESULT_CHARS) return result

  const total = result.messages.length
  const { next_cursor, ...base } = result
  const truncated = (messages, lastTs) => ({
    ...base,
    ...shortened,
    messages,
    truncated: true,
    omitted_messages: total - messages.length,
    hint: hint(lastTs),
  })
  // Number of leading messages that fit whole.
  const countFitting = (page) => {
    let chars = 0
    let count = 0
    while (count < page.length) {
      chars += size(page[count]) + (count ? 1 : 0)
      const envelope = truncated([], page[count].ts)
      envelope.omitted_messages = total - count - 1
      if (size(envelope) + chars > MAX_READ_RESULT_CHARS) break
      count++
    }
    return count
  }

  let page = result.messages
  if (repeatedFirst && page.length > 1 && countFitting(page.slice(0, 2)) < 2) page = page.slice(1)
  const count = countFitting(page)
  if (count) return truncated(page.slice(0, count), page[count - 1].ts)

  const [first] = page
  // With nothing left out, pagination stays as Slack reported it: a hint would
  // only lead back to this same message.
  const wrap = total === 1
    ? (message) => ({ ...result, messages: [message] })
    : (message) => truncated([message], first.ts)
  return wrap(reduceMessage(first, wrap))
}
