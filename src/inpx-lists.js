import {
  db,
  getSetting,
  refreshCatalogBookCounts,
  isBooksFtsUsable,
  catalogNameTokensReady,
  catalogLangCountsReady,
  authorsAliasCountsReady,
  CATALOG_LANG_KIND
} from './db.js';
import { queryAsync } from './services/query-pool.js';
import { resolveTailFlip, reverseOrderSql } from './inpx-search-filters.js';
import { editionKey } from './editions.js';
import { languageFilterClause } from './user-content-langs.js';
import { PAGE_CACHE_TTL_MS } from './constants.js';
import { createSortKey, normalizeText } from './text-normalize.js';
import { filterSearchContentTokens } from './search-normalize.js';
import {
  parseSearchOperator,
  withAuthorDisplayNames
} from './catalog-normalize.js';
import { withGenreNameEn } from './genre-map.js';
import { getLocale } from './i18n.js';
import {
  parseAuthorInitialPattern,
  authorQueryTokensForSubset,
  textPrefixUpperBound,
  authorColumnPrefixClause,
  preferredAuthorRowSql,
  authorAliasBookCountSql,
  tokensLongestFirst
} from './inpx-authors-match.js';

let _activeListsStore = null;

export function listAuthorsAsync(options = {}) {
  if (!_activeListsStore) throw new Error('inpx-lists store is not initialized');
  return _activeListsStore.listAuthorsAsync(options);
}

export function listSeriesAsync(options = {}) {
  if (!_activeListsStore) throw new Error('inpx-lists store is not initialized');
  return _activeListsStore.listSeriesAsync(options);
}

function parseListOrderTerms(orderSql) {
  const terms = String(orderSql || '').split(/(?<= ASC| DESC), /).map((term) => {
    const match = term.trim().match(/^(.+)\s+(ASC|DESC)$/i);
    return match ? { column: match[1].trim(), desc: match[2].toUpperCase() === 'DESC' } : null;
  });
  return terms.some((term) => !term) ? null : terms;
}

function buildListKeysetWhere(terms, anchorValues) {
  const params = [];
  const first = terms[0];
  const range = `${first.column} ${first.desc ? '<= ?' : '>= ?'}`;
  params.push(anchorValues[0]);
  function after(i) {
    const { column, desc } = terms[i];
    const cmp = desc ? `(${column} < ? OR ${column} IS NULL)` : `${column} > ?`;
    params.push(anchorValues[i]);
    if (i === terms.length - 1) return cmp;
    params.push(anchorValues[i]);
    return `(${cmp} OR (${column} = ? AND ${after(i + 1)}))`;
  }
  return { sql: `${range} AND ${after(0)}`, params };
}

