import { ArgcError, domainError } from '@celados/argc'

import type { RuntimeErrorCode } from './runtime-protocol'

/** What the CLI knows about the request that failed, echoed on the error. */
export type RuntimeErrorMeta = {
	server?: string
	tool?: string
	account?: string
}

/**
 * The one translation from a Runtime failure (an `Error` whose `code` is a
 * `RuntimeErrorCode`, or a local transport failure) to the CLI's error
 * contract, so a tool call, a resync and an `@account.*` command report the
 * same condition with the same code and next step.
 *
 * `fallback` names everything the Runtime did not classify: `MCP_CALL_FAILED`
 * for a tool call, `RUNTIME_ERROR` elsewhere.
 */
export function mapRuntimeError(
	error: unknown,
	meta: RuntimeErrorMeta = {},
	fallback: 'MCP_CALL_FAILED' | 'RUNTIME_ERROR' = 'RUNTIME_ERROR',
): ArgcError {
	if (error instanceof ArgcError) return error
	const message = error instanceof Error ? error.message : String(error)
	const fields = definedFields(meta)
	switch (runtimeCode(error)) {
		case 'reauth-required':
			return domainError('REAUTH_REQUIRED', message, {
				...fields,
				...(meta.server ? { hint: loginCommand(meta) } : {}),
			})
		case 'timeout':
			return domainError('MCP_TIMEOUT', message, {
				...fields,
				retryable: true,
			})
		case 'cancelled':
			return domainError('CANCELLED', message, fields)
		default:
			return domainError(fallback, message, fields)
	}
}

function runtimeCode(error: unknown): RuntimeErrorCode | undefined {
	if (!error || typeof error !== 'object' || !('code' in error))
		return undefined
	const code = (error as { code?: unknown }).code
	return typeof code === 'string' ? (code as RuntimeErrorCode) : undefined
}

function loginCommand(meta: RuntimeErrorMeta): string {
	const account = meta.account ? `, account: '${meta.account}'` : ''
	return `mcpx @account.login "{ server: '${meta.server}'${account} }"`
}

function definedFields(meta: RuntimeErrorMeta): Record<string, string> {
	const fields: Record<string, string> = {}
	for (const [key, value] of Object.entries(meta))
		if (value !== undefined) fields[key] = value
	return fields
}
