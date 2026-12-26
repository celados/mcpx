import { YAML } from 'bun'
import fs from 'node:fs/promises'
import path from 'node:path'

import { assignJsNames } from './names'

type SkillServerDeclaration = {
	transport?: 'http' | 'stdio'
	url?: string
	command?: string
	args?: string[]
	auth?: {
		kind: string
		accounts?: string[]
		sources?: Record<string, { kind: string; name?: string }>
		selection?: { strategy: string; account?: string }
	}
}

type SkillTemplateInput = {
	cwd: string
	servers: string[]
	declarations?: Record<string, SkillServerDeclaration>
	/** Every registered server's REPL key (see `SkillMarkdownOptions`). */
	jsNames?: ReadonlyMap<string, string>
}

type SkillMarkdownOptions = {
	projectLocal?: boolean
	/**
	 * Every registered server's REPL key (`buildCatalog`'s `jsName`): a key
	 * depends on all the names it must not collide with, not just these.
	 */
	jsNames?: ReadonlyMap<string, string>
}

const MCPX_SERVERS_SKILL_NAME = 'mcpx-servers'

function mcpxSkillDir(cwd: string): string {
	return path.join(cwd, '.agents', 'skills', MCPX_SERVERS_SKILL_NAME)
}

function mcpxSkillPath(cwd: string): string {
	return path.join(mcpxSkillDir(cwd), 'SKILL.md')
}

export function buildMcpxSkillMarkdown(
	servers: string[],
	options: SkillMarkdownOptions = {},
): string {
	const projectLocal = options.projectLocal ?? true
	const first = servers[0]!
	const jsFirst =
		options.jsNames?.get(first) ??
		assignJsNames(servers, { kind: 'server', reserved: ['fs'] }).get(first)!
	const serverList = servers.map((server) => `- ${server}`).join('\n')
	const description = projectLocal
		? `Use this project's approved MCP servers through mcpx: ${servers.join(', ')}. Trigger when inspecting or operating services backed by these servers.`
		: `Use configured MCP servers through mcpx: ${servers.join(', ')}. Trigger when inspecting or operating services backed by these servers.`
	const scope = projectLocal ? 'project-approved' : 'configured'
	const troubleshooting = projectLocal ? projectTroubleshootingSection() : ''
	const serverArg =
		servers.length === 1
			? `'${first}'`
			: `[${servers.map((server) => `'${server}'`).join(', ')}]`

	return `---
name: ${MCPX_SERVERS_SKILL_NAME}
servers: [${servers.map((server) => JSON.stringify(server)).join(', ')}]
description: ${JSON.stringify(description)}
---

# MCPX Servers

Use this skill when the task needs one of these ${scope} MCP servers:

${serverList}

## Discover

\`\`\`bash
mcpx tool.list "{ server: '${first}' }"                      # a server's tools, one line each
mcpx tool.search "{ q: '<keywords>', server: ${serverArg} }"   # by name, description or field
mcpx tool.peek "{ server: '${first}', tools: ['<tool>'] }"    # TypeScript signature + REPL call
\`\`\`

Each line shows the tool's effect: \`[read]\`, \`[write]\` or \`[unknown]\` (no annotation: treat as a write).

## Call

Tools are async functions in the stateless REPL, \`mcpx.<server>.<tool>(input, opts?)\`, with
\`-\` in names written as \`_\` (\`tool.peek\` prints the exact path). The last expression is the output:

\`\`\`bash
mcpx repl --code - <<'JS'
const issues = await mcpx.${jsFirst}.<tool>({ /* input */ })
await mcpx.fs.writeJson('issues.json', issues)
{ count: issues.length }
JS
\`\`\`

- A result is data: \`structuredContent\`, parsed JSON text, plain text, or \`{ kind: 'file', path }\` for saved media.
- \`opts\`: \`{ account: '<name>' }\` runs one call as that account; \`{ raw: true }\` returns the MCP result untouched.
- Input is checked against the tool's schema before the call; an \`INVALID_ARGUMENTS\` error names the \`tool.peek\` to read.
- After a failure \`$mcpx.effects\` lists every write and unannotated call; never resend an \`unknown\` one before re-reading remote state.
- \`mcpx.fs\` reads and writes files inside the working directory (\`mcpx @doc.peek fs.d.ts\`).

Do not hand-edit MCP configuration in this project. Servers live in the user's global mcpx registry; registration and accounts (\`server.*\`, \`account.*\`) are the user's. Start at \`mcpx --help\` for anything else.
${troubleshooting}`
}

