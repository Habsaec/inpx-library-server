import { groupReadBooks } from '../read-groups.js';
import { readGroupRows } from '../inpx-library-views.js';
import { config } from '../config.js';
import { catalogBooks, authorEditions } from './catalog-editions.js';
import { t, tp, getLocale } from '../i18n.js';
import { ApiErrorCode, apiFail } from '../api-errors.js';
import { requireApiAuth, requireBrowseAuth, requireBrowseOrOpds, requireWebAuth, requireAdminWeb } from '../middleware/auth.js';
import { renderWithCspNoncePlaceholder, injectCspNonce } from '../middleware/security-headers.js';
import { getCachedPageData, getStaleOrSchedule, getStaleOrScheduleAsync, clearPageDataCache, invalidateUserPageCaches } from '../services/cache.js';
import { asyncHandler } from '../utils/async-handler.js';
import { logSystemEvent } from '../services/system-events.js';
import { getRecommendedLibraryView, getHomeRecommendations, buildSimilarBooks, listRecommendedSectionGenres } from '../services/recommendations.js';
import { bookPagePath, apiBookPath } from '../utils/book-ref.js';
import { safePage } from '../utils/safe-int.js';
import {
  DETAILS_CACHE_MAX,
  HOME_SECTIONS_CACHE_TTL_MS,
  PAGE_CACHE_TTL_MS
} from '../constants.js';
import {
  getUserShelves, getShelfById, getShelfBooks, setShelfOnHome, getSetting, getReadBookIdSet, getFullyReadSeriesNames, getUserStats,
  getAllReaderBookmarksPage, queryReaderAnnotations, getReaderAnnotationFacets,
  getUserByUsername, resolveTelegramRuntimeConfig, isTelegramBotAllowedForUser,
  getBookRating
} from '../db.js';
import { parseNotesFilter } from '../services/reader-notes.js';
import { isListBrowseView, resolveAuthorFacetView, resolveFacetBookLayout } from '../browse-view-prefs.js';
import { effectiveContentLangs, resolveContentLangFilter, contentLangCacheKey, listEnabledContentLangs } from '../user-content-langs.js';
import { resolveHideReadUser } from '../hide-read.js';
import {
  getBookById,
  getBooksByIds,
  getBookDuplicateCandidates,
  getAuthorBooksGroupedCoalesced,
  getAuthorFlibustaSourceId,
  getBooksByFacetCoalesced,
  getLibraryRoot,
  getFacetSummary,
  getFavoriteAuthors,
  getFavoriteSeries,
  getFavoriteAuthorsLight,
  getFavoriteSeriesLight,
  getIndexStatus,
  getBookmarksPage,
  getReadBooksPage,
  getLibrarySections,
  getLibraryView,
  updateBookMetadata,
  isBookmarked,
  isBookRead,
  isWantToRead,
  markFollowingSeen,
  getFollowingNewCount,
  getFollowingNewBooks,
  getSeriesReadingProgress, getSeriesInfo, saveSeriesDescription, getSeriesCatalogDisplayName, getInProgressBookMap, getBookInProgressPercent,
  getSeriesReadCounts,
  isSeriesFullyRead,
  isFavoriteAuthor,
  isNotRecommendedAuthor,
  isFavoriteSeries,
  listAuthors,
  listGenresForLocale,
  listAuthorsByGenre,
  listSeriesByGenre,
  listAuthorsByLanguage,
  listSeriesByLanguage,
  listLanguages,
  listSeries,
  resolveAuthorName,
  resolveSeriesCatalogName,
  recordReadingHistory,
  searchCatalog,
  warmBrowseTotal,
  warmBrowsePage,
  getAlphaIndex,
  ALPHA_INDEX_MAX_DEPTH,
  listEntitiesByGenreAsync,
  listEntitiesByLanguageAsync,
  searchOverview,
  getSourceRoot,
  effectiveSourceFlibustaForBook,
  splitAuthorValues,
  listGenresGrouped,
  listSearchGenres,
  hasContinueBooks,
  listRecentSectionGenres
} from '../inpx.js';
import { getDistinctFormats, parseGenreList, parseGenreMode, parseHasSeries } from '../inpx.js';
import { listSmartShelves, getSmartShelfFirstPage, warmSmartShelfTotals } from '../smart-shelves.js';
import { getOrExtractBookDetails, getStoredBookDetailsCover, bookUsesSevenZipArchive, getBookPublishInfo } from '../fb2.js';
import { annotationBbCodeToHtml } from '../html-sanitize.js';
import { listPinnedCollections, getCollectionBooks } from '../collections.js';
import { parseEnvTimeoutMs, promiseWithTimeout } from '../utils/async-timeout.js';
import {
  readFlibustaCover,
  listFlibustaIllustrationsForBook,
  readFlibustaIllustrationForBook,
  readFlibustaAuthorPortraitForAuthorName,
  readFlibustaBookReviewHtml,
  readFlibustaAuthorBioHtml
} from '../flibusta-sidecar.js';
import { formatAuthorLabel, localizeGenreLabel, formatLanguageLabel, getGenreGroup } from '../genre-map.js';
import { clearCardHtmlCache } from '../templates/shared.js';
import { getUserHomeLayout, setUserHomeLayout, isHomeSectionVisible, orderShelves, homeShelfKey, reorderShelfGroup } from '../home-layout.js';

import { detailsCache, getDetails, getDetailsFull, clearBookDetailsCache, bookFlibustaSidecarEffective, resolveBestCoverDetails, COVER_RESOLVE_MS, registerBookMediaRoutes, tryConsumeGuestDetailsBudget } from './library/book-media.js';
import { registerLibraryPersonalRoutes } from './library/personal.js';

// --- Library routes ---
// "First Last" display names (home quotes) vs "Last First Middle" in the index.
const looseAuthorNameCache = new Map();

function resolveAuthorNameLoose(name) {
  const key = name.toLowerCase();
  if (looseAuthorNameCache.has(key)) return looseAuthorNameCache.get(key);
  const found = listAuthors({ query: name, page: 1, pageSize: 1, sort: 'count' }).items[0]?.name || null;
  // Misses are not cached: the author may appear once indexing finishes.
  if (!found) return null;
  if (looseAuthorNameCache.size >= 500) looseAuthorNameCache.clear();
  looseAuthorNameCache.set(key, found);
  return found;
}

