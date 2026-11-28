---
type: Specification
title: Multiple Accounts per MCP Server
description: >
  Lets one registered MCP server hold several named Accounts, each with its own
  credential, chosen per Call by a declared Account Selection: pinned,
  round-robin or random.
status: accepted
version: 3
---

# Multiple Accounts per MCP Server

## Problem

A registered server holds exactly one credential. OAuth grants are keyed by
server name, so the Credential Identity is the server name (GLOSSARY, ADR
0004), and `@login` replaces that one grant (ADR 0010).

- Two Higgsfield accounts today means registering the same URL twice
  (`higgsfield`, `higgsfield2`): a doubled command surface, a duplicated Schema
  Cache, and agents choosing a server name where the Runtime should choose an
  account.
- Switching a Sentry or PostHog organisation is a browser re-login that
  destroys the other grant; switching back costs another.
- Bearer servers already round-robin several tokens, but nameless and unpinnable.

Server and credential are fused. The fix splits them.

## Model

**Account**: a named credential under one server declaration. Accounts share
the declaration (URL, headers) and the server's Schema Cache entry; each owns
its OAuth tokens or bearer value.

**Credential Identity** becomes `(server, account)`. Single-flight
authentication (ADR 0004) is per `(server, account)`.

**Account Selection**: the declared rule choosing the Account for a Call.

| strategy      | meaning                                              |
| ------------- | ---------------------------------------------------- |
| `pinned`      | every Call uses the pinned Account. Default.         |
| `round-robin` | Calls rotate over usable Accounts in declared order. |
| `random`      | each Call picks a usable Account uniformly.          |

Only credentialed HTTP servers (`oauth`, `bearer`) have Accounts. `stdio` and
`none` servers have none; a `none` server gains its first Account when a
challenge earns a grant (ADR 0009).

Where state lives:

| state                                  | store                 |
| -------------------------------------- | --------------------- |
| Account names, order, Selection, pin   | Declared Registry     |
| tokens, bearer literals, OAuth clients | Credential Store      |
| round-robin cursor, Account health     | Active State (memory) |

Account names match `^[a-z0-9][a-z0-9._@-]{0,63}$` (an email works) and are
read with own-property lookups only. The first Account is `default` unless named.

## Behaviour

### Choosing the Account

1. `--context "{ account }"` on a tool call → that Account, for that Call only.
   Unknown names fail before any I/O.
2. `pinned` → the pinned Account.
3. `round-robin` / `random` → a usable Account (below). If none is usable,
   first try a silent refresh on each Account that has a refresh token; if
   still none, fail `reauth-required` listing every Account with its `@account.login`
   command.

### Authorization modes

`RuntimeAuthentication.authorize` takes `interactive: boolean`.

- **Interactive** (pinned, explicit override, `@account.login`, `@account.add`): ADR
  0008 unchanged: refresh silently, else start or join the browser flow and wait.
- **Refresh-only** (rotation, background schema upkeep): refresh silently; never
  open a browser.

The coordinator records each running flow's mode:

- A refresh-only caller never joins an interactive flow: that Account counts as
  unusable for this Call and it moves on.
- An interactive caller may join a refresh flow; if the refresh ends needing
  interaction, it starts the interactive flow instead of failing.

### Health and failover under rotation

Each Call keeps the set of Accounts it has tried; at most one attempt each.

| outcome on Account `a`                                                                             | effect                                     |
| -------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| 401, refresh impossible or rejected (`invalid_grant`, no refresh token, missing grant), bearer 401 | mark `a` **reauth-required**; next Account |
| 403 `insufficient_scope`                                                                           | skip `a` for this Call only; never marked  |
| cannot connect, or token endpoint unreachable / 5xx during refresh                                 | 30 s cooldown on `a`; next Account         |
| credential missing before sending (unset env, token expired while queued)                          | mark `a` **reauth-required**; next Account |
| tool result, including `isError`, even if a schema refresh after it fails                          | final; no failover (the request ran)       |

A challenge means the request was never executed (ADR 0008), so retrying on
another Account is safe. A reauth-required mark clears on a successful sign-in
or refresh of that Account. If every Account lacks a scope, the error names the
scope and suggests `@account.login` on a chosen Account.

Failover is an outer loop around queue attempts: each attempt is enqueued on
the session of its Account; `RuntimeCall` keeps one lifecycle.

### Sessions

Sessions are keyed by `(server, account, url)`; Selection and the Account list
are not part of the key, so re-selecting never orphans warm sessions. Removing
an Account or replacing its credential evicts its session. Bearer Accounts get
their own sessions too, so an `Mcp-Session-Id` is never shared between
principals.

### OAuth

- Tokens are per Account. Dynamically registered clients are per Account (they
  carry a random-port redirect URI). A manual client (fixed redirect,
  user-entered secret) is per server and reused by every Account; manual sign-ins
  on one server run one at a time because they share port 65245.
- A new Account's first sign-in asks for the scope its siblings were last
  granted, so it does not start under-scoped.
- A new Account is declared in the same commit that stores its first tokens; an
  abandoned or failed `@account.add` leaves nothing behind.
