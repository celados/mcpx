import { describe, expect, it } from 'bun:test'

import {
	exampleInput,
	OPAQUE_EXAMPLE,
	requiresInput,
	schemaToTypeScript,
	validateInput,
} from '../src/json-schema'

const schema = {
	type: 'object',
	required: ['org', 'mode'],
	additionalProperties: false,
	properties: {
		org: { type: 'string', description: 'Organization slug' },
		mode: { enum: ['fast', 'full'] },
		limit: { type: 'integer', minimum: 1, maximum: 100, default: 25 },
		tags: { type: 'array', items: { type: 'string' } },
		filter: { $ref: '#/$defs/Filter' },
		when: { anyOf: [{ type: 'string', format: 'date' }, { type: 'null' }] },
	},
	$defs: {
		Filter: {
			type: 'object',
			required: ['field'],
			properties: { field: { type: 'string' }, value: {} },
		},
	},
}

describe('validateInput', () => {
	it('accepts input the schema allows', () => {
		expect(
			validateInput(schema, {
				org: 'a',
				mode: 'fast',
				limit: 3,
				tags: ['x'],
				filter: { field: 'f', value: [1] },
				when: null,
			}),
		).toEqual([])
	})

	it('reports every rule it understands, with paths', () => {
		expect(
			validateInput(schema, {
				mode: 'slow',
				limit: 0.5,
				tags: [1],
				filter: {},
				extra: true,
				when: 3,
			}),
		).toEqual([
			{ at: 'input.org', message: 'is required' },
			{ at: 'input.mode', message: 'expected one of "fast", "full"' },
			{ at: 'input.limit', message: 'expected integer, got number' },
			{ at: 'input.tags[0]', message: 'expected string, got integer' },
			{ at: 'input.filter.field', message: 'is required' },
			{
				at: 'input.extra',
				message:
					'is not a field of this tool (fields: org, mode, limit, tags, filter, when)',
			},
			{ at: 'input.when', message: 'does not match any allowed shape (anyOf)' },
		])
	})

	it('is tolerant of keywords and refs it cannot resolve', () => {
		expect(
			validateInput(
				{ type: 'object', properties: { a: { $ref: 'https://x/y' } }, if: {} },
				{ a: 1 },
			),
		).toEqual([])
		expect(validateInput(undefined, {})).toEqual([])
		expect(validateInput({}, 'text')).toEqual([
			{ at: 'input', message: 'expected an object, got string' },
		])
	})
})

describe('schemaToTypeScript', () => {
	it('projects fields, docs, refs, unions and closed objects', () => {
		expect(schemaToTypeScript(schema).type).toBe(`{
	/** Organization slug */
	org: string
	mode: 'fast' | 'full'
	/** default: 25, minimum: 1, maximum: 100 */
	limit?: number
	tags?: string[]
	filter?: {
		field: string
		value?: unknown
	}
	when?: string | null
}`)
	})

	it('prints an open object as a record', () => {
		expect(schemaToTypeScript({ type: 'object' }).type).toBe(
			'Record<string, unknown>',
		)
		expect(
			schemaToTypeScript({
				type: 'object',
				additionalProperties: { type: 'number' },
			}).type,
		).toBe('{\n\t[key: string]: number\n}')
	})

	it('builds a copy-pasteable example from required fields', () => {
		expect(exampleInput(schema)).toBe("{ org: '<string>', mode: 'fast' }")
		expect(exampleInput({ type: 'object' })).toBeUndefined()
	})
})

// Sibling `properties` next to an object `allOf` part.
const higgsfield = {
	type: 'object',
	properties: {
		video_url: { type: 'string', description: 'Video to analyse' },
		mode: { enum: ['fast', 'deep'] },
	},
	required: ['video_url'],
	allOf: [
		{
			type: 'object',
			properties: { prompt: { type: 'string', minLength: 1 } },
			required: ['prompt'],
		},
	],
	additionalProperties: false,
}

