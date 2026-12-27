# Auth (pairing, OIDC, app TLS)

Part of the INPX Library Server agent spec. The rules every task must obey are in
[`AGENTS.md`](../../AGENTS.md); this file is the detailed reference of one subsystem.
Read it before changing that area and update it in the same commit as the code.

Scope: sign-in paths that are not a plain web login

---

## Anonymous reading

Web and Lite require catalog access first, then requireReaderAccess on /read/:id, /lite/read/:id and both /api/books/:id/content forms. A denied guest goes to the matching login page or receives JSON 401. Signed-in sessions and authenticated app requests retain access. The cached setting allow_anonymous_read falls back to allow_anonymous_browse only when unset, preserving existing libraries. The setup wizard explicitly disables guest reading when applying an access preset. Downloads and OPDS still have their own permissions.

When `anonymous_samples_only=1` (`guestSamplesOnly(req.user)`), unauthenticated guests with catalog and reading access can only read opening samples via `GET /api/books/:id/content/sample.fb2` (for `fb2`, `fbz`, `txt`, including `.zip`-wrapped files) or `GET /api/books/:id/content/sample.epub` (for `epub`, including `.zip` and 7z-packed EPUBs) — opening 10%, capped at 25,000 characters, sliced natively in-format (`src/services/book-sample.js` + `src/services/sample-markup-slice.js`) to preserve chapters, formatting, CSS, cover, referenced images, and referenced footnotes while excluding unreferenced binaries, dropped chapters, scripts, and dropped TOC entries (TXT is wrapped as UTF-8 FB2); other `/api/books/:id/content*` paths (including bare `/content` or mismatched sample filenames) return `401 UNAUTHORIZED`, `/illustrations` returns empty/`404`, and unsupported formats redirect `/read/:id` and `/lite/read/:id` to sign-in. Direct and batch downloads (`/download/:id`, `/download/batch`, including `?opds=1`) are blocked by `requireDownloadAuth` even if `allow_anonymous_download` or `allow_anonymous_opds` is enabled (`302 /login` on web, `401` Basic challenge for OPDS); OPDS catalog feeds stay browseable when `allow_anonymous_opds=1`. The Telegram bot also requires a linked library account for downloads when `anonymous_samples_only=1` (even in `open` or `whitelist_or_linked` mode). Setup wizard access presets reset `anonymous_samples_only` to `'0'`. Android (`inpx-book-reader`) is authenticated-only (no guest mode), so no Android guest-sample UI is needed; returning `401` on `/api/books/:id/content` for guests guarantees the app never caches a sample as a full book if a token expires.

## OIDC / SSO (web login)

Optional OpenID Connect login (Authentik-compatible): Authorization Code + PKCE, JIT user provisioning, optional admin claim. Configure in **Admin → Users → OIDC / SSO** (`oidc_enabled` off by default). Routes: `GET /auth/oidc/start`, `GET /auth/oidc/callback`. Session cookie contract unchanged. OIDC users get `has_local_password=0` until they set a password in profile (needed for OPDS/Basic). Existing local accounts with the same email are **not** auto-linked.

`resolveOidcRedirectUri` (`src/services/oidc.js`) builds the callback from `req.protocol` + `Host`; `X-Forwarded-Proto` / `X-Forwarded-Host` are honoured **only** for a peer trusted by `TRUST_PROXY` (Express `trust proxy`), so a forged header cannot change the redirect target. Behind a reverse proxy either set `TRUST_PROXY` (`true`, a hop count such as `1`, or `loopback`/CIDR — see `parseTrustProxy` in `src/config.js`) or set an explicit redirect URI in the OIDC settings; without either, the generated URI uses the internal `http` protocol/host and the provider rejects the login (the server logs one warning when forwarded headers are present but the peer is untrusted).

## Pairing