- Adding a second Account prints, on stderr, a reminder that the browser may
  still hold the first account's session (non-OIDC servers ignore
  `prompt=login`, ADR 0010). When tokens carry an OIDC `id_token`, a `sub`
  equal to a sibling's produces a warning.

### Schema Cache (ADR 0011)

The cache stays per server. Background upkeep lists with the pinned Account,
or under rotation with any usable Account, refresh-only, without advancing the
Call cursor. Re-pinning marks the entry dirty for a background re-list. A tool
call's pre-call resync uses the Account the Call will use. A failed sign-in of
one Account never writes `reauth-required` to the server-level entry.

### Observability

On servers with more than one Account, every tool result and every tool or
call error carries the Account: `$account: b` merged like `$notifications` in
optimized output, and `account` in the structured error detail. Raw output
(`--context "{ output: 'raw' }"`) is never rewritten.

## CLI surface

Registry commands live under `@server.*`, account commands under `@account.*`;
every input names the server `server`. The old `@add`, `@remove` and `@login`
are gone and answer with where they moved.

```bash
mcpx @server.add    "{ server: 'higgsfield', url: '…', account?: 'default' }"
mcpx @server.remove "{ server: 'higgsfield2' }"

mcpx @account.list   "{ server?: 'higgsfield' }"
mcpx @account.add    "{ server: 'higgsfield', account: 'b' }"
mcpx @account.add    "{ server: 'posthog', account: 'personal', bearer: 'env:POSTHOG_PERSONAL' }"
mcpx @account.login  "{ server: 'higgsfield', account?: 'b' }"
mcpx @account.select "{ server: 'sentry', account: 'celados' }"
mcpx @account.select "{ server: 'higgsfield', strategy: 'round-robin' }"
mcpx @account.remove "{ server: 'higgsfield', account: 'b' }"

mcpx higgsfield.generate_image '{...}' --context "{ account: 'b' }"
```

- `@account.add` fails if the Account exists; `@account.login` fails if it does
  not (unless the server never signed in). Omitting `account` in
  `@account.login` means the only Account, else the pinned one; a rotating
  server with several asks on a TTY and otherwise fails listing them.
- `@account.remove` refuses the last Account and the pinned one.
- `--context "{ account }"` applies to tool calls only.
- `@server.add` takes `bearer` as a string, an array (Accounts `1..n`,
  round-robin) or `{ account: value }`.
- Selection is global to the user. The skill tells agents to use
  `--context "{ account }"` for per-task choices and to call
  `@account.select` only when the user asks to change the default.

## State

Registry v3: Accounts and Selection live inside the auth union.

```ts
type AccountSelection =
	| { strategy: 'pinned'; account: string }
	| { strategy: 'round-robin' }
	| { strategy: 'random' }

type DeclaredAuth =
	| { kind: 'none' }
	| { kind: 'oauth'; accounts: string[]; selection: AccountSelection }
	| {
			kind: 'bearer'
			accounts: Record<
				string,
				{ kind: 'env'; name: string } | { kind: 'stored' }
			>
			selection: AccountSelection
	  }
```

Credentials v4:

```jsonc
"oauth": {
  "higgsfield": {
    "client": { /* manual client, when the server needs one */ },
    "accounts": { "default": { /* client?, tokens */ }, "b": { /* … */ } }
  }
},
"bearer": { "posthog": { "personal": "…" } }
```

Credentials without a declared Account are swept, as unreferenced grants are
today. `DAEMON_PROTOCOL_VERSION` becomes 5, so a new CLI restarts an old Runtime.

### Migration

One journaled commit at Runtime start, covering v1/v2/v3 inputs:

- `oauth` server with grant `oauth[s]` → Account `default`, pinned;
- `none` server holding a grant (mid-promotion) → promoted the same way;
- single bearer → Account `default`, pinned; several → Accounts `1..n`, round-robin;
- duplicates such as `higgsfield2` are left alone; the user consolidates by
  `@account.add` then `@server.remove`.

## Decisions to record

- ADR 0012 _A server holds named Accounts; selection is declared_: Credential
  Identity is `(server, account)` (refines GLOSSARY and ADR 0004); `@account.login`
  re-signs an existing Account and switching is `@account.select` (refines ADR
  0010); rotation and background work authorize refresh-only (limits ADR 0008).
- GLOSSARY: add **Account**, **Account Selection**; update **Credential Identity**.

## Out of scope

Quota-aware or weighted selection, rotating over a subset, discovering an
Account's real identity beyond the `sub` check, multi-account stdio, moving a
grant between servers.

## First case: Higgsfield with two Accounts

```bash
mcpx @account.add "{ server: 'higgsfield', account: 'b' }"   # existing grant is `default`
mcpx @account.select "{ server: 'higgsfield', strategy: 'round-robin' }"
mcpx @server.remove "{ server: 'higgsfield2' }"
mcpx higgsfield.<tool> '{...}'                                # alternates default, b
```

Acceptance: consecutive Calls report different `$account`; a revoked Account is
skipped without a browser and listed reauth-required; `@account.select` with an
Account survives `@daemon.stop`; `--context "{ account: 'b' }"` overrides
rotation for one Call.
