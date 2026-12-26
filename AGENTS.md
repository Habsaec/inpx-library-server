# INPX Library Server — Agent Instructions

Keep this file compact (**core rules only**, well under the 60 KB instruction budget — it was once 145 KB and silently truncated). Detailed subsystem specs live in `docs/agents/`; read the relevant file before editing and update it in the same commit. When code and docs disagree, code wins — then fix the doc.

## Reference map

| Subsystem | Reference | Touching |
|---|---|---|
| Sources & indexing (INPX, folder, Calibre, sidecars) | `docs/agents/indexing-sources.md` | `src/inpx.js`, `src/folder-indexer.js`, `src/calibre-indexer.js`, `src/folder-sidecar-meta.js`, `src/services/folder-watcher.js`, `src/archives.js` |
| User data safety (delete, reindex, backup/restore) | `docs/agents/data-safety.md` | `deleteSourceProgressive`, `reattachDetachedUserData`, `src/services/portable-backup*.js`, `src/services/migrations.js` |
| Performance, event loop & SQLite tuning | `docs/agents/performance.md` | SQL over `active_books`, boot work, `src/services/query-worker.js`, `src/services/cache.js` |
| Conversion & delivery (fbc, formats, e-mail) | `docs/agents/conversion-delivery.md` | `src/conversion.js`, `src/fb2cng-*.js`, `src/download-formats.js`, `src/routes/download.js` |
| OPDS 1.x / 2 | `docs/agents/opds.md` | `src/routes/opds*.js`, `src/opds-*.js`, `src/templates/opds.js` |
| Telegram bot | `docs/agents/telegram.md` | `src/services/telegram-*.js` |
| Reader plane (position, bookmarks, notes, KOSync, TTS) | `docs/agents/reader-sync.md` | `src/routes/reader.js`, `src/kosync*.js`, `src/services/kosync-position-bridge.js`, `public/reader*.js`, `public/position-sync.js` |
| Appearance (palette, themes, background, covers) | `docs/agents/appearance.md` | `src/services/theme-*.js`, `src/services/ui-customization.js`, `src/services/cover-tones.js`, `public/styles.css` |
| Admin UI system | `docs/agents/admin-ui.md` | `src/templates/admin.js`, admin blocks of `public/styles.css` |
| Catalog, search & facets | `docs/agents/catalog-search.md` | `searchBooks`, `src/search-*.js`, `src/routes/browse-api.js` |
| Personal lists, ratings, goal & preferences | `docs/agents/personal-lists.md` | `src/routes/library.js`, `src/routes/user-api.js`, `src/routes/browse-api.js` |
| Shelves, smart shelves, collections, home layout | `docs/agents/shelves-collections.md` | `src/smart-shelves.js`, `src/collections.js`, `src/home-layout.js` |
| Android app-only behaviour | `docs/agents/android-app.md` | app behaviour without a server route |
| Auth (pairing, OIDC, sessions, CSRF, setup, TLS) | `docs/agents/auth.md` | `src/routes/auth-routes.js`, `src/routes/oidc.js`, `src/services/oidc.js` |

## Unified ecosystem (server + Android reader)

**INPX Library Server** and **inpx-book-reader** (`../inpx-book-reader`) are one product; web UI and Android reader are **equal clients**.

| Rule | Meaning |
|------|---------|
| API-first metadata | Series, author, genres come from the INPX index via `/api/*`, not client-side file parsing |
| Paired changes | New/changed API routes require matching updates in reader `inpxClient.ts` and `docs/agents/*.md` in both repos |
| **Feature parity (before release)** | Every user-facing feature must work in both web UI and Android reader before release (API + `inpxClient.ts` + app UI + `docs/agents/`). Complex/experimental features may land in 2 sequential commits (API + web, then Android). Server internals, perf work, and admin-only settings stay web/server-only (state explicitly) |
| Sync by `bookId` | Position, bookmarks, annotations sync via server APIs; on-disk path is a download-time snapshot |
| Restart after routes | Restart the server after adding/changing route handlers |
| Additive API | Keep responses backward-compatible; Android and OPDS depend on stable contracts |
| Android-only reader | `inpx-book-reader` targets **Android APK only** — never design API/UX for iOS/desktop/web client |

## Project Overview & Commands