export function buildInstallReferenceMarkdown(): string {
	return `# Install mcpx

Read this when \`mcpx\` is missing: \`command not found\`, not on \`PATH\`, or
\`mcpx --version\` fails.

## Prerequisites

The released \`mcpx\` binary is a Bun executable. If \`bun\` is missing:

\`\`\`bash
curl -fsSL https://bun.sh/install | bash
\`\`\`

## Install

Install the latest mcpx release:

\`\`\`bash
curl -fsSL https://raw.githubusercontent.com/celados/mcpx/main/install.sh | bash
\`\`\`

The installer writes \`~/.local/bin/mcpx\`. If that directory is not on \`PATH\`,
add it for the current session and retry:

\`\`\`bash
export PATH="$HOME/.local/bin:$PATH"
\`\`\`

## Verify

\`\`\`bash
command -v mcpx
mcpx --version
\`\`\`

Once \`mcpx\` runs, return to the skill. If a listed server is still missing,
read [servers.md](servers.md).
`
}

export function buildAddCommand(
	name: string,
	declaration: SkillServerDeclaration,
): string | undefined {
	if (declaration.transport === 'stdio') {
		if (!declaration.command) return undefined
		const input: Record<string, unknown> = {
			server: name,
			transport: 'stdio',
			command: declaration.command,
		}
		if (declaration.args?.length) input.args = redactArgs(declaration.args).args
		return `mcpx server.add ${shellQuote(JSON.stringify(input))}`
	}

	if (!declaration.url) return undefined
	const input: Record<string, unknown> = {
		server: name,
		url: committableUrl(declaration.url).url,
	}
	// Only env:NAME is safe to commit. Literal/stored bearer values stay in the
	// credential store and are surfaced as a "ask the user" note instead.
	const bearer = bearerEnvAccounts(declaration)
	if (bearer.length === 1) {
		input.bearer = `env:${bearer[0]![1]}`
		if (bearer[0]![0] !== 'default') input.account = bearer[0]![0]
	} else if (bearer.length > 1) {
		// A record pins its first Account: put the pinned one first.
		input.bearer = Object.fromEntries(
			bearer.map(([account, env]) => [account, `env:${env}`]),
		)
	}
	const commands = [`mcpx server.add ${shellQuote(JSON.stringify(input))}`]
	const strategy = declaration.auth?.selection?.strategy
	if (bearer.length > 1 && strategy && strategy !== 'pinned')
		commands.push(
			`mcpx account.select ${shellQuote(JSON.stringify({ server: name, strategy }))}`,
		)
	return commands.join('\n')
}

/** The pinned Account, when the declaration pins one. */
function pinnedAccount(
	declaration: SkillServerDeclaration,
): string | undefined {
	const selection = declaration.auth?.selection
	return selection?.strategy === 'pinned' ? selection.account : undefined
}

/**
 * A URL safe to commit: its query string and fragment can carry credentials
 * (`?api_key=…`), so they are left out and the user is asked for them.
 */
