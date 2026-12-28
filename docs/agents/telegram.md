# Telegram bot

Part of the INPX Library Server agent spec. The rules every task must obey are in
[`AGENTS.md`](../../AGENTS.md); this file is the detailed reference of one subsystem.
Read it before changing that area and update it in the same commit as the code.

Scope: the bot process in `src/services/telegram-*.js` and the «В Telegram» web action

---

Book cards prefer the catalog cover override to embedded artwork. Include its revision in the Telegram thumbnail key so the bot worker sees replacements immediately.

## Webhook

`POST <TELEGRAM_WEBHOOK_PATH>` always requires Telegram's `X-Telegram-Bot-Api-Secret-Token`: the update body chooses the linked user and chat, so an unauthenticated request must never reach `handleUpdate`. When `TELEGRAM_WEBHOOK_SECRET` is empty, `applyTelegramConfig` generates a random secret once, stores it in meta (`telegram_webhook_secret`) for every cluster worker/restart, and registers it through `setWebhook`. Without any secret the endpoint answers 503; a mismatch answers 403 before parsing the update.

## Rules

| Rule | Meaning |
|------|---------|
| Telegram bot personal commands | `/shelves`, `/favorites` (a menu with counts → «Книги» = `bookmarks`, «Авторы», «Серии», as on the web `/favorites`; direct `/fav_books` `/fav_authors` `/fav_series`), `/want` = «Хочу прочитать» (`getLibraryView('want')`, the same list as `/library/want`: opened / read books drop out), `/following` = «Новое у любимых» (`getFollowingNewBooks` with the profile content languages; the first page marks it seen like `/library/following`), `/recommended`; pagination / back via the `*-list` search states in `src/services/telegram-bot.js`. Bot only (needs a linked account) — Android has its own screens for these lists. Web topbar on phones (≤ 900 px) shows the signed-in user as a chip (`.topbar-user-chip`: initial + name, initial only ≤ 340 px) linking to `/profile`, so the name is visible without opening the drawer (outlined on `/profile`); the bottom tab bar has no «Профиль» tab any more (signed in: Главная · Каталог · Библиотека) — web only |

## Sending a book card

- `POST /api/send-to-telegram/:id` (also `/api/send-to-telegram/b64/<ref>`) — web «В Telegram» button: sends the same book card the bot shows in search (cover + annotation + one `dl:` button per available format, 3 per row; the file arrives on button press) to the Telegram account linked in the profile. Errors (`code`): `TELEGRAM_DISABLED` 400, `TELEGRAM_DENIED` 403, `TELEGRAM_NOT_LINKED` 400 (+`linkUrl`), `TELEGRAM_SEND_FAILED` 500, `SEND_IN_PROGRESS` 429. `dl:` keys live in the bot process memory, so with `CLUSTER_WORKERS>1` the card must be sent from the worker that polls the bot. Not used by the Android reader. `POST /api/send-to-telegram/batch` `{ ids[] }` (max `TELEGRAM_BATCH_MAX` = 20) sends one card per book sequentially → `{ ok, message, requested, sent, skipped, partial }`, same error codes. Web list rows, cover cards (replaces «Подробнее»; anonymous users keep «Подробнее») and the selection toolbar show one «Отправить» menu (email + Telegram) like the book page; a single available target stays a plain button. Catalog / library pages allow multi-select in both cover and list view

- Telegram personal navigation ownership: `fa:` entries carrying `username` (shelf, smart-shelf, fav-section), personal paging state (`pgn`/`pgp`) and `nav:back` snapshots are only honored when `resolveLinkedUser(cq.from.id).username` matches the stored owner. Otherwise the callback is answered with «Нет доступа» and no private shelf/book message is sent. This prevents another allowed user in a group chat from opening or paging someone else's private shelves through their inline buttons. Regression: `test/telegram-personal-callback-owner.test.js`.

- Telegram paging re-checks personal ownership without a TOCTOU window: the validated `state` is passed into `continueListedSearch(chatId, page, checkedState)` and used instead of re-reading the shared chat state after `await answerCb`. Regression coverage: `test/telegram-personal-callback-owner.test.js`; this closes the case where another presser swaps in a private shelf during `answerCallbackQuery`.

- Weekly digest retries are resumable: meta `telegram_digest_sent:<user>` holds `{ week, since, complete:false, attempts, headerSent, deliveredIds, moreSent }` after a partial failure; the next hourly tick sends only missing cards (and header/more line only if not sent), persists after each successful card, and marks the week complete when all selected cards are delivered. After 5 attempts the week is closed with `{ complete:true, capped:true }` so a permanently failing card does not repeat every hour/Monday. Regression: `test/telegram-digest-retry.test.js`.
- Telegram `/recommended` passes `effectiveContentLangs(username)` to both `getRecommendedLibraryView` calls (initial page and page clamp), matching web/API/OPDS content-language filtering. Regression: `test/telegram-recommended-langs.test.js`.

- Digest attempts are persisted before the header send too (`{complete:false, attempts:1, headerSent:false, ...}`), so a permanently unreachable Telegram also hits the 5-attempt cap instead of retrying every hour forever. Delivered cards remain excluded by `deliveredIds` on each retry. Regression: `test/telegram-digest-retry.test.js`.

- Digest partial state snapshots `pendingIds`, `moreCount`, `coveredSince` from the first tick, so a retry sends the originally failed card even if the top-10 window shifts (new books arrive) and completes with the original covered date (new arrivals stay for the next digest). Attempts are also persisted before the first header send so an unreachable Telegram reaches the 5-attempt cap. Regression: `test/telegram-digest-retry.test.js`.

- Digest retry cap stores the snapshot `state.coveredSince` (not a newly arrived book date) as `since`, so books that arrived during failed retries are not skipped forever. Partial state (`complete:false`) is resumed even when the week changes, sending the frozen `pendingIds` missing cards without duplicating delivered ones next Monday. Regression: `test/telegram-digest-retry.test.js`.

- Digest retry-cap keeps `week: state.week` (the old retry's week) so capping a last-week partial does not mark the new week complete; the new week then proceeds from the snapshot `coveredSince`. Regression: `test/telegram-digest-retry.test.js`.

- `dl:` callback keys carry `ownerUsername` when cards come from private favorite/shelf/want/following/recommended lists or a web send-card; another linked Telegram user gets «Нет доступа» and no `sendDocument`. Public search/list cards remain unbound. Regression: `test/telegram-private-download-auth.test.js`.