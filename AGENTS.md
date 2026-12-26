# INPX Library Server — Agent Instructions

Rules for any agent working in this repository. Read this file completely: it holds
**only rules** and fits in an agent's instruction budget.

The detailed spec of each subsystem lives in `docs/agents/`, one file per area (map
below). Open the file for the area you are about to change, follow it, and update it
in the same commit as the code. When code and documentation disagree, the code wins —
then fix the document.

Why the split: the spec used to be a single 145 KB `AGENTS.md`, while an agent's
instruction budget is 64 KB. The file was silently truncated on load, so roughly half
of the rules was never read by anyone. Keep this file under 60 KB: new detail belongs
in `docs/agents/<topic>.md` plus one row in the table below.

## Reference map

| Subsystem | Reference | Read it before touching |
|---|---|---|
| Sources and indexing (INPX, folder, Calibre, sidecars) | `docs/agents/indexing-sources.md` | `src/inpx.js`, `src/folder-indexer.js`, `src/calibre-indexer.js`, `src/folder-sidecar-meta.js`, `src/services/folder-watcher.js`, `src/archives.js` |
| User data safety (source delete, reindex, backup / restore) | `docs/agents/data-safety.md` | `deleteSourceProgressive`, `reattachDetachedUserData`, `src/services/portable-backup*.js`, `src/services/migrations.js` |
| Performance / event loop | `docs/agents/performance.md` | any SQL over `active_books`, boot work, `src/services/query-worker.js`, `src/services/cache.js` |
| Conversion and delivery (fbc, formats, e-mail) | `docs/agents/conversion-delivery.md` | `src/conversion.js`, `src/fb2cng-*.js`, `src/download-formats.js`, `src/routes/download.js` |
| OPDS 1.x / 2 | `docs/agents/opds.md` | `src/routes/opds*.js`, `src/opds-*.js`, `src/templates/opds.js` |
| Telegram bot | `docs/agents/telegram.md` | `src/services/telegram-*.js` |
| Reader plane (position, bookmarks, notes, KOSync, TTS) | `docs/agents/reader-sync.md` | `src/routes/reader.js`, `src/kosync*.js`, `src/services/kosync-position-bridge.js`, `public/reader*.js`, `public/position-sync.js` |
| Appearance (palette, theme sets, background, effects, covers) | `docs/agents/appearance.md` | `src/services/theme-*.js`, `src/services/ui-customization.js`, `src/services/cover-tones.js`, `public/styles.css` |
| Admin UI system (spacing, buttons, empty states, alerts, confirmations) | `docs/agents/admin-ui.md` | `src/templates/admin.js`, admin blocks of `public/styles.css` |
| Catalog, search and facets | `docs/agents/catalog-search.md` | `searchBooks` in `src/inpx.js`, `src/search-*.js`, `src/routes/browse-api.js` |
| Personal lists, ratings, goal, preferences | `docs/agents/personal-lists.md` | `src/routes/library.js`, `src/routes/user-api.js`, `src/routes/browse-api.js` |
| Shelves, smart shelves, collections, home layout | `docs/agents/shelves-collections.md` | `src/smart-shelves.js`, `src/collections.js`, `src/home-layout.js` |
| Android app-only behaviour | `docs/agents/android-app.md` | anything the app does without a server route |
| Auth (pairing, OIDC, app TLS) | `docs/agents/auth.md` | `src/routes/auth-routes.js`, `src/routes/oidc.js`, `src/services/oidc.js` |

## Unified ecosystem (server + Android reader)

Web, Lite and Android pagination open the page input from the total page count. The current page is a separate highlighted number. Navigation uses the existing pagination contract.

Web and Android use GET/POST /api/ereader-email and POST /api/send-to-ereader/:id. Only accepted attachments enter the personal sent list in GET /api/reading-stats/year. See docs/agents/conversion-delivery.md.

Android password and QR login use independent sessions. No device management UI or per-account device limit. Keep logout and existing tokens compatible (docs/agents/auth.md).