- `POST /api/auth/pairing` — authenticated; creates a one-time 10-minute QR pairing code (`payload` JSON + `svg`) for Android app sign-in; does not include the password
- `POST /api/auth/pairing/redeem` — public + rate-limited; exchanges pairing `code` for a device Bearer token (`deviceToken`, `deviceTokenId`, `username`, `serverUrl`)
- Password and QR login issue independent Android sessions without counting devices. Store only the token hash and lookup index. Previously issued tokens still work. QR consumption and session creation share one transaction.
- Logout uses DELETE /api/auth/device/:tokenId. Old clients calling GET /api/auth/devices receive an empty list and limit 0, so no client needs a device management screen.
- Session cookies carry `session_gen`. A new account (`createUser`, OIDC provisioning, user-backup restore) gets a random non-zero generation; deleting a user and re-creating the same username therefore cannot revive a cookie issued for the old account. Password changes bump the generation as before. The admin delete route also calls `invalidateReadCache(username)` and `invalidateUserPageCaches(username)` after `deleteUser`: otherwise the DB rows are gone but the process-local read-ids/series memo and username-keyed page/recommendations/following caches would still serve the old account's state to a recreated same-name user until their TTL (regression test `test/admin-user-delete-cache.test.js`). Portable backup never trusts `session_gen`: the export drops it, restore-created users get a fresh random nonzero generation and `replaceUsers` bumps the existing account's generation — otherwise an old cookie would authenticate again after delete + re-import and a password replacement would not end earlier sessions (regression test `test/portable-backup-session-gen.test.js`).

## Android HTTPS

- Android HTTPS with a home CA (app-only): the app's `network_security_config.xml` trusts `system` + `user` certificate stores, so a server behind a reverse proxy with a certificate from the owner's own CA (mkcert) works once that CA is installed in Android settings; chain and host name checks are not relaxed, there is no per-server CA import. No server API

## Initial administrator

On a fresh interactive installation, `install.cmd` and `install.sh` prompt for the admin password twice; CLI installers also offer port and data directory on clean interactive installs. Upgrades keep existing credentials. Docker, unattended installs and direct server startup use `INPX_BOOTSTRAP_ADMIN_PASSWORD` when configured; keep unattended and Docker bootstrap compatible. Otherwise the server generates a password in `.initial-admin-password` under `DATA_DIR`. Change a generated password in the profile and remove its file after signing in.
For Windows, build the per-user graphical installer from the repository root with `pwsh -File tools/build-setup.ps1` (`release/setup/Setup.exe`, .NET Framework compiler).
On Unix, setup initializes the database as the service user after fixing application directory ownership. A configured password is applied during installation even without a terminal. An external `DATA_DIR` must be writable by the service user.

## Session cookies, Basic auth, CSRF and `TRUST_PROXY`

- **Basic auth (OPDS, API)**: a successful scrypt check is cached for 5 min (key includes the current password hash; `blocked` is re-read every request). Failures count toward the login rate limiter per IP (`LOGIN_MAX_ATTEMPTS`), so a client with a stale password locks that IP's web login for the window too.
- **Session cookie**: `v2|<issuedAtSec>|<username>:<sessionGen>.<hmac>` (`src/services/session.js`) is rejected on the server after `SESSION_MAX_AGE_MS` (`0` = no server limit); legacy `<username>:<sessionGen>.<hmac>` cookies are still accepted until the next login.
- **CSRF**: skipped for Basic auth only without `Sec-Fetch-Site` or with `same-origin`/`none`; device Bearer always skips CSRF.
- **`TRUST_PROXY`**: accepts `true` (any hop), a proxy hop count (`1`), or an address list (`loopback`, CIDR) — see `parseTrustProxy` in `src/config.js`.

