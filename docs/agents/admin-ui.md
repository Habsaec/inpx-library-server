# Admin UI standards

Duplicate hide and restore buttons store encodeBookRef(id) in data-book-id-ref. Read it with resolveBookIdFromElement before sending the original ID in JSON. HTML parsing replaces raw NUL characters.

Part of the INPX Library Server agent spec. The rules every task must obey are in
[`AGENTS.md`](../../AGENTS.md); this file is the detailed reference of one subsystem.
Read it before adding or changing an admin page and update it in the same commit as the code.

Scope: the shared look and interaction patterns of the admin panel (`/admin/*`, `src/templates/admin.js`,
admin blocks of `public/styles.css`). Appearance-specific behaviour is in [`appearance.md`](appearance.md).

---

- **Admin shell & container rhythm**: `pageShell` (`mode === 'admin'`) adds `.shell--admin` on `.shell` and
  `.panel--admin` on `<main id="main-content">`, capping the admin workspace at `max-width: 1280px`
  (`margin-inline: auto`; padding `24px 28px 48px` → `20px 22px 40px` at ≤1280px → `12px 14px 32px` at ≤768px)
  with `.admin-page-intro` capped at `72ch` and single-column settings cards using `.admin-card--form` (`max-width: 880px`).
- **Shared layout primitives**:
  - `.admin-layout-2col` (`repeat(2, minmax(0, 1fr))`, `gap: 16px`, collapses to `1fr` at ≤1024px) with `.admin-span-full`.
  - `.admin-split-workspace` (`minmax(280px, 340px) minmax(0, 1fr)`, sticky `.admin-split-sidebar` + `.admin-split-main`, collapses ≤1024px) for master–detail screens.
  - `.admin-split-preview` (`minmax(0, 1fr) minmax(360px, 460px)`, sticky `.admin-split-preview-pane`, collapses ≤1100px) for editor + live preview screens.
  - `.admin-form-grid` (`align-items: start; gap: 14px 16px`, child margins zeroed), `.admin-form-grid--3` (3 → 2 at ≤1024px → 1 at ≤640px), `.admin-form-grid--port` (`140px minmax(0, 1fr)` → 1 at ≤640px), `.admin-field-group--full`, and `.admin-checkbox-row` / `.admin-checkbox-label` / `.admin-checkbox-subpanel` (never inline flex styles for checkboxes, and never combine `.admin-field-group` and `.admin-checkbox-row` on the same element).
  - `.admin-toolbar`, `.admin-card-toolbar`, `.admin-toolbar-group` (uniform `min-height: 34px` controls wrapping cleanly on narrow viewports) and `.admin-utility-strip` (compact top action bar for diagnostics / converter status).
  - `.admin-events-grid-row` (`152px 76px 104px minmax(0, 1fr)`) and `.admin-user-activity-row` (`140px 116px minmax(0, 1fr)`) for dense tabular-nums timelines; `.cover-fallback-layout` (`220px minmax(0, 1fr)` with sticky `.cover-fallback-sample`) for the cover editor.
- **Spacing comes from classes, not inline styles.** `.admin-card + .admin-card` = 16px,
  `.admin-field-group + .admin-field-group` = 12px (a hosting `.admin-form-grid` resets its own children to
  the grid gap), `.admin-form-grid + .admin-form-grid` = 12px, `.admin-actions-row` = 10px with
  `flex-wrap` and centred items. New markup uses these; `style="margin-top:…"` is only acceptable for a
  one-off hidden/output element, never for regular card/field spacing. Long multi-section admin forms
  (appearance theme editor, content catalog, Telegram, and conversion) may use the sticky
  `.admin-appearance-save` bar at the bottom of the form.
- **Primary buttons** are `class="button button-primary"` everywhere. The bare `button-primary` class
  relies on the `:is(.button, button)` compatibility rule and renders differently between pages.
- **A save row** is `<div class="admin-actions-row"><button type="submit" class="button button-primary">…`.
  There is no separate footer class; page-level forms put their save in the last actions row.
- **Empty lists inside a card** use `renderEmptyState({ title, compact: true })` from
  `src/templates/shared.js` — no second bordered box, no illustration. A page-level empty state
  (e.g. no users at all) may use the full version with the illustration and, optionally, action links.
- **«Последняя индексация» on the dashboard** prefers the last successful source scan: the chip takes
  `max(source.scanReport.lastSuccessAt, source.lastIndexedAt)` across `operations.sources`, then falls back
  to the meta `indexed_at` (`operations.lastIndexedAt`), and only then prints «нет данных». The same rule
  is duplicated in `public/app.js` (`pollOperationsDashboard`) — keep both in sync, otherwise the periodic
  AJAX refresh rolls the chip back to a stale meta date.
