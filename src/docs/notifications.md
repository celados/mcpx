---
type: Reference
title: mcpx notifications
description: How server notifications (progress, events, tool-list changes) and the account that ran a call appear in $mcpx.notices, and which ones need a reaction.
---

# mcpx notifications

Most tools emit no notifications; read this only when a REPL run's
`$mcpx.notices` carries lines about a call.

While a tool runs, its server may send notifications. mcpxd buffers them for
that call and the REPL discloses them as one notice per method, prefixed with
`<server>.<tool>`. The call's return value never contains them.

```yaml
$mcpx:
  notices:
    - 'render.export: progress 4/4 encoding done (4 updates)'
    - 'render.export: notifications/custom/event {"stage":"upload"}'
```

| notice                                                  | meaning                                                                                                                           |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `progress <n>/<total> <message> (<k> updates)`          | The last progress step of a long-running call; intermediate steps are collapsed.                                                  |
| `<method> <params>`                                     | Any other notification, verbatim (params clipped to 200 characters); `×<k>` when it repeated.                                     |
| `notifications too large, saved to <path>`              | The call produced more than 100 notifications or 64 KB of them; the full list is the JSON file at `<path>`.                       |
| `<server> changed its tools; the cache is refreshed: …` | The server sent `notifications/tools/list_changed`; mcpx re-listed it. Re-check signatures with the `tool.list` the notice names. |
| `<server>.<tool> ran as account <name>`                 | On a server with several accounts: which account this call used (the pinned one, a rotated one, or your `{ account }`).           |

Notices can cool down in an agent harness: the same line is not repeated on
every run.

- If the task does not depend on progress or server events, ignore them.
- `MCPX_NOTIFICATION_MODE=discard` drops notifications for a run;
  `buffer` (default) keeps them.
- `{ raw: true }` returns the MCP result itself; notifications still arrive as
  notices, never inside the result.
