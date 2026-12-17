import { compileDocs, type CompiledDocIndex } from '@celados/argc'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

// Bun macro: runs at bundle time (and at transpile time for source runs), so
// the compiled guides are inlined into `dist/mcpx` as plain data. The command
// tree is per-user (registered MCP servers), so `commands.md` is not here:
// argc projects it from the live router at run time and merges it in.
export function embedDocs(): CompiledDocIndex {
	const dir = join(import.meta.dir, 'docs')
	const files: Record<string, string> = {}
	for (const name of readdirSync(dir).sort()) {
		if (name.endsWith('.md'))
			files[name] = readFileSync(join(dir, name), 'utf8')
	}
	return compileDocs(files)
}