- **Feedback** is `renderAlert(type, text)`; it adds `role="alert"` for errors and `aria-live="polite"`
  otherwise. Do not hand-roll alert markup. Forms show the result as a redirect `?flash=` (web) or a JSON
  message (API); destructive actions confirm through `data-confirm` on the form (with `data-confirm-danger`
  when the modal should be red) or, for JS-driven actions, `await confirmAction(message, { danger: true })` —
  never `window.confirm`. An action that changes what all visitors see (e.g. activating a theme) or deletes
  uploaded files also confirms first.
- **Tabs inside an admin page** use `renderAdminTabs` + `renderAdminTabPanel` (client-side; without JS every
  panel is visible). Keep tab ids stable — the selected tab is remembered per pathname.
- **Tables on phones**: a data-heavy table gets the card-view fallback (hide `thead`, block `tr`/`td`,
  `td[data-label]::before` prints the column name) — add its class to the selector group in the
  `@media (max-width: 768px)` block of `public/styles.css` (sources / duplicates / languages / genre
  groups / collections / stored backups `.admin-backups-table` use it). A small table without labels is wrapped in `.admin-table-scroll` instead
  of being clipped. The narrow "Память базы данных" table (`table.db-memory-table`) has its own
  card-view block at `@media (max-width: 600px)` and needs `data-label` on every `<td>`.
- **Inline-hidden rows in a card-view table**: the `display: block !important` of the phone card view
  wins over an inline `style="display:none"`, so a JS-toggled row (e.g. `tr.source-edit-row` on
  Sources) would be stuck visible. Keep the exception
  `.sources-table tr.source-edit-row[style*="display:none"], .sources-table tr.source-edit-row[style*="display: none"] { display: none !important; }`
  next to the card-view rules when adding a toggleable row to such a table (both inline spellings — the
  server template writes `display:none`, `element.style.display` serializes as `display: none`).
- **A page starts with one sentence**: `<p class="admin-page-intro">…</p>` right after the flash, before
  tabs/cards. It says what the page is for, not how to use every control; the topbar already carries the
  page title.
- **Labels and hints**: every input has a `<label for>` (or is wrapped), hints use `.admin-field-hint`
  directly after the field, card explanations use `.admin-card-subtitle`. Do not use a placeholder as a
  label.
- **Field errors are server-rendered, not only flash.** A failed submit redirects with
  `?field=<exact input name>&fieldError=<message>`; the template prints `.admin-field-error` under that
  input and sets `aria-invalid="true"` (see the users page). `focusFirstInvalidField()` focuses and reveals
  it on load. Errors that belong to no single field (connection failures, permissions) stay a flash.
- **Icons** are inline SVG with `aria-hidden="true"`; an icon-only button needs `aria-label` and a title.
- **Non-icon labels**: a star rating is `<span role="img" aria-label="Рейтинг: N из 5">` with the stars
  `aria-hidden="true"`; a `+N` popover trigger carries `aria-label`/`title` ("Другие авторы: N"); links
  that open the reader in a new tab append `t('common.newTab')` to `title` and `aria-label`.
- **Standalone admin pages** (e.g. `/admin/live-logs`, rendered inline in `src/server.js`, not through
  `pageShell`) still use `t()` for every visible label and start with an `<h1>`; strings substituted by
  the page's own inline script are passed as a JSON i18n block
  (`<script type="application/json" id="live-logs-i18n">`) instead of hardcoded English.
- **Admin → Users (`/admin/users`)** uses 3 top tabs (`users`, `access`, `sso`). The `users` tab uses the
  master–detail `.admin-split-workspace` pattern: top `.admin-toolbar` (search `q`, `role`, `status` filter +
  toggleable New User panel), sticky left `.admin-split-sidebar` (`.admin-user-list` / `.admin-user-list-item`
  2-line SSR links preserving filter params, `tabular-nums` reading/read/downloaded counters), and right
  `.admin-split-main` inspector (`.admin-inspector-header` + `.admin-subtabs` for `section=account|activity|books`,
  `.admin-danger-zone` separated from Save, `.admin-user-activity-row` journal loaded only for the selected user,
  and `.admin-segmented` + flat `.admin-book-list` / `.admin-book-row` for books without nested accordions).
  Backward-compatible `?statsLogUser=<username>&statsLogPage=N` selects that user and opens `section=activity`
  (keeping `data-admin-user-activity="<username>"` on the inspector/activity container). On narrow viewports
  (`≤ 1024px`), `/admin/users` switches to a two-step list → detail flow (`.admin-users-pane.is-user-selected`
  hides the list/toolbar and shows `.admin-mobile-back-bar` with a back-to-list link and `[data-admin-user-jump]`
  user switcher) so large user directories never push the selected account down the screen.
  User creation, last login, journal and book timestamps use UTC ISO values in `<time data-admin-local>` elements.
  The browser formats each instant in the viewing administrator’s time zone, with server-local text as the
  no-JavaScript fallback. The journal is `user_activity_log`: `login`, `open_book`, `read_book`, `unread_book`,
  `unread_series`, `download_book`, `send_book`, max 500 per user (`USER_ACTIVITY_MAX_PER_USER`) with a
  book-title snapshot. The summary counts come from `listUsers()` (`readingNowCount`, `readBooksCount`,
  `downloadedCount`, `lastLoginAt`). The page is admin-only and web-only; no Android counterpart.