// --- Book details cache ---


function getHomeNewestDisplayCount() {
  const stored = String(getSetting('home_newest_count') || '').trim();
  if (stored) {
    const parsed = Number(stored);
    if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 200) {
      return Math.trunc(parsed);
    }
  }
  return config.homeNewestCount;
}

const HOME_SHELVES_MAX = 8;

/**
 * Все полки (обычные и умные) без книг, в порядке пользователя (`homeLayout.shelfOrder`;
 * без него — обычные, затем умные, по имени). Главная берёт из них закреплённые.
 */
export function listShelfRefs(username) {
  const refs = [
    ...getUserShelves(username).map((s) => ({ id: s.id, kind: 'shelf', title: s.name, onHome: s.onHome, shelf: s })),
    ...listSmartShelves(username).map((s) => ({ id: s.id, kind: 'smart', title: s.name, onHome: s.onHome, shelf: s }))
  ];
  return orderShelves(refs, getUserHomeLayout(username).shelfOrder);
}

/**
 * Полки, закреплённые пользователем на главной; пустые не показываем. `collections` — добавить
 * закреплённые подборки (kind `collection`, есть `slug`, блок главной `collections`) после полок: старые сборки приложения
 * считают всё, что не `smart`, обычной полкой по id, поэтому `/api/home/shelves` отдаёт их только
 * по `?collections=1`.
 */
export function getPinnedHomeShelves(username, limit, { collections = false } = {}) {
  const result = [];
  const contentLangs = effectiveContentLangs(username);
  for (const ref of listShelfRefs(username)) {
    if (!ref.onHome) continue;
    if (result.length >= HOME_SHELVES_MAX) break;
    let items = [];
    try {
      items = ref.kind === 'smart'
        ? getSmartShelfFirstPage(ref.shelf, { pageSize: limit, langs: contentLangs }).items.map((book) => ({ ...book }))
        : getShelfBooks(ref.id, username).slice(0, limit);
    } catch { /* битый фильтр не должен ломать главную */ }
    if (!items.length) continue;
    result.push({ id: ref.id, kind: ref.kind, title: ref.title, href: ref.kind === 'smart' ? ref.shelf.catalogUrl : `/shelves/${ref.id}`, items });
  }
  return collections ? result.concat(getPinnedHomeCollections(username, limit)) : result;
}

/** Подборки, закреплённые пользователем (свой блок главной `collections`); пустые не показываем. */
export function getPinnedHomeCollections(username, limit) {
  const result = [];
  for (const pinned of listPinnedCollections(username)) {
    if (result.length >= HOME_SHELVES_MAX) break;
    let items = [];
    try { items = getCollectionBooks(pinned.id, limit); } catch { /* optional */ }
    if (!items.length) continue;
    result.push({ id: pinned.id, kind: 'collection', slug: pinned.slug, title: pinned.title, href: `/collections/${encodeURIComponent(pinned.slug)}`, items });
  }
  return result;
}

/** `?lang=` on author / series / genre pages, narrowed by the profile languages. */
function facetLangState(username, rawLang) {
  const requested = String(rawLang || '').trim().toLowerCase();
  const lang = /^[a-z]{2,8}$/.test(requested) ? requested : '';
  const contentLangs = effectiveContentLangs(username);
  const enabled = listEnabledContentLangs();
  const filter = resolveContentLangFilter(username, lang);
  return {
    lang,
    options: contentLangs.length ? enabled.filter((code) => contentLangs.includes(code)) : enabled,
    filter,
    list: filter.lang ? [filter.lang] : filter.langs
  };
}

// --- Exported accessors for other modules ---

export { detailsCache, getDetails, getDetailsFull, clearBookDetailsCache, bookFlibustaSidecarEffective, resolveBestCoverDetails };


// --- Route registration ---

