import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { t, tp, translateKnownErrorMessage, countLabel } from '../i18n.js';
import { requireApiAuth } from '../middleware/auth.js';
import { ApiErrorCode, apiFail } from '../api-errors.js';
import { isKindleEmailAddress, isKindleEmailFormat } from '../utils/book-format.js';
import {
  db, getUserShelves, getSharedShelves, getShelfById, getVisibleShelfById, createShelf, updateShelf, deleteShelf, setShelfOnHome, setShelfShared,
  addBookToShelf, removeBookFromShelf, getShelfBooks, getVisibleShelfBooks, getBookShelves,
  SHELF_NAME_MAX_LENGTH, SHELF_DESCRIPTION_MAX_LENGTH,
  getEreaderEmail, setEreaderEmail, setUserAccountEmail, getSmtpSettings, getUserByUsername, isEreaderEmailAllowedForUser,
  createAppPairingToken, consumeAppPairingToken,
  recordUserLogin,
  recordUserActivity,
  resolveTelegramRuntimeConfig, isTelegramBotAllowedForUser,
  getUserReadingStats, getUserYearReview, setReadingGoal, setBookRating, removeBookRating, getBookRating,
} from '../db.js';
import { resolvePublicBaseUrl } from '../services/password-reset.js';
import { mintDeviceToken, revokeDeviceToken } from '../services/device-tokens.js';
import { isPairingRedeemRateLimited, registerPairingRedeemAttempt } from '../services/rate-limiter.js';
import QRCode from 'qrcode';
import {
  getBookById, getBooksByIds, getReadingHistory, getBookmarks, getFavoriteAuthors, getFavoriteSeries,
  getBookmarksPage,
  isBookmarked, toggleBookmark, addBookmarksIfMissing, toggleWantToRead, removeWantToRead, getSeriesReadingProgress, getSeriesInfo,
  toggleFavoriteAuthor, toggleFavoriteSeries, getAllBookIdsByFacet,
  setNotRecommendedAuthor, getNotRecommendedAuthors,
  toggleReadBook, addReadBooksIfMissing, isSeriesFullyRead, removeReadBooksForSeries,
  removeReadBookIfPresent, markSeriesReadUpTo, toggleSeriesWantToRead,
} from '../inpx.js';
import { safePage } from '../utils/safe-int.js';
import { resolveDownload } from '../conversion.js';
import { EMAIL_FILENAME_STYLE } from '../download-filename.js';
import { createSmtpTransport, formatSmtpErrorMeta } from '../services/email.js';
import { invalidateUserPageCaches } from '../services/cache.js';
import { invalidateRecommendationsCache } from '../services/recommendations.js';
import { logSystemEvent } from '../services/system-events.js';
import { effectiveContentLangs, resolveContentLangFilter } from '../user-content-langs.js';
import { isServerBusyError } from '../services/heavy-task-limiter.js';
import { isBookFileMissingError } from '../fb2.js';
import { formatAuthorLabel } from '../genre-map.js';
import { BATCH_DOWNLOAD_MAX, BATCH_ZIP_MAX, TELEGRAM_BATCH_MAX } from '../constants.js';
import { getUserHomeLayout, orderShelves } from '../home-layout.js';
import { normalizeBatchIdsParam, normalizeAdhocBookRequestIds, resolveAdhocBookIdsFromClientList, resolveBatchScopeBookIds, uniqueAttachmentName } from './download.js';
import { decodeBookRef } from '../utils/book-ref.js';
import { asyncHandler } from '../utils/async-handler.js';
import { attachCoverTones } from '../services/cover-tones.js';
import { isSqliteBusyError, runWriteWithRetry } from '../services/db-write-queue.js';

const LOCAL_READER_BOOK_ID = /^local:[a-f0-9]{64}$/;

/**
 * User-facing API routes: bookmarks, shelves, favorites, e-reader, history.
 */
/** «На полку» for a whole series: generous cap, series are short but some «series» are publisher lines. */
const SERIES_SHELF_MAX = 2000;

