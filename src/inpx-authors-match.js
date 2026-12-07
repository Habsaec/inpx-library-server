import { db, catalogNameTokensReady } from './db.js';
import { createSortKey, normalizeText } from './text-normalize.js';
import {
  formatSingleAuthorName,
  splitAuthorValues,
  authorSortKey,
  authorDisplayName,
  authorSearchName
} from './catalog-normalize.js';

const AUTHOR_NAME_PARTICLES = new Set([
  'de', 'da', 'di', 'du', 'del', 'della', 'van', 'von', 'der', 'den', 'le', 'la', 'las', 'los', 'y', 'e',
  'де', 'да', 'ди', 'дель', 'ван', 'фон', 'тер', 'ten', 'op'
]);

function isAuthorInitialToken(token = '') {
  const raw = String(token || '').replace(/\./g, '').trim();
  if (!raw || raw.length > 2) return false;
  return /^[a-zа-яё]{1,2}$/i.test(raw);
}

export function parseAuthorInitialPattern(value = '') {
  const tokens = createSortKey(value).split(/\s+/).filter(Boolean);
  if (tokens.length < 2) return null;

  const initials = [];
  const names = [];
  for (const token of tokens) {
    if (isAuthorInitialToken(token)) {
      initials.push(token.replace(/\./g, ''));
    } else {
      names.push(token);
    }
  }
  if (!initials.length || names.length !== 1) return null;
  return { surname: names[0], initials };
}

function catalogTokenMatchesInitial(token, initial) {
  const part = String(token || '').trim();
  const init = String(initial || '').replace(/\./g, '').trim();
  if (!part || !init) return false;
  if (part === init) return true;
  return part.startsWith(init);
}

function scoreAuthorInitialMatch(sortName, pattern) {
  if (!pattern?.surname || !pattern.initials?.length) return -1;
  const tokens = createSortKey(sortName).split(/\s+/).filter(Boolean);
  if (!tokens.length || tokens[0] !== pattern.surname) return -1;

  const given = tokens.slice(1);
  if (!given.length) return -1;

  let matched = 0;
  let gi = 0;
  for (const init of pattern.initials) {
    if (gi >= given.length) break;
    if (catalogTokenMatchesInitial(given[gi], init)) {
      matched += 1;
      gi += 1;
    } else {
      break;
    }
  }
  if (!matched) return -1;

  const fullInitials = matched === pattern.initials.length ? 500 : 0;
  const exactTokenCount = given.length === matched ? 100 : 0;
  return matched * 1000 + fullInitials + exactTokenCount;
}

export function authorQueryTokensForSubset(value = '') {
  return createSortKey(value).split(/\s+/).filter((token) => {
    if (AUTHOR_NAME_PARTICLES.has(token)) return true;
    return token.length >= 2;
  });
}

function scoreAuthorTokenSubsetMatch(sortName, queryTokens) {
  if (!queryTokens?.length || queryTokens.length < 2) return -1;
  const key = createSortKey(sortName);
  if (!key) return -1;

  const padded = ` ${key} `;
  if (!queryTokens.every((token) => padded.includes(` ${token} `))) return -1;

  const queryPhrase = queryTokens.join(' ');
  let score = queryTokens.length * 100;
  if (key.endsWith(queryPhrase)) score += 500;
  else if (padded.includes(` ${queryPhrase} `)) score += 300;
  score -= Math.max(0, key.split(/\s+/).filter(Boolean).length - queryTokens.length) * 10;
  return score;
}

export function tokensLongestFirst(tokens) {
  return [...tokens].sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
}

export function buildAuthorWhereFromMatchedNames(names = []) {
  if (!names.length) return null;
  const placeholders = names.map(() => '?').join(', ');
  const rankCases = names.map(() => 'WHEN a2.name = ? THEN 1').join(' ');
  return {
    where: `EXISTS (
      SELECT 1 FROM book_authors ba2
      JOIN authors a2 ON a2.id = ba2.author_id
      WHERE ba2.book_id = active_books.id
        AND a2.name IN (${placeholders})
    )`,
    params: names,
    candidateSql: `SELECT ba2.book_id AS id FROM authors a2
      JOIN book_authors ba2 ON ba2.author_id = a2.id
      WHERE a2.name IN (${placeholders})`,
    authorRankSQL: `(SELECT MIN(CASE ${rankCases} ELSE 5 END) FROM book_authors ba2 JOIN authors a2 ON a2.id = ba2.author_id WHERE ba2.book_id = active_books.id)`,
    authorRankParams: names
  };
}

