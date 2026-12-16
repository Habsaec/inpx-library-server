import { t } from '../i18n.js';
import { ApiErrorCode, apiFail } from '../api-errors.js';
import { requireApiAuth, requireBrowseAuth, canMutateReviewOnGet } from '../middleware/auth.js';
import { getBookById } from '../inpx.js';
import {
  isFantlabEnabled,
  getBookFantlabData,
  linkBookToFantlabWork,
  deleteFantlabLink
} from '../services/fantlab.js';

export function registerFantlabRoutes(app) {
  app.get('/api/books/:id/fantlab', requireBrowseAuth, async (req, res, next) => {
    try {
      if (!isFantlabEnabled()) {
        return apiFail(res, 404, 'FANTLAB_DISABLED', 'FantLab integration is disabled');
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

      const payload = await getBookFantlabData(book, { page, sort, refresh, auto });
      res.json(payload);
    } catch (error) {
      if (error?.code === 'FANTLAB_UPSTREAM') {
        return apiFail(res, 502, 'FANTLAB_UPSTREAM', error.message || 'FantLab request failed');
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

  app.post('/api/books/:id/fantlab/link', requireApiAuth, async (req, res, next) => {
    try {
      if (!isFantlabEnabled()) {
        return apiFail(res, 404, 'FANTLAB_DISABLED', 'FantLab integration is disabled');
      }
      const book = getBookById(req.params.id);
      if (!book) {
        return apiFail(res, 404, ApiErrorCode.BOOK_NOT_FOUND, t('book.notFound'));
      }
      const workId = Number(req.body?.workId);
      if (!Number.isInteger(workId) || workId <= 0) {
        return apiFail(res, 400, ApiErrorCode.VALIDATION, 'workId must be a positive integer');
      }
      const sort = req.body?.sort === 'date' ? 'date' : 'rating';
      const payload = await linkBookToFantlabWork(book.id, workId, { page: 1, sort });
      res.json(payload);
    } catch (error) {
      if (error?.code === 'FANTLAB_UPSTREAM') {
        return apiFail(res, 502, 'FANTLAB_UPSTREAM', error.message || 'FantLab request failed');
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

  app.delete('/api/books/:id/fantlab/link', requireApiAuth, (req, res, next) => {
    try {
      if (!isFantlabEnabled()) {
        return apiFail(res, 404, 'FANTLAB_DISABLED', 'FantLab integration is disabled');
      }
      const book = getBookById(req.params.id);
      if (!book) {
        return apiFail(res, 404, ApiErrorCode.BOOK_NOT_FOUND, t('book.notFound'));
      }
      deleteFantlabLink(book.id);
      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  });
}
