import { db, catalogLangCountsReady, opdsTitlePrefixCountsReady } from './db.js';
import { queryAsync } from './services/query-pool.js';
import { cacheRegistry } from './services/cache-registry.js';
import { languageFilterClause } from './user-content-langs.js';
import { createSortKey } from './text-normalize.js';
import { t } from './i18n.js';

const OPDS_QUERY_MEMO_TTL_MS = 30 * 60_000;

/* ── Alphabet index of authors / series (web /authors, /series and the Android catalog) ──
   A letter opens its next-letter groups with counts («К» → «Ка 4235 · Ко 5622 …»), a group deepens until it holds
   at most ALPHA_INDEX_LIST_MAX names, which are then listed alphabetically. Every query is a range on the
   `search_name` index (`book_count > 0`, the profile languages through `catalog_lang_counts`) and runs on the query
   worker; results are memoized until the catalog changes. */
// 300 left «Ще» as one wall of 280 names on a phone: past ~60 names the next-letter chips are faster to scan.
const ALPHA_INDEX_LIST_MAX = 60;
// Deep enough for a whole surname («Константиновский» = 16) plus the start of the first name.
export const ALPHA_INDEX_MAX_DEPTH = 40;
// Past this many listed names the next-letter chips stay above the list, so the prefix can be narrowed to the full surname.
const ALPHA_INDEX_KEEP_GROUPS_MIN = 8;

/** A prefix row from a `SUBSTR(...) GROUP BY`: a NULL/empty source value yields no addressable letter. */
function hasOpdsPrefixValue(row) {
  return row?.prefix_val != null && String(row.prefix_val) !== '';
}

function isCyrillicChar(c) {
  const cp = c.codePointAt(0);
  return (cp >= 0x0400 && cp <= 0x04FF) || (cp >= 0x0500 && cp <= 0x052F);
}

function isLatinChar(c) {
  const cp = c.codePointAt(0);
  return (cp >= 0x0041 && cp <= 0x005A) || (cp >= 0x0061 && cp <= 0x007A);
}

function sortOpdsPrefixRows(rows) {
  return rows.slice().sort((a, b) => {
    /* Defensive: a NULL prefix_val can still reach a caller that built rows without the SQL guard. */
    const aValue = String(a?.prefix_val ?? '');
    const bValue = String(b?.prefix_val ?? '');
    const ca = aValue.charAt(0);
    const cb = bValue.charAt(0);
    const cyrA = isCyrillicChar(ca);
    const cyrB = isCyrillicChar(cb);
    if (cyrA !== cyrB) return cyrA ? -1 : 1;
    const latA = !cyrA && isLatinChar(ca);
    const latB = !cyrB && isLatinChar(cb);
    if (latA !== latB) return latA ? -1 : 1;
    return aValue.localeCompare(bValue, 'ru');
  });
}

function opdsTitleRowsSql(prefixKey, effectiveDepth, genre) {
  /* A range, not `LIKE ? || '%'`: the concatenated pattern cannot use idx_books_title_search (0.65 s per prefix). */
  const prefixCond = prefixKey ? `AND b.title_search >= ? AND b.title_search < ?` : '';
  const prefixParams = prefixKey ? [prefixKey, prefixKey + String.fromCharCode(0xffff)] : [];
  if (genre) {
    const genreParams = genre.split(',').map((g) => g.trim());
    return {
      sql: `SELECT SUBSTR(b.title_search, 1, ?) AS prefix_val, COUNT(*) AS cnt
           FROM active_books b
           JOIN book_genres bg ON bg.book_id = b.id
           JOIN genres_catalog gc ON gc.id = bg.genre_id AND gc.name IN (${genre.split(',').map(() => '?').join(',')})
           WHERE 1=1 ${prefixCond}
           GROUP BY prefix_val ORDER BY prefix_val`,
      params: [effectiveDepth, ...genreParams, ...prefixParams]
    };
  }
  return {
    sql: `SELECT SUBSTR(b.title_search, 1, ?) AS prefix_val, COUNT(*) AS cnt
           FROM active_books b
           WHERE 1=1 ${prefixCond}
           GROUP BY prefix_val ORDER BY prefix_val`,
    params: [effectiveDepth, ...prefixParams]
  };
}

