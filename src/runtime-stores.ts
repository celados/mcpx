import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

import type { OAuthGrant } from './oauth'
import type {
	AccountSelection,
	HttpServerConfig,
	ServerConfig,
	ServerRefreshStatus,
	StdioServerConfig,
	ToolDefinition,
} from './types'

import { DEFAULT_ACCOUNT, assignCommandNames } from './names'

const STATE_DIR = 'state-v2'
const REGISTRY_FILE = 'registry.json'
const CREDENTIALS_FILE = 'credentials.json'
const SCHEMAS_FILE = 'schema-cache.json'
const TRANSACTION_FILE = 'transaction.json'
const LEGACY_REGISTRY_FILE = 'servers.json'
const LEGACY_CREDENTIALS_FILE = 'tokens.json'
const LEGACY_REGISTRY_BACKUP = 'servers.v1.backup.json'
const LEGACY_CREDENTIALS_BACKUP = 'tokens.v1.backup.json'

export type BearerSource = { kind: 'env'; name: string } | { kind: 'stored' }

/**
 * Only credentialed HTTP servers hold Accounts (ADR 0012). An `oauth` server
 * with no Accounts has not signed in yet; its pin names the Account the first
 * sign-in creates.
 */
export type DeclaredAuth =
	| { kind: 'none' }
	| { kind: 'oauth'; accounts: string[]; selection: AccountSelection }
	| {
			kind: 'bearer'
			accounts: string[]
			sources: Record<string, BearerSource>
			selection: AccountSelection
	  }

export type DeclaredHttpServer = Omit<
	HttpServerConfig,
	| 'headers'
	| 'tools'
	| 'description'
	| 'discoveredAt'
	| 'refreshStatus'
	| 'auth'
> & { auth: DeclaredAuth }

type DeclaredStdioServer = Omit<
	StdioServerConfig,
	'env' | 'tools' | 'description' | 'discoveredAt' | 'refreshStatus'
>

export type DeclaredServer = DeclaredHttpServer | DeclaredStdioServer

export type DeclaredRegistry = {
	version: 3
	servers: Record<string, DeclaredServer>
}

/** One OAuth server's credentials: a grant per Account. */
export type OAuthServerCredentials = {
	/** A manual client (fixed redirect URI) that every Account reuses. */
	client?: NonNullable<OAuthGrant['client']>
	accounts: Record<string, OAuthGrant>
}

export type CredentialState = {
	version: 4
	/** Keyed by server, then Account: the Credential Identity (ADR 0012). */
	oauth: Record<string, OAuthServerCredentials>
	/** Stored bearer values, keyed by server, then Account. */
	bearer: Record<string, Record<string, string>>
	headers: Record<string, Record<string, string>>
	stdioEnv: Record<string, Record<string, string>>
}

export type ServerSchemaState = {
	discoveredAt?: string
	/** The server's own one-line description from its last listing. */
	description?: string
	tools?: ToolDefinition[]
	refreshStatus?: ServerRefreshStatus
	dirty?: boolean
}

export type SchemaCache = {
	version: 1
	servers: Record<string, ServerSchemaState>
}

export type RuntimeRegistrySnapshot = {
	version: 2
	servers: Record<string, DeclaredServer & ServerSchemaState>
}

type JsonStore<T> = {
	read: () => Promise<T>
}

export type RuntimeState = {
	registry: DeclaredRegistry
	credentials: CredentialState
	schemas: SchemaCache
}

export type RuntimeStores = {
	registry: JsonStore<DeclaredRegistry>
	credentials: JsonStore<CredentialState>
	schemas: JsonStore<SchemaCache>
	readState: () => Promise<RuntimeState>
	updateState: <T>(
		update: (state: RuntimeState) => T | Promise<T>,
	) => Promise<T>
	readSnapshot: () => Promise<RuntimeRegistrySnapshot>
	upsertServer: (
		name: string,
		server: ServerConfig,
		options?: { account?: string },
	) => Promise<void>
	removeServers: (
		names: string[],
	) => Promise<Array<{ server: string; tokenRemoved: boolean }>>
}