export function registerLibraryRoutes(app, deps) {
  const {
    getCachedStats,
    broadcastSettingsChanged = null,
    templates: {
      renderHome, renderCatalog, renderLibraryView, renderBrowsePage,
      renderFacetBooks, renderAuthorFacetPage, renderAuthorOutsideSeriesPage,
      renderBook, renderFavorites, renderShelves, renderShelfDetail, renderReader,
      renderMyLibrary, renderReaderBookmarksPage, renderReaderNotesPage
    }
  } = deps;

  // --- Home ---
  app.get('/', requireBrowseAuth, asyncHandler(async (req, res) => {
    const stats = getCachedStats();
    const user = req.user || null;
    const username = user?.username || '';
    const indexStatus = getIndexStatus();
    const contentLangs = effectiveContentLangs(username);
    const sections = getStaleOrSchedule(
      `home:sections:langs:${contentLangCacheKey(contentLangs)}`,
      () => getLibrarySections({ langs: contentLangs }),
      HOME_SECTIONS_CACHE_TTL_MS,
      { newest: [], titles: [], authors: [], series: [], genres: [], languages: [] }
    );
    // Случайная выборка из пула — каждый рендер показывает разные книги
    const DISPLAY_COUNT = getHomeNewestDisplayCount();
    let displayNewest = sections.newest;
    // Profile languages first: filtering after the random pick left such users with fewer books than the shelf holds.
    if (contentLangs.length) {
      const allowed = new Set(contentLangs);
      displayNewest = displayNewest.filter((book) => allowed.has(String(book?.lang || '').trim().toLowerCase()));
    }
    const seen = new Set();
    displayNewest = displayNewest.filter(book => !seen.has(book.workKey) && seen.add(book.workKey));
    if (displayNewest.length > DISPLAY_COUNT) {
      const shuffled = displayNewest.slice();
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
      displayNewest = shuffled.slice(0, DISPLAY_COUNT);
    }
    const displaySections = { ...sections, newest: catalogBooks(req, displayNewest, { cutoff: sections.cutoff, cutoffStamp: sections.cutoffStamp, langs: contentLangs }) };
    const hasContinueData = username ? hasContinueBooks(username) : false;
    const readBookIds = username ? getReadBookIdSet(username) : null;
    const listView = isListBrowseView({ username, queryView: req.query.view, scope: 'home' });
    const canUseAnonymousHomeHtmlCache = !user && !listView && !indexStatus?.active && !indexStatus?.error;
    const csrfToken = req.csrfToken || '';
    const homeSubtitle = getSetting('home_subtitle') || '';
    // Profile «Главная страница»: hidden blocks are not even computed.
    const homeLayout = username ? getUserHomeLayout(username) : null;
    const homeShown = (id) => !homeLayout || isHomeSectionVisible(homeLayout, id);
    let continueHero = null;
    if (username && hasContinueData && homeShown('continue')) {
      try {
        const continueData = getLibraryView('continue', { username, page: 1, pageSize: 1 });
        if (continueData?.items?.[0]) {
          continueHero = { book: continueData.items[0], total: Number(continueData.total) || 1 };
        }
      } catch (err) {
        console.warn('[home] continue hero failed:', err.message);
      }
    }
    // totals of the pinned smart shelves are counted on the query worker, not here
    if (username && homeShown('shelves')) await warmSmartShelfTotals(username, { home: true, pageSize: DISPLAY_COUNT });
    const homeShelves = username && homeShown('shelves') ? getPinnedHomeShelves(username, DISPLAY_COUNT) : [];
    const homeCollections = username && homeShown('collections') ? getPinnedHomeCollections(username, DISPLAY_COUNT) : [];
    let followingShelf = null;
    // «Новое у любимых» (web only; /api/home/shelves keeps its two kinds).
    if (username && homeShown('following')) {
      try {
        const following = getCachedPageData(
          `library:following:${username}:home:${contentLangCacheKey(contentLangs)}:${DISPLAY_COUNT}`,
          () => getFollowingNewBooks(username, { page: 1, pageSize: DISPLAY_COUNT, langs: contentLangs.length ? contentLangs : null }),
          PAGE_CACHE_TTL_MS
        );
        if (following.items.length) {
          followingShelf = { id: 'following', kind: 'following', title: t('home.followingShelf'), href: '/library/following', items: following.items };
        }
      } catch (err) {
        console.warn('[home] following shelf failed:', err.message);
      }
    }
    const html = canUseAnonymousHomeHtmlCache
      ? injectCspNonce(getCachedPageData(
        `page:home:anon:${getLocale()}`,
        () => renderWithCspNoncePlaceholder(() => renderHome({ user, stats, indexStatus, sections: displaySections, homeSubtitle, csrfToken: '', hasContinueData: false, continueHero: null, listView: false })),
        1000 * 60 * 2
      ))
      : renderHome({ user, stats, indexStatus, sections: displaySections, homeSubtitle, csrfToken, hasContinueData, continueHero, readBookIds, listView, homeShelves, homeCollections, followingShelf, homeLayout });
    res.send(html);
    // Фоновый прогрев per-user кэшей для последующих переходов
    if (username) {
      setImmediate(() => { try { getReadBookIdSet(username); } catch { } });
    }
  }));

  app.get('/api/home/shelves', requireApiAuth, asyncHandler(async (req, res) => {
    await warmSmartShelfTotals(req.user.username, { home: true, pageSize: getHomeNewestDisplayCount() });
    res.json({ items: getPinnedHomeShelves(req.user.username, getHomeNewestDisplayCount(), { collections: req.query.collections === '1' }) });
  }));

  // --- Catalog search ---
  app.get('/catalog', requireBrowseAuth, asyncHandler(async (req, res) => {
    const query = String(req.query.q || '');
    const genres = parseGenreList(req.query.genre);
    const genre = genres.join(',');
    const genreMode = parseGenreMode(req.query.genreMode);
    const letter = String(req.query.letter || '').trim().slice(0, 2);
    const lang = String(req.query.lang || '').trim();
    const format = String(req.query.format || '').trim();
    const year = Number(req.query.year) || 0;
    const minRate = Math.min(5, Math.max(0, Math.floor(Number(req.query.minRate) || 0)));
    const hasSeries = parseHasSeries(req.query.hasSeries);
    const fieldRaw = String(req.query.field || '').trim();
    const hasExplicitField = ['books', 'authors', 'series'].includes(fieldRaw);
    const stats = getCachedStats();
    const user = req.user || null;
    const readBookIds = user ? getReadBookIdSet(user.username) : null;

    // Enter / free-text search → books immediately (authors & series via chips).
    const field = hasExplicitField ? fieldRaw : 'books';
    const isBookField = field === 'books';
    const bookSorts = ['recent', 'title', 'author', 'series', 'rating'];
    const entitySorts = ['name', 'count'];
    const allowedSorts = isBookField ? bookSorts : entitySorts;
    const requestedSort = String(req.query.sort || '');
    const entityDefault = String(query || '').trim() ? 'count' : 'name';
    const sort = allowedSorts.includes(requestedSort) ? requestedSort : (isBookField ? 'title' : entityDefault);
    const order = String(req.query.order || '');
    const page = safePage(req.query.page);
    const pageSize = 24;
    const username = user?.username || '';
    const contentLangs = effectiveContentLangs(username);
    const langFilter = resolveContentLangFilter(username, lang);
    const hideReadUser = resolveHideReadUser(req);
    const cacheKey = `catalog:v5:${field}:${sort}:${order}:${genre}:${genreMode}:${letter}:${lang}:${contentLangCacheKey(contentLangs)}:${format}:${year}:${minRate}:${hasSeries}:${query}:p${page}:r:${hideReadUser}`;
    // the filtered total is counted on the query worker, not on the event loop
    if (isBookField) {
      await warmBrowseTotal({ groupEditions: true, query, genre, genreMode, letter, lang: langFilter.lang, langs: langFilter.langs, format, year, minRate, hasSeries, hideReadUser });
      if ((page - 1) * pageSize >= 2400 || query.trim()) {
        await warmBrowsePage({ groupEditions: true, query, genre, genreMode, letter, lang: langFilter.lang, langs: langFilter.langs, format, year, minRate, hasSeries, hideReadUser, sort, order, page, pageSize });
      }
    }
    const cachedCatalog = getCachedPageData(cacheKey, () => searchCatalog({
      groupEditions: true,
      query, field, page, pageSize, sort, order, genre, genreMode, letter,
      lang: langFilter.lang, langs: langFilter.langs, format, year, minRate, hasSeries, hideReadUser
    }));
    const result = isBookField ? { ...cachedCatalog, items: catalogBooks(req, cachedCatalog.items, { ...langFilter, genre, genreMode, format, year, minRate, hasSeries, hideReadUser, query, field }) } : cachedCatalog;
    const allLangs = listEnabledContentLangs();
    const langs = contentLangs.length
      ? allLangs.filter((code) => contentLangs.includes(String(code).toLowerCase()))
      : allLangs;
    const formats = getDistinctFormats();
    const allGenreOptions = getCachedPageData('catalog:genre-options', () => listGenresGrouped({ sort: 'name' }), PAGE_CACHE_TTL_MS);
    // Faceted genres: when search/filters active, only genres present in matching books.
    const hasGenreScope = Boolean(
      query.trim()
      || lang
      || contentLangs.length
      || format
      || year
      || minRate >= 1
      || hasSeries === 0
      || hasSeries === 1
    );
    let genreOptions = allGenreOptions;
    let genreOptionsLazy = false;
    if (isBookField && hasGenreScope) {
      const byName = new Map(allGenreOptions.map((g) => [g.name, g]));
      const allowed = new Set(allGenreOptions.map((g) => g.name));
      let items = [];
      const resultTotal = Math.max(0, Math.floor(Number(result.total) || 0));
      /*
       * Free-text search: load scoped genres lazily in the browser so «Книги»
       * HTML is not blocked by a second MATCH + GROUP BY.
       * Small result sets still resolve inline from the page items.
       */
      if (
        query.trim()
        && resultTotal > 0
        && resultTotal <= pageSize
        && Array.isArray(result.items)
        && result.items.length
      ) {
        const seen = new Set();
        for (const book of result.items) {
          const genreNames = Array.isArray(book.genresList) && book.genresList.length
            ? book.genresList
            : String(book.genres || '').split(/[:;,]/).map((s) => s.trim()).filter(Boolean);
          for (const name of genreNames) {
            if (!name || seen.has(name) || !allowed.has(name)) continue;
            seen.add(name);
            const fromAll = byName.get(name);
            items.push({
              name,
              displayName: fromAll?.displayName || name
            });
          }
        }
      } else if (query.trim()) {
        genreOptionsLazy = true;
        items = [];
      } else if (format || year || minRate >= 1 || hasSeries === 0 || hasSeries === 1) {
        // a GROUP BY over every matching book: the browser asks /api/search/genres, which runs on the query worker
        genreOptionsLazy = true;
        items = [];
      } else {
        // language-only scope (profile languages): per-language genre counters, a few ms
        const scoped = getCachedPageData(
          `catalog:search-genres:${query.trim()}:${lang}:${contentLangCacheKey(contentLangs)}:${format}:${year}:${minRate}:${hasSeries}`,
          () => listSearchGenres({
            query: query.trim(), lang: langFilter.lang, langs: langFilter.langs, format, year, minRate, hasSeries
          }),
          PAGE_CACHE_TTL_MS
        );
        items = (scoped.items || []).filter((g) => g?.name && allowed.has(g.name));
      }
      for (const selected of genres) {
        if (!items.some((g) => g.name === selected)) {
          const fromAll = byName.get(selected);
          items = [{
            name: selected,
            displayName: fromAll?.displayName || selected
          }, ...items];
        }
      }
      if (items.length) genreOptions = items;
      else if (genreOptionsLazy) genreOptions = [];
    }
    const baseSearchNav = query.trim()
      ? getCachedPageData(
        `catalog:search-nav:${JSON.stringify([query.trim(), lang, langFilter.lang, contentLangCacheKey(contentLangs)])}`,
        () => {
          const overview = searchOverview({
            query: query.trim(),
            lang: langFilter.lang,
            langs: langFilter.langs,
            ...(field === 'books'
              ? { booksTotal: result.total, booksCapped: Boolean(result.capped) }
              : {})
          });
          return {
            books: overview.books,
            authors: overview.authors,
            series: overview.series
          };
        },
        PAGE_CACHE_TTL_MS
      )
      : null;
    const searchNav = baseSearchNav && user?.username
      ? { ...baseSearchNav, notes: { total: queryReaderAnnotations(user.username, { q: query.trim(), limit: 1 }).total || 0 } }
      : baseSearchNav;
    const listView = isListBrowseView({ username: user?.username || '', queryView: req.query.view, scope: 'catalog' });
    res.send(renderCatalog({
      ...result, page, pageSize, query, field, sort, order, genre, genres, genreMode, letter, lang, format, year,
      minRate, hasSeries, langs, formats, genreOptions, genreOptionsLazy, searchNav,
      view: listView ? 'list' : '',
      user, stats,
      indexStatus: getIndexStatus(), csrfToken: req.csrfToken || '', readBookIds
    }));
  }));

  // --- Library views ---
  app.get('/library/:view(recent|continue|read|recommended|want|following|rated)', requireBrowseAuth, (req, res) => {
    const view = String(req.params.view || 'recent');
    const page = safePage(req.query.page);
    const pageSize = 24;
    const type = String(req.query.type || '').trim();
    const requestedSort = String(req.query.sort || '');
    const defaultSort = view === 'recent' ? 'recent' : view === 'recommended' ? 'relevance' : view === 'rated' ? 'rating' : 'title';
    const allowedSorts = view === 'recommended'
      ? ['relevance', 'title', 'rating', 'author', 'series', 'recent']
      : ['recent', 'title', 'author', 'series', 'rating'];
    const sort = allowedSorts.includes(requestedSort) ? requestedSort : defaultSort;
    const order = String(req.query.order || '');
    const user = req.user || null;
    const listView = isListBrowseView({ username: user?.username || '', queryView: req.query.view, scope: 'catalog' });
    const stats = getCachedStats();
    const titles = {
      recent: t('library.title.recent'),
      continue: t('library.title.continue'),
      read: t('library.title.read'),
      recommended: t('library.title.recommended'),
      want: t('library.title.want'),
      following: t('library.title.following'),
      rated: t('library.title.rated')
    };
    const subtitles = {
      recent: t('library.sub.recent'),
      continue: t('library.sub.continue'),
      read: t('library.sub.read'),
      recommended: t('library.sub.recommended'),
      want: t('library.sub.want'),
      following: t('library.sub.following'),
      rated: t('library.sub.rated')
    };
    const genres = parseGenreList(req.query.genre);
    const genre = genres.join(',');
    const genreMode = parseGenreMode(req.query.genreMode);
    const lang = String(req.query.lang || '').trim();
    const format = String(req.query.format || '').trim();
    const year = Number(req.query.year) || 0;
    const minRate = Math.min(5, Math.max(0, Math.floor(Number(req.query.minRate) || 0)));
    const hasSeries = parseHasSeries(req.query.hasSeries);
    const username = user?.username || '';
    const contentLangs = effectiveContentLangs(username);
    const langFilter = resolveContentLangFilter(username, lang);
    const hideReadUser = view === 'recent' ? resolveHideReadUser(req) : '';
    const filterKey = `${genre}:${genreMode}:${lang}:${contentLangCacheKey(contentLangs)}:${format}:${year}:${minRate}:${hasSeries ?? ''}:r:${hideReadUser}`;
    const canUseSharedCache = view === 'recent';
    const libraryOpts = {
      groupEditions: canUseSharedCache,
      page, pageSize, sort, order, genre, genreMode,
      lang: langFilter.lang, langs: langFilter.langs, format, year, minRate, hasSeries, hideReadUser
    };
    const group = view === 'read' && type !== 'series'
      ? (['all', 'author', 'date'].includes(req.query.group) ? req.query.group : 'series') : '';
    const groupedPage = () => {
      const rows = readGroupRows(username);
      const groups = groupReadBooks(rows, group);
      const readGroups = groups.slice((page - 1) * pageSize, page * pageSize);
      const ids = readGroups.flatMap(g => g.books.map(book => book.id));
      const books = getBooksByIds(ids);
      for (const g of readGroups) g.books = g.books.map(b => books.get(b.id)).filter(Boolean);
      return { readGroups, groupCount: groups.length, total: rows.length, items: [...books.values()] };
    };
    const rawResult = group && group !== 'all' ? groupedPage() : canUseSharedCache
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
        : getStaleOrSchedule(
          `library:${view}:${username}:t:${type}:l:${lang}:${contentLangCacheKey(contentLangs)}:sort:${sort}:${order}:p${page}:s${pageSize}`,
          () => getLibraryView(view, { ...libraryOpts, username, type }),
          PAGE_CACHE_TTL_MS,
          { total: 0, items: [] }
        );
    // «Мои оценки»: the cover stars show the user's own rating, not the catalog one (clone to avoid mutating shared cache).
    const result = view === 'rated' && Array.isArray(rawResult.items)
      ? { ...rawResult, items: rawResult.items.map((item) => ({ ...item, libRate: item.myRating || item.libRate })) }
      : canUseSharedCache ? { ...rawResult, items: catalogBooks(req, rawResult.items, { ...libraryOpts, cutoff: rawResult.cutoff, cutoffStamp: rawResult.cutoffStamp }) } : rawResult;
    // Opening «Новое у любимых» clears its sidebar badge (before the sidebar is rendered below).
    if (view === 'following' && user && page === 1) markFollowingSeen(user.username);
    const isReadSeriesList = view === 'read' && result.itemType === 'series';
    const readBookIds = user && !isReadSeriesList ? getReadBookIdSet(user.username) : null;
    const readScopeLangs = langFilter.lang ? [langFilter.lang] : langFilter.langs;
    const readSeriesNames = user && isReadSeriesList ? getFullyReadSeriesNames(user.username, readScopeLangs) : null;
    const showFilters = view === 'recent' || view === 'recommended';
    const allLangs = showFilters ? listEnabledContentLangs() : [];
    const langs = contentLangs.length
      ? allLangs.filter((code) => contentLangs.includes(String(code).toLowerCase()))
      : allLangs;
    const formats = showFilters ? getDistinctFormats() : [];
    const extraFilterKey = `${lang}:${contentLangCacheKey(contentLangs)}:${format}:${year}:${minRate}:${hasSeries ?? ''}`;
    const genreOptions = view === 'recent'
      ? getCachedPageData(
        `library:recent:genres:${extraFilterKey}`,
        () => listRecentSectionGenres({
          lang: langFilter.lang, langs: langFilter.langs, format, year, minRate, hasSeries
        }),
        PAGE_CACHE_TTL_MS
      )
      : view === 'recommended'
        ? listRecommendedSectionGenres({
          username: user?.username || '',
          lang: langFilter.lang, langs: langFilter.langs, format, year, minRate, hasSeries
        })
        : [];
    res.send(renderLibraryView({
      view, group,
      title: titles[view] || t('library.titleFallback'),
      subtitle: subtitles[view] || '',
      ...result,
      page,
      pageSize,
      type,
      sort,
      order,
      listView,
      user,
      stats,
      indexStatus: getIndexStatus(),
      csrfToken: req.csrfToken || '',
      readBookIds,
      readSeriesNames,
      computing: Boolean(result.computing),
      genres,
      lang,
      format,
      year,
      minRate,
      hasSeries,
      genreMode,
      langs,
      formats,
      genreOptions
    }));
  });

  // --- Browse pages ---
  app.get('/authors', requireBrowseAuth, asyncHandler(async (req, res) => {
    const query = String(req.query.q || '');
    const letter = String(req.query.letter || '').trim().slice(0, 2);
    const sort = String(req.query.sort || 'name');
    const order = String(req.query.order || '');
    const page = safePage(req.query.page);
    const pageSize = 50;
    const startsWith = query.length <= 2;
    const stats = getCachedStats();
    const authorLangs = effectiveContentLangs(req.user?.username);
    const cacheKey = `browse:authors:${contentLangCacheKey(authorLangs)}:${page}:${sort}:${order}:${letter}:${query}`;
    const idx = query ? '' : String(req.query.idx || '').slice(0, ALPHA_INDEX_MAX_DEPTH);
    const alphaRoot = query ? null : await getAlphaIndex('authors', '', { langs: authorLangs });
    const alphaIndex = idx ? await getAlphaIndex('authors', idx, { langs: authorLangs }) : null;
    const result = alphaIndex ? { total: 0, items: [] } : getStaleOrSchedule(cacheKey, () => listAuthors({ query, page, pageSize, sort, order, startsWith, letter, langs: authorLangs }), PAGE_CACHE_TTL_MS, { total: 0, items: [] });
    res.send(renderBrowsePage({
      title: t('nav.authors'),
      ...result, page, pageSize, user: req.user || null, stats, query, letter,
      path: '/authors', facetBasePath: '/facet/authors', alphaRoot, alphaIndex,
      indexStatus: getIndexStatus(), sort, order, csrfToken: req.csrfToken || ''
    }));
  }));

  app.get('/series', requireBrowseAuth, asyncHandler(async (req, res) => {
    const query = String(req.query.q || '');
    const letter = String(req.query.letter || '').trim().slice(0, 2);
    const sort = String(req.query.sort || 'name');
    const order = String(req.query.order || '');
    const page = safePage(req.query.page);
    const pageSize = 50;
    const stats = getCachedStats();
    const seriesLangs = effectiveContentLangs(req.user?.username);
    const cacheKey = `browse:series:${contentLangCacheKey(seriesLangs)}:${page}:${sort}:${order}:${letter}:${query}`;
    const idx = query ? '' : String(req.query.idx || '').slice(0, ALPHA_INDEX_MAX_DEPTH);
    const alphaRoot = query ? null : await getAlphaIndex('series', '', { langs: seriesLangs });
    const alphaIndex = idx ? await getAlphaIndex('series', idx, { langs: seriesLangs }) : null;
    const result = alphaIndex ? { total: 0, items: [] } : getStaleOrSchedule(cacheKey, () => listSeries({ query, page, pageSize, sort, order, letter, langs: seriesLangs }), PAGE_CACHE_TTL_MS, { total: 0, items: [] });
    const username = req.user?.username || '';
    res.send(renderBrowsePage({
      title: t('nav.series'),
      ...result, page, pageSize, user: req.user || null, stats, query, letter,
      path: '/series', facetBasePath: '/facet/series', alphaRoot, alphaIndex,
      indexStatus: getIndexStatus(), sort, order, csrfToken: req.csrfToken || '',
      readSeriesNames: username && !alphaIndex ? getFullyReadSeriesNames(username, seriesLangs) : null
    }));
  }));


  app.get('/genres', requireBrowseAuth, (req, res) => {
    const query = String(req.query.q || '');
    const letter = String(req.query.letter || '').trim().slice(0, 2);
    const sort = String(req.query.sort || 'name');
    const order = String(req.query.order || '');
    const page = safePage(req.query.page);
    const pageSize = 50;
    const stats = getCachedStats();
    const genreLangs = effectiveContentLangs(req.user?.username);
    const locale = getLocale();
    const cacheKey = `browse:genres:${locale}:${contentLangCacheKey(genreLangs)}:${page}:${sort}:${order}:${letter}:${query}`;
    const result = getStaleOrSchedule(cacheKey, () => listGenresForLocale({ query, page, pageSize, sort, order, letter, langs: genreLangs }, locale), PAGE_CACHE_TTL_MS, { total: 0, items: [] });
    res.send(renderBrowsePage({
      title: t('nav.genres'),
      ...result, page, pageSize, user: req.user || null, stats, query, letter,
      path: '/genres', facetBasePath: '/facet/genres',
      indexStatus: getIndexStatus(), sort, order, csrfToken: req.csrfToken || ''
    }));
  });

  app.get('/languages', requireBrowseAuth, (req, res) => {
    const query = String(req.query.q || '');
    const sort = String(req.query.sort || 'name');
    const order = String(req.query.order || '');
    const page = safePage(req.query.page);
    const pageSize = 50;
    const stats = getCachedStats();
    const languageLangs = effectiveContentLangs(req.user?.username);
    const cacheKey = `browse:languages:${contentLangCacheKey(languageLangs)}:${page}:${sort}:${order}:${query}`;
    const result = getStaleOrSchedule(cacheKey, () => listLanguages({ query, page, pageSize, sort, order, langs: languageLangs }), PAGE_CACHE_TTL_MS, { total: 0, items: [] });
    res.send(renderBrowsePage({
      title: t('nav.languages'),
      ...result, page, pageSize, user: req.user || null, stats, query,
      path: '/languages', facetBasePath: '/facet/languages',
      indexStatus: getIndexStatus(), sort, order, csrfToken: req.csrfToken || ''
    }));
  });

  // --- Facet pages ---
  app.get('/facet/authors/:value/outside-series', requireBrowseAuth, async (req, res, next) => {
    try {
      const requestedSort = String(req.query.sort || 'title');
      const sort = requestedSort === 'recent' ? 'recent' : 'title';
      const order = String(req.query.order || '');
      const stats = getCachedStats();
      let value = String(req.params.value || '');
      /* Same normalization as /facet/:facet/:value: authors.name is the lower-case key, so a
         name pasted in its display spelling («Пелевин Виктор Олегович») must resolve first,
         otherwise the page renders an empty list. */
      const resolvedAuthor = resolveAuthorName(value);
      if (resolvedAuthor && resolvedAuthor !== value) {
        const qs = new URLSearchParams(req.query).toString();
        const loc = `/facet/authors/${encodeURIComponent(resolvedAuthor)}/outside-series${qs ? `?${qs}` : ''}`;
        return res.redirect(302, loc);
      }
      if (resolvedAuthor) {
        value = resolvedAuthor;
      }
      const displayValue = formatAuthorLabel(value);
      const username = req.user?.username || '';
      const favorite = username ? isFavoriteAuthor(username, value) : false;
      const breadcrumbs = [
        { label: t('nav.home'), href: '/' },
        { label: t('nav.authors'), href: '/authors' },
        {
          label: displayValue,
          href: `/facet/authors/${encodeURIComponent(value)}`
        },
        { label: t('authorPage.outsideSeries') }
      ];
      const p = safePage(req.query.page, 1);
      const pageSize = 48;
      const bookLayout = resolveFacetBookLayout({ queryLayout: req.query.layout, username });
      const langState = facetLangState(username, req.query.lang);
      const cachedAuthor = await getAuthorBooksGroupedCoalesced(value, sort, order, {
        page: p, pageSize, langs: langState.list, hideReadUser: resolveHideReadUser(req)
      });
      const grouped = authorEditions(req, cachedAuthor, { langs: langState.list, hideReadUser: resolveHideReadUser(req) }, true);
      const facetPath = `/facet/authors/${encodeURIComponent(value)}/outside-series`;
      res.send(
        renderAuthorOutsideSeriesPage({
          title: t('authorPage.outsideSeries'),
          displayName: displayValue,
          books: grouped.standaloneBooks,
          total: grouped.standaloneBooks.length,
          user: req.user || null, stats,
          indexStatus: getIndexStatus(), sort, order, facetPath, breadcrumbs,
          favorite, notRecommended: username ? isNotRecommendedAuthor(username, value) : false,
          facetValue: value, csrfToken: req.csrfToken || '',
          page: p, pageSize, hasMore: grouped.standaloneBooks.length >= pageSize,
          listView: bookLayout === 'list', layout: bookLayout,
          readBookIds: username ? getReadBookIdSet(username) : null,
          lang: langState.lang, langs: langState.options
        })
      );
    } catch (error) {
      next(error);
    }
  });

  app.post('/facet/series/:value/description', requireAdminWeb, (req, res) => {
    const name = resolveSeriesCatalogName(req.params.value);
    const text = req.body?.description;
    if (typeof text !== 'string' || text.length > 10000 || text.includes('\0')) return res.sendStatus(400);
    if (!saveSeriesDescription(name, text.trim())) return res.sendStatus(404);
    logSystemEvent('info', 'operations', 'series description updated', { actor: req.user.username, name });
    const query = new URLSearchParams(req.query).toString();
    res.redirect(303, '/facet/series/' + encodeURIComponent(name) + (query ? '?' + query : ''));
  });

  app.get('/facet/:facet/:value', requireBrowseAuth, async (req, res, next) => {
    try {
      const facetType = String(req.params.facet || '');
      const sort = String(req.query.sort || (facetType === 'series' || facetType === 'authors' ? 'series' : 'title'));
      const order = String(req.query.order || '');
      const page = safePage(req.query.page);
      const pageSize = 24;
      const stats = getCachedStats();
      const facet = String(req.params.facet || '');
      const facetLabels = {
        authors: t('facet.facetAuthors'),
        series: t('facet.facetSeries'),
        genres: t('facet.facetGenres'),
        languages: t('facet.facetLanguages')
      };
      if (!facetLabels[facet]) {
        return res.status(404).send(t('common.notFound'));
      }
      let value = String(req.params.value || '');
      if (facet === 'series') {
        const resolved = resolveSeriesCatalogName(value);
        if (resolved !== value) {
          const qs = new URLSearchParams(req.query).toString();
          const loc = `/facet/series/${encodeURIComponent(resolved)}${qs ? `?${qs}` : ''}`;
          return res.redirect(302, loc);
        }
        value = resolved;
      }
      if (facet === 'authors') {
        const resolvedAuthor = resolveAuthorName(value);
        if (resolvedAuthor && resolvedAuthor !== value) {
          const qs = new URLSearchParams(req.query).toString();
          const loc = `/facet/authors/${encodeURIComponent(resolvedAuthor)}${qs ? `?${qs}` : ''}`;
          return res.redirect(302, loc);
        }
        if (resolvedAuthor) {
          value = resolvedAuthor;
        }
      }
      const displayValue = facet === 'authors'
        ? formatAuthorLabel(value)
        : facet === 'languages'
          ? formatLanguageLabel(value)
          : facet === 'genres'
            ? localizeGenreLabel(value)
            : facet === 'series'
              ? getSeriesCatalogDisplayName(value)
              : value;
      const username = req.user?.username || '';
      const favorite = facet === 'authors'
        ? (username ? isFavoriteAuthor(username, value) : false)
        : facet === 'series'
          ? (username ? isFavoriteSeries(username, value) : false)
          : false;
      const breadcrumbs = [
        { label: t('nav.home'), href: '/' },
        { label: facetLabels[facet] || t('facet.sectionFallback'), href: `/${facet}` },
        { label: displayValue }
      ];
      const facetPath = `/facet/${encodeURIComponent(facet)}/${encodeURIComponent(value)}`;
      const langState = facetLangState(username, facet === 'languages' ? '' : req.query.lang);

      if (facet === 'authors') {
        const authorSort = ['recent', 'series', 'count'].includes(sort) ? sort : 'series';
        const flibSourceId = getAuthorFlibustaSourceId(value);
        const facetRoot = flibSourceId != null ? getSourceRoot(flibSourceId) : '';
        const p = safePage(req.query.page, 1);
        const pageSize = 48;
        const authorView = resolveAuthorFacetView({ queryView: req.query.view, username });

        const [cachedAuthor, fullSummary, authorPortraitUrl, authorBioHtml] = await Promise.all([
          getAuthorBooksGroupedCoalesced(value, authorSort, order, {
            page: p, pageSize, langs: langState.list, hideReadUser: resolveHideReadUser(req)
          }),
          Promise.resolve(getFacetSummary(facet, value, { skipSeries: true })),
          flibSourceId != null
            ? promiseWithTimeout(
              readFlibustaAuthorPortraitForAuthorName(value, facetRoot),
              COVER_RESOLVE_MS,
              'author portrait'
            )
              .then(pic => pic?.data?.length ? `/api/authors/portrait?name=${encodeURIComponent(value)}` : '')
              .catch(() => '')
            : Promise.resolve(''),
          flibSourceId != null
            ? promiseWithTimeout(
              readFlibustaAuthorBioHtml(value, facetRoot, flibSourceId),
              COVER_RESOLVE_MS,
              'author bio'
            ).catch(() => '')
            : Promise.resolve('')
        ]);

        const grouped = authorEditions(req, cachedAuthor, { langs: langState.list, hideReadUser: resolveHideReadUser(req) });
        const summary = { ...fullSummary, relatedTitle: '', relatedPath: '', relatedItems: [] };
        res.send(
          renderAuthorFacetPage({
            title: tp('facet.titleWithValue', { label: facetLabels[facet] || t('facet.sectionFallback'), value: displayValue }),
            displayName: displayValue,
            series: grouped.series,
            standaloneBooks: grouped.standaloneBooks,
            total: grouped.total,
            user: req.user || null, stats, facetPath,
            indexStatus: getIndexStatus(), sort: authorSort, order, view: authorView, breadcrumbs, summary,
            facetValue: value, favorite, authorPortraitUrl, authorBioHtml,
            notRecommended: username ? isNotRecommendedAuthor(username, value) : false,
            csrfToken: req.csrfToken || '',
            page: p, pageSize, hasMore: grouped.standaloneBooks.length >= pageSize,
            readSeriesNames: username ? getFullyReadSeriesNames(username, langState.list) : null,
            seriesReadCounts: username ? getSeriesReadCounts(username) : null,
            lang: langState.lang, langs: langState.options
          })
        );
        return;
      }

      // Mode switcher for genre/language pages: ?view=authors|series groups books by entity
      // so big sub-genres (10k+ books) become navigable instead of a flat dump.
      // Book rows vs covers use `layout`, because `view` is already that switcher.
      const bookLayout = resolveFacetBookLayout({ queryLayout: req.query.layout, username });
      const hasEntityView = facet === 'genres' || facet === 'languages';
      const allowedViews = hasEntityView ? ['books', 'authors', 'series'] : ['books'];
      const requestedView = String(req.query.view || (hasEntityView ? 'authors' : 'books'));
      const view = allowedViews.includes(requestedView) ? requestedView : 'books';

      if (hasEntityView && view !== 'books') {
        const entityPageSize = 50;
        const entitySort = ['count', 'name'].includes(String(req.query.sort || '')) ? String(req.query.sort) : 'count';
        // Агрегация авторов/серий по жанру/языку — тяжёлый GROUP BY по всему фасету.
        // Кэшируем (stale-while-revalidate), как на /authors, чтобы повторные заходы
        // на крупный жанр/язык не гоняли многосекундный синхронный подсчёт.
        const entityLangs = langState.list;
        const entityCacheKey = `facet:entity:${entityLangs.join(',')}:${facet}:${view}:${value}:${entitySort}:p${page}`;
        // computed on the query worker (genres) or from per-language counters (languages): never on the event loop
        const entityResult = await getStaleOrScheduleAsync(entityCacheKey, async () => {
          if (facet === 'genres') {
            return listEntitiesByGenreAsync(view === 'authors' ? 'authors' : 'series', {
              genre: value, page, pageSize: entityPageSize, sort: entitySort, langs: entityLangs
            });
          }
          return listEntitiesByLanguageAsync(view === 'authors' ? 'authors' : 'series', {
            lang: value, page, pageSize: entityPageSize, sort: entitySort, langs: entityLangs
          });
        }, PAGE_CACHE_TTL_MS);
        const summary = getFacetSummary(facet, value);
        res.send(renderFacetBooks({
          title: tp('facet.titleWithValue', { label: facetLabels[facet] || t('facet.sectionFallback'), value: displayValue }),
          items: [], total: entityResult.total, page, pageSize: entityPageSize,
          summary,
          user: req.user || null, stats, facetPath,
          indexStatus: getIndexStatus(), sort: entitySort, order, facet, facetValue: value,
          favorite, seriesRead: false, breadcrumbs, csrfToken: req.csrfToken || '',
          readBookIds: null,
          view, entityItems: entityResult.items,
          listView: bookLayout === 'list', layout: bookLayout,
          lang: langState.lang, langs: langState.options
        }));
        return;
      }

      let authorFilter = facet === 'series' ? String(req.query.author || '').trim() : '';
      if (authorFilter) {
        const canonical = resolveAuthorName(authorFilter);
        authorFilter = canonical ?? authorFilter.toLowerCase();
      }
      const cachedFacet = await getBooksByFacetCoalesced({
        groupEditions: true,
        facet, value, page, pageSize, sort, order, author: authorFilter,
        lang: langState.filter.lang, langs: langState.filter.langs, hideReadUser: resolveHideReadUser(req)
      });
      const result = { ...cachedFacet, items: catalogBooks(req, cachedFacet.items, {
        ...langState.filter, facet, value, author: authorFilter, hideReadUser: resolveHideReadUser(req)
      }) };
      // Series: authors / genres / languages / years live in the hero (getSeriesInfo, profile languages
      // like the progress), so the unfiltered «related» summary under the list is not built.
      const summary = facet === 'series' ? {} : getFacetSummary(facet, value);
      let seriesInfo = null;
      if (facet === 'series') {
        try {
          seriesInfo = getSeriesInfo(value, { langs: langState.list });
        } catch (err) {
          console.warn('[series] info failed:', err.message);
        }
      }
      let seriesAnnotation = null;
      if (seriesInfo?.description) {
        seriesAnnotation = { annotation: seriesInfo.description };
      } else if (seriesInfo?.firstBookId) {
        try {
          const firstBook = getBookById(seriesInfo.firstBookId);
          if (firstBook && tryConsumeGuestDetailsBudget(req, firstBook)) {
            seriesAnnotation = await getDetails(firstBook);
          }
        } catch { /* the hero works without it */ }
      }
      // Reading progress is personal, descriptions are shared.
      const seriesRead = facet === 'series' && username ? isSeriesFullyRead(username, value, langState.list) : false;
      let seriesProgress = null;
      // Whole series even under ?author= (the usual link from author / book pages).
      if (facet === 'series' && username) {
        try {
          seriesProgress = getSeriesReadingProgress(username, value, { langs: langState.list });
        } catch (err) {
          console.warn('[series] progress failed:', err.message);
        }
      }
      const heroId = seriesProgress?.current?.id || seriesProgress?.next?.id;
      const seriesCoverBook = heroId && (result.items.find(book => book.id === heroId) || getBookById(heroId));
      res.send(renderFacetBooks({
        title: tp('facet.titleWithValue', { label: facetLabels[facet] || t('facet.sectionFallback'), value: displayValue }),
        ...result, summary, seriesCoverBook, page, pageSize,
        user: req.user || null, stats, facetPath,
        indexStatus: getIndexStatus(), sort, order, facet, facetValue: value,
        favorite, seriesRead, seriesProgress, seriesInfo, seriesAnnotation, breadcrumbs, csrfToken: req.csrfToken || '',
        readBookIds: username ? getReadBookIdSet(username) : null,
        view, authorFilter,
        listView: bookLayout === 'list', layout: bookLayout,
        lang: langState.lang, langs: langState.options
      }));
    } catch (error) {
      next(error);
    }
  });

  // --- Book detail ---
  registerLibraryPersonalRoutes(app, { getCachedStats, templates: deps.templates, listShelfRefs, broadcastSettingsChanged });
  registerBookMediaRoutes(app, { renderReader, resolveAuthorNameLoose });
}