Web and Android group catalog, facet and recent editions by normalized author/title before pagination. Search suggestions open details with editionCount, ext and lang. Pick matching editions and add personal sentToEreader flags after the shared cache. Keep per-edition IDs and the raw batch path (docs/agents/catalog-search.md).

The web catalog lists books with an empty query. Android opens search and shortcuts without loading a book list until the user searches, filters or selects a section. Use the existing paginated catalog endpoint, never the recent arrivals feed. Keep smart shelf creation under filters and check long action labels on narrow screens. Offline access to device downloads is Android-only.

**INPX Library Server** and **inpx-book-reader** (sibling repo `../inpx-book-reader`) are one product during development.

| Rule | Meaning |
|------|---------|
| API-first metadata | Series, author, genres come from the INPX index via `/api/*`, not from client-side file parsing |
| Paired changes | New/changed API routes require matching updates in reader `inpxClient.ts` and both `AGENTS.md` files |
| **Feature parity (before release)** | Every new or changed **user-facing feature** must ship in both the web UI **and** the Android reader (`../inpx-book-reader`) before release: server API + `inpxClient.ts` + the app screen/UI + relevant `docs/agents/` notes. Non-trivial or experimental features may be delivered in **two sequential steps/commits** (server API + web UI first, then Android reader) rather than forced into one oversized task. Only server internals, performance work and admin-only settings are web/server-only — say so explicitly when that is the case |
| Sync by `bookId` | Reading position, bookmarks, annotations sync through server APIs; on-disk file path is a download-time snapshot |
| Restart after routes | Restart the server after adding or changing route handlers |
| Additive API | Prefer backward-compatible response changes; Android and OPDS depend on stable contracts |
| Android-only reader | `inpx-book-reader` targets **Android APK only** — do not design API or UX for iOS/desktop/web client |

- Product priority: web UI and Android reader are **equal clients** — a user-facing feature is release-ready only when it works in both (see «Feature parity» above). Admin and server-maintenance features stay web-only

Reading time uses the device calendar. Web and Android send optional `utcOffsetMinutes` (minutes east of UTC, −720…840) with POST /api/books/:id/reading-time. GET /api/profile and GET /api/reading-stats/time use `X-UTC-Offset-Minutes` or the web `readingOffset` cookie. Missing or invalid offsets fall back to the server calendar. No client-supplied timestamp or historical rebucketing.

FB2 position and bookmark compatibility across section layouts is specified in `docs/agents/reader-sync.md`.
Selection dictionary and spoiler-safe previous mentions share public/reader-shared/selection-lookup.js with Android. The dictionary API and range-bound excerpt contract are in docs/agents/reader-sync.md.

Book-scoped bookmark and annotation mutations require the matching book id. An already absent row returns 404, which both clients treat as a completed deletion.

Shelf INPX export (`GET /api/shelves/:id/export-inpx`) is paired: Web `/shelves` and `/shelves/:id` buttons plus Android `fetchShelfInpxExport` (streams to the configured folder via BookStorage) + `ShelfCard`/`LibraryCollections`/open-shelf actions; see `docs/agents/shelves-collections.md`. Magic-byte format sniffing, `.fbd` sidecars, `overwrite_fb2_info`, `download_filename_template` and `metabib` indexing are server/admin-only features (no Android client changes required).

TTS player/voice selection and speech errors are shared by web and Android in `public/reader-shared/reader-tts.js`. Android screen-off playback, media volume keys and foreground-service lifecycle are native-only; see `docs/agents/android-app.md`. These require no server API.

---

## First-run setup

The web-only admin wizard uses /admin/setup. For Windows build the per-user graphical installer from the repository root with `pwsh -File tools/build-setup.ps1` (release/setup/Setup.exe, .NET Framework compiler). CLI installers offer port and data directory on clean interactive installs. Keep unattended and Docker bootstrap compatible.

## Project Overview

This repository is a self-hosted ebook library server.

Repository type:

* single-package Node.js application
* NOT a monorepo
* NOT a workspace-based repository
* exception: `site/` is the public website (Astro Starlight, en at the root + ru under `/ru/`, GitHub Pages via `.github/workflows/site.yml`) — a separate package with its own `package.json`, never part of the server or Docker image; run its npm commands from `site/`. Docs pages there are marketing/docs only (no feature-parity duty), but keep them in step with README install / config sections