type LegacyOAuthToken = {
	accessToken: string
	tokenType: string
	clientId?: string
	clientSecretKey?: string
	refreshToken?: string
	expiresAt?: string
	scope?: string
}

type LegacyCredentials = {
	version: 1
	oauth: Record<string, LegacyOAuthToken>
	oauthClientSecrets?: Record<string, string>
}

/** A pre-registry-v2 `servers.json` declaration; secrets inline. */
type LegacyServer = Record<string, unknown> & {
	transport?: 'http' | 'stdio'
	headers?: Record<string, string>
	env?: Record<string, string>
	tools?: ToolDefinition[]
	description?: string
	discoveredAt?: string
	refreshStatus?: ServerRefreshStatus
	auth?: {
		kind: string
		credentials?: Array<
			{ kind: 'env'; name: string } | { kind: 'literal'; value: string }
		>
	}
}

type LegacyRegistry = { version: 1; servers: Record<string, LegacyServer> }

/** Registry v2: one credential per server, bearer values under flat keys. */
type RegistryV2 = {
	version: 2
	servers: Record<string, Record<string, unknown>>
}

type CredentialStateV3 = {
	version: 3
	oauth: Record<string, OAuthGrant>
	bearer: Record<string, string>
	headers: Record<string, Record<string, string>>
	stdioEnv?: Record<string, Record<string, string>>
}

/** The pre-SDK credential generation: tokens keyed by `server:issuer`. */
type CredentialStateV2 = Omit<CredentialStateV3, 'version' | 'oauth'> & {
	version: 2
	oauth: Record<string, LegacyOAuthToken>
	oauthClientSecrets: Record<string, string>
}

// Matches the redirect URI manual clients were registered with.
const MANUAL_REDIRECT_URI = 'http://127.0.0.1:65245/callback'

export async function openRuntimeStores(root: string): Promise<RuntimeStores> {
	const stateDir = path.join(root, STATE_DIR)
	await cleanupUnpublishedMigrations(root)
	if (!(await exists(stateDir))) await migrateLegacyState(root, stateDir)
	await recoverTransaction(stateDir)
	const paths = statePaths(stateDir)
	await upgradeState(paths)
	await archiveLegacyFiles(root)

	let tail = Promise.resolve()
	let poison: Error | undefined
	const exclusive = <T>(operation: () => Promise<T>): Promise<T> => {
		const guarded = () => {
			if (poison) throw poison
			return operation()
		}
		const result = tail.then(guarded, guarded)
		tail = result.then(
			() => undefined,
			() => undefined,
		)
		return result
	}
	const readState = () => readRuntimeState(paths)
	const commitState = async (state: RuntimeState) => {
		try {
			await commitRuntimeState(paths, state)
		} catch (error) {
			poison = new Error(
				'Runtime stores are unavailable after an unrecoverable commit failure.',
				{ cause: error },
			)
			throw poison
		}
	}
	const registry = serializedJsonStore<DeclaredRegistry>(
		paths.registry,
		exclusive,
	)
	const credentials = serializedJsonStore<CredentialState>(
		paths.credentials,
		exclusive,
	)
	const schemas = serializedJsonStore<SchemaCache>(paths.schemas, exclusive)
	const updateState = <T>(
		update: (state: RuntimeState) => T | Promise<T>,
	): Promise<T> =>
		exclusive(async () => {
			const state = await readState()
			const result = await update(state)
			await commitState(state)
			return result
		})

	return {
		registry,
		credentials,
		schemas,
		readState: () => exclusive(readState),
		updateState,
		readSnapshot: () =>
			exclusive(async () => {
				const { registry: declarations, schemas: cache } = await readState()
				const servers: RuntimeRegistrySnapshot['servers'] = {}
				for (const [name, server] of Object.entries(declarations.servers)) {
					servers[name] = { ...server, ...cache.servers[name] }
				}
				return { version: 2, servers }
			}),
		upsertServer: (name, server, options = {}) =>
			updateState((state) => {
				const {
					registry: declared,
					credentials: secrets,
					schemas: cache,
				} = state
				// A re-added server starts new credentials, like a new declaration.
				forgetCredentials(secrets, name)
				declared.servers[name] = declareServer(name, server, secrets, options)
				const schema = observedState(server)
				if (schema) cache.servers[name] = schema
				else delete cache.servers[name]
				sweepUnreferencedCredentials(state)
			}),
		removeServers: (names) =>
			updateState((state) => {
				const {
					registry: declared,
					credentials: secrets,
					schemas: cache,
				} = state
				const removed: Array<{ server: string; tokenRemoved: boolean }> = []
				for (const name of names) {
					if (!declared.servers[name]) continue
					const tokenRemoved =
						Object.keys(secrets.oauth[name]?.accounts ?? {}).length > 0
					delete declared.servers[name]
					delete cache.servers[name]
					forgetCredentials(secrets, name)
					removed.push({ server: name, tokenRemoved })
				}
				return removed
			}),
	}
}

