import { runBackgroundTask } from './services/background-tasks.js';
import {
  db,
  getMeta,
  setMeta,
  isActiveBooksProjectionFresh,
  isBooksFtsUsable,
  catalogNameTokensReady,
  catalogLangCountsReady,
  CATALOG_LANG_KIND
} from './db.js';
import { languageFilterClause, resolveContentLangFilter } from './user-content-langs.js';
import { attachEditionCounts, editionKey, editionLeader } from './editions.js';
import { queryAsync } from './services/query-pool.js';
import { filterSearchContentTokens, normalizeLookalikeSortKey } from './search-normalize.js';
import { createSortKey, normalizeText, normalizeYo } from './text-normalize.js';
import {
  parseSearchOperator,
  matchesSearchValue,
  splitAuthorValues,
  formatSingleAuthorName,
  withAuthorDisplayNames,
  authorSearchName
} from './catalog-normalize.js';
import {
  applyDidYouMeanToQuery,
  buildOrderedTitleLikePattern,
  dedupeSearchBookItems,
  detectPreferredSearchField,
  isWeakBookSearchResult,
  rememberWarmSearchBooksPage,
  resolveSearchRouteField,
  takeWarmSearchBooksPage
} from './search-enhance.js';
import { PAGE_CACHE_TTL_MS } from './constants.js';
import { withGenreNameEn } from './genre-map.js';
import {
  parseGenreList,
  parseGenreMode,
  parseHasSeries,
  buildGenreFilterSql,
  buildCatalogExtraFilters,
  registerDistinctFormatsProvider
} from './inpx-filters.js';
import {
  authorColumnPrefixClause,
  buildAuthorWhereFromMatchedNames
} from './inpx-authors-match.js';
import {
  SELECTIVE_BROWSE_FILTER_RE,
  GENRE_DRIVEN_DEEP_OFFSET,
  appendBookFilterSql,
  browseWhere,
  genreDrivenBrowse,
  reverseOrderSql,
  resolveTailFlip
} from './inpx-search-filters.js';
import {
  isShortPrefixQuery,
  buildShortPrefixSearchPlan
} from './inpx-search-short.js';
import {
  FTS_RANK_WINDOW,
  ONLY_IDS_FAST_LIMIT,
  FTS_BOOK_PAGE_COLUMNS,
  FTS_COLUMN_PROP_MAP,
  escapeFts5Token,
  prepareSearchQueryInput,
  buildBooksFtsMatchQuery,
  buildTitleBoostExpr,
  buildFtsDirectSql,
  finalizeSearchBookPage,
  tokenizeUnicode61,
  buildJsFtsMatcher,
  matchesJsFts,
  titleBoostRank,
  compareSearchTie,
  stripSearchRankFields,
  sliceRankedFtsHits
} from './inpx-search-fts.js';
import {
  rebuildTitleTokenDictionary,
  findDidYouMeanSuggestions
} from './inpx-search-didyoumean.js';

/**
 * A healthy FTS miss is authoritative. Falling through to a multi-column LIKE
 * scan on 500k+ books blocks the Node event loop for several seconds. Keep the
 * legacy behaviour available only as an explicit emergency compatibility flag.
 */
const BOOKS_FTS_ZERO_MATCH_LIKE_FALLBACK = process.env.BOOKS_FTS_ZERO_MATCH_LIKE_FALLBACK === '1';
/**
 * Book LIKE fallback (`*contains`, dirty FTS) never scans the whole catalog in one
 * statement: `books` is read in rowid chunks until this budget is spent (a rare
 * needle on 700k books was a 21 s event-loop stall). Word-prefix hits still come
 * from FTS and the author index, so the budget only limits mid-word matches.
 */
function searchLikeScanBudgetMs() {
  const raw = process.env.SEARCH_LIKE_SCAN_BUDGET_MS;
  return raw == null || raw === '' ? 300 : Math.max(0, Number(raw) || 0);
}
const SEARCH_LIKE_SCAN_CHUNK = 20_000;
/**
 * Legacy empty-result recovery re-runs corrected book search plus author/series
 * scans synchronously. The search overview already supplies those section
 * totals, so keep that expensive duplicate work opt-in on large NAS catalogs.
 */
const SEARCH_SYNC_EMPTY_RECOVERY = process.env.SEARCH_SYNC_EMPTY_RECOVERY === '1';

export const BROWSE_FROM_PROJECTION = 'books b CROSS JOIN active_book_ids visible ON visible.book_id = b.id';
const SMALL_PROJECTION = 'active_book_ids visible CROSS JOIN books b ON b.id = visible.book_id';

function browseSource(projected) {
  if (!projected) return 'active_books b';
  // When a large source is disabled, an ordered books scan can exhaust the
  // entire library before filling one page. Bound both the probe and the sort.
  return db.prepare('SELECT 1 FROM active_book_ids LIMIT 1 OFFSET 512').get()
    ? BROWSE_FROM_PROJECTION : SMALL_PROJECTION;
}

