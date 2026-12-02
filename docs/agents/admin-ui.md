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
  of being clipped.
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