describe('schema keywords beside combinators (P1-5)', () => {
	it('keeps sibling properties when allOf / anyOf are present', () => {
		const { type } = schemaToTypeScript(higgsfield)
		expect(type).toContain('video_url: string')
		expect(type).toContain("mode?: 'fast' | 'deep'")
		expect(type).toContain('prompt: string')
		expect(requiresInput(higgsfield)).toBe(true)
		expect(exampleInput(higgsfield)).toBe(
			"{ video_url: '<string>', prompt: '<string>' }",
		)
		expect(validateInput(higgsfield, { video_url: 'u', prompt: 'p' })).toEqual(
			[],
		)

		const either = schemaToTypeScript({
			type: 'object',
			properties: { id: { type: 'string' } },
			anyOf: [
				{ type: 'object', properties: { a: { type: 'number' } } },
				{ type: 'object', properties: { b: { type: 'boolean' } } },
			],
		}).type
		expect(either).toStartWith('{\n\tid?: string\n} & ({')
		expect(either).toContain('a?: number')
		expect(either).toContain('b?: boolean')
	})

	it('writes a real example for Higgsfield video_analysis_create (allOf > oneOf)', () => {
		const real = {
			type: 'object',
			additionalProperties: false,
			properties: {
				video_input_id: {
					type: 'string',
					format: 'uuid',
					pattern: '^[0-9a-f-]{36}$',
				},
				youtube_url: { type: 'string', pattern: '^https://' },
				prompt: { type: 'string', minLength: 1 },
				mode: { enum: ['deep', 'glance'] },
			},
			allOf: [
				{
					oneOf: [
						{ required: ['video_input_id'] },
						{ required: ['youtube_url'] },
					],
				},
			],
		}
		expect(requiresInput(real)).toBe(true)
		expect(exampleInput(real)).toBe("{ video_input_id: '<uuid>' }")
		expect(schemaToTypeScript(real).type).toContain('video_input_id?: string')
	})

	it('parenthesizes unions inside arrays and intersections', () => {
		expect(
			schemaToTypeScript({
				type: 'object',
				properties: {
					ids: { type: 'array', items: { type: ['string', 'number'] } },
					rows: {
						type: 'array',
						items: {
							anyOf: [
								{ type: 'object', properties: { a: { type: 'string' } } },
								{ type: 'null' },
							],
						},
					},
				},
			}).type,
		).toBe(`{
	ids?: Array<string | number>
	rows?: Array<{
		a?: string
	} | null>
}`)
	})

	it('writes examples that satisfy minItems and branches, or says it cannot', () => {
		expect(
			exampleInput({
				type: 'object',
				required: ['tags'],
				properties: {
					tags: { type: 'array', minItems: 2, items: { type: 'string' } },
				},
			}),
		).toBe("{ tags: ['<string>', '<string>'] }")
		expect(
			exampleInput({
				type: 'object',
				oneOf: [
					{ required: ['url'], properties: { url: { type: 'string' } } },
					{ required: ['file'], properties: { file: { type: 'string' } } },
				],
			}),
		).toBe("{ url: '<string>' }")
		// Unsatisfiable by a simple placeholder: say so, never `()`.
		expect(
			exampleInput({
				type: 'object',
				required: ['n'],
				properties: { n: { type: 'integer', minimum: 5, maximum: 1 } },
			}),
		).toBe(OPAQUE_EXAMPLE)
	})

	it('cuts long descriptions only when asked, and says so', () => {
		const long = 'x'.repeat(1000)
		const cut = schemaToTypeScript(
			{
				type: 'object',
				properties: { a: { type: 'string', description: long } },
			},
			{ descriptionMax: 400 },
		)
		expect(cut.clipped).toBe(true)
		expect(cut.type).toContain(`${'x'.repeat(399)}…`)
		expect(cut.type).toContain('a?: string')
		expect(
			schemaToTypeScript({
				type: 'object',
				properties: { a: { description: long } },
			}).clipped,
		).toBe(false)
	})
})

describe('validator keywords (P1-6)', () => {
	it('honours patternProperties next to additionalProperties: false', () => {
		const s = {
			type: 'object',
			properties: { name: { type: 'string' } },
			patternProperties: { '^x-': { type: 'number' } },
			additionalProperties: false,
		}
		expect(validateInput(s, { name: 'a', 'x-rate': 1 })).toEqual([])
		expect(validateInput(s, { 'x-rate': 'fast' })).toEqual([
			{ at: 'input["x-rate"]', message: 'expected number, got string' },
		])
		expect(validateInput(s, { other: 1 })[0]?.at).toBe('input.other')
	})

	it('counts code points for minLength / maxLength', () => {
		const s = {
			type: 'object',
			properties: { e: { type: 'string', maxLength: 2 } },
		}
		expect(validateInput(s, { e: '😀😀' })).toEqual([])
		expect(validateInput(s, { e: '😀😀😀' })).toHaveLength(1)
	})

	it('accepts boolean schemas anywhere', () => {
		expect(validateInput(true, { a: 1 })).toEqual([])
		expect(
			validateInput(
				{
					type: 'object',
					properties: { a: { anyOf: [true, { type: 'string' }] } },
				},
				{ a: 1 },
			),
		).toEqual([])
		expect(
			validateInput(
				{ type: 'object', properties: { a: { type: 'array', items: true } } },
				{ a: [1, 'x'] },
			),
		).toEqual([])
		expect(
			validateInput({ type: 'object', additionalProperties: true }, { z: 1 }),
		).toEqual([])
		expect(
			validateInput({ type: 'object', properties: { a: false } }, { a: 1 }),
		).toEqual([{ at: 'input.a', message: 'is not allowed here' }])
	})

	it('compares const and enum objects whatever their key order', () => {
		const s = {
			type: 'object',
			properties: {
				c: { const: { a: 1, b: [1, { y: 2, x: 1 }] } },
				e: { enum: [{ k: 1, j: 2 }] },
			},
		}
		expect(
			validateInput(s, {
				c: { b: [1, { x: 1, y: 2 }], a: 1 },
				e: { j: 2, k: 1 },
			}),
		).toEqual([])
		expect(
			validateInput(s, { c: { a: 1, b: [{ x: 1, y: 2 }, 1] } }),
		).toHaveLength(1)
	})

	it('accepts null for OpenAPI nullable', () => {
		const s = {
			type: 'object',
			properties: { when: { type: 'string', nullable: true } },
		}
		expect(validateInput(s, { when: null })).toEqual([])
		expect(validateInput(s, { when: 3 })).toHaveLength(1)
		expect(schemaToTypeScript(s).type).toContain('when?: string | null')
	})

	it('stays permissive on keywords it does not implement', () => {
		expect(
			validateInput(
				{
					type: 'object',
					properties: {
						a: { type: 'string', format: 'email', not: { const: 'x' } },
					},
					dependentRequired: { a: ['b'] },
					patternProperties: { '(?i)y': { type: 'number' } },
				},
				{ a: 'x', y: 'not a number' },
			),
		).toEqual([])
	})
})