/** Next string after `prefix` in code-point order, so `col >= prefix AND col < upper` is a prefix range. */
export function textPrefixUpperBound(prefix = '') {
  const chars = Array.from(String(prefix || ''));
  if (!chars.length) return '';
  const last = chars.pop();
  const next = last.codePointAt(0) + 1;
  if (next > 0x10FFFF) return '';
  return chars.join('') + String.fromCodePoint(next);
}

export function authorColumnPrefixClause(column, word) {
  const upper = textPrefixUpperBound(word);
  if (!upper) return { sql: `${column} >= ?`, params: [word] };
  return { sql: `${column} >= ? AND ${column} < ?`, params: [word, upper] };
}

/** This author or aliases sharing a non-empty search_name. One bound `?` = authors.name */
export function authorAliasMatchSql(table = 'a') {
  return `${table}.id IN (
    SELECT a_alias.id
    FROM authors a_key
    JOIN authors a_alias ON (
      a_alias.id = a_key.id
      OR (
        a_key.search_name IS NOT NULL AND TRIM(a_key.search_name) != ''
        AND a_alias.search_name = a_key.search_name
      )
      OR (
        a_key.sort_name IS NOT NULL AND TRIM(a_key.sort_name) != ''
        AND a_alias.sort_name = a_key.sort_name
      )
    )
    WHERE a_key.name = ?
  )`;
}

/** Keep one row per search_name — the alias with more books (same order as preferredAuthorAlias). */
export function preferredAuthorRowSql(table = 'a') {
  /* Сортирующий подзапрос нужен только у ~1% авторов с алиасами (одинаковый search_name);
     для остальных достаточно одного probe по idx_authors_search_name — иначе листание
     180k авторов стоило ~0.4 с на страницу (book_count > 0 гарантирует caller). */
  return `(
    ${table}.search_name IS NULL OR TRIM(${table}.search_name) = ''
    OR NOT EXISTS (
      SELECT 1 FROM authors a_other
      WHERE a_other.search_name = ${table}.search_name
        AND a_other.id != ${table}.id
        AND a_other.book_count > 0
    )
    OR ${table}.name = (
      SELECT a_pref.name
      FROM authors a_pref
      WHERE a_pref.book_count > 0
        AND (
          a_pref.id = ${table}.id
          OR a_pref.search_name = ${table}.search_name
        )
      ORDER BY a_pref.book_count DESC, length(a_pref.name) DESC
      LIMIT 1
    )
  )`;
}

export function authorAliasBookCountSql(table = 'a') {
  return `CASE
    WHEN ${table}.search_name IS NOT NULL AND TRIM(${table}.search_name) != ''
    THEN COALESCE((
      SELECT SUM(a_sum.book_count) FROM authors a_sum
      WHERE a_sum.search_name = ${table}.search_name AND a_sum.book_count > 0
    ), 0)
    ELSE ${table}.book_count
  END`;
}

