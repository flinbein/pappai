# Accounts and sign-in

An account is a person outside the tree: an ID, an email address, passkeys, sessions and an `owner` flag. It has no rights of its own. A person signs in to the account and then acts as one of its USER nodes, which carry the rights. A USER is bound to one account for good: `$.new.user` needs an existing `account`, and the binding never changes. A USER is `running`, `stopped` or `error` (its account was deleted); see [stopping a USER](#stopping-a-user).

## Signing in

There are no passwords and no self-registration, and only a passkey signs in. An emailed link lets a person create a passkey but never signs in by itself, so a new person, or one who lost every passkey, signs in in two steps:

1. **Email me a link.** `POST /api/auth/link {email}` answers `{sent: true}` whether or not the address belongs to an account, and emails an account's address a link `ORIGIN/enroll?token=TOKEN`. The token is 32 random bytes (base64url); the controller stores only its SHA-256. A link lasts 10 minutes and works once; a newer link replaces it. An address gets at most five links in ten minutes (see [limits](#limits)). Without SMTP in the [configuration](deploy.md#configuration) the answer is `Email is not configured. Contact the operator`.
2. **Open the link and create a passkey.** The panel's enroll page calls `POST /api/auth/enroll/options {token}`, which checks the link without using it and returns `{challengeId, options, email}` (WebAuthn registration options for the link's account), then `POST /api/auth/enroll/verify {token, challengeId, response, name?}`, which stores the passkey and uses the link up. It answers `{}` and opens no session. A failed registration leaves the link usable; an expired, used or unknown link answers 401 `This link has expired or was already used`.
3. **Sign in with the passkey.** The enroll page sends the person to the sign-in page: `POST /api/auth/passkey/options`, then `POST /api/auth/passkey/login {challengeId, response}` opens a session.

### Limits

The sign-in routes need no session, so the controller bounds what they store:

- **Links.** An address gets at most five links in any ten minutes; further requests answer `{sent: true}` and send nothing. A refused request is not counted, so it never extends the wait, and someone who asks for links to another person's address only puts fresh valid links in that inbox. All link requests together are capped at 10 000 in ten minutes.
- **Sign-in challenges** (`POST /api/auth/passkey/options`) expire after two minutes. At most 10 000 are open at once; while that is full, sign-in answers 503 `Too many sign-ins are in progress. Try again in a few minutes`.
- **Per client address**, only with `http.trustProxy` in the [configuration](deploy.md#configuration): 30 open sign-in challenges (then 503 `Too many sign-ins from your address. Try again in a few minutes`) and 20 link requests in ten minutes (then `{sent: true}` without a mail). Without `trustProxy` the controller cannot tell clients apart behind a proxy and applies only the global caps.
- **Signed-in confirmations** (elevation, passkey confirmation, passkey registration, also from an enroll link) have their own quota per account: at most 10 open challenges, a new one replacing the oldest. Anonymous traffic never blocks them.

**Recovery** is the same link: it adds a passkey to the account, and the old passkeys stay until the person removes them.

**Planned:** the panel's `/enroll` and `/confirm-email` pages. The controller side above is in place; the current panel still shows the older code form.

A session is a cookie (`HttpOnly`, `SameSite=Strict`, `Path=/`): `__Host-pappai_session` with `Secure` on an https origin, `pappai_session` on http (such as `http://localhost`). The `__Host-` prefix keeps the cookie on the panel's host: a page on an [APP host](apps.md) under the same domain can neither set nor shadow it. Each sign-in records the account's last sign-in time (`lastSignInAt`, `null` if it never signed in). It lasts 30 days and ends after 7 idle days. `GET /api/auth/session` returns the account, its USER nodes with their statuses (`userStatus`) and the leases they hold (`leases`, as `account.leases` answers), so a tab acting through a lease still lists them; `POST /api/auth/logout` ends the session. Every request that changes state must carry the configured `Origin`.

Links go only to the account's own address. Nobody receives a link on behalf of someone else, not even an owner: `$.accounts.link` (below) only sends the email.

## Choosing an identity

Each tab picks its identity with `?as=ID`, checked on every connection and request (`GET /api/auth/identity?as=ID` shows the result):

- one of the account's USER nodes while it is `running` (a stopped one answers 403 `This user is stopped`);
- a [lease](leases.md) held by one of those running USER nodes: the tab works through the lease;
- `~` for an owner who elevated this tab.

**Elevation.** An owner confirms a passkey again (`POST /api/auth/elevate/options`, then `POST /api/auth/elevate {challengeId, response}`) and receives a token for this tab. The tab sends it as the `X-Pappai-Elevation` header together with `as=~`. The query parameter `elevation=` is accepted only where a browser cannot set headers: web socket upgrades and downloads (`GET /api/files/…`, `GET /api/files-zip`); everywhere else it is ignored. The token belongs to the session and lapses after 15 idle minutes.

## Your own account

A signed-in web connection manages its account without permits:

| Operation | Effect |
| --- | --- |
| `account.get` | The account, its USER nodes (`users`) and their statuses (`userStatus: {ID: "running" | "stopped" | "error"}`) |
| `account.passkeys.list`, `rename({id, name})` | Own passkeys |
| `account.passkeys.delete({id, challengeId?, response?})` | Delete one of your passkeys, after confirming a passkey (below) |
| `account.passkeys.add({challengeId?, response?})`, `register({challengeId, response, name?})` | Add a passkey from a signed-in session, after confirming an existing passkey (below) |
| `account.sessions.list`, `end({id})` | Own sessions; `current` marks this one |
| `account.leases` | Leases held by the account's USERs: `{id, name, lessor, lessorName, holder, holderStatus, active, reason?}`; `reason` is `suspended`, `lessorStopped` (an APP or USER lessor is stopped) or `lessorUnavailable` (a USER lessor is in `error`) |
| `account.email.change({email, challengeId?, response?})` | After confirming a passkey, a confirmation link goes to the new address (below) |

**Passkey confirmation.** Adding a passkey, deleting one and changing the email need a fresh confirmation with an existing passkey of the account, so that a stolen session can neither plant its own passkey, remove the owner's, nor move the account to another address. The first call answers `{confirm: "passkey", challengeId, options}` (WebAuthn authentication options limited to the account's passkeys); the panel asks for the passkey and repeats the call with the same parameters plus `{challengeId, response}`. A challenge works once and only for this purpose (a sign-in or elevation challenge is refused with 401 `Invalid passkey or session`), and any passkey of the account may confirm, also the one being deleted. An account whose passkeys were all removed cannot confirm: the call then emails the account's current address an enroll link and answers `{confirm: "email"}`; after creating a passkey on the link's page, as in recovery, the person repeats the operation.

