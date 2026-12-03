# Sign-in and account recovery

The controller and admin CLI use the SQLite database in `PAPPAI_DB` (default `data/pappai.sqlite`). Run the CLI inside the container with the live controller's data volume mounted.

## First administrator

Run this command from the repository root as the installation operator.

```sh
npm run admin -- admin owner@example.org
```

The command creates a working USER with full permissions at the workspace root and prints a one-time passkey registration code. Open the panel at its configured public address, enter the code, then confirm passkey creation on your device. The code lasts ten minutes. After exchanging it, the browser has thirty minutes to finish registration. Registering a key for a working USER also opens a web session. For later visits, select passkey sign-in and confirm on your device.

Use `http://localhost:3000` for development. External access requires HTTPS through a reverse proxy that preserves the original `Host`. This address determines the panel origin and passkey domain. Use a browser that supports WebAuthn, JSON credential conversion and discoverable credentials.

## Issue a code to an existing USER

```sh
npm run admin -- otp --user-id USER_ID
```

The command also works for a USER without an email address. The older `otp EMAIL` form requires a unique match. Issuing a code replaces the previous code from the same channel. Existing passkeys remain valid. A stopped USER can register a key and can sign in once its node starts. The local CLI and email form issue separate codes.

### Email recovery

Select email recovery on the sign-in form. The public form gives the same response for every address. If an address is shared, one email lists each eligible account by USER and TEAM name, with a separate one-time passkey registration link for each. The USER needs permission for `$.user.recovery.send` and `$.user.passkeys.create` on itself.

An authorized caller can also invoke `$.user.recovery.send({})` for one USER from the panel. The separate `$.user.passkeys.create` permission is checked during browser registration. Both flows share the same sending limits per USER and per normalized email address. Each allows up to ten attempts in a rolling 24-hour window, at least ten minutes apart. One message containing several links uses one attempt for the address.

A USER's recovery email can be set, changed or removed through `$.user.recovery.email.set`. Existing codes and enrollment grants remain valid until they expire or are used. The mailbox holder can enroll a separate passkey for a USER cloned with this email when the clone's permissions allow recovery.

Set `PAPPAI_SMTP_HOST`, `PAPPAI_SMTP_FROM`, `PAPPAI_SMTP_USER` and `PAPPAI_SMTP_PASSWORD` in the controller environment. TLS on port 465 is the default. Use `PAPPAI_SMTP_TLS=starttls` for STARTTLS on port 587. Override the port with `PAPPAI_SMTP_PORT`.

When a restricted call requests the email, the controller binds its subjects and inline permission rules to the code. The registration check evaluates those restrictions with the current permissions of the caller and subjects.

**Administrator recovery** uses the same `admin` command as initial setup. If the email matches exactly one account, the command moves it to the workspace root, grants full permissions, and revokes existing keys and sessions. If the email matches several accounts, the command fails. To add another key while keeping existing access, use `otp`.

Each session belongs to a specific passkey. Sessions last up to thirty days and expire after one day of inactivity. Signing out ends the current session. Stopping a USER with `$.lifecycle.stop({})` revokes every session and closes its terminals. After `$.lifecycle.start({})` the USER can sign in again with a registered passkey.
