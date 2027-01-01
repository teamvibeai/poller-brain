---
name: slack
description: |
  Slack communication tools for sending messages, reactions, reading threads, and uploading snippets.
  This skill is always active — use these MCP tools to respond to users in Slack.
---

# Slack Communication Skill

All Slack tools are available as MCP tools (prefixed `mcp__slack__`). Channel and thread defaults come from the session when available; sessions from other origins (such as email) may have neither.

`send_message` publishes immediately unless `dry_run: true` requests a wrapper preflight. `upload_snippet` and `upload_file` publish immediately, including an upload's `initial_comment`; they do not support `dry_run`. Never post placeholder/probe messages or uploads to discover or validate a destination.

For ordinary Slack replies, omit `thread_ts` to use the current thread. With no session thread context, `send_message` with an explicit `channel` and omitted `thread_ts` creates a channel-root post. Use `thread_ts: null` for a deliberate root post, including from a thread session. Upload tools require an explicit or current thread timestamp and do not support `thread_ts: null`.

## Finding a channel

1. For an unknown channel name, call `list_channels` first. It returns conversations this bot belongs to, excludes archived channels, and caps results at 200 by default (maximum `limit: 1000`). Absence from results does not mean absence from the workspace; the list may be incomplete or the bot may lack access. You can request a higher limit up to 1000, but must not treat capped results as exhaustive.
2. Confirm the selected ID with `read_channel_info` (`channel: "C…"`), checking its name, topic/purpose, and archive status before sending.
3. If the destination is missing, ambiguous, inaccessible, archived, or incompletely discovered, stop and report the unresolved destination to the human or via `submit_feedback`. Never guess a name or ID, choose a nearby channel, or send a probe.

If a stray post has already been published, use `delete_message(channel, ts)` to remove that exact message only when cleanup is intended. The tool verifies that the authenticated bot authored it and refuses uncertain ownership. If cleanup fails, report the channel ID, message timestamp and error to the human or via `submit_feedback`. Deletion does not retract notifications or undo sessions already started.

## Tools

### send_message — Send a message (primary response method)
- `text` (required): Message text with Slack markdown
- `channel`: Override channel (default: current)
- `thread_ts`: Override thread (default: current, if available); `null` for a deliberate channel-root post
- `dry_run`: Boolean, default `false`. With `true`, returns the effective `channel`, `thread_ts`, `mode` (`thread` or `root`), transformed initial `payload`, transformation echo and advisory validation limits. Makes no API calls or writes: no post/update, uploads, modal registration or session creation.

Preflight uses the same table auto-conversion, bold-URL repairs and text/block assembly as publication. Modal definitions are returned as a deferred plan; generated button IDs and the subsequent update require real registration and are not part of the initial payload. The preview resolves arguments/session defaults, not channel names, access, archive state or thread existence. All modal views receive bounded local validation before any API call, including in preflight and without platform credentials: modal type, plain-text controls (1–24 characters), callback IDs (≤255), metadata (≤3000), blocks (≤100), input IDs/submit, option limits/uniqueness, placeholders and input bounds. Unknown Slack fields pass through. Full Block Kit acceptance when opening a modal and post-send warnings remain outside preflight; later delivery can still fail. Preflight does not replace read-only destination discovery or authorize publication.

Invalid definitions return `isError: true` / `ok: false` with a field path and cause zero calls. Registration or button-update failures after publication return `message_posted: true`, `channel`, `ts`, `stage`, safe `code`/`status`, and (for registration) zero-based `modal_index`; do not automatically resend or delete. Registration stops on the first failure without attaching a partial set of buttons. Without platform credentials, valid modals remain disabled.

#### Send rules checked by code

A brain can keep simple rules in `.teamvibe/send-rules.json`. `send_message` reads the file at every send and checks the message before any request. Without the file nothing changes.

Checked is the repaired `text` followed by the visible text of your own `blocks`: `section` text and fields, `header`, `context`, and `rich_text` including the full addresses of its links. A rule broken by both is reported once; `max_length` counts only `text`.

Not checked: other block types (including `markdown` and `table`), section accessories, button and other element labels, image alt text, block and action ids, values, and modals. Unknown or malformed blocks are skipped. Other tools (`update_message`, uploads) are not covered.

The file is a JSON list of at most 20 rules. Each rule has `id` (up to 64 characters), `message` (up to 500), optional `level` (`warn`, the default, or `block`) and exactly one check:

- `forbid_regex`: a pattern the checked text must not match
- `require_regex_when`: `{"when": "…", "require": "…"}`; checked text matching `when` must also match `require`
- `max_length`: the maximum number of characters in `text`

