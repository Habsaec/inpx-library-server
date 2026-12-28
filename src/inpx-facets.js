import { attachEditionCounts, editionKey } from './editions.js';
import { db, isActiveBooksProjectionFresh } from './db.js';
import { queryAsync, withQueryContext } from './services/query-pool.js';
import { languageFilterClause } from './user-content-langs.js';
import { t } from './i18n.js';
import { parseEnvTimeoutMs } from './utils/async-timeout.js';
import {
  parseGenreList,
  buildGenreFilterSql,
  parseHasSeries,
  buildHideReadFilterSql,
  buildCatalogExtraFilters
} from './inpx-filters.js';
import { authorAliasMatchSql } from './inpx-authors-match.js';

const FACET_CACHE_TTL_MS = 120_000; // 20с → 120с: меньше запросов на страницах фасетов/серий/авторов
/** COUNT дедупа по фасету не зависит от страницы — кешируем отдельно, чтобы «далее» не гоняло тяжёлый подсчёт. */
const FACET_DEDUP_TOTAL_TTL_MS = parseEnvTimeoutMs('FACET_DEDUP_TOTAL_TTL_MS', 300_000);
/**
 * Размер фасета (книг), выше которого панели «связанные авторы/серии/жанры» не строятся.
 * Их GROUP BY по огромному жанру/языку (сотни тысяч книг) блокирует event loop на секунды.
 * 0 — ограничение отключено (старое поведение). Переопределяется FACET_SUMMARY_MAX_BOOKS.
 * 5000 — компромисс: для средних фасетов (5–15k) GROUP BY занимает сотни мс–секунды.
 */
const FACET_SUMMARY_MAX_BOOKS = Math.max(0, Number.parseInt(String(process.env.FACET_SUMMARY_MAX_BOOKS || ''), 10) || 5_000);
/** Summary (связанные панели) меняются редко — кэшируем дольше, чем страницы книг. */
export const FACET_SUMMARY_CACHE_TTL_MS = 600_000;
const AUTHOR_GROUPED_CACHE_TTL_MS = 60_000; // 12с → 60с: меньше запросов на странице группировки по авторам
/** Макс. число строк на странице автора (лимит выборки из БД).
 * 50 000 → 10 000: выборка десятков тысяч строк из junction + view
 * с ORDER BY и LEFT JOIN создаёт многосекундную блокировку event loop. */
const AUTHOR_GROUPED_FETCH_CAP = 10_000;

const FACET_STMT_CACHE_MAX = 200;
const REC_STMT_CACHE_MAX = 50;

const EMPTY_FACET_SUMMARY = {
  relatedTitle: '',
  relatedPath: '',
  relatedItems: [],
  secondaryTitle: '',
  secondaryPath: '',
  secondaryItems: []
};

function buildFacetExtraWhere({ lang = '', langs = null, format = '', year = 0, minRate = 0, hasSeries = null, genre = '', hideReadUser = '' } = {}) {
  const parts = [];
  const params = [];
  for (const ef of buildCatalogExtraFilters({ lang, langs, format, year, minRate, hasSeries, hideReadUser })) {
    parts.push(ef.where.replace(/active_books\./g, 'b.'));
    params.push(...ef.params);
  }
  const genreFilter = buildGenreFilterSql(genre);
  if (genreFilter) {
    parts.push(genreFilter.where.replace(/active_books\./g, 'b.'));
    params.push(...genreFilter.params);
  }
  return {
    sql: parts.length ? ` AND ${parts.join(' AND ')}` : '',
    params,
    active: parts.length > 0
  };
}

function applyAuthorPageBookSort(books, sort, order = '') {
  const arr = [...books];
  const desc = order === 'desc';
  if (sort === 'title' || sort === 'author') {
    arr.sort((a, b) => {
      const cmp = String(a.title).localeCompare(String(b.title), undefined, { sensitivity: 'base', numeric: true });
      return desc ? -cmp : cmp;
    });
  } else if (sort === 'series') {
    arr.sort((a, b) => {
      const sa = String(a.series || '');
      const sb = String(b.series || '');
      if (sa !== sb) {
        const cmp = sa.localeCompare(sb);
        return desc ? -cmp : cmp;
      }
      const na = parseFloat(String(a.seriesNo || '').replace(/[^\d.]/g, '')) || 0;
      const nb = parseFloat(String(b.seriesNo || '').replace(/[^\d.]/g, '')) || 0;
      const cmp = na - nb || String(a.title).localeCompare(String(b.title), undefined, { numeric: true });
      return desc ? -cmp : cmp;
    });
  } else {
    arr.sort((a, b) => {
      const da = Date.parse(String(a._sortDate || '')) || 0;
      const dbTime = Date.parse(String(b._sortDate || '')) || 0;
      const cmp = dbTime - da || Number(b.id) - Number(a.id);
      return desc ? -cmp : cmp;
    });
  }
  return arr;
}

function stripAuthorPageBookMeta(book) {
  const { _sortDate, _seriesIndex, ...rest } = book;
  return rest;
}

function buildAuthorSeriesGroupEntry(name, displayNameFromOrder, g, sort, order = '') {
  if (!g?.books?.length) return null;
  // «По количеству» меняет порядок серий, книги внутри серии остаются по номеру тома.
  const bookSort = sort === 'count' ? 'series' : sort;
  const bookOrder = sort === 'count' ? '' : order;
  const sorted = applyAuthorPageBookSort(g.books, bookSort, bookOrder);
  const latestMs = Math.max(0, ...sorted.map((b) => Date.parse(String(b._sortDate || '')) || 0));
  const books = sorted.map(stripAuthorPageBookMeta);
  const displayName = displayNameFromOrder || g.displayName;
  return { name, displayName, books, _latestMs: latestMs };
}

function authorSeriesNameCmp(a, b) {
  return String(a.displayName || a.name).localeCompare(String(b.displayName || b.name), undefined, {
    sensitivity: 'base',
    numeric: true
  });
}

function orderAuthorSeriesGroups(series, sort, order = '') {
  if (sort === 'count') {
    const dir = order === 'asc' ? 1 : -1;
    return [...series].sort(
      (a, b) => dir * ((a.books?.length || 0) - (b.books?.length || 0)) || authorSeriesNameCmp(a, b)
    );
  }
  if (sort === 'recent') {
    const dir = order === 'asc' ? 1 : -1;
    return [...series].sort(
      (a, b) => dir * (a._latestMs - b._latestMs) || authorSeriesNameCmp(a, b)
    );
  }
  const dir = order === 'desc' ? -1 : 1;
  return [...series].sort((a, b) => dir * authorSeriesNameCmp(a, b));
}

