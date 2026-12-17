// Paths for `mcpx.fs`: every one resolves — symlinks included — inside the
// turn's working directory, and never into mcpx's own state directory.
import { domainError } from '@celados/argc'
import { existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs'
import {
	basename,
	dirname,
	isAbsolute,
	join,
	relative,
	resolve,
	sep,
} from 'node:path'

import type { McpxTurn } from './turn'

const MAX_HOPS = 40

function inside(parent: string, child: string): boolean {
	const rel = relative(parent, child)
	return (
		rel === '' ||
		(!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
	)
}

/** The canonical path of `target`, following symlinks in every existing segment. */
function canonical(target: string, hops = 0): string {
	if (hops > MAX_HOPS) throw denied(target, 'too many symlinks')
	let head = target
	const tail: string[] = []
	while (!existsSync(head)) {
		// A dangling symlink still decides where a write lands.
		let link: string | undefined
		try {
			if (lstatSync(head).isSymbolicLink()) link = readlinkSync(head)
		} catch {
			// Not there at all.
		}
		if (link !== undefined)
			return canonical(
				join(resolve(dirname(head), link), ...tail.reverse()),
				hops + 1,
			)
		const parent = dirname(head)
		if (parent === head) break
		tail.push(basename(head))
		head = parent
	}
	return join(realpathSync.native(head), ...tail.reverse())
}

function denied(path: string, reason: string): Error {
	return domainError('PATH_DENIED', `${path}: ${reason}.`, {
		hint: 'Use a relative path inside the working directory.',
	})
}

/** The real path `path` names, or `PATH_DENIED`. */
export function confine(turn: McpxTurn, path: string): string {
	if (typeof path !== 'string' || !path || path.includes('\0'))
		throw denied(String(path), 'not a path')
	const real = canonical(resolve(turn.root, path))
	if (!inside(turn.root, real))
		throw denied(path, 'outside the working directory')
	if (inside(turn.denied, real)) throw denied(path, "inside mcpx's own state")
	return real
}

/** The path as the guest sees it: relative to the working directory. */
export function shown(turn: McpxTurn, real: string): string {
	return relative(turn.root, real) || '.'
}

/** The turn's roots, canonical so boundary checks compare like with like. */
export function turnRoots(cwd: string, state: string): McpxTurn {
	return { root: canonical(cwd), denied: canonical(state) }
}
