// A tool's MCP input schema, read two ways: `validateInput` checks a REPL
// call's input before it reaches the server, and `schemaToTypeScript`
// projects it into the signature `tool.peek` prints. Both are tolerant:
// keywords they do not understand constrain nothing and print as `unknown`,
// because the server stays the authority on its own dialect.

type Schema = Record<string, unknown>

export type SchemaIssue = { at: string; message: string }

const MAX_DEPTH = 32
const MAX_ISSUES = 20

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value)
}

function asSchema(value: unknown): Schema | undefined {
	return isRecord(value) ? value : undefined
}

/** `#/$defs/X` and `#/definitions/X` against the root schema. */
function resolveRef(root: Schema, ref: unknown): Schema | undefined {
	if (typeof ref !== 'string' || !ref.startsWith('#/')) return undefined
	let node: unknown = root
	for (const raw of ref.slice(2).split('/')) {
		const key = raw.replaceAll('~1', '/').replaceAll('~0', '~')
		if (!isRecord(node) || !Object.hasOwn(node, key)) return undefined
		node = node[key]
	}
	return asSchema(node)
}

function typesOf(schema: Schema): string[] | undefined {
	const type = schema.type
	if (typeof type === 'string') return [type]
	if (Array.isArray(type))
		return type.filter((t): t is string => typeof t === 'string')
	return undefined
}

function typeMatches(type: string, value: unknown): boolean {
	switch (type) {
		case 'string':
			return typeof value === 'string'
		case 'number':
			return typeof value === 'number' && Number.isFinite(value)
		case 'integer':
			return Number.isInteger(value)
		case 'boolean':
			return typeof value === 'boolean'
		case 'null':
			return value === null
		case 'array':
			return Array.isArray(value)
		case 'object':
			return isRecord(value)
		default:
			return true
	}
}

function describeValue(value: unknown): string {
	if (value === null) return 'null'
	if (Array.isArray(value)) return 'array'
	if (Number.isInteger(value)) return 'integer'
	return typeof value
}

function sameValue(a: unknown, b: unknown): boolean {
	return JSON.stringify(a) === JSON.stringify(b)
}

function child(at: string, key: string | number): string {
	if (typeof key === 'number') return `${at}[${key}]`
	return /^[A-Za-z_$][\w$]*$/.test(key)
		? `${at}.${key}`
		: `${at}[${JSON.stringify(key)}]`
}

function check(
	root: Schema,
	schema: Schema,
	value: unknown,
	at: string,
	issues: SchemaIssue[],
	depth: number,
): void {
	if (depth > MAX_DEPTH || issues.length >= MAX_ISSUES) return
	const push = (message: string) => {
		if (issues.length < MAX_ISSUES) issues.push({ at, message })
	}
	if (schema.$ref !== undefined) {
		const target = resolveRef(root, schema.$ref)
		if (target) check(root, target, value, at, issues, depth + 1)
	}
	for (const part of Array.isArray(schema.allOf) ? schema.allOf : []) {
		const sub = asSchema(part)
		if (sub) check(root, sub, value, at, issues, depth + 1)
	}
	for (const key of ['anyOf', 'oneOf'] as const) {
		const branches = (Array.isArray(schema[key]) ? schema[key] : [])
			.map(asSchema)
			.filter((s): s is Schema => !!s)
		if (!branches.length) continue
		// `oneOf` is read as `anyOf`: exclusivity is the server's to enforce.
		const fits = branches.some((branch) => {
			const trial: SchemaIssue[] = []
			check(root, branch, value, at, trial, depth + 1)
			return trial.length === 0
		})
		if (!fits) push(`does not match any allowed shape (${key})`)
	}
	const types = typesOf(schema)
	if (types?.length && !types.some((type) => typeMatches(type, value))) {
		push(`expected ${types.join(' | ')}, got ${describeValue(value)}`)
		return
	}
	if (
		Array.isArray(schema.enum) &&
		!schema.enum.some((e) => sameValue(e, value))
	)
		push(
			`expected one of ${schema.enum.map((e) => JSON.stringify(e)).join(', ')}`,
		)
	if ('const' in schema && !sameValue(schema.const, value))
		push(`expected ${JSON.stringify(schema.const)}`)
	if (typeof value === 'string') {
		if (typeof schema.minLength === 'number' && value.length < schema.minLength)
			push(`must be at least ${schema.minLength} characters`)
		if (typeof schema.maxLength === 'number' && value.length > schema.maxLength)
			push(`must be at most ${schema.maxLength} characters`)
		if (typeof schema.pattern === 'string') {
			let pattern: RegExp | undefined
			try {
				pattern = new RegExp(schema.pattern, 'u')
			} catch {
				// A pattern this engine cannot compile is the server's to apply.
			}
			if (pattern && !pattern.test(value))
				push(`must match /${schema.pattern}/`)
		}
	}
	if (typeof value === 'number') {
		if (typeof schema.minimum === 'number' && value < schema.minimum)
			push(`must be >= ${schema.minimum}`)
		if (typeof schema.maximum === 'number' && value > schema.maximum)
			push(`must be <= ${schema.maximum}`)
		if (
			typeof schema.exclusiveMinimum === 'number' &&
			value <= schema.exclusiveMinimum
		)
			push(`must be > ${schema.exclusiveMinimum}`)
		if (
			typeof schema.exclusiveMaximum === 'number' &&
			value >= schema.exclusiveMaximum
		)
			push(`must be < ${schema.exclusiveMaximum}`)
	}
	if (Array.isArray(value)) {
		if (typeof schema.minItems === 'number' && value.length < schema.minItems)
			push(`must have at least ${schema.minItems} items`)
		if (typeof schema.maxItems === 'number' && value.length > schema.maxItems)
			push(`must have at most ${schema.maxItems} items`)
		const items = asSchema(schema.items)
		if (items)
			value.forEach((item, index) =>
				check(root, items, item, child(at, index), issues, depth + 1),
			)
	}
	if (isRecord(value)) {
		const properties = asSchema(schema.properties) ?? {}
		for (const key of Array.isArray(schema.required) ? schema.required : [])
			if (typeof key === 'string' && !Object.hasOwn(value, key))
				issues.length < MAX_ISSUES &&
					issues.push({ at: child(at, key), message: 'is required' })
		const extra = schema.additionalProperties
		for (const [key, item] of Object.entries(value)) {
			const own = Object.hasOwn(properties, key)
				? asSchema(properties[key])
				: undefined
			if (own) check(root, own, item, child(at, key), issues, depth + 1)
			else if (extra === false && !Object.hasOwn(properties, key))
				issues.length < MAX_ISSUES &&
					issues.push({
						at: child(at, key),
						message: `is not a field of this tool (fields: ${Object.keys(properties).join(', ') || 'none'})`,
					})
			else if (isRecord(extra))
				check(root, extra, item, child(at, key), issues, depth + 1)
		}
	}
}

