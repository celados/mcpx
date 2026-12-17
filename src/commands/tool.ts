import { group, type RuntimeIO } from '@celados/argc'
import * as v from 'valibot'

import {
	buildCatalog,
	findTool,
	jsPath,
	noToolsError,
	serverNotFound,
	toolLine,
	unknownTool,
	type Catalog,
	type CatalogServer,
	type CatalogTool,
} from '../catalog'
import { exampleInput, requiresInput, schemaToTypeScript } from '../json-schema'
import { fetchRegistry, refreshSchemas } from '../runtime-access'
import { compileSearchQuery, matchesQuery } from '../search-query'
import { asList, base, serverField, serverListField } from './base'

const LIST_PAGE = 30

export default group(
	{ description: 'Find MCP tools and read their call signatures.' },
	{
		list: base.command(
			{
				description:
					'List the tools of one server: name, effect and summary, paged when long.',
				examples: [`mcpx tool.list "{ server: 'sentry' }"`],
				input: v.object({
					server: serverField,
					limit: v.optional(
						v.pipe(
							v.number(),
							v.integer(),
							v.minValue(1),
							v.maxValue(500),
							v.description('Tools per page'),
						),
						LIST_PAGE,
					),
					offset: v.optional(
						v.pipe(
							v.number(),
							v.integer(),
							v.minValue(0),
							v.description('Tools to skip'),
						),
						0,
					),
				}),
			},
			async ({ input, io }) => {
				const server = serverWithTools(
					buildCatalog(await fetchRegistry(io.signal)),
					input.server,
				)
				const total = server.tools.length
				const page = server.tools.slice(
					input.offset,
					input.offset + input.limit,
				)
				const quoted = `server: '${server.name}'`
				const end = input.offset + page.length
				if (end < total)
					io.notice(
						`Showing ${input.offset + 1}-${end} of ${total}. Narrow down: mcpx tool.search "{ ${quoted}, q: '<keywords>' }"; next page: mcpx tool.list "{ ${quoted}, offset: ${end} }"`,
					)
				if (page.length)
					io.notice(
						`Signature and call: mcpx tool.peek "{ ${quoted}, tools: ['${page[0]!.name}'] }"`,
					)
				return {
					server: server.name,
					...(server.jsName === server.name ? {} : { jsName: server.jsName }),
					total,
					...(input.offset || end < total
						? { showing: `${page.length ? input.offset + 1 : 0}-${end}` }
						: {}),
					tools: page.map((tool) => toolLine(tool)),
				}
			},
		),

		search: base.command(
			{
				description:
					'Search tools across servers by name, title, description and input field names.',
				examples: [
					`mcpx tool.search "{ q: 'list issues' }"`,
					`mcpx tool.search "{ q: 'deploy|release', server: ['vercel', 'cloudflare'] }"`,
				],
				input: v.object({
					q: v.pipe(
						v.string(),
						v.description(
							"Space-separated AND keywords (camelCase/snake_case normalized) or a smart-case regex ('issue|event', '/^get/i')",
						),
					),
					server: v.optional(
						v.pipe(serverListField, v.description('Limit to these servers')),
					),
					limit: v.optional(
						v.pipe(
							v.number(),
							v.integer(),
							v.minValue(1),
							v.maxValue(100),
							v.description('Maximum matches'),
						),
						15,
					),
				}),
			},
			async ({ input, io }) => {
				const query = compileSearchQuery(input.q)
				const catalog = buildCatalog(await fetchRegistry(io.signal))
				const servers =
					input.server === undefined
						? catalog.servers
						: asList(input.server).map((name) => {
								const server = catalog.server(name)
								if (!server) throw serverNotFound(catalog, name)
								return server
							})
				const ranked = servers
					.flatMap((server) => server.tools)
					.map((tool) => ({ tool, score: score(tool, query) }))
					.filter((hit) => hit.score > 0)
					.sort(
						(a, b) =>
							b.score - a.score ||
							a.tool.server.localeCompare(b.tool.server) ||
							a.tool.name.localeCompare(b.tool.name),
					)
				const shown = ranked.slice(0, input.limit)
				const empty = servers.filter((server) => !server.tools.length)
				if (empty.length)
					io.notice(
						`Not searched (no cached tools): ${empty.map((s) => `${s.name} (${s.status})`).join(', ')}. See: mcpx server.list`,
					)
				if (shown.length) {
					const first = shown[0]!.tool
					io.notice(
						`Signature and call: mcpx tool.peek "{ server: '${first.server}', tools: ['${first.name}'] }"`,
					)
				} else
					io.notice(
						'No match. Try fewer or other keywords, a regex, or browse: mcpx tool.list "{ server: \'<server>\' }"',
					)
				return {
					matches: shown.map(({ tool }) => toolLine(tool, true)),
					...(ranked.length > shown.length ? { total: ranked.length } : {}),
				}
			},
		),

		peek: base.command(
			{
				description:
					'Print TypeScript call signatures of tools: input fields, effect, description and the REPL call.',
				examples: [
					`mcpx tool.peek "{ server: 'sentry', tools: ['search_issues', 'get_issue_details'] }"`,
				],
				input: v.object({
					server: serverField,
					tools: v.pipe(
						serverListField,
						v.description('Tool names (MCP or JS)'),
					),
				}),
			},
			async ({ input, io }) => {
				const names = asList(input.tools)
				let catalog = buildCatalog(await fetchRegistry(io.signal))
				let server = serverOf(catalog, input.server)
				// The cache is a hint (ADR 0011): ask the server before calling a tool unknown.
				if (names.some((name) => !findTool(server, name))) {
					catalog = buildCatalog(
						await refreshSchemas([server.name], { signal: io.signal }),
					)
					server = serverOf(catalog, server.name)
				}
				const found = names
					.map((name) => findTool(server, name))
					.filter((tool): tool is CatalogTool => !!tool)
				const missing = names.filter((name) => !findTool(server, name))
				if (!found.length) {
					if (!server.tools.length) throw noToolsError(server)
					throw unknownTool(server, missing[0]!)
				}
				for (const name of missing) warnMissing(io, server, name)
				return peekText(server, [...new Set(found)])
			},
		),
	},
)