export function registerUserApiRoutes(app, deps) {
  const { batchEmailLocks } = deps;

  // SMTP already accepted the message. A history error must not trigger a duplicate send.
  function rememberSent(username, entries) {
    try {
      const now = new Date().toISOString();
      const save = db.prepare(`INSERT OR REPLACE INTO ereader_sends
        (username, book_id, year, title, authors, series, format, sent_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
      db.transaction(() => {
        for (const { book, format } of entries) {
          const series = book.series ? [book.series, book.seriesNo || book.seriesIndex].filter(Boolean).join(' · ') : '';
          save.run(username, book.id, now.slice(0, 4), book.title, book.authors || '', series, format, now);
          recordUserActivity(username, 'send_book', {
            bookId: book.id,
            title: book.title,
            details: format ? { format: String(format).toUpperCase() } : null
          });
        }
      })();
    } catch (err) {
      console.error('Could not save e-reader history', err.code);
    }
  }

  function denyEreaderEmailAccess(res, user) {
    const full = getUserByUsername(user.username);
    if (isEreaderEmailAllowedForUser(full)) return false;
    apiFail(res, 403, ApiErrorCode.EREADER_EMAIL_DENIED, t('profile.ereaderEmail.accessDenied'));
    return true;
  }

  /** 400 for an obviously bad shelf payload before the DB layer (which enforces the same limits). */
  function validateShelfPayload(res, name, description) {
    /* apiFail() returns undefined and the callers do `if (validateShelfPayload(...)) return;`:
       return true explicitly, otherwise the route falls through to createShelf/updateShelf, throws
       the same validation error again and sends a second response (ERR_HTTP_HEADERS_SENT + a bogus
       "unhandled request error" in the journal). */
    if (name !== null && typeof name === 'object') {
      apiFail(res, 400, ApiErrorCode.VALIDATION, t('api.shelf.nameInvalid'));
      return true;
    }
    const trimmedName = String(name ?? '').trim();
    if (!trimmedName) {
      apiFail(res, 400, ApiErrorCode.VALIDATION, t('shelves.error.nameRequired'));
      return true;
    }
    if (trimmedName.length > SHELF_NAME_MAX_LENGTH) {
      apiFail(res, 400, ApiErrorCode.VALIDATION, t('api.shelf.nameTooLong'));
      return true;
    }
    if (description !== null && typeof description === 'object') {
      apiFail(res, 400, ApiErrorCode.VALIDATION, t('api.shelf.descriptionInvalid'));
      return true;
    }
    if (String(description ?? '').trim().length > SHELF_DESCRIPTION_MAX_LENGTH) {
      apiFail(res, 400, ApiErrorCode.VALIDATION, t('api.shelf.descriptionTooLong'));
      return true;
    }
    return false;
  }

  /* ── History & Favorites data ─────────────────────────────────── */

  app.get('/api/history', requireApiAuth, (req, res) => {
    res.json(getReadingHistory(req.user.username, 20).map((item) => ({
      ...item,
      authorsDisplay: formatAuthorLabel(item.authors)
    })));
  });

  app.get('/api/favorites', requireApiAuth, (req, res) => {
    res.json({
      authors: getFavoriteAuthors(req.user.username, 200),
      series: getFavoriteSeries(req.user.username, 200),
      notRecommendedAuthors: getNotRecommendedAuthors(req.user.username),
    });
  });

  /* ── Bookmarks ─────────────────────────────────────────────────── */

  app.get('/api/bookmarks', requireApiAuth, (req, res) => {
    const page = safePage(req.query.page);
    const pageSizeRaw = Number(req.query.pageSize);
    const pageSize = Number.isFinite(pageSizeRaw) && pageSizeRaw > 0 && pageSizeRaw <= 500
      ? Math.floor(pageSizeRaw)
      : 24;
    const sort = ['date', 'title', 'author'].includes(String(req.query.sort || '')) ? String(req.query.sort) : 'date';
    const order = ['asc', 'desc'].includes(String(req.query.order || '').toLowerCase()) ? String(req.query.order).toLowerCase() : '';
    const result = getBookmarksPage(req.user.username, { sort, order, page, pageSize });
    res.json({
      items: result.items.map((b) => ({
        ...b,
        authorsDisplay: formatAuthorLabel(b.authors),
      })),
      total: result.total,
      page,
      pageSize,
    });
  });

  /* Registered before /api/bookmarks/:id so «batch» is not taken for a book id. */
  app.post('/api/bookmarks/batch', requireApiAuth, asyncHandler(async (req, res) => {
    const raw = req.body?.ids;
    const ids = Array.isArray(raw) ? raw.map((x) => String(x).trim()).filter(Boolean) : [];
    const unique = [...new Set(ids.map((id) => getBookById(id)?.id || id))];
    if (!unique.length) {
      return apiFail(res, 400, ApiErrorCode.BATCH_NO_BOOKS, t('api.batch.noBooks'));
    }
    if (unique.length > BATCH_DOWNLOAD_MAX) {
      return apiFail(res, 400, ApiErrorCode.BATCH_MAX_BOOKS, tp('api.batch.maxBooks', { max: BATCH_DOWNLOAD_MAX }));
    }
    const result = await runWriteWithRetry(() => addBookmarksIfMissing(req.user.username, unique));
    invalidateUserPageCaches(req.user.username);
    invalidateRecommendationsCache(req.user.username);
    res.json(result);
  }));

  app.post('/api/bookmarks/:id', requireApiAuth, asyncHandler(async (req, res) => {
    const book = getBookById(req.params.id);
    if (!book) {
      return apiFail(res, 404, ApiErrorCode.BOOK_NOT_FOUND, t('book.notFound'));
    }
    const bookmarked = await runWriteWithRetry(() => toggleBookmark(req.user.username, book.id));
    invalidateUserPageCaches(req.user.username);
    invalidateRecommendationsCache(req.user.username);
    res.json({ bookmarked });
  }));

  /* ── «Хочу прочитать» ─────────────────────────────────────────────── */

  /* Series «Хочу прочитать» toggle: { name } → { want, added, removed } (web series page + Android).
     Registered before /api/want/:id so «series» is not taken for a book id. */
  app.post('/api/want/series', requireApiAuth, asyncHandler(async (req, res) => {
    const name = String(req.body?.name || '').trim();
    if (!name) {
      return apiFail(res, 400, ApiErrorCode.VALIDATION, t('api.error.unknown'));
    }
    const username = req.user.username;
    const result = await runWriteWithRetry(() => toggleSeriesWantToRead(username, name, { langs: effectiveContentLangs(username) }));
    invalidateUserPageCaches(username);
    res.json(result);
  }));

  app.post('/api/want/:id', requireApiAuth, asyncHandler(async (req, res) => {
    const book = getBookById(req.params.id);
    if (!book) {
      return apiFail(res, 404, ApiErrorCode.BOOK_NOT_FOUND, t('book.notFound'));
    }
    const want = await runWriteWithRetry(() => toggleWantToRead(req.user.username, book.id));
    invalidateUserPageCaches(req.user.username);
    res.json({ want });
  }));

  app.delete('/api/want/:id', requireApiAuth, asyncHandler(async (req, res) => {
    const book = getBookById(req.params.id);
    if (!book) {
      return apiFail(res, 404, ApiErrorCode.BOOK_NOT_FOUND, t('book.notFound'));
    }
    await runWriteWithRetry(() => removeWantToRead(req.user.username, book.id));
    invalidateUserPageCaches(req.user.username);
    res.json({ want: false });
  }));

  /* Personal book rating 1–5 («Мои оценки»): GET → { rating } (0 = none), POST { rating }, DELETE clears. */
  app.get('/api/rating/:id', requireApiAuth, (req, res) => {
    const book = getBookById(req.params.id);
    if (!book) {
      return apiFail(res, 404, ApiErrorCode.BOOK_NOT_FOUND, t('book.notFound'));
    }
    res.json({ rating: getBookRating(req.user.username, book.id) });
  });

  app.post('/api/rating/:id', requireApiAuth, asyncHandler(async (req, res) => {
    const book = getBookById(req.params.id);
    if (!book) {
      return apiFail(res, 404, ApiErrorCode.BOOK_NOT_FOUND, t('book.notFound'));
    }
    const rating = Math.floor(Number(req.body?.rating));
    if (!(rating >= 1 && rating <= 5)) {
      return apiFail(res, 400, ApiErrorCode.VALIDATION, t('api.error.unknown'));
    }
    await runWriteWithRetry(() => setBookRating(req.user.username, book.id, rating));
    invalidateUserPageCaches(req.user.username);
    invalidateRecommendationsCache(req.user.username);
    res.json({ rating });
  }));

  app.delete('/api/rating/:id', requireApiAuth, asyncHandler(async (req, res) => {
    const book = getBookById(req.params.id);
    if (!book) {
      return apiFail(res, 404, ApiErrorCode.BOOK_NOT_FOUND, t('book.notFound'));
    }
    await runWriteWithRetry(() => removeBookRating(req.user.username, book.id));
    invalidateUserPageCaches(req.user.username);
    invalidateRecommendationsCache(req.user.username);
    res.json({ rating: 0 });
  }));

  /* Series progress for the Android series screen (web renders the same block server-side):
     { total, read, next: { id, title, seriesNo } | null }; editions count once, profile languages apply. */
  app.get('/api/series-progress', requireApiAuth, (req, res) => {
    const name = String(req.query.name || '').trim();
    if (!name) {
      return apiFail(res, 400, ApiErrorCode.VALIDATION, t('api.error.nameRequired'));
    }
    const progress = getSeriesReadingProgress(req.user.username, name, {
      langs: effectiveContentLangs(req.user.username),
      afterBookId: typeof req.query.afterBookId === 'string' ? req.query.afterBookId : '',
    });
    res.json(progress || { total: 0, read: 0, next: null, numbers: [] });
  });

  /* Series page facts (web hero renders the same server-side): books, volumes, authors, genres, languages,
     INPX year range; profile languages apply. Unknown series → zero counts. */
  app.get('/api/series-info', requireApiAuth, (req, res) => {
    const name = String(req.query.name || '').trim();
    if (!name) {
      return apiFail(res, 400, ApiErrorCode.VALIDATION, t('api.error.nameRequired'));
    }
    const info = getSeriesInfo(name, { langs: effectiveContentLangs(req.user.username) });
    res.json(info || {
      name, displayName: name, bookCount: 0, volumeCount: 0, authorCount: 0,
      authors: [], genres: [], languages: [], yearFrom: null, yearTo: null
    });
  });

  /* «Отметить прочитанным до тома N»: { name, upTo } → { added, progress } (web series page + Android). */
  app.post('/api/series-read-up-to', requireApiAuth, asyncHandler(async (req, res) => {
    const name = String(req.body?.name || '').trim();
    const upTo = Number(req.body?.upTo);
    if (!name || !Number.isFinite(upTo) || upTo < 0) {
      return apiFail(res, 400, ApiErrorCode.VALIDATION, t('api.error.unknown'));
    }
    const username = req.user.username;
    const langs = effectiveContentLangs(username);
    const { added } = await runWriteWithRetry(() => markSeriesReadUpTo(username, name, upTo, { langs }));
    if (added > 0) {
      invalidateUserPageCaches(username);
      invalidateRecommendationsCache(username);
    }
    res.json({ added, progress: getSeriesReadingProgress(username, name, { langs }) });
  }));

  /* Goodreads / LiveLib CSV → «Прочитано», «Хочу прочитать», «Мои оценки». Body: { csv } (≤ 2 MB). */
  const readingImportLocks = new Set();
  app.post('/api/import/reading', requireApiAuth, asyncHandler(async (req, res) => {
    const csv = String(req.body?.csv || '');
    if (!csv.trim()) {
      return apiFail(res, 400, ApiErrorCode.VALIDATION, t('import.reading.empty'));
    }
    const username = req.user.username;
    if (readingImportLocks.has(username)) {
      return apiFail(res, 429, ApiErrorCode.SEND_IN_PROGRESS, t('import.reading.busy'));
    }
    readingImportLocks.add(username);
    try {
      const { importReadingCsv } = await import('../services/reading-import.js');
      const report = await importReadingCsv(username, csv);
      invalidateUserPageCaches(username);
      invalidateRecommendationsCache(username);
      logSystemEvent('info', 'profile', 'reading list imported', { user: username, rows: report.rows, matched: report.matched });
      res.json({ ok: true, ...report });
    } catch (error) {
      if (error?.code === 'IMPORT_NO_COLUMNS') {
        return apiFail(res, 400, ApiErrorCode.VALIDATION, t('import.reading.noColumns'));
      }
      throw error;
    } finally {
      readingImportLocks.delete(username);
    }
  }));

  /* Reading statistics + yearly goal (web profile renders the same data server-side). */
  app.get('/api/reading-stats', requireApiAuth, (req, res) => {
    res.json(getUserReadingStats(req.user.username));
  });

  /* «Итоги года»: GET /api/reading-stats/year?year= (default this year). Books carry cover tones. */
  app.get('/api/reading-stats/year', requireApiAuth, (req, res) => {
    if (req.query.sentOnly === '1') return res.json(getUserYearReview(req.user.username, 'all', req.query.sentPage, true));
    if (req.query.downloadedOnly === '1') {
      return res.json(getUserYearReview(
        req.user.username, 'all', 1, false, req.query.downloadedPage, true
      ));
    }
    const review = getUserYearReview(
      req.user.username,
      req.query.year === 'all' ? 'all' : (Number(req.query.year) || new Date().getFullYear()),
      req.query.sentPage,
      false,
      req.query.downloadedPage
    );
    attachCoverTones([...review.covers, review.first, review.last, review.favorite].filter(Boolean));
    res.json(review);
  });

  app.post('/api/reading-goal', requireApiAuth, asyncHandler(async (req, res) => {
    const year = Number(req.body?.year) || new Date().getFullYear();
    try {
      await runWriteWithRetry(() => setReadingGoal(req.user.username, year, req.body?.goal));
    } catch (error) {
      if (isSqliteBusyError(error)) throw error;
      return apiFail(res, 400, ApiErrorCode.VALIDATION, t('api.error.unknown'));
    }
    res.json(getUserReadingStats(req.user.username));
  }));

  /* ── Read books ──────────────────────────────────────────────────── */

  app.post('/api/read/batch', requireApiAuth, asyncHandler(async (req, res) => {
    const body = req.body || {};
    const facet = String(body.facet || '').trim();
    const value = String(body.value ?? '').trim();
    // Series toggle: if fully read → unmark, otherwise → mark
    if (facet === 'series' && value) {
      const langFilter = resolveContentLangFilter(req.user.username, String(body.lang || ''));
      const scopedLangs = langFilter.lang ? [langFilter.lang] : langFilter.langs;
      if (isSeriesFullyRead(req.user.username, value, scopedLangs)) {
        const result = await runWriteWithRetry(() => removeReadBooksForSeries(req.user.username, value, { langs: scopedLangs }));
        invalidateUserPageCaches(req.user.username);
        invalidateRecommendationsCache(req.user.username);
        return res.json({ ...result, action: 'removed' });
      }
      const ids = getAllBookIdsByFacet('series', value, { langs: scopedLangs });
      if (!ids.length) {
        return apiFail(res, 400, ApiErrorCode.BATCH_NO_BOOKS, t('api.batch.noBooks'));
      }
      const result = await runWriteWithRetry(() => addReadBooksIfMissing(req.user.username, ids));
      invalidateUserPageCaches(req.user.username);
      invalidateRecommendationsCache(req.user.username);
      return res.json({ ...result, action: 'added' });
    }
    const raw = body.ids;
    const ids = Array.isArray(raw) ? raw.map((x) => String(x).trim()).filter(Boolean) : [];
    const unique = [...new Set(ids)];
    if (!unique.length) {
      return apiFail(res, 400, ApiErrorCode.BATCH_NO_BOOKS, t('api.batch.noBooks'));
    }
    if (unique.length > BATCH_DOWNLOAD_MAX) {
      return apiFail(res, 400, ApiErrorCode.BATCH_MAX_BOOKS, tp('api.batch.maxBooks', { max: BATCH_DOWNLOAD_MAX }));
    }
    const result = await runWriteWithRetry(() => addReadBooksIfMissing(req.user.username, unique));
    invalidateUserPageCaches(req.user.username);
    invalidateRecommendationsCache(req.user.username);
    res.json({ ...result, action: 'added' });
  }));

  app.post('/api/read/:id', requireApiAuth, asyncHandler(async (req, res) => {
    const book = getBookById(req.params.id);
    const bookId = book ? book.id : String(req.params.id || '');
    if (!book && !LOCAL_READER_BOOK_ID.test(bookId)) {
      return apiFail(res, 404, ApiErrorCode.BOOK_NOT_FOUND, t('book.notFound'));
    }
    const read = await runWriteWithRetry(() => toggleReadBook(req.user.username, bookId));
    invalidateUserPageCaches(req.user.username);
    invalidateRecommendationsCache(req.user.username);
    res.json({ read });
  }));

  app.delete('/api/read/:id', requireApiAuth, asyncHandler(async (req, res) => {
    const book = getBookById(req.params.id);
    const bookId = book ? book.id : String(req.params.id || '');
    if (!book && !LOCAL_READER_BOOK_ID.test(bookId)) {
      return apiFail(res, 404, ApiErrorCode.BOOK_NOT_FOUND, t('book.notFound'));
    }
    await runWriteWithRetry(() => removeReadBookIfPresent(req.user.username, bookId));
    invalidateUserPageCaches(req.user.username);
    invalidateRecommendationsCache(req.user.username);
    res.json({ read: false });
  }));

  /* ── Shelves ────────────────────────────────────────────────────── */

  app.post('/api/shelves/batch-add-books', requireApiAuth, asyncHandler(async (req, res) => {
    const body = req.body || {};
    const shelfRaw = Array.isArray(body.shelfIds) ? body.shelfIds : [];
    const bookRaw = Array.isArray(body.bookIds) ? body.bookIds : [];
    const shelfIds = [...new Set(shelfRaw.map((x) => Number(x)).filter((n) => Number.isFinite(n) && n > 0))];
    // Additive `series`: the whole series («На полку» on the series page), resolved here — may exceed the client id cap.
    const seriesName = String(body.series || '').trim();
    const bookIds = seriesName
      ? getAllBookIdsByFacet('series', seriesName).slice(0, SERIES_SHELF_MAX).map(String)
      : [...new Set(bookRaw.map((x) => String(x).trim()).filter(Boolean))];
    if (!shelfIds.length) {
      return apiFail(res, 400, ApiErrorCode.BATCH_NO_SHELVES, t('api.batch.noShelves'));
    }
    if (!bookIds.length) {
      return apiFail(res, 400, ApiErrorCode.BATCH_NO_BOOKS, t('api.batch.noBooks'));
    }
    if (!seriesName && bookIds.length > BATCH_DOWNLOAD_MAX) {
      return apiFail(res, 400, ApiErrorCode.BATCH_MAX_BOOKS, tp('api.batch.maxBooks', { max: BATCH_DOWNLOAD_MAX }));
    }
    if (shelfIds.length > BATCH_DOWNLOAD_MAX) {
      return apiFail(res, 400, ApiErrorCode.BATCH_MAX_SHELVES, tp('api.batch.maxShelves', { max: BATCH_DOWNLOAD_MAX }));
    }
    // Предварительно валидируем bookIds ОДНИМ запросом вместо N×M точечных SELECT-ов.
    const validIds = seriesName ? new Set(bookIds) : new Set(
      db.prepare(`SELECT id FROM active_books WHERE id IN (${bookIds.map(() => '?').join(',')})`).all(...bookIds).map((r) => r.id)
    );
    let added = 0;
    const addBatch = db.transaction((shelfId, ids) => {
      let count = 0;
      for (const bookId of ids) {
        // INSERT OR IGNORE идемпотентен; .changes отличает «добавили» от «уже было».
        count += addBookToShelf(shelfId, bookId);
      }
      return count;
    });
    for (const shelfId of shelfIds) {
      const shelf = getShelfById(shelfId, req.user.username);
      if (!shelf) continue;
      const ids = bookIds.filter((id) => validIds.has(id));
      if (ids.length) added += await runWriteWithRetry(() => addBatch(shelf.id, ids));
    }
    res.json({ ok: true, added });
  }));

  app.post('/api/favorites/authors', requireApiAuth, asyncHandler(async (req, res) => {
    const name = String(req.body.name || '');
    const favorite = await runWriteWithRetry(() => toggleFavoriteAuthor(req.user.username, name));
    if (favorite === null) {
      return apiFail(res, 404, ApiErrorCode.FACET_AUTHOR_NOT_FOUND, t('api.facet.authorNotFound'));
    }
    invalidateUserPageCaches(req.user.username);
    invalidateRecommendationsCache(req.user.username);
    res.json({ favorite });
  }));

  /* «Не рекомендовать» автора: his books leave the recommendations (web + Android). */
  app.get('/api/recommendations/excluded-authors', requireApiAuth, (req, res) => {
    res.json({ items: getNotRecommendedAuthors(req.user.username) });
  });

  app.post('/api/recommendations/excluded-authors', requireApiAuth, asyncHandler(async (req, res) => {
    const name = String(req.body?.name || '');
    const on = typeof req.body?.on === 'boolean' ? req.body.on : undefined;
    const excluded = await runWriteWithRetry(() => setNotRecommendedAuthor(req.user.username, name, on));
    if (excluded === null) {
      return apiFail(res, 404, ApiErrorCode.FACET_AUTHOR_NOT_FOUND, t('api.facet.authorNotFound'));
    }
    invalidateRecommendationsCache(req.user.username);
    invalidateUserPageCaches(req.user.username);
    res.json({ excluded });
  }));

  app.post('/api/favorites/series', requireApiAuth, asyncHandler(async (req, res) => {
    const name = String(req.body.name || '');
    const favorite = await runWriteWithRetry(() => toggleFavoriteSeries(req.user.username, name));
    if (favorite === null) {
      return apiFail(res, 404, ApiErrorCode.FACET_SERIES_NOT_FOUND, t('api.facet.seriesNotFound'));
    }
    invalidateUserPageCaches(req.user.username);
    invalidateRecommendationsCache(req.user.username);
    res.json({ favorite });
  }));

  app.get('/api/shelves', requireApiAuth, (req, res) => {
    // In the user's order (drag in the shelves list, homeLayout.shelfOrder) — same as the web /shelves.
    const username = req.user.username;
    res.json(orderShelves(getUserShelves(username).map((s) => ({ ...s, kind: 'shelf' })), getUserHomeLayout(username).shelfOrder)
      .map(({ kind, ...s }) => s));
  });

  app.get('/api/shelves/shared', requireApiAuth, (req, res) => {
    res.json(getSharedShelves(req.user.username));
  });

  app.post('/api/shelves', requireApiAuth, asyncHandler(async (req, res) => {
    if (validateShelfPayload(res, req.body.name, req.body.description)) return;
    try {
      const id = await runWriteWithRetry(() => createShelf(req.user.username, req.body.name, req.body.description));
      res.json({ ok: true, id });
    } catch (error) {
      if (isSqliteBusyError(error)) throw error;
      return apiFail(res, 400, ApiErrorCode.VALIDATION, translateKnownErrorMessage(error.message));
    }
  }));

  app.put('/api/shelves/:id', requireApiAuth, asyncHandler(async (req, res) => {
    const shelf = getShelfById(Number(req.params.id), req.user.username);
    if (!shelf) return apiFail(res, 404, ApiErrorCode.SHELF_NOT_FOUND, t('shelf.notFound'));
    if (validateShelfPayload(res, req.body.name, req.body.description)) return;
    try {
      await runWriteWithRetry(() => updateShelf(shelf.id, req.user.username, req.body.name, req.body.description));
      res.json({ ok: true });
    } catch (error) {
      if (isSqliteBusyError(error)) throw error;
      return apiFail(res, 400, ApiErrorCode.VALIDATION, translateKnownErrorMessage(error.message));
    }
  }));

  app.delete('/api/shelves/:id', requireApiAuth, asyncHandler(async (req, res) => {
    const deleted = await runWriteWithRetry(() => deleteShelf(Number(req.params.id), req.user.username));
    if (!deleted) return apiFail(res, 404, ApiErrorCode.SHELF_NOT_FOUND, t('shelf.notFound'));
    res.json({ ok: true });
  }));

  /* Pin to the home page (same column as the web form POST /shelves/:id/home): { on } → { ok, onHome }. */
  app.post('/api/shelves/:id/home', requireApiAuth, asyncHandler(async (req, res) => {
    const on = [true, 1, '1', 'true'].includes(req.body?.on);
    if (!await runWriteWithRetry(() => setShelfOnHome(Number(req.params.id), req.user.username, on))) {
      return apiFail(res, 404, ApiErrorCode.SHELF_NOT_FOUND, t('shelf.notFound'));
    }
    res.json({ ok: true, onHome: on ? 1 : 0 });
  }));

  /* Share shelf with all server users (read-only for others): { on } → { ok, isShared }. */
  app.post('/api/shelves/:id/shared', requireApiAuth, asyncHandler(async (req, res) => {
    const on = [true, 1, '1', 'true'].includes(req.body?.on);
    if (!await runWriteWithRetry(() => setShelfShared(Number(req.params.id), req.user.username, on))) {
      return apiFail(res, 404, ApiErrorCode.SHELF_NOT_FOUND, t('shelf.notFound'));
    }
    res.json({ ok: true, isShared: on ? 1 : 0 });
  }));

  app.get('/api/shelves/:id/books', requireApiAuth, (req, res) => {
    const shelf = getVisibleShelfById(Number(req.params.id), req.user.username);
    if (!shelf) return apiFail(res, 404, ApiErrorCode.SHELF_NOT_FOUND, t('shelf.notFound'));
    res.json(getVisibleShelfBooks(shelf.id, req.user.username));
  });

  app.post('/api/shelves/:id/books', requireApiAuth, asyncHandler(async (req, res) => {
    const shelf = getShelfById(Number(req.params.id), req.user.username);
    if (!shelf) return apiFail(res, 404, ApiErrorCode.SHELF_NOT_FOUND, t('shelf.notFound'));
    const book = getBookById(String(req.body.bookId || ''));
    if (!book) return apiFail(res, 404, ApiErrorCode.BOOK_NOT_FOUND, t('book.notFound'));
    await runWriteWithRetry(() => addBookToShelf(shelf.id, book.id));
    res.json({ ok: true });
  }));

  app.delete('/api/shelves/:id/books/b64/:ref', requireApiAuth, asyncHandler(async (req, res) => {
    const shelf = getShelfById(Number(req.params.id), req.user.username);
    if (!shelf) return apiFail(res, 404, ApiErrorCode.SHELF_NOT_FOUND, t('shelf.notFound'));
    const bookId = decodeBookRef(String(req.params.ref || ''));
    if (!bookId) return apiFail(res, 400, ApiErrorCode.BOOK_NOT_FOUND, t('book.notFound'));
    await runWriteWithRetry(() => removeBookFromShelf(shelf.id, bookId));
    res.json({ ok: true });
  }));

  app.delete('/api/shelves/:id/books/:bookId', requireApiAuth, asyncHandler(async (req, res) => {
    const shelf = getShelfById(Number(req.params.id), req.user.username);
    if (!shelf) return apiFail(res, 404, ApiErrorCode.SHELF_NOT_FOUND, t('shelf.notFound'));
    await runWriteWithRetry(() => removeBookFromShelf(shelf.id, req.params.bookId));
    res.json({ ok: true });
  }));

  app.get('/api/book-shelves/:bookId', requireApiAuth, (req, res) => {
    res.json(getBookShelves(req.user.username, req.params.bookId));
  });

  /* ── E-reader ──────────────────────────────────────────────────── */

  app.get('/api/ereader-email', requireApiAuth, (req, res) => {
    const email = getEreaderEmail(req.user.username);
    if (!req.query.bookId) return res.json({ email });
    if (denyEreaderEmailAccess(res, req.user)) return;
    const book = getBookById(String(req.query.bookId));
    if (!book) return apiFail(res, 404, ApiErrorCode.BOOK_NOT_FOUND, t('book.notFound'));
    const last = db.prepare('SELECT MAX(sent_at) AS sentAt FROM ereader_sends WHERE username = ? AND book_id = ?')
      .get(req.user.username, book.id);
    const formats = book.downloadFormats.map(item => item.format)
      .filter(format => !isKindleEmailAddress(email) || isKindleEmailFormat(format));
    res.json({ email, sentAt: last.sentAt, formats, configured: Boolean(getSmtpSettings().host) });
  });

  app.post('/api/ereader-email', requireApiAuth, asyncHandler(async (req, res) => {
    if (denyEreaderEmailAccess(res, req.user)) return;
    const rawEmail = String(req.body.email || '').trim();
    if (rawEmail && !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(rawEmail)) {
      return apiFail(res, 400, ApiErrorCode.PROFILE_INVALID_EMAIL, t('profile.invalidEmail'));
    }
    try {
      await runWriteWithRetry(() => setEreaderEmail(req.user.username, rawEmail));
    } catch (error) {
      if (error.message === 'Invalid email') {
        return apiFail(res, 400, ApiErrorCode.PROFILE_INVALID_EMAIL, t('profile.invalidEmail'));
      }
      if (error.message === 'Email already in use') {
        return apiFail(res, 409, ApiErrorCode.PROFILE_EMAIL_TAKEN, t('profile.accountEmail.taken'));
      }
      throw error;
    }
    res.json({ ok: true, email: getEreaderEmail(req.user.username) });
  }));

  /* ── Account email (users.email; separate from the e-reader email) ─ */

  app.get('/api/account-email', requireApiAuth, (req, res) => {
    res.json({ email: getUserByUsername(req.user.username)?.email || '' });
  });

  app.post('/api/account-email', requireApiAuth, asyncHandler(async (req, res) => {
    try {
      const email = await runWriteWithRetry(() => setUserAccountEmail(req.user.username, req.body?.email));
      res.json({ ok: true, email });
    } catch (error) {
      if (error.message === 'Invalid email') {
        return apiFail(res, 400, ApiErrorCode.PROFILE_INVALID_EMAIL, t('profile.invalidEmail'));
      }
      if (error.message === 'Email already in use') {
        return apiFail(res, 409, ApiErrorCode.PROFILE_EMAIL_TAKEN, t('profile.accountEmail.taken'));
      }
      throw error;
    }
  }));

  /* ── Send to E-reader ──────────────────────────────────────────── */

  app.post('/api/send-to-ereader/batch', requireApiAuth, async (req, res, next) => {
    try {
      if (denyEreaderEmailAccess(res, req.user)) return;
      const ereaderEmail = getEreaderEmail(req.user.username);
      if (!ereaderEmail) {
        return apiFail(res, 400, ApiErrorCode.EREADER_EMAIL_MISSING, t('api.ereader.emailMissing'));
      }
      const smtp = getSmtpSettings();
      if (!smtp.host) {
        return apiFail(res, 400, ApiErrorCode.SMTP_NOT_CONFIGURED, t('api.ereader.smtpNotConfigured'));
      }

      const body = req.body || {};
      const format = String(body.format || 'epub2').trim().toLowerCase();
      const hasShelf = Number(body.shelf) > 0;
      const hasFacet =
        (body.facet === 'authors' || body.facet === 'series') && String(body.value ?? '').trim().length > 0;

      const rawIds = Array.isArray(body.ids)
        ? body.ids.map((x) => String(x).trim()).filter(Boolean)
        : normalizeBatchIdsParam(body.ids);

      let bookIds = [];
      let archiveName = 'books';

      if (!hasShelf && !hasFacet) {
        if (rawIds === null || !rawIds.length) {
          return apiFail(res, 400, ApiErrorCode.BATCH_NO_BOOKS, t('api.batch.noBooks'));
        }
        bookIds = resolveAdhocBookIdsFromClientList(rawIds);
        if (!bookIds.length) {
          return apiFail(res, 400, ApiErrorCode.BATCH_NO_MATCHING, t('api.batch.noMatchingBooks'));
        }
      } else {
        const scope = resolveBatchScopeBookIds(req, body);
        if (scope.error) {
          return apiFail(res, scope.error, scope.code, scope.message);
        }
        bookIds = scope.bookIds;
        archiveName = scope.archiveName;
        if (rawIds !== null) {
          if (!rawIds.length) {
            return apiFail(res, 400, ApiErrorCode.BATCH_NO_BOOKS, t('api.batch.noBooks'));
          }
          bookIds = resolveAdhocBookIdsFromClientList(rawIds);
          if (!bookIds.length) {
            return apiFail(res, 400, ApiErrorCode.BATCH_NO_MATCHING_IN_LIST, t('api.batch.noMatchingBooksInList'));
          }
        }
      }

      if (!bookIds.length) {
        return apiFail(res, 404, ApiErrorCode.BATCH_BOOKS_NOT_FOUND, t('api.error.booksNotFound'));
      }

      if (bookIds.length > BATCH_ZIP_MAX) {
        return apiFail(res, 400, ApiErrorCode.BATCH_MAX_SEND, tp('api.batch.maxSend', { max: BATCH_ZIP_MAX }));
      }

      const lockKey = req.user.username;
      if (batchEmailLocks.has(lockKey)) {
        return apiFail(res, 429, ApiErrorCode.SEND_IN_PROGRESS, t('api.send.inProgress'));
      }
      batchEmailLocks.add(lockKey);

      let mailSpoolDir = null;
      try {
        const attachments = [];
        const attachedBooks = [];
        const usedNames = new Map();
        let busySkipped = false;
        let disabledFormatSkipped = false;
        const kindle = isKindleEmailAddress(ereaderEmail);
        let kindleSkipped = 0;
        const requested = bookIds.length;
        const booksMap = getBooksByIds(bookIds);
        for (const bookId of bookIds) {
          try {
            const book = booksMap.get(bookId);
            if (!book) continue;
            const download = await resolveDownload(book, format || undefined, { filenameStyle: EMAIL_FILENAME_STYLE });
            // Kindle e-mail rejects MOBI / AZW3 / FB2 / DJVU / CBZ…: skip such books instead of a silent bounce.
            if (kindle && !isKindleEmailFormat(download.format)) {
              kindleSkipped += 1;
              continue;
            }

            const fileName = uniqueAttachmentName(usedNames, download.fileName);

            if (download.filePath) {
              attachments.push({ filename: fileName, path: download.filePath, contentType: download.mimeType });
            } else {
              /* Do not hold up to BATCH_ZIP_MAX book Buffers in RAM until sendMail: spool each
                 in-memory attachment to a temp file and let nodemailer stream it from `path`.
                 The directory is removed in finally after the transport has finished. */
              try {
                if (!mailSpoolDir) {
                  const spoolRoot = path.join(config.dataDir, 'tmp');
                  await fs.promises.mkdir(spoolRoot, { recursive: true });
                  mailSpoolDir = await fs.promises.mkdtemp(path.join(spoolRoot, 'email-batch-'));
                }
                const spoolPath = path.join(mailSpoolDir, `${attachments.length}${path.extname(fileName) || ''}`);
                await fs.promises.writeFile(spoolPath, download.content);
                attachments.push({ filename: fileName, path: spoolPath, contentType: download.mimeType });
              } catch (spoolError) {
                spoolError.batchSpoolFailure = true;
                throw spoolError;
              }
            }
            // Only record the book after its attachment was queued/spooled successfully.
            attachedBooks.push({ book, format: download.format || format });
          } catch (err) {
            // skip books that fail to resolve
            if (err?.batchSpoolFailure) throw err;
            if (isServerBusyError(err)) busySkipped = true;
            else if (err?.code === 'DOWNLOAD_FORMAT_DISABLED') disabledFormatSkipped = true;
          }
        }

        if (!attachments.length && kindleSkipped) {
          return apiFail(res, 400, ApiErrorCode.EREADER_FORMAT_UNSUPPORTED, t('api.send.kindleFormatBatch'));
        }
        if (!attachments.length && busySkipped) {
          res.setHeader('Retry-After', '15');
          return apiFail(res, 503, ApiErrorCode.SERVICE_UNAVAILABLE, t('errors.serverBusy'));
        }
        if (!attachments.length && disabledFormatSkipped) {
          return apiFail(res, 400, ApiErrorCode.VALIDATION, t('api.download.formatDisabled'));
        }
        if (!attachments.length) {
          return apiFail(res, 404, ApiErrorCode.SEND_NO_ATTACHMENTS, t('api.send.noAttachments'));
        }

        const { transporter, senderEmail } = createSmtpTransport();
        const safeName = String(archiveName || 'books').replace(/[\\/:*?"<>|]+/g, '_').trim().slice(0, 100) || 'books';
        /* resolveDownload may fall back per book (disabled/unavailable requested format, mixed
           native formats); the mail body must describe the attachment that was actually sent. */
        const actualFormats = [...new Set(attachedBooks
          .map((item) => String(item.format || '').trim().toLowerCase())
          .filter(Boolean))];
        const attachmentFormat = actualFormats.map((value) => value.toUpperCase()).join(', ') || format.toUpperCase();

        try {
          await transporter.sendMail({
            from: senderEmail,
            to: ereaderEmail,
            subject: tp('api.email.batchSubject', { name: safeName, books: countLabel('book', attachments.length) }),
            text: tp('api.email.batchBody', { name: safeName, count: attachments.length, format: attachmentFormat }),
            attachments
          });
        } finally {
          try { transporter.close(); } catch { /* ignore */ }
        }

        rememberSent(req.user.username, attachedBooks);
        invalidateRecommendationsCache(req.user.username);
        const attached = attachments.length;
        const skipped = requested - attached;
        const partial = skipped > 0;
        logSystemEvent('info', 'ereader', 'batch sent to ereader', {
          user: req.user.username,
          collection: archiveName,
          count: attached,
          requested,
          skipped,
          to: ereaderEmail,
          format: actualFormats.join(', ') || format,
          requestedFormat: format
        });
        res.json({
          ok: true,
          message: tp('api.email.batchSent', { count: attached, email: ereaderEmail }),
          requested,
          attached,
          sentIds: attachedBooks.map(({ book }) => book.id),
          skipped,
          partial
        });
      } finally {
        batchEmailLocks.delete(lockKey);
        if (mailSpoolDir) {
          await fs.promises.rm(mailSpoolDir, { recursive: true, force: true }).catch(() => {});
        }
      }
    } catch (error) {
      console.error('Batch send to ereader error:', error);
      if (error?.code !== 'FB2CNG_NOT_CONFIGURED') {
        logSystemEvent('error', 'ereader', 'batch send to ereader failed', {
          user: req.user?.username || '',
          ...formatSmtpErrorMeta(error)
        });
      }
      let msg = translateKnownErrorMessage(error.message) || t('api.error.unknown');
      if (msg.includes('ECONNREFUSED') || msg.includes('ENOTFOUND') || msg.includes('getaddrinfo')) {
        msg = t('api.email.err.smtpConnect');
      } else if (msg.includes('EENVELOPE') || msg.includes('rejected')) {
        msg = t('api.email.err.smtpRejected');
      } else if (error?.code === 'FB2CNG_NOT_CONFIGURED') {
        msg = t('api.email.err.converterMissing');
      }
      const code = error?.code === 'FB2CNG_NOT_CONFIGURED' ? ApiErrorCode.CONVERTER_MISSING : ApiErrorCode.SMTP_ERROR;
      res.status(500).json({ ok: false, code, error: msg });
    }
  });

  app.post('/api/send-to-ereader/:id', requireApiAuth, async (req, res, next) => {
    try {
      if (denyEreaderEmailAccess(res, req.user)) return;
      const ereaderEmail = getEreaderEmail(req.user.username);
      if (!ereaderEmail) {
        return apiFail(res, 400, ApiErrorCode.EREADER_EMAIL_MISSING, t('api.ereader.emailMissing'));
      }
      const book = getBookById(req.params.id);
      if (!book) {
        return apiFail(res, 404, ApiErrorCode.BOOK_NOT_FOUND, t('book.notFound'));
      }
      const lockKey = req.user.username;
      if (batchEmailLocks.has(lockKey)) {
        return apiFail(res, 429, ApiErrorCode.SEND_IN_PROGRESS, t('api.send.inProgress'));
      }
      const format = String(req.body?.format || 'epub2');
      batchEmailLocks.add(lockKey);
      try {
        const download = await resolveDownload(book, format, { filenameStyle: EMAIL_FILENAME_STYLE });
        // Send to Kindle accepts EPUB, PDF, DOCX, TXT, RTF only (Amazon bounces the rest by e-mail).
        if (isKindleEmailAddress(ereaderEmail) && !isKindleEmailFormat(download.format)) {
          return apiFail(res, 400, ApiErrorCode.EREADER_FORMAT_UNSUPPORTED,
            tp('api.send.kindleFormat', { format: String(download.format || '').toUpperCase() }));
        }
        if (!getSmtpSettings().host) {
          return apiFail(res, 400, ApiErrorCode.SMTP_NOT_CONFIGURED, t('api.ereader.smtpNotConfigured'));
        }
        const { transporter, senderEmail } = createSmtpTransport();
        const attachment = download.filePath
          ? { filename: download.fileName, path: download.filePath, contentType: download.mimeType }
          : { filename: download.fileName, content: download.content, contentType: download.mimeType };

        try {
          await transporter.sendMail({
            from: senderEmail,
            to: ereaderEmail,
            subject: download.fileName,
            text: `${book.title} — ${book.authors || t('book.authorUnknown')}`,
            attachments: [attachment]
          });
        } finally {
          try { transporter.close(); } catch { /* ignore */ }
        }

        rememberSent(req.user.username, [{ book, format: download.format || format }]);
        /* A send is its own signal (`ereader_sends`, getUserSentBooks); do not also count it
           as a download, or the book would appear in both profile histories. */
        invalidateRecommendationsCache(req.user.username);
        logSystemEvent('info', 'ereader', 'book sent to ereader', { user: req.user.username, book: book.title, to: ereaderEmail, format });
        res.json({ ok: true, message: tp('api.email.singleSent', { email: ereaderEmail }) });
      } finally {
        batchEmailLocks.delete(lockKey);
      }
    } catch (error) {
      if (isServerBusyError(error)) {
        res.setHeader('Retry-After', '15');
        return apiFail(res, 503, ApiErrorCode.SERVICE_UNAVAILABLE, t('errors.serverBusy'));
      }
      if (isBookFileMissingError(error)) {
        return apiFail(res, 404, ApiErrorCode.BOOK_FILE_MISSING, t('errors.bookFileMissing'));
      }
      if (error?.code === 'DOWNLOAD_FORMAT_DISABLED') {
        return apiFail(res, 400, ApiErrorCode.VALIDATION, t('api.download.formatDisabled'));
      }
      console.error('Send to ereader error:', error);
      if (error?.code !== 'FB2CNG_NOT_CONFIGURED') {
        logSystemEvent('error', 'ereader', 'send to ereader failed', {
          user: req.user?.username || '',
          book: req.params?.id || '',
          ...formatSmtpErrorMeta(error)
        });
      }
      let msg = translateKnownErrorMessage(error.message) || t('api.error.unknown');
      if (msg.includes('ECONNREFUSED') || msg.includes('ENOTFOUND') || msg.includes('getaddrinfo')) {
        msg = t('api.email.err.smtpConnect');
      } else if (msg.includes('EENVELOPE') || msg.includes('rejected')) {
        msg = t('api.email.err.smtpRejected');
      } else if (error?.code === 'FB2CNG_NOT_CONFIGURED') {
        msg = t('api.email.err.converterMissing');
      }
      const code = error?.code === 'FB2CNG_NOT_CONFIGURED' ? ApiErrorCode.CONVERTER_MISSING : ApiErrorCode.SMTP_ERROR;
      res.status(500).json({ ok: false, code, error: msg });
    }
  });

  /** «Отправить → В Telegram» для выбранных книг: по карточке на книгу, как с одной книгой. */
  app.post('/api/send-to-telegram/batch', requireApiAuth, asyncHandler(async (req, res) => {
    try {
      const tgCfg = resolveTelegramRuntimeConfig();
      if (!tgCfg.enabled || !tgCfg.token) {
        return apiFail(res, 400, ApiErrorCode.TELEGRAM_DISABLED, t('telegram.botDisabled'));
      }
      const fullUser = getUserByUsername(req.user.username);
      if (!isTelegramBotAllowedForUser(fullUser)) {
        return apiFail(res, 403, ApiErrorCode.TELEGRAM_DENIED, t('profile.telegram.accessDenied'));
      }
      if (!fullUser.telegramId) {
        return apiFail(res, 400, ApiErrorCode.TELEGRAM_NOT_LINKED, t('telegram.notLinked'), { linkUrl: '/profile#settings' });
      }

      const body = req.body || {};
      const rawIds = Array.isArray(body.ids)
        ? body.ids.map((x) => String(x).trim()).filter(Boolean)
        : normalizeBatchIdsParam(body.ids);
      if (!rawIds || !rawIds.length) {
        return apiFail(res, 400, ApiErrorCode.BATCH_NO_BOOKS, t('api.batch.noBooks'));
      }
      const requestedIds = normalizeAdhocBookRequestIds(rawIds);
      if (requestedIds.length > TELEGRAM_BATCH_MAX) {
        return apiFail(res, 400, ApiErrorCode.BATCH_MAX_SEND, tp('telegram.batchMax', { n: TELEGRAM_BATCH_MAX }));
      }
      const bookIds = resolveAdhocBookIdsFromClientList(requestedIds);
      if (!bookIds.length) {
        return apiFail(res, 400, ApiErrorCode.BATCH_NO_MATCHING, t('api.batch.noMatchingBooks'));
      }

      const lockKey = `tg:${req.user.username}`;
      if (batchEmailLocks.has(lockKey)) {
        return apiFail(res, 429, ApiErrorCode.SEND_IN_PROGRESS, t('api.send.inProgress'));
      }
      batchEmailLocks.add(lockKey);
      try {
        const { sendBookCardToChat } = await import('../services/telegram-bot.js');
        let sent = 0;
        for (const bookId of bookIds) {
          try {
            await sendBookCardToChat(fullUser.telegramId, bookId, fullUser.username);
            sent++;
          } catch {
            // skip books the bot could not send; reported as `skipped`
          }
        }
        const requested = requestedIds.length;
        if (!sent) {
          return apiFail(res, 500, ApiErrorCode.TELEGRAM_SEND_FAILED, t('telegram.sendFailed'));
        }
        logSystemEvent('info', 'telegram-bot', 'book cards sent from web', { user: req.user.username, count: sent, requested });
        res.json({
          ok: true,
          message: tp('telegram.batchSent', { count: sent }),
          requested,
          sent,
          skipped: requested - sent,
          partial: sent < requested
        });
      } finally {
        batchEmailLocks.delete(lockKey);
      }
    } catch (error) {
      console.error('Batch send to telegram error:', error);
      apiFail(res, 500, ApiErrorCode.TELEGRAM_SEND_FAILED, t('telegram.sendFailed'));
    }
  }));

  /** Отправка книги в Telegram пользователя (привязанный аккаунт), «В Telegram» на странице книги. */
  app.post('/api/send-to-telegram/:id', requireApiAuth, asyncHandler(async (req, res) => {
    try {
      const book = getBookById(req.params.id);
      if (!book) return apiFail(res, 404, ApiErrorCode.BOOK_NOT_FOUND, t('book.notFound'));
      const tgCfg = resolveTelegramRuntimeConfig();
      if (!tgCfg.enabled || !tgCfg.token) {
        return apiFail(res, 400, ApiErrorCode.TELEGRAM_DISABLED, t('telegram.botDisabled'));
      }
      const fullUser = getUserByUsername(req.user.username);
      if (!isTelegramBotAllowedForUser(fullUser)) {
        return apiFail(res, 403, ApiErrorCode.TELEGRAM_DENIED, t('profile.telegram.accessDenied'));
      }
      if (!fullUser.telegramId) {
        return apiFail(res, 400, ApiErrorCode.TELEGRAM_NOT_LINKED, t('telegram.notLinked'), { linkUrl: '/profile#settings' });
      }
      const lockKey = `tg:${req.user.username}`;
      if (batchEmailLocks.has(lockKey)) {
        return apiFail(res, 429, ApiErrorCode.SEND_IN_PROGRESS, t('api.send.inProgress'));
      }
      batchEmailLocks.add(lockKey);
      try {
        const { sendBookCardToChat } = await import('../services/telegram-bot.js');
        await sendBookCardToChat(fullUser.telegramId, book.id, fullUser.username);
        logSystemEvent('info', 'telegram-bot', 'book card sent from web', { user: req.user.username, book: book.title });
        res.json({ ok: true, message: t('telegram.sentOk') });
      } finally {
        batchEmailLocks.delete(lockKey);
      }
    } catch (error) {
      console.error('Send to telegram error:', error);
      apiFail(res, 500, ApiErrorCode.TELEGRAM_SEND_FAILED, t('telegram.sendFailed'));
    }
  }));

  /* ── Device tokens (Android reader) ───────────────────────────── */

  // Older Android builds omit the device panel when this list is empty.
  app.get('/api/auth/devices', requireApiAuth, (_req, res) => {
    res.json({ ok: true, limit: 0, devices: [] });
  });

  app.post('/api/auth/device', requireApiAuth, asyncHandler(async (req, res) => {
    const issued = await runWriteWithRetry(() => mintDeviceToken(req.user.username, req.body?.deviceName));
    await runWriteWithRetry(() => recordUserLogin(req.user.username, 'device'));
    res.json({ ok: true, token: issued.token, tokenId: issued.tokenId, deviceName: issued.deviceName });
  }));

  app.delete('/api/auth/device/:tokenId', requireApiAuth, asyncHandler(async (req, res) => {
    await runWriteWithRetry(() => revokeDeviceToken(req.user.username, req.params.tokenId));
    res.json({ ok: true });
  }));

  app.post('/api/auth/pairing', requireApiAuth, asyncHandler(async (req, res) => {
    try {
      const { token, expiresAt } = await runWriteWithRetry(() => createAppPairingToken(req.user.username));
      const serverUrl = resolvePublicBaseUrl(req);
      if (!serverUrl) {
        return apiFail(res, 500, ApiErrorCode.INTERNAL, t('profile.appPair.errorNoServerUrl'));
      }
      const payloadObj = {
        type: 'inpx-pair',
        v: 1,
        url: serverUrl,
        code: token,
        user: req.user.username,
      };
      const payload = JSON.stringify(payloadObj);
      const svg = await QRCode.toString(payload, {
        type: 'svg',
        margin: 1,
        errorCorrectionLevel: 'M',
        width: 256,
      });
      res.json({
        ok: true,
        serverUrl,
        username: req.user.username,
        code: token,
        expiresAt,
        payload,
        svg,
      });
    } catch (err) {
      if (isSqliteBusyError(err)) throw err;
      return apiFail(res, 500, ApiErrorCode.INTERNAL, err?.message || t('api.error.unknown'));
    }
  }));

  app.post('/api/auth/pairing/redeem', asyncHandler(async (req, res) => {
    if (isPairingRedeemRateLimited(req)) {
      return apiFail(res, 429, ApiErrorCode.RATE_LIMITED, t('auth.rateLimitLogin'));
    }
    const code = String(req.body?.code || '').trim();
    if (!code || code.length > 128) {
      registerPairingRedeemAttempt(req);
      return apiFail(res, 400, ApiErrorCode.PAIRING_INVALID, t('profile.appPair.errorInvalid'));
    }
    const consumed = await runWriteWithRetry(() => consumeAppPairingToken(code, (username) => mintDeviceToken(username, req.body?.deviceName || 'INPX Reader')));
    if (!consumed) {
      registerPairingRedeemAttempt(req);
      return apiFail(res, 400, ApiErrorCode.PAIRING_INVALID, t('profile.appPair.errorInvalid'));
    }
    const issued = consumed.device;
    await runWriteWithRetry(() => recordUserLogin(consumed.username, 'pairing'));
    const serverUrl = resolvePublicBaseUrl(req);
    res.json({
      ok: true,
      serverUrl,
      username: consumed.username,
      deviceToken: issued.token,
      deviceTokenId: issued.tokenId,
      deviceName: issued.deviceName,
    });
  }));
}
