/**
 * JSON API каталога и подсказок поиска (браузерный каталог).
 */
import { catalogBooks, authorEditions, countSuggestedWorks } from './catalog-editions.js';
import { bookEditions } from '../editions.js';
import { ApiErrorCode, apiFail } from '../api-errors.js';
import { queryReaderAnnotations } from '../db.js';
import { PAGE_CACHE_TTL_MS } from '../constants.js';
import { effectiveContentLangs, resolveContentLangFilter, contentLangCacheKey } from '../user-content-langs.js';
import { resolveHideReadUser } from '../hide-read.js';
import { getCachedPageData, getCachedPageDataAsync, getStaleOrSchedule } from '../services/cache.js';
import { safePage } from '../utils/safe-int.js';
import { asyncHandler } from '../utils/async-handler.js';
import {
  getAuthorBooksGroupedCoalesced,
  getAuthorFlibustaSourceId,
  getSourceRoot,
  getBooksByFacetCoalesced,
  getBookById, getBooksByIds,
  getLibraryView,
  getSuggestions,
  listAuthors,
  getAlphaIndex,
  ALPHA_INDEX_MAX_DEPTH,
  listGenres,
  listGenresGrouped,
  listSeries,
  resolveAuthorName,
  resolveSeriesCatalogName,
  searchCatalog,
  warmBrowseTotal,
  warmBrowsePage,
  listSearchGenresAsync,
  searchOverview,
  listSearchGenres,
  parseGenreList,
  parseGenreMode,
  parseHasSeries
} from '../inpx.js';
import {
  readFlibustaAuthorBioHtml,
  readFlibustaAuthorPortraitForAuthorName
} from '../flibusta-sidecar.js';
import { parseEnvTimeoutMs, promiseWithTimeout } from '../utils/async-timeout.js';
import { getGenreGroups, localizeGenreGroupLabel } from '../genre-map.js';
import { getLocale } from '../i18n.js';
import { getRecommendedLibraryView } from '../services/recommendations.js';
import { requireBrowseAuth } from '../middleware/auth.js';
import { t } from '../i18n.js';

const AUTHOR_SIDECAR_MS = parseEnvTimeoutMs('AUTHOR_SIDECAR_TIMEOUT_MS', 2_500);

/**
 * @param {import('express').Application} app
 */
/** `/api/library/:view` lists of one user that a client may read in pages of up to 500. */
const LIBRARY_BIG_PAGE_VIEWS = new Set(['continue', 'read', 'want', 'rated']);