function serverOf(catalog: Catalog, name: string): CatalogServer {
	const server = catalog.server(name)
	if (!server) throw serverNotFound(catalog, name)
	return server
}

function serverWithTools(catalog: Catalog, name: string): CatalogServer {
	const server = serverOf(catalog, name)
	if (!server.tools.length && server.status !== 'ok') throw noToolsError(server)
	return server
}

function warnMissing(io: RuntimeIO, server: CatalogServer, name: string) {
	const error = unknownTool(server, name) as Error & {
		body?: { did_you_mean?: string }
	}
	const near = error.body?.did_you_mean
	io.warn(
		`${server.name} has no tool "${name}"${near ? ` (did you mean ${near}?)` : ''}.`,
	)
}

/**
 * Name hits rank above title, title above description, description above
 * input field names. Keywords match across the fields (each must appear in
 * one); a regex matches within one field.
 */
function score(
	tool: CatalogTool,
	query: ReturnType<typeof compileSearchQuery>,
): number {
	const tiers = [
		[tool.name, tool.jsName, `${tool.server} ${tool.name}`],
		[tool.title ?? ''],
		[tool.description ?? ''],
		Object.keys(
			(tool.inputSchema?.properties as Record<string, unknown> | undefined) ??
				{},
		),
	]
	let text = ''
	for (const [index, fields] of tiers.entries()) {
		const hit =
			query.mode === 'regex'
				? fields.some((field) => field && matchesQuery(query, field))
				: matchesQuery(query, (text = `${text} ${fields.join(' ')}`))
		if (hit) return tiers.length - index
	}
	return 0
}

const EFFECT_NOTE: Record<CatalogTool['effect'], string> = {
	read: 'read',
	write: 'write',
	unknown: 'unknown — no readOnlyHint; journaled as a write in $mcpx.effects',
}

function peekText(server: CatalogServer, tools: CatalogTool[]): string {
	const header = [
		`// mcpx.${server.jsName} — ${server.description ?? server.name} (${tools.length} of ${server.tools.length} tools)`,
		'/** Per-call options: `account` runs this one call as that account; `raw` returns the MCP result untouched. */',
		'type CallOptions = { account?: string; raw?: boolean }',
	]
	const blocks = tools.map((tool) => {
		const doc = [
			...(tool.title ? [tool.title, ''] : []),
			...(tool.description?.trim().split('\n') ?? []),
			`@effect ${EFFECT_NOTE[tool.effect]}`,
			...(tool.jsName === tool.name ? [] : [`@mcp ${tool.name}`]),
		].map((line) => ` * ${line.replaceAll('*/', '*\\/')}`.trimEnd())
		const optional = requiresInput(tool.inputSchema) ? '' : '?'
		const type = schemaToTypeScript(tool.inputSchema)
		const example = exampleInput(tool.inputSchema)
		return [
			'/**',
			...doc,
			' */',
			`declare function ${tool.jsName}(input${optional}: ${type}, opts?: CallOptions): Promise<unknown>`,
			`// await ${jsPath(tool)}(${example ?? ''})`,
		].join('\n')
	})
	return `${[header.join('\n'), ...blocks].join('\n\n')}\n`
}
