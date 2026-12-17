---
type: Reference
title: mcpxd daemon
description: How the background mcpxd daemon keeps sessions warm, and how to inspect or stop it when sessions hang, evict unexpectedly or serve a drifted schema.
---

# mcpxd — Reference

mcpx runs a user-local background daemon (`mcpxd`) that keeps MCP server
sessions warm across separate `mcpx` invocations. As an agent calling mcpx
tools you normally do not need to think about it: the daemon is started on
demand, shuts down when idle, and is transparent to the call surface described
in `guide.md`.

This reference exists for the cases where daemon state is the cause of
unexpected behavior. Use it before filing an issue.

## Inspect daemon state

```bash
mcpx daemon.status
```

Returns:

- `pid` — daemon process id
- `protocolVersion` — IPC protocol version
- `version` — mcpx version that started the daemon
- `activeServers` — number of pooled MCP sessions
- `servers[]` — one entry per pooled session:
  - `serverKey` — stable hash of launch parameters; same key = shared session
  - `transport` — `"stdio"` or `"http"`
  - `labels` — registry names attached to this session (multiple names may share one session if launch parameters are identical)
  - `pid` (stdio) — child process id
  - `url` (http) — redacted endpoint, host + path only
  - `activeCalls` / `queuedCalls` — concurrency snapshot
  - `idleMs` — how long since the last call returned
  - `evictCount` — how many times this session was rebuilt (auth refresh, 401, retained-session-id rejection)
  - `hasRetainedSessionId` — whether the daemon is holding a server-issued `mcp-session-id` for the next rebuild (the id itself is never shown)
  - `account` — the account the session signed in as, on multi-account servers

## Reset the daemon

```bash
mcpx daemon.stop
```

Closes all daemon-managed MCP sessions and exits the daemon. The next `mcpx`
call cold-starts a fresh daemon. Use this when a session appears stuck and the
issue does not reproduce against a fresh process.

## Logs

mcpxd writes no log files: its stdout and stderr are detached, and stdio MCP
servers' stderr is not kept. What a failure says reaches the CLI as its error
(`$mcpx.error` in the REPL). To see a stdio server's own output, run its
command directly in a terminal.

## When daemon state likely matters

- A tool call fails with an authentication error immediately after credentials
  were rotated, and the failure persists past one retry.
- `evictCount` rises rapidly between calls on the same registered server (token
  thrashing or session-id rejection loop).
- Two registry entries with identical launch parameters appear as separate
  sessions in status (key derivation may not match expectation).
- `tool.peek` does not match the live server's tools even after
  `mcpx server.refresh "{ server: '<server>' }"`.

In all other cases prefer filing an issue with the command, input, and the
error it printed at https://github.com/celados/mcpx/issues.

## What this reference deliberately does not cover

- How to install or upgrade `mcpxd`. It ships inside `mcpx` and is started on
  demand from the same executable. Users do not run it directly.
- IPC protocol details, session key derivation logic, eviction semantics.
  The contract is the design BDD `docs/mcpxd-v2-bdd.md` in the source
  repository: https://github.com/celados/mcpx/blob/main/docs/mcpxd-v2-bdd.md.
- Configuration knobs (idle TTL, eviction deadline). These are constants in
  the current release.
