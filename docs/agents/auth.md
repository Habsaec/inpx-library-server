# Auth (pairing, OIDC, app TLS)

Part of the INPX Library Server agent spec. The rules every task must obey are in
[`AGENTS.md`](../../AGENTS.md); this file is the detailed reference of one subsystem.
Read it before changing that area and update it in the same commit as the code.

Scope: sign-in paths that are not a plain web login

---

## OIDC / SSO (web login)

Optional OpenID Connect login (Authentik-compatible): Authorization Code + PKCE, JIT user provisioning, optional admin claim. Configure in **Admin → Users → OIDC / SSO** (`oidc_enabled` off by default). Routes: `GET /auth/oidc/start`, `GET /auth/oidc/callback`. Session cookie contract unchanged. OIDC users get `has_local_password=0` until they set a password in profile (needed for OPDS/Basic). Existing local accounts with the same email are **not** auto-linked.

`resolveOidcRedirectUri` (`src/services/oidc.js`) builds the callback from `req.protocol` + `Host`; `X-Forwarded-Proto` / `X-Forwarded-Host` are honoured **only** for a peer trusted by `TRUST_PROXY` (Express `trust proxy`), so a forged header cannot change the redirect target. Behind a reverse proxy either set `TRUST_PROXY` (`true`, a hop count such as `1`, or `loopback`/CIDR — see `parseTrustProxy` in `src/config.js`) or set an explicit redirect URI in the OIDC settings; without either, the generated URI uses the internal `http` protocol/host and the provider rejects the login (the server logs one warning when forwarded headers are present but the peer is untrusted).

## Pairing

- `POST /api/auth/pairing` — authenticated; creates a one-time 10-minute QR pairing code (`payload` JSON + `svg`) for Android app sign-in; does not include the password
- `POST /api/auth/pairing/redeem` — public + rate-limited; exchanges pairing `code` for a device Bearer token (`deviceToken`, `deviceTokenId`, `username`, `serverUrl`)
- Password and QR login issue independent Android sessions without counting devices. Store only the token hash and lookup index. Previously issued tokens still work. QR consumption and session creation share one transaction.
- Logout uses DELETE /api/auth/device/:tokenId. Old clients calling GET /api/auth/devices receive an empty list and limit 0, so no client needs a device management screen.
- Session cookies carry `session_gen`. A new account (`createUser`, OIDC provisioning, user-backup restore) gets a random non-zero generation; deleting a user and re-creating the same username therefore cannot revive a cookie issued for the old account. Password changes bump the generation as before.

## Android HTTPS

- Android HTTPS with a home CA (app-only): the app's `network_security_config.xml` trusts `system` + `user` certificate stores, so a server behind a reverse proxy with a certificate from the owner's own CA (mkcert) works once that CA is installed in Android settings; chain and host name checks are not relaxed, there is no per-server CA import. No server API

## Initial administrator

On a fresh interactive installation, install.cmd and install.sh prompt for the admin password twice. Upgrades keep existing credentials. Docker, unattended installs and direct server startup use INPX_BOOTSTRAP_ADMIN_PASSWORD when configured. Otherwise the server generates a password in .initial-admin-password under DATA_DIR. Change a generated password in the profile and remove its file after signing in.
On Unix, setup initializes the database as the service user after fixing application directory ownership. A configured password is applied during installation even without a terminal. An external DATA_DIR must be writable by the service user.