- Cluster settings propagation: every `setSetting()` calls the notifier registered by `src/server.js`; the server coalesces writes of one tick into one `settings-changed` IPC (primary forwards it to peer workers). A worker drops `_settingCache` on that message and calls `reloadRuntimeSettingsFromDb()` (`src/services/runtime-settings.js`) to re-read the process-global delivery settings (`disabled_download_formats`, `download_filename_style`, `fb2_webp_images`). This covers ACL keys such as `allow_anonymous_*` written by admin routes and helper-saved settings (SMTP/OIDC/password-reset/telegram go through the same `setSetting`), so peers no longer keep accepting anonymous requests or serving old formats indefinitely. Regression: `test/settings-change-notifier.test.js`.
- Session cookie options live in `src/services/session-cookie.js` and are shared by password/admin login, register, change-password, lite login/profile and OIDC callback: `sessionCookieOptions(req)` sets `secure` only when `SESSION_SECURE_COOKIE=true` AND the request is HTTPS (reverse-proxy aware via req.protocol/req.secure), and omits `maxAge` when `SESSION_MAX_AGE_MS=0` (an explicit maxAge:0 makes Express emit Max-Age=0/Expires=now, deleting the cookie immediately). `oidcFlowCookieOptions(req)` uses the same secure decision, so OIDC flow+session cookies work over plain-HTTP LAN with SESSION_SECURE_COOKIE=true. Regression: `test/session-cookie-options.test.js`.
- Token expiry pruning compares `julianday(expires_at) < julianday('now')` for telegram_link_tokens, app_pairing_tokens and password_reset_tokens (ISO strings with `T…Z` sort after SQLite `datetime('now')` at the same day, so expired rows survived until the next day). Regression: `test/token-expiry-prune.test.js`.

- Lite profile passwords mirror the main profile for OIDC-provisioned accounts (`has_local_password=0`): `GET /lite/profile/settings` hides the `currentPassword` input and shows “Set password”; `POST /lite/profile/password` skips `verifyPassword(currentPassword)` when no local password exists, calls `changePassword()` (which sets the flag) and answers with `profile.passwordSet`. Regular local accounts still require the current password. Regression: `test/lite-oidc-local-password.test.js`.

- After a successful lite password change the response renders `csrfTokenForSession(freshUser.username, freshUser.sessionGen)` instead of the old request token: `changePassword` bumps `session_gen` and a new session cookie is issued, so the stale token would make the very next lite form POST fail with 403. Regression: `test/lite-oidc-local-password.test.js` (old token 403, fresh token 200).

- Users JSON backup (additive field `oauthLinks`) exports each user's `oauth_users` rows (`provider`, `providerUserId`, `email`, `displayName`) and restores them on import only for usernames newly created by that import (existing usernames are skipped and never get new OAuth identities attached from a backup). Without the provider link an OIDC-only account (random unusable local hash) was restored but could not log in again: local login impossible and OIDC login stopped at `OIDC_EMAIL_EXISTS`. Restore never steals an identity: if `getOauthUser(provider, providerUserId)` is already linked to any username, the link is left untouched. Old backups without `oauthLinks` still import (non-breaking); import summary gains `oauthLinks`. Regression: `test/user-backup-oidc.test.js`.

- Admin SMTP page never receives/renders the decrypted password: GET passes only `hasPassword`, the password input has `value=""` and a “saved — leave blank to keep” placeholder, and POST `/admin/smtp` with a blank `pass` preserves the stored encrypted value; a non-empty `pass` replaces it. Regression: `test/admin-smtp-password-hidden.test.js`.

- Clearing SMTP credentials remains possible explicitly: when a password is saved the admin page renders a `clearPass` checkbox; `POST /admin/smtp` with `clearPass=1` writes an empty password, while a blank password alone still preserves it. Regression: `test/admin-smtp-password-hidden.test.js`.

