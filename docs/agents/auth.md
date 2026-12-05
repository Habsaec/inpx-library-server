# Auth (pairing, OIDC, app TLS)

Part of the INPX Library Server agent spec. The rules every task must obey are in
[`AGENTS.md`](../../AGENTS.md); this file is the detailed reference of one subsystem.
Read it before changing that area and update it in the same commit as the code.

Scope: sign-in paths that are not a plain web login

---

## OIDC / SSO (web login)

Optional OpenID Connect login (Authentik-compatible): Authorization Code + PKCE, JIT user provisioning, optional admin claim. Configure in **Admin → Users → OIDC / SSO** (`oidc_enabled` off by default). Routes: `GET /auth/oidc/start`, `GET /auth/oidc/callback`. Session cookie contract unchanged. OIDC users get `has_local_password=0` until they set a password in profile (needed for OPDS/Basic). Existing local accounts with the same email are **not** auto-linked.

## Pairing

- `POST /api/auth/pairing` — authenticated; creates a one-time 10-minute QR pairing code (`payload` JSON + `svg`) for Android app sign-in; does not include the password
- `POST /api/auth/pairing/redeem` — public + rate-limited; exchanges pairing `code` for a device Bearer token (`deviceToken`, `deviceTokenId`, `username`, `serverUrl`)
- Device tokens (`src/services/device-tokens.js`, one `meta` row per token): `POST /api/auth/device` mints one (409 `CONFLICT` at `DEVICE_TOKEN_LIMIT` = 10), `GET /api/auth/devices` lists the user's active tokens (`tokenId`, `deviceName`, `createdAt`, `current` for the calling Bearer), `DELETE /api/auth/device/:tokenId` revokes one (idempotent, 200 even when already gone). Web Profile → settings shows «Устройства Android» with an «Отвязать» button per token (`POST /profile/devices/:tokenId/revoke`), and the Android app's Profile → settings → connection lists the same tokens and revokes a lost one — the limit message points at a real screen in both clients
- A pairing QR is consumed only after the token and its hash index are saved. If all slots are occupied, redeem returns 409 and the same unexpired QR can be used after removing a device.

## Android HTTPS

- Android HTTPS with a home CA (app-only): the app's `network_security_config.xml` trusts `system` + `user` certificate stores, so a server behind a reverse proxy with a certificate from the owner's own CA (mkcert) works once that CA is installed in Android settings; chain and host name checks are not relaxed, there is no per-server CA import. No server API

## Initial administrator

On a fresh interactive installation, install.cmd and install.sh prompt for the admin password twice. Upgrades keep existing credentials. Docker, unattended installs and direct server startup use INPX_BOOTSTRAP_ADMIN_PASSWORD when configured. Otherwise the server generates a password in .initial-admin-password under DATA_DIR. Change a generated password in the profile and remove its file after signing in.
On Unix, setup initializes the database as the service user after fixing application directory ownership. A configured password is applied during installation even without a terminal. An external DATA_DIR must be writable by the service user.
