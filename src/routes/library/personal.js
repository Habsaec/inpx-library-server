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
import { allowBookDetails, detailsCache, getDetails, getDetailsFull, bookFlibustaSidecarEffective, clearBookDetailsCache } from './book-media.js';

export function registerLibraryPersonalRoutes(app, { getCachedStats, templates, listShelfRefs, broadcastSettingsChanged = null }) {
  const { renderBook, renderFavorites, renderShelves, renderShelfDetail, renderMyLibrary, renderReaderBookmarksPage, renderReaderNotesPage } = templates;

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
          book: { ...book, workTitles: getBookWorkTitles(book.id) }, editions: bookEditions(book.id), details, bookmarked, isRead, wantToRead, myRating, readProgress, user, telegramSendAvailable,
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
  app.post('/book/:id/edit', requireAdminWeb, (req, res) => {
    const bookId = req.params.id;
    const { title, authors, series, seriesNo, genres, lang, date, keywords, libRate } = req.body;
    if (!title || !String(title).trim()) {
      return res.redirect(`${bookPagePath(bookId)}?flash=` + encodeURIComponent(t('book.edit.titleRequired')));
    }
    try {
      const values = value => [value ?? ''].flat().map(item => String(item).trim());
      const originals = values(req.body.originalAuthor);
      const names = values(authors).map((name, index) => {
        const original = originals[index];
        return original && formatAuthorLabel(original) === name ? original : name;
      });
      const ok = updateBookMetadata(bookId, {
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
      });
      detailsCache.delete(bookId);
      clearPageDataCache();
      clearCardHtmlCache();
      if (ok) {
        try { broadcastSettingsChanged?.(); } catch { /* peers refresh lazily */ }
      }
      logSystemEvent('info', 'operations', 'book metadata edited', { actor: req.user.username, bookId });
      const msg = ok ? t('book.edit.saved') : t('book.edit.notFound');
      res.redirect(`${bookPagePath(bookId)}?flash=` + encodeURIComponent(msg));
    } catch (error) {
      res.redirect(`${bookPagePath(bookId)}?flash=` + encodeURIComponent(error.message));
    }
  });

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