Patterns are JavaScript regular expressions without flags (case-sensitive), up to 500 characters, with a time limit on each check. Example: a reference to a pull request needs a full link.

```json
[
  {
    "id": "pr-full-link",
    "message": "A reference to a pull request needs a full link.",
    "level": "block",
    "require_regex_when": {
      "when": "(?:\\bPR|[Pp]ull request)\\s*#?\\d+",
      "require": "https://github\\.com/[^\\s|>]+/pull/\\d+"
    }
  }
]
```

A failed `warn` rule sends the message and returns `send_rule_failed` in `warning_codes`, with each rule's `id` and `message`. A failed `block` rule sends nothing and returns `isError` with `error: "send_rule_blocked"` and the failed `rules`: fix the text or blocks and send again. A broken file or rule (invalid JSON, unknown check, invalid or too slow pattern, a link leading outside the brain) never stops a message; it returns one `send_rules_broken` warning. With `dry_run: true` the same warnings are returned, plus `would_be_blocked: true` when a `block` rule fails.

### delete_message — Delete one message authored by this bot
- `channel` (required): Explicit Slack conversation ID; no session default
- `ts` (required): Exact message timestamp, including six fractional digits

Checks fresh `auth.test` bot/user identity against the exact message from `conversations.history` or `conversations.replies`. Every present `user`/`bot_id` must match. Unknown, conflicting, unreadable or incomplete ownership fails closed; caller ownership assertions, credentials and recursive deletion flags are rejected. Deletes only the named message, including when it has replies.

Tool failures set MCP `isError` and return `ok: false` with stable `error`: `not_found`, `permission_denied`, `ownership_unverified`, or `delete_failed` (the last includes uncertain delete outcomes; read the message again before deciding to retry). Each validated attempt emits one JSON stderr audit line with event `slack.delete_message`, destination, verified actor IDs when available, outcome and any Slack error code; it omits credentials and message content.

