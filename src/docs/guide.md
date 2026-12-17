---
type: Guide
title: mcpx usage guide
description: How to find, call and troubleshoot the user's registered MCP server tools through mcpx, and which registry, account and daemon operations are the user's to run.
---

# mcpx

Acts as the user's global MCP registry (`~/.agents/mcpx/state-v2/`): every registered server (PostHog, Sentry, Cloudflare, ...) is mounted as a command group `<server>`, and each MCP tool is `<server>.<tool>`.

The command surface depends on the registry, so read only the slice you need. `commands.md` is projected from the live registry:

- `mcpx @doc.toc commands.md` — every server and mcpx command, one line each.
- `mcpx @doc.peek 'commands.md::<server>'` — one server's tools, one line each with its description.
- `mcpx @doc.peek 'commands.md::{<server>.<a>,<server>.<b>}'` — a shortlist.
- `mcpx <server>.<tool> --help` — one tool's full input contract.

## Everywhere

- Registration and OAuth are human-owned. If a needed server is missing or unauthenticated, stop and ask the user. Don't hand-edit files under `~/.agents/mcpx/state-v2/` unless they ask for registry surgery.
- Default output is agent-optimized (YAML for structured content, text passed through, media saved as `file saved <path>`). Pass `_output: 'raw'` in the input object (or `--_output raw`) only when exact server output matters.
- Errors arrive under `$mcpx.error` with an UPPER_SNAKE `code`, a `message` and, when there is one, a `hint` to run next. A usage error (wrong path, input the schema rejects) is printed on stdout with exit 64; a failed call goes to stderr with exit 1.

## Approaching a server

1. Pick the likely server from the request. `mcpx @doc.toc commands.md` lists the servers and their tool counts when you don't know which one.
2. Run `mcpx @doc.peek 'commands.md::<server>'` and pick the tool from its descriptions; when only one or two tools look right, confirm the input with `mcpx <server>.<tool> --help`.

## Calling a tool — `<server>.<tool>`

- Call as `mcpx <server>.<tool> "<object>"`, or omit the object when the tool takes no arguments (defaults to `{}`). The object is the complete tool input: one quoted token, or the whole object as YAML/JSON5 from `@file` or stdin (`-`).
- Put multi-line text in a quoted heredoc (`- <<'EOF'`) with `|` block scalars. Field values are literal: no field takes `-` or `@path`. Quote scalars YAML would retype (`'1.10'`, `'012'`, `'true'`). A file or stdin starting with `{` is read as JSON5.
- Tool results may include `$notifications` (progress, server events). Ignore them unless the task depends on them; format and special cases: `mcpx @doc.peek notifications.md`.

## Registering servers — `@server.*`

Only when the user asks. After `@server.add`, HTTP and stdio servers behave identically. Register a bearer token as `env:NAME` so the secret stays out of the registry and argv. Always pass `{ server: '<server>' }` to `@server.remove` non-interactively (omitting `server` prompts on TTY). Signatures: `mcpx @server.add --help`, or `mcpx @doc.peek 'commands.md::{@server.add,@server.remove}'`.

## Accounts — `@account.*`

A server can hold several named accounts (credentials); `mcpx @account.list "{ server: '<server>' }"` shows them, their health and the selection (`pinned (<account>)`, `round-robin`, `random`). On a multi-account server, results and errors carry `$account: <name>`.

- To run one call as a specific account, include `_account: '<account>'` in the tool call input (or `--_account <account>`). Prefer this for per-task choices: `@account.select` changes the user's global default and affects every other agent, so call it only when the user asks.
- `@account.add`, `@account.login` (browser sign-in, needs a TTY; otherwise ask the user to run it), `@account.select` and `@account.remove` are user-owned like registration.
- A rotated call that reports `No account of <server> could take the call` needs the user to sign one in again with `@account.login`.

## Project-local skills — `@skill-install`

When the user wants a project to expose only an approved set of servers, `mcpx @skill-install "{ servers: 'posthog,sentry' }"` writes `.agents/skills/mcpx-servers/` (distinct from `mcpx`'s own skill; includes router plus install and server-recovery references). Always pass `servers` non-interactively (omitting it prompts on TTY). `{ show: 'sentry' }` prints a one-server skill to stdout without writing files. It does not replace `@server.add`.

## Daemon — `@daemon.*`

`mcpxd` keeps sessions warm and is normally invisible. For stuck sessions, surprising eviction or schema drift read `mcpx @doc.toc daemon.md` before filing an issue.

## Feedback

Capture the exact command, input and the `$mcpx.error` block, then `gh issue create -R celados/mcpx --title "bug: <summary>" --body "<repro>"`.
