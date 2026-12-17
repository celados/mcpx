import { domainError, group, inputError } from '@celados/argc'
import { cancel, isCancel, multiselect } from '@clack/prompts'
import * as v from 'valibot'

import { buildCatalog, type RegistryView } from '../catalog'
import { cancelled, fetchRegistry } from '../runtime-access'
import {
	buildMcpxSkillMarkdown,
	readMcpxSkillServers,
	writeMcpxSkill,
} from '../skill-template'
import { asList, base, serverListField } from './base'

export default group(
	{
		description: 'Project-local agent skills for the MCP servers of the user.',
		visibility: 'fold',
	},
	{
		install: base.command(
			{
				description:
					'Write .agents/skills/mcpx-servers/ for the approved servers of a project, or print a one-server skill with { show }.',
				examples: [
					`mcpx skill.install "{ servers: ['posthog', 'sentry'] }"`,
					`mcpx skill.install "{ show: 'sentry' }"`,
				],
				input: v.object({
					servers: v.optional(
						v.pipe(
							serverListField,
							v.description(
								'Servers the project approves; omit to pick (TTY only)',
							),
						),
					),
					show: v.optional(
						v.pipe(
							v.string(),
							v.description(
								'Print a temporary skill for one server without writing files',
							),
						),
					),
				}),
			},
			async ({ input, io }) => {
				const registry = await fetchRegistry(io.signal)
				return installSkill(registry, process.cwd(), input)
			},
		),
	},
)

export async function installSkill(
	registry: RegistryView,
	cwd: string,
	input: { servers?: string | string[]; show?: string },
): Promise<string> {
	const available = Object.keys(registry.servers).sort()
	// The REPL keys `tool.peek` prints, collisions resolved across every server.
	const jsNames = new Map(
		buildCatalog(registry).servers.map((server) => [
			server.name,
			server.jsName,
		]),
	)
	if (!available.length)
		throw domainError('NO_SERVERS', 'No MCP servers are registered.', {
			hint: `mcpx server.add "{ server: '<name>', url: '<url>' }"`,
		})
	if (input.show !== undefined) {
		if (input.servers !== undefined)
			throw inputError(
				'CONFLICTING_INPUT',
				'show cannot be combined with servers.',
				{
					hint: 'mcpx skill.install --help',
				},
			)
		return buildMcpxSkillMarkdown(known([input.show.trim()], available), {
			projectLocal: false,
			jsNames,
		})
	}
	const servers =
		input.servers === undefined
			? await promptForServers(available, await readMcpxSkillServers(cwd))
			: known(asList(input.servers), available)
	const dir = await writeMcpxSkill({
		cwd,
		servers,
		declarations: registry.servers,
		jsNames,
	})
	return `Wrote ${dir}\n`
}

function known(selected: string[], available: string[]): string[] {
	if (!selected.length || selected.some((name) => !name))
		throw inputError('SERVER_REQUIRED', 'Select at least one MCP server.', {
			hint: `mcpx skill.install "{ servers: ['<server>'] }"`,
		})
	const unknown = selected.filter((name) => !available.includes(name))
	if (unknown.length)
		throw inputError(
			'SERVER_NOT_FOUND',
			`Unknown MCP server(s): ${unknown.join(', ')}`,
			{ servers: unknown, hint: 'mcpx server.list' },
		)
	return [...new Set(selected)].sort()
}

async function promptForServers(
	available: string[],
	current: string[],
): Promise<string[]> {
	if (!process.stdin.isTTY)
		throw inputError(
			'SERVER_REQUIRED',
			'skill.install needs servers when not running in an interactive terminal.',
			{ hint: `mcpx skill.install "{ servers: ['<server>'] }"` },
		)
	const result = await multiselect({
		message: 'Select MCP servers for this project',
		options: available.map((server) => ({ value: server, label: server })),
		initialValues: current.filter((server) => available.includes(server)),
		required: true,
	})
	if (isCancel(result)) {
		cancel('No mcpx-servers skill generated.')
		throw cancelled('No mcpx-servers skill generated.')
	}
	return result
}
