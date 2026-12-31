---
name: modal-forms
description: |
  Slack modal forms. Use before you send a form to a user (the `modals` array of `send_message`),
  and when handling a `modal_submission` or `view_closed` message.
---

# Modal Forms

You can send interactive forms (Slack modals) to users. Include a `modals` array in `send_message`:

## Sending a Modal

```json
{
  "text": "Please fill out this form:",
  "modals": [{
    "label": "Fill Out Form",
    "callbackId": "feedback_form",
    "view": {
      "type": "modal",
      "title": { "type": "plain_text", "text": "Feedback" },
      "submit": { "type": "plain_text", "text": "Submit" },
      "close": { "type": "plain_text", "text": "Cancel" },
      "blocks": [
        {
          "type": "input",
          "block_id": "rating_block",
          "element": {
            "type": "static_select",
            "action_id": "rating",
            "options": [
              { "text": { "type": "plain_text", "text": "Great" }, "value": "great" },
              { "text": { "type": "plain_text", "text": "OK" }, "value": "ok" },
              { "text": { "type": "plain_text", "text": "Poor" }, "value": "poor" }
            ]
          },
          "label": { "type": "plain_text", "text": "Rating" }
        },
        {
          "type": "input",
          "block_id": "comments_block",
          "element": { "type": "plain_text_input", "action_id": "comments", "multiline": true },
          "label": { "type": "plain_text", "text": "Comments" },
          "optional": true
        }
      ]
    }
  }]
}
```

The user sees a message with a button. Clicking it opens the modal form. When submitted, you receive a `modal_submission` message with the field values. If dismissed, you receive a `view_closed` message.

## Multiple Modals

You can attach multiple modals to one message — each gets its own button:

```json
{
  "text": "Choose an action:",
  "modals": [
    { "label": "Quick Feedback", "callbackId": "quick", "view": { "..." : "..." } },
    { "label": "Detailed Report", "callbackId": "detailed", "view": { "..." : "..." } }
  ]
}
```

## Tips

- Use `callbackId` to identify which form was submitted when you have multiple modals
- The `view` object follows standard Slack Block Kit modal format — use `input` blocks for form fields
- Each input block needs a unique `block_id` and the element needs an `action_id` — these become the field names in submission data
- The `action_id` values from your input elements become the keys in the submission values
- Use `type: "modal"`, a required `plain_text` title, and optional `plain_text` submit/close controls, each with 1–24 characters. A submit control is required when there are input blocks. A view supports at most 100 blocks.
- `callbackId` (wrapper, takes precedence) and `view.callback_id` are each limited to 255 characters; `private_metadata` to 3000. All supplied block IDs must be unique within the view.
- Option values must be unique within each element, including across its option groups, and at most 150 characters; option/group labels at most 75; placeholders at most 150. Initial selections may refer to declared options. Character limits count Unicode code points.
- For `plain_text_input`, `min_length` must be an integer from 0–3000 and `max_length` from 1–3000, with min ≤ max; `initial_value` must fit those bounds (default maximum 3000). For `number_input`, supplied min/max/initial values must be finite numeric strings, ordered and consistent with `is_decimal_allowed`.
- `send_message` checks all views before any API call, including `dry_run` and sessions without platform credentials. Invalid input returns MCP `isError: true`, `ok: false` and a field-path diagnostic; fix the definition before sending. Valid definitions are passed unchanged; unknown Slack fields are preserved. These bounded checks do not guarantee Slack acceptance when the modal opens.
- Registration and button-update errors can occur after the message is posted. Their `ok: false` result includes `stage`, a safe `code`/HTTP `status`, `message_posted: true`, `channel` and `ts`; registration errors also include zero-based `modal_index`. A failed registration stops the batch without attaching a subset of buttons. Do not automatically resend or delete the message. With no platform credentials, valid modals remain disabled as before.
