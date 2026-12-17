# mcpx

mcpx is a command line tool that turns registered MCP servers into an
agent-friendly command surface.

It keeps MCP server registrations in a global user registry, discovers tool
schemas, handles OAuth where possible, and exposes each MCP server as a root
command:

```bash
mcpx posthog.projects-get
mcpx sentry.search-issues '{"query":"is:unresolved"}'
```

mcpx is designed for agents. The command surface is intentionally schema-first,
stable, and explicit: commands use dotted paths and receive one structured input
token, while mcpx's own control commands live under the `@` namespace.

## Requirements

- Bun
- macOS, Linux, or any environment that can run Bun executables

## Install

Install the latest release:

```bash
curl -fsSL https://raw.githubusercontent.com/celados/mcpx/main/install.sh | bash
```

By default, the installer downloads the executable JS bundle from GitHub Releases
and installs it to `~/.local/bin/mcpx`.

Set `MCPX_INSTALL_DIR` to choose another install directory.

## Add MCP Servers

Register MCP servers globally:

```bash
mcpx @server.add "{ server: 'posthog', url: 'https://mcp.posthog.com/mcp' }"
mcpx @server.add "{ server: 'sentry', url: 'https://mcp.sentry.dev/mcp' }"
mcpx @server.add "{ server: 'cf-docs', url: 'https://docs.mcp.cloudflare.com/mcp' }"
mcpx @server.add "{ server: 'cf-bindings', url: 'https://bindings.mcp.cloudflare.com/mcp' }"
mcpx @server.add "{ server: 'cf-observability', url: 'https://observability.mcp.cloudflare.com/mcp' }"
mcpx @server.add "{ server: 'browser', url: 'http://127.0.0.1:9000/mcp' }"
```

> [browser-os](https://www.browseros.com/) is an agent-native browser built on
> Chrome. It exposes a local MCP server that lets agents control the browser
> directly — navigating pages, extracting content, and interacting with web UIs.

mcpx keeps its state under `~/.agents/mcpx/state-v2/`: server declarations in
`registry.json`, credentials (OAuth grants, bearer values, secret headers) in
`credentials.json`, and observed tool schemas in `schema-cache.json`. The MCP
Runtime is the only writer.

Project directories do not need MCP config files. A project should decide which
global servers are relevant by using schema selectors or a generated skill.

## Call Tools

Call tools through the server command:

```bash
mcpx <server>.<tool> '<json-or-json5>'
```

Examples:

```bash
mcpx posthog.projects-get '{}'
mcpx sentry.whoami '{}'
```

For complex payloads, put the whole object on stdin as YAML — block scalars need
no escaping:

```bash
mcpx cf-graphql.graphql_query - <<'EOF'
query: |
  query GetWorkerAnalytics($accountTag: String!, $scriptName: String!, $since: Time!, $until: Time!) {
    viewer { accounts(filter: {accountTag: $accountTag}) {
      workersInvocationsAdaptive(limit: 1000, filter: {scriptName: $scriptName, datetime_geq: $since, datetime_leq: $until}, orderBy: [datetimeHour_ASC]) {
        dimensions { datetimeHour scriptName status }
        sum { requests subrequests errors duration }
        quantiles { cpuTimeP50 cpuTimeP99 }
      }
    } }
  }
operationName: GetWorkerAnalytics
variables:
  accountTag: abc123def456
  scriptName: my-worker
  since: "2026-04-20T00:00:00Z"
  until: "2026-04-27T00:00:00Z"
EOF
```

The command accepts exactly one input object: inline JSON5, or the whole object
from `@file` / `-` stdin as YAML (JSON5 when it starts with `{`). Field values
are literal; there is no per-field `-` / `@path`.

## Discover Tools

`commands.md` is projected from the live registry; the guides beside it are
compiled into the binary:

```bash
mcpx --help                                         # world view, docs, commands
mcpx @doc.list                                      # guides + commands.md
mcpx @doc.toc commands.md                           # one line per server / command
mcpx @doc.peek 'commands.md::posthog'               # one server's tools
mcpx @doc.peek 'commands.md::{posthog,sentry}'      # several servers
mcpx @doc.peek 'commands.md::@account'              # internal mcpx commands
mcpx sentry.find_issues --help                      # one tool's full input
```

mcpx caches discovered tool schemas so commands and `@doc` answer without
asking the server. The cache is a hint, not the authority, and repairs itself
([ADR 0011](docs/adr/0011-the-schema-cache-is-a-hint-kept-fresh-in-the-background.md)):

- calling a tool the cache does not know, or omitting a field the cached schema
  requires, re-lists that server before the call is rejected;
- a server's Invalid Params rejection, a new session (for schemas over an hour
  old) and `tools/list_changed` re-list it in the background;
