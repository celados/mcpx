// A tool's MCP input schema, read three ways: `validateInput` checks a REPL
// call's input before it reaches the server, `schemaToTypeScript` projects it
// into the signature `tool.peek` prints, and `exampleInput` writes a call that
// the schema accepts. All are tolerant: keywords they do not understand
// constrain nothing and print as `unknown`, because the server stays the
// authority on its own dialect — a local check may let a bad call through,
// never refuse a good one.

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
function resolveRef(root: Schema, ref: unknown): unknown {
	if (typeof ref !== 'string' || !ref.startsWith('#')) return undefined
	if (ref === '#') return root
	if (!ref.startsWith('#/')) return undefined
	let node: unknown = root
	for (const raw of ref.slice(2).split('/')) {
		const key = raw.replaceAll('~1', '/').replaceAll('~0', '~')
		if (!isRecord(node) || !Object.hasOwn(node, key)) return undefined
		node = node[key]
	}
	return isRecord(node) || typeof node === 'boolean' ? node : undefined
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

/** JSON equality: arrays in order, objects whatever their key order. */
function sameValue(a: unknown, b: unknown): boolean {
	if (a === b) return true
	if (Array.isArray(a) || Array.isArray(b)) {
		if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length)
			return false
		return a.every((item, index) => sameValue(item, b[index]))
	}
	if (isRecord(a) && isRecord(b)) {
		const keys = Object.keys(a)
		if (keys.length !== Object.keys(b).length) return false
		return keys.every(
			(key) => Object.hasOwn(b, key) && sameValue(a[key], b[key]),
		)
	}
	return false
}

function child(at: string, key: string | number): string {
	if (typeof key === 'number') return `${at}[${key}]`
	return /^[A-Za-z_$][\w$]*$/.test(key)
		? `${at}.${key}`
		: `${at}[${JSON.stringify(key)}]`
}

/** A schema's `pattern`, or `undefined` when this engine cannot compile it. */
function compile(pattern: string): RegExp | undefined {
	try {
		return new RegExp(pattern, 'u')
	} catch {
		return undefined
	}
}

type CheckOptions = {
	/**
	 * Strings are placeholders (`'<date>'`), not values: their length and
	 * pattern are not judged. How `exampleInput` checks its own shape.
	 */
	placeholders?: boolean
}

type Checker = {
	root: Schema
	options: CheckOptions
}