export function createInpxListsStore({
  applyOrder,
  buildCatalogSearchSql,
  findAuthorsMatchingInitialPattern,
  findAuthorsMatchingTokenSubset,
  paginateAuthorSearchMatches,
  resolveAuthorSeriesQuerySplits,
  collapsePreferredAuthorRows,
  buildBooksFtsMatchQuery,
  loadActiveBooksByIds,
  logSlowSearchSteps
}) {
  const _authorsTotalMemo = new Map();
  const _seriesTotalMemo = new Map();
  const AUTHORS_TOTAL_MEMO_MAX = 256;
  const _listPageAnchors = new Map();
  const LIST_PAGE_ANCHORS_MAX = 64;

  let listEpoch = 0;
  function listVersion() {
    return `${listEpoch}/${db.pragma('data_version', { simple: true })}/${db.prepare('SELECT total_changes() AS n').get().n}`;
  }

  function setListPageAnchor(key, value) {
    _listPageAnchors.delete(key);
    while (_listPageAnchors.size >= LIST_PAGE_ANCHORS_MAX) {
      const oldest = _listPageAnchors.keys().next().value;
      if (oldest === undefined) break;
      _listPageAnchors.delete(oldest);
    }
    _listPageAnchors.set(key, value);
  }

  /** Memo живет PAGE_CACHE_TTL_MS от момента расчёта; hit не продлевает TTL, но обновляет LRU. */
  function getTimedTotalMemo(map, key) {
    const memo = map.get(key);
    if (!memo) return null;
    if ((Date.now() - memo.at) >= PAGE_CACHE_TTL_MS) {
      map.delete(key);
      return null;
    }
    map.delete(key);
    map.set(key, memo);
    return memo;
  }

  function setTimedTotalMemo(map, key, total) {
    map.delete(key);
    map.set(key, { total, at: Date.now() });
    while (map.size > AUTHORS_TOTAL_MEMO_MAX) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  const getAuthorsTotalMemo = (key) => getTimedTotalMemo(_authorsTotalMemo, key);
  const setAuthorsTotalMemo = (key, total) => setTimedTotalMemo(_authorsTotalMemo, key, total);
  const getSeriesTotalMemo = (key) => getTimedTotalMemo(_seriesTotalMemo, key);
  const setSeriesTotalMemo = (key, total) => setTimedTotalMemo(_seriesTotalMemo, key, total);

  function resetStatements() {
    _authorsTotalMemo.clear();
    _seriesTotalMemo.clear();
    listEpoch++;
    _listPageAnchors.clear();
    _stmtGenresGroupedCount = null;
    _stmtGenresGroupedName = null;
    _suggestPrefixStmts.clear();
    _stmtSuggestFtsIds = null;
  }

  function clearAuthorsTotalMemo() {
    _authorsTotalMemo.clear();
    _seriesTotalMemo.clear();
    listEpoch++;
    _listPageAnchors.clear();
  }

  /**
   * Paginated catalog list reader supporting bounded keyset pageAnchors for sequential pages
   * and tail-flip for deep jumps, in both sync and async (query-worker) modes.
   */
  function readPagedCatalogList({
    fromSql,
    selectCols,
    whereParts,
    whereParams,
    orderBy,
    pageSize,
    offset,
    total,
    anchorPrefix,
    allowAnchors = true,
    asyncMode = false
  }) {
    if (total <= 0 || offset >= total) {
      return asyncMode ? Promise.resolve([]) : [];
    }
    const execAll = (sql, params) => (
      asyncMode
        ? queryAsync(sql, params, { lane: 'interactive', requestBound: true })
        : db.prepare(sql).all(...params)
    );
    const terms = allowAnchors && pageSize <= 200 && whereParams.length <= 32
      ? parseListOrderTerms(orderBy)
      : null;
    const version = terms ? listVersion() : '';
    const anchorBase = terms ? JSON.stringify([anchorPrefix, orderBy, whereParts, whereParams, pageSize]) : '';
    const anchorKey = (at) => `${anchorBase}|${at}`;
    const anchor = terms ? _listPageAnchors.get(anchorKey(offset)) : null;
    const seek = Boolean(terms && anchor && anchor.version === version && Array.isArray(anchor.values) && anchor.values.length === terms.length);
    const backward = seek && Boolean(anchor.backward);
    const flip = seek
      ? { empty: false, reversed: false, limit: pageSize, offset }
      : resolveTailFlip(offset, pageSize, total, true);
    if (flip.empty) {
      return asyncMode ? Promise.resolve([]) : [];
    }

    const expectedLen = Math.min(pageSize, Math.max(0, total - offset));
    const effectiveOrder = (seek ? backward : flip.reversed) ? reverseOrderSql(orderBy) : orderBy;
    const effectiveTerms = terms ? parseListOrderTerms(effectiveOrder) : null;
    const selectSeek = effectiveTerms
      ? `, ${effectiveTerms.map(({ column }, i) => `${column} AS __seek${i}`).join(', ')}`
      : '';
    const baseWhereSql = whereParts.length ? `WHERE ${whereParts.join(' AND ')}` : '';

    const runFallback = () => {
      const fbOrder = flip.reversed ? reverseOrderSql(orderBy) : orderBy;
      const fbSql = `SELECT ${selectCols} ${fromSql} ${baseWhereSql} ORDER BY ${fbOrder} LIMIT ? OFFSET ?`;
      const finishFb = (rows) => {
        if (flip.reversed) rows.reverse();
        return rows;
      };
      const res = execAll(fbSql, [...whereParams, flip.limit, flip.offset]);
      return asyncMode ? res.then(finishFb) : finishFb(res);
    };

    let sql;
    let params;
    if (seek && effectiveTerms) {
      const cursor = buildListKeysetWhere(effectiveTerms, anchor.values);
      const combinedWhere = whereParts.length
        ? `WHERE ${whereParts.join(' AND ')} AND ${cursor.sql}`
        : `WHERE ${cursor.sql}`;
      sql = `SELECT ${selectCols}${selectSeek} ${fromSql} ${combinedWhere} ORDER BY ${effectiveOrder} LIMIT ? OFFSET 0`;
      params = [...whereParams, ...cursor.params, pageSize];
    } else {
      sql = `SELECT ${selectCols}${selectSeek} ${fromSql} ${baseWhereSql} ORDER BY ${effectiveOrder} LIMIT ? OFFSET ?`;
      params = [...whereParams, flip.limit, flip.offset];
    }

    const onRows = (rows) => {
      if (seek && (rows.length !== expectedLen || version !== listVersion())) {
        return runFallback();
      }
      const reverseRows = seek ? backward : flip.reversed;
      if (reverseRows) rows.reverse();
      if (effectiveTerms && rows.length === pageSize && version === listVersion()) {
        const lastValues = effectiveTerms.map((_, i) => rows[rows.length - 1][`__seek${i}`]);
        if (!lastValues.some((v) => v == null)) {
          setListPageAnchor(anchorKey(offset + pageSize), { version, values: lastValues, backward: false });
        }
        if (offset >= pageSize) {
          const firstValues = effectiveTerms.map((_, i) => rows[0][`__seek${i}`]);
          if (!firstValues.some((v) => v == null)) {
            setListPageAnchor(anchorKey(offset - pageSize), { version, values: firstValues, backward: true });
          }
        }
      }
      if (effectiveTerms) {
        for (const row of rows) {
          for (let i = 0; i < effectiveTerms.length; i += 1) delete row[`__seek${i}`];
        }
      }
      return rows;
    };

    const raw = execAll(sql, params);
    return asyncMode ? raw.then(onRows) : onRows(raw);
  }

  /**
   * Книги в языках профиля по каждому автору / серии / жанру из catalog_lang_counts
   * (`(SELECT id, bookCount …)`), или null — таблица ещё не построена, считать по книгам.
   */
  function langCountsSubquery(kind, langs) {
    if (!catalogLangCountsReady()) return null;
    const clause = languageFilterClause('c.lang', '', langs);
    if (!clause) return null;
    return {
      sql: `(SELECT c.id AS id, SUM(c.book_count) AS bookCount FROM catalog_lang_counts c
        WHERE c.kind = ${Number(kind)} AND ${clause.where}
        GROUP BY c.id HAVING SUM(c.book_count) > 0)`,
      params: clause.params
    };
  }

  function listAuthorsForLangs({ page, pageSize, sort, order, letterNorm, langClause, langs, asyncMode = false }) {
    const offset = Math.max(0, (page - 1) * pageSize);
    const orderBy = sort === 'name'
      ? applyOrder('COALESCE(a.sort_name, LOWER(a.name)) ASC, a.id ASC', order)
      : applyOrder('bookCount DESC, COALESCE(a.sort_name, LOWER(a.name)) ASC, a.id ASC', order);
    const execGet = (sql, params) => (
      asyncMode
        ? queryAsync(sql, params, { mode: 'get', lane: 'heavy', requestBound: true })
        : db.prepare(sql).get(...params)
    );
    const execAll = (sql, params) => (
      asyncMode
        ? queryAsync(sql, params, { lane: 'interactive', requestBound: true })
        : db.prepare(sql).all(...params)
    );
    const counts = langCountsSubquery(CATALOG_LANG_KIND.authors, langs);
    if (counts) {
      const params = [...counts.params];
      let letterSql = '';
      if (letterNorm) {
        const clause = authorColumnPrefixClause('a.sort_name', letterNorm);
        letterSql = `AND ${clause.sql}`;
        params.push(...clause.params);
      }
      /* preferredAuthorRowSql на каждой из ~165k строк — ~0.35 с на запрос. Когда денормализованный
         a.is_preferred готов — проверяем его напрямую; иначе один раз отбрасываем лишние алиасы. */
      const aliasFilterSql = authorsAliasCountsReady()
        ? 'a.is_preferred = 1'
        : `a.id NOT IN (
          SELECT a_alias.id FROM authors a_alias
          WHERE a_alias.search_name IN (
              SELECT search_name FROM authors
              WHERE search_name IS NOT NULL AND TRIM(search_name) != ''
              GROUP BY search_name HAVING COUNT(*) > 1
            )
            AND NOT ${preferredAuthorRowSql('a_alias')}
        )`;
      const from = `
        FROM ${counts.sql} t
        JOIN authors a ON a.id = t.id
        WHERE ${aliasFilterSql}
          ${letterSql}
      `;
      /* total не зависит от страницы/сортировки — как _authorsTotalMemo в пути без языков. */
      const memoKey = `langs:${counts.params.join(',')}|${letterNorm}`;
      const memo = getAuthorsTotalMemo(memoKey);
      const loadPage = (total) => {
        const flip = resolveTailFlip(offset, pageSize, total, true);
        if (flip.empty) return asyncMode ? Promise.resolve({ total, items: [] }) : { total, items: [] };
        const effectiveOrder = flip.reversed ? reverseOrderSql(orderBy) : orderBy;
        const raw = execAll(`
          SELECT a.name AS name,
                 COALESCE(a.display_name, a.name) AS displayName,
                 COALESCE(a.sort_name, LOWER(a.name)) AS sortKey,
                 t.bookCount AS bookCount
          ${from}
          ORDER BY ${effectiveOrder}
          LIMIT ? OFFSET ?
        `, [...params, flip.limit, flip.offset]);
        const finish = (items) => {
          if (flip.reversed) items.reverse();
          return { total, items: withAuthorDisplayNames(items) };
        };
        return asyncMode ? raw.then(finish) : finish(raw);
      };
      if (memo) return loadPage(memo.total);
      const countRes = execGet(`SELECT COUNT(*) AS count ${from}`, params);
      const epoch = listEpoch;
      const onCount = (row) => {
        const total = Number(row?.count) || 0;
        if (epoch === listEpoch) setAuthorsTotalMemo(memoKey, total);
        return loadPage(total);
      };
      return asyncMode ? countRes.then(onCount) : onCount(countRes);
    }
    const params = [...langClause.params];
    let letterSql = '';
    if (letterNorm) {
      const clause = authorColumnPrefixClause('a.sort_name', letterNorm);
      letterSql = `AND ${clause.sql}`;
      params.push(...clause.params);
    }
    const from = `
      FROM authors a
      JOIN book_authors ba ON ba.author_id = a.id
      JOIN active_books b ON b.id = ba.book_id
      WHERE ${langClause.where}
        ${letterSql}
        AND ${preferredAuthorRowSql('a')}
    `;
    const loadFallbackPage = (total) => {
      const flip = resolveTailFlip(offset, pageSize, total, true);
      if (flip.empty) return asyncMode ? Promise.resolve({ total, items: [] }) : { total, items: [] };
      const effectiveOrder = flip.reversed ? reverseOrderSql(orderBy) : orderBy;
      const raw = execAll(`
        SELECT a.name AS name,
               COALESCE(a.display_name, a.name) AS displayName,
               COALESCE(a.sort_name, LOWER(a.name)) AS sortKey,
               COUNT(DISTINCT b.id) AS bookCount
        ${from}
        GROUP BY a.id
        ORDER BY ${effectiveOrder}
        LIMIT ? OFFSET ?
      `, [...params, flip.limit, flip.offset]);
      const finish = (items) => {
        if (flip.reversed) items.reverse();
        return { total, items: withAuthorDisplayNames(items) };
      };
      return asyncMode ? raw.then(finish) : finish(raw);
    };
    const countRes = execGet(`SELECT COUNT(*) AS count FROM (SELECT a.id ${from} GROUP BY a.id)`, params);
    const onCount = (row) => loadFallbackPage(Number(row?.count) || 0);
    return asyncMode ? countRes.then(onCount) : onCount(countRes);
  }

  function withLangEntityCounts(result, langClause, spec) {
    if (!langClause || !result?.items) return result;
    const items = countLinkedBooksInLangs(result.items, langClause, spec);
    const total = Number(result.total) || 0;
    return {
      ...result,
      items,
      total: result.items.length >= total ? items.length : total
    };
  }

  function countLinkedBooksInLangs(items, langClause, { link, key, langs = null }) {
    if (!langClause || !items?.length) return items || [];
    const names = [...new Set(items.map((item) => item.name))];
    const parentTable = link === 'book_authors' ? 'authors' : link === 'book_series' ? 'series_catalog' : 'genres_catalog';
    const kind = link === 'book_authors' ? CATALOG_LANG_KIND.authors : link === 'book_series' ? CATALOG_LANG_KIND.series : CATALOG_LANG_KIND.genres;
    const countClause = langs && catalogLangCountsReady() ? languageFilterClause('c.lang', '', langs) : null;
    const counts = new Map();
    /* Early initial/token matches can contain thousands of names; chunk the IN list to stay below
       SQLite's variable limit (the old 1000-row page cap accidentally hid this). */
    const CHUNK = 400;
    for (let offset = 0; offset < names.length; offset += CHUNK) {
      const chunk = names.slice(offset, offset + CHUNK);
      const marks = chunk.map(() => '?').join(',');
      const rows = countClause ? db.prepare(`
        SELECT parent.name AS name, SUM(c.book_count) AS bookCount
        FROM ${parentTable} parent
        JOIN catalog_lang_counts c ON c.kind = ${Number(kind)} AND c.id = parent.id
        WHERE parent.name IN (${marks})
          AND ${countClause.where}
        GROUP BY parent.name
      `).all(...chunk, ...countClause.params) : db.prepare(`
        SELECT parent.name AS name, COUNT(DISTINCT b.id) AS bookCount
        FROM ${parentTable} parent
        JOIN ${link} link_row ON link_row.${key} = parent.id
        JOIN active_books b ON b.id = link_row.book_id
        WHERE parent.name IN (${marks})
          AND ${langClause.where}
        GROUP BY parent.name
      `).all(...chunk, ...langClause.params);
      for (const row of rows) counts.set(row.name, Number(row.bookCount) || 0);
    }
    return items
      .map((item) => ({ ...item, bookCount: counts.get(item.name) || 0 }))
      .filter((item) => item.bookCount > 0);
  }

  function listAuthorsPlain({ page = 1, pageSize = 50, sort = 'name', order = '', letterNorm = '', langClause = null, langs = null, asyncMode = false }) {
    const offset = Math.max(0, (page - 1) * pageSize);
    if (langClause) {
      return listAuthorsForLangs({ page, pageSize, sort, order, letterNorm, langClause, langs, asyncMode });
    }
    const useDenorm = authorsAliasCountsReady();
    const orderBy = useDenorm
      ? (sort === 'name'
        ? applyOrder('a.sort_name ASC, a.id ASC', order)
        : applyOrder('a.alias_book_count DESC, a.sort_name ASC, a.id ASC', order))
      : (sort === 'name'
        ? applyOrder('COALESCE(a.sort_name, LOWER(a.name)) ASC, a.id ASC', order)
        : applyOrder('bookCount DESC, COALESCE(a.sort_name, LOWER(a.name)) ASC, a.id ASC', order));
    const whereParts = useDenorm
      ? ['a.is_preferred = 1', 'a.alias_book_count > 0']
      : ['a.book_count > 0', preferredAuthorRowSql('a')];
    const whereParams = [];
    if (letterNorm) {
      const clause = authorColumnPrefixClause('a.sort_name', letterNorm);
      whereParts.push(clause.sql);
      whereParams.push(...clause.params);
    }
    const whereClause = `WHERE ${whereParts.join(' AND ')}`;
    /* total не зависит от страницы/сортировки — не сканировать 180k авторов на каждую страницу. */
    const memoKey = `${useDenorm ? 'd:' : 'f:'}${letterNorm}`;
    const countExpr = useDenorm ? 'a.alias_book_count' : authorAliasBookCountSql('a');
    const selectCols = `
      a.name AS name,
      COALESCE(a.display_name, a.name) AS displayName,
      COALESCE(a.sort_name, LOWER(a.name)) AS sortKey,
      ${countExpr} AS bookCount
    `;
    const loadPage = (total) => {
      const raw = readPagedCatalogList({
        fromSql: 'FROM authors a',
        selectCols,
        whereParts,
        whereParams,
        orderBy,
        pageSize,
        offset,
        total,
        anchorPrefix: `authors:${useDenorm ? 'd' : 'f'}`,
        allowAnchors: useDenorm || sort === 'name',
        asyncMode
      });
      const finish = (items) => ({ total, items: withAuthorDisplayNames(items) });
      return asyncMode ? raw.then(finish) : finish(raw);
    };
    const memo = getAuthorsTotalMemo(memoKey);
    if (memo) return loadPage(memo.total);
    const countSql = `SELECT COUNT(*) AS count FROM authors a ${whereClause}`;
    const epoch = listEpoch;
    const onCount = (row) => {
      const total = Number(row?.count) || 0;
      if (epoch === listEpoch) setAuthorsTotalMemo(memoKey, total);
      return loadPage(total);
    };
    if (asyncMode) {
      return queryAsync(countSql, whereParams, { mode: 'get', lane: 'heavy', requestBound: true }).then(onCount);
    }
    return onCount(db.prepare(countSql).get(...whereParams));
  }

  function listAuthors({ page = 1, pageSize = 50, query = '', sort = 'name', order = '', startsWith = false, letter = '', skipTotal = false, langs = null, overview = false }) {
    const offset = (page - 1) * pageSize;
    const parsed = parseSearchOperator(query);
    const needleKey = createSortKey(parsed.value || query);
    const needleTokens = needleKey.split(/\s+/).filter(Boolean);
    const letterNorm = String(letter || '').trim().toLowerCase();
    const langClause = languageFilterClause('b.lang', '', langs);

    if (parsed.operator !== '=') {
      const initialPattern = parseAuthorInitialPattern(parsed.value || query);
      if (initialPattern) {
        let matches = collapsePreferredAuthorRows(findAuthorsMatchingInitialPattern(initialPattern));
        if (langClause) matches = countLinkedBooksInLangs(matches, langClause, { link: 'book_authors', key: 'author_id', langs });
        return paginateAuthorSearchMatches(matches, { offset, pageSize, sort, order, letterNorm, scoreKey: 'initialScore' });
      }

      /* Typeahead must not COUNT or ORDER BY a correlated book-count sum:
         a 2–3 letter prefix walks tens of thousands of authors and blocks the loop. */
      if (skipTotal && parsed.operator !== '*') {
        return withLangEntityCounts(suggestAuthorPage(needleKey, pageSize), langClause, { link: 'book_authors', key: 'author_id', langs });
      }

      const subsetMatches = findAuthorsMatchingTokenSubset(parsed.value || query);
      /* Пустой ответ словаря — это ноль совпадений. Нельзя падать в LIKE '%слово%':
         на промахе он снова читает всех авторов (сотни миллисекунд на большой библиотеке). */
      const tokenLookup = catalogNameTokensReady()
        && authorQueryTokensForSubset(parsed.value || query).length >= 2;
      if (subsetMatches.length || tokenLookup) {
        let matches = collapsePreferredAuthorRows(subsetMatches);
        if (langClause) matches = countLinkedBooksInLangs(matches, langClause, { link: 'book_authors', key: 'author_id', langs });
        return paginateAuthorSearchMatches(matches, { offset, pageSize, sort, order, letterNorm, scoreKey: 'subsetScore' });
      }
    }

    if (!needleTokens.length) {
      return listAuthorsPlain({ page, pageSize, sort, order, letterNorm, langClause, langs, asyncMode: false });
    }

    const surnameExpr = `SUBSTR(COALESCE(a.sort_name, ''), 1, INSTR(COALESCE(a.sort_name, '') || ' ', ' ') - 1)`;
    const whereParams = [];
    const rankCases = [];
    const rankParams = [];
    let whereSQL;
    /** Indexed surname prefix already counted; skip the second full COUNT. */
    let knownTotal = null;

    const countAuthorMatches = (sql, params) => Number(db.prepare(`
      SELECT COUNT(*) AS count FROM authors a
      WHERE (${sql}) AND a.book_count > 0 AND ${preferredAuthorRowSql('a')}
    `).get(...params).count) || 0;

    if (needleTokens.length === 1) {
      const word = needleTokens[0];
      if (parsed.operator === '=') {
        whereSQL = `COALESCE(a.search_name, '') = ?`;
        whereParams.push(word);
      } else if (parsed.operator === '*') {
        whereSQL = `COALESCE(a.search_name, '') LIKE ?`;
        whereParams.push(`%${word}%`);
      } else {
        /* Фамилия — префикс sort_name. Диапазон >= / < берёт idx_authors_sort_name.
           LIKE '%фамилия%' с параметром индекс не использует и читает всех авторов дважды. */
        const sortPrefix = authorColumnPrefixClause('a.sort_name', word);
        whereSQL = sortPrefix.sql;
        whereParams.push(...sortPrefix.params);
        const sortTotal = countAuthorMatches(whereSQL, whereParams);
        if (sortTotal > 0) {
          knownTotal = sortTotal;
        } else {
          const searchPrefix = authorColumnPrefixClause('a.search_name', word);
          const searchTotal = countAuthorMatches(searchPrefix.sql, searchPrefix.params);
          if (searchTotal > 0) {
            whereSQL = searchPrefix.sql;
            whereParams.length = 0;
            whereParams.push(...searchPrefix.params);
            knownTotal = searchTotal;
          } else {
            whereSQL = `COALESCE(a.search_name, '') LIKE ?`;
            whereParams.length = 0;
            whereParams.push(`%${word}%`);
          }
        }
      }

      rankCases.push(`WHEN ${surnameExpr} = ? THEN 0`);
      rankParams.push(word);
      rankCases.push(`WHEN COALESCE(a.search_name, '') = ? THEN 0`);
      rankParams.push(word);
      if (parsed.operator !== '=') {
        rankCases.push(`WHEN ${surnameExpr} LIKE ? THEN 1`);
        rankParams.push(`${word}%`);
      }
    } else {
      if (parsed.operator === '=') {
        whereSQL = `COALESCE(a.search_name, '') = ?`;
        whereParams.push(needleKey);
      } else {
        const clauses = needleTokens.map(() => `(' ' || COALESCE(a.search_name, '') || ' ') LIKE ?`);
        whereSQL = clauses.join(' AND ');
        for (const token of needleTokens) {
          whereParams.push(`% ${token}%`);
        }
      }

      rankCases.push(`WHEN COALESCE(a.sort_name, '') = ? THEN 0`);
      rankParams.push(needleKey);
      const reversedKey = [...needleTokens].reverse().join(' ');
      rankCases.push(`WHEN COALESCE(a.sort_name, '') = ? THEN 0`);
      rankParams.push(reversedKey);
    }

    const rankSQL = rankCases.length
      ? `CASE ${rankCases.join(' ')} ELSE 3 END`
      : '3';

    const orderBy = sort === 'name'
      ? applyOrder(`${rankSQL} ASC, COALESCE(a.sort_name, LOWER(a.name)) ASC`, order)
      : applyOrder(`bookCount DESC, ${rankSQL} ASC, COALESCE(a.sort_name, LOWER(a.name)) ASC`, order);

    const authorLangSql = langClause
      ? `AND EXISTS (SELECT 1 FROM book_authors ba_lang JOIN active_books bl ON bl.id = ba_lang.book_id
           WHERE ba_lang.author_id = a.id AND ${langClause.where.replace(/\bb\.lang\b/g, 'bl.lang')})`
      : '';
    const whereParamsWithLang = langClause ? [...whereParams, ...langClause.params] : whereParams;
    const items = db.prepare(`
      SELECT a.name AS name,
             COALESCE(a.display_name, a.name) AS displayName,
             COALESCE(a.sort_name, LOWER(a.name)) AS sortKey,
             ${authorAliasBookCountSql('a')} AS bookCount
      FROM authors a
      WHERE (${whereSQL}) AND a.book_count > 0 AND ${preferredAuthorRowSql('a')} ${authorLangSql}
      ORDER BY ${orderBy}
      LIMIT ? OFFSET ?
    `).all(...whereParamsWithLang, ...rankParams, overview ? 1 : pageSize, overview ? 0 : offset);

    const namedItems = countLinkedBooksInLangs(withAuthorDisplayNames(items), langClause, { link: 'book_authors', key: 'author_id', langs });
    if (skipTotal) return { total: offset + namedItems.length, items: namedItems };

    let total = langClause
      ? db.prepare(`
        SELECT COUNT(*) AS count FROM authors a
        WHERE (${whereSQL}) AND a.book_count > 0 AND ${preferredAuthorRowSql('a')} ${authorLangSql}
      `).get(...whereParamsWithLang).count
      : (knownTotal != null
        ? knownTotal
        : db.prepare(`
          SELECT COUNT(*) AS count FROM authors a
          WHERE (${whereSQL}) AND a.book_count > 0 AND ${preferredAuthorRowSql('a')}
        `).get(...whereParams).count);

    return { total, items: namedItems };
  }

  /**
   * Список серий: поиск по названию серии; опционально «автор + серия».
   * @param {Object} opts
   * @param {boolean} [opts.nameOnly=false]
   *   Когда true — только название серии (без смешанного «автор + серия»).
   *   Для OPDS «поиск по сериям».
   */
  /** Series whose search_name words start with every query token. */
  function seriesNameTokenSearch(tokens) {
    const ordered = tokensLongestFirst(tokens);
    const head = authorColumnPrefixClause('t.token', ordered[0]);
    const params = [...head.params];
    const rest = [];
    for (let i = 1; i < ordered.length; i += 1) {
      const clause = authorColumnPrefixClause(`t${i}.token`, ordered[i]);
      rest.push(`EXISTS (
        SELECT 1 FROM series_name_tokens t${i}
        WHERE t${i}.series_id = t.series_id AND ${clause.sql}
      )`);
      params.push(...clause.params);
    }
    return {
      where: `s.id IN (
        SELECT t.series_id FROM series_name_tokens t
        WHERE ${head.sql}${rest.length ? ` AND ${rest.join(' AND ')}` : ''}
      )`,
      params
    };
  }

  function listSeriesForLangs({ page, pageSize, sort, order, letterNorm, langClause, langs, asyncMode = false }) {
    const offset = Math.max(0, (page - 1) * pageSize);
    const orderBy = sort === 'name'
      ? applyOrder('COALESCE(s.sort_name, LOWER(s.name)) ASC, s.id ASC', order)
      : applyOrder('bookCount DESC, COALESCE(s.sort_name, LOWER(s.name)) ASC, s.id ASC', order);
    const execGet = (sql, params) => (
      asyncMode
        ? queryAsync(sql, params, { mode: 'get', lane: 'heavy', requestBound: true })
        : db.prepare(sql).get(...params)
    );
    const execAll = (sql, params) => (
      asyncMode
        ? queryAsync(sql, params, { lane: 'interactive', requestBound: true })
        : db.prepare(sql).all(...params)
    );
    const counts = langCountsSubquery(CATALOG_LANG_KIND.series, langs);
    if (counts) {
      const params = [...counts.params];
      let letterSql = '';
      if (letterNorm) {
        const clause = authorColumnPrefixClause('s.sort_name', letterNorm);
        letterSql = `WHERE ${clause.sql}`;
        params.push(...clause.params);
      }
      const from = `
        FROM ${counts.sql} t
        JOIN series_catalog s ON s.id = t.id
        ${letterSql}
      `;
      const memoKey = `langs:${counts.params.join(',')}|${letterNorm}`;
      const memo = getSeriesTotalMemo(memoKey);
      const loadPage = (total) => {
        const flip = resolveTailFlip(offset, pageSize, total, true);
        if (flip.empty) return asyncMode ? Promise.resolve({ total, items: [] }) : { total, items: [] };
        const effectiveOrder = flip.reversed ? reverseOrderSql(orderBy) : orderBy;
        const raw = execAll(`
          SELECT s.name AS name,
                 COALESCE(s.display_name, s.name) AS displayName,
                 COALESCE(s.sort_name, LOWER(s.name)) AS sortKey,
                 t.bookCount AS bookCount
          ${from}
          ORDER BY ${effectiveOrder}
          LIMIT ? OFFSET ?
        `, [...params, flip.limit, flip.offset]);
        const finish = (items) => {
          if (flip.reversed) items.reverse();
          return { total, items };
        };
        return asyncMode ? raw.then(finish) : finish(raw);
      };
      if (memo) return loadPage(memo.total);
      const countRes = execGet(`SELECT COUNT(*) AS count ${from}`, params);
      const epoch = listEpoch;
      const onCount = (row) => {
        const total = Number(row?.count) || 0;
        if (epoch === listEpoch) setSeriesTotalMemo(memoKey, total);
        return loadPage(total);
      };
      return asyncMode ? countRes.then(onCount) : onCount(countRes);
    }
    const params = [...langClause.params];
    let letterSql = '';
    if (letterNorm) {
      const clause = authorColumnPrefixClause('s.sort_name', letterNorm);
      letterSql = `AND ${clause.sql}`;
      params.push(...clause.params);
    }
    const from = `
      FROM series_catalog s
      JOIN book_series bs ON bs.series_id = s.id
      JOIN active_books b ON b.id = bs.book_id
      WHERE ${langClause.where}
        ${letterSql}
    `;
    const loadFallbackPage = (total) => {
      const flip = resolveTailFlip(offset, pageSize, total, true);
      if (flip.empty) return asyncMode ? Promise.resolve({ total, items: [] }) : { total, items: [] };
      const effectiveOrder = flip.reversed ? reverseOrderSql(orderBy) : orderBy;
      const raw = execAll(`
        SELECT s.name AS name,
               COALESCE(s.display_name, s.name) AS displayName,
               COALESCE(s.sort_name, LOWER(s.name)) AS sortKey,
               COUNT(DISTINCT b.id) AS bookCount
        ${from}
        GROUP BY s.id
        ORDER BY ${effectiveOrder}
        LIMIT ? OFFSET ?
      `, [...params, flip.limit, flip.offset]);
      const finish = (items) => {
        if (flip.reversed) items.reverse();
        return { total, items };
      };
      return asyncMode ? raw.then(finish) : finish(raw);
    };
    const countRes = execGet(`SELECT COUNT(*) AS count FROM (SELECT s.id ${from} GROUP BY s.id)`, params);
    const onCount = (row) => loadFallbackPage(Number(row?.count) || 0);
    return asyncMode ? countRes.then(onCount) : onCount(countRes);
  }

  function listSeriesPlain({ page = 1, pageSize = 50, sort = 'name', order = '', letterNorm = '', langClause = null, langs = null, asyncMode = false }) {
    const offset = Math.max(0, (page - 1) * pageSize);
    if (langClause) {
      return listSeriesForLangs({ page, pageSize, sort, order, letterNorm, langClause, langs, asyncMode });
    }
    const orderBy = sort === 'name'
      ? applyOrder('COALESCE(s.sort_name, LOWER(s.name)) ASC, s.id ASC', order)
      : applyOrder('s.book_count DESC, COALESCE(s.sort_name, LOWER(s.name)) ASC, s.id ASC', order);
    const whereParts = ['s.book_count > 0'];
    const whereParams = [];
    if (letterNorm) {
      const clause = authorColumnPrefixClause('s.sort_name', letterNorm);
      whereParts.push(clause.sql);
      whereParams.push(...clause.params);
    }
    const whereClause = `WHERE ${whereParts.join(' AND ')}`;
    const memoKey = `s:${letterNorm}`;
    const selectCols = `
      s.name AS name,
      COALESCE(s.display_name, s.name) AS displayName,
      COALESCE(s.sort_name, LOWER(s.name)) AS sortKey,
      s.book_count AS bookCount
    `;
    const loadPage = (total) => {
      const raw = readPagedCatalogList({
        fromSql: 'FROM series_catalog s',
        selectCols,
        whereParts,
        whereParams,
        orderBy,
        pageSize,
        offset,
        total,
        anchorPrefix: 'series',
        allowAnchors: true,
        asyncMode
      });
      const finish = (items) => ({ total, items });
      return asyncMode ? raw.then(finish) : finish(raw);
    };
    const memo = getSeriesTotalMemo(memoKey);
    if (memo) return loadPage(memo.total);
    const countSql = `SELECT COUNT(*) AS count FROM series_catalog s ${whereClause}`;
    const epoch = listEpoch;
    const onCount = (row) => {
      const total = Number(row?.count) || 0;
      if (epoch === listEpoch) setSeriesTotalMemo(memoKey, total);
      return loadPage(total);
    };
    if (asyncMode) {
      return queryAsync(countSql, whereParams, { mode: 'get', lane: 'heavy', requestBound: true }).then(onCount);
    }
    return onCount(db.prepare(countSql).get(...whereParams));
  }

  function listSeries({ page = 1, pageSize = 50, query = '', sort = 'name', order = '', letter = '', nameOnly = false, skipTotal = false, langs = null, overview = false } = {}) {
    const offset = (page - 1) * pageSize;
    const parsed = parseSearchOperator(query);
    const needleKey = createSortKey(parsed.value || query);
    const needleTokens = needleKey.split(/\s+/).filter(Boolean);
    const hasQuery = needleTokens.length > 0;
    const letterNorm = String(letter || '').trim().toLowerCase();
    const langClause = languageFilterClause('b.lang', '', langs);

    if (!hasQuery) {
      return listSeriesPlain({ page, pageSize, sort, order, letterNorm, langClause, langs, asyncMode: false });
    }

    if (skipTotal && parsed.operator !== '=' && parsed.operator !== '*') {
      const items = suggestRowsByNamePrefix('series_catalog', needleKey, pageSize);
      return withLangEntityCounts({ total: items.length, items }, langClause, { link: 'book_series', key: 'series_id', langs });
    }

    let nameSearch = null;
    let seriesKnownTotal = null;
    if (needleTokens.length === 1 && parsed.operator !== '=' && parsed.operator !== '*') {
      const word = needleTokens[0];
      const probeSeriesPrefix = (column) => {
        const clause = authorColumnPrefixClause(column, word);
        const total = Number(db.prepare(`
          SELECT COUNT(*) AS count
          FROM series_catalog s
          WHERE ${clause.sql} AND s.book_count > 0
        `).get(...clause.params).count) || 0;
        return total > 0 ? { clause, total } : null;
      };
      /* Одно слово — диапазон по idx_series_catalog_sort_name.
         LIKE '%слово%' индекс не берёт и на слабом CPU читает весь каталог серий. */
      const hit = probeSeriesPrefix('s.sort_name') || probeSeriesPrefix('s.search_name');
      if (hit) {
        nameSearch = { where: hit.clause.sql, params: hit.clause.params };
        seriesKnownTotal = hit.total;
      }
    }
    if (!nameSearch
      && needleTokens.length >= 2
      && parsed.operator !== '='
      && parsed.operator !== '*'
      && needleTokens.every((token) => token.length >= 3)
      && catalogNameTokensReady()
    ) {
      /* Слова серии целиком (префикс слова), а не LIKE '%слово%' по всему каталогу. */
      nameSearch = seriesNameTokenSearch(needleTokens);
    }
    const scanSeriesNames = !nameSearch && parsed.operator !== '=';
    if (!nameSearch) nameSearch = buildCatalogSearchSql('s.search_name', query);

    /*
     * Режим «Серии» ищет по названию серии. Дополнительно (если !nameOnly):
     * смешанный запрос «автор + название серии» / «серия + автор»
     * («ясинский ник»). Поиск «всех серий автора» по одной фамилии отключён —
     * для этого есть режим «Авторы».
     */
    let mixedWhere = null;
    let mixedWhereParams = [];
    const mixedSeriesKeys = [];
    if (!nameOnly && needleTokens.length >= 2) {
      const mixedParts = [];
      for (const split of resolveAuthorSeriesQuerySplits(needleTokens)) {
        const seriesNameSearch = buildCatalogSearchSql('s.search_name', split.seriesQuery);
        if (!seriesNameSearch || !split.authorNames.length) continue;
        const placeholders = split.authorNames.map(() => '?').join(', ');
        mixedParts.push(`((${seriesNameSearch.where}) AND EXISTS (
          SELECT 1 FROM book_series bs2
          JOIN active_books b2 ON b2.id = bs2.book_id
          JOIN book_authors ba2 ON ba2.book_id = b2.id
          JOIN authors a2 ON a2.id = ba2.author_id
          WHERE bs2.series_id = s.id AND a2.name IN (${placeholders})
        ))`);
        mixedWhereParams.push(...seriesNameSearch.params, ...split.authorNames);
        const seriesKey = createSortKey(split.seriesQuery);
        if (seriesKey && !mixedSeriesKeys.includes(seriesKey)) mixedSeriesKeys.push(seriesKey);
      }
      if (mixedParts.length) mixedWhere = mixedParts.join(' OR ');
    }

    const mainWhereParts = [];
    const mainWhereParams = [];
    if (mixedWhere) {
      mainWhereParts.push(mixedWhere);
      mainWhereParams.push(...mixedWhereParams);
    }
    if (nameSearch) {
      mainWhereParts.push(nameSearch.where);
      mainWhereParams.push(...nameSearch.params);
    }
    if (!mainWhereParts.length) return { total: 0, items: [] };
    const combinedWhere = mainWhereParts.map(p => `(${p})`).join(' OR ');
    const seriesLangSql = langClause
      ? `AND EXISTS (SELECT 1 FROM book_series bs_lang JOIN active_books bl ON bl.id = bs_lang.book_id
           WHERE bs_lang.series_id = s.id AND ${langClause.where.replace(/\bb\.lang\b/g, 'bl.lang')})`
      : '';
    const mainWhereParamsWithLang = langClause ? [...mainWhereParams, ...langClause.params] : mainWhereParams;

    const nameRankParts = [];
    const nameRankParams = [];
    if (mixedSeriesKeys.length) {
      for (const mixedSeriesKey of mixedSeriesKeys) {
        nameRankParts.push(`WHEN COALESCE(s.sort_name, '') = ? THEN 0`);
        nameRankParams.push(mixedSeriesKey);
        nameRankParts.push(`WHEN COALESCE(s.sort_name, '') LIKE ? THEN 1`);
        nameRankParams.push(`${mixedSeriesKey}%`);
      }
      if (nameSearch) {
        nameRankParts.push(`WHEN COALESCE(s.sort_name, '') = ? THEN 2`);
        nameRankParams.push(needleKey);
        nameRankParts.push(`WHEN COALESCE(s.sort_name, '') LIKE ? THEN 3`);
        nameRankParams.push(`${needleKey}%`);
      }
    } else if (nameSearch) {
      nameRankParts.push(`WHEN COALESCE(s.sort_name, '') = ? THEN 0`);
      nameRankParams.push(needleKey);
      nameRankParts.push(`WHEN COALESCE(s.sort_name, '') LIKE ? THEN 3`);
      nameRankParams.push(`${needleKey}%`);
    }

    let rankSQL;
    const allRankParams = [];
    if (nameRankParts.length) {
      rankSQL = `CASE ${nameRankParts.join(' ')} ELSE 20 END`;
      allRankParams.push(...nameRankParams);
    } else {
      rankSQL = '0';
    }

    const orderBy = sort === 'name'
      ? applyOrder(`${rankSQL} ASC, COALESCE(s.sort_name, LOWER(s.name)) ASC`, order)
      : applyOrder(`s.book_count DESC, ${rankSQL} ASC, COALESCE(s.sort_name, LOWER(s.name)) ASC`, order);

    // A substring has no usable name range. Walking the book_count index then
    // fetches almost every series in random disk order (40 s on a cold catalog).
    // Scan rows sequentially and sort only matches; keep prefix/token plans indexed.
    const seriesFrom = scanSeriesNames && !mixedWhere ? 'series_catalog s NOT INDEXED' : 'series_catalog s';
    const items = db.prepare(`
      SELECT s.name AS name,
             COALESCE(s.display_name, s.name) AS displayName,
             COALESCE(s.sort_name, LOWER(s.name)) AS sortKey,
             s.book_count AS bookCount
      FROM ${seriesFrom}
      WHERE (${combinedWhere}) AND s.book_count > 0 ${seriesLangSql}
      ORDER BY ${orderBy}
      LIMIT ? OFFSET ?
    `).all(...mainWhereParamsWithLang, ...allRankParams, overview ? 3 : pageSize, overview ? 0 : offset);

    const countedItems = countLinkedBooksInLangs(items, langClause, { link: 'book_series', key: 'series_id', langs });
    if (skipTotal) return { total: offset + countedItems.length, items: countedItems };

    let total = langClause
      ? db.prepare(`
        SELECT COUNT(*) AS count FROM ${seriesFrom}
        WHERE (${combinedWhere}) AND s.book_count > 0 ${seriesLangSql}
      `).get(...mainWhereParamsWithLang).count
      : (seriesKnownTotal != null
        ? seriesKnownTotal
        : db.prepare(`
          SELECT COUNT(*) AS count FROM ${seriesFrom}
          WHERE (${combinedWhere}) AND s.book_count > 0
        `).get(...mainWhereParams).count);

    return { total, items: countedItems };
  }

  function getExcludedGenreSet() {
    const raw = getSetting('excluded_genres');
    return new Set(raw ? raw.split(',').map(s => s.trim()).filter(Boolean) : []);
  }

  let _stmtGenresGroupedCount = null;
  let _stmtGenresGroupedName = null;
  function listGenresGrouped({ sort = 'count' } = {}) {
    const excludedSet = getExcludedGenreSet();
    let rows;
    if (sort === 'name') {
      _stmtGenresGroupedName ??= db.prepare(`
        SELECT g.name, COALESCE(g.display_name, g.name) AS displayName,
               g.book_count AS bookCount
        FROM genres_catalog g
        WHERE g.book_count > 0
        ORDER BY COALESCE(g.sort_name, LOWER(g.name)) ASC
      `);
      rows = _stmtGenresGroupedName.all();
    } else {
      _stmtGenresGroupedCount ??= db.prepare(`
        SELECT g.name, COALESCE(g.display_name, g.name) AS displayName,
               g.book_count AS bookCount
        FROM genres_catalog g
        WHERE g.book_count > 0
        ORDER BY g.book_count DESC
      `);
      rows = _stmtGenresGroupedCount.all();
    }
    return withGenreNameEn(excludedSet.size ? rows.filter(g => !excludedSet.has(g.name)) : rows);
  }

  function listGenresForLangs({ page, pageSize, sort, order, letterNorm, query, langClause, langs }) {
    const offset = Math.max(0, (page - 1) * pageSize);
    const excluded = [...getExcludedGenreSet()];
    const counts = langCountsSubquery(CATALOG_LANG_KIND.genres, langs);
    const params = counts ? [...counts.params] : [...langClause.params];
    const where = ['1 = 1'];
    if (excluded.length) {
      where.push(`g.name NOT IN (${excluded.map(() => '?').join(',')})`);
      params.push(...excluded);
    }
    const searchSql = buildCatalogSearchSql('g.search_name', query);
    if (searchSql) {
      where.push(searchSql.where);
      params.push(...searchSql.params);
    }
    if (letterNorm) {
      where.push('COALESCE(g.sort_name, LOWER(g.name)) LIKE ?');
      params.push(`${letterNorm}%`);
    }
    const orderBy = sort === 'name'
      ? applyOrder('COALESCE(g.sort_name, LOWER(g.name)) ASC', order)
      : applyOrder('bookCount DESC, COALESCE(g.sort_name, LOWER(g.name)) ASC', order);
    if (counts) {
      const from = `
        FROM ${counts.sql} t
        JOIN genres_catalog g ON g.id = t.id
        WHERE ${where.join(' AND ')}
      `;
      const total = Number(db.prepare(`SELECT COUNT(*) AS count ${from}`).get(...params).count) || 0;
      const items = db.prepare(`
        SELECT g.name AS name,
               COALESCE(g.display_name, g.name) AS displayName,
               COALESCE(g.sort_name, LOWER(g.name)) AS sortKey,
               t.bookCount AS bookCount
        ${from}
        ORDER BY ${orderBy}
        LIMIT ? OFFSET ?
      `).all(...params, pageSize, offset);
      return { total, items: withGenreNameEn(items) };
    }
    const from = `
      FROM genres_catalog g
      JOIN book_genres bg ON bg.genre_id = g.id
      JOIN active_books b ON b.id = bg.book_id
      WHERE ${langClause.where}
        AND ${where.join(' AND ')}
    `;
    const total = Number(db.prepare(`
      SELECT COUNT(*) AS count FROM (SELECT g.id ${from} GROUP BY g.id)
    `).get(...params).count) || 0;
    const items = db.prepare(`
      SELECT g.name AS name,
             COALESCE(g.display_name, g.name) AS displayName,
             COALESCE(g.sort_name, LOWER(g.name)) AS sortKey,
             COUNT(DISTINCT b.id) AS bookCount
      ${from}
      GROUP BY g.id
      ORDER BY ${orderBy}
      LIMIT ? OFFSET ?
    `).all(...params, pageSize, offset);
    return { total, items: withGenreNameEn(items) };
  }

  function listGenres({ page = 1, pageSize = 50, query = '', sort = 'name', order = '', letter = '', langs = null }) {
    const offset = (page - 1) * pageSize;
    const searchSql = buildCatalogSearchSql('g.search_name', query);
    const letterNorm = String(letter || '').trim().toLowerCase();
    const langClause = languageFilterClause('b.lang', '', langs);
    if (langClause) {
      return listGenresForLangs({ page, pageSize, sort, order, letterNorm, query, langClause, langs });
    }
    const orderBy = sort === 'name'
      ? applyOrder('COALESCE(g.sort_name, LOWER(g.name)) ASC', order)
      : applyOrder('g.book_count DESC, COALESCE(g.sort_name, LOWER(g.name)) ASC', order);

    const excludedSet = getExcludedGenreSet();
    const excludedArr = [...excludedSet];
    const whereParts = ['g.book_count > 0'];
    const whereParams = [];
    if (excludedArr.length) {
      whereParts.push(`g.name NOT IN (${excludedArr.map(() => '?').join(',')})`);
      whereParams.push(...excludedArr);
    }
    if (searchSql) { whereParts.push(searchSql.where); whereParams.push(...searchSql.params); }
    if (letterNorm) { whereParts.push('COALESCE(g.sort_name, LOWER(g.name)) LIKE ?'); whereParams.push(`${letterNorm}%`); }
    const fullWhereClause = `WHERE ${whereParts.join(' AND ')}`;

    const total = db.prepare(`
      SELECT COUNT(*) AS count FROM genres_catalog g
      ${fullWhereClause}
    `).get(...whereParams).count;

    const items = db.prepare(`
      SELECT g.name AS name,
             COALESCE(g.display_name, g.name) AS displayName,
             COALESCE(g.sort_name, LOWER(g.name)) AS sortKey,
             g.book_count AS bookCount
      FROM genres_catalog g
      ${fullWhereClause}
      ORDER BY ${orderBy}
      LIMIT ? OFFSET ?
    `).all(...whereParams, pageSize, offset);

    return { total, items: withGenreNameEn(items) };
  }

  /**
   * listGenres in the UI language. English: names from GENRE_LABELS_EN (displayName = displayNameEn),
   * letter filter and name order by them — the whole (small, a few hundred rows) list is sorted in JS,
   * because genres_catalog.sort_name is the Russian name.
   */
  const GENRE_NAME_COLLATOR_EN = new Intl.Collator('en', { sensitivity: 'base' });
  function listGenresForLocale(opts = {}, locale = getLocale()) {
    if (locale !== 'en') return listGenres(opts);
    const { page = 1, pageSize = 50, sort = 'name', order = '', letter = '' } = opts;
    let items = listGenres({ ...opts, page: 1, pageSize: 100000, letter: '' }).items
      .map((g) => ({ ...g, displayName: g.displayNameEn || g.displayName }));
    const letterNorm = String(letter || '').trim().toLowerCase();
    if (letterNorm) items = items.filter((g) => String(g.displayName || '').toLowerCase().startsWith(letterNorm));
    if (sort === 'name') {
      items.sort((a, b) => GENRE_NAME_COLLATOR_EN.compare(a.displayName || a.name, b.displayName || b.name));
      if (order === 'desc') items.reverse();
    }
    const start = Math.max(0, (page - 1) * pageSize);
    return { total: items.length, items: items.slice(start, start + pageSize) };
  }

  /**
   * Authors that have at least one book in the given genre, paginated.
   * Used by /facet/genres/:value?view=authors so big genres don't dump 27k books in one flat list.
   */
  /**
   * Authors / series with books in one genre, run on the query worker (the GROUP BY over a big genre took seconds
   * on the event loop). Same SQL and answer as `listAuthorsByGenre` / `listSeriesByGenre`.
   */
  async function listEntitiesByGenreAsync(kind, { genre, page = 1, pageSize = 50, sort = 'name', order = '', langs = null }) {
    const value = String(genre || '').trim();
    if (!value) return { total: 0, items: [] };
    const offset = (page - 1) * pageSize;
    const langClause = languageFilterClause('b.lang', '', langs);
    const langSql = langClause ? `AND ${langClause.where}` : '';
    const langParams = langClause ? langClause.params : [];
    const isSeries = kind === 'series';
    const alias = isSeries ? 's' : 'a';
    const link = isSeries ? 'book_series bs' : 'book_authors ba';
    const linkCond = isSeries ? 'bs.book_id = b.id' : 'ba.book_id = b.id';
    const entity = isSeries ? 'series_catalog s ON s.id = bs.series_id' : 'authors a ON a.id = ba.author_id';
    const orderBy = sort === 'name'
      ? applyOrder(`COALESCE(${alias}.sort_name, LOWER(${alias}.name)) ASC`, order)
      : applyOrder(`bookCount DESC, COALESCE(${alias}.sort_name, LOWER(${alias}.name)) ASC`, order);
    const from = `
      FROM book_genres bg
      JOIN genres_catalog g ON g.id = bg.genre_id
      JOIN active_books b ON b.id = bg.book_id
      JOIN ${link} ON ${linkCond}
      JOIN ${entity}
      WHERE g.name = ? ${langSql}`;
    const [totalRow, items] = await Promise.all([
      queryAsync(`SELECT COUNT(DISTINCT ${alias}.id) AS count ${from}`, [value, ...langParams], { mode: 'get', lane: 'heavy', requestBound: true }),
      queryAsync(`
        SELECT ${alias}.name AS name, COALESCE(${alias}.display_name, ${alias}.name) AS displayName, COUNT(DISTINCT b.id) AS bookCount
        ${from}
        GROUP BY ${alias}.id, ${alias}.name, ${alias}.display_name, ${alias}.sort_name
        ORDER BY ${orderBy}
        LIMIT ? OFFSET ?`, [value, ...langParams, pageSize, offset], { lane: 'heavy', requestBound: true })
    ]);
    return { total: Number(totalRow?.count) || 0, items };
  }

  function listAuthorsByGenre({ genre, page = 1, pageSize = 50, sort = 'name', order = '', langs = null }) {
    const value = String(genre || '').trim();
    if (!value) return { total: 0, items: [] };
    const offset = (page - 1) * pageSize;
    const langClause = languageFilterClause('b.lang', '', langs);
    const langSql = langClause ? `AND ${langClause.where}` : '';
    const langParams = langClause ? langClause.params : [];
    const orderBy = sort === 'name'
      ? applyOrder('COALESCE(a.sort_name, LOWER(a.name)) ASC', order)
      : applyOrder('bookCount DESC, COALESCE(a.sort_name, LOWER(a.name)) ASC', order);

    const total = db.prepare(`
      SELECT COUNT(DISTINCT a.id) AS count
      FROM book_genres bg
      JOIN genres_catalog g ON g.id = bg.genre_id
      JOIN active_books b ON b.id = bg.book_id
      JOIN book_authors ba ON ba.book_id = b.id
      JOIN authors a ON a.id = ba.author_id
      WHERE g.name = ? ${langSql}
    `).get(value, ...langParams).count;

    const items = db.prepare(`
      SELECT a.name AS name,
             COALESCE(a.display_name, a.name) AS displayName,
             COUNT(DISTINCT b.id) AS bookCount
      FROM book_genres bg
      JOIN genres_catalog g ON g.id = bg.genre_id
      JOIN active_books b ON b.id = bg.book_id
      JOIN book_authors ba ON ba.book_id = b.id
      JOIN authors a ON a.id = ba.author_id
      WHERE g.name = ? ${langSql}
      GROUP BY a.id, a.name, a.display_name, a.sort_name
      ORDER BY ${orderBy}
      LIMIT ? OFFSET ?
    `).all(value, ...langParams, pageSize, offset);

    return { total, items };
  }

  /**
   * Series that have at least one book in the given genre, paginated.
   * Used by /facet/genres/:value?view=series.
   */
  function listSeriesByGenre({ genre, page = 1, pageSize = 50, sort = 'name', order = '', langs = null }) {
    const value = String(genre || '').trim();
    if (!value) return { total: 0, items: [] };
    const offset = (page - 1) * pageSize;
    const langClause = languageFilterClause('b.lang', '', langs);
    const langSql = langClause ? `AND ${langClause.where}` : '';
    const langParams = langClause ? langClause.params : [];
    const orderBy = sort === 'name'
      ? applyOrder('COALESCE(s.sort_name, LOWER(s.name)) ASC', order)
      : applyOrder('bookCount DESC, COALESCE(s.sort_name, LOWER(s.name)) ASC', order);

    const total = db.prepare(`
      SELECT COUNT(DISTINCT s.id) AS count
      FROM book_genres bg
      JOIN genres_catalog g ON g.id = bg.genre_id
      JOIN active_books b ON b.id = bg.book_id
      JOIN book_series bs ON bs.book_id = b.id
      JOIN series_catalog s ON s.id = bs.series_id
      WHERE g.name = ? ${langSql}
    `).get(value, ...langParams).count;

    const items = db.prepare(`
      SELECT s.name AS name,
             COALESCE(s.display_name, s.name) AS displayName,
             COUNT(DISTINCT b.id) AS bookCount
      FROM book_genres bg
      JOIN genres_catalog g ON g.id = bg.genre_id
      JOIN active_books b ON b.id = bg.book_id
      JOIN book_series bs ON bs.book_id = b.id
      JOIN series_catalog s ON s.id = bs.series_id
      WHERE g.name = ? ${langSql}
      GROUP BY s.id, s.name, s.display_name, s.sort_name
      ORDER BY ${orderBy}
      LIMIT ? OFFSET ?
    `).all(value, ...langParams, pageSize, offset);

    return { total, items };
  }

  /**
   * Authors that have at least one book in the given language, paginated.
   */
  /**
   * Entities (authors = kind 1, series = kind 2) with books in one language, from the per-language counters
   * (catalog_lang_counts) — the GROUP BY over every visible book of that language took 6 s for `ru`.
   * Null when the counters are not built yet.
   */
  function languageEntityQueries(kind, { lang, page, pageSize, sort, order }) {
    const table = kind === 1 ? 'authors' : 'series_catalog';
    const alias = kind === 1 ? 'a' : 's';
    const offset = (page - 1) * pageSize;
    const orderBy = sort === 'name'
      ? applyOrder(`COALESCE(${alias}.sort_name, LOWER(${alias}.name)) ASC`, order)
      : applyOrder(`bookCount DESC, COALESCE(${alias}.sort_name, LOWER(${alias}.name)) ASC`, order);
    if (lang === 'unknown') {
      return {
        totalSql: `
          SELECT COUNT(*) AS count FROM (
            SELECT c.id FROM catalog_lang_counts c
            WHERE c.kind = ${Number(kind)} AND c.lang IN ('', 'unknown')
            GROUP BY c.id HAVING SUM(c.book_count) > 0
          )`,
        totalParams: [],
        itemsSql: `
          SELECT ${alias}.name AS name, COALESCE(${alias}.display_name, ${alias}.name) AS displayName, SUM(c.book_count) AS bookCount
          FROM catalog_lang_counts c
          JOIN ${table} ${alias} ON ${alias}.id = c.id
          WHERE c.kind = ${Number(kind)} AND c.lang IN ('', 'unknown')
          GROUP BY ${alias}.id, ${alias}.name, ${alias}.display_name, ${alias}.sort_name
          HAVING SUM(c.book_count) > 0
          ORDER BY ${orderBy}
          LIMIT ? OFFSET ?`,
        itemsParams: [pageSize, offset]
      };
    }
    return {
      totalSql: `
        SELECT COUNT(*) AS count
        FROM catalog_lang_counts c
        WHERE c.kind = ${Number(kind)} AND c.lang = ? AND c.book_count > 0`,
      totalParams: [lang],
      itemsSql: `
        SELECT ${alias}.name AS name, COALESCE(${alias}.display_name, ${alias}.name) AS displayName, c.book_count AS bookCount
        FROM catalog_lang_counts c
        JOIN ${table} ${alias} ON ${alias}.id = c.id
        WHERE c.kind = ${Number(kind)} AND c.lang = ? AND c.book_count > 0
        ORDER BY ${orderBy}
        LIMIT ? OFFSET ?`,
      itemsParams: [lang, pageSize, offset]
    };
  }

  function listEntitiesByLanguageFromCounters(kind, opts) {
    if (!catalogLangCountsReady()) return null;
    const q = languageEntityQueries(kind, opts);
    return {
      total: db.prepare(q.totalSql).get(...q.totalParams).count,
      items: db.prepare(q.itemsSql).all(...q.itemsParams)
    };
  }

  /** The same answer on the query worker (165k author rows for `ru`: 0.3–0.4 s on the main thread). */
  async function listEntitiesByLanguageAsync(kind, { lang, page = 1, pageSize = 50, sort = 'name', order = '', langs = null }) {
    const sync = () => (kind === 'series'
      ? listSeriesByLanguage({ lang, page, pageSize, sort, order, langs })
      : listAuthorsByLanguage({ lang, page, pageSize, sort, order, langs }));
    const value = String(lang || '').trim();
    if (!value) return { total: 0, items: [] };
    const pref = languageFilterClause('b.lang', '', langs);
    if (pref && (pref.where === '0' || !pref.params.includes(value.toLowerCase()))) return { total: 0, items: [] };
    if (!catalogLangCountsReady()) return sync();
    const q = languageEntityQueries(kind === 'series' ? 2 : 1, { lang: value, page, pageSize, sort, order });
    const [totalRow, items] = await Promise.all([
      queryAsync(q.totalSql, q.totalParams, { mode: 'get', lane: 'heavy', requestBound: true }),
      queryAsync(q.itemsSql, q.itemsParams, { lane: 'heavy', requestBound: true })
    ]);
    return { total: Number(totalRow?.count) || 0, items };
  }

  function listAuthorsByLanguage({ lang, page = 1, pageSize = 50, sort = 'name', order = '', langs = null }) {
    const value = String(lang || '').trim();
    if (!value) return { total: 0, items: [] };
    const pref = languageFilterClause('b.lang', '', langs);
    if (pref && (pref.where === '0' || !pref.params.includes(value.toLowerCase()))) return { total: 0, items: [] };
    const fast = listEntitiesByLanguageFromCounters(1, { lang: value, page, pageSize, sort, order });
    if (fast) return fast;
    const offset = (page - 1) * pageSize;
    const orderBy = sort === 'name'
      ? applyOrder('COALESCE(a.sort_name, LOWER(a.name)) ASC', order)
      : applyOrder('bookCount DESC, COALESCE(a.sort_name, LOWER(a.name)) ASC', order);

    const total = db.prepare(`
      SELECT COUNT(DISTINCT a.id) AS count
      FROM active_books b
      JOIN book_authors ba ON ba.book_id = b.id
      JOIN authors a ON a.id = ba.author_id
      WHERE COALESCE(NULLIF(b.lang, ''), 'unknown') = ?
    `).get(value).count;

    const items = db.prepare(`
      SELECT a.name AS name,
             COALESCE(a.display_name, a.name) AS displayName,
             COUNT(DISTINCT b.id) AS bookCount
      FROM active_books b
      JOIN book_authors ba ON ba.book_id = b.id
      JOIN authors a ON a.id = ba.author_id
      WHERE COALESCE(NULLIF(b.lang, ''), 'unknown') = ?
      GROUP BY a.id, a.name, a.display_name, a.sort_name
      ORDER BY ${orderBy}
      LIMIT ? OFFSET ?
    `).all(value, pageSize, offset);

    return { total, items };
  }

  /**
   * Series that have at least one book in the given language, paginated.
   */
  function listSeriesByLanguage({ lang, page = 1, pageSize = 50, sort = 'name', order = '', langs = null }) {
    const value = String(lang || '').trim();
    if (!value) return { total: 0, items: [] };
    const pref = languageFilterClause('b.lang', '', langs);
    if (pref && (pref.where === '0' || !pref.params.includes(value.toLowerCase()))) return { total: 0, items: [] };
    const fast = listEntitiesByLanguageFromCounters(2, { lang: value, page, pageSize, sort, order });
    if (fast) return fast;
    const offset = (page - 1) * pageSize;
    const orderBy = sort === 'name'
      ? applyOrder('COALESCE(s.sort_name, LOWER(s.name)) ASC', order)
      : applyOrder('bookCount DESC, COALESCE(s.sort_name, LOWER(s.name)) ASC', order);

    const total = db.prepare(`
      SELECT COUNT(DISTINCT s.id) AS count
      FROM active_books b
      JOIN book_series bs ON bs.book_id = b.id
      JOIN series_catalog s ON s.id = bs.series_id
      WHERE COALESCE(NULLIF(b.lang, ''), 'unknown') = ?
    `).get(value).count;

    const items = db.prepare(`
      SELECT s.name AS name,
             COALESCE(s.display_name, s.name) AS displayName,
             COUNT(DISTINCT b.id) AS bookCount
      FROM active_books b
      JOIN book_series bs ON bs.book_id = b.id
      JOIN series_catalog s ON s.id = bs.series_id
      WHERE COALESCE(NULLIF(b.lang, ''), 'unknown') = ?
      GROUP BY s.id, s.name, s.display_name, s.sort_name
      ORDER BY ${orderBy}
      LIMIT ? OFFSET ?
    `).all(value, pageSize, offset);

    return { total, items };
  }

  /** Books-per-language counters (catalog_lang_counts kind 0, filled by the counts worker); false until they exist. */
  let _languageTotalsReadyAt = 0;
  let _languageTotalsReady = false;
  function languageTotalsReady() {
    if (_languageTotalsReady) return catalogLangCountsReady();
    if (Date.now() - _languageTotalsReadyAt < 30_000) return false;
    _languageTotalsReadyAt = Date.now();
    try {
      _languageTotalsReady = catalogLangCountsReady()
        && Boolean(db.prepare('SELECT 1 FROM catalog_lang_counts WHERE kind = 0 LIMIT 1').get());
    } catch {
      _languageTotalsReady = false;
    }
    return _languageTotalsReady;
  }

  /** Boot: databases built before the language totals or author alias counters existed get them from one background refresh. */
  function ensureLanguageTotals() {
    try {
      const needsLangTotals = catalogLangCountsReady() && !languageTotalsReady();
      const needsAuthorAliases = catalogLangCountsReady() && !authorsAliasCountsReady();
      if (!needsLangTotals && !needsAuthorAliases) return Promise.resolve(false);
      return refreshCatalogBookCounts().then(() => {
        _languageTotalsReady = false;
        _languageTotalsReadyAt = 0;
        return true;
      });
    } catch {
      return Promise.resolve(false);
    }
  }

  /**
   * True when the page languages hold ≥ 2% of the catalog. The browse page then walks the sort index and tests the
   * language per row (`+b.lang`), LIMIT stopping the walk; otherwise SQLite may pick `idx_books_lang` and sort every
   * book of the language in a TEMP B-TREE (1.1 s for `ru` on a 620k Flibusta catalog). A rare language keeps the index.
   */
  function langFilterIsBroad(lang, langs) {
    const clause = languageFilterClause('x', lang, langs);
    if (!clause || clause.where === '0' || !languageTotalsReady()) return false;
    const all = Number(db.prepare('SELECT COALESCE(SUM(book_count), 0) AS c FROM catalog_lang_counts WHERE kind = 0').get()?.c) || 0;
    if (!all) return false;
    let inLangs = 0;
    for (const code of new Set(clause.params)) inLangs += Number(db.prepare('SELECT COALESCE(SUM(book_count), 0) AS c FROM catalog_lang_counts WHERE kind = 0 AND lang = ?').get(code)?.c) || 0;
    return inLangs * 50 >= all;
  }

  /** Books of one language from the counters (null when they are not built yet). */
  function languageBookTotal(value) {
    if (!languageTotalsReady()) return null;
    if (value === 'unknown') {
      const row = db.prepare(`
        SELECT COALESCE(SUM(book_count), 0) AS c FROM catalog_lang_counts
        WHERE kind = 0 AND lang IN ('', 'unknown')`).get();
      return Number(row?.c) || 0;
    }
    if (!value) return 0;
    const row = db.prepare(`
      SELECT COALESCE(SUM(book_count), 0) AS c FROM catalog_lang_counts
      WHERE kind = 0 AND lang = ?`).get(value);
    return Number(row?.c) || 0;
  }

  function listLanguages({ page = 1, pageSize = 50, query = '', sort = 'name', order = '', langs = null }) {
    const offset = (page - 1) * pageSize;
    const langClause = languageFilterClause('lang', '', langs);
    if (langClause?.where === '0') return { total: 0, items: [] };
    const normalizedQuery = normalizeText(query).toLowerCase();
    const pattern = normalizedQuery ? `%${normalizedQuery}%` : null;
    const whereClause = pattern
      ? `HAVING LOWER(name) LIKE ? OR LOWER(displayName) LIKE ?`
      : '';
    const orderBy = sort === 'name'
      ? applyOrder('displayName ASC', order)
      : applyOrder('bookCount DESC, displayName ASC', order);
    const langSql = langClause ? `WHERE ${langClause.where}` : '';
    const langParams = langClause ? langClause.params : [];

    const useTotals = languageTotalsReady();
    const groupedSql = useTotals ? `
      SELECT CASE WHEN NULLIF(lang, '') IS NULL THEN 'unknown' ELSE lang END AS name,
             SUM(book_count) AS bookCount,
             CASE WHEN NULLIF(lang, '') IS NULL THEN 'Не указан' ELSE UPPER(lang) END AS displayName
      FROM catalog_lang_counts
      WHERE kind = 0 AND book_count > 0${langClause ? ` AND ${langClause.where}` : ''}
      GROUP BY CASE WHEN NULLIF(lang, '') IS NULL THEN 'unknown' ELSE lang END
      ${whereClause}
    ` : `
      SELECT CASE WHEN NULLIF(lang, '') IS NULL THEN 'unknown' ELSE lang END AS name,
             COUNT(*) AS bookCount,
             CASE WHEN NULLIF(lang, '') IS NULL THEN 'Не указан' ELSE UPPER(lang) END AS displayName
      FROM active_books
      ${langSql}
      GROUP BY CASE WHEN NULLIF(lang, '') IS NULL THEN 'unknown' ELSE lang END
      ${whereClause}
    `;

    const filterParams = [...langParams, ...(pattern ? [pattern, pattern] : [])];
    const total = db.prepare(`
      SELECT COUNT(*) AS count
      FROM (${groupedSql}) grouped_languages
    `).get(...filterParams).count;

    const items = db.prepare(`
      ${groupedSql}
      ORDER BY ${orderBy}
      LIMIT ? OFFSET ?
    `).all(...filterParams, pageSize, offset);

    return { total, items };
  }

  /**
   * Typeahead suggestions — same matchers as full catalog modes.
   * @param {string} query
   * @param {number} [limit=5]
   * @param {string} [field='books'] scope: books | authors | series
   */
  const _suggestPrefixStmts = new Map();

  /** Indexed sort_name/search_name prefix. LIMIT stops the range; no correlated sums. */
  function suggestRowsByNamePrefix(table, prefix, limit) {
    const word = String(prefix || '').trim();
    const n = Math.max(1, Math.floor(Number(limit) || 5));
    if (!word || (table !== 'authors' && table !== 'series_catalog')) return [];
    const run = (column) => {
      const clause = authorColumnPrefixClause(`${column}`, word);
      const cacheKey = `${table}:${column}:${clause.params.length}`;
      let stmt = _suggestPrefixStmts.get(cacheKey);
      if (!stmt) {
        stmt = db.prepare(`
          SELECT name,
                 COALESCE(display_name, name) AS displayName,
                 COALESCE(sort_name, LOWER(name)) AS sortKey,
                 book_count AS bookCount
          FROM ${table}
          WHERE ${clause.sql} AND book_count > 0
          ORDER BY book_count DESC
          LIMIT ?
        `);
        _suggestPrefixStmts.set(cacheKey, stmt);
      }
      return stmt.all(...clause.params, n);
    };
    const bySort = run('sort_name');
    if (bySort.length) return bySort;
    return run('search_name');
  }

  function suggestAuthorPage(prefix, pageSize) {
    const n = Math.max(1, Math.floor(Number(pageSize) || 5));
    const raw = suggestRowsByNamePrefix('authors', prefix, Math.min(24, n * 4));
    const collapsed = collapsePreferredAuthorRows(raw);
    collapsed.sort((a, b) => (Number(b.bookCount) || 0) - (Number(a.bookCount) || 0));
    const items = withAuthorDisplayNames(collapsed.slice(0, n));
    return { total: items.length, items };
  }

  // Match the book page's visibility rules. Keep the title range indexed even for broad languages.
  function suggestBooksByTitlePrefix(prefix, limit, language) {
    const word = String(prefix || '').trim();
    const upper = textPrefixUpperBound(word);
    if (!word || !upper) return [];
    return db.prepare(`
      SELECT b.id, b.title, b.authors, b.series, b.series_no AS seriesNo, b.ext, b.lang, ${editionKey('b')} AS workKey
      FROM active_books b
      WHERE b.title_search >= ? AND b.title_search < ?
        ${language ? 'AND ' + language.where : ''}
      ORDER BY b.title_search
      LIMIT ?
    `).iterate(word, upper, ...(language?.params || []), limit);
  }

  let _stmtSuggestFtsIds = null;

  function suggestBooksByFts(query, field, limit) {
    if (!isBooksFtsUsable()) return [];
    const plan = buildBooksFtsMatchQuery(field, query);
    if (plan?.mode !== 'fts' || !plan.match) return [];
    _stmtSuggestFtsIds ??= db.prepare(`
      SELECT id FROM books_fts WHERE books_fts MATCH ? LIMIT ?
    `);
    const ids = _stmtSuggestFtsIds.all(plan.match, limit).map((row) => row.id).filter(Boolean);
    if (!ids.length) return [];
    const byId = new Map(loadActiveBooksByIds(ids).map((row) => [row.id, row]));
    const out = [];
    for (const id of ids) {
      const row = byId.get(id);
      if (!row) continue;
      out.push(row);
    }
    return out;
  }

  function getSuggestions(query, limit = 5, field = 'books', langs = null) {
    const raw = String(query || '').trim();
    if (!raw || raw.length < 2) return { books: [], authors: [], series: [] };
    const key = createSortKey(raw);
    if (!key) return { books: [], authors: [], series: [] };

    const scope = ['books', 'authors', 'series'].includes(field) ? field : 'books';
    const n = Math.min(12, Math.max(1, Math.floor(Number(limit) || 5)));

    let books = [];
    let authors = [];
    let seriesItems = [];
    const tStart = Date.now();
    let tAuthors = tStart;
    let tSeries = tStart;

    if (scope === 'books' || scope === 'authors') {
      authors = listAuthors({ query: raw, page: 1, pageSize: n, sort: 'count', skipTotal: true, langs }).items
        .map((row) => ({
          name: row.name,
          displayName: row.displayName || row.name,
          bookCount: row.bookCount
        }));
      tAuthors = Date.now();
    }

    if (scope === 'books' || scope === 'series') {
      seriesItems = listSeries({ query: raw, page: 1, pageSize: n, sort: 'count', skipTotal: true, langs }).items
        .map((row) => ({
          name: row.name,
          displayName: row.displayName || row.name,
          bookCount: row.bookCount
        }));
      tSeries = Date.now();
    }

    if (scope === 'books') {
      /* Bound the candidates even when many editions have the same title.
         FTS ORDER BY rank on a 2–3 letter prefix ("ле", "лет") ranks hundreds of
         thousands of hits and blocks the event loop for tens of seconds. */
      const language = languageFilterClause('+b.lang', '', langs);
      const candidates = n * 10;
      const seen = new Set();
      const pushBook = (row) => {
        if (!row?.id || seen.has(row.workKey) || books.length >= n) return;
        seen.add(row.workKey);
        books.push({
          id: row.id,
          title: row.title,
          authors: row.authors,
          series: row.series,
          ext: row.ext,
          lang: row.lang,
          seriesNo: row.seriesNo || ''
        });
      };
      for (const row of suggestBooksByTitlePrefix(key, candidates, language)) {
        pushBook(row);
        if (books.length === n) break;
      }
      const contentTokens = filterSearchContentTokens(key.split(/\s+/));
      const canFtsFill = contentTokens.length > 0 && contentTokens.every((tok) => tok.length >= 4);
      if (books.length < n && canFtsFill) {
        const bookField = contentTokens.length >= 2 ? 'title' : 'all';
        for (const row of suggestBooksByFts(raw, bookField, candidates)) {
          if (!language || language.params.includes(row.lang)) pushBook(row);
          if (books.length === n) break;
        }
      }
    }

    logSlowSearchSteps('suggest', raw, [
      ['authors', tAuthors - tStart],
      ['series', tSeries - tAuthors],
      ['books', Date.now() - tSeries]
    ]);
    return { books, authors, series: seriesItems };
  }

  async function listAuthorsAsyncLocal(options = {}) {
    const { page = 1, pageSize = 50, query = '', sort = 'name', order = '', letter = '', skipTotal = false, langs = null } = options;
    const parsed = parseSearchOperator(query);
    const needleKey = createSortKey(parsed.value || query);
    const needleTokens = needleKey.split(/\s+/).filter(Boolean);
    if (!needleTokens.length && !skipTotal) {
      const letterNorm = String(letter || '').trim().toLowerCase();
      const langClause = languageFilterClause('b.lang', '', langs);
      return listAuthorsPlain({ page, pageSize, sort, order, letterNorm, langClause, langs, asyncMode: true });
    }
    return listAuthors(options);
  }

  async function listSeriesAsyncLocal(options = {}) {
    const { page = 1, pageSize = 50, query = '', sort = 'name', order = '', letter = '', skipTotal = false, langs = null } = options;
    const parsed = parseSearchOperator(query);
    const needleKey = createSortKey(parsed.value || query);
    const needleTokens = needleKey.split(/\s+/).filter(Boolean);
    if (!needleTokens.length && !skipTotal) {
      const letterNorm = String(letter || '').trim().toLowerCase();
      const langClause = languageFilterClause('b.lang', '', langs);
      return listSeriesPlain({ page, pageSize, sort, order, letterNorm, langClause, langs, asyncMode: true });
    }
    return listSeries(options);
  }

  const store = {
    resetStatements,
    clearAuthorsTotalMemo,
    listAuthors,
    listAuthorsAsync: listAuthorsAsyncLocal,
    listSeries,
    listSeriesAsync: listSeriesAsyncLocal,
    listGenresGrouped,
    listGenres,
    listGenresForLocale,
    listEntitiesByGenreAsync,
    listAuthorsByGenre,
    listSeriesByGenre,
    listEntitiesByLanguageAsync,
    listAuthorsByLanguage,
    listSeriesByLanguage,
    ensureLanguageTotals,
    langFilterIsBroad,
    languageBookTotal,
    getExcludedGenreSet,
    listLanguages,
    getSuggestions
  };
  _activeListsStore = store;
  return store;
}
