---
type: Decision
title: A Server Holds Named Accounts, and Selection Is Declared
status: accepted
refines:
  - 0004-single-flight-authentication-per-credential-identity.md
  - 0008-calls-wait-for-shared-authorization.md
  - 0010-adding-signs-in-and-login-replaces-a-grant.md
---

# A Server Holds Named Accounts, and Selection Is Declared

A credentialed HTTP server holds one or more named Accounts, each with its own OAuth grant or bearer value. The Credential Identity is `(server, account)`, so single-flight authentication (ADR 0004) is per Account. Which Account a Call uses is the server's declared Account Selection: `pinned` (the default; the pin is saved in the Declared Registry), `round-robin` or `random`. A Call may name an Account for itself with `--context "{ account }"`, which writes nothing.

One credential per server fused two things. Using two Higgsfield accounts meant registering the same URL twice, doubling the command surface and the Schema Cache and leaving agents to choose a server where the Runtime should choose an account; switching a Sentry or PostHog organisation meant a re-login that destroyed the other grant.

- Accounts, their order, the Selection and the pin are declared. The round-robin cursor and Account health are Active State; losing them on restart is harmless.
- `stdio` and `none` servers have no Accounts. A `none` server becomes OAuth with its first Account when a challenge earns a grant (ADR 0009). An OAuth Account is declared in the same commit as its first tokens, so an abandoned sign-in leaves nothing behind; only `@account.add` or a server's first sign-in may declare one, so a flow that outlives its Account's removal writes nothing.
- Rotation and background upkeep authorize refresh-only: they refresh silently and never open a browser, and never wait on another caller's browser flow (this limits ADR 0008 to pinned and explicitly chosen Accounts). An interactive caller that joined a refresh flow that ends needing the browser starts the browser flow itself.
- A rotated Call moves to the next Account only on evidence the request never ran: a 401 that could not be repaired (the Account is marked `reauth-required` until it signs in again), a 403 `insufficient_scope` (skipped for that Call only), or a failure to connect or to reach the token endpoint (30 s cooldown, not `reauth-required`). A tool result, including an error such as exhausted credits, is final, and so is a Call whose tool ran even if a schema refresh after it is rejected. Rotation is refresh-only even with a single Account; only a pin or an explicit Account may open a browser, and a CLI schema resync follows the same rule. When every Account is unusable the Call fails `reauth-required`, naming each one.
- Each Account has its own MCP session; the key leaves out the Account list and Selection, so re-selecting never orphans warm sessions.
- A manual OAuth client belongs to the server and is reused by every Account; a dynamically registered client stays with its Account, since it carries that sign-in's loopback redirect URI. A new Account's first sign-in asks for the scope its siblings hold.
- `@account.login` replaces an existing Account's grant (ADR 0010); a new Account is `@account.add`, so a typo cannot create one. Switching is `@account.select`, not a re-login. A sign-in that meets a running refresh of its Account waits for it to end and then starts its own browser flow, instead of joining it as ADR 0010 said: a rotated token is not the new grant the user asked for.
- The registry commands moved under `@server.*` (`add`, `remove`) and `@account.*` (`list`, `add`, `login`, `select`, `remove`), with `server` naming the server in every input.