function forgetCredentials(secrets: CredentialState, name: string): void {
	delete secrets.oauth[name]
	delete secrets.bearer[name]
	delete secrets.headers[name]
	delete secrets.stdioEnv[name]
}

/** Splits a discovered server into its declaration and its secrets. */
function declareServer(
	name: string,
	server: ServerConfig,
	secrets: CredentialState,
	options: { account?: string },
): DeclaredServer {
	if (server.transport === 'stdio') {
		const { env, tools, description, discoveredAt, refreshStatus, ...rest } =
			server
		if (env && Object.keys(env).length > 0) secrets.stdioEnv[name] = env
		return rest
	}
	const {
		headers,
		tools,
		description,
		discoveredAt,
		refreshStatus,
		auth,
		...rest
	} = server
	if (headers && Object.keys(headers).length > 0)
		secrets.headers[name] = headers
	if (auth.kind === 'none') return { ...rest, auth: { kind: 'none' } }
	if (auth.kind === 'oauth')
		return {
			...rest,
			auth: {
				kind: 'oauth',
				accounts: [],
				selection: {
					strategy: 'pinned',
					account: options.account ?? DEFAULT_ACCOUNT,
				},
			},
		}
	const sources: Record<string, BearerSource> = {}
	for (const { name: account, credential } of auth.accounts) {
		if (credential.kind === 'env') {
			sources[account] = credential
		} else {
			sources[account] = { kind: 'stored' }
			;(secrets.bearer[name] ??= {})[account] = credential.value
		}
	}
	return {
		...rest,
		auth: {
			kind: 'bearer',
			accounts: auth.accounts.map((account) => account.name),
			sources,
			selection: auth.selection,
		},
	}
}

function observedState(server: ServerConfig): ServerSchemaState | undefined {
	const schema: ServerSchemaState = {}
	if (server.discoveredAt) schema.discoveredAt = server.discoveredAt
	if (server.description) schema.description = server.description
	if (server.refreshStatus) schema.refreshStatus = server.refreshStatus
	if (server.tools && server.tools.length > 0)
		schema.tools = normalizeTools(server.tools)
	return Object.keys(schema).length > 0 ? schema : undefined
}

async function cleanupUnpublishedMigrations(root: string): Promise<void> {
	// Runtime startup ownership makes every staging directory here an abandoned transaction.
	const entries = await fs
		.readdir(root, { withFileTypes: true })
		.catch((error) => {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
			throw error
		})
	await Promise.all(
		entries
			.filter(
				(entry) =>
					entry.isDirectory() && entry.name.startsWith(`.${STATE_DIR}.`),
			)
			.map((entry) =>
				fs.rm(path.join(root, entry.name), { recursive: true, force: true }),
			),
	)
}

