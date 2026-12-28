/**
 * OPDS (Open Publication Distribution System) маршруты.
 */
import iconv from 'iconv-lite';
import { t, tp, countLabel } from '../i18n.js';
import { requireOpdsAuth } from '../middleware/auth.js';
import { formatGenreLabel, getGenreGroups } from '../genre-map.js';
import { safePage } from '../utils/safe-int.js';
import { getCachedBookDetails, getOrExtractBookDetails } from '../fb2.js';
import { tryConsumeGuestDetailsBudget } from './library/book-media.js';
import { attachFlibustaAnnotationsFromShards } from '../flibusta-sidecar.js';
import {
  listGenres, getBookById,
  opdsQuery,
  getAuthorSeriesBooksOpds,
  countAuthorSeriesBooksOpds,
  getSeriesBooksOpds,
  opdsSearchAuthors,
  searchCatalogAsync,
  getBookmarksPage,
  getFavoriteAuthorsLight,
  getFavoriteSeriesLight,
  getLibraryView,
  getFollowingNewBooks,
  warmOpdsTitleQuery,
  warmOpdsQuery,
  getAuthorSeriesGroupsOpds,
  getAuthorStandaloneBooksOpds,
  countSeriesBooksOpds,
  authorAliasBookCount,
  seriesCatalogBookCount,
  getGenreGroupBookCountsAsync,
  resolveAuthorName,
} from '../inpx.js';

/** «=Name» of an author feed: book payloads carry the raw INPX spelling (`Кубатиев,Алан,Кайсанбекович`), the catalog the key. */
function opdsAuthorKey(name) {
  return resolveAuthorName(name) || name;
}
import { getRecommendedLibraryViewAsync } from '../services/recommendations.js';
import { effectiveContentLangs } from '../user-content-langs.js';
import {
  getUserShelves, getSharedShelves, getVisibleShelfById, getVisibleShelfBooks, getVisibleShelfBooksCount
} from '../db.js';
import { listSmartShelves, getSmartShelf, getSmartShelfBooks, warmSmartShelfTotals, warmSmartShelfPage } from '../smart-shelves.js';
import { opdsPaging } from '../opds-common.js';
import {
  OPDS_NEW_SORTS, getOpdsNewBooks, getOpdsNewFacets, getOpdsUserList, opdsHasCollections, getOpdsCollections,
  getOpdsCollectionBooks, withSeriesCovers, opdsAuthorPortrait,
} from '../opds-feeds.js';
import {
  renderOpdsRoot,
  renderOpdsOpenSearch,
  renderOpdsSectionFeed,
  renderOpdsBooksFeed,
  renderOpdsBookDetail,
} from '../templates.js';
import { asyncHandler } from '../utils/async-handler.js';

function formatAuthorForOpds(author) {
  if (!author) return '';
  const parts = author.split(',');
  return parts.slice(0, 3).join(', ') + (parts.length > 3 ? t('opds.authorEtAl') : '');
}

/**
 * @param {import('express').Application} app
 * @param {{ baseUrl: (req: import('express').Request) => string }} deps
 */
