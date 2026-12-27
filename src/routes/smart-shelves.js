/**
 * Умные полки: /api/smart-shelves* (клиенты) и формы веб-интерфейса /shelves/smart*.
 * Фильтр — те же параметры, что у /api/catalog (q, genre, genreMode, lang, format, year, minRate, hasSeries, sort, order).
 */
import { t, translateKnownErrorMessage } from '../i18n.js';
import { requireApiAuth, requireWebAuth } from '../middleware/auth.js';
import { ApiErrorCode, apiFail } from '../api-errors.js';
import { safePage } from '../utils/safe-int.js';
import { asyncHandler } from '../utils/async-handler.js';
import { isSqliteBusyError, runWriteWithRetry } from '../services/db-write-queue.js';
import {
  listSmartShelves, getSmartShelf, createSmartShelf, updateSmartShelf, deleteSmartShelf, getSmartShelfBooks, setSmartShelfOnHome,
  warmSmartShelfTotals, warmSmartShelfPage
} from '../smart-shelves.js';
import { getUserHomeLayout, orderShelves } from '../home-layout.js';
import { effectiveContentLangs } from '../user-content-langs.js';

const PAGE_SIZE = 24;

/** @param {import('express').Application} app */
export function registerSmartShelfRoutes(app) {
  app.get('/api/smart-shelves', requireApiAuth, asyncHandler(async (req, res) => {
    if (req.query.preview === '1') await warmSmartShelfTotals(req.user.username);
    const username = req.user.username;
    const list = listSmartShelves(username, { withPreview: req.query.preview === '1' });
    // In the user's order (drag in the shelves list, homeLayout.shelfOrder).
    res.json(orderShelves(list.map((s) => ({ ...s, kind: 'smart' })), getUserHomeLayout(username).shelfOrder)
      .map(({ kind, ...s }) => s));
  }));

  app.post('/api/smart-shelves', requireApiAuth, asyncHandler(async (req, res) => {
    try {
      const id = await runWriteWithRetry(() => createSmartShelf(req.user.username, req.body?.name, req.body?.query));
      res.json({ ok: true, id });
    } catch (error) {
      if (isSqliteBusyError(error)) throw error;
      return apiFail(res, 400, ApiErrorCode.VALIDATION, translateKnownErrorMessage(error.message));
    }
  }));

  app.put('/api/smart-shelves/:id', requireApiAuth, asyncHandler(async (req, res) => {
    try {
      const changed = await runWriteWithRetry(() => updateSmartShelf(req.params.id, req.user.username, { name: req.body?.name, filter: req.body?.query }));
      if (!changed) return apiFail(res, 404, ApiErrorCode.SHELF_NOT_FOUND, t('shelf.notFound'));
      res.json({ ok: true });
    } catch (error) {
      if (isSqliteBusyError(error)) throw error;
      return apiFail(res, 400, ApiErrorCode.VALIDATION, translateKnownErrorMessage(error.message));
    }
  }));

  app.delete('/api/smart-shelves/:id', requireApiAuth, asyncHandler(async (req, res) => {
    if (!await runWriteWithRetry(() => deleteSmartShelf(req.params.id, req.user.username))) {
      return apiFail(res, 404, ApiErrorCode.SHELF_NOT_FOUND, t('shelf.notFound'));
    }
    res.json({ ok: true });
  }));

  /* Pin to the home page (web form: POST /shelves/smart/:id/home): { on } → { ok, onHome }. */
  app.post('/api/smart-shelves/:id/home', requireApiAuth, asyncHandler(async (req, res) => {
    const on = [true, 1, '1', 'true'].includes(req.body?.on);
    if (!await runWriteWithRetry(() => setSmartShelfOnHome(req.params.id, req.user.username, on))) {
      return apiFail(res, 404, ApiErrorCode.SHELF_NOT_FOUND, t('shelf.notFound'));
    }
    res.json({ ok: true, onHome: on ? 1 : 0 });
  }));

  app.get('/api/smart-shelves/:id/books', requireApiAuth, asyncHandler(async (req, res) => {
    const shelf = getSmartShelf(req.params.id, req.user.username);
    if (!shelf) return apiFail(res, 404, ApiErrorCode.SHELF_NOT_FOUND, t('shelf.notFound'));
    const page = safePage(req.query.page);
    // Optional, additive: the Android app asks for whole cover rows (e.g. 20 in 5 columns).
    const pageSizeRaw = Number(req.query.pageSize);
    const pageSize = Number.isFinite(pageSizeRaw) && pageSizeRaw > 0 && pageSizeRaw <= PAGE_SIZE
      ? Math.floor(pageSizeRaw)
      : PAGE_SIZE;
    const langs = effectiveContentLangs(req.user.username);
    // Prepare the total and the requested page on the query worker before searchCatalog reads them:
    // on a cold memo this genre/rating/hasSeries request otherwise counts on the event loop (up to tens
    // of seconds on slow disks). OPDS and the shelves list already warm the same memos.
    await warmSmartShelfPage(shelf, { page, pageSize, langs });
    const result = getSmartShelfBooks(shelf, { page, pageSize, langs });
    res.json({ items: result.items, total: result.total, page, pageSize });
  }));

  app.post('/shelves/smart', requireWebAuth, asyncHandler(async (req, res) => {
    try {
      await runWriteWithRetry(() => createSmartShelf(req.user.username, req.body?.name, req.body?.query));
    } catch (error) {
      if (isSqliteBusyError(error)) throw error;
      return res.status(400).type('text/plain; charset=utf-8').send(translateKnownErrorMessage(error.message));
    }
    res.redirect(303, '/shelves');
  }));

  app.post('/shelves/smart/:id/home', requireWebAuth, asyncHandler(async (req, res) => {
    await runWriteWithRetry(() => setSmartShelfOnHome(req.params.id, req.user.username, req.body?.on === '1'));
    res.redirect(303, '/shelves');
  }));

  app.post('/shelves/smart/:id/delete', requireWebAuth, asyncHandler(async (req, res) => {
    await runWriteWithRetry(() => deleteSmartShelf(req.params.id, req.user.username));
    res.redirect(303, '/shelves');
  }));
}
