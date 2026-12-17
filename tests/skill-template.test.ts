import { describe, expect, it } from 'bun:test'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
	buildAddCommand,
	buildInstallReferenceMarkdown,
	buildMcpxSkillMarkdown,
	buildServersDocRef,
	buildServersReferenceMarkdown,
	parseMcpxSkillServers,
	writeMcpxSkill,
} from '../src/skill-template'

describe('mcpx skill template', () => {
	it('builds @doc.peek addresses for selected servers', () => {
		expect(buildServersDocRef(['posthog'])).toBe('commands.md::posthog')
		expect(buildServersDocRef(['posthog', 'sentry'])).toBe(
			'commands.md::{posthog,sentry}',
		)
		expect(buildServersDocRef(['cf-docs', 'sentry'])).toBe(
			'commands.md::{cf-docs,sentry}',
		)
		expect(() => buildServersDocRef([])).toThrow()
	})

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
		expect(content).toContain("mcpx @doc.peek 'commands.md::{posthog,sentry}'")
		expect(content).toContain('mcpx posthog.<tool> --help')
		expect(content).toContain(
			"`mcpx @doc.peek 'commands.md::{posthog.<tool-a>,posthog.<tool-b>}'`",
		)
		expect(content).toContain("mcpx <server>.<tool> '<object>'")
		expect(content).toContain('mcpx <server>.<tool> @payload.yaml')
		expect(content).toContain("mcpx <server>.<tool> - <<'EOF'")
		expect(content).toContain('mcpx @doc.peek notifications.md')
		expect(content).toContain('mcpx --help')
		expect(content).not.toMatch(/@schema|@search|mcpx @skill\b(?!-)/)
		expect(content).toContain('## Troubleshooting')
		expect(content).toContain('references/install.md')
		expect(content).toContain('references/servers.md')
		expect(install).toBe(buildInstallReferenceMarkdown())
		expect(install).toContain(
			'https://raw.githubusercontent.com/celados/mcpx/main/install.sh',
		)
		expect(servers).toContain('mcpx @doc.toc commands.md')
		expect(servers).toContain('mcpx <server> --help')
		expect(servers).not.toMatch(/@schema|@search/)
		expect(servers).toContain(
			`mcpx @server.add '{"server":"posthog","url":"https://mcp.posthog.com/mcp","bearer":"env:POSTHOG_TOKEN"}'`,
		)
		expect(servers).toContain(
			`mcpx @server.add '{"server":"sentry","url":"https://mcp.sentry.dev/mcp"}'`,
		)
		expect(servers).toContain(`mcpx @account.login "{ server: '<server>' }"`)
		expect(servers).not.toContain('@refresh')
	})

	it('builds temporary mcpx skill markdown without project-local wording', () => {
		const content = buildMcpxSkillMarkdown(['slack'], { projectLocal: false })

		expect(content).toContain('name: mcpx-servers')
		expect(content).toContain('servers: ["slack"]')
		expect(content).toContain('configured MCP servers')
		expect(content).not.toContain('project-approved MCP servers')
		expect(content).toContain("mcpx @doc.peek 'commands.md::slack'")
		expect(content).toContain('mcpx slack.<tool> --help')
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
			`mcpx @server.add '{"server":"posthog","url":"https://mcp.posthog.com/mcp"}'`,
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
			`mcpx @server.add '{"server":"open-design","transport":"stdio","command":"node","args":["/Users/dio/open-design/cli.js","mcp"]}'`,
		)
		expect(servers).toContain('machine-local paths')
		expect(servers).not.toContain('super-secret-env')
	})

	it('quotes unsafe shell characters in add recipes', () => {
		expect(
			buildAddCommand('docs', {
				url: 'https://example.test/mcp?x=1&y=2',
			}),
		).toBe(
			`mcpx @server.add '{"server":"docs","url":"https://example.test/mcp?x=1&y=2"}'`,
		)
	})

	it('falls back when a selected server has no declaration', () => {
		const servers = buildServersReferenceMarkdown(['custom'])
		expect(servers).toContain('### custom')
		expect(servers).toContain('No stored `@server.add` recipe')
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