- `updateUser` with a password now sets `has_local_password = 1` (an admin password reset for an OIDC account must turn on the normal current-password checks) and both `updateUser`-password and `changePassword` delete all outstanding `password_reset_tokens` for that user (a previously mailed reset link stops working; other users' tokens remain). Regression: `test/admin-password-oidc-reset-tokens.test.js`.
- Admin SMTP `test=1` validates candidate settings but restores the previous `getSmtpSettings()` snapshot on any verification error, so a failed test connection cannot overwrite a working SMTP configuration. Regression: `test/admin-smtp-password-hidden.test.js`.

- OIDC discovery cache key includes a SHA-256 hash of `clientSecret` in addition to issuer/clientId: rotating the secret or restoring settings via portable backup cannot reuse the old `openid-client` config for up to 5 minutes. `getOidcSettings` reads the new secret after settings-cache invalidation.

- Login rate limiting keeps the shared IP bucket plus a per-(IP, username) bucket. Failures increment both; a successful login clears that username's bucket and the shared IP bucket (`clearLoginAttempts(req, loginName)`), but leaves other usernames' per-user buckets intact, so an attacker with any valid account cannot reset the admin lockout by logging into their own account from the same IP and a normal successful login does not cause an immediate IP lockout. The username is SHA-256-hashed for the bucket key (bounded memory). `registerFailedLogin`/`isRateLimited` accept the login name (older callers without it keep IP-only behaviour). Regression: `test/login-rate-limit-per-user.test.js`.
- CLI password resets now revoke sessions and outstanding reset links: `upsertUser` conflict branch bumps `session_gen`, sets `has_local_password = 1` and deletes `password_reset_tokens`; `scripts/reset-admin.js` sets `has_local_password = 1`, deletes reset tokens, and gives a new admin a random non-zero `session_gen`. Regression: `test/admin-password-oidc-reset-tokens.test.js`.

- Login limiter keeps IP buckets in `loginAttempts` and username buckets in a separate bounded `loginUserAttempts` map (4096, oldest evicted); the IP counter is always incremented even if the user-bucket map is full, so flooding usernames cannot disable failure counting. Username keys use the trimmed raw login (case-sensitive like `getUserByUsername`) hashed with SHA-256. Regression: `test/login-rate-limit-per-user.test.js` (10 500-name flood still locks admin after `loginMaxAttempts`).

- A replacement password-reset token no longer deletes older tokens at creation. `/forgot-password` revokes older links only after SMTP delivery succeeds; if sending fails the just-issued token is deleted and previously delivered links stay valid. `revokeOtherPasswordResetTokens` / `deletePasswordResetToken` exported; regression in `test/admin-password-oidc-reset-tokens.test.js`.

- Cluster lifecycle: the cluster primary now forwards SIGTERM/SIGINT to all workers and exits after they drain (10 s hard deadline), instead of only setting a local flag; new-books Telegram announcements are no longer gated on being the polling leader; `settings-changed` and `portable-restore` restart every worker's scan scheduler. Read-state mutations broadcast `user-read-changed` (worker→primary→peers) to invalidate peer read/page/recommendation caches immediately.

- Admin user edit pre-validates e-reader email availability before `updateUser`, avoiding partial password/role changes on conflict. Cluster shutdown forwards an IPC `shutdown` message so Windows workers also run gracefulExit; portable restore restarts the local worker's scan scheduler too. E-reader email setter normalizes and rejects account/e-reader cross-field conflicts; ambiguous legacy duplicate e-reader addresses no longer reset the first account.

- Migration v8 adds atomic SQLite triggers preventing account/e-reader email identity conflicts on INSERT and UPDATE OF email, ereader_email (existing legacy duplicates stay loadable; unrelated updates still work). User-backup import and OIDC provisioning pre-sanitize cross-field conflicts; setters map trigger conflicts to `Email already in use`. Regression: `test/migrations-v8-email-uniqueness.test.js`, `test/ereader-email-uniqueness.test.js`.

- Migration v9 replaces the v8 single UPDATE trigger (which re-checked both identity fields) with separate `UPDATE OF email` / `UPDATE OF ereader_email` triggers that only validate the field that actually changed; legacy duplicates on the other field no longer block valid edits.

- `POST /admin/login` invalidates the cached session-user row (`invalidateSessionUserCache`) and re-reads the user before issuing its cookie, matching `/login` and `/lite/login`: after a password/session-gen change written by another worker or CLI, the fresh admin cookie is accepted immediately instead of bouncing back to `/admin/login` until the session-user cache TTL expires. Regression: `test/admin-login-session-cache.test.js`.

- Basic-auth failure checks and registration pass the attempted username into the rate limiter, so the per-(IP, username) bucket cannot be reset by the attacker's own successful login. Regression: `test/basic-auth-user-rate-limit.test.js`.
- Self-update restores `update-backup` only when that backup was created by the current attempt (a corrupt archive can no longer restore a stale previous release; the successful backup stays available for manual recovery). ZIP entries use `readZipEntryBuffer` with `MAX_SINGLE_FILE` per-entry streamed byte limit instead of `entry.buffer()`, preventing decompression OOM before quota checks. Regression: `test/self-update-stale-backup.test.js`.

- `users.last_login_at` is written by `recordUserLogin(username, method)` on successful `/login`, `/admin/login`,
  `/lite/login`, `/register` (automatic sign-in), OIDC callback, Android `POST /api/auth/device` and
  `POST /api/auth/pairing/redeem`, plus successful Basic auth at most once per user per 5 minutes
  (OPDS sends credentials on every request). Password changes and session-cookie reissues do not count. Migration
  v11 seeds it from the retained `system_events` sign-in messages (`details.username`, invalid JSON
  ignored, events predating account creation excluded). Migration v12 clears pre-creation login timestamps left by older builds. Basic auth on GET /health, GET /api/profile with X-INPX-Connection-Test: 1 and POST /api/auth/device does not add a separate login. Token issuance records the device login. Every successful `recordUserLogin` also appends a `login` action to `user_activity_log`
  with `details.method` (`web`, `admin`, `lite`, `register`, `oidc`, `device`, `pairing`, `basic`).
  Admin → Users → Statistics shows it in the summary and action journal; regression
  `test/admin-user-activity.test.js`.

- `POST /admin/settings/password-policy` toggles `relaxed_user_passwords` (`'0'` default). When `'1'`, regular users (`role !== 'admin'`) can register, change, reset, or be assigned ASCII passwords of at least 4 characters without lowercase/uppercase/digit requirements (web/lite profile hints adapt accordingly); admin accounts always keep the strict 8+ `a-z`/`A-Z`/`0-9` policy. Admin-only setting (Android has no registration or password-change UI). Regression: `test/password-policy.test.js`.

## Initial setup

Only creation of the users table marks a new library for setup. Local web, admin and OIDC sign-in redirect administrators to `/admin/setup` while `admin_setup_pending=1`. Pausing or finishing clears the prompt. No unauthenticated first-user endpoint. Docker and headless bootstrap stay unchanged. Inline administrator profile forms still require the authenticated session and CSRF checks. Refresh the wizard CSRF token after changing the password. Generate the Android pairing code only when the panel opens.

## Guest catalog protection

GET /api/books/:id/fantlab and /litres require authentication even for open catalogs (401 for guests). Guest /details returns false for both provider flags. Android already sends authenticated requests. All responses, including static files, send X-Robots-Tag: noindex, nofollow. This directive relies on crawler cooperation. Do not block crawling in robots.txt if crawlers need to see the header.

Guest full covers, uncached thumbnail generation, uncached publish-info (only when disk/archive I/O is needed — archive non-FB2 and cached loose non-FB2 return empty without consuming tokens), author portraits (`/api/authors/portrait`, `/api/books/:id/author-photo`), local reviews (`/api/books/:id/review`), illustrations (`/api/books/:id/illustrations`, `/api/books/:id/illustration/:idx`), and cold book details (Web `/book/:id`, Lite, `/details`, series hero fallback `/facet/series/:value`, and anonymous OPDS `/opds/book` / `/opds/v2/book/:id`) share a separate 240-token bucket per client IP per process, refilling at four per second. Secondary best-effort detail lookups (series hero annotation, anonymous OPDS book annotation) skip extraction without failing the page or feed when the guest budget is exhausted. Batch requests reserve one token per distinct uncached book before extraction. A 429 includes Retry-After. The ordinary browse limit still applies separately. Configure TRUST_PROXY for the trusted proxy address or network so Express req.ip identifies clients.

Full anonymous reading on /read/:id and /lite/read/:id uses the cold book-details budget. Device-token changes and user changes (including Telegram and e-reader mail permissions) evict local auth entries and notify cluster peers via auth-invalidated after synchronous transactions finish. Peers evict without rebroadcasting.