- `mcpxd` re-lists every schema older than a week when it starts and daily
  while it runs.

Background listings never open a browser; there is no manual refresh command.

## Control Commands

mcpx control commands use the `@` namespace so they do not collide with server
names:

```bash
mcpx @server.add "{ server: '<server>', url: '<mcp-url>' }"
mcpx @server.add "{ server: '<server>', url: '<mcp-url>', bearer: 'env:<TOKEN_ENV>' }"
mcpx @server.add "{ server: '<server>', transport: 'stdio', command: '<command>', args: ['<arg>'] }"
mcpx @server.remove "{ server: '<server>' }"
mcpx @account.list "{ server: '<server>' }"
mcpx @account.add "{ server: '<server>', account: '<name>' }"
mcpx @account.login "{ server: '<server>', account: '<name>' }"
mcpx @account.select "{ server: '<server>', strategy: 'round-robin' }"
mcpx @account.remove "{ server: '<server>', account: '<name>' }"
mcpx @daemon.status
mcpx @daemon.stop
mcpx @daemon.server
mcpx @skill-install
```

Server names cannot start with `@`.

HTTP is the default transport. Pass bearer credentials as a string, an array,
or named accounts. `env:NAME` reads a token from an environment variable at
runtime; literal values are accepted but are stored in the credential store:

```bash
mcpx @server.add "{ server: 'posthog', url: 'https://mcp.posthog.com/mcp', bearer: 'env:POSTHOG_TOKEN' }"
mcpx @server.add "{ server: 'posthog', url: 'https://mcp.posthog.com/mcp', bearer: { work: 'env:POSTHOG_WORK', personal: 'env:POSTHOG_PERSONAL' } }"
```

An array of bearer values becomes accounts `1..n` that rotate round-robin.
Stdio servers are local process registrations with structured `args` and `env`:

```bash
mcpx @server.add '{
  "server": "open-design",
  "transport": "stdio",
  "command": "node",
  "args": ["/path/to/open-design/apps/daemon/dist/cli.js", "mcp"],
  "env": { "OPEN_DESIGN_TOKEN": "..." }
}'
```

Stdio servers are called through `mcpxd`, a user-local daemon that reuses stdio
MCP sessions across CLI invocations. `mcpxd` starts on demand, keeps idle stdio
servers warm, and can be inspected or stopped with `mcpx @daemon.status` and
`mcpx @daemon.stop`. The daemon process is started through the explicit
`mcpx @daemon.server` subcommand. HTTP servers continue to use the direct client path.

## Authentication

Bearer auth is configured explicitly in the `@server.add` input. Prefer
`env:NAME` references so secrets stay out of the registry. `${NAME}` is also
accepted when passed through the shell literally.

OAuth follows the MCP authorization spec through the official MCP SDK. A server
does not need to declare OAuth up front: whenever it answers a request with
`401` and a `WWW-Authenticate: Bearer resource_metadata=…` challenge, mcpx
discovers its authorization server from that challenge, authorizes, records
the server as OAuth, and retries the request. This covers servers whose tools
are partly anonymous — `@server.add` lists their tools without credentials,
and the first call to a protected tool starts sign-in. A `403 insufficient_scope`
challenge re-authorizes with the additional scope the same way. When
`@server.add` itself is challenged, it signs in right away and then lists the
tools.

`mcpx @account.login "{ server: '<server>' }"` signs an account in again. It
opens a new browser sign-in (with OIDC `prompt=login`, so the old browser
session is not reused silently) and replaces the stored grant only once the new
sign-in succeeds.

## Accounts

A server can hold several named accounts, each with its own credential
([ADR 0012](docs/adr/0012-a-server-holds-named-accounts.md)). Its first account
is `default`. Add another, and choose how calls pick one:

