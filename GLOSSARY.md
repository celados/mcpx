---
type: Context
title: MCPX Domain Language
description: Canonical vocabulary for the user-local MCP runtime and its command interface.
---

# MCPX

MCPX gives local commands one consistent authority for discovering, authenticating, and invoking registered MCP servers.

## Language

**MCP Runtime**:
The single user-local authority for credential lifecycle, active MCP sessions, and tool-call coordination.
_Avoid_: Daemon, session manager, connection pool when referring to the whole authority

**CLI Adapter**:
A short-lived command interface that submits intent to the MCP Runtime and renders its response.
_Avoid_: Client control plane, auth owner

**REPL Mount**:
The per-turn projection of the registry snapshot into guest functions `mcpx.<server>.<tool>(input?, opts?)`: one dynamic pack built from cached tool definitions, never compiled. Discovery commands (`server.list`, `tool.*`) read the same projection, so the name `tool.peek` prints is the name the REPL binds.
_Avoid_: Command tree, router

**JS Name**:
The identifier a server or tool has in the REPL: `-` and other non-identifier characters read as `_`, a digit-leading tool gets `t_`, collisions take ordered `_2` suffixes, and `fs` is reserved for `mcpx.fs`.
_Avoid_: Command name, alias

**Tool Effect**:
What a tool's annotations say it does: `read` (`readOnlyHint: true`), `write` (`readOnlyHint: false` or `destructiveHint: true`) or `unknown`. Every call that is not a `read` is journaled in the run's record (`~/.cache/mcpx/repl/exec_<n>.yaml`), and in `$mcpx.effects` when the run fails or the call does not prove applied.
_Avoid_: Side-effect flag, safety level

**Declared Registry**:
The persistent set of MCP server declarations chosen by the user, excluding credentials and observed runtime state.
_Avoid_: Runtime registry, session config, schema cache

**Credential Store**:
The durable, sensitive authorization material that lets MCPX act for the user without embedding secrets in server declarations.
_Avoid_: Auth config, token registry

**Account**:
A named credential under one server declaration: an OAuth grant or a bearer value. A credentialed HTTP server holds one or more; its first is `default` unless named. Accounts share the declaration and its Schema Cache entry (ADR 0012).
_Avoid_: Profile, identity, user, second server

**Account Selection**:
The declared rule choosing the Account for a Call: `pinned` (one Account, saved), `round-robin` or `random` (over usable Accounts). A Call may override it for itself with the REPL call option `{ account }`.
_Avoid_: Strategy alone, load balancing, active account

**Credential Identity**:
The stable authorization identity shared by every call that must use the same grant: the pair `(server, account)` (ADR 0012).
_Avoid_: Server key, access token, session ID

**Authorization Challenge**:
A resource server's `401` or `403 insufficient_scope` answer with its `WWW-Authenticate` parameters. It is the only evidence that a server needs OAuth, and it can arrive on any request, not only when the server is added.
_Avoid_: Auth probe, auth discovery result

**Authentication Flow**:
One shared attempt to make a Credential Identity usable: a silent token refresh when possible, otherwise browser authorization. Calls, `server.add`, `account.add` and `account.login` join the same flow and wait for its outcome; a refresh-only caller (rotation, background upkeep) never waits on a browser flow; an Authorization Challenge starts or joins it too.
_Avoid_: Per-command login, token retry

**Caller Input**:
A request/response on the active Runtime connection for secret or interactive data. The CLI Adapter renders the prompt, while the MCP Runtime retains Authentication Flow ownership.
_Avoid_: Daemon stdin, CLI-owned OAuth flow

**Call**:
One caller-owned request that moves from accepted through queued or active work to exactly one terminal outcome.
_Avoid_: Detached job, background task

**Schema Cache**:
Rebuildable knowledge MCPX has observed about servers: what each says it is for (from its initialize handshake), its tools, and their schemas. A hint for agents, never the authority on what a call accepts; repaired on evidence of drift and swept weekly in the background (ADR 0011).
_Avoid_: Declared tools, registry schema

**Active State**:
Ephemeral facts about work currently coordinated by the MCP Runtime.
_Avoid_: Persistent config, runtime registry

**Durable Operational State**:
Rebuildable or continuity-preserving coordination data that survives MCP Runtime restarts but is neither user intent nor authorization material.
_Avoid_: Declared Registry, Credential Store