/**
 * Publishes the v1 `servers.json` / `tokens.json` pair as the oldest state-v2
 * generation (registry v2, credentials v2); `upgradeState` takes it from there.
 */
async function migrateLegacyState(
	root: string,
	stateDir: string,
): Promise<void> {
	const registry = (await readOptionalJson<LegacyRegistry>(
		path.join(root, LEGACY_REGISTRY_FILE),
	)) ?? { version: 1, servers: {} }
	const credentials = (await readOptionalJson<LegacyCredentials>(
		path.join(root, LEGACY_CREDENTIALS_FILE),
	)) ?? { version: 1, oauth: {} }
	const migrated = splitLegacyState(registry, credentials)
	const stagingDir = path.join(root, `.${STATE_DIR}.${randomUUID()}`)

	await fs.mkdir(stagingDir, { recursive: true, mode: 0o700 })
	try {
		await Promise.all([
			writeJson(path.join(stagingDir, REGISTRY_FILE), migrated.registry),
			writeJson(path.join(stagingDir, CREDENTIALS_FILE), migrated.credentials),
			writeJson(path.join(stagingDir, SCHEMAS_FILE), migrated.schemas),
		])
		// Directory publication is the commit point, so readers never see a subset.
		await fs.rename(stagingDir, stateDir)
	} catch (error) {
		await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {})
		throw error
	}
}

function splitLegacyState(
	registry: LegacyRegistry,
	legacyCredentials: LegacyCredentials,
): {
	registry: RegistryV2
	credentials: CredentialStateV2
	schemas: SchemaCache
} {
	const declarations: RegistryV2 = { version: 2, servers: {} }
	const credentials: CredentialStateV2 = {
		version: 2,
		oauth: legacyCredentials.oauth,
		oauthClientSecrets: legacyCredentials.oauthClientSecrets ?? {},
		bearer: {},
		headers: {},
		stdioEnv: {},
	}
	const schemas: SchemaCache = { version: 1, servers: {} }

	for (const [name, server] of Object.entries(registry.servers)) {
		const {
			headers,
			env,
			tools,
			description,
			discoveredAt,
			refreshStatus,
			...declared
		} = server
		if (server.transport === 'stdio') {
			declarations.servers[name] = declared
			if (env && Object.keys(env).length > 0) credentials.stdioEnv![name] = env
		} else {
			declarations.servers[name] = {
				...declared,
				auth: migrateLegacyBearer(name, server, credentials),
			}
			if (headers && Object.keys(headers).length > 0)
				credentials.headers[name] = headers
		}
		const schema = observedState({
			transport: 'stdio',
			command: '',
			tools,
			description,
			discoveredAt,
			refreshStatus,
		})
		if (schema) schemas.servers[name] = schema
	}

	return { registry: declarations, credentials, schemas }
}

function migrateLegacyBearer(
	name: string,
	server: LegacyServer,
	credentials: Pick<CredentialStateV2, 'bearer'>,
): unknown {
	if (server.auth?.kind !== 'bearer') return server.auth
	return {
		...server.auth,
		credentials: (server.auth.credentials ?? []).map((credential, index) => {
			if (credential.kind === 'env') return credential
			const key = `${name}:bearer:${index}`
			credentials.bearer[key] = credential.value
			return { kind: 'stored' as const, key }
		}),
	}
}

function normalizeTools(tools: ToolDefinition[]): ToolDefinition[] {
	const commandNames = assignCommandNames(tools.map((tool) => tool.name))
	return tools.map((tool) => {
		const { outputSchema: _outputSchema, ...rest } = tool as ToolDefinition & {
			outputSchema?: unknown
		}
		return {
			...rest,
			commandName: commandNames.get(tool.name) ?? tool.name,
		}
	})
}