Main stack:

* Node.js
* Express
* SQLite (better-sqlite3)
* ESM modules
* Vanilla frontend JavaScript
* Docker

Primary goals:

1. Stability
2. Backward compatibility
3. Low resource usage
4. Performance
5. Maintainability

---

## Working Directory Rules

Repository root is the primary working directory.

All commands must be executed from repository root unless explicitly specified otherwise.

Never:

* run npm commands from nested directories
* assume monorepo structure
* invent alternative workflows

Before executing commands:

1. verify current working directory
2. verify package.json exists
3. verify command exists in package.json scripts

---

## Main Commands

Install dependencies:

```
npm install
```

Development:

```
npm run dev
```

Production:

```
npm start
```

Tests:

```
npm test
```

Coverage of the server code (`src/**` only, built-in Node reporter — no extra dependency):

```
npm run test:coverage
```

Lint — a bug net, not a style police (`eslint.config.js` holds only rules that catch real defects:
duplicate keys, code after a return, assignment to a constant). CI runs it before the tests:

```
npm run lint
```

Do not bypass existing npm scripts unless necessary.

Prefer existing workflows and scripts.

---

## Architecture Principles

The codebase prioritizes:

* simplicity
* predictability
* maintainability
* low memory usage

Prefer:

* minimal diffs
* incremental changes
* explicit code
* existing project patterns
* reusable helpers
* targeted local refactoring within the modified module (extracting helpers, splitting overly long functions) when it simplifies the current change

Avoid:

* mass refactoring
* unnecessary abstractions
* large rewrites
* formatting-only changes

Never introduce:

* React
* Vue
* Svelte
* TypeScript
* ORM
* enterprise architecture patterns
* dependency injection
* CQRS/event sourcing

---

## Compatibility Requirements

Backward compatibility is critical.

Never silently break:

* API responses
* database compatibility
* Docker compatibility
* OPDS compatibility
* configuration formats
* existing environment variables

Prefer additive changes over breaking changes.

---

## Performance Constraints

Target environments include:

* NAS devices
* Raspberry Pi
* Docker containers
* low-memory systems

Libraries may contain:

* hundreds of thousands of books
* huge archives
* slow disks
* limited RAM

Performance and memory efficiency are important.

Avoid:

* loading huge datasets into memory
* full archive extraction
* memory-heavy scans
* unnecessary buffering

Prefer:

* streaming
* pagination
* batching
* indexed SQL queries
* incremental processing

---

## Database Rules

Database:

* SQLite
* better-sqlite3

Use:

* prepared statements
* existing DB helpers
* indexed queries

Avoid:

* ORM
* query builders
* unnecessary schema rewrites
* loading large result sets fully into memory

Schema changes must:

* be additive
* preserve old databases
* include migration logic

Settings, users, catalog, FTS and cover cache live in **one** `library.db`. Do not split the file. Dashboard counters use `library_stats_snapshot` (written after catalog refresh) so admin pages do not `COUNT(DISTINCT)` million-row views. `/health` does no DB work — a watchdog timeout means the Node event loop is blocked (heavy sync SQLite), not a missing health query.