/** The problems with `input` under a tool's input schema; empty when it fits. */
export function validateInput(schema: unknown, input: unknown): SchemaIssue[] {
	const root = asSchema(schema) ?? {}
	const issues: SchemaIssue[] = []
	if (!isRecord(input)) {
		issues.push({
			at: 'input',
			message: `expected an object, got ${describeValue(input)}`,
		})
		return issues
	}
	check(root, root, input, 'input', issues, 0)
	return issues
}

/** Whether calling the tool needs an input object (any required field). */
export function requiresInput(schema: unknown): boolean {
	const root = asSchema(schema)
	return Array.isArray(root?.required) && root.required.length > 0
}

// ---------------------------------------------------------------------------
// TypeScript projection
// ---------------------------------------------------------------------------

const TS_DEPTH = 8
const IDENT_RE = /^[A-Za-z_$][\w$]*$/

function propertyKey(key: string): string {
	return IDENT_RE.test(key) ? key : JSON.stringify(key)
}

/** A JSON value as TypeScript source, strings single-quoted. */
function literal(value: unknown): string {
	if (value === undefined) return 'undefined'
	if (typeof value === 'string')
		return `'${JSON.stringify(value).slice(1, -1).replaceAll('\\"', '"').replaceAll("'", "\\'")}'`
	if (Array.isArray(value)) return `[${value.map(literal).join(', ')}]`
	if (value && typeof value === 'object')
		return `{ ${Object.entries(value)
			.map(([key, item]) => `${propertyKey(key)}: ${literal(item)}`)
			.join(', ')} }`
	return JSON.stringify(value)
}

/** One JSDoc block's lines for a field: description plus scalar facts. */
function docLines(schema: Schema): string[] {
	const lines: string[] = []
	const description =
		typeof schema.description === 'string' ? schema.description.trim() : ''
	if (description) lines.push(...description.split('\n'))
	const facts: string[] = []
	if (typeof schema.format === 'string') facts.push(`format: ${schema.format}`)
	if (schema.default !== undefined)
		facts.push(`default: ${clip(JSON.stringify(schema.default), 80)}`)
	for (const key of [
		'minimum',
		'maximum',
		'minLength',
		'maxLength',
		'minItems',
		'maxItems',
		'pattern',
	])
		if (schema[key] !== undefined)
			facts.push(`${key}: ${clip(String(schema[key]), 80)}`)
	if (schema.deprecated === true) facts.push('deprecated')
	if (facts.length) lines.push(facts.join(', '))
	return lines.map((line) => line.replaceAll('*/', '*\\/'))
}