Required permissions: [`chat:write`](https://docs.slack.dev/reference/methods/chat.delete/) plus the applicable [`channels:history`, `groups:history`, `im:history`, or `mpim:history`](https://docs.slack.dev/reference/methods/conversations.history/) for ownership reads. [`auth.test`](https://docs.slack.dev/reference/methods/auth.test/) requires no additional scope. Thread lookup can be restricted by conversation/token type; never substitute broader credentials when it fails. Before rollout, the platform owner must confirm installed scopes, audit capture and handling of Slack [`message_deleted`](https://docs.slack.dev/reference/events/message/message_deleted/) events; this wrapper does not implement the platform event consumer.

### add_reaction — Add emoji reaction
- `name` (required): Emoji name without colons (e.g., `eyes`, `white_check_mark`)
- `channel`: Override channel
- `timestamp`: Override message (default: original message)

Gracefully handles `already_reacted`.

### remove_reaction — Remove emoji reaction
- `name` (required): Emoji name without colons
- `channel`: Override channel
- `timestamp`: Override message (default: original message)

Gracefully handles `no_reaction`.

### read_thread — Read one page of thread history
- `limit`: Max messages per page (default: 20); Slack may return fewer
- `channel`: Override channel (default: current)
- `thread_ts`: Override thread (default: current); timestamp string with 1–12 integer digits and 1–6 fractional digits
- `cursor`: Opaque `next_cursor` from the previous response; pass unchanged, without whitespace or control characters
- `oldest`, `latest`: Optional lower/upper timestamp strings, in the same format as `thread_ts`; excluded by default
- `inclusive`: Boolean (default: `false`); include messages exactly at `oldest`/`latest`

Returns `ok`, `messages`, the resolved `channel` and `thread_ts`, boolean `has_more`, and `next_cursor` when nonempty. Messages retain `user`, `text`, `ts`, `is_bot`, `reactions` when present, `blocks` (raw Block Kit array if present), `attachments` (legacy attachments if present), and `files` (metadata + `url`; fetch content via `download_file`).

Each call makes exactly one `conversations.replies` request and preserves Slack's chronological order (oldest first); the thread parent may appear. This is not a newest-messages view. To continue, call `read_thread` with `cursor` set to the returned `next_cursor`, using the returned `channel` and `thread_ts` and the same `oldest`, `latest`, and `inclusive` settings. For example, after a first call with `{"limit":20}`, continue with `{"channel":"C…","thread_ts":"1790081797.452189","limit":20,"cursor":"<returned next_cursor>"}` using the actual returned destination and cursor.

**A message missing from one page does NOT prove it was not sent.** A short or empty page can still have a continuation cursor. `has_more: true` means the read is incomplete; a nonempty cursor also sets `has_more: true`. If Slack reports more messages without a cursor, the result is still incomplete. `has_more: false` with no cursor indicates the end of the requested range at read time, not a stable snapshot, an exhaustive read outside the supplied bounds, or proof of delivery/non-delivery. Messages can be added or deleted while paging. Continuation errors (including expired/invalid cursors, rate limits and access failures) return MCP `isError` with `ok: false`; they never establish completeness. The tool does no automatic traversal. Keep any caller-driven traversal bounded by pages/time and report incomplete coverage when stopped or failed.

**Size budget:** the serialized result is at most 60,000 characters. A page that fits is returned as described above. A longer one keeps only whole messages from the start of the page and adds `truncated: true`, `omitted_messages` (left out from this page) and a `hint`; it reports `has_more: true` with no `next_cursor`, because the cursor would skip the omitted messages. Continue exactly as the hint says: the same `channel` and `thread_ts`, `oldest` set to the `ts` of the last returned message, no `cursor`. The thread parent may be returned again (it is left out when it would block new messages). If you used `inclusive: true`, the hint switches it off and adjusts `latest`. A single message that exceeds the budget comes without `blocks` and `attachments` (if still too large, with shortened `text`, and without `reactions`/`files` if those alone are too large) and is marked `message_truncated: true`.

### read_channel — Read channel history
- `limit`: Max messages (default: 20)
- `channel`: Override channel
- `oldest`, `latest`: Optional lower/upper timestamp strings (1–12 integer digits and 1–6 fractional digits); both exclusive

Returns messages (newest first) with `user`, `text`, `ts`, `is_bot`, `thread_ts`, `reply_count`, `blocks`, `attachments`, `files` (same shape as `read_thread`).

**Size budget:** the serialized result is at most 60,000 characters. A longer page keeps only whole messages from the start of the page and adds `truncated: true`, `omitted_messages` and a `hint`. Continue with the same `channel`, `latest` set to the `ts` of the last returned message, and the same `oldest` if you gave one. A single message that exceeds the budget is reduced as in `read_thread` and marked `message_truncated: true`.

### get_user_info — Resolve a user ID to a name
When you have a user ID (`U…`, `W…` or `<@U…>`) and need to know who it is, call `get_user_info(user_id)` instead of asking people; it is read-only and returns `user_id`, `display_name`, `real_name`, `is_bot`, `deleted` and `tz`.

### upload_snippet — Upload code/text snippet
- `title` (required): Snippet title
- `content` (required): Snippet content
- `filetype`: File type (default: `text`). Common: `javascript`, `python`, `json`, `markdown`, `csv`
- `channel`: Override channel
- `thread_ts`: Override thread (default: current; required explicitly without session thread context)

Use for sharing code blocks, logs, or long text instead of pasting into a message.

### download_file — Download Slack files
- `url` (required): Slack file URL (`url_private` from file objects in messages)

Returns file content as text.

### upload_file — Upload local files
- `filepath` (required): Absolute path to the local file
- `title`: File title (default: filename)
- `channel`: Override channel
- `thread_ts`: Override thread (default: current; required explicitly without session thread context)

### set_status — Set typing indicator
- `text` (required): Status text (e.g., "Searching..."). Empty string clears.
- `channel`: Override channel
- `thread_ts`: Override thread

The harness auto-updates this indicator on each subsequent tool call; custom text
avoids a later tool-call overwrite only when `set_status` is the final tool call of
the turn. This does not guarantee persistence after the turn ends, during idle
periods, or across later turns. The indicator represents transient agent activity,
not durable job progress. A later tool call can also overwrite an empty-string clear.

## Formatting

For plain text in the `text` field, Slack uses a custom markdown dialect:
- `*bold*`, `_italic_`, `~strikethrough~`
- `` `inline code` ``, ` ```code block``` `
- `>` for blockquotes
- `<@U123>` for user mentions

For richer content (GFM tables, headers, task lists, nested lists), use a `markdown` block — see *Message content blocks* below.

### Pitfalls

- **Tilde (`~`) means strikethrough** — Slack treats `~text~` as ~~strikethrough~~. If you use `~` for "approximately" (e.g., `~$330`), Slack may match it with another `~` later and strike through everything in between. Use `≈` or `cca` instead. Backtick-wrapping (`` `~$330` ``) also works but changes the visual style.
- **Pipe-delimited tables in `text` do NOT render** — `| col1 | col2 |\n|------|------|` in the `text` field displays as literal plain text. Either move the content into a `markdown` block (which renders GFM tables visually) or use a `data_table` block for interactive datasets (see *Message content blocks*).

## Message content blocks

Pass an array of blocks via the `blocks` parameter of `send_message`. When `blocks` is present, the `text` field is auto-prepended as a section block by the MCP tool (so it stays visible AND serves as the notification fallback).

Two blocks cover ~99% of agent use cases — prefer them by default:

### `markdown` block — default for rich text and small tables

Use for any LLM-generated response with formatting (per Slack docs: *"when you expect a markdown response from an LLM that can get lost in translation rendering in Slack"*). Supports GFM: headers, bold/italic/strikethrough, ordered/unordered/task lists, code blocks with syntax highlighting, links, blockquotes, horizontal rules, and **GFM pipe tables** rendered as visually aligned tables. Cumulative 12,000-character limit per payload.

```json
{
  "text": "Tickets summary",
  "blocks": [
    {
      "type": "markdown",
      "text": "## Open tickets\n\n| ID | Status | Owner |\n|----|--------|-------|\n| [#123](https://example.com/123) | open | @alice |\n| [#124](https://example.com/124) | wip  | @bob   |\n\n_Updated 2 min ago._"
    }
  ]
}
```

Reference: [markdown block](https://docs.slack.dev/reference/block-kit/blocks/markdown-block).

### `data_table` block — large or interactive datasets

Use when the user needs **sort, filter, or pagination** over structured data, or when the dataset is too large for a comfortable inline GFM table. Required fields: `caption` (string), `rows` (array). Optional: `page_size` (1–100, default 5), `row_header_column_index` (default 0).

**Cell types:**
- `raw_text` — fields: `type`, `text` (string).
- `raw_number` — fields: `type`, `value` (number, used for numeric sort), `text` (string, the displayed label). **Both `value` and `text` are required** — sending `raw_number` with only one is rejected by Slack as `invalid_blocks` (verified empirically against `chat.postMessage` 2026-05-27).
- `rich_text` — header cells only; standard rich_text block structure (sections, lists, links, mentions).

Constraints: 2–101 rows, 1–20 columns, 10,000-character total across all cells.

```json
{
  "text": "Last 30 days of incidents",
  "blocks": [
    {
      "type": "data_table",
      "caption": "Last 30 days of incidents",
      "page_size": 10,
      "rows": [
        [
          { "type": "raw_text", "text": "ID" },
          { "type": "raw_text", "text": "Severity" },
          { "type": "raw_text", "text": "Duration (min)" }
        ],
        [
          { "type": "raw_text", "text": "INC-742" },
          { "type": "raw_text", "text": "P1" },
          { "type": "raw_number", "value": 47, "text": "47" }
        ]
      ]
    }
  ]
}
```

Reference: [data_table block](https://docs.slack.dev/reference/block-kit/blocks/data-table-block).

### Other useful blocks (short reference)

| Block | Purpose | Docs |
|-------|---------|------|
| `header` | Big bold heading (plain_text only, ≤150 chars) | [header](https://docs.slack.dev/reference/block-kit/blocks/header-block) |
| `divider` | Horizontal rule separator | [divider](https://docs.slack.dev/reference/block-kit/blocks/divider-block) |
| `section` | Text + optional accessory (button, image, select) | [section](https://docs.slack.dev/reference/block-kit/blocks/section-block) |
| `rich_text` | Hand-built rich text (preformatted, lists, quotes) — usually `markdown` block is simpler | [rich_text](https://docs.slack.dev/reference/block-kit/blocks/rich-text-block) |
| `actions` | Row of interactive elements (buttons, selects, datepickers) | [actions](https://docs.slack.dev/reference/block-kit/blocks/actions-block) |
| `context` | Small supplementary text + thumbnails (timestamps, footers) | [context](https://docs.slack.dev/reference/block-kit/blocks/context-block) |
| `image` | Inline image with optional title | [image](https://docs.slack.dev/reference/block-kit/blocks/image-block) |
| `input` | Form field (modals only) | [input](https://docs.slack.dev/reference/block-kit/blocks/input-block) |
| `file` | Render an uploaded file inline | [file](https://docs.slack.dev/reference/block-kit/blocks/file-block) |
| `video` | Embedded video player | [video](https://docs.slack.dev/reference/block-kit/blocks/video-block) |

Full catalog of 19 block types: [Block Kit — blocks reference](https://docs.slack.dev/reference/block-kit/blocks).

### Large datasets / export scenarios

For exports or datasets that don't fit interactive constraints (≥101 rows, ≥20 columns, ≥10k chars), use `upload_snippet` with `filetype: "csv"` or `upload_file` for XLSX. Keeps the channel readable and lets the user open it in their spreadsheet tool.
