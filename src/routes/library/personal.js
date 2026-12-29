import { isServerBusyError } from '../../services/heavy-task-limiter.js';
import { canWriteBook, editBookFile, startBookWrite, bookWriteStatus } from '../../services/book-file-edit.js';
import { buildDownloadBaseName, contentDispositionAttachment } from '../../download-filename.js';
import express from 'express';
import { getSharp } from '../../services/sharp-loader.js';
import { prepareBookCover, getCoverRevision, coverCacheId, invalidateCoverThumbCachesMany } from '../../services/cover.js';
import { formatAuthorLabel } from '../../genre-map.js';
import { bookEditions } from '../../editions.js';
import { t } from '../../i18n.js';
import { requireBrowseAuth, requireWebAuth, requireAdminWeb } from '../../middleware/auth.js';
import { clearPageDataCache, invalidateUserPageCaches } from '../../services/cache.js';
import { asyncHandler } from '../../utils/async-handler.js';
import { logSystemEvent } from '../../services/system-events.js';
import { buildSimilarBooks } from '../../services/recommendations.js';
import { bookPagePath } from '../../utils/book-ref.js';
import { safePage } from '../../utils/safe-int.js';
import {
  getUserShelves, getSharedShelves, getVisibleShelfById, getVisibleShelfBooks, getVisibleShelfBooksCount, setShelfOnHome, setShelfShared, getReadBookIdSet, getFullyReadSeriesNames, getUserStats,
  getAllReaderBookmarksPage, queryReaderAnnotations, getReaderAnnotationFacets,
  getUserByUsername, resolveTelegramRuntimeConfig, isTelegramBotAllowedForUser, getBookRating, getSetting
} from '../../db.js';
import { effectiveContentLangs } from '../../user-content-langs.js';
import { parseNotesFilter } from '../../services/reader-notes.js';
import {
  getBookWorkTitles, getBookById, getBookDuplicateCandidates, getFavoriteAuthors, getFavoriteSeries,
  getIndexStatus, getBookmarksPage, getReadBooksPage, updateBookMetadata,
  isBookmarked, isBookRead, isWantToRead, getFollowingNewCount, getBookInProgressPercent,
  splitAuthorValues
} from '../../inpx.js';
import { listSmartShelves, getSmartShelfFirstPage, warmSmartShelfTotals } from '../../smart-shelves.js';
import { annotationBbCodeToHtml } from '../../html-sanitize.js';
import { readFlibustaBookReviewHtml } from '../../flibusta-sidecar.js';
import { clearCardHtmlCache } from '../../templates/shared.js';
import { getUserHomeLayout, setUserHomeLayout, orderShelves, homeShelfKey, reorderShelfGroup } from '../../home-layout.js';
import { allowBookDetails, getDetails, invalidateBookDetails } from './book-media.js';
import { resolveBookArchivePath, looseFolderBookPath } from '../../fb2.js';
import { broadcastBookEdited } from '../../services/cluster-ipc.js';