function serializedJsonStore<T>(
	filePath: string,
	exclusive: <R>(operation: () => Promise<R>) => Promise<R>,
): JsonStore<T> {
	return {
		read: () => exclusive(() => readJson<T>(filePath)),
	}
}

type RuntimeStatePaths = {
	registry: string
	credentials: string
	schemas: string
	transaction: string
}

function statePaths(stateDir: string): RuntimeStatePaths {
	return {
		registry: path.join(stateDir, REGISTRY_FILE),
		credentials: path.join(stateDir, CREDENTIALS_FILE),
		schemas: path.join(stateDir, SCHEMAS_FILE),
		transaction: path.join(stateDir, TRANSACTION_FILE),
	}
}

async function readRuntimeState(
	paths: RuntimeStatePaths,
): Promise<RuntimeState> {
	const [registry, credentials, schemas] = await Promise.all([
		readJson<DeclaredRegistry>(paths.registry),
		readJson<CredentialState>(paths.credentials),
		readJson<SchemaCache>(paths.schemas),
	])
	return { registry, credentials, schemas }
}

async function commitRuntimeState(
	paths: RuntimeStatePaths,
	state: unknown,
	publish: StatePublisher = publishRuntimeState,
): Promise<void> {
	// The journal makes a multi-file commit recoverable after any process crash.
	await atomicWriteJson(paths.transaction, state)
	try {
		await publish(paths, state as RuntimeState)
	} catch {
		// Do not permit a mixed generation to feed the next transaction in this process.
		await publish(paths, state as RuntimeState)
	}
	await fs.rm(paths.transaction)
}

type StatePublisher = (
	paths: RuntimeStatePaths,
	state: RuntimeState,
) => Promise<void>

async function publishRuntimeState(
	paths: RuntimeStatePaths,
	state: RuntimeState,
): Promise<void> {
	await Promise.all([
		atomicWriteJson(paths.registry, state.registry),
		atomicWriteJson(paths.credentials, state.credentials),
		atomicWriteJson(paths.schemas, state.schemas),
	])
}

async function recoverTransaction(stateDir: string): Promise<void> {
	const paths = statePaths(stateDir)
	const state = await readOptionalJson<RuntimeState>(paths.transaction)
	if (!state) return
	await Promise.all([
		atomicWriteJson(paths.registry, state.registry),
		atomicWriteJson(paths.credentials, state.credentials),
		atomicWriteJson(paths.schemas, state.schemas),
	])
	await fs.rm(paths.transaction)
}

/**
 * Drops credentials no declaration refers to: grants of undeclared Accounts,
 * stored bearer values without a `stored` source, and OAuth credentials of
 * servers that are not OAuth. A `none` server keeps nothing: its first grant
 * declares it OAuth in the same commit.
 */
function sweepUnreferencedCredentials(state: RuntimeState): void {
	const { registry, credentials } = state
	for (const [name, entry] of Object.entries(credentials.oauth)) {
		const server = registry.servers[name]
		if (
			!server ||
			server.transport === 'stdio' ||
			server.auth.kind !== 'oauth'
		) {
			delete credentials.oauth[name]
			continue
		}
		const declared = new Set(server.auth.accounts)
		for (const account of Object.keys(entry.accounts))
			if (!declared.has(account)) delete entry.accounts[account]
	}
	for (const [name, values] of Object.entries(credentials.bearer)) {
		const server = registry.servers[name]
		if (
			!server ||
			server.transport === 'stdio' ||
			server.auth.kind !== 'bearer'
		) {
			delete credentials.bearer[name]
			continue
		}
		const sources = server.auth.sources
		for (const account of Object.keys(values))
			if (
				!Object.hasOwn(sources, account) ||
				sources[account]?.kind !== 'stored'
			)
				delete values[account]
	}
}