function clip(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function jsdoc(lines: string[], indent: string): string {
	if (!lines.length) return ''
	if (lines.length === 1 && lines[0]!.length < 90)
		return `${indent}/** ${lines[0]} */\n`
	return `${indent}/**\n${lines.map((l) => `${indent} * ${l}`.trimEnd()).join('\n')}\n${indent} */\n`
}

function union(parts: string[]): string {
	const unique = [...new Set(parts)]
	if (unique.includes('unknown')) return 'unknown'
	return unique.join(' | ') || 'unknown'
}

function project(
	root: Schema,
	value: unknown,
	indent: string,
	depth: number,
	seen: ReadonlySet<Schema>,
): string {
	const schema = asSchema(value)
	if (value === true || !schema) return 'unknown'
	if (depth > TS_DEPTH || seen.has(schema)) return 'unknown'
	const nextSeen = new Set(seen).add(schema)
	const recur = (sub: unknown, at = indent) =>
		project(root, sub, at, depth + 1, nextSeen)
	if (schema.$ref !== undefined) {
		const target = resolveRef(root, schema.$ref)
		return target ? recur(target) : 'unknown'
	}
	if ('const' in schema) return literal(schema.const)
	if (Array.isArray(schema.enum)) return union(schema.enum.map(literal))
	for (const key of ['anyOf', 'oneOf'] as const)
		if (Array.isArray(schema[key]))
			return union(schema[key].map((branch) => recur(branch)))
	if (Array.isArray(schema.allOf)) {
		const parts = schema.allOf.map((part) => recur(part))
		const known = parts.filter((p) => p !== 'unknown')
		return known.length ? known.join(' & ') : 'unknown'
	}
	const types = typesOf(schema)
	if (types && types.length > 1)
		return union(types.map((type) => recur({ ...schema, type })))
	const type =
		types?.[0] ??
		(schema.properties || schema.additionalProperties !== undefined
			? 'object'
			: schema.items
				? 'array'
				: undefined)
	switch (type) {
		case 'string':
			return 'string'
		case 'number':
		case 'integer':
			return 'number'
		case 'boolean':
			return 'boolean'
		case 'null':
			return 'null'
		case 'array': {
			if (Array.isArray(schema.items))
				return `[${schema.items.map((item) => recur(item)).join(', ')}]`
			const item = recur(schema.items)
			return /^[\w$.]+$/.test(item) || item.startsWith('{')
				? `${item}[]`
				: `Array<${item}>`
		}
		case 'object':
			return objectType(root, schema, indent, depth, nextSeen)
		default:
			return 'unknown'
	}
}

function objectType(
	root: Schema,
	schema: Schema,
	indent: string,
	depth: number,
	seen: ReadonlySet<Schema>,
): string {
	const properties = asSchema(schema.properties) ?? {}
	const required = new Set(
		Array.isArray(schema.required)
			? schema.required.filter((k): k is string => typeof k === 'string')
			: [],
	)
	const inner = `${indent}\t`
	const lines: string[] = []
	for (const [key, value] of Object.entries(properties)) {
		const field = asSchema(value) ?? {}
		const type = project(root, field, inner, depth + 1, seen)
		const optional = required.has(key) ? '' : '?'
		lines.push(
			`${jsdoc(docLines(field), inner)}${inner}${propertyKey(key)}${optional}: ${type}`,
		)
	}
	const extra = schema.additionalProperties
	if (extra !== undefined && extra !== false) {
		const type =
			extra === true ? 'unknown' : project(root, extra, inner, depth + 1, seen)
		lines.push(`${inner}[key: string]: ${type}`)
	}
	if (!lines.length) return extra === false ? '{}' : 'Record<string, unknown>'
	return `{\n${lines.join('\n')}\n${indent}}`
}

/** A tool's input schema as a TypeScript type, fields documented inline. */
export function schemaToTypeScript(schema: unknown, indent = ''): string {
	const root = asSchema(schema)
	if (!root) return 'Record<string, unknown>'
	return project(root, root, indent, 0, new Set())
}

/**
 * A placeholder input with every required top-level field, for a
 * copy-pasteable call: `{ org: '<string>', limit: 0 }`.
 */
export function exampleInput(schema: unknown): string | undefined {
	const root = asSchema(schema)
	if (!root || !requiresInput(root)) return undefined
	const properties = asSchema(root.properties) ?? {}
	const fields = (root.required as unknown[])
		.filter((key): key is string => typeof key === 'string')
		.map((key) => `${propertyKey(key)}: ${placeholder(root, properties[key])}`)
	return `{ ${fields.join(', ')} }`
}

function placeholder(root: Schema, value: unknown, depth = 0): string {
	let schema = asSchema(value)
	if (schema?.$ref !== undefined) schema = resolveRef(root, schema.$ref)
	if (!schema || depth > 3) return 'undefined'
	if ('const' in schema) return literal(schema.const)
	if (Array.isArray(schema.enum) && schema.enum.length)
		return literal(schema.enum[0])
	if (schema.default !== undefined) return literal(schema.default)
	for (const key of ['anyOf', 'oneOf'] as const)
		if (Array.isArray(schema[key]) && schema[key].length)
			return placeholder(root, schema[key][0], depth + 1)
	switch (typesOf(schema)?.[0]) {
		case 'string':
			return `'<${typeof schema.format === 'string' ? schema.format : 'string'}>'`
		case 'number':
		case 'integer':
			return typeof schema.minimum === 'number' ? String(schema.minimum) : '0'
		case 'boolean':
			return 'false'
		case 'array':
			return '[]'
		case 'object':
			return '{}'
		case 'null':
			return 'null'
		default:
			return 'undefined'
	}
}