export function createInpxAuthorsMatchStore({ buildCatalogSearchSql }) {
  let _authorByName;
  let _authorByDisplaySearch;
  let _authorsBySortPrefix;
  let _stmtPreferredAuthorAlias = null;
  const _authorsByTokenSubsetStmtCache = new Map();
  const _authorsByNameTokenStmtCache = new Map();

  function resetStatements() {
    _authorByName = null;
    _authorByDisplaySearch = null;
    _authorsBySortPrefix = null;
    _stmtPreferredAuthorAlias = null;
    _authorsByTokenSubsetStmtCache.clear();
    _authorsByNameTokenStmtCache.clear();
  }

  function ensureAuthorStmts() {
    if (!_authorByName) {
      _authorByName = db.prepare('SELECT name FROM authors WHERE name = ?');
      _authorByDisplaySearch = db.prepare(`
        SELECT name
        FROM authors
        WHERE display_name = ? OR search_name = ? OR sort_name = ?
        ORDER BY book_count DESC
        LIMIT 1
      `);
      _authorsBySortPrefix = db.prepare(`
        SELECT name, COALESCE(display_name, name) AS displayName, sort_name, book_count
        FROM authors
        WHERE sort_name LIKE ? AND book_count > 0
        ORDER BY book_count DESC
      `);
    }
  }

  function findAuthorsMatchingInitialPattern(pattern) {
    if (!pattern) return [];

    ensureAuthorStmts();
    const rows = _authorsBySortPrefix.all(`${pattern.surname} %`);
    return rows
      .map((row) => ({
        name: row.name,
        displayName: row.displayName,
        sortKey: row.sort_name,
        bookCount: row.book_count,
        initialScore: scoreAuthorInitialMatch(row.sort_name || '', pattern)
      }))
      .filter((row) => row.initialScore >= 1000)
      .sort((a, b) => {
        if (b.initialScore !== a.initialScore) return b.initialScore - a.initialScore;
        const countCmp = (b.bookCount || 0) - (a.bookCount || 0);
        if (countCmp) return countCmp;
        return String(a.sortKey || '').localeCompare(String(b.sortKey || ''), 'ru');
      });
  }

  function getAuthorsByTokenSubsetStmt(tokenCount) {
    if (!_authorsByTokenSubsetStmtCache.has(tokenCount)) {
      const clauses = Array.from(
        { length: tokenCount },
        () => `(' ' || COALESCE(sort_name, '') || ' ') LIKE ?`
      );
      _authorsByTokenSubsetStmtCache.set(tokenCount, db.prepare(`
        SELECT name, COALESCE(display_name, name) AS displayName, sort_name, book_count
        FROM authors
        WHERE ${clauses.join(' AND ')} AND book_count > 0
        ORDER BY book_count DESC
        LIMIT 48
      `));
    }
    return _authorsByTokenSubsetStmtCache.get(tokenCount);
  }

  /** Indexed whole-word lookup. Same rows as the LIKE scan, without reading every author. */
  function getAuthorsByNameTokenStmt(extraCount) {
    if (!_authorsByNameTokenStmtCache.has(extraCount)) {
      const exists = Array.from({ length: extraCount }, (_, i) =>
        `AND EXISTS (SELECT 1 FROM author_name_tokens x${i} WHERE x${i}.token = ? AND x${i}.author_id = a.id)`
      ).join('\n');
      _authorsByNameTokenStmtCache.set(extraCount, db.prepare(`
        SELECT a.name AS name,
               COALESCE(a.display_name, a.name) AS displayName,
               a.sort_name AS sort_name,
               a.book_count AS book_count
        FROM author_name_tokens t
        JOIN authors a ON a.id = t.author_id
        WHERE t.token = ? AND a.book_count > 0
        ${exists}
        ORDER BY a.book_count DESC
        LIMIT 48
      `));
    }
    return _authorsByNameTokenStmtCache.get(extraCount);
  }

  function findAuthorsMatchingTokenSubset(value = '', { requireBooks = true } = {}) {
    if (parseAuthorInitialPattern(value)) return [];

    const tokens = authorQueryTokensForSubset(value);
    if (tokens.length < 2) return [];

    const rows = catalogNameTokensReady()
      ? getAuthorsByNameTokenStmt(tokens.length - 1).all(...tokensLongestFirst(tokens))
      : getAuthorsByTokenSubsetStmt(tokens.length).all(...tokens.map((token) => `% ${token}%`));

    return rows
      .map((row) => ({
        name: row.name,
        displayName: row.displayName,
        sortKey: row.sort_name,
        bookCount: row.book_count,
        subsetScore: scoreAuthorTokenSubsetMatch(row.sort_name || '', tokens)
      }))
      .filter((row) => row.subsetScore > 0)
      .filter((row) => !requireBooks || row.bookCount > 0)
      .sort((a, b) => {
        if (b.subsetScore !== a.subsetScore) return b.subsetScore - a.subsetScore;
        const countCmp = (b.bookCount || 0) - (a.bookCount || 0);
        if (countCmp) return countCmp;
        return String(a.sortKey || '').localeCompare(String(b.sortKey || ''), 'ru');
      });
  }

  /** Same search_name, more books — Flibusta often has a weak Cyrillic duplicate and a linked INPX row. */
  function preferredAuthorAlias(name) {
    const found = String(name || '').trim();
    if (!found) return found;
    _stmtPreferredAuthorAlias ??= db.prepare(`
      SELECT a2.name AS name
      FROM authors a
      JOIN authors a2 ON (
        (a.search_name IS NOT NULL AND TRIM(a.search_name) != '' AND a2.search_name = a.search_name)
        OR (a.sort_name IS NOT NULL AND TRIM(a.sort_name) != '' AND a2.sort_name = a.sort_name)
      )
      WHERE a.name = ?
        AND a2.book_count > 0
      ORDER BY a2.book_count DESC, length(a2.name) DESC
      LIMIT 1
    `);
    return _stmtPreferredAuthorAlias.get(found)?.name || found;
  }

  function collapsePreferredAuthorRows(rows) {
    const groups = new Map();
    for (const row of rows) {
      const canon = preferredAuthorAlias(row.name);
      const existing = groups.get(canon);
      if (!existing) {
        groups.set(canon, { ...row, name: canon, bookCount: row.bookCount || 0 });
        continue;
      }
      existing.bookCount += row.bookCount || 0;
      if (row.name === canon) {
        existing.displayName = row.displayName;
        existing.sortKey = row.sortKey;
      }
    }
    return [...groups.values()];
  }

  function paginateAuthorSearchMatches(matched, { offset, pageSize, sort, order, letterNorm, scoreKey }) {
    let rows = collapsePreferredAuthorRows(matched);
    if (letterNorm) {
      rows = rows.filter((row) => String(row.sortKey || '').startsWith(letterNorm));
    }
    rows.sort((a, b) => {
      if (sort === 'count') {
        const countCmp = (Number(a.bookCount) || 0) - (Number(b.bookCount) || 0);
        const directed = order === 'asc' ? countCmp : -countCmp;
        if (directed !== 0) return directed;
      } else {
        const scoreA = scoreKey ? (a[scoreKey] || 0) : 0;
        const scoreB = scoreKey ? (b[scoreKey] || 0) : 0;
        if (scoreB !== scoreA) return scoreB - scoreA;
      }
      const nameCmp = String(a.sortKey || '').localeCompare(String(b.sortKey || ''), 'ru');
      return order === 'desc' && sort !== 'count' ? -nameCmp : nameCmp;
    });
    return {
      total: rows.length,
      items: rows.slice(offset, offset + pageSize).map(({ name, displayName, sortKey, bookCount }) => ({
        name,
        displayName: formatSingleAuthorName(displayName || name) || displayName,
        sortKey,
        bookCount
      }))
    };
  }

  function findAuthorNamesForBookSearch(query = '') {
    const initialPattern = parseAuthorInitialPattern(query);
    if (initialPattern) {
      const names = findAuthorsMatchingInitialPattern(initialPattern).map((row) => row.name);
      if (names.length) return names;
    }
    if (authorQueryTokensForSubset(query).length >= 2) {
      const names = findAuthorsMatchingTokenSubset(query, { requireBooks: false }).map((row) => row.name);
      if (names.length) return names;
    }
    return [];
  }

  /** Authors whose sort_name first token equals the given surname token. */
  function findAuthorsBySurnameToken(token = '') {
    const key = String(token || '').trim();
    if (!key) return [];
    /* «фамилия» или «фамилия …» — диапазон по idx_authors_sort_name, без SUBSTR по всей таблице. */
    const spaced = `${key} `;
    const upper = textPrefixUpperBound(spaced);
    const rangeSql = upper ? `OR (sort_name >= ? AND sort_name < ?)` : `OR sort_name >= ?`;
    const rangeParams = upper ? [spaced, upper] : [spaced];
    return db.prepare(`
      SELECT name, COALESCE(display_name, name) AS displayName, sort_name, book_count
      FROM authors
      WHERE book_count > 0
        AND (sort_name = ? ${rangeSql})
      ORDER BY book_count DESC
      LIMIT 24
    `).all(key, ...rangeParams);
  }

  function matchAuthorsFromQueryTokens(authorTokens = []) {
    if (!authorTokens.length) return [];
    if (authorTokens.length >= 2) {
      return findAuthorsMatchingTokenSubset(authorTokens.join(' '), { requireBooks: true });
    }
    return findAuthorsBySurnameToken(authorTokens[0]);
  }

  /** True if series_catalog has at least one hit for the series-name query. */
  function seriesCatalogMatchesQuery(seriesQuery = '') {
    const search = buildCatalogSearchSql('search_name', seriesQuery);
    if (!search) return false;
    const row = db.prepare(`
      SELECT 1 AS ok FROM series_catalog
      WHERE (${search.where}) AND book_count > 0
      LIMIT 1
    `).get(...search.params);
    return Boolean(row);
  }

  /**
   * Split multi-token series query into author + series-name remainder(s).
   * Tries author as prefix and as suffix. Keeps only splits where both the author
   * exists and the series-name part matches a known series (so "ник ясинский"
   * is not stuck on a false author prefix "ник").
   * @returns {{ authorNames: string[], seriesQuery: string, authorLen: number }[]}
   */
  function resolveAuthorSeriesQuerySplits(tokens = []) {
    if (!Array.isArray(tokens) || tokens.length < 2) return [];

    const trySplit = (authorTokens, seriesTokens) => {
      if (!authorTokens.length || !seriesTokens.length) return null;
      const matched = matchAuthorsFromQueryTokens(authorTokens);
      if (!matched.length) return null;
      const seriesQuery = seriesTokens.join(' ');
      if (!seriesCatalogMatchesQuery(seriesQuery)) return null;
      return {
        authorNames: matched.slice(0, 12).map((row) => row.name).filter(Boolean),
        seriesQuery,
        authorLen: authorTokens.length
      };
    };

    const seen = new Set();
    const splits = [];
    const pushSplit = (split) => {
      if (!split?.authorNames?.length) return;
      const key = `${split.seriesQuery}\0${split.authorNames.join('|')}`;
      if (seen.has(key)) return;
      seen.add(key);
      splits.push(split);
    };

    for (let authorLen = tokens.length - 1; authorLen >= 1; authorLen -= 1) {
      pushSplit(trySplit(tokens.slice(0, authorLen), tokens.slice(authorLen)));
    }
    for (let authorLen = tokens.length - 1; authorLen >= 1; authorLen -= 1) {
      pushSplit(trySplit(
        tokens.slice(tokens.length - authorLen),
        tokens.slice(0, tokens.length - authorLen)
      ));
    }

    splits.sort((a, b) => b.authorLen - a.authorLen);
    return splits;
  }

  function resolveAuthorName(value) {
    const normalized = normalizeText(value);
    const candidates = new Set([
      normalized,
      formatSingleAuthorName(normalized),
      ...splitAuthorValues(value),
      ...splitAuthorValues(value).map((item) => formatSingleAuthorName(item))
    ].filter(Boolean));

    ensureAuthorStmts();
    for (const candidate of candidates) {
      const author = _authorByName.get(candidate.toLowerCase());
      if (author?.name) {
        return preferredAuthorAlias(author.name);
      }
    }

    for (const candidate of candidates) {
      const displayMatch = _authorByDisplaySearch.get(
        authorDisplayName(candidate),
        authorSearchName(candidate),
        createSortKey(authorSortKey(candidate))
      );
      if (displayMatch?.name) {
        return preferredAuthorAlias(displayMatch.name);
      }
    }

    return null;
  }

  return {
    resetStatements,
    findAuthorsMatchingInitialPattern,
    findAuthorsMatchingTokenSubset,
    preferredAuthorAlias,
    collapsePreferredAuthorRows,
    paginateAuthorSearchMatches,
    findAuthorNamesForBookSearch,
    findAuthorsBySurnameToken,
    resolveAuthorSeriesQuerySplits,
    resolveAuthorName
  };
}
