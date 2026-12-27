import { editionKey } from './editions.js';
import { expandSearchTokenVariants } from './search-stem.js';
import { filterSearchContentTokens, normalizeLookalikeSortKey } from './search-normalize.js';
import { createSortKey } from './text-normalize.js';
import { parseSearchOperator } from './catalog-normalize.js';
import { buildOrderedTitleLikePattern, dedupeSearchBookItems } from './search-enhance.js';

/** Only sort complete FTS result sets in memory. */
export const FTS_RANK_WINDOW = 400;

/** Max bounded `onlyIds` count evaluated in JS without a full-catalog `books_fts MATCH` scan. */
export const ONLY_IDS_FAST_LIMIT = 200;

export const FTS_BOOK_PAGE_COLUMNS = `
  b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo, b.ext, b.lang,
  b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted,
  b.title_search AS titleSearch, b.title_sort AS titleSort, b.author_sort AS authorSort, ${editionKey('b')} AS workKey,
  b.date AS bookDate, b.imported_at AS importedAt
`;

export const FTS_COLUMN_PROP_MAP = {
  title_search: 'titleSearch',
  authors_search: 'authorsSearch',
  genres_search: 'genresSearch',
  series_search: 'seriesSearch',
  keywords_search: 'keywordsSearch'
};

export const ALL_FTS_PROPS = ['titleSearch', 'authorsSearch', 'genresSearch', 'seriesSearch', 'keywordsSearch'];

export const FIELD_TO_FTS_PROPS = {
  all: ALL_FTS_PROPS,
  title: ['titleSearch'],
  authors: ['authorsSearch'],
  series: ['seriesSearch'],
  genres: ['genresSearch'],
  keywords: ['keywordsSearch']
};

/** Escape a token for FTS5 quoted phrase / prefix query. */
export function escapeFts5Token(token = '') {
  return String(token || '').replace(/"/g, '').trim();
}

/** Query-time lookalike fix; preserves leading search operators. */
export function prepareSearchQueryInput(query = '') {
  const parsed = parseSearchOperator(query);
  if (parsed.operator === 'empty') return String(query || '');
  const fixed = normalizeLookalikeSortKey(createSortKey(parsed.value || ''));
  if (!fixed) return String(query || '').trim();
  if (parsed.operator === 'prefix') return fixed;
  return `${parsed.operator}${fixed}`;
}

/**
 * Build books_fts MATCH string.
 * Default operator → one prefix per token (`stem*` when the stem is 4+ chars);
 * `=` → exact token; `*` → signal LIKE fallback.
 * Multi-token also ORs an exact phrase MATCH for ranking/recall.
 * @returns {{ mode: 'fts', match: string } | { mode: 'like' } | null}
 */
export function buildBooksFtsMatchQuery(field, query) {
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

/** Title ranking: exact / prefix / ordered-token contains (NEAR-like). */
export function buildTitleBoostExpr(column, needleKey, contentTokens = []) {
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

export function buildFtsDirectSql({
  whereSql, whereParams, needleKey, groupEditions, mode, countCap, sort, order, pageSize, offset,
  resolveBookAliasSort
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

export function finalizeSearchBookPage(items, pageSize) {
  const list = dedupeSearchBookItems(items || []);
  for (const item of list) delete item.bookDate;
  if (pageSize > 0 && list.length > pageSize) return list.slice(0, pageSize);
  return list;
}

/**
 * Mirror SQLite FTS5 default `unicode61` tokenizer (remove_diacritics 1):
 * lowercase, strip Latin diacritics (keeping Cyrillic й/ё distinct, matching SQLite),
 * and split on every non-letter / non-digit separator (including `_` and `-`).
 */
export function tokenizeUnicode61(text = '') {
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

export function phraseMatchesTokens(colTokens, queryTokens, isPrefix) {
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
export function buildJsFtsMatcher(field, query) {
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

export function matchesJsFts(rowTokens, matcher) {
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

export function titleHasOrderedTokens(title, contentTokens) {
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
export function titleBoostRank(titleSearch, needleKey, contentTokens) {
  const title = String(titleSearch || '').toLowerCase();
  const needle = String(needleKey || '').toLowerCase();
  if (!needle) return 0;
  if (title === needle || title.startsWith(`${needle} `)) return -2000;
  if (titleHasOrderedTokens(title, contentTokens)) return -1500;
  if (title.startsWith(needle)) return -1000;
  return 0;
}

export function compareSearchTie(a, b, sort, order) {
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

export function stripSearchRankFields(row) {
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

export function sliceRankedFtsHits(rows, { groupEditions, needleKey, contentTokens, sort, order, pageSize, offset, mapBookListRow }) {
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
    return [...works.values()].slice(offset, offset + pageSize).map((row) => mapBookListRow(stripSearchRankFields(row)));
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
