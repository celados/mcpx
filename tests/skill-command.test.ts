import { describe, expect, it } from 'bun:test'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { RegistryView } from '../src/skill-command'

import { runSkillCommand } from '../src/skill-command'

function fixtureService(): RegistryView {
	return {
		servers: {
			slack: {
				transport: 'stdio',
				command: 'slack-mcp',
				tools: [],
			},
			posthog: {
				url: 'https://mcp.posthog.com/mcp',
				auth: {
					kind: 'bearer',
					accounts: ['default'],
					sources: { default: { kind: 'env', name: 'POSTHOG_TOKEN' } },
					selection: { strategy: 'pinned', account: 'default' },
				},
				tools: [],
			},
		},
	}
}

describe('mcpx skill command', () => {
	it('prints a temporary server skill without writing project files', async () => {
		const cwd = await mkdtemp(join(tmpdir(), 'mcpx-skill-show-'))
		const output = await runSkillCommand(fixtureService(), cwd, {
			show: 'slack',
		})

		expect(output).toContain('name: mcpx-servers')
		expect(output).toContain('servers: ["slack"]')
		expect(output).toContain('configured MCP servers')
		expect(output).toContain("mcpx @doc.peek 'commands.md::slack'")
		await expect(
			readFile(
				join(cwd, '.agents', 'skills', 'mcpx-servers', 'SKILL.md'),
				'utf8',
			),
		).rejects.toThrow()
	})

	it('writes project skill references from registry declarations', async () => {
		const cwd = await mkdtemp(join(tmpdir(), 'mcpx-skill-write-'))
		const output = await runSkillCommand(fixtureService(), cwd, {
			servers: 'posthog,slack',
		})

		const skillDir = join(cwd, '.agents', 'skills', 'mcpx-servers')
		expect(output).toContain(`Wrote ${skillDir}`)
		const skill = await readFile(join(skillDir, 'SKILL.md'), 'utf8')
		const servers = await readFile(
			join(skillDir, 'references', 'servers.md'),
			'utf8',
		)
		expect(skill).toContain('## Troubleshooting')
		expect(servers).toContain(
			`mcpx @server.add '{"server":"posthog","url":"https://mcp.posthog.com/mcp","bearer":"env:POSTHOG_TOKEN"}'`,
		)
		expect(servers).toContain(
			`mcpx @server.add '{"server":"slack","transport":"stdio","command":"slack-mcp"}'`,
		)
		expect(servers).not.toContain('xoxb-secret')
	})

	it('rejects mixing temporary show and project skill generation', async () => {
		const cwd = await mkdtemp(join(tmpdir(), 'mcpx-skill-show-'))

		await expect(
			runSkillCommand(fixtureService(), cwd, {
				servers: 'slack',
				show: 'slack',
			}),
		).rejects.toMatchObject({
			body: { code: 'CONFLICTING_INPUT', hint: 'mcpx @skill-install --help' },
		})
	})

	it('names an unknown server with a code and a discovery hint', async () => {
		const cwd = await mkdtemp(join(tmpdir(), 'mcpx-skill-show-'))

		await expect(
			runSkillCommand(fixtureService(), cwd, { show: 'nope' }),
		).rejects.toMatchObject({
			body: {
				code: 'UNKNOWN_SERVER',
				servers: ['nope'],
				hint: 'mcpx @doc.toc commands.md',
			},
		})
	})
})