- Single-package **Node.js (ESM)** self-hosted ebook server: Express, SQLite (`better-sqlite3`), vanilla JS/CSS, Docker (**not** a monorepo/workspace). Goals: stability, backward compatibility, low resource usage, performance, maintainability.
- Exception: `site/` is the Astro Starlight public docs site (EN root + `/ru/`, `.github/workflows/site.yml`) with its own `package.json`, excluded from server/Docker; run its npm commands from `site/` and keep install/config in step with README.
- Run server commands from repository root (verify CWD, `package.json`, script name first; prefer existing scripts):
  - `npm install` | `npm run dev` | `npm start`
  - `npm test` — full suite; `npm run test:coverage` — `src/**` coverage (Node built-in, zero deps)
  - `npm run lint` — bug-net ESLint (`eslint.config.js` catches defects, not style; runs before tests in CI)
  - `npm run check:ecosystem` — runs server `lint`, `test`, and sibling `../inpx-book-reader` `verify:guards` in one pass

## Architecture, Compatibility, Performance & Database

- **Architecture**: minimal diffs, incremental explicit code, existing helpers/patterns, targeted local refactoring inside the modified module. Avoid mass refactoring, unnecessary abstractions, large rewrites, formatting-only diffs. **Never introduce** React, Vue, Svelte, TypeScript, ORM, enterprise patterns, DI, or CQRS/event sourcing.
- **Compatibility**: never silently break API responses, DB, Docker, OPDS, configs, or env vars; prefer additive changes.
- **Performance**: targets NAS/Raspberry Pi/Docker/low-RAM hosts with 700k+ books, huge archives, slow disks. Avoid huge in-memory datasets, full archive extraction, memory-heavy scans, unnecessary buffering; prefer streaming, pagination, batching, indexed SQL, incremental work.
- **Database (core)**: SQLite (`better-sqlite3`), prepared statements, existing helpers, indexed queries; additive schema migrations preserving old DBs; **one** `library.db` (settings, users, catalog, FTS, cover cache — never split). Dashboard counters read `library_stats_snapshot`. `/health` does no DB work (watchdog timeout = blocked event loop). See `docs/agents/performance.md` for event-loop hygiene, `active_book_ids` projection, index stats, SQLite cache/mmap, and query-worker rules.

## Filesystem, Security, OPDS, Workflow & Dependencies

- **Filesystem**: normalize/validate paths, prevent traversal, validate archive extraction paths; never overwrite silently, auto-delete user files, or assume case sensitivity.
- **Security**: validate input, sanitize filenames, verify permissions, preserve auth middleware; never log passwords/tokens, expose SMTP credentials, or trust request params (details in `docs/agents/auth.md`).
- **OPDS**: preserve KOReader & FBReader compatibility (feed structure, auth, MIME types, pagination, URLs, valid XML).
- **Workflow**: read `AGENTS.local.md` before local UI checks (reuse its dev server & DB). Analyze surrounding code, find root cause first for bugs, check compatibility/Docker/perf/memory for features.
- **Dependencies**: check existing helpers and Node built-ins first; prefer zero-dep/mature/already-used packages; never add deps for trivial utilities, formatting, or one-time wrappers.

## Testing Expectations

- Run `npm run check:ecosystem` before finalizing/committing server changes.
- **Cross-cutting changes** (CSS splits, route auth/rate-limits, search/parser rewrites): add a whole-class contract test (`test/ecosystem-contracts.test.js`), not one case, plus an independent diff review pass before committing.
- Verify affected routes, npm scripts, Docker startup, DB compatibility, and huge-library/low-RAM impact.
- **Route smoke tests**: new/changed `src/routes/*` need real-template smoke tests over a minimal catalog (`test/library-routes-smoke.test.js`, `test/admin-routes-smoke.test.js`, `test/opds-routes-smoke.test.js` — stubs hide 500s).
- **Coverage floor**: CI enforces `npm run test:coverage` ≥ **lines 80 / branches 68 / functions 80** — add tests, never lower thresholds.
- **Docker CI**: PRs to `master` touching image inputs (or manual pre-release) build & smoke-test `amd64`/`arm64` on native runners (first login, indexing, persistence after container recreation); only release runs upload/tag images.

## Git, Branches & Windows Native Modules

- Default branch: **`master`**. No `git checkout -b` for routine edits or forgotten ad-hoc branches (working branch allowed for large/risky multi-step tasks, merged back to `master`). Never auto-create branches via UI. Commit or `git stash push -u` before switching. Offer to commit on `master` after logical chunks; never push unless asked.
- Never modify `install.cmd`, `start-server.cmd`, or Windows launchers unless explicitly requested.
- **Windows native modules**: production runs **`runtime\node.exe`** (Node 24). Never `npm rebuild` under another Node without telling the user to run `install.cmd` afterward; fix `better-sqlite3`/`NODE_MODULE_VERSION` mismatches via `install.cmd`, not custom rebuild scripts. If OS temp is unwritable, the test runner falls back to a matching-ABI Node or a cleaned-up in-checkout temp dir.
- **Recovering work**: check `git branch -a`, `git stash list`, `git reflog`, and uncommitted files on `master` first.