/** Brings a published state directory to the current generation in one commit. */
async function upgradeState(paths: RuntimeStatePaths): Promise<void> {
	const raw = (await readRuntimeState(paths)) as unknown as {
		registry: {
			version: number
			servers: Record<string, Record<string, unknown>>
		}
		credentials: { version: number }
		schemas: SchemaCache
	}
	if (raw.registry.version === 3 && raw.credentials.version === 4) return
	let credentials = raw.credentials as
		| CredentialStateV2
		| CredentialStateV3
		| CredentialState
	if (credentials.version === 2)
		credentials = upgradeOAuthTokens(raw.registry as RegistryV2, credentials)
	if (credentials.version === 3) {
		const upgraded = upgradeToAccounts(raw.registry as RegistryV2, credentials)
		await commitRuntimeState(paths, { ...upgraded, schemas: raw.schemas })
	}
}

/**
 * Moves pre-SDK OAuth tokens into per-server grants in the SDK's shapes
 * (credentials v2 → v3), normalizing legacy OAuth declarations in place.
 */
function upgradeOAuthTokens(
	registry: RegistryV2,
	legacy: CredentialStateV2,
): CredentialStateV3 {
	const oauth: CredentialStateV3['oauth'] = {}
	for (const [name, server] of Object.entries(registry.servers)) {
		if (server.transport === 'stdio') continue
		const auth = server.auth as { kind: string; tokenKey?: string }
		if (auth.kind === 'oauth-token') {
			server.auth = { kind: 'oauth' }
			const token = auth.tokenKey ? legacy.oauth[auth.tokenKey] : undefined
			if (token) oauth[name] = grantFromLegacyToken(token, legacy)
		} else if (auth.kind === 'oauth') {
			server.auth = { kind: 'oauth' }
		} else if (auth.kind === 'unknown') {
			// The next 401 challenge decides; a stale guess must not block Calls.
			server.auth = { kind: 'none' }
		}
	}
	return {
		version: 3,
		oauth,
		bearer: legacy.bearer,
		headers: legacy.headers,
		stdioEnv: legacy.stdioEnv ?? {},
	}
}

/**
 * Gives every credentialed server its Accounts (registry v2 → v3, credentials
 * v3 → v4, ADR 0012): an OAuth grant becomes Account `default`, pinned; one
 * bearer value becomes `default`, pinned; several become `1..n`, round-robin.
 */
function upgradeToAccounts(
	registry: RegistryV2,
	legacy: CredentialStateV3,
): { registry: DeclaredRegistry; credentials: CredentialState } {
	const servers: DeclaredRegistry['servers'] = {}
	const credentials: CredentialState = {
		version: 4,
		oauth: {},
		bearer: {},
		headers: legacy.headers,
		stdioEnv: legacy.stdioEnv ?? {},
	}
	const pinned = (account: string): AccountSelection => ({
		strategy: 'pinned',
		account,
	})
	for (const [name, server] of Object.entries(registry.servers)) {
		if (server.transport === 'stdio') {
			servers[name] = server as DeclaredServer
			continue
		}
		const auth = (server.auth ?? { kind: 'none' }) as {
			kind: string
			credentials?: Array<
				{ kind: 'env'; name: string } | { kind: 'stored'; key: string }
			>
		}
		const http = server as DeclaredHttpServer
		const grant = Object.hasOwn(legacy.oauth, name)
			? legacy.oauth[name]
			: undefined
		if (auth.kind === 'bearer') {
			const values = auth.credentials ?? []
			const names =
				values.length === 1
					? [DEFAULT_ACCOUNT]
					: values.map((_value, index) => String(index + 1))
			const sources: Record<string, BearerSource> = {}
			values.forEach((value, index) => {
				const account = names[index]!
				if (value.kind === 'env') {
					sources[account] = { kind: 'env', name: value.name }
					return
				}
				const stored = legacy.bearer[value.key]
				if (stored === undefined) return
				sources[account] = { kind: 'stored' }
				;(credentials.bearer[name] ??= {})[account] = stored
			})
			const accounts = names.filter((account) =>
				Object.hasOwn(sources, account),
			)
			servers[name] = {
				...http,
				auth: {
					kind: 'bearer',
					accounts,
					sources,
					selection:
						accounts.length > 1
							? { strategy: 'round-robin' }
							: pinned(accounts[0] ?? DEFAULT_ACCOUNT),
				},
			}
		} else if (auth.kind === 'oauth' || grant) {
			// A `none` server holding a grant was mid-promotion (ADR 0009).
			servers[name] = {
				...http,
				auth: {
					kind: 'oauth',
					accounts: grant ? [DEFAULT_ACCOUNT] : [],
					selection: pinned(DEFAULT_ACCOUNT),
				},
			}
			if (grant) credentials.oauth[name] = splitGrant(grant, DEFAULT_ACCOUNT)
		} else {
			servers[name] = { ...http, auth: { kind: 'none' } }
		}
	}
	return { registry: { version: 3, servers }, credentials }
}