Event-loop hygiene (700k-book libraries): `refreshCatalogBookCounts` runs in a `worker_threads` worker (`src/services/catalog-counts-worker.js`, own connection, chunked UPDATEs; `CATALOG_COUNTS_INLINE=1` forces the old inline path) — never call it for a single book, use `adjustCatalogCountsForBook(id, ±1)`. The same worker pass groups by language and fills `catalog_lang_counts` (`kind` 1 authors / 2 series / 3 genres, raw `lang`, `book_count`; meta `catalog_lang_counts_ready`, set to `0` by the inline fallback, rebuilt once at boot when missing): author / series / genre lists filtered by profile languages read it instead of a GROUP BY over `active_books` (genres 11 s → 2 ms, series 4.5 s → 0.1 s, authors 50 s → ~0.4 s on 684k books) and fall back to counting books until it is ready. `dropBooksTableIndexes` → `ensureBooksTableIndexes` must end with `analyzeBooksIndexesYielding()`: DROP INDEX wipes `sqlite_stat1` and without stats the planner sorts the whole catalog in a TEMP B-TREE (~800 ms per page instead of ~2 ms); boot re-checks via `booksIndexStatsMissing()`. Browse ORDER BY must match an existing index exactly (`idx_books_title_nocase_id`, `idx_books_series_full` — no `CAST`, `idx_books_recent_sort`, `idx_books_created_at19` for novinki); a sort key from the joined `sources` table (`flibusta_sidecar`) is only added when enabled sources differ in that flag. `show_deleted_books=1` rewrites `active_books` as `deleted = 0 OR NOT EXISTS(suppressed)`, which disables every `WHERE deleted = 0` partial index — keep it off unless debugging. `[perf] event loop stalled N s` in `runtime.log` (threshold `LOOP_STALL_LOG_MS`, default 2000) is the first thing to check for "server hangs" reports; `/health/perf` has per-route p95. Plain catalog browse (no `q`) reads the materialized `active_book_ids` while `active_books_projection_state.dirty = 0` and the filter fingerprint matches — as `books b CROSS JOIN active_book_ids visible ON visible.book_id = b.id` (`browseFrom` in `searchCatalog`), NOT through the view `catalog_active_books`: the view let SQLite scan the id list and sort the whole catalog in a TEMP B-TREE for every page (~1 s, 2.8 s for `recent` on 620k books — the recurring «slow catalog q=""» and event-loop stalls); CROSS JOIN pins `books` as the outer loop so ORDER BY walks its sort index and LIMIT stops the walk (0–50 ms). The browse total is memoized per view + filters (`_browseTotalMemo`, TTL `PAGE_CACHE_TTL_MS`, cleared by `clearRuntimeQueryCaches`); with no filter it is `COUNT(*) FROM active_book_ids`. Keep `sqlite_stat1` present — without stats the planner stops preferring the sort index; fresh projections update individual book ids in triggers for INSERT/DELETE, actual changes to `id`/`deleted`/`lang`/`source_id`/`rowid`, genre links and suppression rows; metadata/no-op writes preserve freshness. Source enable/disable updates that source's book ids incrementally while the projection is fresh; genre renames and visibility writes during a full build mark it dirty (browse then falls back to the dynamic `active_books` view). The projection is rebuilt by `ensureActiveBooksProjection()` — single-flight, off-thread in `src/services/active-books-projection-worker.js`, with 2,000-row transactions, 64 MB cache, and a final worker-side WAL checkpoint (state `2` = building; visibility writes invalidate the pass; an additive `generation` guards against older concurrent workers publishing). Scheduled passes wait/pause while HTTP requests are active; explicit filter changes may proceed — never synchronously: `refreshCatalogBookCounts`/boot only call the debounced `scheduleActiveBooksProjection()`; `rebuildActiveBooksView` (filter settings change) awaits `ensureActiveBooksProjection()`. SQLite page cache / mmap: env `SQLITE_CACHE_SIZE_MB` / `SQLITE_MMAP_SIZE_MB` (or the `PERF_PROFILE` auto defaults) are only the startup defaults; Admin **Dashboard → Обслуживание → Память базы данных** saves `db_cache_mb` / `db_mmap_mb` (empty = back to env/auto) and `applyDbMemorySettings()` applies them to the main connection at boot and on save (other cluster workers on restart). Code that temporarily drops mmap must restore the module-level `_mmapSize`, not `config`. `recommendDbMemory()`: ≤ 2 GB RAM → 64 MB / mmap 0; otherwise mmap ≈ DB size (max 2048) within ~25% of RAM. Downloads: `resolveDownload` (single / batch ZIP / e-mail / Telegram) runs through `downloadLimiter` (`src/services/heavy-task-limiter.js`, `DOWNLOAD_MAX_CONCURRENT` 4, `DOWNLOAD_MAX_QUEUE` 100, `DOWNLOAD_QUEUE_TIMEOUT_MS` 120 s) so a download wave cannot fill the 7z queue (`SEVEN_Z_MAX_CONCURRENT` 6 / `SEVEN_Z_MAX_QUEUE` 20) that covers and the reader also need; full queues throw `SERVER_BUSY` and the HTTP layer answers 503 + `Retry-After` (`errors.serverBusy`, API code `SERVICE_UNAVAILABLE`), not a 500. A book file / INPX archive missing on disk (deleted or moved outside the catalog — e.g. a format removed by hand from a Calibre book folder while `metadata.db` still lists it) makes `readBookBuffer` (`src/fb2.js`) throw `BOOK_FILE_MISSING` and the HTTP layer answers 404 (`errors.bookFileMissing`, API code `BOOK_FILE_MISSING`, also for a single send-to-ereader; batch ZIP / e-mail skip such books), not a 500. `deleteUser` also clears `read_books`, `book_ratings`, `reader_annotations`, `reader_book_revisions`, `user_reader_revisions` and the user's Android device tokens in `meta` (a re-created same-name user must not inherit them). Basic auth (OPDS, API): a successful scrypt check is cached for 5 min (key includes the current password hash, blocked is re-read every request); failures count toward the login rate limiter per IP (`LOGIN_MAX_ATTEMPTS`), so a client with a stale password locks that IP's web login for the window too; Session cookie `v2|<issuedAtSec>|<username>:<sessionGen>.<hmac>` (`src/services/session.js`) is rejected on the server after `SESSION_MAX_AGE_MS` (0 = no server limit); legacy `<username>:<sessionGen>.<hmac>` cookies are still accepted until the next login. CSRF is skipped for Basic only without `Sec-Fetch-Site` or with `same-origin`/`none` (device Bearer always skips). `TRUST_PROXY`: `true` (any hop), a proxy count (`1`) or an address list (`loopback`, CIDR) — see `parseTrustProxy` in `src/config.js`. Cover thumb disk cache: `COVER_THUMB_DISK_TTL_DAYS` (30) / `COVER_THUMB_DISK_CACHE_MB` (2048), daily GC in `scheduler.js`. Admin **Backup** can export/import users JSON (password hashes, email, Telegram, favorite author/series **names** — not book ids, which change on reindex). Existing usernames are not overwritten.

