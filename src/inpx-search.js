import {
  db,
  getMeta,
  setMeta,
  isActiveBooksProjectionFresh,
  isBooksFtsUsable,
  ensureSearchTitleTokensTable,
  catalogNameTokensReady,
  catalogLangCountsReady,
  CATALOG_LANG_KIND
} from './db.js';
import { languageFilterClause, resolveContentLangFilter } from './user-content-langs.js';
import { attachEditionCounts, editionKey, editionLeader } from './editions.js';
import { queryAsync } from './services/query-pool.js';
import { expandSearchTokenVariants } from './search-stem.js';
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
function clearBrowseTotalMemo() {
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

  function clearRuntimeCaches() {
    clearBrowseTotalMemo();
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

  function buildBookSearchSql(field, query) {
    const parsed = parseSearchOperator(query);
    if (parsed.operator === 'empty' || parsed.operator === '~') {
      return null;
    }
    if (field === 'authors' && findAuthorNamesForBookSearch(parsed.value || query).length) {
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

      /*
       * Default = prefix for a single token (index-friendly, matches OPDS help).
       * Multi-token queries must use contains: prefix-per-token cannot match
       * mid-title words ("Пешком над облаками" → "над%" never hits title_search),
       * and that breaks the FTS-empty → LIKE fallback path.
       */
      const param = tokens.length === 1 ? `${value}%` : `%${value}%`;
      return { sql: `COALESCE(${column}, '') LIKE ?`, param };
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
  function collectLikeFallbackBookIds({ sqlSearch, authorMatch, operator, cap = 10_001 }) {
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
        try {
          addRows(db.prepare('SELECT id FROM books_fts WHERE books_fts MATCH ? LIMIT ?').all(match, cap));
        } catch {
          /* bad MATCH syntax — the scan below still runs */
        }
      }
    }
    if (ids.size < cap && authorMatch?.candidateSql) {
      addRows(db.prepare(`${authorMatch.candidateSql} LIMIT ?`).all(...authorMatch.params, cap - ids.size));
    }

    let partial = false;
    if (ids.size < cap && sqlSearch) {
      const maxRowid = Number(db.prepare('SELECT MAX(rowid) AS m FROM books').get()?.m) || 0;
      const scan = db.prepare(`
        SELECT id FROM books
        WHERE rowid > ? AND rowid <= ? AND (${sqlSearch.where})
        LIMIT ?
      `);
      const deadline = Date.now() + searchLikeScanBudgetMs();
      for (let from = 0; from < maxRowid; from += SEARCH_LIKE_SCAN_CHUNK) {
        if (Date.now() >= deadline) {
          partial = true;
          break;
        }
        const rows = scan.all(from, from + SEARCH_LIKE_SCAN_CHUNK, ...sqlSearch.params, cap - ids.size);
        if (!addRows(rows)) break;
      }
    }

    return { ids: [...ids], capped: ids.size >= cap, partial };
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

  /** Escape a token for FTS5 quoted phrase / prefix query. */
  function escapeFts5Token(token = '') {
    return String(token || '').replace(/"/g, '').trim();
  }

  /** Query-time lookalike fix; preserves leading search operators. */
  function prepareSearchQueryInput(query = '') {
    const parsed = parseSearchOperator(query);
    if (parsed.operator === 'empty') return String(query || '');
    const fixed = normalizeLookalikeSortKey(createSortKey(parsed.value || ''));
    if (!fixed) return String(query || '').trim();
    if (parsed.operator === 'prefix') return fixed;
    return `${parsed.operator}${fixed}`;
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

  /**
   * Build books_fts MATCH string.
   * Default operator → one prefix per token (`stem*` when the stem is 4+ chars);
   * `=` → exact token; `*` → signal LIKE fallback.
   * Multi-token also ORs an exact phrase MATCH for ranking/recall.
   * @returns {{ mode: 'fts', match: string } | { mode: 'like' } | null}
   */
  function buildBooksFtsMatchQuery(field, query) {
    const parsed = parseSearchOperator(query);
    if (parsed.operator === 'empty' || parsed.operator === '~') return null;
    if (parsed.operator === '*') return { mode: 'like' };

    const needleKey = normalizeLookalikeSortKey(createSortKey(parsed.value || query));
    const tokens = parsed.operator === '='
      ? [needleKey].filter(Boolean)
      : needleKey.split(/\s+/).filter(Boolean);
    if (!tokens.length) return null;

    const columnMap = {
      all: '',
      title: 'title_search',
      authors: 'authors_search',
      series: 'series_search',
      genres: 'genres_search',
      keywords: 'keywords_search'
    };
    if (!(field in columnMap)) return null;
    const col = columnMap[field];

    const prefixCol = (body) => (col ? `${col}:${body}` : body);
    const parts = [];

    if (parsed.operator === '=') {
      for (const token of tokens) {
        const safe = escapeFts5Token(token);
        if (!safe) continue;
        parts.push(prefixCol(`"${safe}"`));
      }
    } else {
      /* AND on content tokens only — «с»/«не» make FTS intersect huge posting lists. */
      const andTokens = tokens.length >= 2 ? filterSearchContentTokens(tokens) : tokens;
      const groups = expandSearchTokenVariants(andTokens);
      for (const variants of groups) {
        const bodies = [];
        for (const variant of variants) {
          const safe = escapeFts5Token(variant);
          if (!safe) continue;
          bodies.push(prefixCol(`"${safe}"*`));
        }
        if (!bodies.length) continue;
        parts.push(bodies.length === 1 ? bodies[0] : `(${bodies.join(' OR ')})`);
      }
    }

    if (!parts.length) return null;
    /* FTS5 requires explicit AND between parenthesized OR-groups; bare space fails. */
    let match = parts.join(' AND ');
    if (parsed.operator !== '=' && tokens.length >= 2) {
      /* Full phrase keeps stopwords so exact titles still MATCH. */
      const phraseSafe = tokens.map((tok) => escapeFts5Token(tok)).filter(Boolean).join(' ');
      if (phraseSafe) {
        match = `(${match}) OR ${prefixCol(`"${phraseSafe}"`)}`;
      }
    }
    return { mode: 'fts', match };
  }

  function appendBookFilterSql(whereParts, whereParams, genreFilter, extraFilters, { alias = 'active_books' } = {}) {
    if (genreFilter) {
      const sql = alias === 'active_books'
        ? genreFilter.where
        : genreFilter.where.replace(/active_books\./g, `${alias}.`);
      whereParts.push(sql);
      whereParams.push(...genreFilter.params);
    }
    for (const ef of extraFilters) {
      const sql = alias === 'active_books'
        ? ef.where
        : ef.where.replace(/active_books\./g, `${alias}.`);
      whereParts.push(sql);
      whereParams.push(...ef.params);
    }
  }

  /** Title ranking: exact / prefix / ordered-token contains (NEAR-like). */
  function buildTitleBoostExpr(column, needleKey, contentTokens = []) {
    const col = String(column || 'title_search');
    if (!needleKey) return { sql: '0', params: [] };
    const ordered = buildOrderedTitleLikePattern(contentTokens);
    const parts = [
      `WHEN LOWER(COALESCE(${col}, '')) = ? THEN -2000`,
      `WHEN LOWER(COALESCE(${col}, '')) LIKE ? THEN -2000`,
      `WHEN LOWER(COALESCE(${col}, '')) LIKE ? THEN -1000`
    ];
    const params = [needleKey, `${needleKey} %`, `${needleKey}%`];
    if (ordered) {
      parts.splice(2, 0, `WHEN LOWER(COALESCE(${col}, '')) LIKE ? THEN -1500`);
      params.splice(2, 0, ordered);
    }
    return { sql: `CASE ${parts.join(' ')} ELSE 0 END`, params };
  }

  function isShortPrefixQuery(parsedQuery, needleKey, field) {
    if (!parsedQuery || parsedQuery.operator !== 'prefix') return false;
    if (!needleKey || needleKey.length < 1 || needleKey.length > 2) return false;
    if (/\s/.test(needleKey)) return false;
    return field === 'all' || field === 'title' || field === 'authors' || field === 'series';
  }

  /**
   * Build indexed prefix-range SQL for 1–2 character queries (`title_sort`,
   * `authors.sort_name`/`books.author_sort`, `series_catalog.sort_name`/`books.series_sort`)
   * instead of ranking hundreds of thousands of FTS5 hits.
   */
  function buildShortPrefixSearchPlan({
    field, needleKey, genreFilter, extraFilters,
    groupEditions, mode, countCap, sort, order, pageSize, offset
  }) {
    const filterParts = [];
    const filterParams = [];
    appendBookFilterSql(filterParts, filterParams, genreFilter, extraFilters, { alias: 'b' });

    const cteBranches = [];
    const cteParams = [];
    let fromSql = 'candidates c JOIN active_books b ON b.id = c.id';
    let whereParts = [...filterParts];
    let whereParams = [...filterParams];

    if (field === 'title') {
      const titleClause = authorColumnPrefixClause('b.title_sort', needleKey);
      fromSql = 'active_books b';
      whereParts = [`(${titleClause.sql})`, ...filterParts];
      whereParams = [...titleClause.params, ...filterParams];
    } else {
      if (field === 'all') {
        const titleClause = authorColumnPrefixClause('b.title_sort', needleKey);
        cteBranches.push(`SELECT b.id AS id FROM books b WHERE ${titleClause.sql}`);
        cteParams.push(...titleClause.params);
      }
      if (field === 'all' || field === 'authors') {
        const authorCatClause = authorColumnPrefixClause('a.sort_name', needleKey);
        const authorBookClause = authorColumnPrefixClause('b.author_sort', needleKey);
        cteBranches.push(
          `SELECT ba.book_id AS id FROM authors a JOIN book_authors ba ON ba.author_id = a.id WHERE ${authorCatClause.sql}`
        );
        cteParams.push(...authorCatClause.params);
        cteBranches.push(`SELECT b.id AS id FROM books b WHERE ${authorBookClause.sql}`);
        cteParams.push(...authorBookClause.params);
      }
      if (field === 'all' || field === 'series') {
        const seriesCatClause = authorColumnPrefixClause('sc.sort_name', needleKey);
        const seriesBookClause = authorColumnPrefixClause('b.series_sort', needleKey);
        cteBranches.push(
          `SELECT bs.book_id AS id FROM series_catalog sc JOIN book_series bs ON bs.series_id = sc.id WHERE ${seriesCatClause.sql}`
        );
        cteParams.push(...seriesCatClause.params);
        cteBranches.push(`SELECT b.id AS id FROM books b WHERE ${seriesBookClause.sql}`);
        cteParams.push(...seriesBookClause.params);
      }
    }

    const whereClause = whereParts.length ? `WHERE ${whereParts.join(' AND ')}` : '';
    const cteSql = cteBranches.length ? `WITH candidates(id) AS (${cteBranches.join(' UNION ')})` : '';
    const cteGroupedPrefix = cteBranches.length
      ? `WITH candidates(id) AS (${cteBranches.join(' UNION ')}),`
      : 'WITH';

    const totalSql = groupEditions
      ? `${cteSql}
         SELECT COUNT(*) AS count FROM (
           SELECT DISTINCT ${editionKey('b')}
           FROM ${fromSql}
           ${whereClause}
           ${mode === 'capped' ? `LIMIT ${countCap}` : ''}
         )`
      : mode === 'capped'
        ? `${cteSql}
           SELECT COUNT(*) AS count FROM (
             SELECT 1
             FROM ${fromSql}
             ${whereClause}
             LIMIT ${countCap}
           )`
        : `${cteSql}
           SELECT COUNT(*) AS count
           FROM ${fromSql}
           ${whereClause}`;
    const totalParams = [...cteParams, ...whereParams];

    const listOrder = resolveBookAliasSort(sort, 'b', order);
    const rankParams = [];
    let ordering = listOrder;
    if (field === 'all' || field === 'title') {
      const titleRankClause = authorColumnPrefixClause('b.title_sort', needleKey);
      const rankSql = `CASE WHEN b.title_sort = ? THEN 0 WHEN b.title_sort LIKE ? THEN 1 WHEN ${titleRankClause.sql} THEN 2 ELSE 3 END`;
      rankParams.push(needleKey, `${needleKey} %`, ...titleRankClause.params);
      ordering = sort === 'series' ? `${listOrder}, ${rankSql} ASC` : `${rankSql} ASC, ${listOrder}`;
    }

    const pageSql = groupEditions
      ? `${cteGroupedPrefix}
         ranked AS (
           SELECT b.id, ${editionKey('b')} AS workKey,
                  ROW_NUMBER() OVER (ORDER BY ${ordering}) AS pos
           FROM ${fromSql}
           ${whereClause}
         ),
         deduped AS (
           SELECT id, MIN(pos) AS first_pos
           FROM ranked
           GROUP BY workKey
         )
         SELECT id FROM deduped ORDER BY first_pos ASC LIMIT ? OFFSET ?`
      : `${cteSql}
         SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo, b.ext, b.lang,
                b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted, b.date AS bookDate
         FROM ${fromSql}
         ${whereClause}
         ORDER BY ${ordering}
         LIMIT ? OFFSET ?`;

    const pageParams = groupEditions
      ? [...cteParams, ...rankParams, ...whereParams, pageSize, offset]
      : [...cteParams, ...whereParams, ...rankParams, pageSize, offset];

    return { totalSql, totalParams, pageSql, pageParams };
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

  function buildFtsDirectSql({
    whereSql, whereParams, needleKey, groupEditions, mode, countCap, sort, order, pageSize, offset
  }) {
    const totalSql = groupEditions
      ? `SELECT COUNT(*) AS count FROM (SELECT DISTINCT ${editionKey('b')} FROM books_fts JOIN active_books b ON b.id = books_fts.id WHERE ${whereSql}${mode === 'capped' ? ` LIMIT ${countCap}` : ''})`
      : mode === 'capped'
        ? `SELECT COUNT(*) AS count FROM (SELECT 1 FROM books_fts JOIN active_books b ON b.id = books_fts.id WHERE ${whereSql} LIMIT ${countCap})`
        : `SELECT COUNT(*) AS count FROM books_fts JOIN active_books b ON b.id = books_fts.id WHERE ${whereSql}`;

    const contentTokens = filterSearchContentTokens(String(needleKey || '').split(/\s+/));
    const boost = buildTitleBoostExpr('b.title_search', needleKey, contentTokens);
    const listOrder = resolveBookAliasSort(sort, 'b', order);
    const ranks = `${boost.sql} ASC, bm25(books_fts) ASC`;
    const ordering = sort === 'series' ? `${listOrder}, ${ranks}` : `${ranks}, ${listOrder}`;
    const pageSql = groupEditions
      ? `WITH ranked AS (
           SELECT b.id, ${editionKey('b')} AS workKey,
                  ROW_NUMBER() OVER (ORDER BY ${ordering}) AS pos
           FROM books_fts
           JOIN active_books b ON b.id = books_fts.id
           WHERE ${whereSql}
         ),
         deduped AS (
           SELECT id, MIN(pos) AS first_pos
           FROM ranked
           GROUP BY workKey
         )
         SELECT id FROM deduped ORDER BY first_pos ASC LIMIT ? OFFSET ?`
      : `SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo, b.ext, b.lang,
                b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted, b.date AS bookDate
         FROM books_fts
         JOIN active_books b ON b.id = books_fts.id
         WHERE ${whereSql}
         ORDER BY ${ordering}
         LIMIT ? OFFSET ?`;
    const pageParams = groupEditions
      ? [...boost.params, ...whereParams, pageSize, offset]
      : [...whereParams, ...boost.params, pageSize, offset];

    return { totalSql, totalParams: whereParams, pageSql, pageParams };
  }

  function finalizeSearchBookPage(items, pageSize) {
    const list = dedupeSearchBookItems(items || []);
    for (const item of list) delete item.bookDate;
    if (pageSize > 0 && list.length > pageSize) return list.slice(0, pageSize);
    return list;
  }

  /** Only sort complete FTS result sets in memory. */
  const FTS_RANK_WINDOW = 400;

  const FTS_BOOK_PAGE_COLUMNS = `
    b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo, b.ext, b.lang,
    b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted,
    b.title_search AS titleSearch, b.title_sort AS titleSort, b.author_sort AS authorSort, ${editionKey('b')} AS workKey,
    b.date AS bookDate, b.imported_at AS importedAt
  `;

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

  /** Max bounded `onlyIds` count evaluated in JS without a full-catalog `books_fts MATCH` scan. */
  const ONLY_IDS_FAST_LIMIT = 200;

  const FTS_COLUMN_PROP_MAP = {
    title_search: 'titleSearch',
    authors_search: 'authorsSearch',
    genres_search: 'genresSearch',
    series_search: 'seriesSearch',
    keywords_search: 'keywordsSearch'
  };
  const ALL_FTS_PROPS = ['titleSearch', 'authorsSearch', 'genresSearch', 'seriesSearch', 'keywordsSearch'];
  const FIELD_TO_FTS_PROPS = {
    all: ALL_FTS_PROPS,
    title: ['titleSearch'],
    authors: ['authorsSearch'],
    series: ['seriesSearch'],
    genres: ['genresSearch'],
    keywords: ['keywordsSearch']
  };

  /**
   * Mirror SQLite FTS5 default `unicode61` tokenizer (remove_diacritics 1):
   * lowercase, strip Latin diacritics (keeping Cyrillic й/ё distinct, matching SQLite),
   * and split on every non-letter / non-digit separator (including `_` and `-`).
   */
  function tokenizeUnicode61(text = '') {
    const raw = String(text || '').toLowerCase();
    if (!raw) return [];
    const folded = raw
      .replace(/[\u00C0-\u024F\u1E00-\u1EFF]/g, (ch) => {
        // unicode61 remove_diacritics=1 keeps precomposed Latin letters with multiple marks.
        const parts = ch.normalize('NFD');
        return /^[a-z]\p{M}$/u.test(parts) ? parts[0] : ch;
      })
      // unicode61 folds final sigma and ignores these combining marks inside
      // any token, including Cyrillic stress marks. Other marks can split words.
      .replace(/ς/g, 'σ')
      .replace(/([\p{L}\p{N}])[\u0300-\u0304\u0306-\u030c\u030f\u0311\u031b\u0323-\u0328\u032d\u032e\u0330\u0331]+/gu, '$1');
    return folded.match(/[\p{L}\p{N}]+/gu) || [];
  }

  function phraseMatchesTokens(colTokens, queryTokens, isPrefix) {
    const qLen = queryTokens.length;
    if (!qLen || colTokens.length < qLen) return false;
    if (qLen === 1) {
      const q0 = queryTokens[0];
      if (isPrefix) {
        for (let i = 0; i < colTokens.length; i += 1) {
          if (colTokens[i].startsWith(q0)) return true;
        }
        return false;
      }
      for (let i = 0; i < colTokens.length; i += 1) {
        if (colTokens[i] === q0) return true;
      }
      return false;
    }
    const limit = colTokens.length - qLen;
    const lastIdx = qLen - 1;
    const lastTok = queryTokens[lastIdx];
    outer: for (let i = 0; i <= limit; i += 1) {
      for (let j = 0; j < lastIdx; j += 1) {
        if (colTokens[i + j] !== queryTokens[j]) continue outer;
      }
      const candidateLast = colTokens[i + lastIdx];
      if (isPrefix ? candidateLast.startsWith(lastTok) : candidateLast === lastTok) {
        return true;
      }
    }
    return false;
  }

  /**
   * Build an in-memory FTS5 matcher with identical semantics to `buildBooksFtsMatchQuery`.
   * @returns {{ mode: 'fts', targetProps: string[], groups: { tokens: string[], prefix: boolean }[][], phrase: { tokens: string[], prefix: boolean } | null, needleKey: string } | { mode: 'like' } | null}
   */
  function buildJsFtsMatcher(field, query) {
    const parsed = parseSearchOperator(query);
    if (parsed.operator === 'empty' || parsed.operator === '~') return null;
    if (parsed.operator === '*') return { mode: 'like' };

    const needleKey = normalizeLookalikeSortKey(createSortKey(parsed.value || query));
    const tokens = parsed.operator === '='
      ? [needleKey].filter(Boolean)
      : needleKey.split(/\s+/).filter(Boolean);
    if (!tokens.length) return null;

    const targetProps = FIELD_TO_FTS_PROPS[field];
    if (!targetProps) return null;

    const groups = [];
    let phrase = null;
    if (parsed.operator === '=') {
      for (const token of tokens) {
        const safe = escapeFts5Token(token);
        if (!safe) continue;
        groups.push([{ tokens: tokenizeUnicode61(safe), prefix: false }]);
      }
    } else {
      const andTokens = tokens.length >= 2 ? filterSearchContentTokens(tokens) : tokens;
      const expanded = expandSearchTokenVariants(andTokens);
      for (const variants of expanded) {
        const group = [];
        for (const variant of variants) {
          const safe = escapeFts5Token(variant);
          if (!safe) continue;
          group.push({ tokens: tokenizeUnicode61(safe), prefix: true });
        }
        if (group.length) groups.push(group);
      }
      if (tokens.length >= 2) {
        const phraseSafe = tokens.map((tok) => escapeFts5Token(tok)).filter(Boolean).join(' ');
        if (phraseSafe) {
          phrase = { tokens: tokenizeUnicode61(phraseSafe), prefix: false };
        }
      }
    }
    if (!groups.length) return null;
    return { mode: 'fts', targetProps, groups, phrase, needleKey };
  }

  function matchesJsFts(rowTokens, matcher) {
    const matchTerm = (term) => {
      if (!term.tokens.length) return false;
      for (const prop of matcher.targetProps) {
        if (phraseMatchesTokens(rowTokens[prop], term.tokens, term.prefix)) return true;
      }
      return false;
    };
    let allGroupsMatch = true;
    for (const group of matcher.groups) {
      if (!group.some(matchTerm)) {
        allGroupsMatch = false;
        break;
      }
    }
    if (allGroupsMatch) return true;
    if (matcher.phrase && matchTerm(matcher.phrase)) return true;
    return false;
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

  function titleHasOrderedTokens(title, contentTokens) {
    const parts = (Array.isArray(contentTokens) ? contentTokens : [])
      .map((tok) => String(tok || '').trim().toLowerCase())
      .filter((tok) => tok.length >= 3);
    if (parts.length < 2) return false;
    let from = 0;
    for (const tok of parts) {
      const idx = title.indexOf(tok, from);
      if (idx < 0) return false;
      from = idx + tok.length;
    }
    return true;
  }

  /** Same bands as buildTitleBoostExpr: exact -2000, ordered -1500, prefix -1000. */
  function titleBoostRank(titleSearch, needleKey, contentTokens) {
    const title = String(titleSearch || '').toLowerCase();
    const needle = String(needleKey || '').toLowerCase();
    if (!needle) return 0;
    if (title === needle || title.startsWith(`${needle} `)) return -2000;
    if (titleHasOrderedTokens(title, contentTokens)) return -1500;
    if (title.startsWith(needle)) return -1000;
    return 0;
  }

  function compareSearchTie(a, b, sort, order) {
    const cmp = (x, y) => (x < y ? -1 : x > y ? 1 : 0);
    const text = (value) => String(value || '');
    let primary = 0;
    if (sort === 'recent') {
      const aKey = text(a.bookDate).trim() || text(a.importedAt);
      const bKey = text(b.bookDate).trim() || text(b.importedAt);
      primary = cmp(bKey, aKey);
      if (!primary) primary = cmp(text(b.importedAt), text(a.importedAt));
    } else if (sort === 'author') {
      primary = cmp(text(a.authorSort), text(b.authorSort));
    } else if (sort === 'rating') {
      primary = (Number(b.libRate) || 0) - (Number(a.libRate) || 0);
    } else if (sort === 'series') {
      primary = cmp(text(a.seriesSort), text(b.seriesSort));
    } else {
      primary = cmp(text(a.titleSort), text(b.titleSort));
    }
    const natural = (sort === 'recent' || sort === 'rating') ? 'desc' : 'asc';
    if ((order === 'asc' || order === 'desc') && order !== natural && primary) primary = -primary;
    if (primary) return primary;
    if (sort === 'series') {
      const idxCmp = (Number(a.seriesIndex) || 0) - (Number(b.seriesIndex) || 0);
      if (idxCmp) return idxCmp;
      const titleCmp = cmp(text(a.titleSort), text(b.titleSort));
      if (titleCmp) return titleCmp;
    } else if (sort === 'author' || sort === 'rating' || sort === 'recent') {
      const titleCmp = cmp(text(a.titleSort), text(b.titleSort));
      if (titleCmp) return titleCmp;
    } else {
      const titleCmp = cmp(text(a.title).toLowerCase(), text(b.title).toLowerCase());
      if (titleCmp) return titleCmp;
    }
    return cmp(text(b.id), text(a.id));
  }

  function stripSearchRankFields(row) {
    const copy = { ...row };
    delete copy.workKey;
    delete copy.titleSearch;
    delete copy.authorsSearch;
    delete copy.seriesSearch;
    delete copy.genresSearch;
    delete copy.keywordsSearch;
    delete copy.titleSort;
    delete copy.authorSort;
    delete copy.seriesSort;
    delete copy.seriesIndex;
    delete copy.bookDate;
    delete copy.importedAt;
    delete copy.ftsRank;
    return copy;
  }

  function sliceRankedFtsHits(rows, { groupEditions, needleKey, contentTokens, sort, order, pageSize, offset }) {
    const decorated = rows.map((row) => ({
      ...row,
      titleBoost: titleBoostRank(row.titleSearch, needleKey, contentTokens),
      ftsRank: Number.isFinite(Number(row.ftsRank)) ? Number(row.ftsRank) : 0
    }));
    decorated.sort((a, b) => {
      if (a.titleBoost !== b.titleBoost) return a.titleBoost - b.titleBoost;
      if (a.ftsRank !== b.ftsRank) return a.ftsRank - b.ftsRank;
      return compareSearchTie(a, b, sort, order);
    });
    if (groupEditions) {
      const works = new Map();
      for (const row of decorated) if (!works.has(row.workKey)) works.set(row.workKey, row);
      return [...works.values()].slice(offset, offset + pageSize).map(row => mapBookListRow(stripSearchRankFields(row)));
    }
    const deduped = dedupeSearchBookItems(
      decorated.map((row) => {
        const item = mapBookListRow(stripSearchRankFields(row));
        if (row.bookDate) item.bookDate = row.bookDate;
        return item;
      })
    );
    for (const item of deduped) delete item.bookDate;
    return deduped.slice(offset, offset + pageSize);
  }

  // Iterate narrow ranked hits, keeping the first matching edition in the chosen order.
  // Stop as soon as the requested page is full; only those books need metadata.
  function rankedEditions(sql, params, offset, pageSize) {
    const seen = new Set();
    const ids = [];
    for (const row of db.prepare(sql).iterate(...params)) {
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
    return sliceRankedFtsHits(hits, { groupEditions, needleKey, contentTokens, sort, order, pageSize, offset });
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
            if (isExact ? hay === needle : (isSinglePrefix ? hay.startsWith(needle) : hay.includes(needle))) {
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

  /** Selective sargable filters (year, letter, format, minRate) backed by B-tree indexes on `books`. */
  const SELECTIVE_BROWSE_FILTER_RE = /\b(?:SUBSTR\(b\.date,\s*1,\s*10\)\s*>=|b\.title_sort\s*>=|b\.ext\s*(?:=|IN\b)|b\.lib_rate\s*>=)/i;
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
    query = prepareSearchQueryInput(query);
    const offset = (page - 1) * pageSize;
    const orderBy = resolveSort(sort, order);
    const genreFilter = buildGenreFilterSql(genre, genreMode);
    const baseExtraFilters = buildCatalogExtraFilters({ lang, langs, format, year, minRate, hasSeries, hideReadUser });
    const boundedOnlyIds = Array.isArray(onlyIds)
      ? [...new Set(onlyIds.map((id) => String(id || '')).filter(Boolean))]
      : null;
    const extraFilters = [...baseExtraFilters];
    if (boundedOnlyIds) {
      if (!boundedOnlyIds.length) return { total: 0, items: [] };
      extraFilters.push({
        where: 'active_books.id IN (SELECT value FROM json_each(?))',
        params: [JSON.stringify(boundedOnlyIds)]
      });
    }
    const parsedQuery = parseSearchOperator(query);
    const letterNorm = String(letter || '').trim().toLowerCase();
    const countCap = 10_001;
    const mode = ['exact', 'capped', 'omit'].includes(totalMode) ? totalMode : 'exact';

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
        const job = queryAsync(countSql, countParams, { mode: 'get', lane: 'heavy' })
          .then((row) => {
            countQuery.recordRow?.(row);
            if (_browseTotalInflight.get(memoKey) === job) _browseTotalMemo.set(memoKey, { total: Number(row?.count) || 0, at: Date.now() });
          })
          .catch(() => {})
          .finally(() => { if (_browseTotalInflight.get(memoKey) === job) _browseTotalInflight.delete(memoKey); });
        _browseTotalInflight.set(memoKey, job);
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
      // Regex can't be pushed to SQLite, so we scan a limited window of rows
      // and filter in JS. 5000 is an intentional trade-off between coverage
      // and memory pressure — raising it increases peak RSS linearly.
      const REGEX_SCAN_LIMIT = 5000;
      const filterParts = [];
      const filterParams = [];
      appendBookFilterSql(filterParts, filterParams, genreFilter, extraFilters);
      const items = db.prepare(`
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
      `).all(...filterParams)
        .map(mapBookListRow)
        .filter((book) => matchesBookSearchField(book, field, query));

      if (groupEditions) {
        const works = new Map();
        for (const { workKey, ...book } of items) if (!works.has(workKey)) works.set(workKey, book);
        const pageItems = [...works.values()].slice(offset, offset + pageSize);
        attachSeriesListsToBooks(pageItems);
        return { total: works.size, items: pageItems };
      }
      attachSeriesListsToBooks(items);
      return { total: items.length, items: items.slice(offset, offset + pageSize) };
    }

    /* ── 1–2 char prefix search: indexed range predicates instead of full-catalog FTS rank ── */
    const shortNeedleKey = normalizeLookalikeSortKey(createSortKey(parsedQuery.value || query));
    if (!boundedOnlyIds && isShortPrefixQuery(parsedQuery, shortNeedleKey, field)) {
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
        offset
      });
      let total = 0;
      let capped = false;
      if (mode !== 'omit') {
        total = Number(db.prepare(plan.totalSql).get(...plan.totalParams)?.count) || 0;
        capped = mode === 'capped' && total >= countCap;
        if (total === 0) return { total: 0, items: [] };
      }
      const rows = pageSize > 0 && (mode === 'omit' || offset < total)
        ? db.prepare(plan.pageSql).all(...plan.pageParams)
        : [];
      const items = hydrateDirectPageRows(rows, { groupEditions, pageSize });
      const outTotal = mode === 'omit' ? items.length : total;
      return capped ? { total: outTotal, items, capped: true } : { total: outTotal, items };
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
        : collectLikeFallbackBookIds({
          sqlSearch, authorMatch, operator: parsedQuery.operator, cap: countCap
        });
      const partialFlag = candidates.partial ? { partial: true } : {};
      if (!candidates.ids.length) return { total: 0, items: [], ...partialFlag };

      const fullWhereParts = ['active_books.id IN (SELECT value FROM json_each(?))', searchWhere];
      const fullWhereParams = [JSON.stringify(candidates.ids), ...mainWhereParams];
      appendBookFilterSql(fullWhereParts, fullWhereParams, genreFilter, extraFilters);
      const combinedWhere = fullWhereParts.map((p) => `(${p})`).join(' AND ');

      const counted = resolveSqlTotal(
        `SELECT COUNT(*) AS count FROM active_books WHERE ${combinedWhere}`,
        fullWhereParams,
        `SELECT 1 FROM active_books WHERE ${combinedWhere}`,
        fullWhereParams
      );
      const total = counted.total;
      const capped = counted.capped || candidates.capped;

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
        const items = rankedEditions(`SELECT id, ${editionKey('active_books')} AS workKey
          FROM active_books WHERE ${combinedWhere} ORDER BY ${rankedOrderBy}`,
          [...fullWhereParams, ...allRankParams], offset, pageSize);
        return { total, items, capped, ...partialFlag };
      }
      const items = pageSize > 0
        ? finalizeSearchBookPage(db.prepare(`
        SELECT id, title, authors, genres, series, series_no AS seriesNo, ext, lang,
               lib_rate AS libRate, archive_name AS archiveName, date AS bookDate
        FROM active_books
        WHERE ${combinedWhere}
        ORDER BY ${rankedOrderBy}
        LIMIT ? OFFSET ?
      `).all(...fullWhereParams, ...allRankParams, pageSize, offset).map(mapBookListRow), pageSize)
        : [];

      attachSeriesListsToBooks(items);
      const outTotal = mode === 'omit' ? items.length : total;
      return capped ? { total: outTotal, items, capped: true, ...partialFlag } : { total: outTotal, items, ...partialFlag };
    }

    return { total: 0, items: [] };
  }

  /** Levenshtein distance for short catalog tokens (did-you-mean). */
  function levenshteinDistance(a, b) {
    const s = String(a || '');
    const t = String(b || '');
    if (s === t) return 0;
    if (!s.length) return t.length;
    if (!t.length) return s.length;
    const row = new Array(t.length + 1);
    for (let j = 0; j <= t.length; j += 1) row[j] = j;
    for (let i = 1; i <= s.length; i += 1) {
      let prev = i - 1;
      row[0] = i;
      for (let j = 1; j <= t.length; j += 1) {
        const cur = row[j];
        const cost = s[i - 1] === t[j - 1] ? 0 : 1;
        row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + cost);
        prev = cur;
      }
    }
    return row[t.length];
  }

  const TITLE_TOKEN_DICT_LIMIT = 50_000;
  const TITLE_TOKEN_META_KEY = 'search_title_tokens_built';
  let _titleTokenBuildScheduled = false;

  /**
   * Compact frequency dictionary of title tokens for did-you-mean (not full trigram).
   * @param {{ force?: boolean }} [opts]
   */
  function rebuildTitleTokenDictionary({ force = false } = {}) {
    ensureSearchTitleTokensTable();
    if (!force && getMeta(TITLE_TOKEN_META_KEY) === '1') {
      const n = Number(db.prepare('SELECT COUNT(*) AS c FROM search_title_tokens').get()?.c) || 0;
      if (n > 0) return { ok: true, tokens: n, skipped: true };
    }

    const freqs = new Map();
    const rows = db.prepare(`
      SELECT title_search AS titleSearch
      FROM books
      WHERE deleted = 0 AND COALESCE(title_search, '') != ''
    `).iterate();
    for (const row of rows) {
      for (const tok of String(row.titleSearch || '').split(/\s+/)) {
        if (tok.length < 4) continue;
        freqs.set(tok, (freqs.get(tok) || 0) + 1);
      }
      if (freqs.size > TITLE_TOKEN_DICT_LIMIT * 4) break;
    }

    const top = [...freqs.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, TITLE_TOKEN_DICT_LIMIT);

    const clear = db.prepare('DELETE FROM search_title_tokens');
    const ins = db.prepare('INSERT INTO search_title_tokens(token, freq) VALUES (?, ?)');
    db.transaction(() => {
      clear.run();
      for (const [token, freq] of top) {
        ins.run(token, freq);
      }
    })();
    setMeta(TITLE_TOKEN_META_KEY, '1');
    return { ok: true, tokens: top.length, skipped: false };
  }

  function ensureTitleTokenDictionaryLazy() {
    try {
      ensureSearchTitleTokensTable();
      const n = Number(db.prepare('SELECT COUNT(*) AS c FROM search_title_tokens').get()?.c) || 0;
      if (n > 0) return;
    } catch {
      /* ignore */
    }
    if (_titleTokenBuildScheduled) return;
    _titleTokenBuildScheduled = true;
    setImmediate(() => {
      try {
        rebuildTitleTokenDictionary({ force: true });
      } catch (err) {
        console.warn('[search] title token dictionary build failed:', err.message);
      } finally {
        _titleTokenBuildScheduled = false;
      }
    });
  }

  /**
   * Lightweight typo suggestions from authors/series catalogs + title token dictionary.
   * @returns {{ type: 'author'|'series'|'title', label: string, query: string, name: string }[]}
   */
  function findDidYouMeanSuggestions(query = '', limit = 3) {
    const tokens = normalizeLookalikeSortKey(createSortKey(query)).split(/\s+/).filter((tok) => tok.length >= 4);
    if (!tokens.length) return [];

    ensureTitleTokenDictionaryLazy();

    const scored = [];
    const seen = new Set();

    for (const token of tokens) {
      const maxDist = token.length >= 6 ? 2 : 1;
      const prefixLen = Math.max(2, token.length - maxDist);
      const prefix = token.slice(0, prefixLen);
      const prefixEnd = prefix + String.fromCharCode(0xffff); // a range, not LIKE: LIKE on COALESCE(...) cannot use the name index

      const authors = db.prepare(`
        SELECT name, COALESCE(display_name, name) AS displayName, sort_name, book_count
        FROM authors
        WHERE book_count > 0 AND search_name >= ? AND search_name < ?
        ORDER BY book_count DESC
        LIMIT 48
      `).all(prefix, prefixEnd);

      for (const row of authors) {
        for (const part of createSortKey(row.sort_name || '').split(/\s+/).filter(Boolean)) {
          const dist = levenshteinDistance(token, part);
          if (dist <= 0 || dist > maxDist) continue;
          const key = `author:${row.name}`;
          if (seen.has(key)) continue;
          seen.add(key);
          scored.push({
            type: 'author',
            label: row.displayName,
            query: row.displayName,
            name: row.name,
            dist,
            bookCount: row.book_count || 0
          });
        }
      }

      const seriesRows = db.prepare(`
        SELECT name, COALESCE(display_name, name) AS displayName, sort_name, book_count
        FROM series_catalog
        WHERE book_count > 0 AND search_name >= ? AND search_name < ?
        ORDER BY book_count DESC
        LIMIT 48
      `).all(prefix, prefixEnd);

      for (const row of seriesRows) {
        for (const part of createSortKey(row.sort_name || row.name || '').split(/\s+/).filter(Boolean)) {
          const dist = levenshteinDistance(token, part);
          if (dist <= 0 || dist > maxDist) continue;
          const key = `series:${row.name}`;
          if (seen.has(key)) continue;
          seen.add(key);
          scored.push({
            type: 'series',
            label: row.displayName,
            query: row.displayName,
            name: row.name,
            dist,
            bookCount: row.book_count || 0
          });
        }
      }

      try {
        const titleRows = db.prepare(`
          SELECT token, freq
          FROM search_title_tokens
          WHERE token >= ? AND token < ?
          ORDER BY freq DESC
          LIMIT 48
        `).all(prefix, prefixEnd);
        for (const row of titleRows) {
          const part = String(row.token || '');
          /* Стем-префикс введённого слова («плам» для «пламя») — не исправление опечатки. */
          if (token.startsWith(part)) continue;
          const dist = levenshteinDistance(token, part);
          if (dist <= 0 || dist > maxDist) continue;
          const key = `title:${part}`;
          if (seen.has(key)) continue;
          seen.add(key);
          scored.push({
            type: 'title',
            label: part,
            query: part,
            name: part,
            dist,
            bookCount: row.freq || 0
          });
        }
      } catch {
        /* table may be missing on first call */
      }
    }

    scored.sort((a, b) => {
      if (a.dist !== b.dist) return a.dist - b.dist;
      return (b.bookCount || 0) - (a.bookCount || 0);
    });

    return scored.slice(0, limit).map(({ type, label, query: q, name }) => ({ type, label, query: q, name }));
  }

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
    const rows = await queryAsync(sql, [...params, lim], { lane: 'heavy', fallback: () => db.prepare(sql).all(...params, lim) });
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
  function browseWhere(genreFilter, letterNorm, extraFilters) {
    const whereParts = [];
    const params = [];
    if (genreFilter) { whereParts.push(genreFilter.where.replace(/active_books\./g, 'b.')); params.push(...genreFilter.params); }
    if (letterNorm) {
      const clause = authorColumnPrefixClause('b.title_sort', letterNorm);
      whereParts.push(clause.sql);
      params.push(...clause.params);
    }
    for (const ef of extraFilters) { whereParts.push(ef.where.replace(/active_books\./g, 'b.')); params.push(...ef.params); }
    return { whereSql: whereParts.length ? `WHERE ${whereParts.join(' AND ')}` : '', params };
  }


  /** Up to this many books in the selected genres a browse page is read from the genre's own book list. */
  const GENRE_DRIVEN_BROWSE_MAX = 8000;
  /** Deep pages (the default plan walks the sort index past every earlier hit): worth sorting a bigger genre. */
  const GENRE_DRIVEN_DEEP_MAX = 100_000;
  const GENRE_DRIVEN_DEEP_OFFSET = 240;
  /** Extra filters that leave few books of a genre (language and «скрыть прочитанное» usually keep most of them). */
  const GENRE_DRIVEN_NARROWING_RE = /lib_rate|active_books\.date|active_books\.ext|book_series/;

  /**
   * Browse by genre, small genres: the default plan walks the whole sort index and tests every book for the genre —
   * fine for a big genre (24 hits come fast), 0.5–2 s for page 50 of a genre with a few thousand books and for any page
   * of a rare one, the COUNT always a full pass. Starting from the genre's rows in book_genres and sorting only those
   * books is 2–70 ms. Returns { from, whereSql, params } (same rows as the default plan) or null — use the default.
   */
  function genreDrivenBrowse(genre, genreMode, projectionFresh, letterNorm, extraFilters, offset = 0) {
    /* A second narrowing filter (rating, year, format, «в серии») makes hits rare: the default plan then walks most of
       the sort index before it has 24 of them — a pinned smart shelf «sf_action + оценка 5 + в серии» (24.5k books in
       the genre) took 7 s warm and 100 s on a cold disk, blocking the event loop at every start. Reading the genre's
       own list is 0.2 s, so such a page takes it up to the bigger limit as well. */
    const narrowed = extraFilters.some((ef) => GENRE_DRIVEN_NARROWING_RE.test(ef.where));
    const max = offset >= GENRE_DRIVEN_DEEP_OFFSET || narrowed ? GENRE_DRIVEN_DEEP_MAX : GENRE_DRIVEN_BROWSE_MAX;
    const genres = parseGenreList(genre);
    if (!genres.length) return null;
    let rows;
    try {
      rows = db.prepare(`SELECT name, book_count AS n FROM genres_catalog WHERE name IN (${genres.map(() => '?').join(',')})`).all(...genres);
    } catch {
      return null;
    }
    if (!rows.length) return null;
    const and = genreMode === 'and';
    let driver;
    if (and) {
      if (rows.length < genres.length) return null;
      const rarest = rows.reduce((a, b) => (Number(b.n) < Number(a.n) ? b : a));
      if (!(Number(rarest.n) > 0) || Number(rarest.n) > max) return null;
      driver = [rarest.name];
    } else {
      const sum = rows.reduce((acc, row) => acc + (Number(row.n) || 0), 0);
      if (!(sum > 0) || sum > max) return null;
      driver = rows.map((row) => row.name);
    }
    // DISTINCT also for one genre: it keeps the subquery from being flattened (flattened, the planner scanned the id list first — 10× slower)
    const ids = `(SELECT DISTINCT bg.book_id AS id FROM book_genres bg JOIN genres_catalog g ON g.id = bg.genre_id WHERE g.name IN (${driver.map(() => '?').join(',')}))`;
    const from = projectionFresh
      ? `${ids} gx CROSS JOIN books b ON b.id = gx.id JOIN active_book_ids visible ON visible.book_id = b.id`
      : `${ids} gx CROSS JOIN active_books b ON b.id = gx.id`;
    // AND: the other genres stay as EXISTS tests on the driver's books
    const rest = and ? buildGenreFilterSql(genres.filter((name) => name !== driver[0]).join(','), 'and') : null;
    const { whereSql, params } = browseWhere(rest, letterNorm, extraFilters);
    return { from, whereSql, params: [...driver, ...params] };
  }
  const _browseTotalInflight = new Map();

  /** Flip every ASC/DESC in a total-order expression so SQLite walks the same B-tree index backwards. */
  function reverseOrderSql(orderSql) {
    return String(orderSql || '').replace(/\b(ASC|DESC)\b/gi, (m) => (m.toUpperCase() === 'ASC' ? 'DESC' : 'ASC'));
  }

  /**
   * When total is exact and offset is in the second half of the result set, walk from the tail
   * of the same index with reversed ORDER BY and reverse the 24 rows in JS.
   */
  function resolveTailFlip(offset, pageSize, total, canFlip) {
    if (!canFlip || total < 0) return { empty: false, reversed: false, limit: pageSize, offset };
    if (offset >= total) return { empty: true, reversed: false, limit: 0, offset: 0 };
    if (total > 0 && offset > Math.floor(total / 2)) {
      return {
        empty: false,
        reversed: true,
        limit: Math.min(pageSize, total - offset),
        offset: Math.max(0, total - offset - pageSize)
      };
    }
    return { empty: false, reversed: false, limit: pageSize, offset };
  }

  /** ORDER BY of a plain browse page (see the sidecar note in `searchBooks`). */
  function browseListOrderBy(sort, order) {
    return sort === 'recent' && enabledSourcesHaveMixedSidecarFlag()
      ? applyOrder('COALESCE(s.flibusta_sidecar, 0) DESC, COALESCE(NULLIF(b.date, \'\'), b.imported_at) DESC, b.imported_at DESC, b.id DESC', order)
      : resolveBookAliasSort(sort, 'b', order);
  }

  /** SQL + params of one plain browse page; `key` names the result in `_browsePageMemo`. */
  function browsePageQuery({ pageFrom, pageWhere, pageParams, listOrderBy, lang, langs, pageSize, offset }) {
    const sql = `
        SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo, b.ext, b.lang, b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted
        FROM ${pageFrom}
        LEFT JOIN sources s ON s.id = b.source_id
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
          whereSql, whereParams, needleKey, groupEditions, mode, countCap, sort, order, pageSize, offset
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
          .catch(() => {})
          .finally(() => { if (_ftsSearchInflight.get(key) === job) _ftsSearchInflight.delete(key); });
        _ftsSearchInflight.set(key, job);
      }
      await job;
    } catch { /* the sync path in searchBooks still works */ }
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
          .catch(() => {})
          .finally(() => { if (_browsePageInflight.get(pageQuery.key) === job) _browsePageInflight.delete(pageQuery.key); });
        _browsePageInflight.set(pageQuery.key, job);
      }
      await job;
    } catch { /* the sync path in searchCatalog still works */ }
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
  function registerBrowsePrewarmHook(fn) { _prewarmHooks.push(fn); }

  async function prewarmBrowseTotals() {
    try {
      const seen = new Set();
      for (const row of db.prepare("SELECT username FROM users WHERE content_langs IS NOT NULL AND TRIM(content_langs) != '' LIMIT 50").all()) {
        const filter = resolveContentLangFilter(row.username, '');
        const key = JSON.stringify(filter);
        if (seen.has(key) || (!filter.lang && !(filter.langs && filter.langs.length))) continue;
        seen.add(key);
        await warmBrowseTotal({ lang: filter.lang, langs: filter.langs });
      }
      await warmFollowingWindow();
      for (const hook of _prewarmHooks) { try { await hook(); } catch { /* best effort */ } }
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
        job = queryAsync(count.sql, count.params, { mode: 'get', lane: 'heavy' })
          .then((row) => {
            count.recordRow?.(row);
            if (_browseTotalInflight.get(key) !== job) return;
            if (_browseTotalMemo.size >= 64) _browseTotalMemo.delete(_browseTotalMemo.keys().next().value);
            _browseTotalMemo.set(key, { total: Number(row?.count) || 0, at: Date.now() });
          })
          .catch(() => {})
          .finally(() => { if (_browseTotalInflight.get(key) === job) _browseTotalInflight.delete(key); });
        _browseTotalInflight.set(key, job);
      }
      await job;
    } catch { /* the sync path in searchCatalog still works */ }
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

    const query = prepareSearchQueryInput(rawQuery);
    const offset = (page - 1) * pageSize;
    const genreFilter = buildGenreFilterSql(genre, genreMode);
    const baseExtraFilters = buildCatalogExtraFilters({ lang, langs, format, year, minRate, hasSeries, hideReadUser });
    const boundedOnlyIds = Array.isArray(onlyIds)
      ? [...new Set(onlyIds.map((id) => String(id || '')).filter(Boolean))]
      : null;
    const extraFilters = [...baseExtraFilters];
    if (boundedOnlyIds) {
      if (!boundedOnlyIds.length) return { total: 0, items: [] };
      extraFilters.push({
        where: 'active_books.id IN (SELECT value FROM json_each(?))',
        params: [JSON.stringify(boundedOnlyIds)]
      });
    }
    const parsedQuery = parseSearchOperator(query);
    const letterNorm = String(letter || '').trim().toLowerCase();
    const countCap = 10_001;
    const mode = ['exact', 'capped', 'omit'].includes(totalMode) ? totalMode : 'exact';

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
      const { sql: countSql, params: countParams } = countQuery;
      const countLane = (!groupEditions && !whereSql && projectionFresh) ? 'interactive' : 'heavy';
      const memoStale = Boolean(memoHit) && (Date.now() - memoHit.at) >= PAGE_CACHE_TTL_MS;

      let total = 0;
      if (mode === 'omit') {
        total = 0;
      } else if (memoHit) {
        total = memoHit.total;
        if (memoStale && !_browseTotalInflight.has(memoKey)) {
          const gen = getRuntimeQueryCacheGeneration();
          const job = queryAsync(countSql, countParams, { mode: 'get', lane: countLane })
            .then((row) => {
              countQuery.recordRow?.(row);
              if (getRuntimeQueryCacheGeneration() === gen && _browseTotalInflight.get(memoKey) === job) {
                _browseTotalMemo.set(memoKey, { total: Number(row?.count) || 0, at: Date.now() });
              }
            })
            .catch(() => {})
            .finally(() => { if (_browseTotalInflight.get(memoKey) === job) _browseTotalInflight.delete(memoKey); });
          _browseTotalInflight.set(memoKey, job);
        }
      } else if (mode === 'capped') {
        const sampleSql = `SELECT COUNT(*) AS count FROM (SELECT 1 FROM ${countFrom} LEFT JOIN sources s ON s.id = b.source_id ${countWhere} LIMIT ?)`;
        const sampleParams = [...(drivenCount ? drivenCount.params : gfParams), countCap];
        const row = await queryAsync(sampleSql, sampleParams, {
          mode: 'get',
          lane: countLane,
          fallback: () => db.prepare(sampleSql).get(...sampleParams)
        });
        total = Number(row?.count) || 0;
      } else {
        let job = _browseTotalInflight.get(memoKey);
        if (!job) {
          const gen = getRuntimeQueryCacheGeneration();
          job = queryAsync(countSql, countParams, {
            mode: 'get',
            lane: countLane,
            fallback: () => db.prepare(countSql).get(...countParams)
          })
            .then((row) => {
              countQuery.recordRow?.(row);
              const n = Number(row?.count) || 0;
              if (getRuntimeQueryCacheGeneration() === gen && _browseTotalInflight.get(memoKey) === job) {
                if (_browseTotalMemo.size >= 64) _browseTotalMemo.delete(_browseTotalMemo.keys().next().value);
                _browseTotalMemo.set(memoKey, { total: n, at: Date.now() });
              }
              return n;
            })
            .finally(() => { if (_browseTotalInflight.get(memoKey) === job) _browseTotalInflight.delete(memoKey); });
          _browseTotalInflight.set(memoKey, job);
        }
        total = await job;
      }

      const tBrowseItems = Date.now();
      const canFlip = mode === 'exact' && !memoStale && total >= 0;
      const flip = resolveTailFlip(offset, pageSize, total, canFlip);
      let items;
      if (flip.empty || !(pageSize > 0)) {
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
        const memoRows = takeBrowsePageMemo(pageQuery.key);
        const rawRows = memoRows || await queryAsync(pageQuery.sql, pageQuery.params, {
          mode: 'all',
          lane: 'interactive',
          fallback: () => db.prepare(pageQuery.sql).all(...pageQuery.params)
        });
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
      return searchBooks(args);
    }

    /* ── 2. 1–2 char prefix search: indexed range predicates on the heavy worker lane ── */
    const shortNeedleKey = normalizeLookalikeSortKey(createSortKey(parsedQuery.value || query));
    if (!boundedOnlyIds && isShortPrefixQuery(parsedQuery, shortNeedleKey, field)) {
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
        offset
      });
      let total = 0;
      let capped = false;
      if (mode !== 'omit') {
        const totalRow = await queryAsync(plan.totalSql, plan.totalParams, {
          mode: 'get',
          lane: 'heavy',
          fallback: () => db.prepare(plan.totalSql).get(...plan.totalParams)
        });
        total = Number(totalRow?.count) || 0;
        capped = mode === 'capped' && total >= countCap;
        if (total === 0) return { total: 0, items: [] };
      }
      const rows = pageSize > 0 && (mode === 'omit' || offset < total)
        ? await queryAsync(plan.pageSql, plan.pageParams, {
            mode: 'all',
            lane: 'heavy',
            fallback: () => db.prepare(plan.pageSql).all(...plan.pageParams)
          })
        : [];
      const items = hydrateDirectPageRows(rows, { groupEditions, pageSize });
      const outTotal = mode === 'omit' ? items.length : total;
      return capped ? { total: outTotal, items, capped: true } : { total: outTotal, items };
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
            whereSql, whereParams, needleKey: titleNeedle,
            groupEditions, mode, countCap, sort, order, pageSize, offset
          });
          let total = 0;
          let capped = false;
          let ftsHit = false;
          if (mode === 'omit') {
            const peekSql = `SELECT 1 FROM books_fts JOIN active_books b ON b.id = books_fts.id WHERE ${whereSql} LIMIT 1`;
            ftsHit = Boolean(await queryAsync(peekSql, whereParams, {
              mode: 'get',
              lane: 'interactive',
              fallback: () => db.prepare(peekSql).get(...whereParams)
            }));
          } else {
            const totalRow = await queryAsync(plan.totalSql, plan.totalParams, {
              mode: 'get',
              lane: 'interactive',
              fallback: () => db.prepare(plan.totalSql).get(...plan.totalParams)
            });
            total = Number(totalRow?.count) || 0;
            capped = mode === 'capped' && total >= countCap;
            ftsHit = total > 0;
          }
          if (ftsHit) {
            const rows = pageSize > 0 && (mode === 'omit' || offset < total)
              ? await queryAsync(plan.pageSql, plan.pageParams, {
                  mode: 'all',
                  lane: 'interactive',
                  fallback: () => db.prepare(plan.pageSql).all(...plan.pageParams)
                })
              : [];
            const items = hydrateDirectPageRows(rows, { groupEditions, pageSize });
            const outTotal = mode === 'omit' ? items.length : total;
            return capped ? { total: outTotal, items, capped: true } : { total: outTotal, items };
          }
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
        whereSql, whereParams, needleKey,
        groupEditions, mode, countCap, sort, order, pageSize, offset
      });

      let total = 0;
      let capped = false;
      let ftsHit = false;
      if (mode === 'omit') {
        const peekSql = `SELECT 1 FROM books_fts JOIN active_books b ON b.id = books_fts.id WHERE ${whereSql} LIMIT 1`;
        ftsHit = Boolean(await queryAsync(peekSql, whereParams, {
          mode: 'get',
          lane: ftsLane,
          fallback: () => db.prepare(peekSql).get(...whereParams)
        }));
      } else {
        const totalRow = await queryAsync(plan.totalSql, plan.totalParams, {
          mode: 'get',
          lane: ftsLane,
          fallback: () => db.prepare(plan.totalSql).get(...plan.totalParams)
        });
        total = Number(totalRow?.count) || 0;
        capped = mode === 'capped' && total >= countCap;
        ftsHit = total > 0;
      }

      if (ftsHit) {
        const rows = pageSize > 0 && (mode === 'omit' || offset < total)
          ? await queryAsync(plan.pageSql, plan.pageParams, {
              mode: 'all',
              lane: ftsLane,
              fallback: () => db.prepare(plan.pageSql).all(...plan.pageParams)
            })
          : [];
        const items = hydrateDirectPageRows(rows, { groupEditions, pageSize });
        const outTotal = mode === 'omit' ? items.length : total;
        return capped ? { total: outTotal, items, capped: true } : { total: outTotal, items };
      }

      if (!BOOKS_FTS_ZERO_MATCH_LIKE_FALLBACK) {
        return { total: 0, items: [] };
      }
    }

    /* ── 5. LIKE fallback (`*`, dirty/unusable FTS, or legacy flag) ── */
    return searchBooks(args);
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
