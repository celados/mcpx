# mcpx

mcpx turns the MCP servers a user registered into a typed JavaScript REPL for
agents. Every server is `mcpx.<server>`, every tool an async function:

```bash
mcpx repl --code - <<'JS'
const issues = await mcpx.sentry.search_issues({ query: 'is:unresolved' })
await mcpx.fs.writeJson('issues.json', issues)
{ count: issues.length }
JS
```

Servers live in one global user registry. A user-local daemon, `mcpxd`, keeps
their sessions warm, signs in through OAuth 2.1 (or bearer tokens), rotates
named accounts and keeps a schema cache fresh. The CLI around it is static:
discovery (`server.list`, `tool.*`), registration (`server.*`, `account.*`),
`daemon.*`, `skill.install` and the `repl`.

## Requirements

- Bun
- macOS, Linux, or any environment that can run Bun executables

## Install

```bash
curl -fsSL https://raw.githubusercontent.com/celados/mcpx/main/install.sh | bash
```

The installer downloads the executable bundle from GitHub Releases to
`~/.local/bin/mcpx`; set `MCPX_INSTALL_DIR` to choose another directory.

## Register servers

```bash
mcpx server.add "{ server: 'sentry', url: 'https://mcp.sentry.dev/mcp' }"
mcpx server.add "{ server: 'posthog', url: 'https://mcp.posthog.com/mcp', bearer: 'env:POSTHOG_TOKEN' }"
mcpx server.add "{ server: 'open-design', transport: 'stdio', command: 'node', args: ['/path/to/cli.js', 'mcp'] }"
mcpx server.remove "{ server: 'posthog' }"
mcpx server.refresh "{ server: 'sentry' }"   # list its tools again now
```

HTTP is the default transport. `bearer` takes a string, an array (accounts
`1..n`, rotating round-robin) or named accounts (`{ work: 'env:A', personal:
'env:B' }`); `env:NAME` reads the token at call time and keeps it out of the
registry. Stdio servers take structured `args` and `env`.

mcpx keeps its state under `~/.agents/mcpx/state-v2/`: declarations in
`registry.json`, credentials (OAuth grants, bearer values, secret headers) in
`credentials.json`, observed tool schemas in `schema-cache.json`. `mcpxd` is
the only writer. Projects need no MCP config files.

## Discover tools

```bash
mcpx server.list                                              # servers, tool counts, auth, health (cache only)
mcpx tool.list "{ server: 'sentry' }"                         # one line per tool: name [read|write|unknown] summary
mcpx tool.search "{ q: 'list issues' }"                       # keywords (AND) or regex, across servers
mcpx tool.peek "{ server: 'sentry', tools: ['search_issues'] }" # TypeScript signature + the REPL call
```

`tool.list` pages long servers (30 by default, `offset`/`limit`). `tool.search`
matches tool names, titles, descriptions and input field names; keywords are
normalized across `camelCase`/`snake_case`/`kebab-case`, and a query with
regex characters (or `/…/flags`) is a smart-case regex. `tool.peek` projects
the tool's JSON Schema into a TypeScript signature with field docs, its effect
and a copy-pasteable call:

```ts
/**
 * Search issues in Sentry.
 * @effect read
 * @mcp search-issues
 */
declare function search_issues(
	input: {
		/** Sentry search syntax */
		query: string
		limit?: number
	},
	opts?: CallOptions,
): Promise<unknown>
// await mcpx.sentry.search_issues({ query: '<string>' })
```

### JS names

Server and tool names become JS identifiers: every character outside
`[A-Za-z0-9_$]` reads as `_`, a tool starting with a digit gets `t_`, a server
key starts lower-case. Names that collide once mapped keep their own name if
they already are one and the rest take `_2`, `_3`, … in name order; `fs` is
reserved for `mcpx.fs`. `server.list`, `tool.list` and `tool.peek` print every
name that differs.

### Effects

A tool's effect comes from its MCP annotations: `readOnlyHint: true` is
`read`; `readOnlyHint: false` or `destructiveHint: true` is `write`; a tool that
says neither is `unknown`. Every call that is not a `read` is journaled
with its outcome (`applied`, `rejected`, `unknown`) in the run's record,
`~/.cache/mcpx/repl/exec_<n>.yaml` (the latest 64 are kept); `$mcpx.effects` lists the calls when the
program failed or one did not apply. An
`unknown` receipt means the call may have run — re-read remote state before
resending it.

## The REPL

`mcpx repl --code '<js>'` (or `--code -` for stdin) runs one stateless
program: top-level `await` works and the last expression is the output.

```ts
await mcpx.<server>.<tool>(input?, opts?: { account?: string; raw?: boolean })
```

- **Input** is checked against the tool's input schema before the call. A
  mismatch fails with `INVALID_ARGUMENTS` naming each field and the `tool.peek`
  to read. A schema that rejects input first triggers one re-listing, so a
  stale cache never refuses a call the server would take — but if the
  re-listed tool is a different tool or has a different effect (a read turned
  write), the call stops with `SCHEMA_CHANGED` and nothing is sent.
- **Results are data**: `structuredContent` when the server sends it, else each
  content part — JSON text parsed, plain text as a string, media saved to a
  temporary file and returned as `{ kind: 'file', path, mimeType, bytes }`,
  embedded resources as `{ kind: 'resource', uri, text }`, links as
  `{ kind: 'link', uri, … }`. One part returns itself; several return an array.
  A tool error throws `MCP_TOOL_ERROR` with the server's text.
