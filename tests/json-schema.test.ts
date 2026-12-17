import { describe, expect, it } from 'bun:test'

import {
	exampleInput,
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
		expect(schemaToTypeScript(schema)).toBe(`{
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
		expect(schemaToTypeScript({ type: 'object' })).toBe(
			'Record<string, unknown>',
		)
		expect(
			schemaToTypeScript({
				type: 'object',
				additionalProperties: { type: 'number' },
			}),
		).toBe('{\n\t[key: string]: number\n}')
	})

	it('builds a copy-pasteable example from required fields', () => {
		expect(exampleInput(schema)).toBe("{ org: '<string>', mode: 'fast' }")
		expect(exampleInput({ type: 'object' })).toBeUndefined()
	})
})
