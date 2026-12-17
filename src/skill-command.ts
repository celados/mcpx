import { domainError, inputError } from '@celados/argc'
import { cancel, isCancel, multiselect } from '@clack/prompts'

import type { RuntimeRegistrySnapshot } from './runtime-stores'

import {
	buildMcpxSkillMarkdown,
	readMcpxSkillServers,
	writeMcpxSkill,
} from './skill-template'

export type SkillCommandInput = {
	servers?: string
	show?: string
}

/** The Runtime's registry snapshot: declarations merged with cached schemas. */
export type RegistryView = Pick<RuntimeRegistrySnapshot, 'servers'>

export async function runSkillCommand(
	registry: RegistryView,
	cwd: string,
	input: SkillCommandInput,
): Promise<string> {
	const availableServers = Object.keys(registry.servers).sort()
	if (availableServers.length === 0) {
		throw domainError('NO_SERVERS', 'No MCP servers are registered.', {
			hint: `mcpx @server.add "{ server: '<name>', url: '<url>' }"`,
		})
	}

	if (input.show !== undefined) {
		if (input.servers !== undefined) {
			throw inputError(
				'CONFLICTING_INPUT',
				'show cannot be combined with servers.',
				{ hint: 'mcpx @skill-install --help' },
			)
		}
		const server = normalizeShownServer(input.show, availableServers)
		return buildMcpxSkillMarkdown([server], { projectLocal: false })
	}

	const selectedServers =
		input.servers === undefined
			? await promptForServers(
					availableServers,
					await readMcpxSkillServers(cwd),
				)
			: normalizeSelectedServers(input.servers, availableServers)

	const skillDir = await writeMcpxSkill({
		cwd,
		servers: selectedServers,
		declarations: registry.servers,
	})
	return `Wrote ${skillDir}\n`
}

async function promptForServers(
	availableServers: string[],
	selectedServers: string[],
): Promise<string[]> {
	const available = new Set(availableServers)
	const initialValues = selectedServers.filter((server) =>
		available.has(server),
	)
	const result = await multiselect({
		message: 'Select MCP servers for this project',
		options: availableServers.map((server) => ({
			value: server,
			label: server,
		})),
		initialValues,
		required: true,
	})

	if (isCancel(result)) {
		cancel('No mcpx-servers skill generated.')
		process.exit(1)
	}

	return result
}

function normalizeSelectedServers(
	value: string,
	availableServers: string[],
): string[] {
	const selected = value
		.split(',')
		.map((entry) => entry.trim())
		.filter(Boolean)

	if (selected.length === 0) {
		throw inputError('SERVER_REQUIRED', 'Select at least one MCP server.', {
			hint: `mcpx @skill-install "{ servers: '<server>,<server>' }"`,
		})
	}

	const available = new Set(availableServers)
	const unknown = selected.filter((server) => !available.has(server))
	if (unknown.length > 0) {
		throw inputError(
			'UNKNOWN_SERVER',
			`Unknown MCP server(s): ${unknown.join(', ')}`,
			{ servers: unknown, hint: 'mcpx @doc.toc commands.md' },
		)
	}

	return [...new Set(selected)].sort()
}

function normalizeShownServer(
	value: string,
	availableServers: string[],
): string {
	const server = value.trim()
	if (server.length === 0 || server.includes(',')) {
		throw inputError(
			'SERVER_REQUIRED',
			'Select exactly one MCP server for show.',
			{ hint: `mcpx @skill-install "{ show: '<server>' }"` },
		)
	}

	const available = new Set(availableServers)
	if (!available.has(server)) {
		throw inputError('UNKNOWN_SERVER', `Unknown MCP server: ${server}`, {
			servers: [server],
			hint: 'mcpx @doc.toc commands.md',
		})
	}
	return server
}
