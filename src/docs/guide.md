---
type: Guide
title: mcpx usage guide
description: How to find, call and troubleshoot the user's MCP server tools through the mcpx REPL, and which registry, account and daemon operations are the user's to run.
---

# mcpx

mcpx holds the user's global MCP registry (`~/.agents/mcpx/state-v2/`). In the REPL every registered server is `mcpx.<server>` and each tool an async function `mcpx.<server>.<tool>(input?, opts?)`. The CLI around it finds tools and manages servers; it never calls a tool itself.

## Everywhere

- Registration, sign-in and account selection are the user's. When a server is missing or must sign in again, stop and ask; don't hand-edit `~/.agents/mcpx/state-v2/`.
- Errors arrive under `$mcpx.error` with an UPPER_SNAKE `code`, a `message` and usually a `hint` to run next. Input the CLI rejects prints on stdout with exit 64; a failed call goes to stderr with exit 1.

## Finding a tool

1. `mcpx server.list` — every server with its tool count, auth and health, from the cache (no MCP traffic). A `jsName` field shows the REPL spelling when it differs.
2. `mcpx tool.list "{ server: '<server>' }"` — one line per tool: `name [read|write|unknown] summary`, plus `(js: …)` when the REPL name differs. Long servers page (`offset`, `limit`); the notice names the next page.
3. `mcpx tool.search "{ q: '<keywords>' }"` — across servers (or `server: ['a', 'b']`), over names, titles, descriptions and input field names. Keywords must all match; a query with regex characters is a smart-case regex.
4. `mcpx tool.peek "{ server: '<server>', tools: ['<tool>', …] }"` — the TypeScript signature (required and optional fields, enums, nested shapes, field docs), the effect, the full description and a copy-pasteable call. Read it before the first call to a tool.

## Calling tools — `repl`

```sh
mcpx repl --code - <<'JS'
const page = await mcpx.linear.list_issues({ team: 'ENG', first: 50 })
const open = page.nodes.filter((issue) => issue.state !== 'Done')
await mcpx.fs.writeJson('open-issues.json', open)
{ open: open.length }
JS
```

- One stateless program per run: top-level `await`, and the last expression is the output. Nothing survives between runs; save what you need with `mcpx.fs`.
- Names: `-` and other non-identifier characters read as `_` (`get-user` → `get_user`), a tool starting with a digit gets `t_`. When two names collide one gets `_2`; `tool.peek` prints the exact path.
- Input is checked against the tool's schema before the call: `INVALID_ARGUMENTS` names each field and the `tool.peek` to read. Omit the input when the tool takes none.
- A result is data: `structuredContent`, else parsed JSON text, plain text as a string, media as `{ kind: 'file', path, mimeType, bytes }` (already saved), several content parts as an array. A tool error throws `MCP_TOOL_ERROR`; catch it in code to keep going.
- `opts`: `{ account: '<name>' }` runs this one call as that account; `{ raw: true }` returns the MCP result untouched (`content`, `structuredContent`, `isError`).
- A program that works prints only its result. When it fails, or a write does not apply, `$mcpx.effects` lists every call that is not a read (writes and tools without annotations) and every file write. An `unknown` receipt may have run: re-read remote state before resending.
- `$mcpx.notices` carries what the call disclosed: which account ran it on multi-account servers, server progress and events, a refreshed tool list. Read `notifications.md` only if the task depends on them.
- `mcpx.fs` (`mcpx @doc.peek fs.d.ts`) reads and writes inside the working directory only.

## When a call fails

- `SERVER_NOT_FOUND` / `UNKNOWN_TOOL` — check spelling with `server.list` / `tool.search`; `did_you_mean` lists close names. mcpx re-lists a server once (when the call runs, not for code that never runs) before calling a tool unknown.
- `REAUTH_REQUIRED` — the user signs in: `mcpx account.login "{ server: '<server>' }"` (browser, needs their terminal).
- `SERVER_UNREACHABLE` / `NO_TOOLS` — the server could not list its tools (now, or when last listed): `mcpx server.refresh "{ server: '<server>' }"`.
- `SCHEMA_CHANGED` — the tool changed while the run went on (another tool behind the name, or a read became a write); nothing was sent. Peek it again, then rerun.
- `FILE_TOO_LARGE` — `mcpx.fs` reads at most 2 MB; process bigger files with your own tools.
- A call that needs browser sign-in prints the URL on stderr and waits up to 5 minutes: share the URL with the user.

## Registering servers — `server.*`

Only when the user asks. `server.add` registers an HTTP (`url`, optional `bearer`) or stdio (`command`, `args`, `env`) server, signs in if it asks for OAuth and lists its tools. Register a bearer token as `env:NAME` so the secret stays out of the registry and argv. `server.remove` takes `{ server }`; `server.refresh` re-lists tools now. Signatures: `mcpx server.add --help`.

## Accounts — `account.*`

A server can hold several named accounts. `mcpx account.list "{ server: '<server>' }"` shows each, its health and the selection (`pinned`, `round-robin`, `random`). For a per-task choice pass `{ account }` to the call; `account.select` changes the user's global default for every agent, so run it only when asked. `account.add`, `account.login`, `account.select` and `account.remove` are the user's, like registration. A rotated call that reports `No account of <server> could take the call` needs the user to sign one in again.

## Project skills — `skill.install`

When the user wants a project to name its approved servers, `mcpx skill.install "{ servers: ['posthog', 'sentry'] }"` writes `.agents/skills/mcpx-servers/` (with install and server-recovery references); `{ show: 'sentry' }` prints a one-server skill instead.

## Daemon — `daemon.*`

`mcpxd` keeps sessions warm and is normally invisible. For stuck sessions, surprising eviction or schema drift read `mcpx @doc.peek daemon.md` before filing an issue.

## Feedback

Capture the exact command, code and the `$mcpx.error` block, then `gh issue create -R celados/mcpx --title "bug: <summary>" --body "<repro>"`.