function check(
	ctx: Checker,
	node: unknown,
	value: unknown,
	at: string,
	issues: SchemaIssue[],
	depth: number,
): void {
	if (depth > MAX_DEPTH || issues.length >= MAX_ISSUES) return
	const push = (message: string, where = at) => {
		if (issues.length < MAX_ISSUES) issues.push({ at: where, message })
	}
	if (node === false) {
		push('is not allowed here')
		return
	}
	const schema = asSchema(node)
	if (!schema) return
	// OpenAPI's `nullable: true`: null is allowed besides the declared shape.
	if (schema.nullable === true && value === null) return
	const recur = (sub: unknown, item: unknown, where: string) =>
		check(ctx, sub, item, where, issues, depth + 1)
	if (schema.$ref !== undefined) {
		const target = resolveRef(ctx.root, schema.$ref)
		if (target !== undefined) recur(target, value, at)
	}
	for (const part of Array.isArray(schema.allOf) ? schema.allOf : [])
		recur(part, value, at)
	for (const key of ['anyOf', 'oneOf'] as const) {
		const branches = schema[key]
		if (!Array.isArray(branches) || !branches.length) continue
		// `oneOf` is read as `anyOf`: exclusivity is the server's to enforce.
		const fits = branches.some((branch) => {
			const trial: SchemaIssue[] = []
			check(ctx, branch, value, at, trial, depth + 1)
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
	if (typeof value === 'string' && !ctx.options.placeholders) {
		// JSON Schema counts characters (code points), not UTF-16 units.
		const length = [...value].length
		if (typeof schema.minLength === 'number' && length < schema.minLength)
			push(`must be at least ${schema.minLength} characters`)
		if (typeof schema.maxLength === 'number' && length > schema.maxLength)
			push(`must be at most ${schema.maxLength} characters`)
		if (typeof schema.pattern === 'string') {
			// A pattern this engine cannot compile is the server's to apply.
			const pattern = compile(schema.pattern)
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
		const { tuple, rest } = arrayItems(schema)
		value.forEach((item, index) => {
			const sub = tuple && index < tuple.length ? tuple[index] : rest
			if (sub !== undefined) recur(sub, item, child(at, index))
		})
	}
	if (isRecord(value)) {
		const properties = asSchema(schema.properties) ?? {}
		const patterns = Object.entries(asSchema(schema.patternProperties) ?? {})
		for (const key of Array.isArray(schema.required) ? schema.required : [])
			if (typeof key === 'string' && !Object.hasOwn(value, key))
				push('is required', child(at, key))
		const extra = schema.additionalProperties
		for (const [key, item] of Object.entries(value)) {
			let matched = false
			if (Object.hasOwn(properties, key)) {
				matched = true
				recur(properties[key], item, child(at, key))
			}
			for (const [source, sub] of patterns) {
				const pattern = compile(source)
				// An uncompilable pattern may cover the key: the server decides.
				if (pattern && !pattern.test(key)) continue
				matched = true
				if (pattern) recur(sub, item, child(at, key))
			}
			if (matched) continue
			// A field a combinator branch declares is the server's to judge:
			// draft semantics would refuse it, generated schemas mean it.
			if (extra === false && combinatorFields(ctx.root, schema).has(key))
				continue
			if (extra === false)
				push(
					`is not a field of this tool (fields: ${Object.keys(properties).join(', ') || 'none'})`,
					child(at, key),
				)
			else if (extra !== undefined) recur(extra, item, child(at, key))
		}
	}
}

/** Field names the schema's `allOf` / `anyOf` / `oneOf` branches declare. */
function combinatorFields(root: Schema, schema: Schema): Set<string> {
	const fields = new Set<string>()
	const visit = (node: unknown, depth: number) => {
		if (depth > 4) return
		const sub = asSchema(node)
		if (!sub) return
		if (sub.$ref !== undefined) visit(resolveRef(root, sub.$ref), depth + 1)
		for (const key of Object.keys(asSchema(sub.properties) ?? {}))
			fields.add(key)
		for (const key of ['allOf', 'anyOf', 'oneOf'] as const)
			for (const branch of Array.isArray(sub[key]) ? sub[key] : [])
				visit(branch, depth + 1)
	}
	for (const key of ['allOf', 'anyOf', 'oneOf'] as const)
		for (const branch of Array.isArray(schema[key]) ? schema[key] : [])
			visit(branch, 0)
	return fields
}

/** Positional item schemas (`prefixItems`, or draft-7 tuple `items`) and the rest. */
function arrayItems(schema: Schema): { tuple?: unknown[]; rest?: unknown } {
	if (Array.isArray(schema.prefixItems))
		return { tuple: schema.prefixItems, rest: schema.items }
	if (Array.isArray(schema.items))
		return { tuple: schema.items, rest: schema.additionalItems }
	return { rest: schema.items }
}

/** The problems with `input` under a tool's input schema; empty when it fits. */
export function validateInput(
	schema: unknown,
	input: unknown,
	options: CheckOptions = {},
): SchemaIssue[] {
	const issues: SchemaIssue[] = []
	if (!isRecord(input)) {
		issues.push({
			at: 'input',
			message: `expected an object, got ${describeValue(input)}`,
		})
		return issues
	}
	const root = asSchema(schema) ?? {}
	check(
		{ root, options },
		schema === false ? false : root,
		input,
		'input',
		issues,
		0,
	)
	return issues
}

/** Whether calling the tool needs an input: `{}` does not satisfy its schema. */
export function requiresInput(schema: unknown): boolean {
	return validateInput(schema, {}).length > 0
}

// ---------------------------------------------------------------------------
// TypeScript projection
// ---------------------------------------------------------------------------

const TS_DEPTH = 8
const IDENT_RE = /^[A-Za-z_$][\w$]*$/
const COMBINATORS = ['allOf', 'anyOf', 'oneOf', '$ref'] as const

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

type Projection = {
	root: Schema
	/** Longest description printed; longer ones end in `…`. */
	descriptionMax: number
	/** Whether a description was cut. */
	clipped: boolean
}

/** One JSDoc block's lines for a field: description plus scalar facts. */
function docLines(ctx: Projection, schema: Schema): string[] {
	const lines: string[] = []
	let description =
		typeof schema.description === 'string' ? schema.description.trim() : ''
	if (description.length > ctx.descriptionMax) {
		description = clip(description, ctx.descriptionMax)
		ctx.clipped = true
	}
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

/**
 * Whether `type` has `separator` (`|` or `&`) outside brackets and string
 * literals — whether it needs parentheses inside another type.
 */
function hasTopLevel(type: string, separator: '|' | '&'): boolean {
	let depth = 0
	let quoted = false
	for (let i = 0; i < type.length; i++) {
		const c = type[i]!
		if (quoted) {
			if (c === '\\') i++
			else if (c === "'") quoted = false
			continue
		}
		if (c === "'") quoted = true
		else if ('({[<'.includes(c)) depth++
		else if (')}]>'.includes(c)) depth--
		else if (depth === 0 && c === separator && type[i - 1] === ' ') return true
	}
	return false
}

function union(parts: string[]): string {
	const unique = [...new Set(parts.filter((part) => part !== 'never'))]
	if (unique.includes('unknown')) return 'unknown'
	if (!unique.length) return parts.length ? 'never' : 'unknown'
	return unique
		.map((part) => (hasTopLevel(part, '&') ? `(${part})` : part))
		.join(' | ')
}

function intersection(parts: string[]): string {
	const known = [...new Set(parts.filter((part) => part !== 'unknown'))]
	if (!known.length) return 'unknown'
	if (known.length === 1) return known[0]!
	return known
		.map((part) => (hasTopLevel(part, '|') ? `(${part})` : part))
		.join(' & ')
}

function withoutCombinators(schema: Schema): Schema {
	const own = { ...schema }
	for (const key of COMBINATORS) delete own[key]
	return own
}

/** An `allOf` part that is just more object fields: merged, not intersected. */
function isPlainObject(schema: unknown): schema is Schema {
	if (!isRecord(schema)) return false
	if (COMBINATORS.some((key) => schema[key] !== undefined)) return false
	const types = typesOf(schema)
	if (types && !(types.length === 1 && types[0] === 'object')) return false
	return (
		types !== undefined ||
		schema.properties !== undefined ||
		schema.required !== undefined
	)
}

/** Two object schemas as one: fields from both, required by either. */
function mergeObjects(a: Schema, b: Schema): Schema {
	const merged: Schema = { ...a }
	if (typesOf(a) || typesOf(b)) merged.type = 'object'
	const properties: Record<string, unknown> = {
		...(asSchema(a.properties) ?? {}),
	}
	for (const [key, value] of Object.entries(asSchema(b.properties) ?? {}))
		properties[key] = Object.hasOwn(properties, key)
			? { allOf: [properties[key], value] }
			: value
	if (Object.keys(properties).length) merged.properties = properties
	const required = [
		...(Array.isArray(a.required) ? a.required : []),
		...(Array.isArray(b.required) ? b.required : []),
	]
	if (required.length) merged.required = [...new Set(required)]
	if (
		merged.additionalProperties === undefined &&
		b.additionalProperties !== undefined
	)
		merged.additionalProperties = b.additionalProperties
	return merged
}

/**
 * The schema's own keywords with its plain-object `allOf` parts merged in,
 * and the parts that could not be merged.
 */
function flatten(
	root: Schema,
	schema: Schema,
): { own: Schema; parts: unknown[] } {
	let own = withoutCombinators(schema)
	const parts: unknown[] = []
	for (const part of Array.isArray(schema.allOf) ? schema.allOf : []) {
		const resolved =
			isRecord(part) &&
			part.$ref !== undefined &&
			Object.keys(part).length === 1
				? resolveRef(root, part.$ref)
				: part
		if (isPlainObject(resolved)) own = mergeObjects(own, resolved)
		else parts.push(part)
	}
	return { own, parts }
}

function project(
	ctx: Projection,
	value: unknown,
	indent: string,
	depth: number,
	seen: ReadonlySet<Schema>,
): string {
	if (value === false) return 'never'
	const schema = asSchema(value)
	if (value === true || !schema) return 'unknown'
	if (depth > TS_DEPTH || seen.has(schema)) return 'unknown'
	const nextSeen = new Set(seen).add(schema)
	const recur = (sub: unknown) => project(ctx, sub, indent, depth + 1, nextSeen)
	const { own, parts } = flatten(ctx.root, schema)
	const types: string[] = [projectOwn(ctx, own, indent, depth, nextSeen)]
	if (schema.$ref !== undefined) {
		const target = resolveRef(ctx.root, schema.$ref)
		types.push(target === undefined ? 'unknown' : recur(target))
	}
	for (const part of parts) types.push(recur(part))
	for (const key of ['anyOf', 'oneOf'] as const)
		if (Array.isArray(schema[key]) && schema[key].length)
			types.push(union(schema[key].map((branch) => recur(branch))))
	const type = intersection(types)
	return schema.nullable === true && type !== 'unknown'
		? union([type, 'null'])
		: type
}

/** The schema's own shape, ignoring `allOf` / `anyOf` / `oneOf` / `$ref`. */
function projectOwn(
	ctx: Projection,
	schema: Schema,
	indent: string,
	depth: number,
	seen: ReadonlySet<Schema>,
): string {
	if ('const' in schema) return literal(schema.const)
	if (Array.isArray(schema.enum)) return union(schema.enum.map(literal))
	const types = typesOf(schema)
	if (types && types.length > 1)
		return union(
			types.map((type) =>
				projectOwn(ctx, { ...schema, type }, indent, depth, seen),
			),
		)
	const type =
		types?.[0] ??
		(schema.properties ||
		schema.patternProperties ||
		schema.additionalProperties !== undefined
			? 'object'
			: schema.items !== undefined || schema.prefixItems !== undefined
				? 'array'
				: undefined)
	const recur = (sub: unknown) => project(ctx, sub, indent, depth + 1, seen)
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
			const { tuple, rest } = arrayItems(schema)
			if (tuple) {
				const items = tuple.map((item) => recur(item))
				const more =
					rest === undefined || rest === true
						? ['...unknown[]']
						: rest === false
							? []
							: [`...${arrayOf(recur(rest))}`]
				return `[${[...items, ...more].join(', ')}]`
			}
			return arrayOf(recur(rest))
		}
		case 'object':
			return objectType(ctx, schema, indent, depth, seen)
		default:
			return 'unknown'
	}
}

/** `T[]`, or `Array<A | B>` where `A | B[]` would read as something else. */
function arrayOf(item: string): string {
	return hasTopLevel(item, '|') || hasTopLevel(item, '&')
		? `Array<${item}>`
		: `${item}[]`
}

function objectType(
	ctx: Projection,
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
		const type = project(ctx, value, inner, depth + 1, seen)
		const optional = required.has(key) ? '' : '?'
		lines.push(
			`${jsdoc(docLines(ctx, field), inner)}${inner}${propertyKey(key)}${optional}: ${type}`,
		)
	}
	const extra = schema.additionalProperties
	const keyed = Object.values(asSchema(schema.patternProperties) ?? {}).map(
		(sub) => project(ctx, sub, inner, depth + 1, seen),
	)
	if (extra !== undefined && extra !== false)
		keyed.push(
			extra === true ? 'unknown' : project(ctx, extra, inner, depth + 1, seen),
		)
	if (keyed.length) lines.push(`${inner}[key: string]: ${union(keyed)}`)
	if (!lines.length) return extra === false ? '{}' : 'Record<string, unknown>'
	return `{\n${lines.join('\n')}\n${indent}}`
}

type ProjectOptions = {
	indent?: string
	/** Longest field description printed (default: unlimited). */
	descriptionMax?: number
}

/** A tool's input schema as a TypeScript type, fields documented inline. */
export function schemaToTypeScript(
	schema: unknown,
	options: ProjectOptions = {},
): { type: string; clipped: boolean } {
	const root = asSchema(schema)
	if (!root) return { type: 'Record<string, unknown>', clipped: false }
	const ctx: Projection = {
		root,
		descriptionMax: options.descriptionMax ?? Number.POSITIVE_INFINITY,
		clipped: false,
	}
	const type = project(ctx, root, options.indent ?? '', 0, new Set())
	return { type, clipped: ctx.clipped }
}

// ---------------------------------------------------------------------------
// Example calls
// ---------------------------------------------------------------------------

/** What `tool.peek` prints when no simple valid input can be written. */
export const OPAQUE_EXAMPLE = '{ /* see input signature */ }'

const NONE = Symbol('none')
type Sample = unknown | typeof NONE

/** Arrays longer than this are not spelled out. */
const MAX_SAMPLE_ITEMS = 5
const SAMPLE_DEPTH = 6

/**
 * A copy-pasteable input with every required field —
 * `{ org: '<string>', limit: 1 }` — that the schema accepts (strings are
 * placeholders). `undefined` when the tool needs no input; `OPAQUE_EXAMPLE`
 * when no simple input fits (exclusive branches, deep constraints).
 */
export function exampleInput(schema: unknown): string | undefined {
	const root = asSchema(schema)
	if (!root || !requiresInput(root)) return undefined
	const value = sample(root, root, 0)
	if (
		value !== NONE &&
		isRecord(value) &&
		!validateInput(root, value, { placeholders: true }).length
	)
		return literal(value)
	return OPAQUE_EXAMPLE
}

function fits(root: Schema, schema: unknown, value: unknown): boolean {
	const issues: SchemaIssue[] = []
	check(
		{ root, options: { placeholders: true } },
		schema,
		value,
		'input',
		issues,
		0,
	)
	return !issues.length
}

function sample(root: Schema, node: unknown, depth: number): Sample {
	if (node === false || depth > SAMPLE_DEPTH) return NONE
	const schema = asSchema(node)
	if (node === true || !schema) return '<value>'
	if (schema.$ref !== undefined) {
		const target = resolveRef(root, schema.$ref)
		return target === undefined ? '<value>' : sample(root, target, depth + 1)
	}
	if ('const' in schema) return schema.const
	if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0]
	if (schema.default !== undefined) return schema.default
	const { own, parts } = flatten(root, schema)
	const choices = branchSets(root, schema, parts)
	if (!choices.length) return sampleOwn(root, own, depth)
	// One branch from each `anyOf` / `oneOf` (its own or an `allOf` part's),
	// merged into the schema's own fields; the first combination that fits.
	for (const combination of combinations(choices, MAX_COMBINATIONS)) {
		const shaped = combination.reduce<Schema>(
			(acc, branch) =>
				isPlainObject(branch) && objectish(acc)
					? mergeObjects(acc, branch)
					: { ...acc, ...asSchema(branch) },
			own,
		)
		const candidate = sample(root, shaped, depth + 1)
		if (candidate !== NONE && fits(root, node, candidate)) return candidate
	}
	return NONE
}

/** Branch combinations tried before an example is given up on. */
const MAX_COMBINATIONS = 32

/** The `anyOf` / `oneOf` branch lists a value must pick from. */
function branchSets(
	root: Schema,
	schema: Schema,
	parts: unknown[],
): unknown[][] {
	const sets: unknown[][] = []
	const collect = (node: Schema) => {
		for (const key of ['anyOf', 'oneOf'] as const)
			if (Array.isArray(node[key]) && node[key].length) sets.push(node[key])
	}
	collect(schema)
	for (const part of parts) {
		const resolved = asSchema(
			isRecord(part) && part.$ref !== undefined
				? resolveRef(root, part.$ref)
				: part,
		)
		if (resolved) collect(resolved)
	}
	return sets
}

function* combinations(sets: unknown[][], limit: number): Generator<unknown[]> {
	let produced = 0
	const walk = function* (
		index: number,
		chosen: unknown[],
	): Generator<unknown[]> {
		if (produced >= limit) return
		if (index === sets.length) {
			produced++
			yield chosen
			return
		}
		for (const branch of sets[index]!)
			yield* walk(index + 1, [...chosen, branch])
	}
	yield* walk(0, [])
}

function objectish(schema: Schema): boolean {
	return (
		typesOf(schema)?.[0] === 'object' ||
		schema.properties !== undefined ||
		schema.required !== undefined
	)
}

function sampleOwn(root: Schema, schema: Schema, depth: number): Sample {
	const type =
		typesOf(schema)?.find((t) => t !== 'null') ??
		(objectish(schema)
			? 'object'
			: schema.items !== undefined || schema.prefixItems !== undefined
				? 'array'
				: undefined)
	switch (type) {
		case 'string':
			return `<${typeof schema.format === 'string' ? schema.format : 'string'}>`
		case 'number':
		case 'integer': {
			if (typeof schema.minimum === 'number') return schema.minimum
			if (typeof schema.exclusiveMinimum === 'number')
				return Math.floor(schema.exclusiveMinimum) + 1
			if (typeof schema.maximum === 'number' && schema.maximum < 0)
				return schema.maximum
			return 0
		}
		case 'boolean':
			return false
		case 'null':
			return null
		case 'array': {
			const count = typeof schema.minItems === 'number' ? schema.minItems : 0
			if (count > MAX_SAMPLE_ITEMS) return NONE
			const { tuple, rest } = arrayItems(schema)
			const items: unknown[] = []
			for (let index = 0; index < count; index++) {
				const item = sample(
					root,
					tuple && index < tuple.length ? tuple[index] : (rest ?? true),
					depth + 1,
				)
				if (item === NONE) return NONE
				items.push(item)
			}
			return items
		}
		case 'object': {
			const properties = asSchema(schema.properties) ?? {}
			const out: Record<string, unknown> = {}
			for (const key of Array.isArray(schema.required) ? schema.required : []) {
				if (typeof key !== 'string') continue
				const field = Object.hasOwn(properties, key)
					? properties[key]
					: (schema.additionalProperties ?? true)
				const value = sample(root, field, depth + 1)
				if (value === NONE) return NONE
				out[key] = value
			}
			return out
		}
		default:
			return '<value>'
	}
}
