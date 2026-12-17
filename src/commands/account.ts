import { group } from '@celados/argc'
import { cancel, isCancel, select } from '@clack/prompts'
import * as v from 'valibot'

import { accountsOf, selectionOf } from '../accounts'
import { assertAccountName, assertServerName } from '../names'
import { cancelled, fetchRegistry, runtime } from '../runtime-access'
import { base, serverField } from './base'

const accountField = v.pipe(
	v.string(),
	v.description('Account name: a-z, 0-9, ".", "_", "@", "-"'),
)

export default group(
	{
		description:
			'The accounts (credentials) of a server and which one each call uses. User-owned: run only when asked.',
		visibility: 'fold',
	},
	{
		list: base.command(
			{
				description:
					'Show each account, its health, and the account selection.',
				input: v.object({
					server: v.optional(
						v.pipe(
							v.string(),
							v.description('Server name; omit for every server with accounts'),
						),
					),
				}),
			},
			async ({ input, io }) =>
				runtime(
					{
						op: 'listAccounts',
						...(input.server
							? { serverName: assertServerName(input.server) }
							: {}),
					},
					{ signal: io.signal },
				),
		),

		add: base.command(
			{
				description:
					'Add a named account: OAuth signs it in through the browser, bearer stores its value. Fails if it exists.',
				examples: [
					`mcpx account.add "{ server: 'higgsfield', account: 'b' }"`,
					`mcpx account.add "{ server: 'posthog', account: 'personal', bearer: 'env:POSTHOG_PERSONAL' }"`,
				],
				input: v.object({
					server: serverField,
					account: accountField,
					bearer: v.optional(
						v.pipe(
							v.string(),
							v.description(
								"Bearer servers: the token or 'env:NAME'. OAuth servers sign in through the browser instead",
							),
						),
					),
				}),
			},
			async ({ input, io }) =>
				runtime(
					{
						op: 'addAccount',
						serverName: assertServerName(input.server),
						account: assertAccountName(input.account),
						...(input.bearer ? { bearer: input.bearer } : {}),
					},
					{ signal: io.signal },
				),
		),

		login: base.command(
			{
				description:
					'Sign an existing OAuth account in again in the browser. Its old grant stays until the new sign-in succeeds.',
				input: v.object({
					server: serverField,
					account: v.optional(
						v.pipe(
							v.string(),
							v.description(
								'Account to sign in again; omit for the only or pinned account',
							),
						),
					),
				}),
			},
			async ({ input, io }) => {
				const serverName = assertServerName(input.server)
				const account =
					input.account === undefined
						? await promptForRotatingAccount(serverName, io.signal)
						: assertAccountName(input.account)
				return runtime(
					{ op: 'loginAccount', serverName, ...(account ? { account } : {}) },
					{ signal: io.signal },
				)
			},
		),

		select: base.command(
			{
				description:
					"Choose the account every call uses: pin one, or rotate over all (round-robin, random). Global to the user; for one REPL call pass { account } as the call's options instead.",
				examples: [
					`mcpx account.select "{ server: 'sentry', account: 'celados' }"`,
					`mcpx account.select "{ server: 'higgsfield', strategy: 'round-robin' }"`,
				],
				input: v.object({
					server: serverField,
					account: v.optional(
						v.pipe(
							v.string(),
							v.description('Pin this account for every call'),
						),
					),
					strategy: v.optional(
						v.pipe(
							v.picklist(['round-robin', 'random']),
							v.description('Rotate every call over all usable accounts'),
						),
					),
				}),
			},
			async ({ input, io }) =>
				runtime(
					{
						op: 'selectAccount',
						serverName: assertServerName(input.server),
						...(input.account
							? { account: assertAccountName(input.account) }
							: {}),
						...(input.strategy ? { strategy: input.strategy } : {}),
					},
					{ signal: io.signal },
				),
		),

		remove: base.command(
			{
				description:
					'Remove one account and its credential. Not the last one (use server.remove) or the pinned one (pin another first).',
				input: v.object({ server: serverField, account: accountField }),
			},
			async ({ input, io }) =>
				runtime(
					{
						op: 'removeAccount',
						serverName: assertServerName(input.server),
						account: assertAccountName(input.account),
					},
					{ signal: io.signal },
				),
		),
	},
)

/**
 * `account.login` without an account on a rotating multi-account server:
 * pick one on a TTY; otherwise let the Runtime explain the choice.
 */
async function promptForRotatingAccount(
	serverName: string,
	signal: AbortSignal,
): Promise<string | undefined> {
	if (!process.stdin.isTTY) return undefined
	const server = (await fetchRegistry(signal)).servers[serverName]
	const accounts = accountsOf(server)
	if (accounts.length < 2 || selectionOf(server)?.strategy === 'pinned')
		return undefined
	const choice = await select({
		message: `Sign in which ${serverName} account?`,
		options: accounts.map((account) => ({ value: account, label: account })),
	})
	if (isCancel(choice)) {
		cancel('Sign-in cancelled.')
		throw cancelled('Sign-in cancelled.')
	}
	return choice
}