export function registerOpdsRoutes(app, deps) {
  const { baseUrl } = deps;

  function buildUserOpdsEntries(username) {
    if (!username) return [];
    return [
      {
        id: 'user-library',
        title: t('opds.user.myLibrary'),
        href: '/opds/user',
        content: t('opds.user.bookmarksDesc')
      }
    ];
  }

  app.get('/opds', requireOpdsAuth, (req, res) => {
    res.type('application/atom+xml; charset=utf-8');
    res.send(renderOpdsRoot(baseUrl(req), { userEntries: buildUserOpdsEntries(req.user?.username), hasCollections: opdsHasCollections() }));
  });

  app.get('/opds/root', requireOpdsAuth, (req, res) => {
    res.type('application/atom+xml; charset=utf-8');
    res.send(renderOpdsRoot(baseUrl(req), { userEntries: buildUserOpdsEntries(req.user?.username), hasCollections: opdsHasCollections() }));
  });

  /* «Новинки» (books.created_at, like /library/recent) with sort / language facets. */
  app.get('/opds/new', requireOpdsAuth, asyncHandler(async (req, res) => {
    const username = req.user?.username || '';
    const page = safePage(req.query.page);
    const limit = 100;
    const sort = OPDS_NEW_SORTS.includes(String(req.query.sort || '')) ? String(req.query.sort) : 'recent';
    const lang = String(req.query.lang || '').trim().slice(0, 16);
    const result = await getOpdsNewBooks(username, { page, pageSize: limit, sort, lang });
    await attachFlibustaAnnotationsFromShards(result.items);
    res.type('application/atom+xml; charset=utf-8');
    res.send(renderOpdsBooksFeed(baseUrl(req), {
      username,
      id: 'new',
      title: t('opds.nav.new'),
      selfPath: req.originalUrl,
      items: result.items,
      paging: opdsPaging(req.originalUrl, result.total, page, limit),
      facets: getOpdsNewFacets(req.originalUrl, username, { sort, lang }),
    }));
  }));

  /* Подборки: the curated lists, found books in list order. */
  app.get('/opds/collections', requireOpdsAuth, (req, res) => {
    const entries = getOpdsCollections(req.user?.username).map((c) => ({
      id: `collection-${c.slug}`,
      title: c.title,
      href: `/opds/collections/${encodeURIComponent(c.slug)}`,
      acquisition: true,
      content: countLabel('book', c.found),
      coverBookId: c.coverBookId,
    }));
    res.type('application/atom+xml; charset=utf-8');
    res.send(renderOpdsSectionFeed(baseUrl(req), { id: 'collections', title: t('opds.nav.collections'), selfPath: '/opds/collections', entries }));
  });

  app.get('/opds/collections/:slug', requireOpdsAuth, asyncHandler(async (req, res) => {
    const page = safePage(req.query.page);
    const limit = 100;
    const result = getOpdsCollectionBooks(String(req.params.slug || ''), req.user?.username, { page, pageSize: limit });
    if (!result) return res.status(404).type('text/plain').send(t('opds.collectionNotFound'));
    await attachFlibustaAnnotationsFromShards(result.items);
    res.type('application/atom+xml; charset=utf-8');
    res.send(renderOpdsBooksFeed(baseUrl(req), {
      username: req.user?.username,
      id: `collection-${req.params.slug}`,
      title: result.title,
      selfPath: req.originalUrl,
      items: result.items,
      paging: opdsPaging(req.originalUrl, result.total, page, limit),
    }));
  }));

  app.get('/opds/user', requireOpdsAuth, (req, res) => {
    const username = req.user?.username;
    if (!username) {
      return res.type('application/atom+xml; charset=utf-8')
        .send(renderOpdsSectionFeed(baseUrl(req), { id: 'user', title: t('opds.user.myLibrary'), selfPath: '/opds/user', entries: [] }));
    }
    const entries = [
      {
        id: 'user-bookmarks',
        title: t('opds.user.bookmarks'),
        href: '/opds/user/bookmarks',
        content: t('opds.user.bookmarksDesc')
      },
      {
        id: 'user-shelves',
        title: t('opds.user.shelves'),
        href: '/opds/user/shelves',
        content: t('opds.user.shelvesDesc')
      },
      {
        id: 'user-smart-shelves',
        title: t('opds.user.smartShelves'),
        href: '/opds/user/smart-shelves',
        content: t('opds.user.smartShelvesDesc')
      },
      {
        id: 'user-fav-authors',
        title: t('opds.user.favoriteAuthors'),
        href: '/opds/user/favorite-authors',
        content: t('opds.user.favoriteAuthorsDesc')
      },
      {
        id: 'user-fav-series',
        title: t('opds.user.favoriteSeries'),
        href: '/opds/user/favorite-series',
        content: t('opds.user.favoriteSeriesDesc')
      },
      {
        id: 'user-want',
        title: t('opds.user.want'),
        href: '/opds/user/want',
        content: t('opds.user.wantDesc')
      },
      {
        id: 'user-following',
        title: t('opds.user.following'),
        href: '/opds/user/following',
        content: t('opds.user.followingDesc')
      },
      {
        id: 'user-recommended',
        title: t('opds.user.recommended'),
        href: '/opds/user/recommended',
        content: t('opds.user.recommendedDesc')
      },
      { id: 'user-continue', title: t('opds.user.continue'), href: '/opds/user/continue', content: t('opds.user.continueDesc') },
      { id: 'user-read', title: t('opds.user.read'), href: '/opds/user/read', content: t('opds.user.readDesc') },
      { id: 'user-rated', title: t('opds.user.rated'), href: '/opds/user/rated', content: t('opds.user.ratedDesc') },
    ];
    res.type('application/atom+xml; charset=utf-8');
    res.send(renderOpdsSectionFeed(baseUrl(req), { id: 'user', title: t('opds.user.myLibrary'), selfPath: '/opds/user', entries }));
  });

  app.get('/opds/user/bookmarks', requireOpdsAuth, asyncHandler(async (req, res) => {
    const username = req.user?.username;
    if (!username) return res.status(401).type('text/plain').send(t('api.auth.unauthorized'));
    const page = safePage(req.query.page);
    const limit = 100;
    const result = getBookmarksPage(username, { sort: 'date', page, pageSize: limit });
    const items = result.items;
    await attachFlibustaAnnotationsFromShards(items);
    res.type('application/atom+xml; charset=utf-8');
    res.send(renderOpdsBooksFeed(baseUrl(req), { username: req.user?.username,
      id: 'user-bookmarks',
      title: t('opds.user.bookmarks'),
      selfPath: req.originalUrl,
      items,
      paging: opdsPaging(req.originalUrl, result.total, page, limit)
    }));
  }));

  app.get('/opds/user/shelves', requireOpdsAuth, asyncHandler(async (req, res) => {
    const username = req.user?.username;
    if (!username) return res.status(401).type('text/plain').send(t('api.auth.unauthorized'));
    const shelves = getUserShelves(username);
    const entries = shelves.map((shelf) => ({
      id: `shelf-${shelf.id}`,
      title: shelf.name,
      href: `/opds/user/shelves/${shelf.id}`,
      content: countLabel('book', shelf.bookCount)
    }));
    for (const shelf of getSharedShelves(username)) {
      entries.push({
        id: `shared-shelf-${shelf.id}`,
        title: `${shelf.name} (${shelf.owner})`,
        href: `/opds/user/shelves/${shelf.id}`,
        content: countLabel('book', shelf.bookCount || 0)
      });
    }
    // Как на сайте и в приложении: умные полки — в том же списке (иначе при одних умных полках лента пустая).
    await warmSmartShelfTotals(username);
    for (const shelf of listSmartShelves(username, { withPreview: true })) {
      entries.push({
        id: `smart-shelf-${shelf.id}`,
        title: shelf.name,
        href: `/opds/user/smart-shelves/${shelf.id}`,
        acquisition: true,
        content: countLabel('book', shelf.bookCount || 0)
      });
    }
    res.type('application/atom+xml; charset=utf-8');
    res.send(renderOpdsSectionFeed(baseUrl(req), { id: 'user-shelves', title: t('opds.user.shelves'), selfPath: '/opds/user/shelves', entries }));
  }));

  app.get('/opds/user/shelves/:id', requireOpdsAuth, asyncHandler(async (req, res) => {
    const username = req.user?.username;
    if (!username) return res.status(401).type('text/plain').send(t('api.auth.unauthorized'));
    const shelfId = Number(req.params.id);
    if (!Number.isFinite(shelfId) || shelfId < 1) return res.status(404).type('text/plain').send(t('shelf.notFound'));
    const shelf = getVisibleShelfById(shelfId, username);
    if (!shelf) return res.status(404).type('text/plain').send(t('shelf.notFound'));
    const page = safePage(req.query.page);
    const limit = 100;
    const total = getVisibleShelfBooksCount(shelf.id, username);
    const items = getVisibleShelfBooks(shelf.id, username, { limit, offset: (page - 1) * limit });
    await attachFlibustaAnnotationsFromShards(items);
    res.type('application/atom+xml; charset=utf-8');
    res.send(renderOpdsBooksFeed(baseUrl(req), { username: req.user?.username,
      id: `user-shelf-${shelf.id}`,
      title: shelf.name,
      selfPath: req.originalUrl,
      items,
      paging: opdsPaging(req.originalUrl, total, page, limit)
    }));
  }));

  app.get('/opds/user/smart-shelves', requireOpdsAuth, asyncHandler(async (req, res) => {
    const username = req.user?.username;
    if (!username) return res.status(401).type('text/plain').send(t('api.auth.unauthorized'));
    await warmSmartShelfTotals(username);
    const entries = listSmartShelves(username, { withPreview: true }).map((shelf) => ({
      id: `smart-shelf-${shelf.id}`,
      title: shelf.name,
      href: `/opds/user/smart-shelves/${shelf.id}`,
      acquisition: true,
      content: countLabel('book', shelf.bookCount || 0)
    }));
    res.type('application/atom+xml; charset=utf-8');
    res.send(renderOpdsSectionFeed(baseUrl(req), { id: 'user-smart-shelves', title: t('opds.user.smartShelves'), selfPath: '/opds/user/smart-shelves', entries }));
  }));

  app.get('/opds/user/smart-shelves/:id', requireOpdsAuth, asyncHandler(async (req, res) => {
    const username = req.user?.username;
    if (!username) return res.status(401).type('text/plain').send(t('api.auth.unauthorized'));
    const shelf = getSmartShelf(req.params.id, username);
    if (!shelf) return res.status(404).type('text/plain').send(t('shelf.notFound'));
    const page = safePage(req.query.page);
    const limit = 100;
    const langs = effectiveContentLangs(username);
    await warmSmartShelfPage(shelf, { page, pageSize: limit, langs });
    const result = getSmartShelfBooks(shelf, { page, pageSize: limit, langs });
    await attachFlibustaAnnotationsFromShards(result.items);
    res.type('application/atom+xml; charset=utf-8');
    res.send(renderOpdsBooksFeed(baseUrl(req), {
      username,
      id: `user-smart-shelf-${shelf.id}`,
      title: shelf.name,
      selfPath: req.originalUrl,
      items: result.items,
      paging: opdsPaging(req.originalUrl, result.total, page, limit),
    }));
  }));

  /* «Хочу прочитать», «Новое у любимых», «Рекомендации»: the same lists as the site (/library/want|following|recommended). */
  const userListFeed = (path, id, titleKey, load) => {
    app.get(path, requireOpdsAuth, asyncHandler(async (req, res) => {
      const username = req.user?.username;
      if (!username) return res.status(401).type('text/plain').send(t('api.auth.unauthorized'));
      const page = safePage(req.query.page);
      const limit = 100;
      const result = await load(username, page, limit);
      await attachFlibustaAnnotationsFromShards(result.items);
      res.type('application/atom+xml; charset=utf-8');
      res.send(renderOpdsBooksFeed(baseUrl(req), {
        username,
        id,
        title: t(titleKey),
        selfPath: req.originalUrl,
        items: result.items,
        paging: opdsPaging(req.originalUrl, result.total, page, limit),
      }));
    }));
  };
  userListFeed('/opds/user/want', 'user-want', 'opds.user.want',
    (username, page, limit) => getLibraryView('want', { username, page, pageSize: limit, sort: 'recent' }, { background: true }));
  userListFeed('/opds/user/following', 'user-following', 'opds.user.following',
    (username, page, limit) => getFollowingNewBooks(username, { background: true, page, pageSize: limit, langs: effectiveContentLangs(username) }));
  userListFeed('/opds/user/recommended', 'user-recommended', 'opds.user.recommended',
    // a cold pool is awaited (≤ 20 s): an OPDS client cannot refresh the empty «подбираем…» answer like the site
    (username, page, limit) => getRecommendedLibraryViewAsync({ username, page, pageSize: limit, langs: effectiveContentLangs(username) }));
  userListFeed('/opds/user/continue', 'user-continue', 'opds.user.continue',
    (username, page, limit) => getOpdsUserList('continue', username, { page, pageSize: limit }));
  userListFeed('/opds/user/read', 'user-read', 'opds.user.read',
    (username, page, limit) => getOpdsUserList('read', username, { page, pageSize: limit }));
  userListFeed('/opds/user/rated', 'user-rated', 'opds.user.rated',
    (username, page, limit) => getOpdsUserList('rated', username, { page, pageSize: limit }));

  app.get('/opds/user/favorite-authors', requireOpdsAuth, (req, res) => {
    const username = req.user?.username;
    if (!username) return res.status(401).type('text/plain').send(t('api.auth.unauthorized'));
    const authors = getFavoriteAuthorsLight(username, 500);
    const entries = authors.map((a) => ({
      id: `fav-author-${a.name}`,
      title: formatAuthorForOpds(a.displayName || a.name),
      href: `/opds/author?author=${encodeURIComponent('=' + a.name)}`,
      content: countLabel('book', authorAliasBookCount(a.name)),
      image: opdsAuthorPortrait(a.name),
    }));
    res.type('application/atom+xml; charset=utf-8');
    res.send(renderOpdsSectionFeed(baseUrl(req), { id: 'user-fav-authors', title: t('opds.user.favoriteAuthors'), selfPath: '/opds/user/favorite-authors', entries }));
  });

  app.get('/opds/user/favorite-series', requireOpdsAuth, asyncHandler(async (req, res) => {
    const username = req.user?.username;
    if (!username) return res.status(401).type('text/plain').send(t('api.auth.unauthorized'));
    const series = getFavoriteSeriesLight(username, 500);
    const entries = series.map((s) => ({
      id: `fav-series-${s.name}`,
      title: s.displayName || s.name,
      href: `/opds/series?series=${encodeURIComponent('=' + s.name)}`,
      content: countLabel('book', seriesCatalogBookCount(s.name)),
      name: s.name,
    }));
    withSeriesCovers(entries);
    res.type('application/atom+xml; charset=utf-8');
    res.send(renderOpdsSectionFeed(baseUrl(req), { id: 'user-fav-series', title: t('opds.user.favoriteSeries'), selfPath: '/opds/user/favorite-series', entries }));
  }));

  app.get('/opds/opensearch', requireOpdsAuth, (req, res) => {
    res.type('application/opensearchdescription+xml; charset=utf-8');
    res.send(renderOpdsOpenSearch(baseUrl(req)));
  });

  app.get('/opds/search', requireOpdsAuth, asyncHandler(async (req, res) => {
    let term = String(req.query.term || req.query.query || req.query.q || req.query.searchTerm || '').trim();
    const type = String(req.query.type || '').trim();
    const genre = String(req.query.genre || '').trim();
    const page = safePage(req.query.page);
    const limit = 100;
    const base = baseUrl(req);

    if (!type) {
      const entries = [
        { id: 'search_author', title: t('opds.searchAuthorsTitle'), href: `/opds/search?type=author&term=${encodeURIComponent(term)}`, content: t('opds.searchAuthorsDesc') },
        { id: 'search_series', title: t('opds.searchSeriesTitle'), href: `/opds/search?type=series&term=${encodeURIComponent(term)}`, content: t('opds.searchSeriesDesc') },
        { id: 'search_title', title: t('opds.searchBooksTitle'), href: `/opds/search?type=title&term=${encodeURIComponent(term)}`, content: t('opds.searchBooksDesc') },
        { id: 'search_genre', title: t('opds.searchInGenreTitle'), href: `/opds/genre?from=search&term=${encodeURIComponent(term)}`, content: t('opds.searchInGenreDesc') }
      ];
      res.type('application/atom+xml; charset=utf-8');
      return res.send(renderOpdsSectionFeed(base, { id: 'search', title: t('opds.nav.search'), selfPath: req.originalUrl, entries }));
    }

    if (type === 'author') {
      let result = opdsSearchAuthors(term, { page, pageSize: limit });

      if (result.total === 0 && term) {
        try {
          const recodedTerm = iconv.encode(term, 'ISO-8859-1').toString();
          if (recodedTerm !== term) {
            const retry = opdsSearchAuthors(recodedTerm, { page, pageSize: limit });
            if (retry.total > 0) { result = retry; term = recodedTerm; }
          }
        } catch {}
      }

      const entries = result.items.map((item) => ({
        id: item.name,
        title: formatAuthorForOpds(item.name),
        href: `/opds/author?author=${encodeURIComponent(`=${item.name}`)}`,
        content: countLabel('book', item.bookCount),
        image: opdsAuthorPortrait(item.name),
      }));
      if (result.total > page * limit) {
        entries.push({ id: 'next_page', title: t('opds.nextPage'), href: `/opds/search?type=author&term=${encodeURIComponent(term)}&page=${page + 1}` });
      }
      res.type('application/atom+xml; charset=utf-8');
      return res.send(renderOpdsSectionFeed(base, { id: 'search', title: t('opds.searchAuthorsTitle'), selfPath: req.originalUrl, entries }));
    }

    if (['series', 'title'].includes(type)) {
      const fieldMap = { series: 'series', title: 'title' };
      /*
       * Для OPDS-поиска по сериям пользователь вводит ИМЯ серии, не автора.
       * Включаем nameOnly=true чтобы пропустить дорогостоящий EXISTS-JOIN
       * через books×authors с LIKE по имени автора — на большой библиотеке
       * это съедало 100%+ CPU на один запрос. type='title' использует
       * другой путь (searchBooks через FTS), флаг там игнорируется.
       */
      const nameOnly = type === 'series';
      let result = await searchCatalogAsync({ query: term, field: fieldMap[type], page, pageSize: limit, sort: type === 'title' ? 'recent' : 'count', genre, nameOnly });

      if (result.total === 0 && term) {
        try {
          const recodedTerm = iconv.encode(term, 'ISO-8859-1').toString();
          if (recodedTerm !== term) {
            const retry = await searchCatalogAsync({ query: recodedTerm, field: fieldMap[type], page, pageSize: limit, sort: type === 'title' ? 'recent' : 'count', genre, nameOnly });
            if (retry.total > 0) { result = retry; term = recodedTerm; }
          }
        } catch {}
      }

      if (type === 'title') {
        const selfUrl = `/opds/search?type=title&term=${encodeURIComponent(term)}${genre ? `&genre=${encodeURIComponent(genre)}` : ''}`;
        await attachFlibustaAnnotationsFromShards(result.items);
        res.type('application/atom+xml; charset=utf-8');
        return res.send(renderOpdsBooksFeed(base, { username: req.user?.username, id: 'search', title: t('opds.nav.search'), selfPath: req.originalUrl, items: result.items, paging: opdsPaging(selfUrl, result.total, page, limit) }));
      }

      const entries = result.items.map((item) => ({
        id: item.name,
        title: tp('book.seriesPrefix', { name: item.displayName || item.name }),
        href: `/opds/series?series=${encodeURIComponent(`=${item.name}`)}${genre ? `&genre=${encodeURIComponent(genre)}` : ''}`,
        content: countLabel('book', item.bookCount),
        name: item.name,
      }));
      withSeriesCovers(entries.filter((e) => e.name));
      if (result.total > page * limit) {
        entries.push({ id: 'next_page', title: t('opds.nextPage'), href: `/opds/search?type=${type}&term=${encodeURIComponent(term)}&genre=${encodeURIComponent(genre)}&page=${page + 1}` });
      }
      res.type('application/atom+xml; charset=utf-8');
      return res.send(renderOpdsSectionFeed(base, { id: 'search', title: t('opds.nav.search'), selfPath: req.originalUrl, entries }));
    }

    res.type('application/atom+xml; charset=utf-8');
    res.send(renderOpdsSectionFeed(base, { id: 'search', title: t('opds.nav.search'), selfPath: req.originalUrl, entries: [] }));
  }));

  app.get('/opds/author', requireOpdsAuth, asyncHandler(async (req, res) => {
    const author = String(req.query.author || '');
    const genre = String(req.query.genre || '');
    const seriesQ = String(req.query.series || '');
    const base = baseUrl(req);

    if (seriesQ) {
      const authorName = author.startsWith('=') ? opdsAuthorKey(author.slice(1)) : '';
      if (authorName) {
        const page = safePage(req.query.page);
        const limit = 100;
        const items = getAuthorSeriesBooksOpds(authorName, seriesQ, genre, { limit, offset: (page - 1) * limit });
        const total = countAuthorSeriesBooksOpds(authorName, seriesQ, genre);
        await attachFlibustaAnnotationsFromShards(items);
        res.type('application/atom+xml; charset=utf-8');
        return res.send(renderOpdsBooksFeed(base, { username: req.user?.username, id: 'search', title: seriesQ, selfPath: req.originalUrl, items, paging: opdsPaging(req.originalUrl, total, page, limit) }));
      }
      const items = getSeriesBooksOpds(seriesQ);
      await attachFlibustaAnnotationsFromShards(items);
      res.type('application/atom+xml; charset=utf-8');
      return res.send(renderOpdsBooksFeed(base, { username: req.user?.username, id: 'search', title: seriesQ, selfPath: req.originalUrl, items }));
    }

    if (author.startsWith('=')) {
      const authorName = opdsAuthorKey(author.slice(1));
      // Series entries first (page 1 only), then the books outside series, 100 per page.
      const page = safePage(req.query.page);
      const limit = 100;
      const navEntries = page > 1 ? [] : getAuthorSeriesGroupsOpds(authorName, genre).map((g) => ({
        id: `series:${g.name}`,
        title: tp('book.seriesPrefix', { name: g.displayName }),
        href: `/opds/author?author=${encodeURIComponent(author)}&series=${encodeURIComponent(g.name)}&genre=${encodeURIComponent(genre)}`,
        content: countLabel('book', g.count),
        name: g.name,
      }));
      withSeriesCovers(navEntries);
      const standalone = getAuthorStandaloneBooksOpds(authorName, genre, { limit, offset: (page - 1) * limit });
      await attachFlibustaAnnotationsFromShards(standalone.items);
      const paging = opdsPaging(req.originalUrl, standalone.total, page, limit);
      res.type('application/atom+xml; charset=utf-8');
      return res.send(renderOpdsBooksFeed(base, { username: req.user?.username,
        id: 'search',
        title: authorName,
        selfPath: req.originalUrl,
        navEntries,
        items: standalone.items,
        paging,
      }));
    }

    const entries = [];
    if (!author && !genre) {
      entries.push({ id: 'select_genre', title: t('opds.selectGenre'), href: `/opds/genre?from=author` });
    }

    await warmOpdsQuery('authors', author, genre); // genre branch groups catalog × links on the query worker
    const items = opdsQuery('authors', author, 0, genre);
    for (const item of items) {
      if (item.isNav) {
        entries.push({ id: item.id, title: item.title, href: `/opds/author?author=${encodeURIComponent(item.prefix)}&genre=${encodeURIComponent(genre)}`, content: countLabel('author', item.count) });
      } else {
        entries.push({ id: item.id, title: formatAuthorForOpds(item.title), href: `/opds/author?author=${encodeURIComponent(`=${item.name}`)}&genre=${encodeURIComponent(genre)}`, content: countLabel('book', item.bookCount), image: opdsAuthorPortrait(item.name) });
      }
    }

    res.type('application/atom+xml; charset=utf-8');
    res.send(renderOpdsSectionFeed(base, { id: 'search', title: t('opds.nav.authors'), selfPath: req.originalUrl, entries }));
  }));

  app.get('/opds/series', requireOpdsAuth, asyncHandler(async (req, res) => {
    const series = String(req.query.series || '');
    const genre = String(req.query.genre || '');
    const base = baseUrl(req);

    if (series.startsWith('=')) {
      const seriesName = series.slice(1);
      const page = safePage(req.query.page);
      const limit = 100;
      const items = getSeriesBooksOpds(seriesName, { limit, offset: (page - 1) * limit, genre });
      const total = countSeriesBooksOpds(seriesName, genre);
      await attachFlibustaAnnotationsFromShards(items);
      res.type('application/atom+xml; charset=utf-8');
      return res.send(renderOpdsBooksFeed(base, { username: req.user?.username, id: 'search', title: seriesName || t('facet.facetSeries'), selfPath: req.originalUrl, items, paging: opdsPaging(req.originalUrl, total, page, limit) }));
    }

    const entries = [];
    if (!series && !genre) {
      entries.push({ id: 'select_genre', title: t('opds.selectGenre'), href: `/opds/genre?from=series` });
    }

    await warmOpdsQuery('series', series, genre); // genre branch groups catalog × links on the query worker
    const items = opdsQuery('series', series, 0, genre);
    for (const item of items) {
      if (item.isNav) {
        entries.push({ id: item.id, title: item.title, href: `/opds/series?series=${encodeURIComponent(item.prefix)}&genre=${encodeURIComponent(genre)}`, content: countLabel('series', item.count) });
      } else {
        entries.push({ id: item.id, title: tp('book.seriesPrefix', { name: item.title }), href: `/opds/series?series=${encodeURIComponent(`=${item.name}`)}&genre=${encodeURIComponent(genre)}`, content: countLabel('book', item.bookCount), name: item.name });
      }
    }
    withSeriesCovers(entries.filter((e) => e.name));

    res.type('application/atom+xml; charset=utf-8');
    res.send(renderOpdsSectionFeed(base, { id: 'search', title: t('opds.nav.series'), selfPath: req.originalUrl, entries }));
  }));

  app.get('/opds/title', requireOpdsAuth, asyncHandler(async (req, res) => {
    const titleQ = String(req.query.title || '');
    const genre = String(req.query.genre || '');
    const base = baseUrl(req);
    await warmOpdsTitleQuery(titleQ, genre); // the title-prefix scan runs on the query worker

    const entries = [];
    if (!titleQ && !genre) {
      entries.push({ id: 'select_genre', title: t('opds.selectGenre'), href: `/opds/genre?from=title` });
    }

    const items = opdsQuery('title', titleQ, 0, genre);
    for (const item of items) {
      if (item.isNav) {
        entries.push({ id: item.id, title: item.title, href: `/opds/title?title=${encodeURIComponent(item.prefix)}&genre=${encodeURIComponent(genre)}`, content: countLabel('title', item.count) });
      } else if (item.isBook) {
        entries.push({ id: item.id, title: item.title, href: `/opds/book?uid=${encodeURIComponent(item.bookId)}`, content: formatAuthorForOpds(item.authors), acquisition: true });
      }
    }

    res.type('application/atom+xml; charset=utf-8');
    res.send(renderOpdsSectionFeed(base, { id: 'search', title: t('opds.nav.books'), selfPath: req.originalUrl, entries }));
  }));

  app.get('/opds/genre', requireOpdsAuth, asyncHandler(async (req, res) => {
    const from = String(req.query.from || 'author');
    const term = String(req.query.term || '');
    const section = String(req.query.section || '');
    const base = baseUrl(req);

    let searchQuery = '';
    if (from === 'search') {
      searchQuery = `&type=title&term=${encodeURIComponent(term)}`;
    }

    const entries = [];
    const allGenres = listGenres({ page: 1, pageSize: 9999, query: '', sort: 'name' }).items;
    const genreBookCount = new Map(allGenres.map(g => [g.name, g.bookCount]));
    const groups = getGenreGroups();

    if (section) {
      const codes = groups[section] || [];
      if (codes.length) {
        const allCodes = codes.join(',');
        entries.push({
          id: 'whole_section',
          title: '[Весь раздел]',
          href: from === 'search'
            ? `/opds/search?type=title&term=${encodeURIComponent(term)}&genre=${encodeURIComponent(allCodes)}`
            : `/opds/${encodeURIComponent(from)}?genre=${encodeURIComponent(allCodes)}`,
        });
      }
      for (const code of codes.slice().sort((a, b) => formatGenreLabel(a).localeCompare(formatGenreLabel(b), 'ru'))) {
        const count = genreBookCount.get(code) || 0;
        if (count > 0) {
          entries.push({
            id: code,
            title: formatGenreLabel(code),
            href: from === 'search'
              ? `/opds/search?type=title&term=${encodeURIComponent(term)}&genre=${encodeURIComponent(code)}`
              : `/opds/${encodeURIComponent(from)}?genre=${encodeURIComponent(code)}`,
            content: countLabel('book', count)
          });
        }
      }
    } else {
      // A book with two genres of one group counts once (summing the genre counts did not).
      const groupTotals = await getGenreGroupBookCountsAsync(groups).catch(() => null);
      for (const [groupName, codes] of Object.entries(groups).sort((a, b) => a[0].localeCompare(b[0], 'ru'))) {
        const total = groupTotals ? (groupTotals.get(groupName) || 0) : codes.reduce((sum, code) => sum + (genreBookCount.get(code) || 0), 0);
        if (total > 0) {
          entries.push({
            id: groupName,
            title: groupName,
            href: `/opds/genre?section=${encodeURIComponent(groupName)}&from=${encodeURIComponent(from)}${searchQuery}`,
            content: countLabel('book', total)
          });
        }
      }
    }

    res.type('application/atom+xml; charset=utf-8');
    res.send(renderOpdsSectionFeed(base, { id: 'search', title: t('opds.nav.genres'), selfPath: req.originalUrl, entries }));
  }));

  app.get('/opds/book', requireOpdsAuth, asyncHandler(async (req, res) => {
    const book = getBookById(String(req.query.uid || ''));
    if (!book) {
      return res.status(404).type('text/plain').send(t('book.notFound'));
    }
    try {
      const cached = getCachedBookDetails(book.id);
      if (cached?.annotationResolved) {
        book.annotation = cached.annotation || '';
      } else if (tryConsumeGuestDetailsBudget(req, book)) {
        const details = await getOrExtractBookDetails(book, { skipCoverAugment: true });
        book.annotation = details?.annotation || '';
      } else {
        book.annotation = cached?.annotation || '';
      }
    } catch (err) {
      console.warn('[OPDS] book detail annotation extraction failed for uid=%s: %s', book.id, err?.message || err);
    }
    res.type('application/atom+xml; charset=utf-8');
    res.send(renderOpdsBookDetail(baseUrl(req), book, { username: req.user?.username }));
  }));
}