---

## Filesystem Safety

Never trust filesystem paths.

Always:

* normalize paths
* validate paths
* prevent path traversal
* validate archive extraction paths

Never:

* overwrite files silently
* delete user files automatically
* assume filesystem case sensitivity

---

## Security Rules

Always:

* validate request input
* sanitize filenames
* verify permissions
* preserve auth middleware

Never:

* log passwords
* log tokens
* expose SMTP credentials
* trust request parameters

---

## OPDS Compatibility

Compatibility with these clients is critical:

* KOReader
* FBReader

Do not break:

* feed structure
* authentication behavior
* MIME types
* pagination semantics
* existing feed URLs

All OPDS responses must produce valid XML.

---

## Development Workflow

Before local UI checks, read `AGENTS.local.md` if present. Reuse the development server and database specified there.

Before modifying code:

1. analyze surrounding files
2. reuse existing patterns
3. reuse existing helpers
4. implement smallest safe change

When fixing bugs:

* identify root cause first
* avoid unrelated refactoring
* preserve existing behavior

When adding features:

* preserve compatibility
* estimate performance impact
* estimate memory impact
* preserve Docker compatibility

---

## Dependency Rules

Before adding dependencies:

* check existing project utilities
* check Node.js built-ins
* estimate maintenance risk
* estimate package size

Never add dependencies for:

* trivial utilities
* simple formatting
* one-time wrappers

Prefer:

* zero-dependency solutions
* mature stable libraries
* already-used packages

---

## Testing Expectations

Before finalizing or committing server changes, run `npm run check:ecosystem` (runs `npm run lint`, `npm test`, and sibling `../inpx-book-reader` `npm run verify:guards` in one command). For cross-cutting changes (CSS splits, route auth/rate-limits, search/parser rewrites), add a contract test over the whole class (all routes, all selectors, or full parity range — see `test/ecosystem-contracts.test.js`) rather than a single spotted case, and do an independent diff review pass before committing.

