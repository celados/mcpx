/**
 * @file Files in the working directory. Every path resolves inside it
 * (symlinks included); mcpx's own state is refused with `PATH_DENIED`. Each
 * write is listed in `$mcpx.effects`. Text is UTF-8; pass
 * `{ encoding: 'base64' }` to write bytes. Reads stop at 2 MB
 * (`FILE_TOO_LARGE`): process a bigger file with your own tools. Media a tool
 * returned is already a file: its `path` is absolute, read it with your own
 * tools.
 */
import type { Call } from '@celados/argc-repl'

import { ReplError } from '@celados/argc-repl'
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from 'node:fs'
import { dirname } from 'node:path'

import type { McpxTurn } from './turn'

import { confine, shown } from './confine'

export type WriteOptions = {
	/** How `data` is encoded: `utf8` (default) or `base64` bytes. */
	encoding?: 'utf8' | 'base64'
}

export type Written = {
	/** Path relative to the working directory. */
	path: string
	bytes: number
}

export type Entry = {
	name: string
	type: 'file' | 'directory' | 'symlink' | 'other'
}

/** Reads larger than this would flood the turn's memory and output. */
const READ_LIMIT_BYTES = 2 * 1024 * 1024

function readCapped(call: Call<McpxTurn>, path: string): string {
	const target = confine(call.context, path)
	const size = statSync(target).size
	if (size > READ_LIMIT_BYTES)
		throw new ReplError(
			'FILE_TOO_LARGE',
			`${shown(call.context, target)} is ${size} bytes; mcpx.fs reads at most ${READ_LIMIT_BYTES} bytes.`,
			{
				hint: 'Process the file outside the REPL (jq, head, your own tools) and read the result.',
				data: {
					path: shown(call.context, target),
					bytes: size,
					limit: READ_LIMIT_BYTES,
				},
			},
		)
	return readFileSync(target, 'utf8')
}

/** Read a file (at most 2 MB) as UTF-8 text. */
export async function readText(
	call: Call<McpxTurn>,
	path: string,
): Promise<string> {
	call.check()
	return readCapped(call, path)
}

/** Read and parse a JSON file (at most 2 MB). */
export async function readJson(
	call: Call<McpxTurn>,
	path: string,
): Promise<unknown> {
	call.check()
	return JSON.parse(readCapped(call, path))
}

/**
 * Standard or URL-safe base64, padding and line breaks optional. `Buffer.from`
 * drops what it cannot decode, which would replace a file with less than the
 * caller passed.
 */
function decodeBase64(data: string): Uint8Array {
	const text = data.replace(/\s+/g, '')
	const body = text.replace(/=+$/, '')
	const padding = text.length - body.length
	const valid =
		/^(?:[A-Za-z0-9+/]*|[A-Za-z0-9_-]*)$/.test(body) &&
		body.length % 4 !== 1 &&
		(padding === 0 || (padding <= 2 && text.length % 4 === 0))
	if (!valid)
		throw new ReplError('INVALID_BASE64', 'data is not valid base64.', {
			hint: "Pass the encoded bytes alone (no `data:` prefix), or drop `encoding: 'base64'` to write text.",
		})
	return new Uint8Array(Buffer.from(body, 'base64'))
}

function write(
	call: Call<McpxTurn>,
	op: string,
	path: string,
	bytes: Uint8Array | string,
): Written {
	const target = confine(call.context, path)
	const size =
		typeof bytes === 'string' ? Buffer.byteLength(bytes) : bytes.byteLength
	const relative = shown(call.context, target)
	const reservation = call.effect({
		op,
		summary: { path: relative, bytes: size },
	})
	reservation.dispatch(() => {
		mkdirSync(dirname(target), { recursive: true })
		writeFileSync(target, bytes)
	})
	reservation.prove({ kind: 'applied' })
	return { path: relative, bytes: size }
}

/**
 * Create or replace a file, creating missing parent directories.
 * @effect write
 */
export async function writeFile(
	call: Call<McpxTurn>,
	path: string,
	data: string,
	options?: WriteOptions,
): Promise<Written> {
	call.check()
	const bytes = options?.encoding === 'base64' ? decodeBase64(data) : data
	return write(call, 'fs.writeFile', path, bytes)
}

/**
 * Write `value` as JSON (2-space indented), creating missing parent directories.
 * @effect write
 */
export async function writeJson(
	call: Call<McpxTurn>,
	path: string,
	value: unknown,
): Promise<Written> {
	call.check()
	const text = JSON.stringify(value, null, 2)
	if (text === undefined)
		throw new TypeError('writeJson: the value has no JSON form.')
	return write(call, 'fs.writeJson', path, `${text}\n`)
}

/** The entries of a directory (default: the working directory). */
export async function list(
	call: Call<McpxTurn>,
	path?: string,
): Promise<Entry[]> {
	call.check()
	return readdirSync(confine(call.context, path ?? '.'), {
		withFileTypes: true,
	}).map((entry) => ({
		name: entry.name,
		type: entry.isSymbolicLink()
			? 'symlink'
			: entry.isFile()
				? 'file'
				: entry.isDirectory()
					? 'directory'
					: 'other',
	}))
}

/** Whether a path exists. */
export async function exists(
	call: Call<McpxTurn>,
	path: string,
): Promise<boolean> {
	call.check()
	return existsSync(confine(call.context, path))
}
