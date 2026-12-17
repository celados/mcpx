// An MCP tool result as the value a REPL call returns: `structuredContent`
// when the server gave one, else each content part as data — JSON text
// parsed, plain text as a string, media saved to a file and returned as
// `{ kind: 'file', path, mimeType, bytes }`. One part returns itself; several
// return an array. `{ raw: true }` callers get the MCP result untouched.
import { domainError } from '@celados/argc'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import type { McpNotification } from './daemon-protocol'

type McpContent = Record<string, unknown> & {
	type?: unknown
	text?: unknown
	data?: unknown
	blob?: unknown
	mimeType?: unknown
	uri?: unknown
	resource?: unknown
}

type McpToolResult = {
	content?: McpContent[]
	structuredContent?: unknown
	isError?: unknown
	_meta?: unknown
}

/** A media part, saved where the caller can read it. */
type SavedFile = {
	kind: 'file'
	path: string
	mimeType?: string
	bytes: number
	uri?: string
}

/** What the Runtime answers a `call` intent with. */
export type RuntimeCallResponse = {
	result: unknown
	notifications: McpNotification[]
	toolsChanged?: boolean
	/** The Runtime re-listed the tools after `toolsChanged`. */
	toolsRefreshed?: boolean
	account?: string
}

export function isRuntimeCallResponse(
	value: unknown,
): value is RuntimeCallResponse {
	return (
		isRecord(value) && 'result' in value && Array.isArray(value.notifications)
	)
}

export function isMcpToolResult(value: unknown): value is McpToolResult {
	return (
		isRecord(value) &&
		(Array.isArray(value.content) || 'structuredContent' in value)
	)
}

/**
 * The JS value of a successful tool result. An `isError` result throws
 * `MCP_TOOL_ERROR` with the server's own text.
 */
export async function toolResultValue(
	result: unknown,
	meta: { server: string; tool: string; account?: string },
): Promise<unknown> {
	if (!isMcpToolResult(result)) return result
	if (result.isError === true) {
		const text = errorText(result)
		throw domainError(
			'MCP_TOOL_ERROR',
			meta.account ? `[account ${meta.account}] ${text}` : text,
			definedFields(meta),
		)
	}
	if (
		result.structuredContent !== undefined &&
		result.structuredContent !== null
	)
		return result.structuredContent
	const parts = await Promise.all((result.content ?? []).map(contentValue))
	if (parts.length === 0) return undefined
	return parts.length === 1 ? parts[0] : parts
}

function errorText(result: McpToolResult): string {
	const texts = (result.content ?? [])
		.map((item) => (typeof item.text === 'string' ? item.text : undefined))
		.filter((text): text is string => !!text)
	if (texts.length) return texts.join('\n')
	if (result.structuredContent !== undefined)
		return JSON.stringify(result.structuredContent)
	return 'The MCP tool returned an error.'
}

async function contentValue(item: McpContent): Promise<unknown> {
	switch (item.type) {
		case 'text':
			return typeof item.text === 'string' ? textValue(item.text) : item
		case 'image':
		case 'audio':
			return saveBinary(item)
		case 'resource': {
			const resource = isRecord(item.resource)
				? (item.resource as McpContent)
				: undefined
			if (!resource) return item
			if (typeof resource.text === 'string')
				return omitUndefined({
					kind: 'resource',
					uri: resource.uri,
					mimeType: resource.mimeType,
					text: textValue(resource.text),
				})
			return saveBinary(resource)
		}
		case 'resource_link':
			return omitUndefined({
				kind: 'link',
				uri: item.uri,
				name: item.name,
				title: item.title,
				description: item.description,
				mimeType: item.mimeType,
				size: item.size,
			})
		default:
			return item
	}
}

/** JSON text as data; anything else stays a string. */
function textValue(text: string): unknown {
	const trimmed = text.trim()
	if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return text
	try {
		return JSON.parse(trimmed)
	} catch {
		return text
	}
}

