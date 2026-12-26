import { defineArgc } from '@celados/argc'
import { createRepl } from '@celados/argc-repl'

import packageJson from '../package.json' with { type: 'json' }

// The whole mcpx CLI in one declaration. Agents find tools with `server.list`
// and `tool.*`, then call them as functions in the stateless REPL. Every
// group and REPL module loads lazily: `--help` and `@doc.*` start no daemon.
export default defineArgc({
	name: 'mcpx',
	version: packageJson.version,
	description:
		"The user's MCP servers as a typed JavaScript REPL, backed by the mcpxd connection pool",
	summary: `Every MCP server the user registered is \`mcpx.<server>\` in the REPL; each tool is an async function \`mcpx.<server>.<tool>(input?, opts?)\` (\`-\` in names reads as \`_\`).

1. Find: \`mcpx server.list\`, \`mcpx tool.list "{ server: 'sentry' }"\` or \`mcpx tool.search "{ q: 'list issues' }"\`.
2. Read the signature: \`mcpx tool.peek "{ server: 'sentry', tools: ['search_issues'] }"\`.
3. Call; the last expression is the output:

\`\`\`sh
mcpx repl --code - <<'JS'
const issues = await mcpx.sentry.search_issues({ query: 'is:unresolved' })
await mcpx.fs.writeJson('issues.json', issues)
{ count: issues.length }
JS
\`\`\`

Results are data (JSON parsed, media saved as \`{ kind: 'file', path }\`); \`opts\`: \`{ account }\` for one call, \`{ raw: true }\` for the MCP result. A program that works prints only its result; \`$mcpx.effects\` lists writes and unannotated tools when it failed or one did not apply. Never resend an \`unknown\` one before re-reading remote state. Registration and sign-in (\`server.add\`, \`account.*\`) are the user's: stop and ask. Guide: \`mcpx @doc.peek guide.md\`.`,
	docs: ['./docs/*.md'],
	commands: {
		repl: createRepl({
			sessions: false,
			host: () => import('./repl/host.ts'),
			modules: {
				fs: () => import('./repl/fs.ts'),
			},
			dynamicModules: () =>
				import('./repl/servers.ts').then((servers) => servers.mountServers()),
		}),
		server: () => import('./commands/server.ts'),
		tool: () => import('./commands/tool.ts'),
		account: () => import('./commands/account.ts'),
		daemon: () => import('./commands/daemon.ts'),
		skill: () => import('./commands/skill.ts'),
	},
})