export function registerBrowseApiRoutes(app) {
  app.get('/api/search/suggest', requireBrowseAuth, asyncHandler(async (req, res) => {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return res.json({ books: [], authors: [], series: [] });
    const field = ['books', 'authors', 'series'].includes(String(req.query.field || ''))
      ? String(req.query.field)
      : 'books';
    /* Подсказки на каждый ввод: повтор префикса (backspace, повторный фокус, другой пользователь)
       не должен снова проходить FTS и каталоги авторов/серий. */
    const langs = effectiveContentLangs(req.user?.username);
    const suggestions = await getCachedPageDataAsync(
      `api:search:suggest:${contentLangCacheKey(langs)}:${field}:${q.toLowerCase()}`,
      () => countSuggestedWorks(getSuggestions(q, 5, field, langs), langs),
      PAGE_CACHE_TTL_MS
    );
    res.json({ ...suggestions, books: catalogBooks(req, suggestions.books, { langs, query: q, field: 'books' }) });
  }));

  /** Search section totals (books / authors / series). `routeField` is always null. */
  app.get('/api/search', requireBrowseAuth, (req, res) => {
    const q = String(req.query.q || '').trim();
    if (!q) {
      return res.json({
        query: '',
        books: { total: 0 },
        authors: { total: 0 },
        series: { total: 0 },
        preferredField: null,
        routeField: null
      });
    }
    const username = req.user?.username || '';
    const lang = String(req.query.lang || '').trim();
    const langFilter = resolveContentLangFilter(username, lang);
    const cacheKey = `api:search:overview:${JSON.stringify([q, lang, langFilter.lang, contentLangCacheKey(effectiveContentLangs(username))])}`;
    const result = getCachedPageData(cacheKey, () => searchOverview({ query: q, lang: langFilter.lang, langs: langFilter.langs }), PAGE_CACHE_TTL_MS);
    if (!username) return res.json(result);
    const notesTotal = queryReaderAnnotations(username, { q, limit: 1 }).total || 0;
    res.json({ ...result, notes: { total: notesTotal } });
  });

  /** Genres present in books matching q + filters (excludes genre filter for faceting). */
  app.get('/api/search/genres', requireBrowseAuth, asyncHandler(async (req, res) => {
    const q = String(req.query.q || '').trim();
    const lang = String(req.query.lang || '').trim();
    const format = String(req.query.format || '').trim();
    const year = Number(req.query.year) || 0;
    const minRate = Math.min(5, Math.max(0, Math.floor(Number(req.query.minRate) || 0)));
    const hasSeries = parseHasSeries(req.query.hasSeries);
    const username = req.user?.username || '';
    const langFilter = resolveContentLangFilter(username, lang);
    const cacheKey = `api:search:genres:${q}:${lang}:${contentLangCacheKey(effectiveContentLangs(username))}:${format}:${year}:${minRate}:${hasSeries}`;
    const opts = { query: q, lang: langFilter.lang, langs: langFilter.langs, format, year, minRate, hasSeries };
    const result = await getCachedPageDataAsync(cacheKey, () => listSearchGenresAsync(opts), PAGE_CACHE_TTL_MS);
    res.json(result);
  }));

  app.get('/api/library/:view(recent|continue|read|recommended|want|following|rated)', requireBrowseAuth, (req, res) => {
    const view = String(req.params.view);
    const page = safePage(req.query.page);
    const pageSizeRaw = Number(req.query.pageSize);
    // Personal lists may be asked in big pages (≤ 500): the Android app loads all read / want /
    // reading ids after every sync, and 24 a page was ~85 requests for 2000 read books.
    // Catalog-wide views keep 24; a bigger value there falls back to 24 as before.
    const pageSizeMax = LIBRARY_BIG_PAGE_VIEWS.has(view) ? 500 : 24;
    const pageSize = Number.isFinite(pageSizeRaw) && pageSizeRaw > 0 && pageSizeRaw <= pageSizeMax
      ? Math.floor(pageSizeRaw)
      : 24;
    const type = String(req.query.type || '').trim();
    const requestedSort = String(req.query.sort || '');
    const defaultSort = view === 'recent' ? 'recent' : view === 'recommended' ? 'relevance' : view === 'rated' ? 'rating' : 'title';
    const allowedSorts = view === 'recommended'
      ? ['relevance', 'title', 'rating', 'author', 'series', 'recent']
      : ['recent', 'title', 'author', 'series', 'rating'];
    const sort = allowedSorts.includes(requestedSort) ? requestedSort : defaultSort;
    const order = String(req.query.order || '');
    const genres = parseGenreList(req.query.genre);
    const genre = genres.join(',');
    const genreMode = parseGenreMode(req.query.genreMode);
    const lang = String(req.query.lang || '').trim();
    const format = String(req.query.format || '').trim();
    const year = Number(req.query.year) || 0;
    const minRate = Math.min(5, Math.max(0, Math.floor(Number(req.query.minRate) || 0)));
    const hasSeries = parseHasSeries(req.query.hasSeries);
    const hideReadUser = view === 'recent' ? resolveHideReadUser(req) : '';
    const filterKey = `${genre}:${genreMode}:${lang}:${contentLangCacheKey(effectiveContentLangs(req.user?.username))}:${format}:${year}:${minRate}:${hasSeries ?? ''}:r:${hideReadUser}`;
    const user = req.user || null;
    const canUseSharedCache = view === 'recent';
    const username = user?.username || '';
    const langFilter = resolveContentLangFilter(username, lang);
    const libraryOpts = {
      groupEditions: canUseSharedCache,
      page, pageSize, sort, order, genre, genreMode,
      lang: langFilter.lang, langs: langFilter.langs, format, year, minRate, hasSeries, hideReadUser
    };
    const result = canUseSharedCache
      ? getStaleOrSchedule(
        `library:${view}:grouped:sort:${sort}:${order}:f:${filterKey}:page:${page}:size:${pageSize}`,
        () => getLibraryView(view, libraryOpts),
        PAGE_CACHE_TTL_MS,
        { total: 0, items: [] }
      )
      : view === 'recommended'
        ? getRecommendedLibraryView({
          page, pageSize, username, genre, genreMode,
          lang: langFilter.lang, langs: langFilter.langs, format, year, minRate, hasSeries, sort, order
        })
        : view === 'continue' || view === 'read' || view === 'want' || view === 'following' || view === 'rated'
          ? getStaleOrSchedule(
            `library:${view}:${username}:t:${type}:l:${lang}:${contentLangCacheKey(effectiveContentLangs(username))}:sort:${sort}:${order}:p${page}:s${pageSize}`,
            () => getLibraryView(view, { ...libraryOpts, username, type }),
            PAGE_CACHE_TTL_MS,
            { total: 0, items: [] }
          )
          : getLibraryView(view, { ...libraryOpts, username, type });
    const items = canUseSharedCache ? catalogBooks(req, result.items, { ...libraryOpts, cutoff: result.cutoff, cutoffStamp: result.cutoffStamp }) : result.items;
    const json = { items, total: result.total, page, pageSize };
    if (result.computing) json.computing = true;
    res.json(json);
  });

  app.get('/api/catalog', requireBrowseAuth, asyncHandler(async (req, res) => {
    const query = String(req.query.q || '');
    const field = ['books', 'authors', 'series'].includes(String(req.query.field || '')) ? String(req.query.field) : 'books';
    const isBookField = field === 'books';
    const bookSorts = ['recent', 'title', 'author', 'series', 'rating'];
    const entitySorts = ['name', 'count'];
    const allowedSorts = isBookField ? bookSorts : entitySorts;
    const sort = allowedSorts.includes(String(req.query.sort || '')) ? String(req.query.sort) : (isBookField ? 'title' : 'name');
    const order = String(req.query.order || '');
    const genres = parseGenreList(req.query.genre);
    const genre = genres.join(',');
    const genreMode = parseGenreMode(req.query.genreMode);
    const letter = String(req.query.letter || '').trim().slice(0, 2);
    const lang = String(req.query.lang || '').trim();
    const format = String(req.query.format || '').trim();
    const year = Number(req.query.year) || 0;
    const minRate = Math.min(5, Math.max(0, Math.floor(Number(req.query.minRate) || 0)));
    const hasSeries = parseHasSeries(req.query.hasSeries);
    const page = safePage(req.query.page);
    const pageSize = 24;
    const username = req.user?.username || '';
    const langFilter = resolveContentLangFilter(username, lang);
    const hideReadUser = resolveHideReadUser(req);
    const cacheKey = `api:catalog:v4:${field}:${sort}:${order}:${genre}:${genreMode}:${letter}:${lang}:${contentLangCacheKey(effectiveContentLangs(username))}:${format}:${year}:${minRate}:${hasSeries}:${query}:p${page}:s${pageSize}:r:${hideReadUser}`;
    if (isBookField) {
      await warmBrowseTotal({ groupEditions: true, query, genre, genreMode, letter, lang: langFilter.lang, langs: langFilter.langs, format, year, minRate, hasSeries, hideReadUser });
      if ((page - 1) * pageSize >= 2400 || query.trim()) {
        await warmBrowsePage({ groupEditions: true, query, genre, genreMode, letter, lang: langFilter.lang, langs: langFilter.langs, format, year, minRate, hasSeries, hideReadUser, sort, order, page, pageSize });
      }
    }
    const result = getCachedPageData(
      cacheKey,
      () => searchCatalog({
        groupEditions: true,
        query, page, pageSize, field, sort, order, genre, genreMode, letter,
        lang: langFilter.lang, langs: langFilter.langs, format, year, minRate, hasSeries, hideReadUser
      }),
      PAGE_CACHE_TTL_MS
    );
    const items = isBookField ? catalogBooks(req, result.items, { ...langFilter, genre, genreMode, format, year, minRate, hasSeries, hideReadUser, query, field }) : result.items;
    const payload = { items, total: result.total, page, pageSize, field: result.field };
    if (result.searchHints) payload.searchHints = result.searchHints;
    res.json(payload);
  }));

  /* Alphabet index (web /authors?idx= and the Android catalog): `prefix` '' → first letters with counts; a longer one →
     its next-letter groups, plus `items` (name, displayName, bookCount) once the group holds ≤ 60 names (groups stay
     above a list of more than 8, so the prefix can be narrowed up to a whole surname). */
  app.get('/api/browse/index', requireBrowseAuth, asyncHandler(async (req, res) => {
    const kind = req.query.kind === 'series' ? 'series' : 'authors';
    const prefix = String(req.query.prefix || '').slice(0, ALPHA_INDEX_MAX_DEPTH);
    res.json(await getAlphaIndex(kind, prefix, { langs: effectiveContentLangs(req.user?.username) }));
  }));

  app.get('/api/browse/authors', requireBrowseAuth, (req, res) => {
    const page = safePage(req.query.page);
    const pageSize = 50;
    const sort = ['name', 'count'].includes(String(req.query.sort || '')) ? String(req.query.sort) : 'count';
    const query = String(req.query.q || '');
    const letter = String(req.query.letter || '').trim().slice(0, 2);
    /* Без фильтра listAuthors — скан 180k авторов с коррелированным подзапросом алиасов (~1 с); кэш как у HTML /authors. */
    const langs = effectiveContentLangs(req.user?.username);
    const result = getCachedPageData(
      `api:browse:authors:${contentLangCacheKey(langs)}:${page}:${sort}:${letter}:${query}`,
      () => listAuthors({ query, page, pageSize, sort, order: '', letter, langs }),
      PAGE_CACHE_TTL_MS
    );
    res.json({ ...result, page, pageSize });
  });

  app.get('/api/browse/series', requireBrowseAuth, (req, res) => {
    const page = safePage(req.query.page);
    const pageSize = 50;
    const sort = ['name', 'count'].includes(String(req.query.sort || '')) ? String(req.query.sort) : 'count';
    const query = String(req.query.q || '');
    const letter = String(req.query.letter || '').trim().slice(0, 2);
    const langs = effectiveContentLangs(req.user?.username);
    const result = getCachedPageData(
      `api:browse:series:${contentLangCacheKey(langs)}:${page}:${sort}:${letter}:${query}`,
      () => listSeries({ query, page, pageSize, sort, order: '', letter, langs }),
      PAGE_CACHE_TTL_MS
    );
    res.json({ ...result, page, pageSize });
  });

  app.get('/api/browse/genres', requireBrowseAuth, (req, res) => {
    const sort = ['name', 'count'].includes(String(req.query.sort || '')) ? String(req.query.sort) : 'count';
    const genreLangs = effectiveContentLangs(req.user?.username);
    const allGenres = genreLangs.length
      ? getCachedPageData(
        `api:browse:genres:${contentLangCacheKey(genreLangs)}:${sort}`,
        () => listGenres({ query: '', page: 1, pageSize: 10000, sort, langs: genreLangs }).items,
        PAGE_CACHE_TTL_MS
      )
      : listGenresGrouped({ sort });
    const groups = getGenreGroups();
    const grouped = [];
    const entries = sort === 'name'
      ? Object.entries(groups).sort((a, b) => a[0].localeCompare(b[0], getLocale()))
      : Object.entries(groups);
    for (const [groupName, codes] of entries) {
      const codesSet = new Set(codes);
      const items = allGenres.filter((g) => codesSet.has(g.name));
      if (items.length) grouped.push({ groupName, groupNameEn: localizeGenreGroupLabel(groupName, 'en'), items });
    }
    const allGrouped = new Set(Object.values(groups).flat());
    const uncategorized = allGenres.filter((g) => !allGrouped.has(g.name));
    if (uncategorized.length) grouped.push({ groupName: t('genre.other'), groupNameEn: 'Other', items: uncategorized });
    // groups — иерархия [{ groupName, items }], как genreGroups в HTML /genres
    // (не сырой map из getGenreGroups — его Android-клиент не умеет рендерить)
    res.json({ total: allGenres.length, items: allGenres, groups: grouped, page: 1, pageSize: allGenres.length });
  });

  app.get('/api/browse/authors/:value/grouped', requireBrowseAuth, async (req, res, next) => {
    try {
      let value = String(req.params.value || '').trim();
      const resolved = resolveAuthorName(value);
      if (resolved) value = resolved;
      const sort = ['recent', 'title', 'author', 'series', 'count', 'rating'].includes(String(req.query.sort || ''))
        ? String(req.query.sort)
        : 'title';
      const order = String(req.query.order || '');
      const flibSourceId = getAuthorFlibustaSourceId(value);
      const facetRoot = flibSourceId != null ? getSourceRoot(flibSourceId) : '';
      const [cachedAuthor, bioHtml, portrait] = await Promise.all([
        getAuthorBooksGroupedCoalesced(value, sort, order, {
          page: 1, pageSize: 48, langs: effectiveContentLangs(req.user?.username), hideReadUser: resolveHideReadUser(req)
        }),
        flibSourceId != null
          ? promiseWithTimeout(
            readFlibustaAuthorBioHtml(value, facetRoot, flibSourceId),
            AUTHOR_SIDECAR_MS,
            'author bio'
          ).catch(() => '')
          : Promise.resolve(''),
        flibSourceId != null
          ? promiseWithTimeout(
            readFlibustaAuthorPortraitForAuthorName(value, facetRoot),
            AUTHOR_SIDECAR_MS,
            'author portrait'
          ).catch(() => null)
          : Promise.resolve(null),
      ]);
      /* Always include books[] per series — Android/list UI groups titles under series (Flibusta-style).
         lean=1 keeps summaries only (name/displayName/bookCount) for lightweight callers. */
      const lean = String(req.query.lean || '') === '1';
      const grouped = authorEditions(req, cachedAuthor, { hideReadUser: resolveHideReadUser(req) }, lean);
      res.json({
        series: (grouped.series || []).map((s) => ({
          name: s.name,
          displayName: s.displayName || s.name,
          bookCount: s.bookCount,
          authorSeries: s.authorSeries !== false,
          ...(lean ? {} : { books: Array.isArray(s.books) ? s.books : [] })
        })),
        standaloneBooks: grouped.standaloneBooks,
        total: grouped.total,
        bioHtml: bioHtml || '',
        hasPortrait: !!(portrait?.data?.length),
        authorName: value,
      });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/facet-books', requireBrowseAuth, async (req, res, next) => {
    try {
      const facet = String(req.query.facet || '').trim();
      const value = String(req.query.value ?? '').trim();
      const sort = String(req.query.sort || (facet === 'series' ? 'series' : 'title')).trim();
      const order = String(req.query.order || '');
      const page = safePage(req.query.page);
      const pageSize = 24;
      const lang = String(req.query.lang || '').trim();
      const format = String(req.query.format || '').trim();
      const year = Number(req.query.year) || 0;
      const minRate = Math.min(5, Math.max(0, Math.floor(Number(req.query.minRate) || 0)));
      const hasSeries = parseHasSeries(req.query.hasSeries);
      const genre = parseGenreList(req.query.genre).join(',');
      const allowed = new Set(['authors', 'series', 'genres', 'languages']);
      if (!allowed.has(facet) || !value) {
        return apiFail(res, 400, ApiErrorCode.FACET_INVALID, t('api.facet.invalid'), { items: [], total: 0, page, pageSize });
      }
      let author = facet === 'series' ? String(req.query.author || '').trim() : '';
      if (author) {
        const canonical = resolveAuthorName(author);
        author = canonical ?? author.toLowerCase();
      }
      const resolvedValue = facet === 'series'
        ? resolveSeriesCatalogName(value)
        : facet === 'authors'
          ? (resolveAuthorName(value) || value)
          : value;
      const langFilter = resolveContentLangFilter(req.user?.username, lang);
      const result = await getBooksByFacetCoalesced({
        groupEditions: req.query.editions !== 'all',
        facet, value: resolvedValue, page, pageSize, sort, order, author,
        lang: langFilter.lang, langs: langFilter.langs, format, year, minRate, hasSeries, genre,
        hideReadUser: resolveHideReadUser(req)
      });
      const items = req.query.editions === 'all' ? result.items : catalogBooks(req, result.items, {
        ...langFilter, facet, value: resolvedValue, author, format, year, minRate, hasSeries, genre, hideReadUser: resolveHideReadUser(req)
      });
      res.json({ items, total: result.total, page, pageSize });
    } catch (error) {
      next(error);
    }
  });

  /** Метаданные книги для мобильного клиента (серия, автор, ext). */
  app.get('/api/books/:id/meta', requireBrowseAuth, (req, res) => {
    const book = getBookById(req.params.id);
    if (!book) {
      return apiFail(res, 404, ApiErrorCode.BOOK_NOT_FOUND, t('book.notFound'));
    }
    const metadata = (book) => ({
      id: book.id,
      title: book.title,
      authors: book.authors,
      authorsList: book.authorsList,
      genres: book.genres,
      genresDisplayList: book.genresDisplayList,
      genresDisplayListEn: book.genresDisplayListEn,
      series: book.series || '',
      seriesNo: book.seriesNo || '',
      seriesList: book.seriesList || [],
      ext: book.ext,
      lang: book.lang,
      date: book.date,
      libRate: book.libRate,
      size: book.size,
      downloadFormats: book.downloadFormats || [],
      // additive, only once the cover has been seen: dominant color + 8×12 blurred placeholder
      ...(book.coverColor ? { coverColor: book.coverColor } : {}),
      ...(book.coverLqip ? { coverLqip: book.coverLqip } : {}),
    });
    const choices = bookEditions(book.id);
    const books = choices.length ? getBooksByIds(choices.map(item => item.id)) : null;
    res.json({
      ...metadata(book),
      ...(books ? { editions: choices.map(item => books.get(item.id)).filter(Boolean).map(metadata) } : {}),
    });
  });
}
