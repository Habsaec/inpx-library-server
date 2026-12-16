import { t } from '../i18n.js';
import { ApiErrorCode, apiFail } from '../api-errors.js';
import { requireApiAuth, requireBrowseAuth, canMutateReviewOnGet } from '../middleware/auth.js';
import { getBookById } from '../inpx.js';
import {
  isLitresEnabled,
  getBookLitresData,
  linkBookToLitresArt,
  deleteLitresLink
} from '../services/litres.js';

export function registerLitresRoutes(app) {
  app.get('/api/books/:id/litres', requireBrowseAuth, async (req, res, next) => {
    try {
      if (!isLitresEnabled()) {
        return apiFail(res, 404, 'LITRES_DISABLED', 'LitRes integration is disabled');
      }
      const book = getBookById(req.params.id);
      if (!book) {
        return apiFail(res, 404, ApiErrorCode.BOOK_NOT_FOUND, t('book.notFound'));
      }
      const page = Math.max(1, Math.floor(Number(req.query.page) || 1));
      const sort = req.query.sort === 'date' ? 'date' : 'rating';
      const canMutate = canMutateReviewOnGet(req);
      const refresh = canMutate && (req.query.refresh === '1' || req.query.refresh === 'true');
      const auto = canMutate && req.query.auto !== '0' && req.query.auto !== 'false';

      const payload = await getBookLitresData(book, { page, sort, refresh, auto });
      res.json(payload);
    } catch (error) {
      if (error?.code === 'LITRES_UPSTREAM') {
        return apiFail(res, 502, 'LITRES_UPSTREAM', error.message || 'LitRes request failed');
      }
      if (error?.code === 'REVIEW_LINK_CONFLICT') {
        return apiFail(res, 409, ApiErrorCode.CONFLICT, error.message || 'Review link changed concurrently');
      }
      if (error?.code === 'REVIEW_BOOK_NOT_FOUND') {
        return apiFail(res, 404, ApiErrorCode.BOOK_NOT_FOUND, t('book.notFound'));
      }
      next(error);
    }
  });

  app.post('/api/books/:id/litres/link', requireApiAuth, async (req, res, next) => {
    try {
      if (!isLitresEnabled()) {
        return apiFail(res, 404, 'LITRES_DISABLED', 'LitRes integration is disabled');
      }
      const book = getBookById(req.params.id);
      if (!book) {
        return apiFail(res, 404, ApiErrorCode.BOOK_NOT_FOUND, t('book.notFound'));
      }
      const rawId = req.body?.workId ?? req.body?.artId;
      const artId = Number(rawId);
      if (!Number.isInteger(artId) || artId <= 0) {
        return apiFail(res, 400, ApiErrorCode.VALIDATION, 'workId must be a positive integer');
      }
      const sort = req.body?.sort === 'date' ? 'date' : 'rating';
      const payload = await linkBookToLitresArt(book.id, artId, { page: 1, sort });
      res.json(payload);
    } catch (error) {
      if (error?.code === 'LITRES_UPSTREAM') {
        return apiFail(res, 502, 'LITRES_UPSTREAM', error.message || 'LitRes request failed');
      }
      if (error?.code === 'REVIEW_LINK_CONFLICT') {
        return apiFail(res, 409, ApiErrorCode.CONFLICT, error.message || 'Review link changed concurrently');
      }
      if (error?.code === 'REVIEW_BOOK_NOT_FOUND') {
        return apiFail(res, 404, ApiErrorCode.BOOK_NOT_FOUND, t('book.notFound'));
      }
      next(error);
    }
  });

  app.delete('/api/books/:id/litres/link', requireApiAuth, (req, res, next) => {
    try {
      if (!isLitresEnabled()) {
        return apiFail(res, 404, 'LITRES_DISABLED', 'LitRes integration is disabled');
      }
      const book = getBookById(req.params.id);
      if (!book) {
        return apiFail(res, 404, ApiErrorCode.BOOK_NOT_FOUND, t('book.notFound'));
      }
      deleteLitresLink(book.id);
      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  });
}
