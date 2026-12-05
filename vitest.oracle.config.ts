import { defineConfig } from 'vitest/config'

export default defineConfig({
	test: {
		name: 'oracles',
		include: ['tests/oracle/**/*.oracle.ts'],
		exclude: [
			'**/node_modules/**',
			'**/dist/**',
			'**/dist-bun/**',
			'**/.worktrees/**',
			'**/.scratch/**',
		],
		environment: 'node',
	},
})