/** A manual client belongs to the server; everything else to the Account. */
function splitGrant(
	grant: OAuthGrant,
	account: string,
): OAuthServerCredentials {
	if (grant.client?.registration !== 'manual')
		return { accounts: { [account]: grant } }
	const { client, ...rest } = grant
	return { client, accounts: { [account]: rest } }
}

function grantFromLegacyToken(
	token: LegacyOAuthToken,
	legacy: CredentialStateV2,
): OAuthGrant {
	const grant: OAuthGrant = {
		tokens: {
			value: { access_token: token.accessToken, token_type: token.tokenType },
		},
	}
	if (token.refreshToken) grant.tokens!.value.refresh_token = token.refreshToken
	if (token.scope) grant.tokens!.value.scope = token.scope
	if (token.expiresAt) grant.tokens!.expiresAt = token.expiresAt
	if (token.clientId) {
		const secret = token.clientSecretKey
			? legacy.oauthClientSecrets[token.clientSecretKey]
			: undefined
		grant.client = secret
			? {
					registration: 'manual',
					redirectUri: MANUAL_REDIRECT_URI,
					information: { client_id: token.clientId, client_secret: secret },
				}
			: {
					registration: 'dynamic',
					information: { client_id: token.clientId },
				}
	}
	return grant
}

export const __test = {
	commitRuntimeState,
}

async function readJson<T>(filePath: string): Promise<T> {
	return JSON.parse(await fs.readFile(filePath, 'utf8')) as T
}

async function atomicWriteJson(
	filePath: string,
	value: unknown,
): Promise<void> {
	const tempPath = `${filePath}.${randomUUID()}.tmp`
	await writeJson(tempPath, value)
	await fs.rename(tempPath, filePath)
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
	await fs.writeFile(filePath, `${JSON.stringify(value, null, '\t')}\n`, {
		encoding: 'utf8',
		mode: 0o600,
	})
}

async function readOptionalJson<T>(filePath: string): Promise<T | undefined> {
	try {
		return JSON.parse(await fs.readFile(filePath, 'utf8')) as T
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
		throw error
	}
}

async function archiveLegacyFiles(root: string): Promise<void> {
	await Promise.all([
		archiveLegacyFile(root, LEGACY_REGISTRY_FILE, LEGACY_REGISTRY_BACKUP),
		archiveLegacyFile(root, LEGACY_CREDENTIALS_FILE, LEGACY_CREDENTIALS_BACKUP),
	])
}

async function archiveLegacyFile(
	root: string,
	legacyName: string,
	backupName: string,
): Promise<void> {
	const legacyPath = path.join(root, legacyName)
	const backupPath = path.join(root, backupName)
	if (!(await exists(legacyPath))) return
	if (await exists(backupPath)) {
		// Published v2 state is authoritative; keep exactly one recovery copy.
		await fs.rm(legacyPath)
		return
	}
	await fs.rename(legacyPath, backupPath)
}

async function exists(filePath: string): Promise<boolean> {
	return fs
		.access(filePath)
		.then(() => true)
		.catch(() => false)
}