Before finalizing changes:

* verify affected routes
* verify npm scripts still work
* verify Docker startup
* verify DB compatibility
* verify memory impact

For performance-sensitive changes:

* consider huge library scenarios
* consider low RAM environments

The route layer is the least covered part of the server: `src/routes/*` run at 6–65 % lines while the
`src/*.js` logic files sit at a median of 89 %. A new or changed route module needs a smoke test that
mounts it with the **real** templates over a minimal catalog — see `test/library-routes-smoke.test.js`
(21 browser pages), `test/admin-routes-smoke.test.js` (10 admin pages) and `test/opds-routes-smoke.test.js`.
Stubs hide exactly the 500s such a test is for. CI runs `npm run test:coverage` with a floor
(lines 80 / branches 68 / functions 80): a change that drops coverage below it fails the build, so
add the test rather than lowering the number.

The Docker workflow builds and smoke-tests `amd64` and `arm64` images on native
runners for PRs to `master` that change image inputs. It can also be run manually
before a release.
The smoke test checks first login, book indexing and catalog persistence after
container recreation. Only release runs upload the tested images and publish tags.

---

## Git and Branch Workflow

Default integration branch for all agent work: **`master`**.

Unless the user **explicitly** asks for a new branch, a pull request branch, or a release merge:

* **Do not** run `git checkout -b` for small routine edits or leave forgotten ad-hoc branches; a **working branch** is allowed for large or risky multi-step changes (e.g., DB migrations, search rewrites, cross-repo features) to be merged back into `master`
* **Do not** follow diff-tab / UI actions that auto-create branches (e.g. “create branch and commit”) — commit on the current branch instead, usually `master`
* **Do not** switch branches while there are uncommitted changes; commit or stash first (use `git stash push -u` if there are untracked files)

After a logical chunk of work (or when the user ends a session), offer to commit on `master` if there are uncommitted changes. Do not push unless asked.

Do **not** modify `install.cmd`, `start-server.cmd`, or other Windows launcher scripts unless the user explicitly requests it or the task is specifically about startup/install.

### Native modules (Windows)

Production startup uses **`runtime\node.exe`** (Node 24) via `start-server.cmd` / `install.cmd`.

* Do not run `npm rebuild` with a different Node version (e.g. system Node 22) without telling the user to run `install.cmd` afterward
* If tests fail with `better-sqlite3` / `NODE_MODULE_VERSION`, the fix is rebuild under the same Node as `runtime\node.exe` — usually by running **`install.cmd`**, not by inventing new rebuild scripts
* If the Windows runtime cannot write to OS temp, the test runner tries an installed Node with the same native module ABI. Otherwise it uses a temporary folder inside the checkout and removes it after the run.

### Recovering work

Before assuming work is lost, check: `git branch -a`, `git stash list`, `git reflog`, and uncommitted files on `master`.

Web /library/read and Android MyBooksTab group finished books by series by default. Modes are series, author, date (month from /api/library/read items[].readAt) and all (flat). ProfileYearReview and web year/all-time reviews show collapsed series with counts and individually linked volumes using /api/reading-stats/year covers[].series and seriesNo. The preview includes up to 60 books. Missing series go in a separate group.

Android marks the pre-login GET /api/profile probe with X-INPX-Connection-Test: 1 to avoid duplicate Basic and device login events. GET /api/shelves/:id/export-inpx returns 422 BATCH_NO_BOOKS when no book can be exported. Web and Android show a localized error. Partial ZIPs include skipped.txt with a count and up to 50 titles. Unicode indexes use UTF-8 BOM when Windows-1251 would lose data.

GET /api/series-info may include description (plain text). Web and Android prefer it to the first volume annotation. Editing is restricted to administrators on the web series page.

GET /api/books/:id/fantlab and /litres require authentication even for open catalogs (401 for guests). Guest /details returns false for both provider flags. Android already sends authenticated requests.
