# Accounts and sign-in

> This page describes pappai v2. The panel pages and the web socket that use these routes are planned and not implemented yet.

An account is a person outside the tree: an ID, an email address, passkeys, sessions and an `owner` flag. It has no rights of its own. A person signs in to the account and then acts as one of its USER nodes, which carry the rights. A USER is bound to one account for good: `$.new.user` needs an existing `account`, and the binding never changes. A USER of a deleted account stays in `error` and its leases are suspended.

## Signing in

There are no passwords and no self-registration.

1. **Email me a code.** `POST /api/auth/code {email}` sends a six-digit code when the address belongs to an account. The answer is the same either way. A code lasts 10 minutes and works once; a newer code replaces it. An address gets at most five codes an hour, and at most 25 wrong attempts an hour count against it whatever the number of codes: a new code does not reset them, and wrong attempts do not burn the code already in the holder's inbox. Without per-client limits (behind a proxy the client address is unreliable), someone who keeps guessing 25 times an hour can still delay a person's sign-in by code; a passkey sign-in is unaffected. The controller also caps pending entries of these unauthenticated routes (10 000 code requests in the last hour, 10 000 open passkey challenges) and drops expired ones; while a cap is full, new codes are silently not sent and passkey options answer `Too many sign-ins are in progress`. Without SMTP in the [configuration](dev/v2.md#configuration) the answer is `Email is not configured. Contact the operator`.
2. **Register a passkey.** `POST /api/auth/code/verify {email, code}` returns WebAuthn registration options and a `challengeId`; `POST /api/auth/passkey/register {challengeId, response, name?}` stores the passkey and opens a session.
3. **Sign in with a passkey.** `POST /api/auth/passkey/options` and `POST /api/auth/passkey/login {challengeId, response}`.

A session is a cookie (`HttpOnly`, `SameSite=Strict`, `Path=/`): `__Host-pappai_session` with `Secure` on an https origin, `pappai_session` on http (such as `http://localhost`). The `__Host-` prefix keeps the cookie on the panel's host: a page on an [APP host](apps.md) under the same domain can neither set nor shadow it. Each sign-in records the account's last sign-in time (`lastSignInAt`, `null` if it never signed in). It lasts 30 days and ends after 7 idle days. `GET /api/auth/session` returns the account and its USER nodes; `POST /api/auth/logout` ends the session. Every request that changes state must carry the configured `Origin`.

Nobody receives a code or sign-in link on behalf of someone else, not even an owner.

## Choosing an identity

Each tab picks its identity with `?as=ID`, checked on every connection and request (`GET /api/auth/identity?as=ID` shows the result):

- one of the account's USER nodes, unless it is in `error`;
- a [lease](leases.md) held by one of those USER nodes: the tab works through the lease;
- `~` for an owner who elevated this tab.

**Elevation.** An owner confirms a passkey again (`POST /api/auth/elevate/options`, then `POST /api/auth/elevate {challengeId, response}`) and receives a token for this tab. The tab sends it as the `X-Pappai-Elevation` header together with `as=~`. The query parameter `elevation=` is accepted only where a browser cannot set headers: web socket upgrades and downloads (`GET /api/files/…`, `GET /api/files-zip`); everywhere else it is ignored. The token belongs to the session and lapses after 15 idle minutes.

## Your own account

A signed-in web connection manages its account without permits:

| Operation | Effect |
| --- | --- |
| `account.get` | The account and its USER nodes |
| `account.passkeys.list`, `rename({id, name})`, `delete({id})` | Own passkeys |
| `account.passkeys.add({challengeId?, response?, code?})`, `register({challengeId, response, name?})` | Add a passkey from a signed-in session, after a fresh proof (below) |
| `account.sessions.list`, `end({id})` | Own sessions; `current` marks this one |
| `account.leases` | Leases held by the account's USERs: `{id, name, lessor, lessorName, holder, active, reason?}`; `reason` is `suspended`, `lessorStopped` or `lessorUnavailable` |
| `account.email.change({email})`, `confirm({email, code})` | A code goes to the new address; after confirmation the old address is told |

**Adding a passkey** needs a fresh proof, so that a stolen session cannot plant its own passkey. `account.passkeys.add` without a proof answers what to bring: `{confirm: "passkey", challengeId, options}` when the account has a passkey (confirm it with `account.passkeys.add({challengeId, response})`), or `{confirm: "email"}` when it has none, after sending a code to the account's address (confirm with `account.passkeys.add({code})`). With the proof it returns the registration options for `account.passkeys.register`. Sign-in by email code is already such a proof.

**Changing the email** answers `{sent: true}` whether or not another account uses the new address; such an address receives a notice instead of a code, so the change cannot be confirmed and nobody learns that the address is taken. Once a change is confirmed it stays applied even if the notice to the old address cannot be sent.

**Passkeys and the origin.** A passkey is bound to the host name of the configured `origin` (the WebAuthn relying party ID), not to its scheme or port. Changing only the port or switching between http and https keeps existing passkeys valid; changing the host name makes every passkey unusable, and people sign in again with an email code.

Nobody can delete their own account.

## Administering accounts

`$.accounts.list({email?})` (accounts whose address contains `email`, case-insensitive), `get({account})`, `create({email, owner?})`, `delete({account})`, `revoke({account})`, `setEmail({account, email})` and `setOwner({account, owner})` are methods of `~`. Only a USER, under its permits, or an owner connection (the administrator socket or an elevated owner) may call them; an APP, a LEASE or a TEAM is refused whatever its permits say.

- `create` sends no email; the person signs in with a code. Only owners create owner accounts.
- `revoke` removes every passkey and session of the account and cancels its pending codes and passkey registrations.
- `delete` removes the account; its USER nodes stay, in `error` with the reason `account deleted`.
- `setEmail` and `setOwner` are for owners only. `setEmail` cancels codes sent to the old address and tells the old address about the change. An owner account is deleted or revoked only by an owner, and the last owner can be neither removed nor deleted.

`$.accounts.changed {account}` is published by `~`.