```bash
mcpx @account.add "{ server: 'higgsfield', account: 'b' }"            # browser sign-in
mcpx @account.select "{ server: 'higgsfield', strategy: 'round-robin' }" # or 'random'
mcpx @account.select "{ server: 'sentry', account: 'celados' }"          # pin one
mcpx @account.list "{ server: 'higgsfield' }"                             # health and selection
mcpx higgsfield.<tool> "{ …, _account: 'b' }"                            # one call only
```

- `pinned` (the default) sends every call to the pinned account; the pin is
  saved and survives restarts.
- `round-robin` and `random` spread calls over the accounts that are usable.
  Rotation never opens a browser: an account whose credential cannot be
  refreshed is skipped and shown as `reauth-required` until it signs in again,
  and an account that cannot be reached sits out for 30 seconds. A tool's own
  error (for example "insufficient credits") is not retried on another account,
  because the request already ran.
- On a server with more than one account, results and tool errors carry
  `$account: <name>`; raw output is never rewritten.
- `@account.remove` refuses the last account (use `@server.remove`) and the
  pinned one (pin another first).

The selection is global to the user. Agents should use `_account` in the tool call input
for a per-task choice and change the selection only when the user asks.

For OAuth servers that support dynamic client registration, mcpx registers a
client automatically for each browser sign-in.

For OAuth servers that do not support dynamic client registration, mcpx prompts for a manual `client_id` and `client_secret`. These providers
usually require a preconfigured redirect URL. mcpx uses:

```text
http://127.0.0.1:65245/callback
```

Add and save that exact Redirect URL in the provider app settings before
continuing the prompt.

OAuth credentials repair themselves during ordinary tool calls:

- When a token is close to expiry, mcpx refreshes it silently before the call.
- When the server rejects a token with 401, mcpx refreshes it and retries the
  call once. Another call that already replaced the token is not undone.
- When no refresh is possible (no token yet, or the refresh grant was revoked),
  the call opens browser authorization, prints the authorization URL to stderr,
  and waits up to 5 minutes for it to complete before continuing. Concurrent
  calls for the same server share one authorization.

Providers that need a manual OAuth client can only prompt in an interactive
terminal; without one, the call fails immediately with `REAUTH_REQUIRED` and
`mcpx @account.login "{ server: '<server>' }"` must be run in a terminal.

Tool calls use a 5 minute request timeout by default. Set
`MCPX_TOOL_CALL_TIMEOUT_MS` when a remote MCP server legitimately needs longer.

mcpx buffers MCP subscription notifications and returns them with the next daemon
tool-call result by default. Set `MCPX_NOTIFICATION_MODE=discard` to ignore those
notifications for a command; accepted values are `buffer` and `discard`.

## Output

mcpx optimizes output for humans and agents by default:

- text MCP content is printed directly
- JSON text content is rendered as YAML
- non-text content is saved to a temporary file and printed as `file saved <path>`
- supplemental MCP `structuredContent` is printed as `$structured` only when it
  is not already represented by the primary content

Use argc context to preserve raw server output:

```bash
mcpx posthog.projects-get "{ _output: 'raw' }"
```

## Project Skills

Generate a project-local skill that tells agents which global MCP servers to use:

```bash
mcpx @skill-install "{ servers: 'posthog,sentry' }"
```

This writes:

```text
.agents/skills/mcpx-servers/SKILL.md
.agents/skills/mcpx-servers/references/install.md
.agents/skills/mcpx-servers/references/servers.md
```

The generated skill instructs agents to discover tools with
`mcpx @doc.peek 'commands.md::<server>'` and `<server>.<tool> --help`, and call
MCP tools through mcpx. A Troubleshooting section at the
bottom points collaborators at install and server-setup references so their
agent can recover when `mcpx` is missing or a listed server is not registered.

For temporary agent guidance without writing `.agents/skills`, print a one-server
skill to stdout:

```bash
mcpx @skill-install "{ show: 'sentry' }"
```

## Docs

The `--help` summary lives in `src/router.ts` (`MCPX_SUMMARY`, ≤ 1.5 KB). The
guides served by `mcpx @doc.*` are `src/docs/*.md` (OKF frontmatter with a
`description:`), compiled into the bundle by the `src/docs.embed.ts` Bun macro.
`commands.md` is not a file: argc projects it from the registry at run time.

## License

MIT