function committableUrl(raw: string): { url: string; stripped: boolean } {
	const cut = raw.search(/[?#]/)
	return cut === -1
		? { url: raw, stripped: false }
		: { url: raw.slice(0, cut), stripped: true }
}

/** Flags whose value is a credential: `--token X`, `--api-key=X`, `-p X`. */
const SECRET_FLAG_RE =
	/^--?(?:[\w-]*[-_])?(?:token|secret|password|passwd|pwd|api[-_]?key|apikey|key|auth|authorization|bearer|credentials?|pat|access[-_]?key|private[-_]?key|client[-_]?secret)$/i
/** `NAME=value` where NAME names a credential. */
const SECRET_ASSIGN_RE =
	/^([A-Za-z_][\w-]*(?:token|secret|password|passwd|api[-_]?key|apikey|auth|bearer|credentials?|private[-_]?key|access[-_]?key))=(.+)$/i
/** Values that are credentials whatever flag carries them. */
const SECRET_VALUE_RE =
	/^(?:Bearer\s+\S+|sk-[\w-]{8,}|gh[opsu]_\w{16,}|github_pat_\w{16,}|xox[abpors]-[\w-]{8,}|AKIA[0-9A-Z]{12,}|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]*)$/

/** Stdio args with credential values replaced by `<secret>` and URL queries cut. */
function redactArgs(args: readonly string[]): {
	args: string[]
	redacted: boolean
} {
	let redacted = false
	const out: string[] = []
	for (let index = 0; index < args.length; index++) {
		const arg = args[index]!
		const flag = /^(--?[\w-]+)=(.*)$/.exec(arg)
		if (flag && SECRET_FLAG_RE.test(flag[1]!)) {
			out.push(`${flag[1]}=<secret>`)
			redacted = true
			continue
		}
		const assign = SECRET_ASSIGN_RE.exec(arg)
		if (assign) {
			out.push(`${assign[1]}=<secret>`)
			redacted = true
			continue
		}
		if (SECRET_VALUE_RE.test(arg)) {
			out.push('<secret>')
			redacted = true
			continue
		}
		if (/^[a-z][a-z0-9+.-]*:\/\//i.test(arg)) {
			const url = committableUrl(arg)
			out.push(url.url)
			redacted ||= url.stripped
			continue
		}
		out.push(arg)
		const next = args[index + 1]
		if (
			SECRET_FLAG_RE.test(arg) &&
			next !== undefined &&
			!next.startsWith('-')
		) {
			out.push('<secret>')
			redacted = true
			index++
		}
	}
	return { args: out, redacted }
}

export function buildServersReferenceMarkdown(
	servers: string[],
	declarations: Record<string, SkillServerDeclaration> = {},
): string {
	const sections = servers.map((name) =>
		renderServerSection(name, declarations[name]),
	)

	// Collaborators only see server names in SKILL.md. The declared (secret-free)
	// server.add recipe has to travel with the skill or they cannot reconstruct setup.
	return `# Project MCP servers

Read this when a listed server is missing from \`mcpx server.list\` or has no
tools, or a call fails with \`SERVER_NOT_FOUND\`, \`NO_TOOLS\` or \`REAUTH_REQUIRED\`.

Project-approved servers live in the user's global mcpx registry, not in this
repository. Reconstruct a missing server with \`mcpx server.add\` using the
recipe below.

## Diagnose

\`\`\`bash
mcpx server.list
\`\`\`

If that command is missing, read [install.md](install.md) first. Otherwise
compare its servers against the project-approved ones in \`SKILL.md\`. Each
server is in one of four states:

- **Not registered** — absent from \`server.list\`. Register it below.
- **Must sign in** — \`status: reauth-required\`, whatever its tool count
  (cached tools stay listed but cannot be called). Do not re-add it: see
  [Authenticate](#authenticate).
- **Unreachable** — \`status: unreachable\`. Do not re-add it: retry the
  listing with \`mcpx server.refresh "{ server: '<server>' }"\`; if it still
  fails, the server (or the network, or a local command) is down.
- **Ready** — \`status: ok\` and a tool count. Return to the skill.

## Register missing servers

Run only the \`server.add\` command for a server that is absent.

${sections.join('\n')}
## Authenticate

An ordinary call refreshes expired OAuth tokens itself. When browser
authorization is needed — including the first call to a protected tool on a
server that lists its tools anonymously — the call prints the authorization URL
to stderr and waits up to 5 minutes; share that URL with the user and let the
call finish. If a call still fails with \`REAUTH_REQUIRED\` (for example, a
provider that needs a manual OAuth client and no terminal is available), the
user runs:

\`\`\`bash
mcpx account.login "{ server: '<server>' }"
\`\`\`

A server may hold several accounts (\`mcpx account.list "{ server: '<server>' }"\`).
To run one call as a specific account pass \`{ account: '<account>' }\` as the
call's second argument in the REPL; change the server's default only when the
user asks (\`account.select\`).

If the current session is not a TTY, ask the user to run it in their terminal.

Once \`mcpx server.list\` shows each needed server ready, return to the skill.
`
}

export async function writeMcpxSkill(
	input: SkillTemplateInput,
): Promise<string> {
	const skillDir = mcpxSkillDir(input.cwd)
	const referencesDir = path.join(skillDir, 'references')
	await fs.mkdir(referencesDir, { recursive: true })
	await Promise.all([
		fs.writeFile(
			path.join(skillDir, 'SKILL.md'),
			buildMcpxSkillMarkdown(
				input.servers,
				input.jsNames ? { jsNames: input.jsNames } : {},
			),
			'utf8',
		),
		fs.writeFile(
			path.join(referencesDir, 'install.md'),
			buildInstallReferenceMarkdown(),
			'utf8',
		),
		fs.writeFile(
			path.join(referencesDir, 'servers.md'),
			buildServersReferenceMarkdown(input.servers, input.declarations ?? {}),
			'utf8',
		),
	])
	return skillDir
}

export async function readMcpxSkillServers(cwd: string): Promise<string[]> {
	try {
		return parseMcpxSkillServers(await fs.readFile(mcpxSkillPath(cwd), 'utf8'))
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
		throw error
	}
}

export function parseMcpxSkillServers(content: string): string[] {
	const frontmatter = extractFrontmatter(content)
	if (!frontmatter) return []

	try {
		const parsed = YAML.parse(frontmatter) as unknown
		if (!isRecord(parsed) || !Array.isArray(parsed.servers)) return []

		return parsed.servers.filter(
			(server): server is string =>
				typeof server === 'string' && server.length > 0,
		)
	} catch {
		return []
	}
}

function projectTroubleshootingSection(): string {
	return `
## Troubleshooting

Stay on Discover/Call unless one of these symptoms appears:

- \`mcpx\` is missing (\`command not found\`, not on \`PATH\`, or \`mcpx --version\` fails) → [references/install.md](references/install.md)
- A listed server is missing from \`mcpx server.list\` or has no tools, or a call fails with \`SERVER_NOT_FOUND\` / \`NO_TOOLS\` / \`REAUTH_REQUIRED\` → [references/servers.md](references/servers.md)
`
}

function renderServerSection(
	name: string,
	declaration: SkillServerDeclaration | undefined,
): string {
	const command = declaration ? buildAddCommand(name, declaration) : undefined
	const notes = declaration ? serverNotes(name, declaration) : []
	const body = command
		? ['```bash', command, '```', ...notes.map((note) => `\n${note}`)].join(
				'\n',
			)
		: 'No stored `server.add` recipe. Ask the user for the MCP URL or stdio command, then register it with `mcpx server.add`.'

	return `### ${name}

${body}
`
}

function serverNotes(
	name: string,
	declaration: SkillServerDeclaration,
): string[] {
	if (declaration.transport === 'stdio') {
		const notes: string[] = []
		if (hasLocalPath(declaration))
			notes.push(
				'Stdio `command`/`args` may contain machine-local paths. If a path does not exist here, ask the user for the equivalent path on this machine.',
			)
		if (redactArgs(declaration.args ?? []).redacted)
			notes.push(
				'Credential-looking arguments were replaced with `<secret>` (and URL queries left out). Ask the user for the real values; never commit them.',
			)
		return notes
	}

	const notes: string[] = []
	if (declaration.url && committableUrl(declaration.url).stripped)
		notes.push(
			"The URL's query string was left out: it can carry credentials. Ask the user for the full URL.",
		)
	const envNames = bearerEnvNames(declaration)
	if (envNames.length > 0) {
		const listed = envNames.map((name) => `\`${name}\``).join(', ')
		notes.push(
			`This server reads ${listed} from the environment. If unset, ask the user to export ${envNames.length === 1 ? 'it' : 'them'} before retrying. Do not invent credentials.`,
		)
	}
	if (hasSecretBearer(declaration)) {
		notes.push(
			"This server requires a bearer token that was not stored as an environment reference. Ask the user for the token and set `bearer: 'env:NAME'` or a literal bearer value in the `server.add` input.",
		)
	}
	const pinned = pinnedAccount(declaration)
	const envAccounts = bearerEnvAccounts(declaration).map(([account]) => account)
	if (
		pinned &&
		(declaration.auth?.accounts?.length ?? 0) > 1 &&
		!envAccounts.includes(pinned)
	)
		notes.push(
			`Calls run as account \`${pinned}\` by default. Once its token is added (\`mcpx account.add\`), the user restores that default: \`mcpx account.select ${shellQuote(JSON.stringify({ server: name, account: pinned }))}\`.`,
		)
	return notes
}

/** `[account, ENV_NAME]` for every bearer Account read from the environment. */
function bearerEnvAccounts(
	declaration: SkillServerDeclaration,
): Array<[string, string]> {
	const sources = declaration.auth?.sources ?? {}
	const result: Array<[string, string]> = []
	for (const account of declaration.auth?.accounts ?? []) {
		const source = sources[account]
		if (source?.kind === 'env' && source.name)
			result.push([account, source.name])
	}
	// The pinned Account goes first: `server.add` pins a record's first.
	const pinned = pinnedAccount(declaration)
	return result.sort(([a], [b]) => Number(b === pinned) - Number(a === pinned))
}

function bearerEnvNames(declaration: SkillServerDeclaration): string[] {
	return bearerEnvAccounts(declaration).map(([, name]) => name)
}

function hasSecretBearer(declaration: SkillServerDeclaration): boolean {
	return Object.values(declaration.auth?.sources ?? {}).some(
		(source) => source.kind === 'stored',
	)
}

function hasLocalPath(declaration: SkillServerDeclaration): boolean {
	const values = [declaration.command, ...(declaration.args ?? [])].filter(
		(value): value is string => typeof value === 'string',
	)
	return values.some(
		(value) =>
			value.startsWith('/') ||
			value.startsWith('~/') ||
			value === '~' ||
			/^[A-Za-z]:[\\/]/.test(value),
	)
}

function shellQuote(value: string): string {
	if (value.length > 0 && /^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value
	return `'${value.replaceAll("'", "'\\''")}'`
}

function extractFrontmatter(content: string): string | undefined {
	const lines = content
		.replaceAll('\r\n', '\n')
		.replaceAll('\r', '\n')
		.split('\n')
	if (lines[0] !== '---') return undefined

	const closingIndex = lines.findIndex(
		(line, index) => index > 0 && line === '---',
	)
	if (closingIndex === -1) return undefined

	return lines.slice(1, closingIndex).join('\n')
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}