export function createInpxFacetsStore({
  readTimedCache,
  writeTimedCache,
  applyOrder,
  resolveBookAliasSort,
  resolveSeriesCatalogName,
  resolveAuthorName,
  mapBookListRow,
  attachSeriesListsToBooks,
  BROWSE_FROM_PROJECTION,
  enabledSourcesHaveMixedSidecarFlag,
  languageBookTotal,
  searchCatalog,
  searchCatalogAsync = null,
  warmBrowseTotal,
  warmBrowsePage = null
}) {
  const facetBooksCache = new Map();
  const facetDedupTotalCache = new Map();
  const facetSummaryCache = new Map();
  // Heavy payload cache; keep intentionally tiny to avoid memory growth/GC stalls.
  const authorGroupedCache = new Map();
  /** Параллельные запросы к одному ключу ждут один проход БД (см. *Coalesced). */
  const authorGroupedInflight = new Map();
  const facetBooksInflight = new Map();
  let facetRevision = 0;

  warmBrowseTotal?.onUserInvalidate?.((username) => {
    facetRevision++;
    const suffix = `|r:${username}`;
    for (const key of facetBooksInflight.keys()) if (key.endsWith(suffix)) facetBooksInflight.delete(key);
    for (const key of [...facetDedupTotalCache.keys()]) {
      if (key.endsWith(suffix)) facetDedupTotalCache.delete(key);
    }
    for (const key of [...facetBooksCache.keys()]) {
      if (key.endsWith(suffix)) facetBooksCache.delete(key);
    }
  });

  function resolveGenreFacetBrowseArgs(value, genreKey) {
    const v = String(value || '').trim();
    if (!v) return null;
    const extraGenres = parseGenreList(genreKey).filter((g) => g !== v);
    if (extraGenres.length === 0) return { genre: v, genreMode: 'or' };
    if (extraGenres.length === 1) return { genre: `${v},${extraGenres[0]}`, genreMode: 'and' };
    return null;
  }

  /* ── Pre-cached prepared statements for getBooksByFacet (finite set: 4 facets × 4 sorts) ── */
  const _facetStmtCache = new Map();
  const _recStmtCache = new Map();
  let _stmtAuthorGroupedRowCount = null;
  let _stmtAuthorGroupedTotal = null;
  let _stmtAuthorFlibustaSourceId = null;
  let _stmtAuthorAliasBookCount = null;
  let _stmtFacetCountSeries = null;
  let _stmtFacetCountGenre = null;
  let _stmtFacetCountLang = null;

  function resetStatements() {
    _stmtFacetCountLang = null;
    _stmtFacetCountSeries = null;
    _stmtFacetCountGenre = null;
    _stmtAuthorGroupedRowCount = null;
    _stmtAuthorGroupedTotal = null;
    _stmtAuthorAliasBookCount = null;
    _stmtAuthorFlibustaSourceId = null;
    _recStmtCache.clear();
    _facetStmtCache.clear();
  }

  function clearCaches() {
    facetRevision++;
    facetBooksInflight.clear();
    facetBooksCache.clear();
    facetDedupTotalCache.clear();
    facetSummaryCache.clear();
    authorGroupedCache.clear();
    _facetStmtCache.clear();
  }

  function _getFacetStmts(facet, sort, order = '', author = '') {
    const key = `${facet}|${sort}|${order}|${author ? 'a' : ''}`;
    let entry = _facetStmtCache.get(key);
    if (entry) return entry;

    const rankOrder = "COALESCE(s.flibusta_sidecar, 0) DESC, COALESCE(NULLIF(b.date, ''), b.imported_at) DESC, b.imported_at DESC, b.id DESC";
    const seriesJoin = author ? ' JOIN book_authors ba ON ba.book_id = b.id JOIN authors a ON a.id = ba.author_id' : '';
    const seriesWhere = author ? ` AND ${authorAliasMatchSql('a')}` : '';
    const seriesItemsOrder = sort === 'series'
      ? applyOrder(
        // Числовой номер тома; пустые/нечисловые — в конец
        `CASE WHEN TRIM(COALESCE(bs.series_no, '')) GLOB '[0-9]*' AND TRIM(bs.series_no) != '' THEN CAST(TRIM(bs.series_no) AS INTEGER) ELSE 1000000000 END ASC, TRIM(COALESCE(bs.series_no, '')) ASC, b.title_sort ASC, b.id ASC`,
        order,
      )
      : sort === 'recent' ? rankOrder : resolveBookAliasSort(sort, 'b', order);
    const totalSql = {
      authors: `SELECT COUNT(DISTINCT b.id) AS count FROM book_authors ba JOIN authors a ON a.id = ba.author_id JOIN active_books b ON b.id = ba.book_id WHERE ${authorAliasMatchSql('a')}`,
      series: `SELECT COUNT(DISTINCT b.id) AS count FROM book_series bs JOIN series_catalog s ON s.id = bs.series_id JOIN active_books b ON b.id = bs.book_id${seriesJoin} WHERE s.name = ?${seriesWhere}`,
      genres: `SELECT COUNT(*) AS count FROM book_genres bg JOIN genres_catalog g ON g.id = bg.genre_id JOIN active_books b ON b.id = bg.book_id WHERE g.name = ?`,
      languages: `SELECT COUNT(*) AS count FROM active_books b WHERE b.lang = ?`
    };
    const itemsSql = {
      authors: `SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo, b.ext, b.lang, b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted FROM book_authors ba JOIN authors a ON a.id = ba.author_id JOIN active_books b ON b.id = ba.book_id LEFT JOIN sources s ON s.id = b.source_id WHERE ${authorAliasMatchSql('a')} GROUP BY b.id ORDER BY ${sort === 'recent' ? rankOrder : resolveBookAliasSort(sort, 'b', order)} LIMIT ? OFFSET ?`,
      // seriesNo из book_series (bs) — номер в открытой серии, не primary series_no книги
      series: `SELECT b.id, b.title, b.authors, b.genres, sc.name AS series, bs.series_no AS seriesNo, b.ext, b.lang, b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted FROM book_series bs JOIN series_catalog sc ON sc.id = bs.series_id JOIN active_books b ON b.id = bs.book_id${seriesJoin} LEFT JOIN sources s ON s.id = b.source_id WHERE sc.name = ?${seriesWhere} ORDER BY ${seriesItemsOrder} LIMIT ? OFFSET ?`,
      genres: `SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo, b.ext, b.lang, b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted FROM book_genres bg JOIN genres_catalog g ON g.id = bg.genre_id JOIN active_books b ON b.id = bg.book_id LEFT JOIN sources s ON s.id = b.source_id WHERE g.name = ? ORDER BY ${sort === 'recent' ? rankOrder : resolveBookAliasSort(sort, 'b', order)} LIMIT ? OFFSET ?`,
      languages: `SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo, b.ext, b.lang, b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted FROM active_books b LEFT JOIN sources s ON s.id = b.source_id WHERE b.lang = ? ORDER BY ${sort === 'recent' ? rankOrder : resolveBookAliasSort(sort, 'b', order)} LIMIT ? OFFSET ?`
    };
    entry = {
      total: db.prepare(totalSql[facet]),
      items: db.prepare(itemsSql[facet])
    };
    _facetStmtCache.set(key, entry);
    if (_facetStmtCache.size > FACET_STMT_CACHE_MAX) {
      const oldest = _facetStmtCache.keys().next().value;
      if (oldest !== undefined) _facetStmtCache.delete(oldest);
    }
    return entry;
  }

  /**
   * Лёгкая выборка книг по фасету для рекомендаций.
   * Один SELECT без COUNT, без attachSeriesListsToBooks, без LEFT JOIN sources.
   * Поддерживает только sort='rating' и sort='recent'.
   */
  function getBooksByFacetLight(facet, value, limit = 8, sort = 'rating') {
    let resolved = String(value || '');
    if (facet === 'series') {
      resolved = resolveSeriesCatalogName(resolved);
    } else if (facet === 'authors') {
      /* book.authors is display text; authors.name is canonical (фамилия,имя,…). */
      resolved = resolveAuthorName(resolved) || resolved;
    }
    if (!resolved) return [];
    const key = `${facet}|${sort}`;
    let stmt = _recStmtCache.get(key);
    if (!stmt) {
      const ratingOrder = 'b.lib_rate DESC, b.title_sort ASC, b.id DESC';
      const recentOrder = "COALESCE(NULLIF(b.date, ''), b.imported_at) DESC, b.imported_at DESC, b.id DESC";
      const orderBy = sort === 'rating' ? ratingOrder : recentOrder;
      const sql = {
        authors: `SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo, b.ext, b.lang, b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted, b.date, b.imported_at AS importedAt FROM book_authors ba JOIN authors a ON a.id = ba.author_id JOIN active_books b ON b.id = ba.book_id WHERE ${authorAliasMatchSql('a')} GROUP BY b.id ORDER BY ${orderBy} LIMIT ?`,
        series: `SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo, b.ext, b.lang, b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted, b.date, b.imported_at AS importedAt FROM book_series bs JOIN series_catalog sc ON sc.id = bs.series_id JOIN active_books b ON b.id = bs.book_id WHERE sc.name = ? ORDER BY ${orderBy} LIMIT ?`,
        genres: `SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo, b.ext, b.lang, b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted, b.date, b.imported_at AS importedAt FROM book_genres bg JOIN genres_catalog g ON g.id = bg.genre_id JOIN active_books b ON b.id = bg.book_id WHERE g.name = ? ORDER BY ${orderBy} LIMIT ?`
      };
      if (!sql[facet]) return [];
      stmt = db.prepare(sql[facet]);
      _recStmtCache.set(key, stmt);
      if (_recStmtCache.size > REC_STMT_CACHE_MAX) {
        const oldest = _recStmtCache.keys().next().value;
        if (oldest !== undefined) _recStmtCache.delete(oldest);
      }
    }
    return stmt.all(resolved, limit).map(mapBookListRow);
  }

  function getBooksByFacetFiltered({
    facet, value, page = 1, pageSize = 24, sort = 'title', order = '', author = '', groupEditions = false,
    lang = '', langs = null, format = '', year = 0, minRate = 0, hasSeries = null, genre = '', hideReadUser = '',
    filterKey = ''
  }) {
    const offset = (page - 1) * pageSize;
    const extra = buildFacetExtraWhere({ lang, langs, format, year, minRate, hasSeries, genre, hideReadUser });
    const rankOrder = "COALESCE(s.flibusta_sidecar, 0) DESC, COALESCE(NULLIF(b.date, ''), b.imported_at) DESC, b.imported_at DESC, b.id DESC";
    const listOrder = sort === 'recent'
      ? rankOrder
      : facet === 'series' && sort === 'series'
        ? applyOrder(
          `CASE WHEN TRIM(COALESCE(bs.series_no, '')) GLOB '[0-9]*' AND TRIM(bs.series_no) != '' THEN CAST(TRIM(bs.series_no) AS INTEGER) ELSE 1000000000 END ASC, TRIM(COALESCE(bs.series_no, '')) ASC, b.title_sort ASC, b.id ASC`,
          order,
        )
        : resolveBookAliasSort(sort, 'b', order);

    let fromSql = '';
    const baseParams = [value];
    if (facet === 'authors') {
      fromSql = `FROM book_authors ba JOIN authors a ON a.id = ba.author_id JOIN active_books b ON b.id = ba.book_id LEFT JOIN sources s ON s.id = b.source_id WHERE ${authorAliasMatchSql('a')}`;
    } else if (facet === 'series') {
      const seriesJoin = author ? ' JOIN book_authors ba ON ba.book_id = b.id JOIN authors a ON a.id = ba.author_id' : '';
      const seriesWhere = author ? ` AND ${authorAliasMatchSql('a')}` : '';
      fromSql = `FROM book_series bs JOIN series_catalog sc ON sc.id = bs.series_id JOIN active_books b ON b.id = bs.book_id${seriesJoin} LEFT JOIN sources s ON s.id = b.source_id WHERE sc.name = ?${seriesWhere}`;
      if (author) baseParams.push(author);
    } else if (facet === 'genres') {
      fromSql = `FROM book_genres bg JOIN genres_catalog g ON g.id = bg.genre_id JOIN active_books b ON b.id = bg.book_id LEFT JOIN sources s ON s.id = b.source_id WHERE g.name = ?`;
    } else if (facet === 'languages') {
      // sargable (b.lang = ?): COALESCE(NULLIF(...)) = ? read and sorted the whole catalog (6 s)
      if (value === 'unknown') {
        fromSql = `FROM active_books b LEFT JOIN sources s ON s.id = b.source_id WHERE (b.lang IS NULL OR b.lang = '' OR b.lang = 'unknown')`;
        baseParams.length = 0;
      } else {
        fromSql = `FROM active_books b LEFT JOIN sources s ON s.id = b.source_id WHERE b.lang = ?`;
      }
    } else {
      return { total: 0, items: [] };
    }

    const whereParams = [...baseParams, ...extra.params];
    const groupKey = groupEditions ? editionKey('b') : 'b.id';
    const effectiveFilterKey = filterKey || `${groupEditions ? 'ed:' : ''}${lang}|${Array.isArray(langs) ? langs.join(',') : ''}|${format}|${year}|${minRate}|${hasSeries ?? ''}|${genre}|r:${hideReadUser}`;
    const totalKey = `${facet}|${value}|${author}|f:${effectiveFilterKey}`;
    let total = readTimedCache(facetDedupTotalCache, totalKey);
    if (total == null || !Number.isFinite(Number(total))) {
      total = Number(db.prepare(`SELECT COUNT(DISTINCT ${groupKey}) AS count ${fromSql}${extra.sql}`).get(...whereParams).count) || 0;
      writeTimedCache(facetDedupTotalCache, totalKey, total, FACET_DEDUP_TOTAL_TTL_MS, 400);
    }
    if (total === 0 || offset >= total) {
      return { total, items: [] };
    }

    const selectCols = facet === 'series'
      ? `b.id, b.title, b.authors, b.genres, sc.name AS series, bs.series_no AS seriesNo, b.ext, b.lang, b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted`
      : `b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo, b.ext, b.lang, b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted`;

    const items = db.prepare(`
      SELECT ${selectCols}${groupEditions ? ', MIN(b.id) AS leader' : ''}
      ${fromSql}${extra.sql}
      ${groupEditions ? 'GROUP BY ' + groupKey : ''}
      ORDER BY ${listOrder}
      LIMIT ? OFFSET ?
    `).all(...whereParams, pageSize, offset).map((row) => {
      const book = mapBookListRow(row);
      delete book.leader;
      return book;
    });

    attachSeriesListsToBooks(items);
    if (facet === 'series') {
      for (const b of items) {
        const match = Array.isArray(b.seriesList)
          ? b.seriesList.find((s) => s.name === value)
          : null;
        if (match) {
          b.series = match.name;
          b.seriesNo = match.seriesNo || '';
        } else {
          b.series = value;
        }
      }
    }
    if (groupEditions) attachEditionCounts(items);
    return { total, items };
  }

  /**
   * Books of one language, unfiltered: total from the per-language counters, items by walking `books` in the
   * sort-index order through the id projection (see searchCatalog) with a sargable `lang = ?` — the old
   * `COALESCE(NULLIF(lang, ''), 'unknown') = ?` could use no index and took 6 s for `ru`.
   */
  function getLanguageFacetPage(value, sort, order, page, pageSize) {
    const offset = (page - 1) * pageSize;
    const unknown = value === 'unknown';
    const projectionFresh = isActiveBooksProjectionFresh();
    const from = projectionFresh ? BROWSE_FROM_PROJECTION : 'active_books b';
    const rankOrder = "COALESCE(s.flibusta_sidecar, 0) DESC, COALESCE(NULLIF(b.date, ''), b.imported_at) DESC, b.imported_at DESC, b.id DESC";
    const orderBy = sort === 'recent' && enabledSourcesHaveMixedSidecarFlag()
      ? applyOrder(rankOrder, order)
      : resolveBookAliasSort(sort, 'b', order);
    const where = unknown ? "(b.lang IS NULL OR b.lang = '' OR b.lang = 'unknown')" : 'b.lang = ?';
    const params = unknown ? [] : [value];
    let total = languageBookTotal(value);
    if (total == null) {
      total = Number(db.prepare(`SELECT COUNT(*) AS count FROM active_books b WHERE ${where}`).get(...params).count) || 0;
    }
    if (total === 0 || offset >= total) return { total, items: [] };
    const items = db.prepare(`
      SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo, b.ext, b.lang, b.lib_rate AS libRate,
             b.archive_name AS archiveName, b.deleted
      FROM ${from} LEFT JOIN sources s ON s.id = b.source_id
      WHERE ${where}
      ORDER BY ${orderBy}
      LIMIT ? OFFSET ?`).all(...params, pageSize, offset).map(mapBookListRow);
    attachSeriesListsToBooks(items);
    return { total, items };
  }

  function getBooksByFacet({
    facet, value, page = 1, pageSize = 24, sort = 'title', order = '', author = '', groupEditions = false,
    lang = '', langs = null, format = '', year = 0, minRate = 0, hasSeries = null, genre = '', hideReadUser = ''
  } = {}) {
    if (facet === 'series') {
      value = resolveSeriesCatalogName(String(value || ''));
    } else if (facet === 'authors') {
      value = resolveAuthorName(String(value || '')) || String(value || '');
    }
    const seriesFlag = hasSeries === 0 || hasSeries === 1 ? hasSeries : parseHasSeries(hasSeries);
    const genreKey = parseGenreList(genre).join(',');
    const langList = Array.isArray(langs) ? langs : [];
    const extra = buildFacetExtraWhere({ lang, langs: langList, format, year, minRate, hasSeries: seriesFlag, genre: genreKey, hideReadUser });
    const filterKey = `${groupEditions ? "ed:" : ""}${lang}|${langList.join(',')}|${format}|${year}|${minRate}|${seriesFlag ?? ''}|${genreKey}|r:${hideReadUser}`;
    const cacheKey = `${facet}|${value}|${sort}|${order}|${page}|${pageSize}|${author}|f:${filterKey}`;
    const cached = readTimedCache(facetBooksCache, cacheKey);
    if (cached) return cached;
    const offset = (page - 1) * pageSize;

    if (facet === 'languages' && String(value) !== 'unknown' && /^[a-z]{2,8}$/.test(String(value || ''))) {
      /* A language facet IS plain browse with `lang = value` (+ the page filters): the id-projection plan and the
         memoized total instead of COUNT(DISTINCT) + a full sort (6.5 s for `ru` with a profile language). */
      const result = searchCatalog({
        query: '', groupEditions, page, pageSize, sort, order, genre: genreKey, genreMode: 'or',
        lang: String(value), langs: langList, format, year, minRate, hasSeries: seriesFlag, hideReadUser
      });
      const out = { total: result.total, items: result.items };
      writeTimedCache(facetBooksCache, cacheKey, out, FACET_CACHE_TTL_MS, 120);
      return out;
    }

    const genreBrowse = facet === 'genres' && !author ? resolveGenreFacetBrowseArgs(value, genreKey) : null;
    if (genreBrowse) {
      /* A genre facet IS plain browse with `genre = value` (+ page filters): uses `active_book_ids` projection,
         `genreDrivenBrowse`, query-worker warming (`warmBrowseTotal` / `warmBrowsePage`), and tail-flip
         instead of synchronous `getBooksByFacetFiltered` with two TEMP B-TREEs. */
      const result = searchCatalog({
        query: '', groupEditions, page, pageSize, sort, order,
        genre: genreBrowse.genre, genreMode: genreBrowse.genreMode,
        lang, langs: langList, format, year, minRate, hasSeries: seriesFlag, hideReadUser
      });
      const out = { total: result.total, items: result.items };
      writeTimedCache(facetBooksCache, cacheKey, out, FACET_CACHE_TTL_MS, 120);
      return out;
    }

    if (extra.active || groupEditions) {
      const result = getBooksByFacetFiltered({
        facet, value, page, pageSize, sort, order, author,
        lang, langs: langList, format, year, minRate, hasSeries: seriesFlag, genre: genreKey, hideReadUser, groupEditions,
        filterKey
      });
      writeTimedCache(facetBooksCache, cacheKey, result, FACET_CACHE_TTL_MS, 120);
      return result;
    }

    if (facet === 'languages') {
      const result = getLanguageFacetPage(value, sort, order, page, pageSize);
      writeTimedCache(facetBooksCache, cacheKey, result, FACET_CACHE_TTL_MS, 120);
      return result;
    }

    const stmts = _getFacetStmts(facet, sort, order, author);
    if (!stmts.total) return { total: 0, items: [] };

    const totalKey = `${facet}|${value}|${author}`;
    let total = readTimedCache(facetDedupTotalCache, totalKey);
    if (total == null || !Number.isFinite(Number(total))) {
      // book_count в catalog-таблицах — предрассчитанный COUNT по active_books.
      // Для authors/genres/series без доп. фильтра — мгновенный PK-lookup.
      if (!author && facet === 'authors') {
        total = stmts.total.get(value).count;
      } else if (!author && (facet === 'genres' || facet === 'series')) {
        const catalogTable = facet === 'genres' ? 'genres_catalog' : 'series_catalog';
        total = db.prepare(`SELECT book_count AS c FROM ${catalogTable} WHERE name = ?`).get(value)?.c ?? 0;
      } else {
        total = author ? stmts.total.get(value, author).count : stmts.total.get(value).count;
      }
      writeTimedCache(facetDedupTotalCache, totalKey, total, FACET_DEDUP_TOTAL_TTL_MS, 400);
    }

    const items = author
      ? stmts.items.all(value, author, pageSize, offset).map(mapBookListRow)
      : stmts.items.all(value, pageSize, offset).map(mapBookListRow);
    attachSeriesListsToBooks(items);
    if (facet === 'series') {
      for (const b of items) {
        const match = Array.isArray(b.seriesList)
          ? b.seriesList.find((s) => s.name === value)
          : null;
        if (match) {
          b.series = match.name;
          b.seriesNo = match.seriesNo || '';
        } else {
          b.series = value;
        }
      }
    }
    const result = { total, items };
    writeTimedCache(facetBooksCache, cacheKey, result, FACET_CACHE_TTL_MS, 120);
    return result;
  }

  async function getBooksByFacetFilteredAsync({
    facet, value, page = 1, pageSize = 24, sort = 'title', order = '', author = '', groupEditions = false,
    lang = '', langs = null, format = '', year = 0, minRate = 0, hasSeries = null, genre = '', hideReadUser = '',
    filterKey = ''
  }) {
    const revision = facetRevision;
    const offset = (page - 1) * pageSize;
    const extra = buildFacetExtraWhere({ lang, langs, format, year, minRate, hasSeries, genre, hideReadUser });
    const rankOrder = "COALESCE(s.flibusta_sidecar, 0) DESC, COALESCE(NULLIF(b.date, ''), b.imported_at) DESC, b.imported_at DESC, b.id DESC";
    const listOrder = sort === 'recent'
      ? rankOrder
      : facet === 'series' && sort === 'series'
        ? applyOrder(
          `CASE WHEN TRIM(COALESCE(bs.series_no, '')) GLOB '[0-9]*' AND TRIM(bs.series_no) != '' THEN CAST(TRIM(bs.series_no) AS INTEGER) ELSE 1000000000 END ASC, TRIM(COALESCE(bs.series_no, '')) ASC, b.title_sort ASC, b.id ASC`,
          order,
        )
        : resolveBookAliasSort(sort, 'b', order);

    let fromSql = '';
    const baseParams = [value];
    if (facet === 'authors') {
      fromSql = `FROM book_authors ba JOIN authors a ON a.id = ba.author_id JOIN active_books b ON b.id = ba.book_id LEFT JOIN sources s ON s.id = b.source_id WHERE ${authorAliasMatchSql('a')}`;
    } else if (facet === 'series') {
      const seriesJoin = author ? ' JOIN book_authors ba ON ba.book_id = b.id JOIN authors a ON a.id = ba.author_id' : '';
      const seriesWhere = author ? ` AND ${authorAliasMatchSql('a')}` : '';
      fromSql = `FROM book_series bs JOIN series_catalog sc ON sc.id = bs.series_id JOIN active_books b ON b.id = bs.book_id${seriesJoin} LEFT JOIN sources s ON s.id = b.source_id WHERE sc.name = ?${seriesWhere}`;
      if (author) baseParams.push(author);
    } else if (facet === 'genres') {
      fromSql = `FROM book_genres bg JOIN genres_catalog g ON g.id = bg.genre_id JOIN active_books b ON b.id = bg.book_id LEFT JOIN sources s ON s.id = b.source_id WHERE g.name = ?`;
    } else if (facet === 'languages') {
      if (value === 'unknown') {
        fromSql = `FROM active_books b LEFT JOIN sources s ON s.id = b.source_id WHERE (b.lang IS NULL OR b.lang = '' OR b.lang = 'unknown')`;
        baseParams.length = 0;
      } else {
        fromSql = `FROM active_books b LEFT JOIN sources s ON s.id = b.source_id WHERE b.lang = ?`;
      }
    } else {
      return { total: 0, items: [] };
    }

    const whereParams = [...baseParams, ...extra.params];
    const groupKey = groupEditions ? editionKey('b') : 'b.id';
    const effectiveFilterKey = filterKey || `${groupEditions ? 'ed:' : ''}${lang}|${Array.isArray(langs) ? langs.join(',') : ''}|${format}|${year}|${minRate}|${hasSeries ?? ''}|${genre}|r:${hideReadUser}`;
    const totalKey = `${facet}|${value}|${author}|f:${effectiveFilterKey}`;
    let total = readTimedCache(facetDedupTotalCache, totalKey);
    if (total == null || !Number.isFinite(Number(total))) {
      const totalSql = `SELECT COUNT(DISTINCT ${groupKey}) AS count ${fromSql}${extra.sql}`;
      const row = await queryAsync(totalSql, whereParams, {
        mode: 'get',
        lane: 'heavy',
        requestBound: true
      });
      total = Number(row?.count) || 0;
      if (revision === facetRevision) writeTimedCache(facetDedupTotalCache, totalKey, total, FACET_DEDUP_TOTAL_TTL_MS, 400);
    }
    if (total === 0 || offset >= total) {
      return { total, items: [] };
    }

    const selectCols = facet === 'series'
      ? `b.id, b.title, b.authors, b.genres, sc.name AS series, bs.series_no AS seriesNo, b.ext, b.lang, b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted`
      : `b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo, b.ext, b.lang, b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted`;

    const itemsSql = `
      SELECT ${selectCols}${groupEditions ? ', MIN(b.id) AS leader' : ''}
      ${fromSql}${extra.sql}
      ${groupEditions ? 'GROUP BY ' + groupKey : ''}
      ORDER BY ${listOrder}
      LIMIT ? OFFSET ?
    `;
    const itemsParams = [...whereParams, pageSize, offset];
    const rawRows = await queryAsync(itemsSql, itemsParams, {
      mode: 'all',
      lane: 'interactive',
      requestBound: true
    });
    const items = (rawRows || []).map((row) => {
      const book = mapBookListRow(row);
      delete book.leader;
      return book;
    });

    attachSeriesListsToBooks(items);
    if (facet === 'series') {
      for (const b of items) {
        const match = Array.isArray(b.seriesList)
          ? b.seriesList.find((s) => s.name === value)
          : null;
        if (match) {
          b.series = match.name;
          b.seriesNo = match.seriesNo || '';
        } else {
          b.series = value;
        }
      }
    }
    if (groupEditions) attachEditionCounts(items);
    return { total, items };
  }

  /**
   * Direct async facet page loader: delegates `languages` and `genres` facets directly to
   * `searchCatalogAsync` and runs filtered/grouped `authors`/`series` facet queries on the
   * query worker without relying on two-step memo pre-warming.
   */
  async function getFacetPageAsync({
    facet, value, page = 1, pageSize = 24, sort = 'title', order = '', author = '', groupEditions = false,
    lang = '', langs = null, format = '', year = 0, minRate = 0, hasSeries = null, genre = '', hideReadUser = ''
  } = {}) {
    const revision = facetRevision;
    let v = String(value || '');
    if (facet === 'series') {
      v = resolveSeriesCatalogName(v);
    } else if (facet === 'authors') {
      v = resolveAuthorName(v) || v;
    }
    const seriesFlag = hasSeries === 0 || hasSeries === 1 ? hasSeries : parseHasSeries(hasSeries);
    const genreKey = parseGenreList(genre).join(',');
    const langList = Array.isArray(langs) ? langs : [];
    const extra = buildFacetExtraWhere({ lang, langs: langList, format, year, minRate, hasSeries: seriesFlag, genre: genreKey, hideReadUser });
    const filterKey = `${groupEditions ? 'ed:' : ''}${lang}|${langList.join(',')}|${format}|${year}|${minRate}|${seriesFlag ?? ''}|${genreKey}|r:${hideReadUser}`;
    const cacheKey = `${facet}|${v}|${sort}|${order}|${page}|${pageSize}|${author}|f:${filterKey}`;
    const cached = readTimedCache(facetBooksCache, cacheKey);
    if (cached) return cached;

    if (searchCatalogAsync && facet === 'languages' && v !== 'unknown' && /^[a-z]{2,8}$/.test(v)) {
      const result = await searchCatalogAsync({
        query: '', groupEditions, page, pageSize, sort, order, genre: genreKey, genreMode: 'or',
        lang: v, langs: langList, format, year, minRate, hasSeries: seriesFlag, hideReadUser
      });
      const out = { total: result.total, items: result.items };
      if (revision === facetRevision) writeTimedCache(facetBooksCache, cacheKey, out, FACET_CACHE_TTL_MS, 120);
      return out;
    }

    const genreBrowse = searchCatalogAsync && facet === 'genres' && !author
      ? resolveGenreFacetBrowseArgs(v, genreKey)
      : null;
    if (genreBrowse) {
      const result = await searchCatalogAsync({
        query: '', groupEditions, page, pageSize, sort, order,
        genre: genreBrowse.genre, genreMode: genreBrowse.genreMode,
        lang, langs: langList, format, year, minRate, hasSeries: seriesFlag, hideReadUser
      });
      const out = { total: result.total, items: result.items };
      if (revision === facetRevision) writeTimedCache(facetBooksCache, cacheKey, out, FACET_CACHE_TTL_MS, 120);
      return out;
    }

    if (extra.active || groupEditions) {
      const result = await getBooksByFacetFilteredAsync({
        facet, value: v, page, pageSize, sort, order, author,
        lang, langs: langList, format, year, minRate, hasSeries: seriesFlag, genre: genreKey, hideReadUser, groupEditions,
        filterKey
      });
      if (revision === facetRevision) writeTimedCache(facetBooksCache, cacheKey, result, FACET_CACHE_TTL_MS, 120);
      return result;
    }

    return getBooksByFacet({
      facet, value: v, page, pageSize, sort, order, author,
      lang, langs: langList, format, year, minRate, hasSeries: seriesFlag, genre: genreKey, hideReadUser, groupEditions
    });
  }

  /**
   * Параллельные HTTP-запросы к одной странице фасета (двойной клик, префетч) — один тяжёлый запрос к SQLite.
   */
  async function getBooksByFacetCoalesced({
    facet, value, page = 1, pageSize = 24, sort = 'title', order = '', author = '', groupEditions = false,
    lang = '', langs = null, format = '', year = 0, minRate = 0, hasSeries = null, genre = '', hideReadUser = ''
  } = {}) {
    let v = String(value || '');
    if (facet === 'series') {
      v = resolveSeriesCatalogName(v);
    } else if (facet === 'authors') {
      v = resolveAuthorName(v) || v;
    }
    const seriesFlag = hasSeries === 0 || hasSeries === 1 ? hasSeries : parseHasSeries(hasSeries);
    const genreKey = parseGenreList(genre).join(',');
    const langList = Array.isArray(langs) ? langs : [];
    const filterKey = `${groupEditions ? "ed:" : ""}${lang}|${langList.join(',')}|${format}|${year}|${minRate}|${seriesFlag ?? ''}|${genreKey}|r:${hideReadUser}`;
    const cacheKey = `${facet}|${v}|${sort}|${order}|${page}|${pageSize}|${author}|f:${filterKey}`;
    const cached = readTimedCache(facetBooksCache, cacheKey);
    if (cached) return cached;
    let shared = facetBooksInflight.get(cacheKey);
    if (!shared) {
      // A shared read cannot belong to the first HTTP client.
      shared = withQueryContext({}, () => getFacetPageAsync({
        facet, value: v, page, pageSize, sort, order, author,
        lang, langs: langList, format, year, minRate, hasSeries: seriesFlag, genre: genreKey, hideReadUser, groupEditions
      })).finally(() => {
        if (facetBooksInflight.get(cacheKey) === shared) facetBooksInflight.delete(cacheKey);
      });
      facetBooksInflight.set(cacheKey, shared);
    }
    const result = await shared;
    const again = readTimedCache(facetBooksCache, cacheKey);
    return again || result;
  }

  function mapAuthorPageBookRow(row) {
    const bookRow = {
      id: row.id,
      title: row.title,
      authors: row.authors,
      genres: row.genres,
      series: row.series,
      seriesNo: row.seriesNo,
      ext: row.ext,
      lang: row.lang,
      libRate: row.libRate,
      archiveName: row.archiveName
    };
    const book = mapBookListRow(bookRow);
    book._sortDate = row.sortDate || row.importedAt || '';
    book._seriesIndex = row.seriesIndex != null && row.seriesIndex !== '' ? row.seriesIndex : '';
    return book;
  }

  function getAuthorGroupedFetchLimit(authorName, totalBooks) {
    if (totalBooks <= 0) return 0;
    _stmtAuthorGroupedRowCount ??= db.prepare(`
      SELECT COUNT(*) AS c
      FROM book_authors ba
      JOIN authors a ON a.id = ba.author_id
      JOIN active_books b ON b.id = ba.book_id
      LEFT JOIN book_series bs ON bs.book_id = b.id
      WHERE ${authorAliasMatchSql('a')}
    `);
    const expanded = _stmtAuthorGroupedRowCount.get(authorName)?.c ?? totalBooks;
    return Math.min(AUTHOR_GROUPED_FETCH_CAP, Math.max(expanded, totalBooks, 1));
  }

  /** Книги автора: серии (по порядку каталога) и книги вне серий. */
  function getAuthorBooksGrouped(authorName, sort = 'title', order = '', { page = 1, pageSize = 48, langs = null, hideReadUser = '' } = {}) {
    void page;
    void pageSize;
    const langList = Array.isArray(langs) ? langs : [];
    const hideRead = buildHideReadFilterSql(hideReadUser);
    const clauses = [languageFilterClause('b.lang', '', langList), hideRead && {
      where: hideRead.where.replace(/active_books\./g, 'b.'),
      params: hideRead.params
    }].filter(Boolean);
    const langClause = clauses.length
      ? { where: clauses.map((c) => c.where).join(' AND '), params: clauses.flatMap((c) => c.params) }
      : null;
    const cacheKey = `${authorName}|${sort}|${order}|${langList.join(',')}|r:${hideReadUser}`;
    const cached = readTimedCache(authorGroupedCache, cacheKey);
    if (cached) return cached;
    const langSql = langClause ? ` AND ${langClause.where}` : '';
    const langParams = langClause ? langClause.params : [];
    _stmtAuthorGroupedTotal ??= db.prepare(`
      SELECT COUNT(DISTINCT ba.book_id) AS c
      FROM book_authors ba
      JOIN authors a ON a.id = ba.author_id
      JOIN active_books b ON b.id = ba.book_id
      WHERE ${authorAliasMatchSql('a')}
    `);
    const totalBooks = langClause
      ? (db.prepare(`
          SELECT COUNT(DISTINCT ba.book_id) AS c
          FROM book_authors ba
          JOIN authors a ON a.id = ba.author_id
          JOIN active_books b ON b.id = ba.book_id
          WHERE ${authorAliasMatchSql('a')}${langSql}
        `).get(authorName, ...langParams)?.c ?? 0)
      : (_stmtAuthorGroupedTotal.get(authorName)?.c ?? 0);
    // Guard: если у автора нет книг — не гоняем тяжёлые SQL-запросы через active_books VIEW.
    if (totalBooks === 0) {
      const empty = { series: [], standaloneBooks: [], total: 0 };
      writeTimedCache(authorGroupedCache, cacheKey, empty, AUTHOR_GROUPED_CACHE_TTL_MS, 20);
      return empty;
    }
    const authorBooksFrom = `
        FROM book_authors ba
        JOIN authors a ON a.id = ba.author_id
        JOIN active_books b ON b.id = ba.book_id
        LEFT JOIN book_series bs ON bs.book_id = b.id
        LEFT JOIN series_catalog s ON s.id = bs.series_id
        LEFT JOIN sources src ON src.id = b.source_id
        WHERE ${authorAliasMatchSql('a')}
    `;

    const fetchLimit = getAuthorGroupedFetchLimit(authorName, totalBooks);

    const rows = db.prepare(`
      SELECT
        b.id, b.title, b.authors, b.genres, b.series,
        COALESCE(NULLIF(bs.series_no, ''), b.series_no) AS seriesNo,
        b.ext, b.lang, b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted,
        s.name AS seriesCatalogName,
        COALESCE(s.display_name, s.name) AS seriesDisplayName,
        COALESCE(NULLIF(bs.series_no, ''), b.series_index) AS seriesIndex,
        b.imported_at AS importedAt,
        COALESCE(NULLIF(b.date, ''), b.imported_at) AS sortDate,
        b.series_sort AS seriesSort,
        COALESCE(s.sort_name, s.name, '') AS seriesNameSort,
        b.title_sort AS titleSort, ${editionKey('b')} AS workKey
      ${authorBooksFrom}${langSql}
      ORDER BY
        CASE WHEN s.name IS NULL THEN 1 ELSE 0 END ASC,
        b.series_sort ASC,
        COALESCE(s.sort_name, s.name, '') ASC,
        b.series_index ASC,
        b.title_sort ASC,
        b.id DESC
      LIMIT ?
    `).all(authorName, ...langParams, fetchLimit);

    const seriesOrder = db.prepare(`
      SELECT s.name AS name, COALESCE(s.display_name, s.name) AS displayName, MIN(b.series_sort) AS seriesSortMin,
        s.book_count AS seriesTotal
      FROM book_authors ba
      JOIN authors a ON a.id = ba.author_id
      JOIN active_books b ON b.id = ba.book_id
      JOIN book_series bs ON bs.book_id = b.id
      JOIN series_catalog s ON s.id = bs.series_id
      WHERE ${authorAliasMatchSql('a')}${langSql}
      GROUP BY s.id, s.name, s.display_name, s.sort_name
      ORDER BY seriesSortMin ASC, COALESCE(s.sort_name, s.name) ASC
    `).all(authorName, ...langParams);

    const bySeries = new Map();
    const standalone = [];
    // Rows with a series come first. A standalone copy of a series book belongs in its switcher.
    const works = new Set();

    for (const row of rows) {
      const key = row.seriesCatalogName;
      if (!key && works.has(row.workKey)) continue;
      works.add(row.workKey);
      if (!key) {
        standalone.push(mapAuthorPageBookRow(row));
      } else {
        if (!bySeries.has(key)) {
          bySeries.set(key, { displayName: row.seriesDisplayName || key, books: [], seen: new Set(), ids: new Set() });
        }
        const g = bySeries.get(key);
        const book = mapAuthorPageBookRow(row);
        g.ids.add(book.id);
        if (!g.seen.has(row.workKey)) {
          g.seen.add(row.workKey);
          g.books.push(book);
        }
      }
    }

    let series = seriesOrder
      .map(({ name, displayName, seriesTotal }) => {
        const entry = buildAuthorSeriesGroupEntry(name, displayName, bySeries.get(name), sort, order);
        // Авторская серия: автор есть у всех книг серии. Иначе — межавторская/издательская.
        if (entry) entry.authorSeries = !(Number(seriesTotal) > bySeries.get(name).ids.size);
        return entry;
      })
      .filter(Boolean);

    const orderedNames = new Set(series.map((s) => s.name));
    const extraNames = [...bySeries.keys()].filter((n) => !orderedNames.has(n)).sort();
    for (const name of extraNames) {
      const entry = buildAuthorSeriesGroupEntry(name, null, bySeries.get(name), sort, order);
      if (entry) {
        entry.authorSeries = true;
        series.push(entry);
      }
    }

    series = orderAuthorSeriesGroups(series, sort, order);
    /* Additive `books` on each series — used by Flibusta-style list view; series cards use bookCount. */
    const seriesOut = series.map(({ name, displayName, books, authorSeries, _latestMs: _m }) => ({
      name,
      displayName,
      bookCount: books.length,
      authorSeries,
      books
    }));

    attachSeriesListsToBooks(standalone);
    const standaloneBooks = applyAuthorPageBookSort(standalone, sort, order).map(stripAuthorPageBookMeta);
    const result = { series: seriesOut, standaloneBooks, total: rows.length < AUTHOR_GROUPED_FETCH_CAP ? works.size : totalBooks };
    writeTimedCache(authorGroupedCache, cacheKey, result, AUTHOR_GROUPED_CACHE_TTL_MS, 20);
    return result;
  }

  /**
   * То же, что getAuthorBooksGrouped, но параллельные запросы с тем же ключом ждут один расчёт.
   */
  async function getAuthorBooksGroupedCoalesced(authorName, sort = 'title', order = '', { page = 1, pageSize = 48, langs = null, hideReadUser = '' } = {}) {
    void page;
    void pageSize;
    const langList = Array.isArray(langs) ? langs : [];
    const cacheKey = `${authorName}|${sort}|${order}|${langList.join(',')}|r:${hideReadUser}`;
    const cached = readTimedCache(authorGroupedCache, cacheKey);
    if (cached) return cached;
    let shared = authorGroupedInflight.get(cacheKey);
    if (!shared) {
      shared = new Promise((resolve, reject) => {
        setImmediate(() => {
          try {
            resolve(getAuthorBooksGrouped(authorName, sort, order, { page, pageSize, langs: langList, hideReadUser }));
          } catch (err) {
            reject(err);
          } finally {
            authorGroupedInflight.delete(cacheKey);
          }
        });
      });
      authorGroupedInflight.set(cacheKey, shared);
    }
    const result = await shared;
    const again = readTimedCache(authorGroupedCache, cacheKey);
    return again || result;
  }

  function getAuthorFlibustaSourceId(authorName) {
    _stmtAuthorFlibustaSourceId ??= db.prepare(`
      SELECT b.source_id AS sourceId
      FROM book_authors ba
      JOIN authors a ON a.id = ba.author_id
      JOIN active_books b ON b.id = ba.book_id
      JOIN sources s ON s.id = b.source_id
      WHERE ${authorAliasMatchSql('a')}
      ORDER BY COALESCE(s.flibusta_sidecar, 0) DESC, b.id
      LIMIT 1
    `);
    const row = _stmtAuthorFlibustaSourceId.get(authorName);
    return row?.sourceId != null ? row.sourceId : null;
  }

  function getAllBookIdsByFacet(facet, value, { langs = null } = {}) {
    if (facet === 'series') {
      value = resolveSeriesCatalogName(String(value || ''));
    } else if (facet === 'authors') {
      value = resolveAuthorName(String(value || '')) || String(value || '');
    }
    const langClause = languageFilterClause('b.lang', '', langs);
    const langSql = langClause ? ` AND ${langClause.where}` : '';
    const langParams = langClause ? langClause.params : [];
    const queries = {
      authors: `
        SELECT b.id FROM book_authors ba
        JOIN authors a ON a.id = ba.author_id
        JOIN active_books b ON b.id = ba.book_id
        WHERE ${authorAliasMatchSql('a')}${langSql}
        GROUP BY b.id
        ORDER BY MIN(b.series_sort) ASC, CAST(MIN(b.series_index) AS INTEGER) ASC, MIN(b.title_sort) ASC`,
      series: `
        SELECT b.id FROM book_series bs
        JOIN series_catalog s ON s.id = bs.series_id
        JOIN active_books b ON b.id = bs.book_id
        WHERE s.name = ?${langSql}
        ORDER BY CAST(bs.series_no AS INTEGER) ASC, b.title_sort ASC`
    };
    const query = queries[facet];
    if (!query) return [];
    return db.prepare(query).all(value, ...langParams).map((row) => row.id);
  }

  /**
   * Дешёвая оценка размера фасета (книг): из предрассчитанного book_count
   * (authors/series_catalog/genres_catalog) либо индексированного COUNT по языку.
   * Нужна, чтобы не строить тяжёлые панели «связанных» для гигантских фасетов.
   */
  function facetEntityBookCount(facet, v) {
    try {
      if (facet === 'authors') {
        _stmtAuthorAliasBookCount ??= db.prepare(`
          SELECT COALESCE(SUM(a.book_count), 0) AS c
          FROM authors a
          WHERE ${authorAliasMatchSql('a')}
        `);
        return _stmtAuthorAliasBookCount.get(v)?.c ?? 0;
      }
      if (facet === 'series') {
        _stmtFacetCountSeries ??= db.prepare('SELECT book_count AS c FROM series_catalog WHERE name = ?');
        return _stmtFacetCountSeries.get(v)?.c ?? 0;
      }
      if (facet === 'genres') {
        _stmtFacetCountGenre ??= db.prepare('SELECT book_count AS c FROM genres_catalog WHERE name = ?');
        return _stmtFacetCountGenre.get(v)?.c ?? 0;
      }
      if (facet === 'languages') {
        const fast = languageBookTotal(v);
        if (fast != null) return fast;
        _stmtFacetCountLang ??= db.prepare("SELECT COUNT(*) AS c FROM active_books WHERE COALESCE(NULLIF(lang, ''), 'unknown') = ?");
        return _stmtFacetCountLang.get(v)?.c ?? 0;
      }
    } catch {
      /* при недоступности счётчика не блокируем — вернём 0 (guard не сработает) */
    }
    return 0;
  }

  function getFacetSummary(facet, value, { skipSeries = false } = {}) {
    let v = String(value || '');
    if (facet === 'series') {
      v = resolveSeriesCatalogName(String(value || ''));
    }
    const summaryKey = `${facet}|${v}${skipSeries ? '|noseries' : ''}`;
    const summaryHit = readTimedCache(facetSummaryCache, summaryKey);
    if (summaryHit) return summaryHit;

    // Если у фасета 0 книг — не гоняем SQL.
    const fbc = facetEntityBookCount(facet, v);
    if (fbc === 0) {
      writeTimedCache(facetSummaryCache, summaryKey, EMPTY_FACET_SUMMARY, FACET_SUMMARY_CACHE_TTL_MS, 150);
      return EMPTY_FACET_SUMMARY;
    }
    // Для огромных фасетов (жанр/язык на сотни тысяч книг) панели «связанных»
    // строить нельзя: GROUP BY по всему фасету — секунды синхронной блокировки.
    if (FACET_SUMMARY_MAX_BOOKS > 0 && fbc > FACET_SUMMARY_MAX_BOOKS) {
      writeTimedCache(facetSummaryCache, summaryKey, EMPTY_FACET_SUMMARY, FACET_SUMMARY_CACHE_TTL_MS, 150);
      return EMPTY_FACET_SUMMARY;
    }

    if (facet === 'authors') {
      const series = skipSeries ? [] : db.prepare(`
        SELECT s.name AS name, COALESCE(s.display_name, s.name) AS displayName, COUNT(*) AS bookCount
        FROM book_authors ba
        JOIN authors a ON a.id = ba.author_id
        JOIN active_books b ON b.id = ba.book_id
        JOIN book_series bs ON bs.book_id = b.id
        JOIN series_catalog s ON s.id = bs.series_id
        WHERE ${authorAliasMatchSql('a')}
        GROUP BY s.id, s.name
        ORDER BY bookCount DESC, MIN(b.series_sort) ASC, COALESCE(s.sort_name, s.name) ASC
        LIMIT 8
      `).all(v);

      const genres = db.prepare(`
        SELECT g.name AS name, COALESCE(g.display_name, g.name) AS displayName, COUNT(*) AS bookCount
        FROM book_authors ba
        JOIN authors a ON a.id = ba.author_id
        JOIN active_books b ON b.id = ba.book_id
        JOIN book_genres bg ON bg.book_id = b.id
        JOIN genres_catalog g ON g.id = bg.genre_id
        WHERE ${authorAliasMatchSql('a')}
        GROUP BY g.id, g.name, g.display_name
        ORDER BY bookCount DESC, COALESCE(g.sort_name, g.name) ASC
        LIMIT 8
      `).all(v);

      const authorSummary = {
        relatedTitle: t('facet.summaryAuthorSeries'),
        relatedPath: '/facet/series',
        relatedItems: series,
        secondaryTitle: t('facet.summaryAuthorGenres'),
        secondaryPath: '/facet/genres',
        secondaryItems: genres
      };
      writeTimedCache(facetSummaryCache, summaryKey, authorSummary, FACET_SUMMARY_CACHE_TTL_MS, 150);
      return authorSummary;
    }

    if (facet === 'series') {
      const authors = db.prepare(`
        SELECT a.name AS name, COALESCE(a.display_name, a.name) AS displayName, COUNT(*) AS bookCount
        FROM book_series bs
        JOIN series_catalog s ON s.id = bs.series_id
        JOIN active_books b ON b.id = bs.book_id
        JOIN book_authors ba ON ba.book_id = b.id
        JOIN authors a ON a.id = ba.author_id
        WHERE s.name = ?
        GROUP BY a.id, a.name
        ORDER BY bookCount DESC, MIN(b.author_sort) ASC, COALESCE(a.sort_name, a.name) ASC
        LIMIT 8
      `).all(v);

      const genres = db.prepare(`
        SELECT g.name AS name, COALESCE(g.display_name, g.name) AS displayName, COUNT(*) AS bookCount
        FROM book_series bs
        JOIN series_catalog s ON s.id = bs.series_id
        JOIN active_books b ON b.id = bs.book_id
        JOIN book_genres bg ON bg.book_id = b.id
        JOIN genres_catalog g ON g.id = bg.genre_id
        WHERE s.name = ?
        GROUP BY g.id, g.name, g.display_name
        ORDER BY bookCount DESC, COALESCE(g.sort_name, g.name) ASC
        LIMIT 8
      `).all(v);

      const seriesSummary = {
        relatedTitle: t('facet.summarySeriesAuthors'),
        relatedPath: '/facet/authors',
        relatedItems: authors,
        secondaryTitle: t('facet.summarySeriesGenres'),
        secondaryPath: '/facet/genres',
        secondaryItems: genres
      };
      writeTimedCache(facetSummaryCache, summaryKey, seriesSummary, FACET_SUMMARY_CACHE_TTL_MS, 150);
      return seriesSummary;
    }

    if (facet === 'genres') {
      const authors = db.prepare(`
        SELECT a.name AS name, COALESCE(a.display_name, a.name) AS displayName, COUNT(*) AS bookCount
        FROM book_genres bg
        JOIN genres_catalog g ON g.id = bg.genre_id
        JOIN active_books b ON b.id = bg.book_id
        JOIN book_authors ba ON ba.book_id = b.id
        JOIN authors a ON a.id = ba.author_id
        WHERE g.name = ?
        GROUP BY a.id, a.name
        ORDER BY bookCount DESC, MIN(b.author_sort) ASC, COALESCE(a.sort_name, a.name) ASC
        LIMIT 8
      `).all(v);

      const series = db.prepare(`
        SELECT s.name AS name, COALESCE(s.display_name, s.name) AS displayName, COUNT(*) AS bookCount
        FROM book_genres bg
        JOIN genres_catalog g ON g.id = bg.genre_id
        JOIN active_books b ON b.id = bg.book_id
        JOIN book_series bs ON bs.book_id = b.id
        JOIN series_catalog s ON s.id = bs.series_id
        WHERE g.name = ?
        GROUP BY s.id, s.name
        ORDER BY bookCount DESC, MIN(b.series_sort) ASC, COALESCE(s.sort_name, s.name) ASC
        LIMIT 8
      `).all(v);

      const genreSummary = {
        relatedTitle: t('facet.summaryGenreAuthors'),
        relatedPath: '/facet/authors',
        relatedItems: authors,
        secondaryTitle: t('facet.summaryGenreSeries'),
        secondaryPath: '/facet/series',
        secondaryItems: series
      };
      writeTimedCache(facetSummaryCache, summaryKey, genreSummary, FACET_SUMMARY_CACHE_TTL_MS, 150);
      return genreSummary;
    }

    if (facet === 'languages') {
      const genres = db.prepare(`
        SELECT g.name AS name, COALESCE(g.display_name, g.name) AS displayName, COUNT(*) AS bookCount
        FROM active_books b
        JOIN book_genres bg ON bg.book_id = b.id
        JOIN genres_catalog g ON g.id = bg.genre_id
        WHERE COALESCE(NULLIF(b.lang, ''), 'unknown') = ?
        GROUP BY g.id, g.name, g.display_name
        ORDER BY bookCount DESC, g.sort_name ASC
        LIMIT 8
      `).all(v);

      const authors = db.prepare(`
        SELECT a.name AS name, a.display_name AS displayName, COUNT(*) AS bookCount
        FROM active_books b
        JOIN book_authors ba ON ba.book_id = b.id
        JOIN authors a ON a.id = ba.author_id
        WHERE COALESCE(NULLIF(b.lang, ''), 'unknown') = ?
        GROUP BY a.id, a.name
        ORDER BY bookCount DESC, MIN(b.author_sort) ASC, COALESCE(a.sort_name, a.name) ASC
        LIMIT 8
      `).all(v);

      const langSummary = {
        relatedTitle: t('facet.summaryLangGenres'),
        relatedPath: '/facet/genres',
        relatedItems: genres,
        secondaryTitle: t('facet.summaryLangAuthors'),
        secondaryPath: '/facet/authors',
        secondaryItems: authors
      };
      writeTimedCache(facetSummaryCache, summaryKey, langSummary, FACET_SUMMARY_CACHE_TTL_MS, 150);
      return langSummary;
    }

    const emptySummary = {
      relatedTitle: '',
      relatedPath: '',
      relatedItems: [],
      secondaryTitle: '',
      secondaryPath: '',
      secondaryItems: []
    };
    writeTimedCache(facetSummaryCache, summaryKey, emptySummary, FACET_SUMMARY_CACHE_TTL_MS, 150);
    return emptySummary;
  }

  return {
    resetStatements,
    clearCaches,
    getBooksByFacetLight,
    getBooksByFacet,
    getFacetPageAsync,
    getBooksByFacetCoalesced,
    getAuthorBooksGrouped,
    getAuthorBooksGroupedCoalesced,
    getAuthorFlibustaSourceId,
    getAllBookIdsByFacet,
    facetEntityBookCount,
    getFacetSummary
  };
}