- **Admin → Setup wizard** (`/admin/setup`) is web-only. Save the last step per administrator in meta, never in the portable settings. Reuse source, schedule and portable backup forms. Quick skips catalog and extras. Shared forms use X-Setup-Form: 1 to return inline results. Catalog filters check the displayed code lists before saving and preserve unrelated settings. Telegram connection edits preserve announcements and templates. Show the family invitation in the summary. The folder selector is an authenticated POST with bounded local directory results. Keep the existing rules selected by default on replay. Admin-only settings require no Android counterpart.
- **Admin → Help (`/admin/help`)** is the built-in searchable plain-language admin guide (admin-only and web-only; no Android counterpart).
  - The admin editor posts multipart background=1 with confirmWrite=1. A 202 response returns a job ID and book URL. Show progress under the title and poll the admin-only GET /book-edit-status/:id from the same tab, including after navigation. Only the submitting account sees the result. Traditional form posts remain synchronous.
  - Keep the book editor action hints and the bilingual overview FAQ entries `faq-metadata` and `faq-edited-downloads` in sync with supported formats, archive editing and delivery limits.
  - Match the user inspector link to the current account, activity or book list tab. The Telegram texts link covers both profile and greeting settings. Keep the duplicate search link available before and after a scan.
  - Place `renderAdminHelpLink(id)` next to a settings block heading, or pass `helpId` to `renderCollapsibleAdminCard`. Use the existing subsection or option ID from both guides. The helper resolves the localized accessible name and chapter. Links use `?section=…#help-sub-…` or `#help-opt-…`, focus the target below the sticky bar and briefly highlight its heading. Keep the topbar question mark for the whole chapter. Both question marks open a new tab to preserve unsaved form edits. Announce this in the tooltip and accessible name.
  - Full RU/EN guide articles across **14 chapters** (covering all 11 sidebar pages plus dedicated chapters for `/admin/appearance/theme` → `theme-editor` and `/admin/live-logs` → `live-logs`, and the Getting Started `overview` chapter) live in server-only modules under `src/help/` (`admin-help-schema.js`, `admin-help-ru.js`, `admin-help-en.js`) so `/i18n/:locale.js` only carries concise UI chrome strings (`admin.nav.help*`, `admin.help.*`).
  - The overview includes a bilingual FAQ. Keep both locales in sync. The Pages build generates the online guide from these modules via `site/scripts/sync-admin-guide.mjs`. The existing /admin-guide/ and /ru/admin-guide/ URLs are the public FAQ indexes. FaqIndex.astro uses the same localized sidebar entries as all other documentation pages. Keep the setup walkthrough in getting-started.mdx and the in-app overview in src/help/. Edit the source articles and verify with `npm run build` from `site/`.
  - Covers all **29 admin views** (5 single-view chapter screenshots + 24 per-subsection screenshots across tabbed/subtabbed screens = **114 localized WebP files** at `1200×720` under `public/help/<shotId>-<locale>-<theme>.webp`, with `live-logs` dark-only reusing `-dark.webp` for both themes; regenerated via `scripts/capture-help-screenshots.mjs` against an isolated synthetic demo DB with zero personal data). Both chapter-level (`section.illustration`) and subsection-level (`subsection.illustration`, `.admin-help-figure--sub`) figures share `renderHelpFigure()` with CSS dark/light theme switching (`html[data-theme="light"]` and `html[data-eink="1"]` show `--light`), `?v=${STATIC_ASSET_VERSION}` cache busting, and click-to-zoom `<dialog id="admin-help-lightbox">` wired in `initAdminHelp()` (strict CSP, zero inline handlers).
  - `renderAdminSidebar` links `/admin/help` under `admin.nav.groupSystem`, and `pageShell` (`mode === 'admin'`) shows a contextual `?` help button (`.topbar-help-btn`) in `.topbar-right` linking to `/admin/help?section=<id>` whenever `resolveHelpSectionForPath(currentPath)` matches an admin route (including `/admin/appearance/theme` → `theme-editor` and `/admin/live-logs` → `live-logs`).
  - Uses `.admin-split-workspace` with sticky search, quiet level filter pills (`core` / `optional` / `advanced`, badges rendered only on `core` and `advanced` items), and grouped TOC on desktop, collapsing into a compact `<select>` section jump (`#admin-help-mobile-jump`) at `≤1024px`. Subsections render as flat open `<section class="admin-help-subsection">` blocks capped at `68ch` measure; `.admin-help-results-bar` stays hidden during normal single-chapter reading and appears only during search, level filtering, or "View all" mode. All chapters render in HTML for progressive enhancement and are filtered/switched client-side by `initAdminHelp()` in `src/client/07-admin-sources-and-boot.js` (strict CSP, zero inline handlers).

