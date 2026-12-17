// `bun run build`: the release `dist/mcpx`, one executable Bun bundle. Kept
// apart from vite.config.ts (lint/format) so checks never pay for the build.
// argc's plugin compiles src/docs, commands.md, repl.md and the REPL modules'
// `.d.ts` + bindings into the bundle; command groups and REPL modules stay
// lazily evaluated.
import { argc } from '@celados/argc/vite'
import { defineConfig } from 'vite-plus'

export default defineConfig({
	plugins: [argc({ entry: 'src/index.ts', target: 'node' })],
	ssr: { noExternal: true },
	build: {
		ssr: 'src/main.ts',
		// scripts/build.sh --outfile <dir>/<name>.
		outDir: process.env.MCPX_BUILD_OUTDIR ?? 'dist',
		emptyOutDir: false,
		minify: true,
		rolldownOptions: {
			// mcpx runs on Bun: `bun` and `bun:*` are the runtime's own.
			external: [/^bun(?::|$)/],
			output: {
				entryFileNames: process.env.MCPX_BUILD_ENTRY ?? 'mcpx',
				codeSplitting: false,
			},
		},
	},
})
