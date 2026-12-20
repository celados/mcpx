import { describe, expect, it } from 'bun:test'

import { assembleSurface } from '../node_modules/@celados/argc-repl/src/surface'
import { serverDocHint } from '../src/repl/servers'

describe('dynamic REPL server surface', () => {
	it('assembles a v2 dynamic pack under the servers document prefix', async () => {
		const surface = await assembleSurface({
			root: 'mcpx',
			modules: {},
			dynamicModules: async () => ({
				packs: [
					{
						prefix: 'servers/',
						modules: { demo: { search: () => 'ok' } },
						bindings: {
							version: 2,
							root: 'mcpx',
							docPrefix: 'servers/',
							fingerprint: 'test',
							ops: [
								{
									op: 'demo.search',
									module: 'demo',
									path: ['search'],
									inject: false,
									signature: { params: [] },
									ref: 'servers/demo.d.ts::search',
								},
							],
							handles: [],
						},
					},
				],
			}),
		})

		expect(surface.ops.get('demo.search')?.ref).toBe(
			'servers/demo.d.ts::search',
		)
	})

	it('maps prefixed server refs while ignoring static document refs', () => {
		expect(serverDocHint('servers/demo.d.ts::search')).toBe(
			"mcpx tool.peek \"{ server: 'demo', tools: ['search'] }\"",
		)
		expect(serverDocHint('servers/demo::search')).toBe(
			"mcpx tool.peek \"{ server: 'demo', tools: ['search'] }\"",
		)
		expect(serverDocHint('demo::search')).toBe(
			"mcpx tool.peek \"{ server: 'demo', tools: ['search'] }\"",
		)
		expect(serverDocHint('fs.d.ts::writeFile')).toBeUndefined()
		expect(serverDocHint('commands.md::repl')).toBeUndefined()
	})
})
