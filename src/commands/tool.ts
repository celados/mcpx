import { group, inputError, type RuntimeIO } from '@celados/argc'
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
import {
	exampleInput,
	OPAQUE_EXAMPLE,
	requiresInput,
	schemaToTypeScript,
} from '../json-schema'
import {
	fetchRegistry,
	refreshFailureError,
	refreshSchemas,
	type RefreshFailure,
} from '../runtime-access'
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
				warnStale(io, server)
				const total = server.tools.length
				const page = server.tools.slice(
					input.offset,
					input.offset + input.limit,
				)
				const quoted = `server: '${server.name}'`
				const end = input.offset + page.length
				const limit = input.limit === LIST_PAGE ? '' : `, limit: ${input.limit}`
				if (page.length && end < total)
					io.notice(
						`Showing ${input.offset + 1}-${end} of ${total}. Narrow down: mcpx tool.search "{ ${quoted}, q: '<keywords>' }"; next page: mcpx tool.list "{ ${quoted}, offset: ${end}${limit} }"`,
					)
				if (!page.length && input.offset)
					io.notice(
						`Offset ${input.offset} is past the last of ${total} tools; first page: mcpx tool.list "{ ${quoted}${limit} }"`,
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
						? {
								showing: page.length ? `${input.offset + 1}-${end}` : 'none',
							}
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
				if (!names.length)
					throw inputError('TOOLS_REQUIRED', 'Name at least one tool.', {
						hint: `mcpx tool.list "{ server: '${input.server.trim()}' }"`,
					})
				let catalog = buildCatalog(await fetchRegistry(io.signal))
				let server = serverOf(catalog, input.server)
				let failure: RefreshFailure | undefined
				// The cache is a hint (ADR 0011): ask the server before calling a tool unknown.
				if (names.some((name) => !findTool(server, name))) {
					const refreshed = await refreshSchemas([server.name], {
						signal: io.signal,
					})
					catalog = buildCatalog(refreshed.registry)
					server = serverOf(catalog, server.name)
					failure = refreshed.failed.get(server.name)
				}
				const found = names
					.map((name) => findTool(server, name))
					.filter((tool): tool is CatalogTool => !!tool)
				const missing = names.filter((name) => !findTool(server, name))
				// A server that could not be asked has no verdict on a tool.
				if (!found.length) {
					if (failure) throw refreshFailureError(failure)
					if (!server.tools.length) throw noToolsError(server)
					throw unknownTool(server, missing[0]!)
				}
				if (failure && missing.length)
					io.warn(
						`${server.name} could not be refreshed (${failure.status}: ${failure.message}); not in its cached tools: ${missing.join(', ')}.`,
					)
				else for (const name of missing) warnMissing(io, server, name)
				const peek = peekText(server, [...new Set(found)])
				if (peek.clipped)
					io.notice(
						`Long descriptions are cut at ${DESCRIPTION_MAX[peek.mode]} characters; the types are complete.${peek.mode === 'batch' ? ' Peek one tool for longer descriptions.' : ''}`,
					)
				if (peek.omitted.length)
					io.notice(
						`Output budget (${PEEK_BUDGET / 1024} KB) reached; peek the rest: ${peek.omitted
							.map(
								(tool) =>
									`mcpx tool.peek "{ server: '${server.name}', tools: ['${tool.name}'] }"`,
							)
							.join('; ')}`,
					)
				return peek.text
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

/** Cached tools of a server whose last listing failed may be out of date. */
function warnStale(io: RuntimeIO, server: CatalogServer) {
	if (server.status === 'ok') return
	const error = noToolsError(server) as Error & { body?: { hint?: string } }
	io.warn(
		`${server.name} is ${server.status}${server.statusMessage ? ` (${server.statusMessage})` : ''}; these cached tools may be stale. ${error.body?.hint ?? ''}`.trim(),
	)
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

/** Longest description `tool.peek` prints, per tool and per field. */
const DESCRIPTION_MAX = { single: 4000, batch: 400 } as const
/** A batch peek stops adding tools past this many bytes. */
const PEEK_BUDGET = 16 * 1024

/** Words a `declare function` cannot be named (the REPL path still can). */
const RESERVED_WORDS = new Set(
	(
		'arguments await break case catch class const continue debugger default ' +
		'delete do else enum eval export extends false finally for function if ' +
		'implements import in instanceof interface let new null package private ' +
		'protected public return static super switch this throw true try typeof ' +
		'var void while with yield'
	).split(' '),
)

function clipText(
	text: string,
	max: number,
): { text: string; clipped: boolean } {
	return text.length > max
		? { text: `${text.slice(0, max - 1)}…`, clipped: true }
		: { text, clipped: false }
}

type Peek = {
	text: string
	mode: keyof typeof DESCRIPTION_MAX
	clipped: boolean
	/** Tools left out to stay within `PEEK_BUDGET`. */
	omitted: CatalogTool[]
}

function peekText(server: CatalogServer, tools: CatalogTool[]): Peek {
	const mode = tools.length === 1 ? 'single' : 'batch'
	const max = DESCRIPTION_MAX[mode]
	const header = [
		`// mcpx.${server.jsName} — ${server.description ?? server.name} (${tools.length} of ${server.tools.length} tools)`,
		'/** Per-call options: `account` runs this one call as that account; `raw` returns the MCP result untouched. */',
		'type CallOptions = { account?: string; raw?: boolean }',
	].join('\n')
	let clipped = false
	let bytes = Buffer.byteLength(header)
	const blocks: string[] = []
	const omitted: CatalogTool[] = []
	for (const tool of tools) {
		if (omitted.length) {
			omitted.push(tool)
			continue
		}
		const block = peekBlock(server, tool, max)
		const size = Buffer.byteLength(block.text) + 2
		if (blocks.length && bytes + size > PEEK_BUDGET) {
			omitted.push(tool)
			continue
		}
		bytes += size
		clipped ||= block.clipped
		blocks.push(block.text)
	}
	return {
		text: `${[header, ...blocks].join('\n\n')}\n`,
		mode,
		clipped,
		omitted,
	}
}

function peekBlock(
	server: CatalogServer,
	tool: CatalogTool,
	max: number,
): { text: string; clipped: boolean } {
	const description = clipText(tool.description?.trim() ?? '', max)
	const reserved = RESERVED_WORDS.has(tool.jsName)
	const indent = reserved ? '\t' : ''
	const doc = [
		...(tool.title ? [tool.title, ''] : []),
		...(description.text ? description.text.split('\n') : []),
		`@effect ${EFFECT_NOTE[tool.effect]}`,
		...(tool.jsName === tool.name ? [] : [`@mcp ${tool.name}`]),
	].map((line) => `${indent} * ${line.replaceAll('*/', '*\\/')}`.trimEnd())
	const optional = requiresInput(tool.inputSchema) ? '' : '?'
	const { type, clipped } = schemaToTypeScript(tool.inputSchema, {
		indent,
		descriptionMax: max,
	})
	const example = exampleInput(tool.inputSchema)
	const params = `(input${optional}: ${type}, opts?: CallOptions): Promise<unknown>`
	// `declare function delete(…)` is not TypeScript; a reserved name is
	// declared as the member of the server module it is in the REPL.
	const declaration = reserved
		? [
				`interface mcpx_${server.jsName} {`,
				`${indent}/**`,
				...doc,
				`${indent} */`,
				`${indent}${tool.jsName}${params}`,
				'}',
			]
		: ['/**', ...doc, ' */', `declare function ${tool.jsName}${params}`]
	return {
		text: [
			...declaration,
			`// await ${jsPath(tool)}(${example ?? ''})${example === OPAQUE_EXAMPLE ? ' — fill in from the input type' : ''}`,
		].join('\n'),
		clipped: clipped || description.clipped,
	}
}
