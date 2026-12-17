// The CLI's one door to mcpxd: every command and REPL call sends its intent
// through `runtime()`, which starts the daemon from this executable, shows
// progress on stderr and answers the daemon's interactive input requests.
import { domainError } from '@celados/argc'
import { confirm, isCancel, note, password, text } from '@clack/prompts'

import type { RegistryView } from './catalog'
import type {
	RuntimeFrame,
	RuntimeInputRequest,
	RuntimeIntent,
} from './runtime-protocol'
import type { RuntimeRegistrySnapshot } from './runtime-stores'

import { mapRuntimeError, type RuntimeErrorMeta } from './cli-errors'
import { requestRuntime } from './runtime-client'

/**
 * The executable mcpxd is started from: `dist/mcpx` in a release,
 * `src/main.ts` from source.
 */
function mainPath(): string {
	return Bun.main
}

type Intent = RuntimeIntent extends infer I
	? I extends RuntimeIntent
		? Omit<I, 'requestId'>
		: never
	: never

type RuntimeOptions = {
	signal?: AbortSignal
	/** `daemon.stop`: never start a daemon just to stop it. */
	start?: boolean
	/** Echoed on a mapped error (`$mcpx.error.server`). */
	meta?: RuntimeErrorMeta
	fallback?: 'MCP_CALL_FAILED' | 'RUNTIME_ERROR'
}

/** Send one intent to mcpxd; a failure arrives as the CLI's `ArgcError`. */
export async function runtime(
	intent: Intent,
	options: RuntimeOptions = {},
): Promise<unknown> {
	const full = { requestId: crypto.randomUUID(), ...intent } as RuntimeIntent
	try {
		return await requestRuntime(full, mainPath(), {
			onEvent: renderProgress,
			onInput: promptForInput,
			...(options.signal ? { signal: options.signal } : {}),
			...(options.start === false ? { start: false } : {}),
		})
	} catch (error) {
		throw mapRuntimeError(
			error,
			options.meta ?? intentMeta(full),
			options.fallback,
		)
	}
}

/** The registry snapshot: declarations plus cached schemas, no MCP traffic. */
export async function fetchRegistry(
	signal?: AbortSignal,
): Promise<RegistryView> {
	const snapshot = (await runtime(
		{ op: 'registrySnapshot' },
		signal ? { signal } : {},
	)) as RuntimeRegistrySnapshot
	return { servers: snapshot.servers }
}

/** List the servers' tools again now, then read the refreshed registry. */
export async function refreshSchemas(
	servers: string[],
	options: { account?: string; signal?: AbortSignal } = {},
): Promise<RegistryView> {
	await runtime(
		{
			op: 'syncSchemas',
			serverNames: servers,
			...(options.account ? { account: options.account } : {}),
		},
		{
			...(options.signal ? { signal: options.signal } : {}),
			meta: {
				...(servers.length === 1 ? { server: servers[0] } : {}),
				...(options.account ? { account: options.account } : {}),
			},
		},
	)
	return fetchRegistry(options.signal)
}

function intentMeta(intent: RuntimeIntent): RuntimeErrorMeta {
	const meta: RuntimeErrorMeta = {}
	if ('serverName' in intent && typeof intent.serverName === 'string')
		meta.server = intent.serverName
	if ('account' in intent && typeof intent.account === 'string')
		meta.account = intent.account
	return meta
}

// Progress goes to stderr so stdout stays the command's machine-readable result.
function renderProgress(frame: RuntimeFrame): void {
	if (frame.kind !== 'event' || frame.event.type !== 'progress') return
	if (!frame.event.message) return
	process.stderr.write(`mcpx: ${frame.event.message}\n`)
}

/** A provider without dynamic client registration needs a manual OAuth client. */
async function promptForInput(
	request: RuntimeInputRequest,
	signal: AbortSignal,
): Promise<unknown> {
	if (request.type !== 'oauth-client')
		return { cancelled: true, reason: 'Unsupported Runtime input request.' }
	if (!process.stdin.isTTY)
		return { cancelled: true, reason: 'Interactive terminal required.' }
	note(
		[
			'This OAuth server does not support dynamic client registration.',
			'Add and save this exact Redirect URL in the provider app settings.',
			`Redirect URL: ${request.redirectUri}`,
			`Authorization server: ${request.issuer}`,
			request.scopes.length
				? `Requested scopes: ${request.scopes.join(', ')}`
				: '',
		]
			.filter(Boolean)
			.join('\n'),
		`${request.serverName} OAuth client`,
	)
	const configured = await confirm({
		message: 'I have added and saved this exact Redirect URL',
		initialValue: false,
		signal,
	})
	if (isCancel(configured) || !configured) return { cancelled: true }
	const clientId = await text({
		message: 'OAuth client_id',
		signal,
		validate: (value) => (value?.trim() ? undefined : 'client_id is required.'),
	})
	if (isCancel(clientId)) return { cancelled: true }
	const clientSecret = await password({
		message: 'OAuth client_secret',
		signal,
		validate: (value) =>
			value?.trim() ? undefined : 'client_secret is required.',
	})
	if (isCancel(clientSecret)) return { cancelled: true }
	return { clientId: clientId.trim(), clientSecret: clientSecret.trim() }
}

/** A prompt the user cancelled. */
export function cancelled(message: string): Error {
	return domainError('CANCELLED', message)
}