Anonymous access on /admin/users#access separates catalog, browser reading, downloads and OPDS, plus the «Только фрагменты» / "Samples only" (`anonymous_samples_only`) toggle. Only enable Catalog for a public preview. Reading requires Catalog and delivers the full book to the browser unless "Samples only" is checked, which restricts Web/Lite guest reading to native format-preserving opening 10% (max 25,000 chars) samples (`sample.fb2` / `sample.epub` for `fb2`/`fbz`/`epub`/`txt` incl. `.zip`, keeping formatting, cover, referenced images and footnotes for FB2/EPUB, wrapping TXT as FB2) and blocks all guest downloads (direct, batch, OPDS, and unlinked Telegram bot users) in favor of sign-in. Contextual help lives under `anonymous-access` in `src/help/admin-help-{ru,en}.js`. See `auth.md` for upgrade defaults and Android's authenticated-only scope (no Android UI counterpart).

The Site & home panel in Appearance has independent toggles for the project website logo and the Android app QR widget. Neither belongs to a theme set.

## Visual check

Two ways, depending on the session:

- **DSH with the Playwright MCP bundle** (this profile): the agent has `mcp__browser__*` tools — navigate,
  accessibility snapshot, click/type, resize, console and network. Use them for interactive checks
  (tabs, confirmations, field errors, mobile resize) and `browser_take_screenshot` for the visual result.
- **No browser tool**: use `npm run ui:shots` — it starts the Edge/Chrome already installed on the host
  through the DevTools protocol (no npm dependencies), logs in with an admin account, walks the admin
  pages, and writes PNGs plus `report.json` with console errors to the OS temp directory
  (`inpx-ui-shots`). Start the server first.

```
UI_USER=admin UI_PASS=secret npm run ui:shots
UI_USER=admin UI_PASS=secret UI_MOBILE=1 UI_PATHS=/admin/appearance,/admin/content npm run ui:shots
```

Useful variables: `UI_BASE` (default `http://127.0.0.1:8080`), `UI_WIDTH`/`UI_HEIGHT`, `UI_MOBILE`
(also 390×844), `UI_PATHS`, `UI_OUT`, `UI_BROWSER` (explicit executable). The script never prints the
password and removes its temporary browser profile. Open the PNGs with the image preview to check spacing,
tabs, empty states and mobile card layout; a console error with its URL means a missing asset or a crashed
client plugin, not a rendering quirk.

Mobile table card view: the base `.acg-table`/`.admin-table` rules use `display:table!important`, so the
`@media (max-width: 768px)` block must also use `display:block!important` — otherwise the header hides but
the columns stay a table. Verify with a real narrow viewport (`matchMedia` plus `getComputedStyle` on the
table), not by reading CSS alone.

The diagnostics download counts all configured sources, including disabled ones, at export time. The runtime log tail keeps a complete first line when the byte limit falls exactly on its start.

Keep responsive grid overrides after base rules in the admin CSS bundle. The monitor uses one column through 768px. Use `.admin-card-toolbar` for the theme list heading and create action so the subtitle clears the button. On narrow browse pages the sort controls occupy their own row after the quick filter.

Admin event and activity views await the corresponding log flush. Performance metrics for administrators are served by GET /health/perf. Timings are process-local and restart with the server.

The dashboard renders four responsive charts immediately below the system monitor and above the database controls from the admin-only performance snapshot. The current process keeps 30 samples spaced 10 seconds apart. Each line uses its own scale. SQL duration and queue wait are cumulative averages. Hidden tabs skip polling.

### Process memory monitor

The memory tile splits the server and resident database file pages when the OS exposes them. The graph always shows total RSS as a share of RAM. Fall back to the total alone if sampling fails.

Keep CPU and memory meters and graphs aligned. Show the total above the memory graph and the matching server/database split in a stacked bar and legend below it. Show a pending message until the first database breakdown arrives. Empty polls must not clear a populated legend.

CPU headline, meter and graph use the same all-CPU percentage. Show only the library process load, without host or per-core statistics. Keep cpuSingle available to existing API consumers.

The database memory form shows main connection settings and current reader budgets per HTTP process. Save validates both integer fields. Recommended and Reset ignore pending inputs. Reset restores environment/profile defaults, which can exceed recommendations. The dashboard includes SQLite caches under Server and resident DB mappings under Database pages.
