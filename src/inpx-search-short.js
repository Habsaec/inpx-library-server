import { editionKey } from './editions.js';
import { authorColumnPrefixClause } from './inpx-authors-match.js';
import { appendBookFilterSql } from './inpx-search-filters.js';
import { escapeFts5Token } from './inpx-search-fts.js';

const SHORT_FTS_COLUMN_MAP = {
  all: '',
  title: 'title_search',
  authors: 'authors_search',
  series: 'series_search'
};

export function isShortPrefixQuery(parsedQuery, needleKey, field) {
  if (!parsedQuery || parsedQuery.operator !== 'prefix') return false;
  if (!needleKey || needleKey.length < 1 || needleKey.length > 2) return false;
  if (/\s/.test(needleKey)) return false;
  return field === 'all' || field === 'title' || field === 'authors' || field === 'series';
}

/**
 * Build SQL for 1–2 character prefix queries.
 * When FTS5 is usable (`useFts = true`), matches word/token prefixes across `books_fts`
 * (finding mid-title words like «мир» in «Война и мир», author first names like «Лев»
 * in «Толстой Лев», and non-leading words in series names) with lightweight title-first
 * ranking instead of expensive `bm25(books_fts)` scoring, and runs on the `heavy` worker
 * lane in `searchBooksAsync`.
 * Falls back to indexed `title_sort`/`authors.sort_name`/`series_catalog.sort_name` range
 * predicates when FTS5 is dirty or unavailable.
 */
export function buildShortPrefixSearchPlan({
  field, needleKey, genreFilter, extraFilters,
  groupEditions, mode, countCap, sort, order, pageSize, offset,
  resolveBookAliasSort,
  useFts = true
}) {
  const filterParts = [];
  const filterParams = [];
  appendBookFilterSql(filterParts, filterParams, genreFilter, extraFilters, { alias: 'b' });

  const cteBranches = [];
  const cteParams = [];
  let fromSql = 'candidates c JOIN active_books b ON b.id = c.id';
  let whereParts = [...filterParts];
  let whereParams = [...filterParams];

  const safeToken = useFts ? escapeFts5Token(needleKey) : '';
  if (useFts && safeToken && field in SHORT_FTS_COLUMN_MAP) {
    const col = SHORT_FTS_COLUMN_MAP[field];
    const ftsMatch = col ? `${col}:"${safeToken}"*` : `"${safeToken}"*`;
    fromSql = 'books_fts JOIN active_books b ON b.id = books_fts.id';
    whereParts = ['books_fts MATCH ?', ...filterParts];
    whereParams = [ftsMatch, ...filterParams];
  } else if (field === 'title') {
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
    const rankSql = `CASE WHEN b.title_sort = ? THEN 0 WHEN b.title_sort LIKE ? THEN 1 WHEN ${titleRankClause.sql} THEN 2 WHEN (' ' || COALESCE(b.title_sort, '')) LIKE ? THEN 3 ELSE 4 END`;
    rankParams.push(needleKey, `${needleKey} %`, ...titleRankClause.params, `% ${needleKey}%`);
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