export function registerLibraryPersonalRoutes(app, { getCachedStats, templates, listShelfRefs }) {
  const { renderBook, renderFavorites, renderShelves, renderShelfDetail, renderMyLibrary, renderReaderBookmarksPage, renderReaderNotesPage } = templates;

  function writeStatus(actor, query) {
    const job = bookWriteStatus(actor, query);
    if (!job) return null;
    const failed = job.done && job.stage !== 'written';
    const prefix = failed ? t('book.edit.backgroundFailed') : !job.done ? t('book.edit.background') : '';
    return { id: job.id, title: job.title, done: job.done, failed, message: (prefix + ' ' + t('book.edit.' + job.stage)).trim() };
  }

  app.get('/book-edit-status/:id', requireAdminWeb, (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const status = writeStatus(req.user.username, { id: req.params.id });
    if (!status) return res.sendStatus(404);
    res.json(status);
  });

  app.get('/book/:id', requireBrowseAuth, async (req, res, next) => {
    try {
      const book = getBookById(req.params.id);
      if (!book) {
        return res.status(404).send(t('book.notFound'));
      }
      const user = req.user || null;
      const username = user?.username || '';
      if (!allowBookDetails(req, res, book)) return;
      const details = await getDetails(book);
      const bookmarked = username ? isBookmarked(username, book.id) : false;
      const isRead = username ? isBookRead(username, book.id) : false;
      const wantToRead = username && !isRead ? isWantToRead(username, book.id) : false;
      const myRating = username ? getBookRating(username, book.id) : 0;
      const readProgress = username && !isRead ? getBookInProgressPercent(username, book.id) : 0;
      const similarBooks = buildSimilarBooks(book);
      const tgRuntime = username ? resolveTelegramRuntimeConfig() : null;
      const telegramSendAvailable = Boolean(
        tgRuntime?.enabled && tgRuntime.token && isTelegramBotAllowedForUser(getUserByUsername(username))
      );

      res.send(
        renderBook({
          book: { ...book, writeStatus: user?.role === 'admin' ? writeStatus(username, { bookId: book.id }) : null,
            canWriteSource: user?.role === 'admin' && canWriteBook(book), hasCustomCover: Boolean(getCoverRevision(book.id)), workTitles: getBookWorkTitles(book.id) }, editions: bookEditions(book.id), details, bookmarked, isRead, wantToRead, myRating, readProgress, user, telegramSendAvailable,
          stats: getCachedStats(),
          indexStatus: getIndexStatus(),
          similarBooks, csrfToken: req.csrfToken || '',
          authorBioHtml: '', authorPortraitUrl: '',
          illustrationUrls: [],
          flash: String(req.query.flash || ''),
          readBookIds: username ? getReadBookIdSet(username) : null,
          fantlabEnabled: getSetting('fantlab_enabled') === '1',
          litresEnabled: getSetting('litres_enabled') === '1'
        })
      );
    } catch (error) {
      next(error);
    }
  });

  // --- Book edit (admin) ---
  const readEdit = express.raw({ type: 'multipart/form-data', limit: '6mb' });
  app.post('/book/:id/edit', requireAdminWeb, readEdit, asyncHandler(async (req, res) => {
    const bookId = req.params.id;
    const upload = Buffer.isBuffer(req.body);
    let coverOverride;
    if (upload) {
      if (!getBookById(bookId)) return res.status(404).json({ error: t('book.edit.notFound') });
      try {
        const form = await new Response(req.body, { headers: { 'Content-Type': req.get('content-type') } }).formData();
        if (form.has('cover')) {
          const sharp = await getSharp();
          if (!sharp) return res.status(503).json({ error: t('book.edit.coverDisabled') });
          coverOverride = await prepareBookCover(form.get('cover'), sharp);
          if (!coverOverride) return res.status(400).json({ error: t('book.edit.coverInvalid') });
        }
        const fields = Object.create(null);
        for (const [name, value] of form) {
          if (typeof value !== 'string') continue;
          if (!(name in fields)) fields[name] = value;
          else if (Array.isArray(fields[name])) fields[name].push(value);
          else fields[name] = [fields[name], value];
        }
        req.body = fields;
      } catch {
        return res.status(400).json({ error: t('book.edit.coverInvalid') });
      }
      if (!coverOverride && !['copy', 'file'].includes(req.body.editMode)) return res.status(400).json({ error: t('book.edit.coverInvalid') });
    }
    const mode = req.body.editMode;
    if (mode === 'file' && req.body.confirmWrite !== '1') return res.sendStatus(400);
    if (mode && !['copy', 'file'].includes(mode)) return res.sendStatus(400);
    if (!coverOverride && req.body.resetCover === '1') {
      coverOverride = null;
    }
    const { title, authors, series, seriesNo, genres, lang, date, keywords, libRate } = req.body;
    if (!title || !String(title).trim()) {
      if (upload) return res.status(400).json({ error: t('book.edit.titleRequired') });
      return res.redirect(`${bookPagePath(bookId)}?flash=` + encodeURIComponent(t('book.edit.titleRequired')));
    }
    const background = upload && mode === 'file' && req.body.background === '1';
    const finish = (status, data) => res.status(status).json(data);
    let job;
    try {
      const values = value => [value ?? ''].flat().map(item => String(item).trim());
      const originals = values(req.body.originalAuthor);
      const names = values(authors).map((name, index) => {
        const original = originals[index];
        return original && formatAuthorLabel(original) === name ? original : name;
      });
      const oldRevision = coverOverride !== undefined && getCoverRevision(bookId);
      const fields = {
        coverOverride,
        title: String(title).trim(),
        workTitles: req.body.workTitles,
        authors: [...new Set(names.filter(Boolean))].join(':'),
        series: values(series),
        seriesNo: values(seriesNo),
        genres: [...new Set(values(genres).filter(Boolean))].join(':'),
        lang: String(lang || '').trim(),
        date: String(date || '').trim(),
        keywords: String(keywords || '').trim(),
        libRate: String(libRate || '').trim()
      };
      const writeFile = mode === 'file';
      if (mode) {
        const book = getBookById(bookId);
        if (!book) return res.status(404).json({ error: t('book.edit.notFound') });
        fields.workTitles ??= getBookWorkTitles(bookId);
        if (background) {
          const actor = req.user.username;
          const file = book.archiveName ? resolveBookArchivePath(book) : looseFolderBookPath(book);
          job = startBookWrite(book, fields, actor);
          job.task.then(async () => {
            invalidateBookDetails(bookId);
            await invalidateCoverThumbCachesMany(oldRevision ? [bookId, coverCacheId(bookId, oldRevision)] : [bookId]);
            clearPageDataCache();
            clearCardHtmlCache();
            try { broadcastBookEdited({ bookId, file }); } catch { /* peers refresh lazily */ }
            logSystemEvent('info', 'operations', 'book file updated', { actor, bookId });
          }).catch(error => {
            logSystemEvent('warn', 'operations', 'book file edit failed', { actor, bookId, mode, code: error.code || error.name });
          });
        } else if (writeFile) {
          await editBookFile(book, fields, true);
        } else {
          const output = await editBookFile(book, fields, false);
          const name = buildDownloadBaseName({ ...book, title: fields.title, authors: fields.authors, series: fields.series[0], seriesNo: fields.seriesNo[0] });
          return res.set('Content-Disposition', contentDispositionAttachment(name + '.' + book.ext))
            .set('Cache-Control', 'private, no-store').type(book.ext === 'fb2' ? 'application/x-fictionbook+xml' : 'application/epub+zip').send(output);
        }
      }
      const ok = writeFile || updateBookMetadata(bookId, fields);
      if (ok && !job && (writeFile || coverOverride !== undefined)) {
        await invalidateCoverThumbCachesMany(oldRevision ? [bookId, coverCacheId(bookId, oldRevision)] : [bookId]);
      }
      if (!job) {
        invalidateBookDetails(bookId);
        clearPageDataCache();
        clearCardHtmlCache();
        if (ok) {
          const updatedBook = getBookById(bookId);
          const file = updatedBook ? (updatedBook.archiveName ? resolveBookArchivePath(updatedBook) : looseFolderBookPath(updatedBook)) : '';
          try { broadcastBookEdited({ bookId, file }); } catch { /* peers refresh lazily */ }
        }
      }
      logSystemEvent('info', 'operations', 'book metadata edited', { actor: req.user.username, bookId });
      if (job) return finish(202, { redirect: bookPagePath(bookId), job: job.id });
      const msg = writeFile ? t('book.edit.written') : ok ? t('book.edit.saved') : t('book.edit.notFound');
      const redirect = bookPagePath(bookId) + '?flash=' + encodeURIComponent(msg);
      if (upload) return ok ? finish(200, { redirect }) : finish(404, { error: msg });
      res.redirect(redirect);
    } catch (error) {
      if (mode) {
        if (error.code === 'EDIT_IN_PROGRESS') return finish(409, { error: t('book.edit.inProgress') });
        if (isServerBusyError(error)) {
          logSystemEvent('warn', 'operations', 'book edit queue busy', { bookId, mode, reason: error.message });
          if (!res.headersSent) res.set('Retry-After', '30');
          return finish(503, { error: t('errors.serverBusy') });
        }
        const denied = ['EACCES', 'EPERM', 'EROFS'].includes(error.code);
        logSystemEvent('warn', 'operations', 'book file edit failed', { actor: req.user.username, bookId, mode, code: error.code || error.name });
        return finish(400, { error: t(denied ? 'book.edit.denied' : error.code === 'ENOSPC' ? 'book.edit.diskFull' : 'book.edit.fileError') });
      }
      if (upload) return res.status(500).json({ error: t('book.edit.coverFailed') });
      res.redirect(`${bookPagePath(bookId)}?flash=` + encodeURIComponent(error.message));
    }
  }));

  // --- Favorites & shelves ---
  app.get('/favorites', requireWebAuth, (req, res) => {
    const stats = getCachedStats();
    const view = ['books', 'read', 'authors', 'series'].includes(String(req.query.view || '')) ? String(req.query.view) : 'books';
    const sort = ['title', 'author', 'date', 'rating', 'name', 'count'].includes(String(req.query.sort || '')) ? String(req.query.sort) : 'title';
    const order = String(req.query.order || '');
    const page = safePage(req.query.page);
    const pageSize = 24;
    const username = req.user.username;
    const userStats = getUserStats(username);
    let books = [];
    let readBooks = [];
    let authors = [];
    let series = [];
    let total = 0;
    if (view === 'books') {
      const result = getBookmarksPage(username, { sort, order, page, pageSize });
      books = result.items;
      total = result.total;
    } else if (view === 'read') {
      const result = getReadBooksPage(username, { sort, order, page, pageSize });
      readBooks = result.items;
      total = result.total;
    } else if (view === 'authors') {
      const authorSort = ['name', 'count', 'date'].includes(sort) ? sort : 'name';
      authors = getFavoriteAuthors(username, 50, authorSort, order);
    } else if (view === 'series') {
      const seriesSort = ['name', 'count', 'date'].includes(sort) ? sort : 'name';
      series = getFavoriteSeries(username, 50, seriesSort, order);
    }
    const readBookIds = view === 'books' || view === 'read' ? getReadBookIdSet(username) : null;
    const readSeriesNames = view === 'series' ? getFullyReadSeriesNames(username) : null;
    res.send(renderFavorites({
      books, readBooks, authors, series, view, sort, order, page, pageSize, total,
      user: req.user, stats, indexStatus: getIndexStatus(), csrfToken: req.csrfToken || '',
      readBookIds, readSeriesNames, userStats
    }));
  });

  app.get('/shelves', requireWebAuth, asyncHandler(async (req, res) => {
    const stats = getCachedStats();
    const username = req.user.username;
    await warmSmartShelfTotals(username);
    const shelfOrder = getUserHomeLayout(username).shelfOrder;
    res.send(renderShelves({
      shelves: getUserShelves(username),
      sharedShelves: getSharedShelves(username),
      smartShelves: listSmartShelves(username, { withPreview: true }),
      shelfOrder,
      user: req.user, stats, indexStatus: getIndexStatus(), csrfToken: req.csrfToken || ''
    }));
  }));

  /* Drag-and-drop in the shelves list (app.js): `order=shelf:3,smart:1,…` (all shelves, mixed) → homeLayout.shelfOrder,
     which the shelves lists, the web home and /api/home/shelves follow (shared with the app). */
  app.post('/shelves/order', requireWebAuth, (req, res) => {
    const username = req.user.username;
    const allKeys = listShelfRefs(username).map((ref) => homeShelfKey(ref));
    const groupKeys = String([].concat(req.body?.order ?? '').pop() || '').split(',');
    setUserHomeLayout(username, reorderShelfGroup(getUserHomeLayout(username), allKeys, groupKeys));
    if (String(req.get('accept') || '').includes('application/json')) return res.json({ ok: true });
    res.redirect(303, '/shelves');
  });

  app.post('/shelves/:id/home', requireWebAuth, (req, res) => {
    setShelfOnHome(Number(req.params.id), req.user.username, req.body?.on === '1');
    res.redirect(303, '/shelves');
  });

  app.post('/shelves/:id/shared', requireWebAuth, (req, res) => {
    setShelfShared(Number(req.params.id), req.user.username, req.body?.on === '1');
    const next = String(req.body?.next || '');
    const safeNext = /^\/shelves(\/\d+(\?page=\d+)?)?$/.test(next) ? next : '/shelves';
    res.redirect(303, safeNext);
  });

  // --- «Моя библиотека»: хаб (нижняя навигация), закладки и заметки читалки ---
  app.get('/library/my', requireWebAuth, (req, res) => {
    res.send(renderMyLibrary({
      user: req.user, stats: getCachedStats(), indexStatus: getIndexStatus(),
      userStats: {
        ...getUserStats(req.user.username),
        followingNewCount: getFollowingNewCount(req.user.username, {
          langs: effectiveContentLangs(req.user.username),
          unseenOnly: false
        })
      },
      csrfToken: req.csrfToken || ''
    }));
  });

  app.get('/library/bookmarks', requireWebAuth, (req, res) => {
    const page = safePage(req.query.page);
    const pageSize = 30;
    const result = getAllReaderBookmarksPage(req.user.username, { page, pageSize });
    res.send(renderReaderBookmarksPage({
      items: result.items, total: result.total, page, pageSize,
      user: req.user, stats: getCachedStats(), indexStatus: getIndexStatus(), csrfToken: req.csrfToken || ''
    }));
  });

  /* «Итоги года» now live on the profile statistics tab; old links keep working. */
  app.get('/library/year', requireWebAuth, (req, res) => {
    const year = req.query.year === 'all' ? 'all' : (Number(req.query.year) || '');
    res.redirect(302, year ? `/profile?year=${year}` : '/profile');
  });

  app.get('/library/notes', requireWebAuth, (req, res) => {
    const page = safePage(req.query.page);
    const pageSize = 50;
    const filter = parseNotesFilter(req.query);
    const result = queryReaderAnnotations(req.user.username, { ...filter, page, pageSize });
    res.send(renderReaderNotesPage({
      items: result.items, total: result.total, page, pageSize, filter,
      facets: getReaderAnnotationFacets(req.user.username, { bookId: filter.bookId, q: filter.q }),
      user: req.user, stats: getCachedStats(), indexStatus: getIndexStatus(), csrfToken: req.csrfToken || ''
    }));
  });

  app.get('/shelves/:id', requireWebAuth, (req, res) => {
    const shelf = getVisibleShelfById(Number(req.params.id), req.user.username);
    if (!shelf) return res.status(404).send(t('shelf.notFound'));
    const stats = getCachedStats();
    const pageSize = 24;
    const total = getVisibleShelfBooksCount(shelf.id, req.user.username);
    const page = Math.min(safePage(req.query.page), Math.max(1, Math.ceil(total / pageSize)));
    const books = getVisibleShelfBooks(shelf.id, req.user.username, { limit: pageSize, offset: (page - 1) * pageSize });
    res.send(renderShelfDetail({ shelf, books, page, pageSize, total, user: req.user, stats, indexStatus: getIndexStatus(), csrfToken: req.csrfToken || '', readBookIds: getReadBookIdSet(req.user.username) }));
  });

}