async function saveBinary(content: McpContent): Promise<SavedFile> {
	const bytes = contentBytes(content)
	const mimeType =
		typeof content.mimeType === 'string' ? content.mimeType : undefined
	const hash = createHash('sha256').update(bytes).digest('hex')
	const filePath = path.join(
		tmpdir(),
		`mcpx-${hash.slice(0, 32)}${extensionForMimeType(mimeType)}`,
	)
	await fs.writeFile(filePath, bytes)
	const saved: SavedFile = { kind: 'file', path: filePath, bytes: bytes.length }
	if (mimeType) saved.mimeType = mimeType
	if (typeof content.uri === 'string') saved.uri = content.uri
	return saved
}

function contentBytes(content: McpContent): Buffer {
	if (typeof content.data === 'string')
		return Buffer.from(content.data, 'base64')
	if (typeof content.blob === 'string')
		return Buffer.from(content.blob, 'base64')
	if (typeof content.text === 'string') return Buffer.from(content.text, 'utf8')
	return Buffer.from(JSON.stringify(content, null, 2), 'utf8')
}

const EXTENSIONS: Record<string, string> = {
	'image/png': '.png',
	'image/jpeg': '.jpg',
	'image/jpg': '.jpg',
	'image/svg+xml': '.svg',
	'image/webp': '.webp',
	'image/gif': '.gif',
	'audio/mpeg': '.mp3',
	'audio/wav': '.wav',
	'audio/ogg': '.ogg',
	'video/mp4': '.mp4',
	'application/pdf': '.pdf',
	'application/json': '.json',
	'text/plain': '.txt',
}

function extensionForMimeType(mimeType: string | undefined): string {
	return (mimeType && EXTENSIONS[mimeType]) ?? '.bin'
}

/**
 * One short line per notification method for `$mcpx.notices`: progress shows
 * its last step, other methods their params (clipped). The full list stays
 * with the Runtime's buffer; an oversize batch names its saved file.
 */
export function notificationNotices(
	label: string,
	notifications: readonly McpNotification[],
): string[] {
	const byMethod = new Map<string, McpNotification[]>()
	for (const notification of notifications) {
		const list = byMethod.get(notification.method) ?? []
		list.push(notification)
		byMethod.set(notification.method, list)
	}
	const lines: string[] = []
	for (const [method, list] of byMethod) {
		const last = list.at(-1)!
		const count = list.reduce(
			(total, item) =>
				total +
				1 +
				((item as { aggregatedCount?: number }).aggregatedCount ?? 0),
			0,
		)
		if (method === '$oversize') {
			const savedTo = (last.params as { savedTo?: string } | undefined)?.savedTo
			lines.push(`${label}: notifications too large, saved to ${savedTo}`)
		} else if (method === 'notifications/tools/list_changed') {
			continue
		} else if (method === 'notifications/progress') {
			const params = last.params as {
				progress?: number
				total?: number
				message?: string
			}
			const step =
				params.total === undefined
					? `${params.progress}`
					: `${params.progress}/${params.total}`
			lines.push(
				`${label}: progress ${step}${params.message ? ` ${params.message}` : ''}${count > 1 ? ` (${count} updates)` : ''}`,
			)
		} else {
			const params =
				last.params === undefined
					? ''
					: ` ${clip(JSON.stringify(last.params), 200)}`
			lines.push(`${label}: ${method}${count > 1 ? ` ×${count}` : ''}${params}`)
		}
	}
	return lines
}

function clip(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value)
}

function omitUndefined(
	value: Record<string, unknown>,
): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(value).filter(([, item]) => item !== undefined),
	)
}

function definedFields(meta: Record<string, string | undefined>) {
	const fields: Record<string, string> = {}
	for (const [key, value] of Object.entries(meta))
		if (value !== undefined) fields[key] = value
	return fields
}