export function createInpxSearchStore({
  applyOrder,
  resolveSort,
  resolveBookAliasSort,
  mapBookListRow, getBooksByIds,
  attachSeriesListsToBooks,
  findAuthorNamesForBookSearch,
  findAuthorsBySurnameToken,
  resolveAuthorSeriesQuerySplits,
  langFilterIsBroad,
  listAuthors,
  listSeries,
  listGenres,
  listLanguages,
  getExcludedGenreSet,
  getRuntimeQueryCacheGeneration,
  warmFollowingWindow
}) {
const pageAnchors = new Map();
function clearBrowseTotalMemo() {
  pageAnchors.clear();
  _browseTotalMemo.clear();
  _browseTotalInflight.clear();
  _unfilteredExcessDelta = null;
}

const _userCacheInvalidationHooks = [];

/** Drop only memo entries whose filter params mention this username (the hide-read filter). */
function invalidateBrowseTotalMemoForUser(username) {
  const u = String(username || '').trim();
  if (!u) return;
  const quoted = JSON.stringify(u);
  for (const cache of [
    _browseTotalMemo, _browseTotalInflight,
    _browsePageMemo, _browsePageInflight,
    _ftsSearchMemo, _ftsSearchInflight
  ]) {
    for (const key of cache.keys()) {
      if (key.includes(quoted)) cache.delete(key);
    }
  }
  for (const hook of _userCacheInvalidationHooks) {
    try { hook(u); } catch { /* ignore */ }
  }
}

  // A single visible book contributes either a distinct work or one excess edition.
  // Read both states under the metadata writer lock, using the same identity as browse.
  function editionContribution(id) {
    if (_unfilteredExcessDelta?.key !== `${getRuntimeQueryCacheGeneration()}|p` ||
        !isActiveBooksProjectionFresh() ||
        !db.prepare("SELECT 1 FROM sqlite_schema WHERE name='idx_books_author_title_id'").get()) return null;
    const row = db.prepare(`SELECT EXISTS (
      SELECT 1 FROM books d INDEXED BY idx_books_author_title_id
      CROSS JOIN active_book_ids v ON v.book_id = d.id
      WHERE d.author_sort = b.author_sort AND d.title_sort = b.title_sort AND d.id <> b.id
        AND b.author_sort <> '' AND b.title_sort <> '' AND ${editionKey('d')} = ${editionKey('b')}
    ) AS excess FROM books b CROSS JOIN active_book_ids a ON a.book_id = b.id WHERE b.id = ?`).get(String(id));
    return { excess: row?.excess ?? 0, works: row ? 1 - row.excess : 0 };
  }

  function clearRuntimeCaches(edit) {
    const key = 'ed:catalog_active_books||[]';
    const hit = _browseTotalMemo.get(key);
    const previous = _unfilteredExcessDelta;
    clearBrowseTotalMemo();
    if (edit?.before && edit.after && previous?.key === `${getRuntimeQueryCacheGeneration() - 1}|p`) {
      const excess = previous.excess + edit.after.excess - edit.before.excess;
      if (excess >= 0) {
        _unfilteredExcessDelta = { key: `${getRuntimeQueryCacheGeneration()}|p`, excess };
        if (hit) _browseTotalMemo.set(key, { ...hit, total: hit.total + edit.after.works - edit.before.works });
      }
    }
    _browsePageMemo.clear();
    _browsePageInflight.clear();
    _ftsSearchMemo.clear();
    _ftsSearchInflight.clear();
    _distinctLangsCache = null;
    _distinctFormatsCache = null;
  }

  function matchesBookSearchField(book, field, query) {
    const fieldMap = {
      title: {
        raw: book.title,
        normalized: book.titleSearch || normalizeText(book.title),
        sortKey: book.titleSearch || createSortKey(book.title)
      },
      authors: {
        raw: book.authors,
        normalized: book.authorsSearch || normalizeText(book.authors),
        sortKey: book.authorsSearch || createSortKey(book.authors)
      },
      series: {
        raw: book.series,
        normalized: book.seriesSearch || normalizeText(book.series),
        sortKey: book.seriesSearch || createSortKey(book.series)
      },
      genres: {
        raw: book.genres,
        normalized: book.genresSearch || normalizeText(book.genres),
        sortKey: book.genresSearch || createSortKey(book.genres)
      },
      keywords: {
        raw: book.keywords,
        normalized: book.keywordsSearch || normalizeText(book.keywords),
        sortKey: book.keywordsSearch || createSortKey(book.keywords)
      }
    };

    if (field === 'all') {
      return Object.keys(fieldMap).some((key) => matchesBookSearchField(book, key, query));
    }

    const descriptor = fieldMap[field];
    if (!descriptor) {
      return false;
    }

    return matchesSearchValue(descriptor.raw, query, {
      normalizedValue: String(descriptor.normalized || '').toLowerCase(),
      sortKey: String(descriptor.sortKey || '')
    });
  }

  function buildBookSearchSql(field, query, { includeAuthors = false } = {}) {
    const parsed = parseSearchOperator(query);
    if (parsed.operator === 'empty' || parsed.operator === '~') {
      return null;
    }
    if (!includeAuthors && field === 'authors' && findAuthorNamesForBookSearch(parsed.value || query).length) {
      return null;
    }

    const needleNormalized = normalizeYo(normalizeText(parsed.value)).toLowerCase();
    const needleSortKey = createSortKey(parsed.value);
    const tokenSource = parsed.operator === '='
      ? [needleNormalized || needleSortKey]
      : createSortKey(parsed.value).split(/\s+/).filter(Boolean);
    const rawTokens = tokenSource.filter(Boolean);
    /* Drop stopwords / 1–2 letter tokens from multi-word LIKE AND (keeps phrase via full needle ranks). */
    const tokens = parsed.operator === '=' || rawTokens.length <= 1
      ? rawTokens
      : filterSearchContentTokens(rawTokens);
    if (!needleNormalized && !needleSortKey && !tokens.length) {
      return null;
    }

    const columnMap = {
      title: ['title_search'],
      authors: ['authors_search'],
      series: ['series_search'],
      genres: ['genres_search'],
      keywords: ['keywords_search'],
      all: ['title_search', 'authors_search', 'series_search', 'genres_search', 'keywords_search']
    };

    const columns = columnMap[field];
    if (!columns?.length) {
      return null;
    }

    const values = parsed.operator === '='
      ? [needleNormalized, needleSortKey].filter(Boolean)
      : tokens;
    if (!values.length) {
      return null;
    }

    const makeClause = (column, value) => {
      if (parsed.operator === '=') {
        return { sql: `LOWER(COALESCE(${column}, '')) = ?`, param: value };
      }

      /* No LOWER() around LIKE: built-in lower() folds only ASCII, exactly like LIKE itself,
         and doubled the cost of every scanned row. */
      if (parsed.operator === '*') {
        return { sql: `COALESCE(${column}, '') LIKE ?`, param: `%${value}%` };
      }

      // Match the start of any word, including names and hyphenated titles.
      if (tokens.length === 1) {
        const pattern = '% ' + value.replace(/[!%_]/g, ch => '!' + ch) + '%';
        return { sql: `(' ' || replace(${column}, '-', ' ')) LIKE ? ESCAPE '!'`, param: pattern };
      }
      return { sql: `COALESCE(${column}, '') LIKE ?`, param: `%${value}%` };
    };

    const tokenClauses = [];
    const params = [];
    for (const value of values) {
      const clauses = [];
      for (const column of columns) {
        const clause = makeClause(column, value);
        clauses.push(clause.sql);
        params.push(clause.param);
      }
      tokenClauses.push(clauses.map((clause) => `(${clause})`).join(' OR '));
    }

    return {
      where: tokenClauses.map((clause) => `(${clause})`).join(' AND '),
      params,
      tokens: values,
      columns
    };
  }

  /**
   * Candidate book ids for the LIKE fallback, without one statement over every book:
   * - `*` with a healthy FTS: word-prefix MATCH (`"tok"*`) finds the common case («*Tolkien»)
   *   through the index; the caller's LIKE re-check keeps the contains semantics;
   * - author matches through `authors` → `book_authors` (indexed);
   * - `books` in rowid chunks with the LIKE predicate until `SEARCH_LIKE_SCAN_BUDGET_MS`
   *   is spent or `cap` ids are found (mid-word matches; FTS-unusable fallback).
   * Callers must still apply the search / filter WHERE to these ids (deleted, languages…).
   * @returns {{ ids: string[], capped: boolean, partial: boolean }}
   */
  // The sync API and the HTTP worker path consume the same bounded search plan.
  function runLocalPlan(plan) {
    let step = plan.next();
    while (!step.done) {
      if (!step.value) {
        step = plan.next();
        continue;
      }
      const { sql, params, mode = 'all' } = step.value;
      let rows;
      try { rows = db.prepare(sql)[mode](...params); }
      catch (error) {
        if (!step.value.optionalMatch || error.code !== 'SQLITE_ERROR') throw error;
        rows = [];
      }
      step = plan.next(rows);
    }
    return step.value;
  }

  async function runWorkerPlan(plan) {
    let step = plan.next();
    while (!step.done) {
      if (!step.value) {
        await new Promise(resolve => setImmediate(resolve));
        step = plan.next();
        continue;
      }
      const { sql, params, mode = 'all' } = step.value;
      const rows = await queryAsync(sql, params, {
        mode, lane: 'heavy', requestBound: true,
        fallback: step.value.optionalMatch ? () => [] : undefined
      });
      step = plan.next(rows);
    }
    return step.value;
  }

  function collectLikeFallbackBookIds(options) {
    return runLocalPlan(likeCandidates(options));
  }

  function* likeCandidates({ sqlSearch, authorMatch, operator, cap = 10_001 }) {
    const ids = new Set();
    const addRows = (rows) => {
      for (const row of rows) {
        ids.add(row.id);
        if (ids.size >= cap) return false;
      }
      return true;
    };

    if (operator === '*' && sqlSearch?.tokens?.length && isBooksFtsUsable()) {
      const ftsColumns = sqlSearch.columns.length === 1 ? sqlSearch.columns[0] : '';
      const match = sqlSearch.tokens
        .map((token) => escapeFts5Token(token))
        .filter(Boolean)
        .map((token) => (ftsColumns ? `${ftsColumns}:"${token}"*` : `"${token}"*`))
        .join(' AND ');
      if (match) {
        addRows(yield { optionalMatch: true, sql: 'SELECT id FROM books_fts WHERE books_fts MATCH ? LIMIT ?', params: [match, cap] });
      }
    }
    if (ids.size < cap && authorMatch?.candidateSql) {
      addRows(yield { sql: `${authorMatch.candidateSql} LIMIT ?`, params: [...authorMatch.params, cap - ids.size] });
    }

    let partial = false;
    if (ids.size < cap && sqlSearch) {
      const maxRowid = Number(db.prepare('SELECT MAX(rowid) AS m FROM books').get()?.m) || 0;
      const sql = likeScanSql(sqlSearch);
      const deadline = Date.now() + searchLikeScanBudgetMs();
      for (let from = 0; from < maxRowid; from += SEARCH_LIKE_SCAN_CHUNK) {
        if (Date.now() >= deadline) {
          partial = true;
          break;
        }
        const rows = yield { sql, params: [from, from + SEARCH_LIKE_SCAN_CHUNK, ...sqlSearch.params, cap - ids.size] };
        if (!addRows(rows)) break;
      }
    }

    return { ids: [...ids], capped: ids.size >= cap, partial };
  }

  function likeScanSql(sqlSearch) {
    return `SELECT id FROM books WHERE rowid > ? AND rowid <= ? AND (${sqlSearch.where}) LIMIT ?`;
  }

  // Keep the indexed leading matches even if the supplemental scan runs out of time.
  function shortPrefixFallback(field, needle, asyncScan = false) {
    if (isBooksFtsUsable()) return null;
    const sqlSearch = buildBookSearchSql(field, needle, { includeAuthors: true });
    if (!sqlSearch) return { ids: [] };
    return asyncScan ? runWorkerPlan(likeCandidates({ sqlSearch })) : collectLikeFallbackBookIds({ sqlSearch });
  }

  /* Catalog SQL filter builders live in src/inpx-filters.js */

  const DISTINCT_CACHE_TTL = 60_000; // 60 seconds
  const DISTINCT_LANGS_META = 'catalog_distinct_langs';
  const DISTINCT_EXTS_META = 'catalog_distinct_exts';

  function readDistinctMeta(key) {
    const raw = getMeta(key);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  let _stmtDistinctLangs = null;
  let _distinctLangsCache = null;
  let _distinctLangsCacheTime = 0;

  function getDistinctLanguages() {
    const now = Date.now();
    if (_distinctLangsCache && now - _distinctLangsCacheTime < DISTINCT_CACHE_TTL) {
      return _distinctLangsCache;
    }
    const persisted = readDistinctMeta(DISTINCT_LANGS_META);
    if (persisted) {
      _distinctLangsCache = persisted;
      _distinctLangsCacheTime = now;
      return persisted;
    }
    /* Без deleted = 0 планировщик берёт idx_books_lang. Фильтр по deleted
       заставлял читать всю таблицу books (~5–7 с на NAS при холодном кэше). */
    _stmtDistinctLangs ??= db.prepare(`SELECT DISTINCT lang FROM books WHERE lang != '' ORDER BY lang`);
    const langs = _stmtDistinctLangs.all().map((row) => row.lang);
    setMeta(DISTINCT_LANGS_META, JSON.stringify(langs));
    _distinctLangsCache = langs;
    _distinctLangsCacheTime = now;
    return langs;
  }

  let _stmtDistinctFormats = null;
  let _distinctFormatsCache = null;
  let _distinctFormatsCacheTime = 0;

  function getDistinctFormats() {
    const now = Date.now();
    if (_distinctFormatsCache && now - _distinctFormatsCacheTime < DISTINCT_CACHE_TTL) {
      return _distinctFormatsCache;
    }
    const persisted = readDistinctMeta(DISTINCT_EXTS_META);
    if (persisted) {
      _distinctFormatsCache = persisted;
      _distinctFormatsCacheTime = now;
      return persisted;
    }
    _stmtDistinctFormats ??= db.prepare(`SELECT DISTINCT ext FROM books WHERE ext != '' ORDER BY ext`);
    const exts = _stmtDistinctFormats.all().map((row) => row.ext);
    setMeta(DISTINCT_EXTS_META, JSON.stringify(exts));
    _distinctFormatsCache = exts;
    _distinctFormatsCacheTime = now;
    return exts;
  }
  registerDistinctFormatsProvider(getDistinctFormats);

  function buildAuthorWhereForBooks(query) {
    const parsed = parseSearchOperator(query);
    const queryValue = parsed.value || query;
    const matchedNames = findAuthorNamesForBookSearch(queryValue);
    if (matchedNames.length) {
      return buildAuthorWhereFromMatchedNames(matchedNames);
    }

    const needleKey = createSortKey(queryValue);
    const tokens = needleKey.split(/\s+/).filter(Boolean);
    if (!tokens.length) return null;

    const params = [];
    let authorCond;
    const surnameExpr = `SUBSTR(COALESCE(a2.sort_name, ''), 1, INSTR(COALESCE(a2.sort_name, '') || ' ', ' ') - 1)`;
    if (tokens.length === 1) {
      authorCond = `${surnameExpr} = ?`;
      params.push(tokens[0]);
    } else {
      authorCond = tokens.map(() => `(' ' || COALESCE(a2.search_name, '') || ' ') LIKE ?`).join(' AND ');
      for (const t of tokens) params.push(`% ${t}%`);
    }
    const where = `EXISTS (
      SELECT 1 FROM book_authors ba2
      JOIN authors a2 ON a2.id = ba2.author_id
      WHERE ba2.book_id = active_books.id
        AND ${authorCond}
    )`;
    /* Book ids from the authors side (one pass over `authors`), for the bounded LIKE fallback. */
    const candidateSql = `SELECT ba2.book_id AS id FROM authors a2
      JOIN book_authors ba2 ON ba2.author_id = a2.id
      WHERE ${authorCond}`;

    const rankParams = [];
    const rankCases = [];
    if (tokens.length === 1) {
      rankCases.push(`WHEN ${surnameExpr} = ? THEN 1`);
      rankParams.push(tokens[0]);
      rankCases.push(`WHEN ${surnameExpr} LIKE ? THEN 2`);
      rankParams.push(`${tokens[0]}%`);
    } else {
      rankCases.push(`WHEN COALESCE(a2.sort_name, '') = ? THEN 1`);
      rankParams.push(needleKey);
      const reversed = [...tokens].reverse().join(' ');
      rankCases.push(`WHEN COALESCE(a2.sort_name, '') = ? THEN 1`);
      rankParams.push(reversed);
    }

    const authorRankSQL = `(SELECT MIN(CASE ${rankCases.join(' ')} ELSE 5 END) FROM book_authors ba2 JOIN authors a2 ON a2.id = ba2.author_id WHERE ba2.book_id = active_books.id)`;

    return { where, params, candidateSql, authorRankSQL, authorRankParams: rankParams };
  }

  function buildCatalogSearchSql(column, query, { startsWith = false } = {}) {
    const parsed = parseSearchOperator(query);
    if (parsed.operator === 'empty' || parsed.operator === '~') {
      return null;
    }

    const normalized = createSortKey(parsed.value);
    const values = parsed.operator === '='
      ? [normalized].filter(Boolean)
      : normalized.split(/\s+/).filter(Boolean);

    if (!values.length) {
      return null;
    }

    const tokenClauses = [];
    const params = [];
    for (const value of values) {
      if (parsed.operator === '=') {
        tokenClauses.push(`COALESCE(${column}, '') = ?`);
        params.push(value);
        continue;
      }

      if (parsed.operator === '*') {
        tokenClauses.push(`COALESCE(${column}, '') LIKE ?`);
        params.push(`%${value}%`);
        continue;
      }

      tokenClauses.push(`COALESCE(${column}, '') LIKE ?`);
      params.push(startsWith ? `${value}%` : `%${value}%`);
    }

    return {
      where: tokenClauses.map((clause) => `(${clause})`).join(startsWith ? ' AND ' : ' AND '),
      params
    };
  }

  /**
   * Split "Author Title Words" into author names + title remainder when confident.
   * @returns {{ authorNames: string[], titleQuery: string, fullNeedle: string } | null}
   */
  function resolveAuthorTitleSplit(query = '') {
    const parsed = parseSearchOperator(query);
    if (parsed.operator !== 'prefix') return null;
    const fullNeedle = normalizeLookalikeSortKey(createSortKey(parsed.value || query));
    const tokens = fullNeedle.split(/\s+/).filter(Boolean);
    if (tokens.length < 2) return null;

    for (let i = 1; i < tokens.length; i += 1) {
      const authorPart = tokens.slice(0, i).join(' ');
      const titleQuery = tokens.slice(i).join(' ');
      if (!titleQuery) continue;
      const titleContent = filterSearchContentTokens(titleQuery.split(/\s+/));
      /* Require a real title token — no extra FTS peek (was slow on every split attempt). */
      if (!titleContent.length || !titleContent.some((tok) => tok.length >= 4)) continue;
      const names = findAuthorNamesForBookSearch(authorPart);
      if (names.length > 0 && names.length <= 12) {
        return { authorNames: names, titleQuery, fullNeedle };
      }
    }

    const bySurname = findAuthorsBySurnameToken(tokens[0]);
    if (bySurname.length > 0 && bySurname.length <= 8) {
      const titleQuery = tokens.slice(1).join(' ');
      const titleContent = filterSearchContentTokens(titleQuery.split(/\s+/));
      /* Avoid splitting title-first queries («Девочка с которой…») via surname collisions. */
      const strongAuthor = bySurname.some((row) => Number(row.book_count) >= 2);
      if (strongAuthor && titleContent.some((tok) => tok.length >= 4)) {
        return {
          authorNames: bySurname.map((row) => row.name),
          titleQuery,
          fullNeedle
        };
      }
    }
    return null;
  }

  function hydrateDirectPageRows(rows, { groupEditions, pageSize }) {
    let items;
    if (groupEditions) {
      const ids = (rows || []).map((r) => r.id);
      const books = getBooksByIds(ids);
      items = ids.map((id) => books.get(id)).filter(Boolean);
    } else {
      items = finalizeSearchBookPage((rows || []).map(mapBookListRow), pageSize);
    }
    attachSeriesListsToBooks(items);
    return items;
  }

  let _stmtFtsRankWindow = null;

  function ftsRankWindow(match) {
    _stmtFtsRankWindow ??= db.prepare(`
      SELECT id, rank AS ftsRank
      FROM books_fts
      WHERE books_fts MATCH ?
      LIMIT ?
    `);
    return _stmtFtsRankWindow.all(match, FTS_RANK_WINDOW + 1);
  }

  function loadActiveBooksByIds(ids, filterParts = [], filterParams = []) {
    const out = [];
    const chunkSize = 400;
    const extraWhere = filterParts?.length ? ` AND ${filterParts.join(' AND ')}` : '';
    const extraParams = filterParts?.length ? filterParams : [];
    for (let i = 0; i < ids.length; i += chunkSize) {
      const slice = ids.slice(i, i + chunkSize);
      if (!slice.length) continue;
      const placeholders = slice.map(() => '?').join(',');
      out.push(...db.prepare(`
        SELECT ${FTS_BOOK_PAGE_COLUMNS}
        FROM active_books b
        WHERE b.id IN (${placeholders})${extraWhere}
      `).all(...slice, ...extraParams));
    }
    return out;
  }

  // Iterate narrow ranked hits, keeping the first matching edition in the chosen order.
  // Stop as soon as the requested page is full; only those books need metadata.
  function rankedEditions(sql, params, offset, pageSize) {
    return selectRankedEditions(db.prepare(sql).iterate(...params), offset, pageSize);
  }

  function selectRankedEditions(rows, offset, pageSize) {
    const seen = new Set();
    const ids = [];
    for (const row of rows) {
      if (seen.has(row.workKey)) continue;
      seen.add(row.workKey);
      if (seen.size > offset) ids.push(row.id);
      if (ids.length >= pageSize) break;
    }
    const books = getBooksByIds(ids);
    return ids.map(id => books.get(id)).filter(Boolean);
  }

  function queryFtsBookPage({
    groupEditions = false,
    match,
    whereSql,
    whereParams,
    needleKey,
    contentTokens,
    sort,
    order,
    pageSize,
    offset,
    authorNames = null,
    filterParts = [],
    filterParams = []
  }) {
    if (!(pageSize > 0)) return [];
    const fast = tryFastFtsBookPage({
      match, groupEditions,
      needleKey,
      contentTokens,
      sort,
      order,
      pageSize,
      offset,
      authorNames,
      filterParts,
      filterParams
    });
    if (fast) return fast;
    if (groupEditions) {
      const boost = buildTitleBoostExpr('b.title_search', needleKey, contentTokens);
      const listOrder = resolveBookAliasSort(sort, 'b', order);
      const ranks = `${boost.sql} ASC, bm25(books_fts) ASC`;
      const ordering = sort === 'series' ? listOrder + ', ' + ranks : ranks + ', ' + listOrder;
      return rankedEditions(`SELECT b.id, ${editionKey('b')} AS workKey
        FROM books_fts JOIN active_books b ON b.id = books_fts.id
        WHERE ${whereSql} ORDER BY ${ordering}`, [...whereParams, ...boost.params], offset, pageSize);
    }
    return queryLegacyFtsPage({
      whereSql,
      whereParams,
      needleKey,
      contentTokens,
      sort,
      order,
      pageSize,
      offset
    });
  }

  function tryFastFtsBookPage({
    match, groupEditions,
    needleKey,
    contentTokens,
    sort,
    order,
    pageSize,
    offset,
    authorNames,
    filterParts,
    filterParams
  }) {
    if (sort === 'series' || !match) return null;
    /* Author+title stays on SQL: an external-content FTS table does not honor
       `rowid = ? AND MATCH` (a miss still returns some other hit). */
    if (authorNames?.length) return null;
    // Title boosts and sort keys can move any unseen row ahead of this page.
    // Probe one extra match so every page uses the same global ordering.
    const ranked = ftsRankWindow(match);
    if (ranked.length > FTS_RANK_WINDOW) return null;
    const rankById = new Map(ranked.map(row => [row.id, Number(row.ftsRank)]));
    const hits = loadActiveBooksByIds([...rankById.keys()], filterParts, filterParams)
      .map(row => ({ ...row, ftsRank: rankById.get(row.id) }));
    return sliceRankedFtsHits(hits, { groupEditions, needleKey, contentTokens, sort, order, pageSize, offset, mapBookListRow });
  }

  function finalizeBoundedOnlyIdsResult(matchedRows, {
    groupEditions, mode, countCap, needleKey, contentTokens, sort, order, pageSize, offset
  }) {
    const decorated = matchedRows.map((row) => ({
      ...row,
      titleBoost: titleBoostRank(row.titleSearch, needleKey, contentTokens),
      ftsRank: 0
    }));
    decorated.sort((a, b) => {
      if (sort === 'series') {
        const tie = compareSearchTie(a, b, sort, order);
        if (tie) return tie;
        if (a.titleBoost !== b.titleBoost) return a.titleBoost - b.titleBoost;
        return 0;
      }
      if (a.titleBoost !== b.titleBoost) return a.titleBoost - b.titleBoost;
      return compareSearchTie(a, b, sort, order);
    });

    let total = 0;
    let items = [];
    if (groupEditions) {
      const works = new Map();
      for (const row of decorated) if (!works.has(row.workKey)) works.set(row.workKey, row);
      total = works.size;
      if (pageSize > 0) {
        items = [...works.values()]
          .slice(offset, offset + pageSize)
          .map((row) => mapBookListRow(stripSearchRankFields(row)));
      }
    } else {
      total = decorated.length;
      if (pageSize > 0) {
        const deduped = dedupeSearchBookItems(
          decorated.map((row) => {
            const item = mapBookListRow(stripSearchRankFields(row));
            if (row.bookDate) item.bookDate = row.bookDate;
            return item;
          })
        );
        for (const item of deduped) delete item.bookDate;
        items = deduped.slice(offset, offset + pageSize);
      }
    }
    attachSeriesListsToBooks(items);
    const capped = mode === 'capped' && total >= countCap;
    const outTotal = mode === 'omit' ? items.length : (capped ? Math.min(total, countCap) : total);
    return capped ? { total: outTotal, items, capped: true } : { total: outTotal, items };
  }

  /**
   * Fast PK-bounded search for small `onlyIds` sets (e.g. post-cache `catalogBooks` edition
   * membership). Avoids full-catalog `books_fts MATCH` scans by loading only `onlyIds` by PK
   * and evaluating FTS5 / author+title split / `*` contains matching in JS.
   * Returns `null` to fall back cleanly to the SQL path for unsupported syntax.
   */
  function searchBooksBoundedOnlyIds({
    onlyIds, query, parsedQuery, field, genreFilter, baseExtraFilters,
    groupEditions, mode, countCap, sort, order, pageSize, offset
  }) {
    if (!onlyIds.length) return { total: 0, items: [] };
    if (parsedQuery.operator === '~') return null;

    const filterParts = [];
    const filterParams = [];
    appendBookFilterSql(filterParts, filterParams, genreFilter, baseExtraFilters, { alias: 'b' });
    const placeholders = onlyIds.map(() => '?').join(',');
    const extraWhere = filterParts.length ? ` AND ${filterParts.join(' AND ')}` : '';
    const rows = db.prepare(`
      SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo, b.ext, b.lang,
             b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted,
             b.title_search AS titleSearch, b.authors_search AS authorsSearch,
             b.series_search AS seriesSearch, b.genres_search AS genresSearch,
             b.keywords_search AS keywordsSearch,
             b.title_sort AS titleSort, b.author_sort AS authorSort,
             b.series_sort AS seriesSort, b.series_index AS seriesIndex,
             ${editionKey('b')} AS workKey,
             b.date AS bookDate, b.imported_at AS importedAt
      FROM active_books b
      WHERE b.id IN (${placeholders})${extraWhere}
    `).all(...onlyIds, ...filterParams);
    if (!rows.length) return { total: 0, items: [] };

    const rowTokensMap = new Map();
    const getRowTokens = (row) => {
      let cached = rowTokensMap.get(row.id);
      if (!cached) {
        cached = {
          titleSearch: tokenizeUnicode61(row.titleSearch),
          authorsSearch: tokenizeUnicode61(row.authorsSearch),
          genresSearch: tokenizeUnicode61(row.genresSearch),
          seriesSearch: tokenizeUnicode61(row.seriesSearch),
          keywordsSearch: tokenizeUnicode61(row.keywordsSearch)
        };
        rowTokensMap.set(row.id, cached);
      }
      return cached;
    };

    const ftsUsable = isBooksFtsUsable();

    /* 1. Author + title split (`field === 'all'`), mirroring lines 1188-1244. */
    if (field === 'all' && ftsUsable) {
      const split = resolveAuthorTitleSplit(query);
      if (split?.authorNames?.length && split.titleQuery) {
        const titleMatcher = buildJsFtsMatcher('title', split.titleQuery);
        if (titleMatcher?.mode === 'fts') {
          const bookPlaceholders = rows.map(() => '?').join(',');
          const namePlaceholders = split.authorNames.map(() => '?').join(', ');
          const matchedAuthorBookIds = new Set(
            db.prepare(`
              SELECT DISTINCT ba2.book_id AS id
              FROM book_authors ba2
              JOIN authors a2 ON a2.id = ba2.author_id
              WHERE ba2.book_id IN (${bookPlaceholders})
                AND a2.name IN (${namePlaceholders})
            `).all(...rows.map((r) => r.id), ...split.authorNames).map((r) => r.id)
          );
          if (matchedAuthorBookIds.size > 0) {
            const splitHits = rows.filter(
              (row) => matchedAuthorBookIds.has(row.id) && matchesJsFts(getRowTokens(row), titleMatcher)
            );
            if (splitHits.length > 0) {
              const titleNeedle = createSortKey(split.titleQuery);
              const contentTokens = filterSearchContentTokens(String(titleNeedle || '').split(/\s+/));
              return finalizeBoundedOnlyIdsResult(splitHits, {
                groupEditions, mode, countCap, needleKey: titleNeedle, contentTokens, sort, order, pageSize, offset
              });
            }
          }
        }
      }
    }

    /* 2. Normal FTS5 query matching in JS. */
    const ftsMatcher = buildJsFtsMatcher(field, query);
    if (ftsMatcher?.mode === 'fts' && ftsUsable) {
      const ftsHits = rows.filter((row) => matchesJsFts(getRowTokens(row), ftsMatcher));
      if (ftsHits.length > 0) {
        const contentTokens = filterSearchContentTokens(String(ftsMatcher.needleKey || '').split(/\s+/));
        return finalizeBoundedOnlyIdsResult(ftsHits, {
          groupEditions, mode, countCap, needleKey: ftsMatcher.needleKey, contentTokens, sort, order, pageSize, offset
        });
      }
      if (!BOOKS_FTS_ZERO_MATCH_LIKE_FALLBACK) {
        return { total: 0, items: [] };
      }
    }

    /* 3. LIKE fallback (`*` contains, unusable FTS, or zero-match fallback flag). */
    const authorMatch = (field === 'all' || field === 'authors') ? buildAuthorWhereForBooks(query) : null;
    const sqlSearch = buildBookSearchSql(field, query);
    if (!sqlSearch && !authorMatch) return { total: 0, items: [] };
    // Let SQLite handle LIKE wildcards (`%`, `_`) cleanly via the existing PK-bounded SQL LIKE path.
    if (sqlSearch && sqlSearch.tokens.some((tok) => /[%_]/.test(String(tok || '')))) {
      return null;
    }

    const matchedIds = new Set();
    if (sqlSearch) {
      const isExact = parsedQuery.operator === '=';
      const isSinglePrefix = parsedQuery.operator === 'prefix' && sqlSearch.tokens.length === 1;
      const props = sqlSearch.columns.map((c) => FTS_COLUMN_PROP_MAP[c]).filter(Boolean);
      const needles = sqlSearch.tokens.map((v) => String(v || '').toLowerCase());
      for (const row of rows) {
        let ok = true;
        for (const needle of needles) {
          let hit = false;
          for (const prop of props) {
            const hay = String(row[prop] || '').toLowerCase();
            if (isExact ? hay === needle : (isSinglePrefix ? (' ' + hay.replaceAll('-', ' ')).includes(' ' + needle) : hay.includes(needle))) {
              hit = true;
              break;
            }
          }
          if (!hit) {
            ok = false;
            break;
          }
        }
        if (ok) matchedIds.add(row.id);
      }
    }

    if (authorMatch) {
      const remainingIds = rows.filter((row) => !matchedIds.has(row.id)).map((row) => row.id);
      if (remainingIds.length) {
        const remPlaceholders = remainingIds.map(() => '?').join(',');
        const authorSql = authorMatch.where.replace(/active_books\./g, 'b.');
        const authorRows = db.prepare(`
          SELECT b.id AS id
          FROM active_books b
          WHERE b.id IN (${remPlaceholders}) AND (${authorSql})
        `).all(...remainingIds, ...authorMatch.params);
        for (const ar of authorRows) matchedIds.add(ar.id);
      }
    }

    const likeHits = rows.filter((row) => matchedIds.has(row.id));
    if (!likeHits.length) return { total: 0, items: [] };
    const needleKey = createSortKey(parsedQuery.value || query);
    const contentTokens = filterSearchContentTokens(String(needleKey || '').split(/\s+/));
    return finalizeBoundedOnlyIdsResult(likeHits, {
      groupEditions, mode, countCap, needleKey, contentTokens, sort, order, pageSize, offset
    });
  }

  function queryLegacyFtsPage({
    whereSql,
    whereParams,
    needleKey,
    contentTokens,
    sort,
    order,
    pageSize,
    offset
  }) {
    const boost = buildTitleBoostExpr('b.title_search', needleKey, contentTokens);
    const listOrderBy = resolveBookAliasSort(sort, 'b', order);
    const rankedOrderBy = sort === 'series'
      ? `${listOrderBy}, ${boost.sql} ASC, bm25(books_fts) ASC`
      : `${boost.sql} ASC, bm25(books_fts) ASC, ${listOrderBy}`;
    return finalizeSearchBookPage(db.prepare(`
      SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo, b.ext, b.lang,
             b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted, b.date AS bookDate
      FROM books_fts
      JOIN active_books b ON b.id = books_fts.id
      WHERE ${whereSql}
      ORDER BY ${rankedOrderBy}
      LIMIT ? OFFSET ?
    `).all(...whereParams, ...boost.params, pageSize, offset).map(mapBookListRow), pageSize);
  }

  function tryTypoCorrectedSearchBooks(args) {
    if (!args?.allowTypoRetry) return null;
    /* Never on typeahead — dictionary scan is costly on Flibusta. */
    if (args.totalMode === 'omit') return null;
    const q = String(args.query || '').trim();
    if (!q || q.length < 5) return null;
    const suggestions = findDidYouMeanSuggestions(q, 1);
    for (const suggestion of suggestions) {
      if (suggestion.type !== 'title' && suggestion.type !== 'author') continue;
      const corrected = applyDidYouMeanToQuery(q, suggestion);
      if (!corrected || corrected.toLowerCase() === q.toLowerCase()) continue;
      const retried = searchBooks({
        ...args,
        query: corrected,
        allowTypoRetry: false
      });
      if ((retried.total || 0) > 0 || (retried.items || []).length) {
        return { ...retried, correctedFrom: q, correctedQuery: corrected };
      }
    }
    return null;
  }

  /** Cached excess-edition delta for unfiltered grouped browse, keyed by `${generation}|${projected ? 'p' : 'v'}`. */
  let _unfilteredExcessDelta = null;

  // Count only the excess editions. Candidate pairs stream from idx_books_author_title_id;
  // the temporary DISTINCT set then contains duplicates, not the whole library.
  function browseCountQuery(group, projected, from, where, params, driven) {
    if (!driven && from === SMALL_PROJECTION) {
      driven = { from, whereSql: where, params };
    }
    if (driven) {
      const what = group ? 'DISTINCT ' + editionKey('b') : '*';
      return { sql: `SELECT COUNT(${what}) AS count FROM ${driven.from} LEFT JOIN sources s ON s.id = b.source_id ${driven.whereSql}`, params: driven.params };
    }
    const base = !where && projected ? 'SELECT COUNT(*) AS count FROM active_book_ids'
      : `SELECT COUNT(*) AS count FROM ${from} ${where}`;
    if (!group) return { sql: base, params };
    // Selective sargable filters (year, letter, format, minRate) already narrow `books` via index:
    // count distinct works directly instead of scanning all 650k rows in `WITH pairs AS MATERIALIZED`.
    if (where && SELECTIVE_BROWSE_FILTER_RE.test(where)) {
      return {
        sql: `SELECT COUNT(DISTINCT ${editionKey('b')}) AS count FROM ${from} ${where}`,
        params
      };
    }
    const visible = projected ? 'CROSS JOIN active_book_ids v ON v.book_id = b.id' : '';
    if (!where) {
      const gen = getRuntimeQueryCacheGeneration();
      const deltaKey = `${gen}|${projected ? 'p' : 'v'}`;
      if (_unfilteredExcessDelta && _unfilteredExcessDelta.key === deltaKey) {
        return {
          sql: `SELECT MAX(0, (${base}) - ?) AS count`,
          params: [...params, _unfilteredExcessDelta.excess]
        };
      }
      const sql = `WITH pairs AS MATERIALIZED (
          SELECT author_sort, title_sort FROM books GROUP BY author_sort, title_sort HAVING COUNT(*) > 1
        )
        SELECT (${base}) - COUNT(*) + COUNT(DISTINCT ${editionKey('b')}) AS count,
               COUNT(*) - COUNT(DISTINCT ${editionKey('b')}) AS excess
        FROM pairs p CROSS JOIN ${projected ? 'books' : 'active_books'} b
          ON b.author_sort = p.author_sort AND b.title_sort = p.title_sort
        ${visible}`;
      return {
        sql,
        params: [...params, ...params],
        recordRow(row) {
          if (getRuntimeQueryCacheGeneration() !== gen) return;
          const excess = Number(row?.excess);
          if (Number.isFinite(excess) && excess >= 0) {
            _unfilteredExcessDelta = { key: deltaKey, excess };
          }
        }
      };
    }
    const sql = `WITH pairs AS MATERIALIZED (
        SELECT author_sort, title_sort FROM books GROUP BY author_sort, title_sort HAVING COUNT(*) > 1
      )
      SELECT (${base}) - COUNT(*) + COUNT(DISTINCT ${editionKey('b')}) AS count
      FROM pairs p CROSS JOIN ${projected ? 'books' : 'active_books'} b
        ON b.author_sort = p.author_sort AND b.title_sort = p.title_sort
      ${visible} ${where}`;
    return { sql, params: [...params, ...params] };
  }

  /** Plain browse totals by view + filters (profile languages, letter, …): a COUNT over 600k rows is ~0.8 s per page. */
  const _browseTotalMemo = new Map();
  /** listAuthors без поиска: total по букве → { total, at } */

  function enabledSourcesHaveMixedSidecarFlag() {
    const n = db.prepare(`
      SELECT COUNT(DISTINCT COALESCE(flibusta_sidecar, 0)) AS n FROM sources WHERE enabled = 1
    `).get()?.n;
    return Number(n) > 1;
  }

  function prepareBookSearch(rawQuery, { page, pageSize, genre, genreMode, lang, langs, format, year, minRate, hasSeries, hideReadUser, onlyIds, letter, totalMode }) {
    const query = prepareSearchQueryInput(rawQuery);
    const offset = (page - 1) * pageSize;
    const genreFilter = buildGenreFilterSql(genre, genreMode);
    const baseExtraFilters = buildCatalogExtraFilters({ lang, langs, format, year, minRate, hasSeries, hideReadUser });
    const boundedOnlyIds = Array.isArray(onlyIds)
      ? [...new Set(onlyIds.map((id) => String(id || '')).filter(Boolean))]
      : null;
    const extraFilters = [...baseExtraFilters];
    if (boundedOnlyIds) {
      if (!boundedOnlyIds.length) return null;
      extraFilters.push({
        where: 'active_books.id IN (SELECT value FROM json_each(?))',
        params: [JSON.stringify(boundedOnlyIds)]
      });
    }
    const parsedQuery = parseSearchOperator(query);
    const letterNorm = String(letter || '').trim().toLowerCase();
    const countCap = 10_001;
    const mode = ['exact', 'capped', 'omit'].includes(totalMode) ? totalMode : 'exact';

    return { query, offset, genreFilter, baseExtraFilters, boundedOnlyIds, extraFilters, parsedQuery, letterNorm, countCap, mode };
  }

  function searchBooks({
    query = '', page = 1, pageSize = 24, field = 'all', sort = 'title', order = '',
    genre = '', letter = '', lang = '', langs = null, format = '', year = 0, minRate = 0, hasSeries = null,
    /** username: leave out books this user marked read */
    hideReadUser = '',
    /** 'and' = book must have all selected genres, 'or' (default) = at least one */
    genreMode = 'or',
    /** exact = full COUNT(*); capped = COUNT up to 10001 (hub); omit = skip COUNT (suggest) */
    totalMode = 'exact', groupEditions = false,
    /** Internal: restrict candidates to these book ids (edition membership of a current page). */
    onlyIds = null,
    /** Internal: prevent recursive typo-correction loops */
    allowTypoRetry = true
  } = {}) {
    const input = prepareBookSearch(query, { page, pageSize, genre, genreMode, lang, langs, format, year, minRate, hasSeries, hideReadUser, onlyIds, letter, totalMode });
    if (!input) return { total: 0, items: [] };
    query = input.query;
    const { offset, genreFilter, baseExtraFilters, boundedOnlyIds, extraFilters, parsedQuery, letterNorm, countCap, mode } = input;
    const orderBy = resolveSort(sort, order);

    const resolveSqlTotal = (exactSql, exactParams, sampleSql, sampleParams, onExactRow = null) => {
      if (mode === 'omit') return { total: 0, capped: false, omitted: true };
      if (groupEditions && query.trim()) {
        const key = editionKey(sampleSql.includes('FROM books_fts') ? 'b' : 'active_books');
        const groups = sampleSql.replace('SELECT 1', 'SELECT DISTINCT ' + key);
        const limit = mode === 'capped' ? ' LIMIT ' + countCap : '';
        const n = db.prepare(`SELECT COUNT(*) AS count FROM (${groups}${limit})`).get(...sampleParams).count;
        return { total: n, capped: mode === 'capped' && n >= countCap, omitted: false };
      }
      if (mode === 'capped') {
        const n = Number(db.prepare(`
          SELECT COUNT(*) AS count FROM (${sampleSql} LIMIT ?)
        `).get(...sampleParams, countCap).count) || 0;
        return { total: n, capped: n >= countCap, omitted: false };
      }
      const row = db.prepare(exactSql).get(...exactParams);
      onExactRow?.(row);
      const total = Number(row?.count) || 0;
      return { total, capped: false, omitted: false };
    };

    if (!query.trim()) {
      const projectionFresh = isActiveBooksProjectionFresh();
      const browseBooksView = projectionFresh ? 'catalog_active_books' : 'active_books';
      /* With the projection the view `catalog_active_books` (active_book_ids JOIN books) made SQLite scan the id list,
         look every book up and sort the whole catalog in a TEMP B-TREE for every page (~1 s, 2.8 s for `recent` on
         620k books — the «slow catalog q=""» / event-loop stalls). CROSS JOIN fixes the order: `books` is walked in
         the ORDER BY index order, each row probes the id list by primary key, and LIMIT stops the walk (0–50 ms). */
      const browseFrom = browseSource(projectionFresh);
      const { whereSql, params: gfParams } = browseWhere(genreFilter, letterNorm, extraFilters);
      /* Ключ по s.flibusta_sidecar живёт в присоединённой таблице — с ним индекс books бесполезен и
         каждая страница сортирует весь каталог (~1.2 с). Нужен он только если у включённых источников
         флаг различается; при одном источнике ORDER BY совпадает с idx_books_recent_sort. */
      const listOrderBy = browseListOrderBy(sort, order);

      /* Total is the same for every page of the same filters — count 600k rows once per TTL, not per page. */
      const tBrowse = Date.now();
      const memoKey = mode === 'exact' ? `${groupEditions ? 'ed:' : ''}${browseBooksView}|${whereSql}|${JSON.stringify(gfParams)}` : '';
      const memoHit = memoKey ? _browseTotalMemo.get(memoKey) : null;
      /* Small genres: read from the genre's book list (same rows; the memo key above stays on the default WHERE). */
      const driven = genreFilter ? genreDrivenBrowse(genre, genreMode, projectionFresh, letterNorm, extraFilters, offset) : null;
      const pageFrom = driven ? driven.from : browseFrom;
      const pageWhere = driven ? driven.whereSql : whereSql;
      const pageParams = driven ? driven.params : gfParams;
      // the COUNT is a full pass either way, so it takes the genre's list up to the bigger (deep-page) limit
      const drivenCount = genreFilter ? genreDrivenBrowse(genre, genreMode, projectionFresh, letterNorm, extraFilters, GENRE_DRIVEN_DEEP_OFFSET) : null;
      const countFrom = drivenCount ? drivenCount.from : browseFrom;
      const countWhere = drivenCount ? drivenCount.whereSql : whereSql;
      const countQuery = browseCountQuery(
        groupEditions, projectionFresh, browseFrom, whereSql, gfParams, drivenCount);
      const { sql: countSql, params: countParams } = countQuery;
      /* An expired total is served as is and recounted on the query worker: catalog changes wipe the memo anyway, so an
         old entry is only a little stale (read marks of «скрыть прочитанное»), while a sync recount cost 0.2–0.4 s. */
      const memoStale = Boolean(memoHit) && (Date.now() - memoHit.at) >= PAGE_CACHE_TTL_MS;
      if (memoStale && !_browseTotalInflight.has(memoKey)) {
        const job = requestBrowseTotal(memoKey, countQuery, 'heavy');
        void job.catch(() => {});
      }
      const { total } = memoHit
        ? memoHit
        : resolveSqlTotal(
          countSql,
          countParams,
          `SELECT 1 FROM ${countFrom} LEFT JOIN sources s ON s.id = b.source_id ${countWhere}`,
          drivenCount ? drivenCount.params : gfParams,
          countQuery.recordRow
        );
      if (memoKey && !memoHit) {
        if (_browseTotalMemo.size >= 64) _browseTotalMemo.delete(_browseTotalMemo.keys().next().value);
        _browseTotalMemo.set(memoKey, { total, at: Date.now() });
      }

      const tBrowseItems = Date.now();
      const canFlip = mode === 'exact' && !memoStale && total >= 0;
      const flip = resolveTailFlip(offset, pageSize, total, canFlip);
      let items;
      if (flip.empty) {
        items = [];
      } else {
        const pageQuery = browsePageQuery({
          pageFrom,
          listOrderBy: flip.reversed ? reverseOrderSql(listOrderBy) : listOrderBy,
          lang, langs,
          pageSize: flip.limit,
          offset: flip.offset,
          pageWhere: groupEditions ? `${pageWhere} ${pageWhere ? 'AND' : 'WHERE'} ${editionLeader(projectionFresh, whereSql)}` : pageWhere,
          pageParams: groupEditions ? [...pageParams, ...gfParams] : pageParams
        });
        // a page prepared on the query worker (`warmBrowsePage`) is taken once, otherwise it is read here
        const rawRows = takeBrowsePageMemo(pageQuery.key) || db.prepare(pageQuery.sql).all(...pageQuery.params);
        items = (flip.reversed ? rawRows.slice().reverse() : rawRows).map(mapBookListRow);
        attachSeriesListsToBooks(items);
      }
      const tBrowseEnd = Date.now();
      if (tBrowseEnd - tBrowse >= SLOW_SEARCH_LOG_MS) {
        logSlowSearchSteps('browse', `${browseBooksView}${memoHit ? ' memo' : ''} sort=${sort} offset=${offset}${groupEditions ? ' ed' : ''}${flip.reversed ? ' rev' : ''}${whereSql ? ' ' + whereSql.replace(/\s+/g, ' ').slice(0, 120) : ''}`,
          [['total', tBrowseItems - tBrowse], ['items', tBrowseEnd - tBrowseItems]]);
      }
      return { total: mode === 'omit' ? items.length : total, items };
    }

    if (!['all', 'title', 'authors', 'series', 'genres', 'keywords'].includes(field)) {
      return { total: 0, items: [] };
    }

    if (boundedOnlyIds && boundedOnlyIds.length <= ONLY_IDS_FAST_LIMIT && parsedQuery.operator !== '~') {
      const fastBounded = searchBooksBoundedOnlyIds({
        onlyIds: boundedOnlyIds,
        query,
        parsedQuery,
        field,
        genreFilter,
        baseExtraFilters,
        groupEditions,
        mode,
        countCap,
        sort,
        order,
        pageSize,
        offset
      });
      if (fastBounded) return fastBounded;
    }

    if (parsedQuery.operator === '~') {
      return runLocalPlan(regexPage(input, { field, pageSize, groupEditions, orderBy }));
    }

    /* ── 1–2 char prefix search: FTS5 token-prefix MATCH without bm25 (range fallback if FTS dirty) ── */
    const shortNeedleKey = normalizeLookalikeSortKey(createSortKey(parsedQuery.value || query));
    if (!boundedOnlyIds && isShortPrefixQuery(parsedQuery, shortNeedleKey, field)) {
      const fallback = shortPrefixFallback(field, shortNeedleKey);
      const partial = fallback?.partial || fallback?.capped ? { partial: true } : {};
      const plan = buildShortPrefixSearchPlan({
        field,
        needleKey: shortNeedleKey,
        genreFilter,
        extraFilters,
        groupEditions,
        mode,
        countCap,
        sort,
        order,
        pageSize,
        offset,
        resolveBookAliasSort,
        useFts: !fallback, extraIds: fallback?.ids
      });
      let total = 0;
      let capped = false;
      if (mode !== 'omit') {
        total = Number(db.prepare(plan.totalSql).get(...plan.totalParams)?.count) || 0;
        capped = mode === 'capped' && total >= countCap;
        if (total === 0) return { total: 0, items: [], ...partial };
      }
      const rows = pageSize > 0 && (mode === 'omit' || offset < total)
        ? db.prepare(plan.pageSql).all(...plan.pageParams)
        : [];
      const items = hydrateDirectPageRows(rows, { groupEditions, pageSize });
      const outTotal = mode === 'omit' ? items.length : total;
      return { total: outTotal, items, ...(capped ? { capped: true } : {}), ...partial };
    }

    /* ── Author + title split: "Садовников Пешком над облаками" ── */
    if (field === 'all' && isBooksFtsUsable()) {
      const split = resolveAuthorTitleSplit(query);
      if (split?.authorNames?.length && split.titleQuery) {
        const titlePlan = buildBooksFtsMatchQuery('title', split.titleQuery);
        const authorWhere = buildAuthorWhereFromMatchedNames(split.authorNames);
        if (titlePlan?.mode === 'fts' && titlePlan.match && authorWhere) {
          const filterParts = [];
          const filterParams = [];
          appendBookFilterSql(filterParts, filterParams, genreFilter, extraFilters, { alias: 'b' });
          const authorSql = authorWhere.where.replace(/active_books\./g, 'b.');
          const whereSql = ['books_fts MATCH ?', `(${authorSql})`, ...filterParts].join(' AND ');
          const whereParams = [titlePlan.match, ...authorWhere.params, ...filterParams];
          const titleNeedle = createSortKey(split.titleQuery);
          let ftsHit = false;
          let total = 0;
          let capped = false;
          if (mode === 'omit') {
            ftsHit = Boolean(db.prepare(`
              SELECT 1 FROM books_fts
              JOIN active_books b ON b.id = books_fts.id
              WHERE ${whereSql}
              LIMIT 1
            `).get(...whereParams));
          } else {
            const counted = resolveSqlTotal(
              `SELECT COUNT(*) AS count FROM books_fts JOIN active_books b ON b.id = books_fts.id WHERE ${whereSql}`,
              whereParams,
              `SELECT 1 FROM books_fts JOIN active_books b ON b.id = books_fts.id WHERE ${whereSql}`,
              whereParams
            );
            total = counted.total;
            capped = counted.capped;
            ftsHit = total > 0;
          }
          if (ftsHit) {
            const contentTokens = filterSearchContentTokens(String(titleNeedle || '').split(/\s+/));
            const items = queryFtsBookPage({
              groupEditions, match: titlePlan.match,
              whereSql,
              whereParams,
              needleKey: titleNeedle,
              contentTokens,
              sort,
              order,
              pageSize,
              offset,
              authorNames: split.authorNames,
              filterParts,
              filterParams
            });
            attachSeriesListsToBooks(items);
            const outTotal = mode === 'omit' ? items.length : total;
            return capped ? { total: outTotal, items, capped: true } : { total: outTotal, items };
          }
        }
      }
    }

    const ftsPlan = buildBooksFtsMatchQuery(field, query);
    const useFts = Boolean(ftsPlan?.mode === 'fts' && ftsPlan.match && isBooksFtsUsable());

    /* ── Hot path: FTS5 MATCH + bm25 (FTS must drive the plan — never scan all books) ── */
    if (useFts) {
      const needleKey = normalizeLookalikeSortKey(createSortKey(parsedQuery.value || query));
      const filterParts = [];
      const filterParams = [];
      appendBookFilterSql(filterParts, filterParams, genreFilter, extraFilters, { alias: 'b' });

      /* authors_search is already in books_fts; do not OR a full-table author EXISTS here. */
      const whereSql = ['books_fts MATCH ?', ...filterParts].join(' AND ');
      const whereParams = [ftsPlan.match, ...filterParams];

      const ftsWarmKey = (!boundedOnlyIds && mode !== 'omit')
        ? ftsSearchMemoKey({ groupEditions, mode, sort, order, pageSize, offset, whereSql, whereParams, needleKey })
        : '';
      const warmedFts = ftsWarmKey ? getFtsSearchMemo(ftsWarmKey) : null;
      if (warmedFts) {
        if (warmedFts.total > 0) {
          let items;
          if (groupEditions) {
            const ids = warmedFts.rows.map((r) => r.id);
            const books = getBooksByIds(ids);
            items = ids.map((id) => books.get(id)).filter(Boolean);
          } else {
            items = finalizeSearchBookPage(warmedFts.rows.map(mapBookListRow), pageSize);
          }
          attachSeriesListsToBooks(items);
          return warmedFts.capped ? { total: warmedFts.total, items, capped: true } : { total: warmedFts.total, items };
        }
        if (!BOOKS_FTS_ZERO_MATCH_LIKE_FALLBACK) {
          return { total: 0, items: [] };
        }
      }

      // Peek / count without forcing a full MATCH materialization when possible.
      let ftsHit = true;
      let total = 0;
      let capped = false;
      if (mode === 'omit') {
        ftsHit = Boolean(db.prepare(`
          SELECT 1
          FROM books_fts
          JOIN active_books b ON b.id = books_fts.id
          WHERE ${whereSql}
          LIMIT 1
        `).get(...whereParams));
      } else {
        /* Тот же фильтр, что у выдачи: скрытые языки/жанры и удалённые не входят в «Найдено». */
        const counted = resolveSqlTotal(
          `SELECT COUNT(*) AS count
           FROM books_fts
           JOIN active_books b ON b.id = books_fts.id
           WHERE ${whereSql}`,
          whereParams,
          `SELECT 1
           FROM books_fts
           JOIN active_books b ON b.id = books_fts.id
           WHERE ${whereSql}`,
          whereParams
        );
        total = counted.total;
        capped = counted.capped;
        ftsHit = total > 0;
      }

      if (ftsHit) {
        const contentTokens = filterSearchContentTokens(String(needleKey || '').split(/\s+/));
        /* Exact/phrase/ordered title beat bm25 so multi-word titles land on page 1. */
        const items = queryFtsBookPage({
          groupEditions, match: ftsPlan.match,
          whereSql,
          whereParams,
          needleKey,
          contentTokens,
          sort,
          order,
          pageSize,
          offset,
          filterParts,
          filterParams
        });

        attachSeriesListsToBooks(items);
        const outTotal = mode === 'omit' ? items.length : total;
        return capped ? { total: outTotal, items, capped: true } : { total: outTotal, items };
      }

      /*
       * isBooksFtsUsable() already checks the dirty flag and probes external-content
       * desynchronisation. Treat a zero MATCH from a healthy index as a real miss:
       * the old LIKE fallback scanned every searchable column and stalled the
       * event loop for seconds on NAS-sized catalogs. `*query` still selects the
       * explicit contains/LIKE path, and an unusable FTS still falls through below.
       */
      if (!BOOKS_FTS_ZERO_MATCH_LIKE_FALLBACK) {
        return { total: 0, items: [] };
      }
    }

    return runLocalPlan(likePage(input, { field, sort, pageSize, groupEditions, onlyIds, orderBy }));
  }

  function* regexPage({ query, genreFilter, extraFilters, offset }, { field, pageSize, groupEditions, orderBy }) {
    // Regex can't be pushed to SQLite, so we scan a limited window of rows
    // and filter in JS. 5000 is an intentional trade-off between coverage
    // and memory pressure — raising it increases peak RSS linearly.
    const REGEX_SCAN_LIMIT = 5000;
    const filterParts = [];
    const filterParams = [];
    appendBookFilterSql(filterParts, filterParams, genreFilter, extraFilters);
    const rows = yield { sql: `
      SELECT id, title, authors, genres, series, series_no AS seriesNo, ext, lang,
             ${groupEditions ? editionKey('active_books') + ' AS workKey,' : ''}
             lib_rate AS libRate, archive_name AS archiveName, keywords,
             title_search AS titleSearch,
             authors_search AS authorsSearch,
             series_search AS seriesSearch,
             genres_search AS genresSearch,
             keywords_search AS keywordsSearch
      FROM active_books
      ${filterParts.length ? `WHERE ${filterParts.join(' AND ')}` : ''}
      ORDER BY ${orderBy}
      LIMIT ${REGEX_SCAN_LIMIT}
    `, params: filterParams };
    const items = [];
    for (let i = 0; i < rows.length; i++) {
      if (i && i % 64 === 0) yield;
      const book = mapBookListRow(rows[i]);
      if (matchesBookSearchField(book, field, query)) items.push(book);
    }

    if (groupEditions) {
      const works = new Map();
      for (const { workKey, ...book } of items) if (!works.has(workKey)) works.set(workKey, book);
      const pageItems = [...works.values()].slice(offset, offset + pageSize);
      attachSeriesListsToBooks(pageItems);
      return { total: works.size, items: pageItems };
    }
    const pageItems = items.slice(offset, offset + pageSize);
    attachSeriesListsToBooks(pageItems);
    return { total: items.length, items: pageItems };
  }

  function* likePage({ query, parsedQuery, genreFilter, extraFilters, mode, countCap, offset },
    { field, sort, pageSize, groupEditions, onlyIds, orderBy }) {
    /* ── Fallback: LIKE (FTS dirty/unavailable, explicit `*`, or legacy flag) ── */
    const authorMatch = (field === 'all' || field === 'authors') ? buildAuthorWhereForBooks(query) : null;
    const sqlSearch = buildBookSearchSql(field, query);
    if (sqlSearch || authorMatch) {
      const needleKey = createSortKey(parsedQuery.value || query);
      const needleTokens = needleKey.split(/\s+/).filter(Boolean);

      const mainWhereParts = [];
      const mainWhereParams = [];
      if (sqlSearch) {
        mainWhereParts.push(sqlSearch.where);
        mainWhereParams.push(...sqlSearch.params);
      }
      if (authorMatch) {
        mainWhereParts.push(authorMatch.where);
        mainWhereParams.push(...authorMatch.params);
      }
      const searchWhere = mainWhereParts.map((p) => `(${p})`).join(' OR ');

      /* Bounded candidates instead of COUNT + ORDER BY over every active book: a rare `*needle`
         (Android retried a miss as «*Tolkien») scanned 700k rows twice and stalled the loop 21 s. */
      const candidates = Array.isArray(onlyIds)
        ? {
            ids: [...new Set(onlyIds.map((id) => String(id || '')).filter(Boolean))],
            capped: false,
            partial: false
          }
        : yield* likeCandidates({
          sqlSearch, authorMatch, operator: parsedQuery.operator, cap: countCap
        });
      const partialFlag = candidates.partial ? { partial: true } : {};
      if (!candidates.ids.length) return { total: 0, items: [], ...partialFlag };

      const fullWhereParts = ['active_books.id IN (SELECT value FROM json_each(?))', searchWhere];
      const fullWhereParams = [JSON.stringify(candidates.ids), ...mainWhereParams];
      appendBookFilterSql(fullWhereParts, fullWhereParams, genreFilter, extraFilters);
      const combinedWhere = fullWhereParts.map((p) => `(${p})`).join(' AND ');

      const distinct = groupEditions ? 'DISTINCT ' + editionKey('active_books') : '1';
      const limit = mode === 'capped' ? ' LIMIT ' + countCap : '';
      const total = mode === 'omit' ? 0 : (yield {
        sql: `SELECT COUNT(*) AS count FROM (SELECT ${distinct} FROM active_books WHERE ${combinedWhere}${limit})`,
        params: fullWhereParams, mode: 'get'
      }).count;
      const capped = candidates.capped || (mode === 'capped' && total >= countCap);

      const titleRankParts = [];
      const titleRankParams = [];
      if (sqlSearch && needleKey) {
        const col = field === 'all' ? 'title_search' : ({ title: 'title_search', authors: 'authors_search', series: 'series_search' }[field] || null);
        if (col) {
          titleRankParts.push(`WHEN LOWER(COALESCE(${col}, '')) = ? THEN 0`);
          titleRankParams.push(needleKey);
          titleRankParts.push(`WHEN LOWER(COALESCE(${col}, '')) LIKE ? THEN 0`);
          titleRankParams.push(`${needleKey} %`);
          if (needleTokens.length > 1) {
            const reversedKey = [...needleTokens].reverse().join(' ');
            titleRankParts.push(`WHEN LOWER(COALESCE(${col}, '')) = ? THEN 0`);
            titleRankParams.push(reversedKey);
            titleRankParts.push(`WHEN LOWER(COALESCE(${col}, '')) LIKE ? THEN 0`);
            titleRankParams.push(`${reversedKey} %`);
            const ordered = buildOrderedTitleLikePattern(filterSearchContentTokens(needleTokens));
            if (ordered) {
              titleRankParts.push(`WHEN LOWER(COALESCE(${col}, '')) LIKE ? THEN 1`);
              titleRankParams.push(ordered);
            }
          }
          titleRankParts.push(`WHEN LOWER(COALESCE(${col}, '')) LIKE ? THEN 3`);
          titleRankParams.push(`${needleKey}%`);
        }
      }

      let rankSQL;
      const allRankParams = [];
      if (titleRankParts.length && authorMatch) {
        rankSQL = `CASE ${titleRankParts.join(' ')} ELSE COALESCE(${authorMatch.authorRankSQL}, 20) END`;
        allRankParams.push(...titleRankParams, ...authorMatch.authorRankParams);
      } else if (titleRankParts.length) {
        rankSQL = `CASE ${titleRankParts.join(' ')} ELSE 4 END`;
        allRankParams.push(...titleRankParams);
      } else if (authorMatch) {
        rankSQL = authorMatch.authorRankSQL;
        allRankParams.push(...authorMatch.authorRankParams);
      } else {
        rankSQL = '';
      }

      /* Title/author rank first (same priority as FTS titleBoost over bm25). */
      const rankedOrderBy = !rankSQL
        ? orderBy
        : sort === 'series'
          ? `${orderBy}, ${rankSQL} ASC`
          : `${rankSQL} ASC, ${orderBy}`;
      if (groupEditions && pageSize > 0) {
        const rows = yield { sql: `SELECT id, ${editionKey('active_books')} AS workKey
          FROM active_books WHERE ${combinedWhere} ORDER BY ${rankedOrderBy}`,
          params: [...fullWhereParams, ...allRankParams] };
        const items = selectRankedEditions(rows, offset, pageSize);
        return { total: mode === 'omit' ? items.length : total, items, capped, ...partialFlag };
      }
      const items = pageSize > 0
        ? finalizeSearchBookPage((yield { sql: `
        SELECT id, title, authors, genres, series, series_no AS seriesNo, ext, lang,
               lib_rate AS libRate, archive_name AS archiveName, date AS bookDate
        FROM active_books
        WHERE ${combinedWhere}
        ORDER BY ${rankedOrderBy}
        LIMIT ? OFFSET ?
      `, params: [...fullWhereParams, ...allRankParams, pageSize, offset] }).map(mapBookListRow), pageSize)
        : [];

      attachSeriesListsToBooks(items);
      const outTotal = mode === 'omit' ? items.length : total;
      return capped ? { total: outTotal, items, capped: true, ...partialFlag } : { total: outTotal, items, ...partialFlag };
    }

    return { total: 0, items: [] };
  }

  /** Levenshtein distance for short catalog tokens (did-you-mean). */
  /* Did-you-mean & title token dictionary moved to src/inpx-search-didyoumean.js. */

  /**
   * Genres present among books matching q + filters (genre filter excluded — faceted UX).
   * Used by Android/web filter sheet to offer only relevant genres.
   */
  const searchGenresMapRows = (rows) => withGenreNameEn((rows || []).map((row) => ({
    name: row.name,
    displayName: row.displayName || row.name,
    bookCount: Math.max(0, Math.floor(Number(row.bookCount) || 0))
  })));

  const searchGenresFinalize = (items) => ({
    scoped: true,
    items: [...(items || [])].sort((a, b) => {
      const la = String(a?.displayName || a?.name || '').trim();
      const lb = String(b?.displayName || b?.name || '').trim();
      return la.localeCompare(lb, 'ru', { sensitivity: 'base' });
    })
  });

  /**
   * Same answer as `listSearchGenres`, but the heavy case — genres among all books matching filters other than
   * language (format / year / rating / series flag: a GROUP BY over every matching book × genre, 2–3 s) — runs on
   * the query worker instead of the event loop.
   */
  async function listSearchGenresAsync(opts = {}) {
    const { query = '', lang = '', langs = null, format = '', year = 0, minRate = 0, hasSeries = null, limit = 100 } = opts;
    if (String(query || '').trim()) return listSearchGenres(opts);
    const extraFilters = buildCatalogExtraFilters({ lang, langs, format, year, minRate, hasSeries });
    if (!extraFilters.length) return { items: [], scoped: false };
    const langOnly = !format && !(Number(year) > 0) && !(Number(minRate) >= 1) && hasSeries == null;
    if (langOnly && catalogLangCountsReady()) return listSearchGenres(opts);
    const lim = Math.min(200, Math.max(1, Math.floor(Number(limit) || 100)));
    const whereParts = [];
    const params = [];
    for (const ef of extraFilters) {
      whereParts.push(ef.where.replace(/active_books\./g, 'b.'));
      params.push(...ef.params);
    }
    const sql = `
      SELECT g.name AS name, COALESCE(g.display_name, g.name) AS displayName, COUNT(DISTINCT bg.book_id) AS bookCount
      FROM active_books b
      JOIN book_genres bg ON bg.book_id = b.id
      JOIN genres_catalog g ON g.id = bg.genre_id
      WHERE ${whereParts.join(' AND ')}
      GROUP BY g.id
      ORDER BY bookCount DESC, displayName ASC
      LIMIT ?`;
    const rows = await queryAsync(sql, [...params, lim], { lane: 'heavy', requestBound: true });
    return searchGenresFinalize(searchGenresMapRows(rows));
  }

  function listSearchGenres({
    query = '',
    lang = '',
    langs = null,
    format = '',
    year = 0,
    minRate = 0,
    hasSeries = null,
    limit = 100
  } = {}) {
    const q = String(query || '').trim();
    const extraFilters = buildCatalogExtraFilters({ lang, langs, format, year, minRate, hasSeries });
    const lim = Math.min(200, Math.max(1, Math.floor(Number(limit) || 100)));
    if (!q && !extraFilters.length) {
      return { items: [], scoped: false };
    }

    const mapRows = searchGenresMapRows;

    const runGrouped = (fromSql, params) => mapRows(db.prepare(`
      SELECT g.name AS name,
             COALESCE(g.display_name, g.name) AS displayName,
             COUNT(DISTINCT bg.book_id) AS bookCount
      ${fromSql}
      GROUP BY g.id
      ORDER BY bookCount DESC, displayName ASC
      LIMIT ?
    `).all(...params, lim));

    const finalize = searchGenresFinalize;

    if (!q) {
      /* Language-only scope (the profile's content languages — every catalog page of such a user): per-language
         genre counters, not a GROUP BY over every visible book × its genres (~3 s on 620k books). */
      const langOnly = !format && !(Number(year) > 0) && !(Number(minRate) >= 1) && hasSeries == null;
      const langClause = langOnly && catalogLangCountsReady() ? languageFilterClause('c.lang', lang, langs) : null;
      const counts = langClause ? {
        sql: `(SELECT c.id AS id, SUM(c.book_count) AS bookCount FROM catalog_lang_counts c
          WHERE c.kind = ${Number(CATALOG_LANG_KIND.genres)} AND ${langClause.where}
          GROUP BY c.id HAVING SUM(c.book_count) > 0)`,
        params: langClause.params
      } : null;
      if (counts) {
        return finalize(mapRows(db.prepare(`
          SELECT g.name AS name, COALESCE(g.display_name, g.name) AS displayName, c.bookCount AS bookCount
          FROM ${counts.sql} c
          JOIN genres_catalog g ON g.id = c.id
          ORDER BY c.bookCount DESC, displayName ASC
          LIMIT ?
        `).all(...counts.params, lim)));
      }
      const whereParts = [];
      const whereParams = [];
      for (const ef of extraFilters) {
        whereParts.push(ef.where.replace(/active_books\./g, 'b.'));
        whereParams.push(...ef.params);
      }
      const whereSql = whereParts.length ? `WHERE ${whereParts.join(' AND ')}` : '';
      return finalize(runGrouped(`
          FROM active_books b
          JOIN book_genres bg ON bg.book_id = b.id
          JOIN genres_catalog g ON g.id = bg.genre_id
          ${whereSql}
        `, whereParams));
    }

    const field = 'all';
    const parsedQuery = parseSearchOperator(q);
    if (parsedQuery.operator === '~') {
      // Rare path: sample books then collect genres in JS.
      const filterParts = [];
      const filterParams = [];
      appendBookFilterSql(filterParts, filterParams, null, extraFilters);
      const books = db.prepare(`
        SELECT id, title, authors, genres, series, series_no AS seriesNo, ext, lang,
               lib_rate AS libRate, archive_name AS archiveName, keywords,
               title_search AS titleSearch, authors_search AS authorsSearch,
               series_search AS seriesSearch, genres_search AS genresSearch,
               keywords_search AS keywordsSearch
        FROM active_books
        ${filterParts.length ? `WHERE ${filterParts.join(' AND ')}` : ''}
        LIMIT 5000
      `).all(...filterParams)
        .map(mapBookListRow)
        .filter((book) => matchesBookSearchField(book, field, q));
      const ids = books.map((b) => b.id).filter(Boolean);
      if (!ids.length) return finalize([]);
      const placeholders = ids.map(() => '?').join(',');
      return finalize(runGrouped(`
          FROM active_books b
          JOIN book_genres bg ON bg.book_id = b.id
          JOIN genres_catalog g ON g.id = bg.genre_id
          WHERE b.id IN (${placeholders})
        `, ids));
    }

    const ftsPlan = buildBooksFtsMatchQuery(field, q);
    const useFts = Boolean(ftsPlan?.mode === 'fts' && ftsPlan.match && isBooksFtsUsable());

    /* Cap matched books before GROUP BY — full MATCH/LIKE + genre join on Flibusta is slow. */
    const GENRE_MATCH_CAP = 2000;

    if (useFts) {
      const filterParts = [];
      const filterParams = [];
      appendBookFilterSql(filterParts, filterParams, null, extraFilters, { alias: 'b' });
      const whereSql = ['books_fts MATCH ?', ...filterParts].join(' AND ');
      const whereParams = [ftsPlan.match, ...filterParams];
      const peek = db.prepare(`
        SELECT 1
        FROM books_fts
        JOIN active_books b ON b.id = books_fts.id
        WHERE ${whereSql}
        LIMIT 1
      `).get(...whereParams);
      if (peek) {
        return finalize(runGrouped(`
            FROM (
              SELECT b.id AS id
              FROM books_fts
              JOIN active_books b ON b.id = books_fts.id
              WHERE ${whereSql}
              LIMIT ${GENRE_MATCH_CAP}
            ) matched
            JOIN book_genres bg ON bg.book_id = matched.id
            JOIN genres_catalog g ON g.id = bg.genre_id
          `, whereParams));
      }
    }

    const authorMatch = buildAuthorWhereForBooks(q);
    const sqlSearch = buildBookSearchSql(field, q);
    if (!sqlSearch && !authorMatch) return finalize([]);

    const mainWhereParts = [];
    const mainWhereParams = [];
    if (sqlSearch) {
      mainWhereParts.push(sqlSearch.where);
      mainWhereParams.push(...sqlSearch.params);
    }
    if (authorMatch) {
      mainWhereParts.push(authorMatch.where);
      mainWhereParams.push(...authorMatch.params);
    }
    const searchWhere = mainWhereParts.map((p) => `(${p})`).join(' OR ');
    /* Same bounded candidates as searchBooks: an FTS miss must not LIKE-scan every book. */
    const candidates = collectLikeFallbackBookIds({
      sqlSearch, authorMatch, operator: parseSearchOperator(q).operator, cap: GENRE_MATCH_CAP
    });
    if (!candidates.ids.length) return finalize([]);
    const fullWhereParts = ['active_books.id IN (SELECT value FROM json_each(?))', searchWhere];
    const fullWhereParams = [JSON.stringify(candidates.ids), ...mainWhereParams];
    appendBookFilterSql(fullWhereParts, fullWhereParams, null, extraFilters);
    const combinedWhere = fullWhereParts.map((p) => `(${p})`).join(' AND ');

    return finalize(runGrouped(`
        FROM (
          SELECT id FROM active_books WHERE ${combinedWhere}
          LIMIT ${GENRE_MATCH_CAP}
        ) matched
        JOIN book_genres bg ON bg.book_id = matched.id
        JOIN genres_catalog g ON g.id = bg.genre_id
      `, fullWhereParams));
  }

  /**
   * Totals for books / authors / series (`GET /api/search`, web search chips).
   * Book totals use capped COUNT (≤10001) — full FTS COUNT on popular queries is too slow.
   * `routeField` is always null (web Enter opens books; no smart redirect).
   * Pass `booksTotal` when the books page was already loaded to skip a second COUNT.
   */
  /** Лог только медленных поисковых вызовов: по строке видно, какой шаг тормозит на конкретной машине. */
  const SLOW_SEARCH_LOG_MS = Number(process.env.SLOW_SEARCH_LOG_MS) || 300;
  function logSlowSearchSteps(label, query, steps) {
    const total = steps.reduce((sum, [, ms]) => sum + ms, 0);
    if (total < SLOW_SEARCH_LOG_MS) return;
    const detail = steps.map(([name, ms]) => `${name}=${ms}ms`).join(' ');
    console.warn(`[perf] slow ${label} q="${String(query).slice(0, 60)}" total=${total}ms ${detail}`);
  }

  function searchOverview({
    query = '',
    booksTotal: booksTotalIn = null,
    booksCapped: booksCappedIn = null,
    lang = '',
    langs = null
  } = {}) {
    const q = String(query || '').trim();
    if (!q) {
      return {
        query: '',
        books: { total: 0 },
        authors: { total: 0 },
        series: { total: 0 },
        preferredField: null,
        routeField: null
      };
    }
    let bookTotal;
    let booksCapped;
    const booksPrecomputed = booksTotalIn != null && Number.isFinite(Number(booksTotalIn));
    const langFilterActive = Boolean(String(lang || '').trim()) || (Array.isArray(langs) && langs.length > 0);
    /* listAuthors/listSeries take language sets; a single explicit/saved language arrives as `lang`. */
    const entityLangs = Array.isArray(langs) && langs.length ? langs : (lang ? [String(lang).trim()] : langs);
      const tOverview = Date.now();
    if (booksPrecomputed) {
      bookTotal = Math.max(0, Math.floor(Number(booksTotalIn) || 0));
      booksCapped = Boolean(booksCappedIn);
    } else {
      /* Counts only — do not materialize/rank a books page here. */
      const books = searchBooks({
        query: q, groupEditions: true, lang, langs,
        page: 1,
        pageSize: 0,
        field: 'all',
        sort: 'title',
        totalMode: 'capped',
        allowTypoRetry: false
      });
      bookTotal = Math.max(0, Math.floor(Number(books.total) || 0));
      booksCapped = Boolean(books.capped);
    }
    const tBooks = Date.now();
    const authors = listAuthors({ query: q, page: 1, pageSize: 1, sort: 'count', langs: entityLangs, overview: true });
    const tAuthors = Date.now();
    const authorsTotal = Math.max(0, Math.floor(Number(authors.total) || 0));
    let series = listSeries({ query: q, page: 1, pageSize: 3, sort: 'count', nameOnly: true, langs: entityLangs, overview: true });
    logSlowSearchSteps('overview', q, [['books', tBooks - tOverview], ['authors', tAuthors - tBooks], ['series', Date.now() - tAuthors]]);
    let seriesTotal = Math.max(0, Math.floor(Number(series.total) || 0));
    const detectPreferred = () => detectPreferredSearchField({
      query: q,
      booksTotal: bookTotal,
      authorsTotal,
      seriesTotal,
      seriesSamples: series.items || []
    });
    let preferredField = detectPreferred();
    /* Old language-filtered overview passed up to 1000 series rows to the hint heuristic. If the
       top 3 by count are not a prefix match but books exist, make the same wider sample call only
       for this ambiguous hint case (never when authors already force preferredField=null). */
    if (!preferredField && langFilterActive && seriesTotal > (series.items?.length || 0) && authorsTotal === 0 && bookTotal > 0) {
      series = listSeries({ query: q, page: 1, pageSize: 1000, sort: 'count', nameOnly: true, langs: entityLangs });
      seriesTotal = Math.max(0, Math.floor(Number(series.total) || 0));
      preferredField = detectPreferred();
    }
    /* Прогрев первой страницы нужен только для /api/search (клиент потом откроет каталог).
       Когда книги уже посчитаны вызывающим (/catalog), это был бы повтор той же выдачи
       и второй блокирующий проход по FTS сразу после ответа. */
    if (!booksPrecomputed && !langFilterActive) {
      const warmQuery = q;
      setImmediate(() => {
        try {
          const page = searchBooks({
            query: warmQuery,
            page: 1,
            pageSize: 24,
            field: 'all',
            sort: 'title',
            totalMode: 'capped',
            allowTypoRetry: false
          });
          rememberWarmSearchBooksPage(warmQuery, 'title', { ...page, field: 'books' });
        } catch {
          /* warmup best-effort */
        }
      });
    }
    return {
      query: q,
      books: {
        total: booksCapped ? Math.min(bookTotal, 10_000) : bookTotal,
        capped: booksCapped
      },
      authors: { total: authorsTotal },
      series: { total: seriesTotal },
      preferredField,
      routeField: null
    };
  }

  /**
   * Cross-mode recovery when the active search mode returned nothing.
   * Additive: callers may ignore searchHints.
   */
  function buildSearchRecoveryHints({ query = '', field = 'books', langs = null } = {}) {
    const q = String(query || '').trim();
    const hints = { alternateModes: [], didYouMean: [], tip: null };
    if (!q) return hints;

    const normalizedField = ['books', 'authors', 'series'].includes(field) ? field : 'books';

    if (normalizedField !== 'authors') {
      const authors = listAuthors({ query: q, page: 1, pageSize: 3, sort: 'count', langs });
      if (authors.total > 0) {
        hints.alternateModes.push({
          field: 'authors',
          total: authors.total,
          samples: authors.items.slice(0, 3).map((row) => ({
            name: row.name,
            displayName: row.displayName || row.name,
            bookCount: row.bookCount
          }))
        });
        if (normalizedField === 'books') {
          hints.tip = 'try_authors';
        }
      }
    }

    if (normalizedField !== 'series') {
      const series = listSeries({ query: q, page: 1, pageSize: 3, sort: 'count', langs });
      if (series.total > 0) {
        hints.alternateModes.push({
          field: 'series',
          total: series.total,
          samples: series.items.slice(0, 3).map((row) => ({
            name: row.name,
            displayName: row.displayName || row.name,
            bookCount: row.bookCount
          }))
        });
        if (normalizedField === 'books' && !hints.tip) {
          hints.tip = 'try_series';
        }
      }
    }

    if (normalizedField !== 'books') {
      const books = searchBooks({ query: q, page: 1, pageSize: 3, field: 'all', sort: 'title', langs });
      if (books.total > 0) {
        hints.alternateModes.push({
          field: 'books',
          total: books.total,
          samples: books.items.slice(0, 3).map((row) => ({
            id: row.id,
            title: row.title,
            authors: row.authors
          }))
        });
        if (!hints.tip) hints.tip = 'try_books';
      }
    }

    hints.didYouMean = findDidYouMeanSuggestions(q, 3);
    return hints;
  }

  /** WHERE + params of plain catalog browse (no text query) — shared by `searchCatalog` and `warmBrowseTotal`. */
  /* Browse filter/clause & tail-flip helpers moved to src/inpx-search-filters.js. */
  const _browseTotalInflight = new Map();

  function requestBrowseTotal(key, query, lane, priority) {
    const pending = _browseTotalInflight.get(key);
    if (pending) return pending;
    const generation = getRuntimeQueryCacheGeneration();
    const job = queryAsync(query.sql, query.params, { mode: 'get', lane, priority })
      .then(row => {
        const total = Number(row?.count) || 0;
        if (_browseTotalInflight.get(key) === job && getRuntimeQueryCacheGeneration() === generation) {
          query.recordRow?.(row);
          if (!_browseTotalMemo.has(key) && _browseTotalMemo.size >= 64) {
            _browseTotalMemo.delete(_browseTotalMemo.keys().next().value);
          }
          _browseTotalMemo.set(key, { total, at: Date.now() });
        }
        return total;
      })
      .finally(() => { if (_browseTotalInflight.get(key) === job) _browseTotalInflight.delete(key); });
    _browseTotalInflight.set(key, job);
    return job;
  }

  /** ORDER BY of a plain browse page (see the sidecar note in `searchBooks`). */
  function browseListOrderBy(sort, order) {
    return sort === 'recent' && enabledSourcesHaveMixedSidecarFlag()
      ? applyOrder('COALESCE(s.flibusta_sidecar, 0) DESC, COALESCE(NULLIF(b.date, \'\'), b.imported_at) DESC, b.imported_at DESC, b.id DESC', order)
      : resolveBookAliasSort(sort, 'b', order);
  }

  // Check both local and external writes before reusing a position across requests.
  function browseVersion() {
    return [getRuntimeQueryCacheGeneration(), db.pragma('data_version', { simple: true }),
      db.prepare('SELECT total_changes() AS n').get().n].join('/');
  }

  async function readBrowsePage(options, sequential, reversed = false) {
    const query = browsePageQuery(options);
    const memo = takeBrowsePageMemo(query.key);
    if (memo) return memo;
    const run = q => queryAsync(q.sql, q.params, { lane: 'interactive', requestBound: true });
    const { pageSize, offset, pageWhere, pageParams, listOrderBy } = options;
    if (!sequential || pageSize > 200 || pageParams.length > 32) return run(query);

    // Only the server-generated ORDER BY reaches here. Split at direction markers,
    // never at commas within COALESCE. Include the id tie-breaker in the cursor.
    const version = browseVersion();
    const anchorKey = at => JSON.stringify([query.sql, pageParams, pageSize, at]);
    const anchor = pageAnchors.get(anchorKey(offset));
    const seek = anchor?.version === version;
    const backward = seek && anchor.backward;
    const reverseScan = reversed !== backward;
    const seekOrder = reverseScan ? reverseOrderSql(listOrderBy) : listOrderBy;
    const terms = seekOrder.split(/(?<= ASC| DESC), /).map(term => {
      const match = term.match(/^(.+) (ASC|DESC)$/);
      return match && { column: match[1], desc: match[2] === 'DESC' };
    });
    if (terms.some(term => !term) || terms.at(-1).column !== 'b.id') return run(query);
    const selectKeys = terms.map(({ column }, i) => column + ' AS seek' + i).join(', ') + ',';
    let cursor = {};
    if (seek) {
      // For each equal prefix, advance by the next sort field. SQLite puts
      // NULL first in ASC and last in DESC. A leading range keeps the index seek.
      const params = [...pageParams];
      const { column, desc } = terms[0];
      // An OR for NULL here disables the ordered range scan. A descending page
      // that crosses into NULLs falls back to the original query below.
      const range = column + (desc ? ' <= ?' : ' >= ?');
      params.push(anchor.values[0]);
      function after(i) {
        const { column, desc } = terms[i];
        const cmp = desc ? '(' + column + ' < ? OR ' + column + ' IS NULL)' : column + ' > ?';
        params.push(anchor.values[i]);
        if (i === terms.length - 1) return cmp;
        params.push(anchor.values[i]);
        return '(' + cmp + ' OR (' + column + ' = ? AND ' + after(i + 1) + '))';
      }
      cursor = { listOrderBy: seekOrder, offset: 0, pageWhere: pageWhere + (pageWhere ? ' AND ' : ' WHERE ') + range + ' AND ' + after(0), pageParams: params };
    }
    // When every book is visible and represents one work, skip in the title
    // index alone. Check both cardinalities in the page snapshot, retain the
    // visibility and edition predicates, and fall back on any mismatch.
    let rows;
    if (!seek && options.plainTitleTotal && offset >= 10_000 && !pageParams.length) {
      const narrow = `(SELECT COUNT(*) FROM books) = ?
        AND (SELECT COUNT(*) FROM active_book_ids) = ?
        AND b.id IN (SELECT b.id FROM books b ORDER BY ${listOrderBy} LIMIT ? OFFSET ?)`;
      rows = await run(browsePageQuery({
        ...options, selectKeys, offset: 0,
        pageWhere: pageWhere ? `${pageWhere} AND ${narrow}` : `WHERE ${narrow}`,
        pageParams: [options.plainTitleTotal, options.plainTitleTotal, pageSize, offset]
      }));
      if (rows.length !== pageSize || version !== browseVersion()) rows = null;
    }
    rows ??= await run(browsePageQuery({ ...options, ...cursor, selectKeys }));
    if (seek && (rows.length !== pageSize || version !== browseVersion())) return run(query);
    if (reverseScan && seek) rows.reverse();
    // Rows are back in query order. Each edge can seed the adjacent full page.
    if (rows.length === pageSize && version === browseVersion()) {
      for (const backward of [false, true]) {
        const previous = backward !== reversed;
        const at = previous ? offset - pageSize : offset + pageSize;
        const values = terms.map((_, i) => rows.at(previous ? 0 : -1)['seek' + i]);
        if (at < 0 || values.some(value => value == null)) continue;
        const key = anchorKey(at);
        pageAnchors.delete(key);
        if (pageAnchors.size >= 64) pageAnchors.delete(pageAnchors.keys().next().value);
        pageAnchors.set(key, { version, values, backward });
      }
    }
    for (const row of rows) for (let i = 0; i < terms.length; i++) delete row['seek' + i];
    return rows;
  }

  /** SQL + params of one plain browse page; `key` names the result in `_browsePageMemo`. */
  function browsePageQuery({ pageFrom, pageWhere, pageParams, listOrderBy, lang, langs, pageSize, offset, selectKeys = '' }) {
    // Avoid a source lookup per skipped row on deep catalog jumps.
    const sourceJoin = pageFrom === BROWSE_FROM_PROJECTION && !/\bs\./i.test(pageWhere + ' ' + listOrderBy + ' ' + selectKeys)
      ? '' : 'LEFT JOIN sources s ON s.id = b.source_id';
    const sql = `
        SELECT ${selectKeys} b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo, b.ext, b.lang, b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted
        FROM ${pageFrom}
        ${sourceJoin}
        ${langFilterIsBroad(lang, langs) ? pageWhere.replace(/\bb\.lang\b/g, '+b.lang') : pageWhere}
        ORDER BY ${listOrderBy}
        LIMIT ? OFFSET ?
      `;
    const params = [...pageParams, pageSize, offset];
    return { sql, params, key: `${getRuntimeQueryCacheGeneration()}|${sql}|${JSON.stringify(params)}` };
  }

  /* Rows of browse pages read on the query worker, taken once by the next `searchBooks` of the same page. A pinned smart
     shelf «sf_action + оценка 5 + в серии» reads up to 100 000 rows of the genre's list: 0.4 s warm, but after a restart on
     a cold disk the home page froze the whole server for 55 s. */
  const BROWSE_PAGE_MEMO_TTL_MS = 2 * 60_000;
  const _browsePageMemo = new Map(); // key -> { rows, at }
  const _browsePageInflight = new Map();
  const _ftsSearchMemo = new Map(); // key -> { total, capped, rows, at }
  const _ftsSearchInflight = new Map();

  function ftsSearchMemoKey({ groupEditions, mode, sort, order, pageSize, offset, whereSql, whereParams, needleKey }) {
    return `${getRuntimeQueryCacheGeneration()}|fts|${groupEditions ? 'ed' : 'raw'}|${mode}|${sort}|${order}|${pageSize}|${offset}|${whereSql}|${JSON.stringify(whereParams)}|${needleKey}`;
  }

  function getFtsSearchMemo(key) {
    const hit = _ftsSearchMemo.get(key);
    if (!hit) return null;
    if (Date.now() - hit.at < BROWSE_PAGE_MEMO_TTL_MS) return hit;
    _ftsSearchMemo.delete(key);
    return null;
  }

  function takeBrowsePageMemo(key) {
    const hit = _browsePageMemo.get(key);
    if (!hit) return null;
    _browsePageMemo.delete(key);
    return Date.now() - hit.at < BROWSE_PAGE_MEMO_TTL_MS ? hit.rows : null;
  }

  /**
   * Warms broad FTS queries (> FTS_RANK_WINDOW raw FTS hits) on the query worker so full
   * SQL ranking + edition dedup stay off the main event loop while preserving exact
   * cross-page ordering and dedup parity with `rankedEditions`. Never throws.
   */
  async function warmBroadFtsSearchPage({
    query = '', field = 'all', genre = '', genreMode = 'or', lang = '', langs = null,
    format = '', year = 0, minRate = 0, hasSeries = null, hideReadUser = '',
    sort = 'title', order = '', page = 1, pageSize = 24, groupEditions = false, totalMode = 'capped'
  } = {}) {
    try {
      const prepared = prepareSearchQueryInput(query);
      if (!prepared.trim() || !(pageSize > 0) || !isBooksFtsUsable()) return;
      const bookFieldMap = {
        books: 'all', title: 'title', 'book-authors': 'authors',
        'book-series': 'series', genres: 'genres', keywords: 'keywords'
      };
      const resolvedField = bookFieldMap[field] || field;
      if (!['all', 'title', 'authors', 'series', 'genres', 'keywords'].includes(resolvedField)) return;
      const parsedQuery = parseSearchOperator(prepared);
      if (parsedQuery.operator === '~' || parsedQuery.operator === '*') return;
      if (resolvedField === 'all' && resolveAuthorTitleSplit(prepared)?.authorNames?.length) return;
      const ftsPlan = buildBooksFtsMatchQuery(resolvedField, prepared);
      if (ftsPlan?.mode !== 'fts' || !ftsPlan.match) return;
      // Small result sets (<= 400 raw hits) are already ranked in memory by tryFastFtsBookPage.
      if (ftsRankWindow(ftsPlan.match).length <= FTS_RANK_WINDOW) return;

      const mode = ['exact', 'capped'].includes(totalMode) ? totalMode : 'capped';
      const countCap = 10_001;
      const offset = (Math.max(1, Math.floor(Number(page) || 1)) - 1) * pageSize;
      const genreFilter = buildGenreFilterSql(genre, genreMode);
      const extraFilters = buildCatalogExtraFilters({
        lang,
        langs: Array.isArray(langs) ? langs : [],
        format,
        year,
        minRate,
        hasSeries: parseHasSeries(hasSeries),
        hideReadUser
      });
      const filterParts = [];
      const filterParams = [];
      appendBookFilterSql(filterParts, filterParams, genreFilter, extraFilters, { alias: 'b' });
      const whereSql = ['books_fts MATCH ?', ...filterParts].join(' AND ');
      const whereParams = [ftsPlan.match, ...filterParams];
      const needleKey = normalizeLookalikeSortKey(createSortKey(parsedQuery.value || prepared));
      const key = ftsSearchMemoKey({ groupEditions, mode, sort, order, pageSize, offset, whereSql, whereParams, needleKey });
      if (getFtsSearchMemo(key)) return;

      let job = _ftsSearchInflight.get(key);
      if (!job) {
        const { totalSql, totalParams, pageSql, pageParams } = buildFtsDirectSql({
          projected: isActiveBooksProjectionFresh(),
          whereSql, whereParams, needleKey, groupEditions, mode, countCap, sort, order, pageSize, offset,
          resolveBookAliasSort
        });

        const gen = getRuntimeQueryCacheGeneration();
        job = (async () => {
          const totalRow = await queryAsync(totalSql, totalParams, { mode: 'get', lane: 'interactive' });
          const total = Number(totalRow?.count) || 0;
          const capped = mode === 'capped' && total >= countCap;
          let rows = [];
          if (total > 0) {
            const fetched = await queryAsync(pageSql, pageParams, { mode: 'all', lane: 'interactive' });
            if (!Array.isArray(fetched)) return;
            rows = fetched;
          }
          if (getRuntimeQueryCacheGeneration() !== gen || _ftsSearchInflight.get(key) !== job) return;
          if (_ftsSearchMemo.size >= 32) _ftsSearchMemo.delete(_ftsSearchMemo.keys().next().value);
          _ftsSearchMemo.set(key, { total, capped, rows, at: Date.now() });
        })()
          .finally(() => { if (_ftsSearchInflight.get(key) === job) _ftsSearchInflight.delete(key); });
        _ftsSearchInflight.set(key, job);
      }
      await job;
    } catch (error) {
      if (error.code === 'SERVER_BUSY' || error.queryFailed) throw error;
    }
  }

  /**
   * Reads a plain browse page (no text query) or a broad FTS search page (> 400 raw FTS hits)
   * on the query worker, so the next `searchCatalog` of that page takes the rows from the memo
   * instead of reading/sorting them on the event loop. Never throws.
   */
  async function warmBrowsePage({
    query = '', field = 'all', genre = '', genreMode = 'or', letter = '', lang = '', langs = null,
    format = '', year = 0, minRate = 0, hasSeries = null, hideReadUser = '',
    sort = 'title', order = '', page = 1, pageSize = 24, groupEditions = false, totalMode = 'capped'
  } = {}) {
    try {
      if (String(prepareSearchQueryInput(query) || '').trim()) {
        await warmBroadFtsSearchPage({
          query, field, genre, genreMode, lang, langs, format, year, minRate,
          hasSeries, hideReadUser, sort, order, page, pageSize, groupEditions, totalMode
        });
        return;
      }
      const projectionFresh = isActiveBooksProjectionFresh();
      const browseBooksView = projectionFresh ? 'catalog_active_books' : 'active_books';
      const letterNorm = String(letter || '').trim().toLowerCase();
      const extraFilters = buildCatalogExtraFilters({ lang, langs, format, year, minRate, hasSeries, hideReadUser });
      const genreFilter = buildGenreFilterSql(genre, genreMode);
      const offset = (Math.max(1, Math.floor(Number(page) || 1)) - 1) * pageSize;
      const { whereSql, params } = browseWhere(genreFilter, letterNorm, extraFilters);
      const memoKey = `${groupEditions ? 'ed:' : ''}${browseBooksView}|${whereSql}|${JSON.stringify(params)}`;
      const memoHit = _browseTotalMemo.get(memoKey);
      const memoFresh = Boolean(memoHit) && (Date.now() - memoHit.at) < PAGE_CACHE_TTL_MS;
      const flip = resolveTailFlip(offset, pageSize, memoHit?.total ?? -1, memoFresh);
      if (flip.empty) return;
      const driven = genreFilter ? genreDrivenBrowse(genre, genreMode, projectionFresh, letterNorm, extraFilters, offset) : null;
      const baseWhere = driven ? driven.whereSql : whereSql;
      const baseParams = driven ? driven.params : params;
      const listOrderBy = browseListOrderBy(sort, order);
      const pageQuery = browsePageQuery({
        pageFrom: driven ? driven.from : browseSource(projectionFresh),
        pageWhere: groupEditions ? `${baseWhere} ${baseWhere ? 'AND' : 'WHERE'} ${editionLeader(projectionFresh, whereSql)}` : baseWhere,
        pageParams: groupEditions ? [...baseParams, ...params] : baseParams,
        listOrderBy: flip.reversed ? reverseOrderSql(listOrderBy) : listOrderBy,
        lang, langs, pageSize: flip.limit, offset: flip.offset
      });
      const hit = _browsePageMemo.get(pageQuery.key);
      if (hit && Date.now() - hit.at < BROWSE_PAGE_MEMO_TTL_MS) return;
      let job = _browsePageInflight.get(pageQuery.key);
      if (!job) {
        job = queryAsync(pageQuery.sql, pageQuery.params, { mode: 'all', lane: 'interactive' })
          .then((rows) => {
            if (_browsePageInflight.get(pageQuery.key) !== job || !Array.isArray(rows)) return;
            if (_browsePageMemo.size >= 32) _browsePageMemo.delete(_browsePageMemo.keys().next().value);
            _browsePageMemo.set(pageQuery.key, { rows, at: Date.now() });
          })
          .finally(() => { if (_browsePageInflight.get(pageQuery.key) === job) _browsePageInflight.delete(pageQuery.key); });
        _browsePageInflight.set(pageQuery.key, job);
      }
      await job;
    } catch (error) {
      if (error.code === 'SERVER_BUSY' || error.queryFailed) throw error;
    }
  }

  /**
   * Makes the (exact) total of a plain browse page ready in the memo WITHOUT blocking the event loop: the COUNT
   * runs on the query worker, `searchCatalog` then finds it. A first view of a filter combination (format,
   * series flag, year, rating, language, genre …) used to freeze the whole server for 0.5–1.2 s (4 s with the
   * genre options). Call it before `searchCatalog` in async handlers; it never throws.
   */
  /**
   * Pre-computes the catalog total of every distinct profile-language filter on the query worker (boot, after an index
   * pass): the first catalog page of such a user then needs no 0.9 s count.
   */
  const _prewarmHooks = [];
  /** Other modules (smart shelves) add their own warm-ups, run with `prewarmBrowseTotals`. */
  function registerBrowsePrewarmHook(fn, name = 'shelves') { _prewarmHooks.push({ fn, name }); }

  async function prewarmBrowseTotals() {
    const warm = args => runBackgroundTask('browse:' + JSON.stringify(args), () => warmBrowseTotal(args));
    try {
      await warm({ groupEditions: true });
      const seen = new Set();
      for (const row of db.prepare("SELECT username FROM users WHERE content_langs IS NOT NULL AND TRIM(content_langs) != '' LIMIT 50").all()) {
        const filter = resolveContentLangFilter(row.username, '');
        const key = JSON.stringify(filter);
        if (seen.has(key) || (!filter.lang && !(filter.langs && filter.langs.length))) continue;
        seen.add(key);
        await warm({ lang: filter.lang, langs: filter.langs, groupEditions: true });
        await warm({ lang: filter.lang, langs: filter.langs });
      }
      await runBackgroundTask('following', warmFollowingWindow);
      for (const { fn, name } of _prewarmHooks) { try { await runBackgroundTask(name, fn); } catch { /* best effort */ } }
    } catch { /* best effort */ }
  }

  async function warmBrowseTotal({
    query = '', genre = '', genreMode = 'or', letter = '', lang = '', langs = null,
    format = '', year = 0, minRate = 0, hasSeries = null, hideReadUser = '', groupEditions = false
  } = {}) {
    try {
      if (String(prepareSearchQueryInput(query) || '').trim()) return;
      const projectionFresh = isActiveBooksProjectionFresh();
      const view = projectionFresh ? 'catalog_active_books' : 'active_books';
      const from = browseSource(projectionFresh);
      const { whereSql, params } = browseWhere(
        buildGenreFilterSql(genre, genreMode),
        String(letter || '').trim().toLowerCase(),
        buildCatalogExtraFilters({ lang, langs, format, year, minRate, hasSeries, hideReadUser })
      );
      if (!groupEditions && !whereSql && projectionFresh) return; // COUNT(*) FROM active_book_ids: cheap
      const key = `${groupEditions ? 'ed:' : ''}${view}|${whereSql}|${JSON.stringify(params)}`;
      const hit = _browseTotalMemo.get(key);
      if (hit && (groupEditions || Date.now() - hit.at < PAGE_CACHE_TTL_MS)) return;
      let job = _browseTotalInflight.get(key);
      if (!job) {
        // a COUNT is a full pass either way: the genre's own list wins up to the bigger limit
        const driven = genreDrivenBrowse(genre, genreMode, projectionFresh, String(letter || '').trim().toLowerCase(),
          buildCatalogExtraFilters({ lang, langs, format, year, minRate, hasSeries, hideReadUser }), GENRE_DRIVEN_DEEP_OFFSET);
        const count = browseCountQuery(groupEditions, projectionFresh, from, whereSql, params, driven);
        job = requestBrowseTotal(key, count, 'heavy');
      }
      await job;
    } catch (error) {
      if (error.code === 'SERVER_BUSY' || error.queryFailed) throw error;
    }
  }

  function searchCatalog({
    query = '', page = 1, pageSize = 24, field = 'books', sort = 'title', order = '',
    genre = '', letter = '', lang = '', langs = null, format = '', year = 0, minRate = 0, hasSeries = null,
    genreMode = 'or',
    nameOnly = false, groupEditions = false,
    /** books: default capped COUNT for free-text (same as search hub) — exact COUNT on Flibusta is too slow */
    totalMode = '',
    hideReadUser = ''
  }) {
    const bookFields = new Set(['books', 'title', 'book-authors', 'book-series', 'genres', 'keywords']);
    const normalizedField = ['books', 'authors', 'series', 'title', 'book-authors', 'book-series', 'genres', 'keywords'].includes(field) ? field : 'books';
    const hasGenre = parseGenreList(genre).length > 0;
    const seriesFlag = parseHasSeries(hasSeries);
    const hasMinRate = Math.floor(Number(minRate) || 0) >= 1;
    const tCatalog = Date.now();
    let result;
    if (normalizedField === 'authors') {
      const entityLangs = Array.isArray(langs) && langs.length ? langs : (lang ? [String(lang).trim()] : langs);
      result = { ...listAuthors({ page, pageSize, query, sort: sort === 'name' ? 'name' : 'count', order, letter, langs: entityLangs }), field: normalizedField };
    } else if (normalizedField === 'series') {
      /* nameOnly прокидывается дальше — для OPDS (искал по сериям, не по авторам)
         это критично для производительности на больших библиотеках. */
      const entityLangs = Array.isArray(langs) && langs.length ? langs : (lang ? [String(lang).trim()] : langs);
      result = { ...listSeries({ page, pageSize, query, sort: sort === 'name' ? 'name' : 'count', order, letter, nameOnly, langs: entityLangs }), field: normalizedField };
    } else {
      const bookFieldMap = {
        books: 'all',
        title: 'title',
        'book-authors': 'authors',
        'book-series': 'series',
        genres: 'genres',
        keywords: 'keywords'
      };
      const bookTotalMode = ['exact', 'capped', 'omit'].includes(totalMode)
        ? totalMode
        : (String(query || '').trim() ? 'capped' : 'exact');
      const bookField = bookFields.has(normalizedField) ? bookFieldMap[normalizedField] : 'all';
      const langList = Array.isArray(langs) ? langs : [];
      const warmed = (!groupEditions && !langList.length && !String(lang || '').trim() && !hideReadUser && normalizedField === 'books' && bookField === 'all'
        && (!order || order === 'asc') && bookTotalMode !== 'exact')
        ? takeWarmSearchBooksPage(query, {
          sort, page, pageSize, genre, letter, lang, format, year, minRate, hasSeries: seriesFlag
        })
        : null;
      const bookArgs = {
        query,
        page,
        pageSize,
        field: bookField,
        sort,
        order,
        genre,
        genreMode,
        letter,
        lang,
        langs: langList,
        format,
        year,
        minRate,
        hasSeries: seriesFlag,
        hideReadUser,
        totalMode: bookTotalMode, groupEditions,
        allowTypoRetry: false
      };
      result = {
        ...(warmed || searchBooks(bookArgs)),
        field: normalizedField
      };
      /* Typo retry only after a true miss — not on every searchBooks call. */
      if (
        SEARCH_SYNC_EMPTY_RECOVERY
        && !warmed
        && result.total === 0
        && String(query || '').trim()
      ) {
        const corrected = tryTypoCorrectedSearchBooks({ ...bookArgs, allowTypoRetry: true });
        if (corrected) result = { ...corrected, field: normalizedField };
      }
    }

    const q = String(query || '').trim();
    const tMain = Date.now();
    const hintField = normalizedField === 'authors' || normalizedField === 'series' ? normalizedField : 'books';
    if (q && result.total === 0) {
      result.searchHints = hintField === 'books' && !SEARCH_SYNC_EMPTY_RECOVERY
        ? {
            alternateModes: [],
            didYouMean: findDidYouMeanSuggestions(q, 3),
            tip: null,
            deferred: true
          }
        : buildSearchRecoveryHints({ query: q, field: hintField, langs });
    } else if (
      q
      && hintField === 'books'
      && isWeakBookSearchResult({ total: result.total, items: result.items, query: q })
    ) {
      /* Cheap path: skip alternate-mode rescans; only one did-you-mean suggestion. */
      result.searchHints = {
        alternateModes: [],
        didYouMean: findDidYouMeanSuggestions(q, 1),
        tip: null,
        weak: true
      };
    }

    if (groupEditions && bookFields.has(normalizedField)) attachEditionCounts(result.items);
    logSlowSearchSteps('catalog', q, [['main', tMain - tCatalog], ['hints', Date.now() - tMain]]);
    return result;
  }

  /**
   * Direct async counterpart of `searchBooks`: awaits `queryAsync` directly and returns
   * `{ total, items, capped? }` without relying on the two-step `warmBrowsePage` → `_browsePageMemo`
   * handoff (so a cache eviction between await and sync read can never drop a heavy query
   * onto the main event loop).
   */
  async function searchBooksAsync(args = {}) {
    const {
      query: rawQuery = '', page = 1, pageSize = 24, field = 'all', sort = 'title', order = '',
      genre = '', letter = '', lang = '', langs = null, format = '', year = 0, minRate = 0, hasSeries = null,
      hideReadUser = '',
      genreMode = 'or',
      totalMode = 'exact', groupEditions = false,
      onlyIds = null
    } = args;

    const input = prepareBookSearch(rawQuery, { page, pageSize, genre, genreMode, lang, langs, format, year, minRate, hasSeries, hideReadUser, onlyIds, letter, totalMode });
    if (!input) return { total: 0, items: [] };
    const { query, offset, genreFilter, baseExtraFilters, boundedOnlyIds, extraFilters, parsedQuery, letterNorm, countCap, mode } = input;

    /* ── 1. Plain catalog browse (no text query) ── */
    if (!query.trim()) {
      const projectionFresh = isActiveBooksProjectionFresh();
      const browseBooksView = projectionFresh ? 'catalog_active_books' : 'active_books';
      const browseFrom = browseSource(projectionFresh);
      const { whereSql, params: gfParams } = browseWhere(genreFilter, letterNorm, extraFilters);
      const listOrderBy = browseListOrderBy(sort, order);
      const tBrowse = Date.now();
      const memoKey = mode === 'exact'
        ? `${groupEditions ? 'ed:' : ''}${browseBooksView}|${whereSql}|${JSON.stringify(gfParams)}`
        : '';
      const memoHit = memoKey ? _browseTotalMemo.get(memoKey) : null;
      const driven = genreFilter ? genreDrivenBrowse(genre, genreMode, projectionFresh, letterNorm, extraFilters, offset) : null;
      const pageFrom = driven ? driven.from : browseFrom;
      const pageWhere = driven ? driven.whereSql : whereSql;
      const pageParams = driven ? driven.params : gfParams;
      const drivenCount = genreFilter
        ? genreDrivenBrowse(genre, genreMode, projectionFresh, letterNorm, extraFilters, GENRE_DRIVEN_DEEP_OFFSET)
        : null;
      const countFrom = drivenCount ? drivenCount.from : browseFrom;
      const countWhere = drivenCount ? drivenCount.whereSql : whereSql;
      const countQuery = browseCountQuery(
        groupEditions, projectionFresh, browseFrom, whereSql, gfParams, drivenCount
      );
      const countLane = (!groupEditions && !whereSql && projectionFresh) ? 'interactive' : 'heavy';
      const memoStale = Boolean(memoHit) && (Date.now() - memoHit.at) >= PAGE_CACHE_TTL_MS;

      let total = 0;
      if (mode === 'omit') {
        total = 0;
      } else if (memoHit) {
        total = memoHit.total;
        if (memoStale && !_browseTotalInflight.has(memoKey)) {
          const job = requestBrowseTotal(memoKey, countQuery, countLane);
          void job.catch(() => {});
        }
      } else if (mode === 'capped') {
        const sampleSql = `SELECT COUNT(*) AS count FROM (SELECT 1 FROM ${countFrom} LEFT JOIN sources s ON s.id = b.source_id ${countWhere} LIMIT ?)`;
        const sampleParams = [...(drivenCount ? drivenCount.params : gfParams), countCap];
        const row = await queryAsync(sampleSql, sampleParams, {
          mode: 'get',
          lane: countLane,
          requestBound: true
        });
        total = Number(row?.count) || 0;
      } else {
        total = await requestBrowseTotal(memoKey, countQuery, countLane, 'normal');
      }

      const tBrowseItems = Date.now();
      const canFlip = mode === 'exact' && !memoStale && total >= 0;
      const flip = resolveTailFlip(offset, pageSize, total, canFlip);
      let items;
      if (flip.empty || !(pageSize > 0)) {
        items = [];
      } else {
        const rawRows = await readBrowsePage({
          pageFrom,
          plainTitleTotal: canFlip && !pageWhere && sort === 'title' && pageFrom === BROWSE_FROM_PROJECTION
            && (!groupEditions || (_unfilteredExcessDelta?.key === `${getRuntimeQueryCacheGeneration()}|p` && !_unfilteredExcessDelta.excess))
            ? total : 0,
          listOrderBy: flip.reversed ? reverseOrderSql(listOrderBy) : listOrderBy,
          lang, langs,
          pageSize: flip.limit,
          offset: flip.offset,
          pageWhere: groupEditions ? `${pageWhere} ${pageWhere ? 'AND' : 'WHERE'} ${editionLeader(projectionFresh, whereSql)}` : pageWhere,
          pageParams: groupEditions ? [...pageParams, ...gfParams] : pageParams
        }, !hideReadUser && !boundedOnlyIds, flip.reversed);
        items = (flip.reversed ? rawRows.slice().reverse() : rawRows).map(mapBookListRow);
        attachSeriesListsToBooks(items);
      }
      const tBrowseEnd = Date.now();
      if (tBrowseEnd - tBrowse >= SLOW_SEARCH_LOG_MS) {
        logSlowSearchSteps('browse-async', `${browseBooksView}${memoHit ? ' memo' : ''} sort=${sort} offset=${offset}${groupEditions ? ' ed' : ''}${flip.reversed ? ' rev' : ''}${whereSql ? ' ' + whereSql.replace(/\s+/g, ' ').slice(0, 120) : ''}`,
          [['total', tBrowseItems - tBrowse], ['items', tBrowseEnd - tBrowseItems]]);
      }
      return { total: mode === 'omit' ? items.length : total, items };
    }

    if (!['all', 'title', 'authors', 'series', 'genres', 'keywords'].includes(field)) {
      return { total: 0, items: [] };
    }

    if (boundedOnlyIds && boundedOnlyIds.length <= ONLY_IDS_FAST_LIMIT && parsedQuery.operator !== '~') {
      const fastBounded = searchBooksBoundedOnlyIds({
        onlyIds: boundedOnlyIds,
        query,
        parsedQuery,
        field,
        genreFilter,
        baseExtraFilters,
        groupEditions,
        mode,
        countCap,
        sort,
        order,
        pageSize,
        offset
      });
      if (fastBounded) return fastBounded;
    }

    if (parsedQuery.operator === '~') {
      return runWorkerPlan(regexPage(input, { field, pageSize, groupEditions, orderBy: resolveSort(sort, order) }));
    }

    // All FTS plans use identical count, pagination, hydration and cancellation semantics.
    // null means no FTS match, allowing the caller to try the next search strategy.
    async function executePage(plan, lane, whereSql, whereParams) {
      const read = (sql, params, mode) => queryAsync(sql, params, { mode, lane, requestBound: true });
      let total = 0;
      if (mode !== 'omit') {
        total = Number((await read(plan.totalSql, plan.totalParams, 'get'))?.count) || 0;
        if (!total && whereSql) return null;
      } else if (whereSql) {
        const peek = `SELECT 1 FROM books_fts JOIN active_books b ON b.id = books_fts.id WHERE ${whereSql} LIMIT 1`;
        if (!await read(peek, whereParams, 'get')) return null;
      }
      const rows = pageSize > 0 && (mode === 'omit' || offset < total)
        ? await read(plan.pageSql, plan.pageParams, 'all') : [];
      const items = hydrateDirectPageRows(rows, { groupEditions, pageSize });
      if (mode === 'omit') total = items.length;
      return mode === 'capped' && total >= countCap ? { total, items, capped: true } : { total, items };
    }

    /* ── 2. 1–2 char prefix search: FTS5 token-prefix MATCH on the heavy worker lane ── */
    const shortNeedleKey = normalizeLookalikeSortKey(createSortKey(parsedQuery.value || query));
    if (!boundedOnlyIds && isShortPrefixQuery(parsedQuery, shortNeedleKey, field)) {
      const fallback = await shortPrefixFallback(field, shortNeedleKey, true);
      const partial = fallback?.partial || fallback?.capped ? { partial: true } : {};
      const plan = buildShortPrefixSearchPlan({
        field,
        needleKey: shortNeedleKey,
        genreFilter,
        extraFilters,
        groupEditions,
        mode,
        countCap,
        sort,
        order,
        pageSize,
        offset,
        resolveBookAliasSort,
        useFts: !fallback, extraIds: fallback?.ids
      });
      return { ...await executePage(plan, 'heavy'), ...partial };
    }

    /* ── 3. Author + title split: "Садовников Пешком над облаками" ── */
    if (field === 'all' && isBooksFtsUsable()) {
      const split = resolveAuthorTitleSplit(query);
      if (split?.authorNames?.length && split.titleQuery) {
        const titlePlan = buildBooksFtsMatchQuery('title', split.titleQuery);
        const authorWhere = buildAuthorWhereFromMatchedNames(split.authorNames);
        if (titlePlan?.mode === 'fts' && titlePlan.match && authorWhere) {
          const filterParts = [];
          const filterParams = [];
          appendBookFilterSql(filterParts, filterParams, genreFilter, extraFilters, { alias: 'b' });
          const authorSql = authorWhere.where.replace(/active_books\./g, 'b.');
          const whereSql = ['books_fts MATCH ?', `(${authorSql})`, ...filterParts].join(' AND ');
          const whereParams = [titlePlan.match, ...authorWhere.params, ...filterParams];
          const titleNeedle = createSortKey(split.titleQuery);
          const plan = buildFtsDirectSql({
            projected: isActiveBooksProjectionFresh(),
            whereSql, whereParams, needleKey: titleNeedle,
            groupEditions, mode, countCap, sort, order, pageSize, offset,
            resolveBookAliasSort
          });
          const result = await executePage(plan, 'interactive', whereSql, whereParams);
          if (result) return result;
        }
      }
    }

    /* ── 4. Direct async FTS5 MATCH + bm25 on the query worker ── */
    const ftsPlan = buildBooksFtsMatchQuery(field, query);
    const useFts = Boolean(ftsPlan?.mode === 'fts' && ftsPlan.match && isBooksFtsUsable());
    if (useFts) {
      const needleKey = normalizeLookalikeSortKey(createSortKey(parsedQuery.value || query));
      const filterParts = [];
      const filterParams = [];
      appendBookFilterSql(filterParts, filterParams, genreFilter, extraFilters, { alias: 'b' });
      const whereSql = ['books_fts MATCH ?', ...filterParts].join(' AND ');
      const whereParams = [ftsPlan.match, ...filterParams];
      const ftsLane = needleKey.length <= 2 ? 'heavy' : 'interactive';
      const plan = buildFtsDirectSql({
        projected: isActiveBooksProjectionFresh(),
        whereSql, whereParams, needleKey,
        groupEditions, mode, countCap, sort, order, pageSize, offset,
        resolveBookAliasSort
      });

      const result = await executePage(plan, ftsLane, whereSql, whereParams);
      if (result) return result;

      if (!BOOKS_FTS_ZERO_MATCH_LIKE_FALLBACK) {
        return { total: 0, items: [] };
      }
    }

    /* ── 5. LIKE fallback (`*`, dirty/unusable FTS, or legacy flag) ── */
    return runWorkerPlan(likePage(input, { field, sort, pageSize, groupEditions, onlyIds, orderBy: resolveSort(sort, order) }));
  }

  /**
   * Direct async counterpart of `searchCatalog` using `searchBooksAsync` for book fields.
   */
  async function searchCatalogAsync({
    query = '', page = 1, pageSize = 24, field = 'books', sort = 'title', order = '',
    genre = '', letter = '', lang = '', langs = null, format = '', year = 0, minRate = 0, hasSeries = null,
    genreMode = 'or',
    nameOnly = false, groupEditions = false,
    totalMode = '',
    hideReadUser = ''
  }) {
    const bookFields = new Set(['books', 'title', 'book-authors', 'book-series', 'genres', 'keywords']);
    const normalizedField = ['books', 'authors', 'series', 'title', 'book-authors', 'book-series', 'genres', 'keywords'].includes(field) ? field : 'books';
    const seriesFlag = parseHasSeries(hasSeries);
    const tCatalog = Date.now();
    let result;
    if (normalizedField === 'authors') {
      const entityLangs = Array.isArray(langs) && langs.length ? langs : (lang ? [String(lang).trim()] : langs);
      result = { ...listAuthors({ page, pageSize, query, sort: sort === 'name' ? 'name' : 'count', order, letter, langs: entityLangs }), field: normalizedField };
    } else if (normalizedField === 'series') {
      const entityLangs = Array.isArray(langs) && langs.length ? langs : (lang ? [String(lang).trim()] : langs);
      result = { ...listSeries({ page, pageSize, query, sort: sort === 'name' ? 'name' : 'count', order, letter, nameOnly, langs: entityLangs }), field: normalizedField };
    } else {
      const bookFieldMap = {
        books: 'all',
        title: 'title',
        'book-authors': 'authors',
        'book-series': 'series',
        genres: 'genres',
        keywords: 'keywords'
      };
      const bookTotalMode = ['exact', 'capped', 'omit'].includes(totalMode)
        ? totalMode
        : (String(query || '').trim() ? 'capped' : 'exact');
      const bookField = bookFields.has(normalizedField) ? bookFieldMap[normalizedField] : 'all';
      const langList = Array.isArray(langs) ? langs : [];
      const warmed = (!groupEditions && !langList.length && !String(lang || '').trim() && !hideReadUser && normalizedField === 'books' && bookField === 'all'
        && (!order || order === 'asc') && bookTotalMode !== 'exact')
        ? takeWarmSearchBooksPage(query, {
          sort, page, pageSize, genre, letter, lang, format, year, minRate, hasSeries: seriesFlag
        })
        : null;
      const bookArgs = {
        query,
        page,
        pageSize,
        field: bookField,
        sort,
        order,
        genre,
        genreMode,
        letter,
        lang,
        langs: langList,
        format,
        year,
        minRate,
        hasSeries: seriesFlag,
        hideReadUser,
        totalMode: bookTotalMode,
        groupEditions,
        allowTypoRetry: false
      };
      result = {
        ...(warmed || await searchBooksAsync(bookArgs)),
        field: normalizedField
      };
      if (
        SEARCH_SYNC_EMPTY_RECOVERY
        && !warmed
        && result.total === 0
        && String(query || '').trim()
      ) {
        const corrected = tryTypoCorrectedSearchBooks({ ...bookArgs, allowTypoRetry: true });
        if (corrected) result = { ...corrected, field: normalizedField };
      }
    }

    const q = String(query || '').trim();
    const tMain = Date.now();
    const hintField = normalizedField === 'authors' || normalizedField === 'series' ? normalizedField : 'books';
    if (q && result.total === 0) {
      result.searchHints = hintField === 'books' && !SEARCH_SYNC_EMPTY_RECOVERY
        ? {
            alternateModes: [],
            didYouMean: findDidYouMeanSuggestions(q, 3),
            tip: null,
            deferred: true
          }
        : buildSearchRecoveryHints({ query: q, field: hintField, langs });
    } else if (
      q
      && hintField === 'books'
      && isWeakBookSearchResult({ total: result.total, items: result.items, query: q })
    ) {
      result.searchHints = {
        alternateModes: [],
        didYouMean: findDidYouMeanSuggestions(q, 1),
        tip: null,
        weak: true
      };
    }

    if (groupEditions && bookFields.has(normalizedField)) attachEditionCounts(result.items);
    logSlowSearchSteps('catalog-async', q, [['main', tMain - tCatalog], ['hints', Date.now() - tMain]]);
    return result;
  }

  warmBrowseTotal.warmPage = warmBrowsePage;
  warmBrowseTotal.onUserInvalidate = (fn) => {
    if (typeof fn === 'function') _userCacheInvalidationHooks.push(fn);
  };

  return {
    clearBrowseTotalMemo,
    invalidateBrowseTotalMemoForUser,
    editionContribution,
    clearRuntimeCaches,
    buildCatalogSearchSql,
    buildBooksFtsMatchQuery,
    loadActiveBooksByIds,
    logSlowSearchSteps,
    enabledSourcesHaveMixedSidecarFlag,
    getDistinctLanguages,
    getDistinctFormats,
    searchBooks,
    searchBooksAsync,
    rebuildTitleTokenDictionary,
    findDidYouMeanSuggestions,
    listSearchGenresAsync,
    listSearchGenres,
    searchOverview,
    buildSearchRecoveryHints,
    warmBrowsePage,
    registerBrowsePrewarmHook,
    prewarmBrowseTotals,
    warmBrowseTotal,
    searchCatalog,
    searchCatalogAsync
  };
}
