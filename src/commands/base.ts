// The base every mcpx command shares: valibot inputs projected to JSON Schema
// for `--help` and `commands.md`.
import { defineBase } from '@celados/argc'
import { toJsonSchema } from '@valibot/to-json-schema'
import * as v from 'valibot'

export const base = defineBase({
	jsonSchema: (schema) =>
		toJsonSchema(schema as v.GenericSchema, { errorMode: 'ignore' }) as Record<
			string,
			unknown
		>,
})

export const serverField = v.pipe(v.string(), v.description('Server name'))

/** A server name or several, as a string or a list. */
export const serverListField = v.union([
	v.string(),
	v.pipe(v.array(v.string()), v.minLength(1)),
])

export function asList(value: string | readonly string[]): string[] {
	const list = typeof value === 'string' ? value.split(',') : [...value]
	return [...new Set(list.map((item) => item.trim()).filter(Boolean))]
}