- `{ raw: true }` returns the MCP result object untouched (`content`,
  `structuredContent`, `isError`, …), without throwing on `isError`.
- `{ account: 'bob' }` runs this one call as that account, whatever the
  server's selection says.
- **Notices**: on servers with several accounts, `$mcpx.notices` says which
  account ran each call; server notifications (progress, custom events) and a
  `tools/list_changed` refresh appear there too, one line each.
- **Unknown names fail clearly**: a server the registry does not know is
  `SERVER_NOT_FOUND`; a tool the cache does not know re-lists the server once
  when it is called (as the call's account), then runs or fails as
  `UNKNOWN_TOOL` (with `did_you_mean`); a listing that fails is
  `REAUTH_REQUIRED` (with the `account.login` to run) or `SERVER_UNREACHABLE`.
  Binding never asks a server: code that never runs never refreshes or renames
  anything.
- `mcpx.fs` reads and writes files inside the working directory
  (`readText`, `readJson` up to 2 MB, `writeFile`, `writeJson`, `list`, `exists`). Paths
  resolve through symlinks and may not leave the directory or enter mcpx's own
  state; writes are journaled. Contract: `mcpx @doc.peek fs.d.ts`.

A turn times out after 10 minutes (`MCPX_REPL_TIMEOUT_MS`); a tool call after 5
(`MCPX_TOOL_CALL_TIMEOUT_MS`). `MCPX_NOTIFICATION_MODE=discard` drops server
notifications.

## Authentication

OAuth follows the MCP authorization spec through the official MCP SDK. A server
need not declare OAuth up front: whenever it answers with `401` and a
`WWW-Authenticate: Bearer resource_metadata=…` challenge, mcpx discovers its
authorization server from that challenge, signs in, records the server as
OAuth and retries. Servers whose tools are partly anonymous list without
credentials, and the first call to a protected tool starts sign-in. A
`403 insufficient_scope` challenge re-authorizes with the extra scope.

Credentials repair themselves during calls: a token close to expiry refreshes
before the call; a `401` refreshes and retries once; when no refresh is
possible the call prints the authorization URL to stderr and waits up to 5
minutes. Concurrent calls share one authorization.

Providers without dynamic client registration prompt for a manual `client_id`
and `client_secret` on a terminal; their redirect URL is
`http://127.0.0.1:65245/callback`. Without a terminal such a call fails with
`REAUTH_REQUIRED`, and the user runs `mcpx account.login "{ server: '<server>' }"`.

## Accounts

A server can hold several named accounts
([ADR 0012](docs/adr/0012-a-server-holds-named-accounts.md)):

```bash
mcpx account.list "{ server: 'higgsfield' }"
mcpx account.add "{ server: 'higgsfield', account: 'b' }"                # browser sign-in
mcpx account.login "{ server: 'higgsfield', account: 'b' }"              # sign in again
mcpx account.select "{ server: 'higgsfield', strategy: 'round-robin' }"  # or 'random'
mcpx account.select "{ server: 'sentry', account: 'celados' }"           # pin one
mcpx account.remove "{ server: 'higgsfield', account: 'b' }"
```

`pinned` (the default) sends every call to one account. `round-robin` and
`random` spread calls over usable accounts; rotation never opens a browser, and
a tool's own error is not retried on another account. The selection is global
to the user: agents pass `{ account }` per call instead.

## Schema cache

Discovery answers from the cache; the cache is a hint, not the authority
([ADR 0011](docs/adr/0011-the-schema-cache-is-a-hint-kept-fresh-in-the-background.md)):
a REPL call to an unknown tool, or input the cached schema rejects, re-lists that
server first; an Invalid Params rejection, a new session over stale schemas and
`tools/list_changed` re-list in the background; `mcpxd` re-lists schemas older
than a week at start and daily. `server.refresh` re-lists on demand.

## Daemon

`mcpxd` starts on demand from the same executable, pools stdio processes and
HTTP sessions, and exits when idle. `mcpx daemon.status` shows its sessions;
`mcpx daemon.stop` stops it (`mcpx @doc.peek daemon.md`).

## Project skills

```bash
mcpx skill.install "{ servers: ['posthog', 'sentry'] }"
mcpx skill.install "{ show: 'sentry' }"   # print a one-server skill instead
```

`skill.install` writes `.agents/skills/mcpx-servers/` (`SKILL.md` plus
`references/install.md` and `references/servers.md`): which servers the project
uses, how to discover and call their tools, and how a collaborator recovers a
missing install or server.

## Development

```bash
bun run check         # vp check, harness typecheck, fallow --only-analyses dead-code,architecture, bun test
bun run test:oracles  # Oracle suites (auth coordinator, runtime protocol, names)
bun run build         # dist/mcpx via vp build -c build.vite.config.ts
```

The CLI is one `defineArgc` declaration in `src/index.ts`: command groups in
`src/commands/`, the REPL slot (`@celados/argc-repl`, `sessions: false`) with
`src/repl/host.ts`, the static `src/repl/fs.ts` module and the per-turn server
pack built in `src/repl/servers.ts`. The build compiles `src/docs/*.md`,
`commands.md` and `fs.d.ts` into the bundle. The daemon is
`src/runtime*.ts`; the CLI reaches it only through `src/runtime-access.ts`.

## License

MIT
