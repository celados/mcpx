import { YAML } from 'bun'
import fs from 'node:fs/promises'
import path from 'node:path'

import { toJsName } from './names'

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
}

type SkillMarkdownOptions = {
	projectLocal?: boolean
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
const issues = await mcpx.${toJs(first)}.<tool>({ /* input */ })
await mcpx.fs.writeJson('issues.json', issues)
{ count: issues.length }
JS
\`\`\`

- A result is data: \`structuredContent\`, parsed JSON text, plain text, or \`{ kind: 'file', path }\` for saved media.
- \`opts\`: \`{ account: '<name>' }\` runs one call as that account; \`{ raw: true }\` returns the MCP result untouched.
- Input is checked against the tool's schema before the call; an \`INVALID_ARGUMENTS\` error names the \`tool.peek\` to read.
- \`$mcpx.effects\` lists every write and unannotated call; never resend an \`unknown\` one before re-reading remote state.
- \`mcpx.fs\` reads and writes files inside the working directory (\`mcpx @doc.peek fs.d.ts\`).

Do not hand-edit MCP configuration in this project. Servers live in the user's global mcpx registry; registration and accounts (\`server.*\`, \`account.*\`) are the user's. Start at \`mcpx --help\` for anything else.
${troubleshooting}`
}

/** A server's REPL module key as `tool.peek` prints it (no collision check). */
function toJs(server: string): string {
	return toJsName(server, 'server')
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
		if (declaration.args?.length) input.args = declaration.args
		return `mcpx server.add ${shellQuote(JSON.stringify(input))}`
	}

	if (!declaration.url) return undefined
	const input: Record<string, unknown> = { server: name, url: declaration.url }
	// Only env:NAME is safe to commit. Literal/stored bearer values stay in the
	// credential store and are surfaced as a "ask the user" note instead.
	const bearer = bearerEnvAccounts(declaration)
	if (bearer.length === 1) {
		input.bearer = `env:${bearer[0]![1]}`
		if (bearer[0]![0] !== 'default') input.account = bearer[0]![0]
	} else if (bearer.length > 1) {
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
server is in one of three states:

- **Not registered** — absent from \`server.list\`. Register it below.
- **Registered, no tools** — \`tools: 0\` with \`status: reauth-required\` or
  \`unreachable\`. Do not re-add it: see [Authenticate](#authenticate), or retry
  the listing with \`mcpx server.refresh "{ server: '<server>' }"\`.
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
			buildMcpxSkillMarkdown(input.servers),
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
	const notes = declaration ? serverNotes(declaration) : []
	const body = command
		? ['```bash', command, '```', ...notes.map((note) => `\n${note}`)].join(
				'\n',
			)
		: 'No stored `server.add` recipe. Ask the user for the MCP URL or stdio command, then register it with `mcpx server.add`.'

	return `### ${name}

${body}
`
}

function serverNotes(declaration: SkillServerDeclaration): string[] {
	if (declaration.transport === 'stdio') {
		if (!hasLocalPath(declaration)) return []
		return [
			'Stdio `command`/`args` may contain machine-local paths. If a path does not exist here, ask the user for the equivalent path on this machine.',
		]
	}

	const notes: string[] = []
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
	return result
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
