import { describe, expect, it } from 'bun:test'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
	buildAddCommand,
	buildInstallReferenceMarkdown,
	buildMcpxSkillMarkdown,
	buildServersReferenceMarkdown,
	parseMcpxSkillServers,
	writeMcpxSkill,
} from '../src/skill-template'

describe('mcpx skill template', () => {
	it('writes a project-local mcpx skill with troubleshooting references', async () => {
		const cwd = await mkdtemp(join(tmpdir(), 'mcpx-skill-'))
		const skillDir = await writeMcpxSkill({
			cwd,
			servers: ['posthog', 'sentry'],
			declarations: {
				posthog: {
					url: 'https://mcp.posthog.com/mcp',
					auth: {
						kind: 'bearer',
						accounts: ['default'],
						sources: { default: { kind: 'env', name: 'POSTHOG_TOKEN' } },
					},
				},
				sentry: {
					url: 'https://mcp.sentry.dev/mcp',
					auth: { kind: 'oauth' },
				},
			},
		})
		const content = await readFile(join(skillDir, 'SKILL.md'), 'utf8')
		const install = await readFile(
			join(skillDir, 'references', 'install.md'),
			'utf8',
		)
		const servers = await readFile(
			join(skillDir, 'references', 'servers.md'),
			'utf8',
		)

		expect(skillDir).toBe(join(cwd, '.agents', 'skills', 'mcpx-servers'))
		expect(content).toContain('name: mcpx-servers')
		expect(content).toContain('servers: ["posthog", "sentry"]')
		expect(content).toContain(
			'description: "Use this project\'s approved MCP servers through mcpx: posthog, sentry. Trigger when inspecting or operating services backed by these servers."',
		)
		expect(content).toContain(`mcpx tool.list "{ server: 'posthog' }"`)
		expect(content).toContain(
			`mcpx tool.search "{ q: '<keywords>', server: ['posthog', 'sentry'] }"`,
		)
		expect(content).toContain(
			`mcpx tool.peek "{ server: 'posthog', tools: ['<tool>'] }"`,
		)
		expect(content).toContain("mcpx repl --code - <<'JS'")
		expect(content).toContain('await mcpx.posthog.<tool>(')
		expect(content).toContain('mcpx --help')
		// No pre-1.0 surface: tool commands, `@`-prefixed control commands, `_account`.
		expect(content).not.toMatch(
			/mcpx [a-z-]+\.<tool>|@server|@account|@skill|commands\.md|_account|_output/,
		)
		expect(content).toContain('## Troubleshooting')
		expect(content).toContain('references/install.md')
		expect(content).toContain('references/servers.md')
		expect(install).toBe(buildInstallReferenceMarkdown())
		expect(install).toContain(
			'https://raw.githubusercontent.com/celados/mcpx/main/install.sh',
		)
		expect(servers).toContain('mcpx server.list')
		expect(servers).toContain(`mcpx server.refresh "{ server: '<server>' }"`)
		expect(servers).not.toMatch(/@server|@account|commands\.md|--help|_account/)
		expect(servers).toContain(
			`mcpx server.add '{"server":"posthog","url":"https://mcp.posthog.com/mcp","bearer":"env:POSTHOG_TOKEN"}'`,
		)
		expect(servers).toContain(
			`mcpx server.add '{"server":"sentry","url":"https://mcp.sentry.dev/mcp"}'`,
		)
		expect(servers).toContain(`mcpx account.login "{ server: '<server>' }"`)
		expect(servers).not.toContain('@refresh')
	})

	it('builds temporary mcpx skill markdown without project-local wording', () => {
		const content = buildMcpxSkillMarkdown(['slack'], { projectLocal: false })

		expect(content).toContain('name: mcpx-servers')
		expect(content).toContain('servers: ["slack"]')
		expect(content).toContain('configured MCP servers')
		expect(content).not.toContain('project-approved MCP servers')
		expect(content).toContain(`mcpx tool.list "{ server: 'slack' }"`)
		expect(content).toContain(`server: 'slack' }"   # by name`)
		expect(content).not.toContain('posthog')
		expect(content).not.toContain('## Troubleshooting')
		expect(content).not.toContain('references/install.md')
	})

	it('redacts secret bearer values from generated add recipes', () => {
		const servers = buildServersReferenceMarkdown(['posthog'], {
			posthog: {
				url: 'https://mcp.posthog.com/mcp',
				auth: {
					kind: 'bearer',
					accounts: ['1', '2'],
					sources: { '1': { kind: 'stored' }, '2': { kind: 'stored' } },
					selection: { strategy: 'round-robin' },
				},
			},
		})

		expect(servers).toContain(
			`mcpx server.add '{"server":"posthog","url":"https://mcp.posthog.com/mcp"}'`,
		)
		expect(servers).not.toContain('sk-super-secret')
		expect(servers).not.toContain('posthog-secret-key')
		expect(servers).toContain(
			'This server requires a bearer token that was not stored as an environment reference.',
		)
	})

	it('omits stdio env values and flags machine-local paths', () => {
		const servers = buildServersReferenceMarkdown(['open-design'], {
			'open-design': {
				transport: 'stdio',
				command: 'node',
				args: ['/Users/dio/open-design/cli.js', 'mcp'],
				env: { OPEN_DESIGN_TOKEN: 'super-secret-env' },
			} as {
				transport: 'stdio'
				command: string
				args: string[]
				env: Record<string, string>
			},
		})

		expect(servers).toContain(
			`mcpx server.add '{"server":"open-design","transport":"stdio","command":"node","args":["/Users/dio/open-design/cli.js","mcp"]}'`,
		)
		expect(servers).toContain('machine-local paths')
		expect(servers).not.toContain('super-secret-env')
	})

	it('quotes unsafe shell characters in add recipes', () => {
		expect(
			buildAddCommand('docs', {
				transport: 'stdio',
				command: 'node',
				args: ["it's", 'a b'],
			}),
		).toBe(
			`mcpx server.add '{"server":"docs","transport":"stdio","command":"node","args":["it'\\''s","a b"]}'`,
		)
	})

	it('never commits URL queries or secret-looking stdio args (P1-9)', () => {
		const servers = buildServersReferenceMarkdown(['docs', 'tool'], {
			docs: { url: 'https://example.test/mcp?api_key=sk-live-123&y=2#frag' },
			tool: {
				transport: 'stdio',
				command: 'npx',
				args: [
					'server',
					'--api-key',
					'abc123',
					'--token=xyz',
					'GITHUB_TOKEN=ghp_abcdefghijklmnopqrstu',
					'sk-abcdefghijkl',
					'https://h.test/sse?secret=1',
					'--verbose',
				],
			},
		})
		expect(servers).toContain(
			`mcpx server.add '{"server":"docs","url":"https://example.test/mcp"}'`,
		)
		expect(servers).toContain("The URL's query string was left out")
		for (const secret of [
			'sk-live-123',
			'abc123',
			'xyz',
			'ghp_',
			'sk-abc',
			'secret=1',
		])
			expect(servers).not.toContain(secret)
		expect(servers).toContain(
			'"args":["server","--api-key","<secret>","--token=<secret>","GITHUB_TOKEN=<secret>","<secret>","https://h.test/sse","--verbose"]',
		)
		expect(servers).toContain('Credential-looking arguments were replaced')
	})

	it('keeps the pinned account the default when it is not first (P1-9)', () => {
		const declaration = {
			url: 'https://api.test/mcp',
			auth: {
				kind: 'bearer',
				accounts: ['alice', 'bob'],
				sources: {
					alice: { kind: 'env', name: 'ALICE_TOKEN' },
					bob: { kind: 'env', name: 'BOB_TOKEN' },
				},
				selection: { strategy: 'pinned', account: 'bob' },
			},
		}
		expect(buildAddCommand('api', declaration)).toBe(
			`mcpx server.add '{"server":"api","url":"https://api.test/mcp","bearer":{"bob":"env:BOB_TOKEN","alice":"env:ALICE_TOKEN"}}'`,
		)
		// The pinned account's token is stored: say how to restore the default.
		const stored = buildServersReferenceMarkdown(['api'], {
			api: {
				...declaration,
				auth: {
					...declaration.auth,
					sources: {
						alice: { kind: 'env', name: 'ALICE_TOKEN' },
						bob: { kind: 'stored' },
					},
				},
			},
		})
		expect(stored).toContain(
			`mcpx account.select '{"server":"api","account":"bob"}'`,
		)
	})

	it('treats reauth-required as must-sign-in whatever the tool count (P1-9)', () => {
		const servers = buildServersReferenceMarkdown(['x'])
		expect(servers).toContain(
			'**Must sign in** — `status: reauth-required`, whatever its tool count',
		)
		expect(servers).not.toContain('`tools: 0` with `status: reauth-required`')
	})

	it('uses the REPL key the full catalog assigns (P1-9)', () => {
		// `my-api` and `my_api` collide: the catalog gives `my-api` the `_2` key.
		const content = buildMcpxSkillMarkdown(['my-api'], {
			jsNames: new Map([
				['my-api', 'my_api_2'],
				['my_api', 'my_api'],
			]),
		})
		expect(content).toContain('await mcpx.my_api_2.<tool>(')
	})

	it('falls back when a selected server has no declaration', () => {
		const servers = buildServersReferenceMarkdown(['custom'])
		expect(servers).toContain('### custom')
		expect(servers).toContain('No stored `server.add` recipe')
	})

	it('parses selected servers from existing skill frontmatter', () => {
		expect(
			parseMcpxSkillServers(`---
name: mcpx
servers: [posthog, sentry]
description: Example
---

# MCPX
`),
		).toEqual(['posthog', 'sentry'])
		expect(
			parseMcpxSkillServers(`---
name: "mcpx"
servers:
  - posthog
  - sentry
description: "Example: valid YAML"
---

# MCPX
`),
		).toEqual(['posthog', 'sentry'])
		expect(
			parseMcpxSkillServers(`---
name: "mcpx"
servers: ["posthog", 1, "", "sentry"]
description: "Example: mixed YAML"
---

# MCPX
`),
		).toEqual(['posthog', 'sentry'])
		expect(
			parseMcpxSkillServers(`---
name: mcpx
servers: [posthog]
description: Invalid YAML: because this unquoted scalar contains a mapping
---

# MCPX
`),
		).toEqual([])
	})
})
