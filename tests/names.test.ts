import { describe, expect, it } from 'bun:test'

import { assertServerName, assignJsNames, toJsName } from '../src/names'

describe('REPL names', () => {
	it('maps MCP tool names to JS identifiers', () => {
		expect(toJsName('list-issues')).toBe('list_issues')
		expect(toJsName('query.error_tracking')).toBe('query_error_tracking')
		expect(toJsName('2fa')).toBe('t_2fa')
		expect(toJsName('getUser')).toBe('getUser')
	})

	it('maps server names to REPL module keys', () => {
		expect(toJsName('cf-docs', 'server')).toBe('cf_docs')
		expect(toJsName('Sentry', 'server')).toBe('sentry')
	})

	it('disambiguates collisions; a literal identifier keeps its name', () => {
		const names = assignJsNames(['get-user', 'get_user', 'get.user'])
		expect(names.get('get_user')).toBe('get_user')
		expect([names.get('get-user'), names.get('get.user')]).toEqual([
			'get_user_2',
			'get_user_3',
		])
	})

	it('reserves static modules and prototype keys', () => {
		const servers = assignJsNames(['fs', 'constructor'], {
			kind: 'server',
			reserved: ['fs'],
		})
		expect(servers.get('fs')).toBe('fs_2')
		expect(servers.get('constructor')).toBe('constructor_2')
	})

	it('validates server names', () => {
		expect(assertServerName('add')).toBe('add')
		expect(() => assertServerName('@add')).toThrow(/Invalid server name/)
	})
})