export function createInpxOpdsStore({
  preferredAuthorRowSql,
  authorAliasMatchSql,
  attachSeriesListsToBooks,
  listAuthors,
  resolveSeriesCatalogName,
  facetEntityBookCount,
  getRuntimeQueryCacheGeneration
}) {
  /* The letter / prefix tree of OPDS (authors, series, titles) only changes when the catalog does: cache it.
     Titles are grouped over every visible book (~1 s on 620k), authors / series over the catalogs. */
  const _opdsQueryMemo = new Map();
  const _alphaIndexMemo = new Map();
  /* Grouped title prefixes: a GROUP BY over every visible book (0.9–1.5 s for the root). The rows are memoized, and
     `warmOpdsTitleQuery` can fill them on the query worker so the OPDS request itself never runs the scan. */
  const _opdsTitleRowsMemo = new Map();
  let _opdsCacheVersion = 0;

  function clearCaches() {
    _opdsCacheVersion += 1;
    _opdsQueryMemo.clear();
    _alphaIndexMemo.clear();
    _opdsTitleRowsMemo.clear();
    cacheRegistry.invalidateByTag('opds-feeds');
  }

  /** Books of a series as listed in OPDS (series_catalog.book_count of the resolved key). */
  function seriesCatalogBookCount(seriesName) {
    return Number(facetEntityBookCount('series', resolveSeriesCatalogName(String(seriesName || '')))) || 0;
  }

  /** Books of an author together with his same-key aliases — what his OPDS / author feed shows (authorAliasMatchSql).
   *  authors.book_count counts one spelling only (47 listed, 53 in the feed). */
  function authorAliasBookCount(authorName, fallback = 0) {
    return Number(facetEntityBookCount('authors', String(authorName || ''))) || Number(fallback) || 0;
  }

  function opdsTitleRows(prefixKey, effectiveDepth, genre) {
    const key = `${effectiveDepth}|${prefixKey}|${genre}`;
    const hit = _opdsTitleRowsMemo.get(key);
    if (hit && Date.now() - hit.at < OPDS_QUERY_MEMO_TTL_MS) return hit.rows;
    let rows;
    if (!prefixKey && effectiveDepth === 1 && !genre && opdsTitlePrefixCountsReady()) {
      rows = db.prepare(`
        SELECT prefix AS prefix_val, book_count AS cnt
        FROM opds_title_prefix_counts
        ORDER BY prefix
      `).all();
    } else {
      const { sql, params } = opdsTitleRowsSql(prefixKey, effectiveDepth, genre);
      rows = db.prepare(sql).all(...params);
    }
    if (_opdsTitleRowsMemo.size >= 400) _opdsTitleRowsMemo.delete(_opdsTitleRowsMemo.keys().next().value);
    _opdsTitleRowsMemo.set(key, { rows, at: Date.now() });
    return rows;
  }

  /** Fills the title-prefix memo for `opdsQuery('title', prefix, 0, genre)` on the query worker (follows the same deepening). */
  async function warmOpdsTitleQuery(prefix = '', genre = '') {
    const cacheVersion = _opdsCacheVersion;
    const prefixKey = prefix ? createSortKey(prefix) : '';
    let depth = prefixKey.length + 1;
    for (let step = 0; step < 6; step += 1) {
      const key = `${depth}|${prefixKey}|${genre}`;
      let rows = _opdsTitleRowsMemo.get(key)?.rows;
      if (!rows || Date.now() - _opdsTitleRowsMemo.get(key).at >= OPDS_QUERY_MEMO_TTL_MS) {
        if (!prefixKey && depth === 1 && !genre && opdsTitlePrefixCountsReady()) {
          rows = await queryAsync(
            'SELECT prefix AS prefix_val, book_count AS cnt FROM opds_title_prefix_counts ORDER BY prefix',
            [],
            { lane: 'interactive', requestBound: true }
          );
        } else {
          const { sql, params } = opdsTitleRowsSql(prefixKey, depth, genre);
          rows = await queryAsync(sql, params, { lane: 'heavy', requestBound: true });
        }
        if (cacheVersion !== _opdsCacheVersion) return;
        if (_opdsTitleRowsMemo.size >= 400) _opdsTitleRowsMemo.delete(_opdsTitleRowsMemo.keys().next().value);
        _opdsTitleRowsMemo.set(key, { rows, at: Date.now() });
      }
      const total = rows.reduce((sum, r) => sum + r.cnt, 0);
      if (total <= 50 || !(prefixKey && rows.length < 10 && depth < 6)) return;
      depth += 1;
    }
  }

  function opdsTitleSearch(prefix, genre = '') {
    const prefixKey = prefix ? createSortKey(prefix) : '';
    let sql, params;
    if (genre) {
      sql = `SELECT b.id, b.title, b.authors, b.series, b.series_no AS seriesNo, b.ext, b.lang, b.genres,
                    b.archive_name AS archiveName, b.file_name AS fileName, b.source_id AS sourceId,
                    COALESCE(s.flibusta_sidecar, 0) AS sourceFlibusta,
                    dc.annotation
             FROM active_books b
             JOIN book_genres bg ON bg.book_id = b.id
             JOIN genres_catalog gc ON gc.id = bg.genre_id AND gc.name IN (${genre.split(',').map(() => '?').join(',')})
             LEFT JOIN sources s ON s.id = b.source_id
             LEFT JOIN book_details_cache dc ON dc.book_id = b.id
             WHERE b.title_search >= ? AND b.title_search < ?
             GROUP BY b.id
             ORDER BY b.title_search LIMIT 200`;
      const genreParams = genre.split(',').map((g) => g.trim());
      params = [...genreParams, prefixKey, prefixKey + '\uffff'];
    } else {
      sql = `SELECT b.id, b.title, b.authors, b.series, b.series_no AS seriesNo, b.ext, b.lang, b.genres,
                    b.archive_name AS archiveName, b.file_name AS fileName, b.source_id AS sourceId,
                    COALESCE(s.flibusta_sidecar, 0) AS sourceFlibusta,
                    dc.annotation
             FROM active_books b
             LEFT JOIN sources s ON s.id = b.source_id
             LEFT JOIN book_details_cache dc ON dc.book_id = b.id
             WHERE b.title_search >= ? AND b.title_search < ?
             ORDER BY b.title_search LIMIT 200`;
      params = [prefixKey, prefixKey + '\uffff'];
    }

    const books = db.prepare(sql).all(...params).map((r) => ({
      id: r.id,
      title: `${r.seriesNo ? `${r.seriesNo}. ` : ''}${r.title || t('opds.noTitle')} (${r.ext || 'fb2'})`,
      authors: r.authors,
      series: r.series || '',
      seriesNo: r.seriesNo || '',
      genres: r.genres || '',
      lang: r.lang || '',
      archiveName: r.archiveName || '',
      fileName: r.fileName || '',
      sourceId: r.sourceId,
      sourceFlibusta: r.sourceFlibusta,
      annotation: r.annotation || '',
      bookId: r.id,
      ext: r.ext,
      isBook: true
    }));
    attachSeriesListsToBooks(books);
    return books;
  }

  function opdsTitleQuery(prefix = '', depth = 0, genre = '') {
    const prefixKey = prefix ? createSortKey(prefix) : '';
    const effectiveDepth = depth || (prefixKey.length + 1);

    const rows = opdsTitleRows(prefixKey, effectiveDepth, genre);
    let totalCount = 0;
    for (const r of rows) totalCount += r.cnt;

    if (totalCount <= 50) {
      return opdsTitleSearch(prefixKey, genre);
    }

    // Auto-deepen if too few prefixes (like inpx-web recursive depth)
    if (prefixKey && rows.length < 10 && effectiveDepth < 6) {
      return opdsTitleQuery(prefix, effectiveDepth + 1, genre);
    }

    return sortOpdsPrefixRows(rows.filter(hasOpdsPrefixValue)).map((r) => ({
      id: r.prefix_val,
      title: r.prefix_val.toUpperCase().replace(/ /g, '·'),
      prefix: r.prefix_val,
      count: r.cnt,
      isNav: true
    }));
  }

  function opdsSearchFacetSql(facet, prefixKey, genre = '') {
    const conf = {
      authors: { table: 'authors', join: 'book_authors', joinCol: 'author_id' },
      series: { table: 'series_catalog', join: 'book_series', joinCol: 'series_id' }
    }[facet];
    if (!conf) return null;
    let sql, params;
    if (genre && facet === 'authors') {
      // Same books as the author feed with this genre: every alias (same search name) of the listed spelling.
      sql = `SELECT c.name AS name, COALESCE(c.display_name, c.name) AS displayName,
               COUNT(DISTINCT j.book_id) AS bookCount
             FROM authors c
             JOIN authors x ON x.id = c.id OR (TRIM(COALESCE(c.search_name, '')) != '' AND x.search_name = c.search_name)
             JOIN book_authors j ON j.author_id = x.id
             JOIN active_books ab ON ab.id = j.book_id
             JOIN book_genres bg ON bg.book_id = ab.id
             JOIN genres_catalog gc ON gc.id = bg.genre_id AND gc.name IN (${genre.split(',').map(() => '?').join(',')})
             WHERE c.search_name >= ? AND c.search_name < ? AND c.book_count > 0 AND ${preferredAuthorRowSql('c')}
             GROUP BY c.id ORDER BY c.search_name LIMIT 200`;
      const genreParams = genre.split(',').map((g) => g.trim());
      params = [...genreParams, prefixKey, prefixKey + '\uffff'];
    } else if (genre) {
      sql = `SELECT c.name AS name, COALESCE(c.display_name, c.name) AS displayName,
               COUNT(DISTINCT j.book_id) AS bookCount
             FROM ${conf.table} c
             JOIN ${conf.join} j ON j.${conf.joinCol} = c.id
             JOIN active_books ab ON ab.id = j.book_id
             JOIN book_genres bg ON bg.book_id = ab.id
             JOIN genres_catalog gc ON gc.id = bg.genre_id AND gc.name IN (${genre.split(',').map(() => '?').join(',')})
             WHERE c.search_name >= ? AND c.search_name < ?
             GROUP BY c.id ORDER BY c.search_name LIMIT 200`;
      const genreParams = genre.split(',').map((g) => g.trim());
      params = [...genreParams, prefixKey, prefixKey + '\uffff'];
    } else {
      sql = `SELECT c.name AS name, COALESCE(c.display_name, c.name) AS displayName,
               COALESCE(c.book_count, 0) AS bookCount
             FROM ${conf.table} c
             WHERE c.search_name >= ? AND c.search_name < ? AND c.book_count > 0${facet === 'authors' ? ` AND ${preferredAuthorRowSql('c')}` : ''}
             ORDER BY c.search_name LIMIT 200`;
      params = [prefixKey, prefixKey + '\uffff'];
    }
    return { sql, params };
  }

  function mapOpdsSearchFacetRows(facet, rows, genre = '') {
    if (facet === 'authors' && !genre) for (const r of rows) r.bookCount = authorAliasBookCount(r.name, r.bookCount);
    return rows.filter((r) => r.bookCount > 0).map((r) => ({
      id: r.name,
      title: r.displayName || r.name,
      name: r.name,
      bookCount: r.bookCount,
      isNav: false
    }));
  }

  function opdsSearchFacet(facet, prefix, genre = '') {
    const prefixKey = prefix ? createSortKey(prefix) : '';
    const query = opdsSearchFacetSql(facet, prefixKey, genre);
    if (!query) return [];
    const { sql, params } = query;
    const rows = db.prepare(sql).all(...params);
    // One row per author key (preferredAuthorRowSql) and its count with the aliases — the feed merges them.
    return mapOpdsSearchFacetRows(facet, rows, genre);
  }

  function opdsFacetGenreRowsSql(facet, prefixKey, effectiveDepth, genre) {
    const conf = {
      authors: { table: 'authors', join: 'book_authors', joinCol: 'author_id' },
      series: { table: 'series_catalog', join: 'book_series', joinCol: 'series_id' }
    }[facet];
    if (!conf || !genre) return null;
    const prefixCond = prefixKey ? 'AND c.search_name >= ? AND c.search_name < ?' : '';
    const prefixParams = prefixKey ? [prefixKey, prefixKey + '\uffff'] : [];
    const genreParams = genre.split(',').map((g) => g.trim());
    if (facet === 'authors') {
      /* Same rows as opdsSearchFacetSql: `c` is one preferred alias row with book_count > 0,
         `x` brings every spelling of that author key. This keeps the prefix and leaf counts
         equal both when another alias owns the only genre book and while counts are refreshing. */
      return {
        sql: `SELECT SUBSTR(c.search_name, 1, ?) AS prefix_val,
                 COUNT(DISTINCT CASE WHEN TRIM(COALESCE(c.search_name, '')) <> '' THEN 'k:' || c.search_name ELSE 'i:' || c.id END) AS cnt
               FROM authors c
               JOIN authors x ON x.id = c.id OR (TRIM(COALESCE(c.search_name, '')) != '' AND x.search_name = c.search_name)
               JOIN book_authors j ON j.author_id = x.id
               JOIN active_books b ON b.id = j.book_id
               JOIN book_genres bg ON bg.book_id = b.id
               JOIN genres_catalog gc ON gc.id = bg.genre_id AND gc.name IN (${genreParams.map(() => '?').join(',')})
               WHERE c.book_count > 0 AND c.search_name IS NOT NULL AND c.search_name <> '' ${prefixCond}
                 AND ${preferredAuthorRowSql('c')}
               GROUP BY prefix_val
               ORDER BY prefix_val`,
        params: [effectiveDepth, ...genreParams, ...prefixParams]
      };
    }
    return {
      sql: `SELECT SUBSTR(c.search_name, 1, ?) AS prefix_val, COUNT(DISTINCT c.id) AS cnt
             FROM ${conf.table} c
             JOIN ${conf.join} j ON j.${conf.joinCol} = c.id
             JOIN active_books b ON b.id = j.book_id
             JOIN book_genres bg ON bg.book_id = b.id
             JOIN genres_catalog gc ON gc.id = bg.genre_id AND gc.name IN (${genre.split(',').map(() => '?').join(',')})
             WHERE c.search_name IS NOT NULL AND c.search_name <> '' ${prefixCond}
             GROUP BY prefix_val
             ORDER BY prefix_val`,
      params: [effectiveDepth, ...genreParams, ...prefixParams]
    };
  }

  function mapOpdsFacetPrefixRows(rows) {
    return sortOpdsPrefixRows(rows.filter(hasOpdsPrefixValue)).map((r) => ({
      id: r.prefix_val,
      title: r.prefix_val.toUpperCase().replace(/ /g, '·'),
      prefix: r.prefix_val,
      count: r.cnt,
      isNav: true
    }));
  }

  /** Fills `opdsQuery(facet, prefix, 0, genre)` for authors/series in the query worker, following auto-deepening.
   *  The genre branch joins catalog × links × active_books × book_genres with COUNT(DISTINCT) and otherwise
   *  blocks the event loop for hundreds of ms on a large catalog; non-genre queries are cheap indexed counts. */
  async function warmOpdsQuery(facet, prefix = '', genre = '') {
    if ((facet !== 'authors' && facet !== 'series') || !genre) return;
    const memoKey = `${facet}|${prefix}|0|${genre}`;
    const hit = _opdsQueryMemo.get(memoKey);
    if (hit && Date.now() - hit.at < OPDS_QUERY_MEMO_TTL_MS) return;
    const cacheVersion = _opdsCacheVersion;
    const prefixKey = prefix ? createSortKey(prefix) : '';
    let depth = prefixKey.length + 1;
    for (let step = 0; step < 6; step += 1) {
      const query = opdsFacetGenreRowsSql(facet, prefixKey, depth, genre);
      if (!query) return;
      const rows = await queryAsync(query.sql, query.params, { lane: 'heavy', requestBound: true });
      if (cacheVersion !== _opdsCacheVersion) return;
      let totalCount = 0;
      for (const r of rows) totalCount += r.cnt;
      let items;
      if (totalCount <= 50) {
        const facetQuery = opdsSearchFacetSql(facet, prefixKey, genre);
        if (!facetQuery) return;
        const detailRows = await queryAsync(facetQuery.sql, facetQuery.params, { lane: 'interactive', requestBound: true });
        if (cacheVersion !== _opdsCacheVersion) return;
        items = mapOpdsSearchFacetRows(facet, detailRows, genre);
      } else if (prefixKey && rows.length < 10 && depth < 6) {
        depth += 1;
        continue;
      } else {
        items = mapOpdsFacetPrefixRows(rows);
      }
      if (_opdsQueryMemo.size >= 400) _opdsQueryMemo.delete(_opdsQueryMemo.keys().next().value);
      _opdsQueryMemo.set(memoKey, { rows: items, at: Date.now() });
      return;
    }
  }

  function opdsQueryUncached(facet, prefix = '', depth = 0, genre = '') {
    const tableMap = {
      authors: { table: 'authors', join: 'book_authors', joinCol: 'author_id', nameCol: 'name', displayCol: 'display_name' },
      series: { table: 'series_catalog', join: 'book_series', joinCol: 'series_id', nameCol: 'name', displayCol: 'display_name' },
      title: null
    };

    if (facet === 'title') {
      return opdsTitleQuery(prefix, depth, genre);
    }

    const conf = tableMap[facet];
    if (!conf) return [];

    const prefixKey = prefix ? createSortKey(prefix) : '';
    const effectiveDepth = depth || (prefixKey.length + 1);

    const prefixCond = prefixKey ? `AND c.search_name >= ? AND c.search_name < ?` : '';
    const prefixParams = prefixKey ? [prefixKey, prefixKey + '\uffff'] : [];
    let sql, params;
    if (genre) {
      const query = opdsFacetGenreRowsSql(facet, prefixKey, effectiveDepth, genre);
      if (query) { sql = query.sql; params = query.params; }
    } else {
      /* book_count > 0 = «has a visible book» (refreshCatalogBookCounts / adjustCatalogCountsForBook). The old
         join author × book_authors × active_books grouped over ~1.5M links took 1.8–3.5 s on every request.
         A NULL/empty search_name (legacy or test rows) has no first letter: SUBSTR returns NULL and the
         Cyrillic-first sorter below crashed with «Cannot read properties of null (reading 'charAt')». */
      sql = `SELECT SUBSTR(c.search_name, 1, ?) AS prefix_val, COUNT(*) AS cnt
             FROM ${conf.table} c
             WHERE c.book_count > 0 AND c.search_name IS NOT NULL AND c.search_name <> '' ${prefixCond}${facet === 'authors' ? ` AND ${preferredAuthorRowSql('c')}` : ''}
             GROUP BY prefix_val
             ORDER BY prefix_val`;
      params = [effectiveDepth, ...prefixParams];
    }

    const rows = db.prepare(sql).all(...params);
    let totalCount = 0;
    for (const r of rows) totalCount += r.cnt;

    if (totalCount <= 50) {
      return opdsSearchFacet(facet, prefixKey, genre);
    }

    // Auto-deepen if too few prefixes (like inpx-web recursive depth)
    if (prefixKey && rows.length < 10 && effectiveDepth < 6) {
      return opdsQueryUncached(facet, prefix, effectiveDepth + 1, genre);
    }

    return mapOpdsFacetPrefixRows(rows);
  }

  function opdsQuery(facet, prefix = '', depth = 0, genre = '') {
    const key = `${facet}|${prefix}|${depth}|${genre}`;
    const hit = _opdsQueryMemo.get(key);
    if (hit && Date.now() - hit.at < OPDS_QUERY_MEMO_TTL_MS) return hit.rows;
    const rows = opdsQueryUncached(facet, prefix, depth, genre);
    if (_opdsQueryMemo.size >= 400) _opdsQueryMemo.delete(_opdsQueryMemo.keys().next().value);
    _opdsQueryMemo.set(key, { rows, at: Date.now() });
    return rows;
  }

  async function getAlphaIndex(kind, prefix = '', { langs = null } = {}) {
    const cacheVersion = _opdsCacheVersion;
    const isSeries = kind === 'series';
    const table = isSeries ? 'series_catalog' : 'authors';
    const rawPrefix = String(prefix || '');
    // A group may end in a space («кор » = «Кор Иван …»): keep it, createSortKey would trim it back to the parent.
    const keyBase = createSortKey(rawPrefix);
    const key = keyBase ? `${keyBase}${/\s$/.test(rawPrefix) ? ' ' : ''}`.slice(0, ALPHA_INDEX_MAX_DEPTH) : '';
    const langList = Array.isArray(langs) ? langs.filter(Boolean) : [];
    const memoKey = `${kind}|${key}|${langList.join(',')}`;
    const hit = _alphaIndexMemo.get(memoKey);
    if (hit && Date.now() - hit.at < OPDS_QUERY_MEMO_TTL_MS) return hit.value;

    const where = ['c.book_count > 0'];
    const params = [];
    if (key) { where.push('c.search_name >= ? AND c.search_name < ?'); params.push(key, key + String.fromCharCode(0xffff)); }
    let countExpr = 'c.book_count';
    const langParams = [];
    if (langList.length && catalogLangCountsReady()) {
      const clause = languageFilterClause('l.lang', '', langList);
      if (clause?.where === '0') return { kind: isSeries ? 'series' : 'authors', prefix: key, total: 0, groups: [], items: [] };
      if (clause) {
        const sub = `FROM catalog_lang_counts l WHERE l.kind = ${isSeries ? 2 : 1} AND l.id = c.id AND ${clause.where}`;
        where.push(`EXISTS (SELECT 1 ${sub} AND l.book_count > 0)`);
        langParams.push(...clause.params);
        countExpr = `(SELECT SUM(l.book_count) ${sub})`;
      }
    }
    const whereSql = where.join(' AND ');
    const run = (sql, p) => queryAsync(sql, p, { lane: 'interactive', requestBound: true });

    let groups = [];
    let total = 0;
    let depth = key.length + 1;
    for (;;) {
      groups = await run(`SELECT SUBSTR(c.search_name, 1, ?) AS prefix, COUNT(*) AS count FROM ${table} c WHERE ${whereSql}
        GROUP BY prefix ORDER BY prefix`, [depth, ...params, ...langParams]);
      total = groups.reduce((sum, g) => sum + g.count, 0);
      // One group only (every name shares the next letter): go one letter deeper straight away.
      if (key && groups.length === 1 && total > ALPHA_INDEX_LIST_MAX && depth < ALPHA_INDEX_MAX_DEPTH) { depth += 1; continue; }
      break;
    }
    let items = [];
    if (key && (total <= ALPHA_INDEX_LIST_MAX || depth >= ALPHA_INDEX_MAX_DEPTH)) {
      items = await run(`SELECT c.name AS name, COALESCE(c.display_name, c.name) AS displayName, ${countExpr} AS bookCount
        FROM ${table} c WHERE ${whereSql} ORDER BY c.search_name, c.name LIMIT 1000`, [...langParams, ...params, ...langParams]);
      if (total <= ALPHA_INDEX_KEEP_GROUPS_MIN || groups.length < 2 || depth >= ALPHA_INDEX_MAX_DEPTH) groups = [];
    } else if (key && groups.some((g) => g.prefix === key)) {
      // A name equal to the prefix itself («Ще», «Кор ») has no deeper group: list it next to the groups.
      items = await run(`SELECT c.name AS name, COALESCE(c.display_name, c.name) AS displayName, ${countExpr} AS bookCount
        FROM ${table} c WHERE ${whereSql} AND c.search_name = ? ORDER BY c.name LIMIT 50`, [...langParams, ...params, ...langParams, key]);
    }
    const value = {
      kind: isSeries ? 'series' : 'authors',
      prefix: key,
      total,
      // A name equal to the prefix itself cannot be opened deeper; it is left out of the groups.
      groups: groups.filter((g) => String(g.prefix || '').trim() && g.prefix !== key).map((g) => ({ prefix: g.prefix, count: g.count })),
      items: items.map((r) => ({ name: r.name, displayName: r.displayName, bookCount: Number(r.bookCount) || 0 }))
    };
    if (cacheVersion !== _opdsCacheVersion) return value;
    if (_alphaIndexMemo.size >= 500) _alphaIndexMemo.delete(_alphaIndexMemo.keys().next().value);
    _alphaIndexMemo.set(memoKey, { value, at: Date.now() });
    return value;
  }

  /** OPDS author search — same matcher as web/API `listAuthors`. */
  function opdsSearchAuthors(term, { page = 1, pageSize = 100 } = {}) {
    if (!term || !term.trim()) return { total: 0, items: [] };
    const result = listAuthors({
      query: term,
      page,
      pageSize,
      sort: 'count'
    });
    return {
      total: result.total,
      items: result.items.map((row) => ({
        name: row.name,
        displayName: row.displayName || row.name,
        bookCount: authorAliasBookCount(row.name, row.bookCount)
      }))
    };
  }

  function getAuthorBooksOpds(authorName, genre = '') {
    const rankOrder = 'b.series, CAST(b.series_no AS INTEGER), b.title';
    let sql;
    let params;
    if (genre) {
      const genreParams = genre.split(',').map((g) => g.trim());
      sql = `
        SELECT b.id, b.title, b.authors, b.series, b.series_no AS seriesNo, b.ext, b.lang, b.genres,
               b.archive_name AS archiveName, b.file_name AS fileName, b.source_id AS sourceId,
               COALESCE(s.flibusta_sidecar, 0) AS sourceFlibusta,
               dc.annotation
        FROM active_books b
        JOIN book_authors ba ON ba.book_id = b.id
        JOIN authors a ON a.id = ba.author_id AND ${authorAliasMatchSql('a')}
        JOIN book_genres bg ON bg.book_id = b.id
        JOIN genres_catalog gc ON gc.id = bg.genre_id AND gc.name IN (${genreParams.map(() => '?').join(',')})
        LEFT JOIN sources s ON s.id = b.source_id
        LEFT JOIN book_details_cache dc ON dc.book_id = b.id
        GROUP BY b.id
        ORDER BY ${rankOrder}
        LIMIT 500`;
      params = [authorName, ...genreParams];
    } else {
      sql = `
        SELECT b.id, b.title, b.authors, b.series, b.series_no AS seriesNo, b.ext, b.lang, b.genres,
               b.archive_name AS archiveName, b.file_name AS fileName, b.source_id AS sourceId,
               COALESCE(s.flibusta_sidecar, 0) AS sourceFlibusta,
               dc.annotation
        FROM active_books b
        JOIN book_authors ba ON ba.book_id = b.id
        JOIN authors a ON a.id = ba.author_id AND ${authorAliasMatchSql('a')}
        LEFT JOIN sources s ON s.id = b.source_id
        LEFT JOIN book_details_cache dc ON dc.book_id = b.id
        ORDER BY ${rankOrder}
        LIMIT 500`;
      params = [authorName];
    }
    return db.prepare(sql).all(...params);
  }

  function authorSeriesOpdsWhere(authorName, seriesName, genre = '') {
    const seriesKey = resolveSeriesCatalogName(String(seriesName || ''));
    const genreParams = String(genre || '').split(',').map((g) => g.trim()).filter(Boolean);
    return {
      seriesKey,
      genreParams,
      genreJoin: genreParams.length
        ? `JOIN book_genres bg ON bg.book_id = b.id
           JOIN genres_catalog gc ON gc.id = bg.genre_id AND gc.name IN (${genreParams.map(() => '?').join(',')})`
        : '',
    };
  }

  function countAuthorSeriesBooksOpds(authorName, seriesName, genre = '') {
    const { seriesKey, genreParams, genreJoin } = authorSeriesOpdsWhere(authorName, seriesName, genre);
    return Number(db.prepare(`
      SELECT COUNT(DISTINCT b.id) AS n
      FROM active_books b
      JOIN book_authors ba ON ba.book_id = b.id
      JOIN authors a ON a.id = ba.author_id AND ${authorAliasMatchSql('a')}
      ${genreJoin}
      WHERE EXISTS (SELECT 1 FROM book_series bs JOIN series_catalog sc ON sc.id = bs.series_id WHERE bs.book_id = b.id AND sc.name = ?)
    `).get(authorName, ...genreParams, seriesKey)?.n) || 0;
  }

  function getAuthorSeriesBooksOpds(authorName, seriesName, genre = '', { limit = 500, offset = 0 } = {}) {
    const rankOrder = 'CAST(b.series_no AS INTEGER), b.title';
    const seriesKey = resolveSeriesCatalogName(String(seriesName || ''));
    const safeLimit = Math.max(1, Math.min(1000, Number(limit) || 500));
    const safeOffset = Math.max(0, Number(offset) || 0);
    let sql;
    let params;
    if (genre) {
      const genreParams = genre.split(',').map((g) => g.trim());
      sql = `
        SELECT b.id, b.title, b.authors, b.series, b.series_no AS seriesNo, b.ext, b.lang, b.genres,
               b.archive_name AS archiveName, b.file_name AS fileName, b.source_id AS sourceId,
               COALESCE(s.flibusta_sidecar, 0) AS sourceFlibusta,
               dc.annotation
        FROM active_books b
        JOIN book_authors ba ON ba.book_id = b.id
        JOIN authors a ON a.id = ba.author_id AND ${authorAliasMatchSql('a')}
        JOIN book_genres bg ON bg.book_id = b.id
        JOIN genres_catalog gc ON gc.id = bg.genre_id AND gc.name IN (${genreParams.map(() => '?').join(',')})
        LEFT JOIN sources s ON s.id = b.source_id
        LEFT JOIN book_details_cache dc ON dc.book_id = b.id
        WHERE EXISTS (SELECT 1 FROM book_series bs JOIN series_catalog sc ON sc.id = bs.series_id WHERE bs.book_id = b.id AND sc.name = ?)
        GROUP BY b.id
        ORDER BY ${rankOrder}
        LIMIT ? OFFSET ?`;
      params = [authorName, ...genreParams, seriesKey, safeLimit, safeOffset];
    } else {
      sql = `
        SELECT b.id, b.title, b.authors, b.series, b.series_no AS seriesNo, b.ext, b.lang, b.genres,
               b.archive_name AS archiveName, b.file_name AS fileName, b.source_id AS sourceId,
               COALESCE(s.flibusta_sidecar, 0) AS sourceFlibusta,
               dc.annotation
        FROM active_books b
        JOIN book_authors ba ON ba.book_id = b.id
        JOIN authors a ON a.id = ba.author_id AND ${authorAliasMatchSql('a')}
        LEFT JOIN sources s ON s.id = b.source_id
        LEFT JOIN book_details_cache dc ON dc.book_id = b.id
        WHERE EXISTS (SELECT 1 FROM book_series bs JOIN series_catalog sc ON sc.id = bs.series_id WHERE bs.book_id = b.id AND sc.name = ?)
        ORDER BY ${rankOrder}
        LIMIT ? OFFSET ?`;
      params = [authorName, seriesKey, safeLimit, safeOffset];
    }
    return db.prepare(sql).all(...params);
  }

  /** Books of a series in an OPDS feed (the series feed pages them, the old LIMIT 500 cut 30+ big series short). */
function seriesGenreClause(genre = '') {
  const params = String(genre || '').split(',').map((g) => g.trim()).filter(Boolean);
  if (!params.length) return { sql: '', params: [] };
  return {
    sql: ` AND EXISTS (SELECT 1 FROM book_genres bg JOIN genres_catalog gc ON gc.id = bg.genre_id
      WHERE bg.book_id = b.id AND gc.name IN (${params.map(() => '?').join(',')}))`,
    params
  };
}

function countSeriesBooksOpds(seriesName, genre = '') {
  const name = resolveSeriesCatalogName(String(seriesName || ''));
  const g = seriesGenreClause(genre);
  return db.prepare(`SELECT COUNT(*) AS n FROM active_books b JOIN book_series bs ON bs.book_id = b.id
  JOIN series_catalog sc ON sc.id = bs.series_id AND sc.name = ?${g.sql}`).get(name, ...g.params)?.n || 0;
}

  /* OPDS author feed, built from cheap parts: the series groups come from book_series (the same membership the
     author + series feed reads, so a group's count is what it opens), the books outside series are paged. The old feed
     loaded every book (LIMIT 500), grouped by the books.series text and cut big authors short. Aliases of the author
     (same search / sort name) are included, like getAuthorBooksOpds. */
  function opdsAuthorBooksFrom(authorName, genre = '') {
    const genreParams = String(genre || '').split(',').map((g) => g.trim()).filter(Boolean);
    const genreJoin = genreParams.length
      ? `JOIN book_genres bg ON bg.book_id = b.id
         JOIN genres_catalog gc ON gc.id = bg.genre_id AND gc.name IN (${genreParams.map(() => '?').join(',')})`
      : '';
    return {
      from: `FROM active_books b
        JOIN book_authors ba ON ba.book_id = b.id
        JOIN authors a ON a.id = ba.author_id AND ${authorAliasMatchSql('a')}
        ${genreJoin}`,
      params: [authorName, ...genreParams]
    };
  }

  function getAuthorSeriesGroupsOpds(authorName, genre = '') {
    const { from, params } = opdsAuthorBooksFrom(authorName, genre);
    return db.prepare(`SELECT sc.name AS name, COALESCE(sc.display_name, sc.name) AS displayName, COUNT(DISTINCT b.id) AS count
      ${from}
      JOIN book_series bs ON bs.book_id = b.id
      JOIN series_catalog sc ON sc.id = bs.series_id
      GROUP BY sc.id`).all(...params)
      .sort((x, y) => String(x.displayName).localeCompare(String(y.displayName), 'ru'));
  }

  function getAuthorStandaloneBooksOpds(authorName, genre = '', { limit = 100, offset = 0 } = {}) {
    const { from, params } = opdsAuthorBooksFrom(authorName, genre);
    const where = 'WHERE NOT EXISTS (SELECT 1 FROM book_series bs0 WHERE bs0.book_id = b.id)';
    const total = db.prepare(`SELECT COUNT(DISTINCT b.id) AS n ${from} ${where}`).get(...params)?.n || 0;
    const items = total ? db.prepare(`
      SELECT b.id, b.title, b.authors, b.series, b.series_no AS seriesNo, b.ext, b.lang, b.genres,
             b.archive_name AS archiveName, b.file_name AS fileName, b.source_id AS sourceId,
             COALESCE(s.flibusta_sidecar, 0) AS sourceFlibusta,
             dc.annotation
      ${from}
      LEFT JOIN sources s ON s.id = b.source_id
      LEFT JOIN book_details_cache dc ON dc.book_id = b.id
      ${where}
      GROUP BY b.id
      ORDER BY b.title_search, b.title
      LIMIT ? OFFSET ?`).all(...params, Math.max(1, Math.min(1000, Number(limit) || 100)), Math.max(0, Number(offset) || 0)) : [];
    return { total, items };
  }

  /** Distinct books per genre group (a book with two genres of a group counts once; the old sum of genre counts did
   *  not — 181k instead of 150k for science fiction). One scan of book_genres (~2–5 s on a 700k library): query worker,
   *  stale-while-revalidate per catalog generation. `groups` = { groupName: [codes] }. */
  async function getGenreGroupBookCountsAsync(groups) {
    const names = Object.keys(groups || {});
    const codes = [];
    const caseParts = [];
    names.forEach((name, idx) => {
      for (const code of groups[name] || []) {
        codes.push(String(code));
        caseParts.push(`WHEN ? THEN ${idx}`);
      }
    });
    if (!codes.length) return new Map();
    const { getStaleOrScheduleAsync } = await import('./services/cache.js');
    const key = `opds:genre-group-counts:${getRuntimeQueryCacheGeneration()}:${names.length}:${codes.length}`;
    const rows = await getStaleOrScheduleAsync(key, () => queryAsync(`
      SELECT g, COUNT(DISTINCT book_id) AS c FROM (
        SELECT bg.book_id AS book_id, CASE gc.name ${caseParts.join(' ')} END AS g
        FROM book_genres bg
        JOIN genres_catalog gc ON gc.id = bg.genre_id
        JOIN active_books b ON b.id = bg.book_id
      ) WHERE g IS NOT NULL GROUP BY g`, codes, { timeoutMs: 120000, lane: 'heavy' }), 30 * 60_000);
    const out = new Map();
    for (const r of rows || []) {
      const name = names[Number(r.g)];
      if (name !== undefined) out.set(name, Number(r.c) || 0);
    }
    return out;
  }

function getSeriesBooksOpds(seriesName, { limit = 500, offset = 0, genre = '' } = {}) {
  const name = resolveSeriesCatalogName(String(seriesName || ''));
  const g = seriesGenreClause(genre);
  return db
      .prepare(
        `
      SELECT b.id, b.title, b.authors, b.series, b.series_no AS seriesNo, b.ext, b.lang, b.genres,
             b.archive_name AS archiveName, b.file_name AS fileName, b.source_id AS sourceId,
             COALESCE(s.flibusta_sidecar, 0) AS sourceFlibusta,
             dc.annotation
      FROM active_books b
      JOIN book_series bs ON bs.book_id = b.id
JOIN series_catalog sc ON sc.id = bs.series_id AND sc.name = ?${g.sql}
      LEFT JOIN sources s ON s.id = b.source_id
      LEFT JOIN book_details_cache dc ON dc.book_id = b.id
      ORDER BY CAST(b.series_no AS INTEGER), b.title
      LIMIT ? OFFSET ?
    `
      )
.all(name, ...g.params, Math.max(1, Math.min(1000, Number(limit) || 500)), Math.max(0, Number(offset) || 0));
}

  return {
    clearCaches,
    opdsQuery,
    getAlphaIndex,
    warmOpdsTitleQuery,
    warmOpdsQuery,
    opdsSearchAuthors,
    getAuthorBooksOpds,
    getAuthorSeriesBooksOpds,
    countAuthorSeriesBooksOpds,
    countSeriesBooksOpds,
    getAuthorSeriesGroupsOpds,
    getAuthorStandaloneBooksOpds,
    seriesCatalogBookCount,
    authorAliasBookCount,
    getGenreGroupBookCountsAsync,
    getSeriesBooksOpds
  };
}