**Adding a passkey.** `account.passkeys.add({challengeId, response})` with the assertion returns the registration options for `account.passkeys.register`.

**Deleting a passkey.** `account.passkeys.delete({id})` answers `pappai.not_found` for a passkey that is not the account's, otherwise asks for the confirmation; `delete({id, challengeId, response})` deletes it and answers `{}`. The last passkey may be deleted too; the account then recovers through an emailed link.

**Changing the email.** `account.email.change({email})` checks the address (`pappai.invalid_input`) and asks for the confirmation; `account.email.change({email, challengeId, response})` emails the new address a link `ORIGIN/confirm-email?token=TOKEN` (10 minutes, one use, bound to the account and the new address). The panel's page calls `POST /api/auth/email/confirm {token}`: the link alone is the proof, so it works without a session, in any browser. The change applies, pending links of the account stop working, and the old address is told. The confirmed request answers `{sent: true}` whether or not another account uses the new address; such an address receives a notice instead of a link, so the change cannot be confirmed and nobody learns that the address is taken. Once a change is confirmed it stays applied even if the notice to the old address cannot be sent.

**Passkeys and the origin.** A passkey is bound to the host name of the configured `origin` (the WebAuthn relying party ID), not to its scheme or port. Changing only the port or switching between http and https keeps existing passkeys valid; changing the host name makes every passkey unusable, and people create new ones through an emailed link.

Nobody can delete their own account.

## Administering accounts

`$.accounts.list({email?})` (accounts whose address contains `email`, case-insensitive), `get({account})`, `create({email, owner?})`, `link({account})`, `delete({account})`, `revoke({account})`, `setEmail({account, email})` and `setOwner({account, owner})` are methods of `~`. Only a USER, under its permits, or an owner connection (the administrator socket or an elevated owner) may call them; an APP, a LEASE or a TEAM is refused whatever its permits say.

- `create` sends no email; the person asks for a link on the sign-in page. Only owners create owner accounts.
- `link` emails the account's address an enroll link, as the sign-in page does, and answers `{sent: true}`; it never returns the token. It shares the limit of the address (five links in ten minutes).
- `revoke` removes every passkey and session of the account and cancels its pending links and passkey registrations.
- `delete` removes the account; its USER nodes stay, in `error` with the reason `account deleted`, and what acts as them ends as for a stop.
- `setEmail` and `setOwner` are for owners only. `setEmail` cancels links sent before the change and tells the old address about the change. An owner account is deleted or revoked only by an owner, and the last owner can be neither removed nor deleted.

`$.accounts.changed {account}` is published by `~`.

## Stopping a USER

A USER has `$.lifecycle.get`, `start` and `stop`, like an APP. It is `running` by default; the status survives a restart.

- `stop` closes every connection, web socket, terminal and MCP session acting as the USER or through a lease it holds, stops its processes (SIGINT, then SIGKILL after 10 seconds) and suspends the leases it lends (`pappai.lease.suspended` with `lessorStopped`). The USER is refused as an identity with `This user is stopped`: the panel's `as=`, `/api/auth/identity`, `--as` on the administrator socket and `pappai mcp`. `$.lifecycle.changed` reports `stopped`.
- `start` makes it `running` again and its leases resume (`pappai.lease.resumed`).
- A USER in `error` starts only by hand and only while its account exists; otherwise `start` fails with `pappai.failed` (`The account of this user was deleted; the user cannot start`). `stop` leaves `error` as it is.

Ordinary `methods` permits on `$.lifecycle.start` and `$.lifecycle.stop` of the USER decide who may do this. A USER may stop itself if its permits allow it; it then cannot start itself again, but an owner always can.
