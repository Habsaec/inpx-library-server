# Admin UI standards

Part of the INPX Library Server agent spec. The rules every task must obey are in
[`AGENTS.md`](../../AGENTS.md); this file is the detailed reference of one subsystem.
Read it before adding or changing an admin page and update it in the same commit as the code.

Scope: the shared look and interaction patterns of the admin panel (`/admin/*`, `src/templates/admin.js`,
admin blocks of `public/styles.css`). Appearance-specific behaviour is in [`appearance.md`](appearance.md).

---

- **Spacing comes from classes, not inline styles.** `.admin-card + .admin-card` = 16px,
  `.admin-field-group + .admin-field-group` = 12px (a hosting `.admin-form-grid` resets its own children to
  the grid gap), `.admin-form-grid + .admin-form-grid` = 12px, `.admin-actions-row` = 10px with
  `flex-wrap` and centred items. New markup uses these; `style="margin-top:…"` is only acceptable for a
  one-off hidden/output element, never for regular card/field spacing. The appearance editor is the one
  sticky exception: its `.admin-appearance-save` bar is fixed at the bottom of the theme editor.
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
  groups / collections use it). A small table without labels is wrapped in `.admin-table-scroll` instead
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
- **Admin → Users → «Статистика»** (tab id `stats`, `/admin/users`) uses the standard admin building
  blocks: every account is a native `<details class="admin-user-row" data-admin-user-activity="<username>">`
  accordion like the Users tab (summary: last sign-in, counters, created date; body: action journal +
  `renderCollapsibleAdminCard` for the newest 50 reading/read/downloaded books, only `active_books` rows).
  All user bodies are server-rendered — expanding shows details in place; there is no selected-user
  mode or reset button. The 50-per-page journal uses the same `.admin-events-scroll` /
  `.admin-events-row` timeline as Admin → Events (`getUserActivityLog`; a page link
  `/admin/users?statsLogUser=<username>&statsLogPage=N#stats` reloads and opens that account via `open`).
  User creation, last login, journal and book timestamps use UTC ISO values in <time> elements. The browser formats each instant in the viewing administrator’s time zone, with server-local text as the no-JavaScript fallback.
  The journal is `user_activity_log`: `login`, `open_book`, `read_book`, `unread_book`,
  `unread_series`, `download_book`, `send_book`, max 500 per user (`USER_ACTIVITY_MAX_PER_USER`) with a
  book-title snapshot. The summary counts come from `listUsers()` (`readingNowCount`, `readBooksCount`,
  `downloadedCount`, `lastLoginAt`). The page is admin-only and web-only; no Android counterpart.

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
