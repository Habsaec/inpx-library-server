import { readLibraryPage, resetLibraryStatements } from './services/library-page.js';
import { readEditionPage } from './services/edition-page.js';
import { editionKey } from './editions.js';
import { queryAsync } from './services/query-pool.js';
import { db, getLibraryStatsSnapshot } from './db.js';
import { PAGE_CACHE_TTL_MS } from './constants.js';
import { normalizeCachedAnnotation } from './html-sanitize.js';
import { withGenreNameEn } from './genre-map.js';
import { buildGenreFilterSql, buildCatalogExtraFilters } from './inpx-filters.js';
import { ADDED_AT_PRED } from './inpx-following.js';
import { languageFilterClause } from './user-content-langs.js';

const _recentTotalsInvalidators = new Set();

/** Drop only `_recentCutoffMemo.totals` entries scoped to this user's hide-read filter. */
export function invalidateRecentTotalsForUser(username) {
  const u = String(username || '').trim();
  if (!u) return;
  for (const invalidate of _recentTotalsInvalidators) invalidate(u);
}

// Only fetch the grouping fields until the requested page of groups is known.
export function readGroupRows(username) {
  if (!username) return [];
  return queryAsync(`
    SELECT b.id, b.title, b.authors, b.series, b.series_no AS seriesNo, rb.created_at AS readAt
    FROM read_books rb JOIN active_books b ON b.id = rb.book_id
    WHERE rb.username = ? ORDER BY rb.created_at DESC, b.id
  `, [username], { lane: 'heavy' });
}

export function createInpxLibraryViewsStore({
  applyOrder,
  resolveBookAliasSort,
  mapBookListRow,
  attachSeriesListsToBooks,
  getExcludedGenreSet,
  getFollowingNewBooks,
  withKosyncReadProgress
}) {
  function resetStatements() {
    resetLibraryStatements();
    clearRecentCutoffMemo();
    _stmtLibSections = null;
    _stmtLibSectionsLang.clear();
    _stmtHasContinue = null;
  }

  /**
   * Novinki window in days, relative to the newest first-added `books.created_at`
   * in the DB (not wall-clock — offline dumps stay meaningful after import).
   */
  const RECENT_ARRIVAL_WINDOW_DAYS = 30;


  let _recentCutoffMemo = null;
  let pendingCutoff;
  const _recentPageAnchors = new Map();
  const RECENT_PAGE_ANCHORS_MAX = 64;
  const MAX_GROUPED_ANCHOR_KEYS = 2400;

  function clearRecentCutoffMemo() {
    pendingCutoff = null;
    _recentCutoffMemo = null;
    _recentPageAnchors.clear();
  }

  function recentVersion() {
    return `${db.pragma('data_version', { simple: true })}/${db.prepare('SELECT total_changes() AS n').get().n}`;
  }

  function setRecentPageAnchor(key, value) {
    _recentPageAnchors.delete(key);
    while (_recentPageAnchors.size >= RECENT_PAGE_ANCHORS_MAX) {
      const oldest = _recentPageAnchors.keys().next().value;
      if (oldest === undefined) break;
      _recentPageAnchors.delete(oldest);
    }
    _recentPageAnchors.set(key, value);
  }

  function invalidateRecentTotalsForUserLocal(username) {
    const u = String(username || '').trim();
    if (!u) return;
    const quoted = JSON.stringify(u);
    if (_recentCutoffMemo?.totals?.size) {
      for (const key of [..._recentCutoffMemo.totals.keys()]) {
        if (!key.includes('read_books rb WHERE rb.username = ?') || !key.includes(quoted)) continue;
        _recentCutoffMemo.totals.delete(key);
      }
    }
    if (_recentPageAnchors.size) {
      for (const key of [..._recentPageAnchors.keys()]) {
        if (!key.includes('read_books rb WHERE rb.username = ?') || !key.includes(quoted)) continue;
        _recentPageAnchors.delete(key);
      }
    }
  }
  _recentTotalsInvalidators.add(invalidateRecentTotalsForUserLocal);

  /* Самая новая дата каталога меняется только при индексации; memo сбрасывается вместе
     с prepared statements (view rebuild) и по TTL — иначе это полный скан на каждую страницу новинок. */
  function resolveRecentCatalogCutoff() {
    if (_recentCutoffMemo && (Date.now() - _recentCutoffMemo.at) < PAGE_CACHE_TTL_MS) return _recentCutoffMemo.bounds;
    return saveCutoff(db.prepare(cutoffSql()).get()?.ts).bounds;
  }

  const cutoffSql = () => `SELECT MAX(SUBSTR(created_at, 1, 19)) AS ts
    FROM active_books WHERE ${ADDED_AT_PRED()}`;

  async function recentMemoAsync() {
    while (!_recentCutoffMemo || Date.now() - _recentCutoffMemo.at >= PAGE_CACHE_TTL_MS) {
      const pending = pendingCutoff ??= queryAsync(cutoffSql(), [], { mode: 'get', lane: 'heavy' });
      try {
        const row = await pending;
        // A catalog rebuild or synchronous reader may have superseded the scan.
        if (pending === pendingCutoff) return saveCutoff(row?.ts);
      } finally {
        if (pending === pendingCutoff) pendingCutoff = null;
      }
    }
    return _recentCutoffMemo;
  }

  // A sampled ANALYZE may estimate only 1001 undeleted books. On large
  // catalogs favour the ordered date index for short walks, never for counts.
  function orderedCutoff(predicate) {
    return _recentCutoffMemo?.large ? `likelihood(${predicate}, 0.0001)` : predicate;
  }

  function saveCutoff(maxStamp) {
    pendingCutoff = null;
    const maxDate = maxStamp ? maxStamp.slice(0, 10) : null;
    const cutoff = maxDate
      ? db.prepare(`SELECT date(?, ?) AS d`).get(maxDate, `-${RECENT_ARRIVAL_WINDOW_DAYS} days`)?.d
      : null;
    const bounds = maxDate && cutoff ? { maxDate, maxStamp, cutoff, cutoffStamp: `${cutoff} 00:00:00` } : null;
    _recentCutoffMemo = { bounds, large: getLibraryStatsSnapshot()?.totalBooks >= 10000, at: Date.now(), totals: new Map(), pending: new Map() };
    return _recentCutoffMemo;
  }

  async function warmRecentLanguages() {
    const memo = await recentMemoAsync();
    const { bounds } = memo;
    if (!bounds || memo.languages) return;
    const rows = await queryAsync(`
      SELECT +b.lang AS lang, COUNT(*) AS n FROM active_books b
      WHERE ${ADDED_AT_PRED('b')} AND SUBSTR(b.created_at, 1, 19) >= ?
      GROUP BY +b.lang LIMIT 513
    `, [bounds.cutoffStamp], { lane: 'heavy', priority: 'background' });
    // Unusual imports with unbounded language values use ordinary filtered counts.
    if (memo !== _recentCutoffMemo || rows.length > 512) return;
    memo.languages = new Map(rows.map(row => [row.lang, row.n]));
    memo.total = rows.reduce((sum, row) => sum + row.n, 0);
  }

  /**
   * Books newly added to the catalog (`books.created_at`), not the full library / reindex stamp.
   * Additive catalog filters: genre (OR), lang, format, year, minRate, hasSeries.
   */
  function getRecentArrivals(options, { background = false } = {}) {
    if (background) return recentMemoAsync().then(memo => readRecent(options, memo, true));
    resolveRecentCatalogCutoff();
    return readRecent(options, _recentCutoffMemo, false);
  }

  function readRecent({
    groupEditions = false,
    page = 1,
    pageSize = 24,
    sort = 'recent',
    order = '',
    genre = '',
    genreMode = 'or',
    lang = '',
    langs = null,
    format = '',
    year = 0,
    minRate = 0,
    hasSeries = null,
    hideReadUser = ''
  } = {}, memo, background) {
    const limit = Math.max(1, Math.min(100, Math.floor(Number(pageSize) || 24)));
    const offset = (Math.max(1, Math.floor(Number(page) || 1)) - 1) * limit;
    const { bounds } = memo;
    if (!bounds) return { total: 0, items: [], cutoff: null, cutoffStamp: null };

    const whereParts = [`${ADDED_AT_PRED('b')}`, 'SUBSTR(b.created_at, 1, 19) >= ?'];
    const whereParams = [bounds.cutoffStamp];
    const genreFilter = buildGenreFilterSql(genre, genreMode);
    if (genreFilter) {
      whereParts.push(genreFilter.where.replace(/active_books\./g, 'b.'));
      whereParams.push(...genreFilter.params);
    }
    const extras = buildCatalogExtraFilters({ lang, langs, format, year, minRate, hasSeries, hideReadUser });
    for (const ef of extras) {
      // unary plus: keep the planner on the narrow date index (idx_books_lang scanned 540k rows, 1 s, same answer)
      whereParts.push(ef.where.replace(/active_books\./g, 'b.').replace(/\bb\.lang\b/g, '+b.lang'));
      whereParams.push(...ef.params);
    }
    const whereSql = whereParts.join(' AND ');

    const orderedWhere = [whereParts[0], orderedCutoff(whereParts[1]), ...whereParts.slice(2)].join(' AND ');
    const listOrderBy = sort === 'recent' || !sort
      ? applyOrder('SUBSTR(b.created_at, 1, 19) DESC, b.id DESC', order)
      : resolveBookAliasSort(sort, 'b', order);

    const pageSql = `
        SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo, b.ext, b.lang,
               b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted
               ${groupEditions ? ', MAX(substr(b.created_at,1,19) || b.id) AS newestKey' : ''}
        FROM active_books b
        WHERE ${whereSql}
        ${groupEditions ? 'GROUP BY ' + editionKey('b') : ''}
        ORDER BY ${listOrderBy}
        LIMIT ? OFFSET ?
      `;
    const countSql = `
        SELECT COUNT(${groupEditions ? 'DISTINCT ' + editionKey('b') : '*'}) AS count FROM active_books b WHERE ${whereSql}
      `;
    // A read marker may change while a worker is counting. Personal pages have their own cache.
    const totals = background && hideReadUser ? null : memo.totals;
    const totalKey = `${groupEditions ? 'g' : 'p'}|${whereSql}|${JSON.stringify(whereParams)}`;
    const cachedTotal = totals?.get(totalKey);
    function readPage(total) {
      if (!total || offset >= total) return { total, items: [], cutoff: bounds.cutoff, cutoffStamp: bounds.cutoffStamp };
      return loadPage(total);
    }

    if (!groupEditions && !genreFilter && memo.languages) {
      const language = languageFilterClause('active_books.lang', lang, langs);
      if (!extras.length) return readPage(memo.total);
      if (language && extras.length === 1) {
        return readPage(language.params.reduce((n, code) => n + (memo.languages.get(code) || 0), 0));
      }
    }
    if (cachedTotal && (Date.now() - cachedTotal.at) < PAGE_CACHE_TTL_MS) {
      totals.delete(totalKey);
      totals.set(totalKey, cachedTotal);
      return readPage(cachedTotal.total);
    }
    function counted(row) {
      const total = Number(row.count) || 0;
      if (totals && totals === _recentCutoffMemo?.totals) {
        totals.delete(totalKey);
        totals.set(totalKey, { total, at: Date.now() });
        if (totals.size > 200) totals.delete(totals.keys().next().value);
      }
      return readPage(total);
    }
    if (background) {
      let pending = totals && memo.pending.get(totalKey);
      if (!pending) {
        pending = queryAsync(countSql, whereParams, { mode: 'get', lane: 'heavy' })
          .finally(() => memo.pending.delete(totalKey));
        if (totals) memo.pending.set(totalKey, pending);
      }
      return pending.then(counted);
    }
    return counted(db.prepare(countSql).get(...whereParams));

    function loadPage(total) {
      const isRecentDefault = sort === 'recent' || !sort;
      const isRecentDesc = listOrderBy === 'SUBSTR(b.created_at, 1, 19) DESC, b.id DESC';
      const isRecentAsc = listOrderBy === 'SUBSTR(b.created_at, 1, 19) ASC, b.id ASC';
      const streamRecent = groupEditions && isRecentDefault && isRecentDesc;
      const plainRecentKeyset = !groupEditions && isRecentDefault && (isRecentDesc || isRecentAsc);
      const canUseAnchors = limit <= 200 && whereParams.length <= 32;
      const expectedLen = Math.min(limit, Math.max(0, total - offset));

      const stripSeekFields = (rows) => {
        for (const row of rows) {
          delete row.__seekTs;
          delete row.__workKey;
        }
      };

      const finishRows = (rows) => {
        stripSeekFields(rows);
        const items = rows.map(mapBookListRow);
        if (groupEditions && !streamRecent) for (const book of items) delete book.newestKey;
        return finish(items, total);
      };

      if (streamRecent) {
        const version = canUseAnchors ? recentVersion() : '';
        const anchorBase = canUseAnchors ? JSON.stringify(['g', whereSql, whereParams, limit]) : '';
        const anchorKey = (at) => `${anchorBase}|${at}`;
        const anchor = canUseAnchors && offset > 0 ? _recentPageAnchors.get(anchorKey(offset)) : null;
        const useAnchor = Boolean(
          anchor && anchor.version === version && anchor.ts != null && anchor.id != null && Array.isArray(anchor.seenKeys)
        );
        const buildStreamSql = (withCursor) => `
          SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo, b.ext, b.lang,
                 b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted,
                 SUBSTR(b.created_at, 1, 19) AS __seekTs,
                 ${editionKey('b')} AS __workKey
          FROM active_books b
          WHERE ${orderedWhere}${withCursor ? ' AND SUBSTR(b.created_at, 1, 19) <= ? AND (SUBSTR(b.created_at, 1, 19) < ? OR (SUBSTR(b.created_at, 1, 19) = ? AND b.id < ?))' : ''}
          ORDER BY ${listOrderBy}
        `;
        const runStreamFallback = () => {
          const fallbackSql = buildStreamSql(false);
          const fallbackParams = [offset, limit, ...whereParams];
          if (background) {
            return queryAsync(fallbackSql, fallbackParams, { lane: 'heavy', mode: 'editionPage' }).then(finishRows);
          }
          return finishRows(readEditionPage(db.prepare(fallbackSql), fallbackParams));
        };
        const sql = buildStreamSql(useAnchor);
        const shouldCaptureKeys = canUseAnchors && (offset === 0 || useAnchor);
        const params = useAnchor
          ? [{ offset: 0, seenKeys: anchor.seenKeys, keepWorkKey: true }, limit, ...whereParams, anchor.ts, anchor.ts, anchor.ts, anchor.id]
          : [shouldCaptureKeys ? { offset: 0, keepWorkKey: true } : offset, limit, ...whereParams];
        const onStreamRows = (rows) => {
          if (useAnchor && (rows.length !== expectedLen || version !== recentVersion())) {
            return runStreamFallback();
          }
          if (shouldCaptureKeys && rows.length === limit && version === recentVersion()) {
            const last = rows[rows.length - 1];
            const pageWorkKeys = rows.map((row) => row.__workKey);
            const nextSeen = useAnchor ? [...anchor.seenKeys, ...pageWorkKeys] : pageWorkKeys;
            if (last?.__seekTs != null && last?.id != null && nextSeen.length <= MAX_GROUPED_ANCHOR_KEYS) {
              setRecentPageAnchor(anchorKey(offset + limit), {
                version,
                ts: last.__seekTs,
                id: last.id,
                seenKeys: nextSeen
              });
            }
          }
          return finishRows(rows);
        };
        if (background) {
          return queryAsync(sql, params, { lane: 'heavy', mode: 'editionPage' }).then(onStreamRows);
        }
        return onStreamRows(readEditionPage(db.prepare(sql), params));
      }

      if (plainRecentKeyset && canUseAnchors) {
        const version = recentVersion();
        const anchorBase = JSON.stringify(['p', listOrderBy, whereSql, whereParams, limit]);
        const anchorKey = (at) => `${anchorBase}|${at}`;
        const anchor = _recentPageAnchors.get(anchorKey(offset));
        const seek = Boolean(anchor && anchor.version === version && anchor.ts != null && anchor.id != null);
        const backward = seek && Boolean(anchor.backward);
        const effectiveDesc = backward ? !isRecentDesc : isRecentDesc;
        const seekOrder = effectiveDesc
          ? 'SUBSTR(b.created_at, 1, 19) DESC, b.id DESC'
          : 'SUBSTR(b.created_at, 1, 19) ASC, b.id ASC';
        const cursorWhere = effectiveDesc
          ? 'SUBSTR(b.created_at, 1, 19) <= ? AND (SUBSTR(b.created_at, 1, 19) < ? OR (SUBSTR(b.created_at, 1, 19) = ? AND b.id < ?))'
          : 'SUBSTR(b.created_at, 1, 19) >= ? AND (SUBSTR(b.created_at, 1, 19) > ? OR (SUBSTR(b.created_at, 1, 19) = ? AND b.id > ?))';
        const sql = `
          SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo, b.ext, b.lang,
                 b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted,
                 SUBSTR(b.created_at, 1, 19) AS __seekTs
          FROM active_books b
          WHERE ${orderedWhere}${seek ? ` AND ${cursorWhere}` : ''}
          ORDER BY ${seek ? seekOrder : listOrderBy}
          LIMIT ? OFFSET ?
        `;
        const params = seek
          ? [...whereParams, anchor.ts, anchor.ts, anchor.ts, anchor.id, limit, 0]
          : [...whereParams, limit, offset];
        const runPlainFallback = () => {
          const fallbackParams = [...whereParams, limit, offset];
          if (background) return queryAsync(pageSql, fallbackParams, { lane: 'heavy', mode: 'all' }).then(finishRows);
          return finishRows(db.prepare(pageSql).all(...fallbackParams));
        };
        const onPlainRows = (rows) => {
          if (seek && (rows.length !== expectedLen || version !== recentVersion())) {
            return runPlainFallback();
          }
          if (backward) rows.reverse();
          if (rows.length === limit && version === recentVersion()) {
            const last = rows[rows.length - 1];
            const first = rows[0];
            if (last?.__seekTs != null && last?.id != null) {
              setRecentPageAnchor(anchorKey(offset + limit), {
                version,
                ts: last.__seekTs,
                id: last.id,
                backward: false
              });
            }
            if (offset >= limit && first?.__seekTs != null && first?.id != null) {
              setRecentPageAnchor(anchorKey(offset - limit), {
                version,
                ts: first.__seekTs,
                id: first.id,
                backward: true
              });
            }
          }
          return finishRows(rows);
        };
        if (background) return queryAsync(sql, params, { lane: 'heavy', mode: 'all' }).then(onPlainRows);
        return onPlainRows(db.prepare(sql).all(...params));
      }

      const params = [...whereParams, limit, offset];
      if (background) return queryAsync(pageSql, params, { lane: 'heavy', mode: 'all' }).then(finishRows);
      return finishRows(db.prepare(pageSql).all(...params));
    }

    function finish(items, total) {
      attachSeriesListsToBooks(items);
      attachCachedAnnotationsToBooks(items);
      return { total, items, cutoff: bounds.cutoff, cutoffStamp: bounds.cutoffStamp };
    }
  }

  /** Genres that actually appear in the novinki window, with counts from that window. */
  async function listRecentSectionGenres({
    lang = '',
    langs = null,
    format = '',
    year = 0,
    minRate = 0,
    hasSeries = null
  } = {}) {
    const { bounds } = await recentMemoAsync();
    if (!bounds) return [];

    const whereParts = [`${ADDED_AT_PRED('b')}`, 'SUBSTR(b.created_at, 1, 19) >= ?'];
    const whereParams = [bounds.cutoffStamp];
    for (const ef of buildCatalogExtraFilters({ lang, langs, format, year, minRate, hasSeries })) {
      whereParts.push(ef.where.replace(/active_books\./g, 'b.').replace(/\bb\.lang\b/g, '+b.lang'));
      whereParams.push(...ef.params);
    }

    const excludedSet = getExcludedGenreSet();
    const rows = await queryAsync(`
      SELECT g.name AS name,
             COALESCE(g.display_name, g.name) AS displayName,
             COUNT(DISTINCT bg.book_id) AS bookCount
      FROM active_books b
      JOIN book_genres bg ON bg.book_id = b.id
      JOIN genres_catalog g ON g.id = bg.genre_id
      WHERE ${whereParts.join(' AND ')}
      GROUP BY g.id
    `, whereParams, { lane: 'heavy' });

    const filtered = excludedSet.size ? rows.filter((g) => !excludedSet.has(g.name)) : rows;
    return withGenreNameEn(filtered
      .map((row) => ({
        name: row.name,
        displayName: row.displayName || row.name,
        bookCount: Math.max(0, Math.floor(Number(row.bookCount) || 0))
      })))
      .sort((a, b) => String(a.displayName || a.name || '').localeCompare(String(b.displayName || b.name || ''), 'ru', { sensitivity: 'base' }));
  }

  function listGenresForBookIds(bookIds = []) {
    const ids = [...new Set((Array.isArray(bookIds) ? bookIds : []).map((id) => String(id || '').trim()).filter(Boolean))];
    if (!ids.length) return [];
    const excludedSet = getExcludedGenreSet();
    const placeholders = ids.map(() => '?').join(',');
    const rows = db.prepare(`
      SELECT g.name AS name,
             COALESCE(g.display_name, g.name) AS displayName,
             COUNT(DISTINCT bg.book_id) AS bookCount
      FROM book_genres bg
      JOIN genres_catalog g ON g.id = bg.genre_id
      WHERE bg.book_id IN (${placeholders})
      GROUP BY g.id
    `).all(...ids);
    const filtered = excludedSet.size ? rows.filter((g) => !excludedSet.has(g.name)) : rows;
    return filtered
      .map((row) => ({
        name: row.name,
        displayName: row.displayName || row.name,
        bookCount: Math.max(0, Math.floor(Number(row.bookCount) || 0))
      }))
      .sort((a, b) => String(a.displayName || a.name || '').localeCompare(String(b.displayName || b.name || ''), 'ru', { sensitivity: 'base' }));
  }

  let _stmtLibSections = null;
  let _stmtLibSectionsLang = new Map();
  function getLibrarySections({ langs = null, background = false } = {}) {
    if (background) return recentMemoAsync().then(({ bounds }) => readSections(langs, bounds, true));
    return readSections(langs, resolveRecentCatalogCutoff(), false);
  }

  function readSections(langs, bounds, background) {
    const POOL_SIZE = 200;
    if (!bounds) {
      return { newest: [], titles: [], authors: [], series: [], genres: [], languages: [], cutoff: null, cutoffStamp: null };
    }
    const languageClause = languageFilterClause('active_books.lang', '', langs);
    const sectionsSql = (languageWhere) => `
      SELECT id, title, authors, genres, series, series_no AS seriesNo, ext, lang, lib_rate AS libRate, archive_name AS archiveName,
             ${editionKey('active_books')} AS workKey
      FROM active_books
      WHERE ${ADDED_AT_PRED()} AND ${orderedCutoff('SUBSTR(created_at, 1, 19) >= ?')}
        ${languageWhere ? `AND ${languageWhere}` : ''}
      ORDER BY SUBSTR(created_at, 1, 19) DESC, id DESC
    `;
    const params = [0, POOL_SIZE, bounds.cutoffStamp, ...(languageClause?.params || [])];
    const result = rows => ({
      newest: rows.map(mapBookListRow), cutoff: bounds.cutoff, cutoffStamp: bounds.cutoffStamp,
      titles: [], authors: [], series: [], genres: [], languages: []
    });
    if (background) return queryAsync(sectionsSql(languageClause?.where), params, {
      mode: 'homePool', lane: 'heavy'
    }).then(result);
    let stmt;
    if (languageClause) {
      stmt = _stmtLibSectionsLang.get(languageClause.where);
      if (!stmt) {
        stmt = db.prepare(sectionsSql(languageClause.where));
        _stmtLibSectionsLang.set(languageClause.where, stmt);
      }
    } else {
      _stmtLibSections ??= db.prepare(sectionsSql(''));
      stmt = _stmtLibSections;
    }
    /* Walk the created_at index in newest-first order and keep the first edition of every work.
       A full GROUP BY over the whole 30-day window (the whole catalog right after an import)
       sorted hundreds of thousands of rows in a TEMP B-TREE (~3.5 s of blocked event loop);
       this walk stops as soon as the 200-work pool is full (a few ms on the same catalog). */
    return result(readEditionPage(stmt, params, 'workKey'));
  }

  let _stmtHasContinue = null;
  /** Быстрая проверка наличия «продолжить чтение» без тяжёлого COUNT/JOIN.
   *  Книги со статусом «Прочитано» не считаются — для них есть отдельный раздел. */
  function hasContinueBooks(username) {
    if (!username) return false;
    _stmtHasContinue ??= db.prepare(`
      SELECT 1
      FROM reading_history rh
      JOIN active_books b ON b.id = rh.book_id
      WHERE rh.username = ?
        AND NOT EXISTS (
          SELECT 1 FROM read_books rb
          WHERE rb.username = rh.username AND rb.book_id = rh.book_id
        )
      LIMIT 1
    `);
    return !!_stmtHasContinue.get(username);
  }


  function attachCachedAnnotationsToBooks(books) {
    if (!Array.isArray(books) || !books.length) return books;
    const targets = books.filter((book) => book?.id && !book.annotation);
    if (!targets.length) return books;
    const ids = [...new Set(targets.map((book) => String(book.id)))];
    const byId = new Map();
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      try {
        const rows = db.prepare(
          `SELECT book_id AS bookId, annotation, annotation_is_html AS annotationIsHtml FROM book_details_cache WHERE book_id IN (${chunk.map(() => '?').join(',')})`
        ).all(...chunk);
        for (const row of rows) {
          if (row?.annotation) byId.set(String(row.bookId), row);
        }
      } catch { /* ignore */ }
    }
    for (const book of targets) {
      const row = byId.get(String(book.id));
      if (row?.annotation) {
        const annotation = normalizeCachedAnnotation(row.annotation, row.annotationIsHtml);
        book.annotation = annotation.annotation;
        book.annotationIsHtml = annotation.annotationIsHtml;
      }
    }
    return books;
  }

  function getLibraryView(view = 'recent', {
    groupEditions = false,
    page = 1,
    pageSize = 24,
    username = '',
    type = '',
    sort = 'recent',
    order = '',
    genre = '',
    genreMode = 'or',
    lang = '',
    langs = null,
    format = '',
    year = 0,
    minRate = 0,
    hasSeries = null,
    hideReadUser = ''
  } = {}, { background = false } = {}) {
    const offset = (page - 1) * pageSize;

    if (view === 'continue') {
      const normalizedUsername = String(username || '').trim();
      if (!normalizedUsername) {
        return { total: 0, items: [] };
      }

      const countSql = `
        SELECT COUNT(DISTINCT rh.book_id) AS count
        FROM reading_history rh
        JOIN active_books b ON b.id = rh.book_id
        WHERE rh.username = ?
          AND NOT EXISTS (
            SELECT 1 FROM read_books rb
            WHERE rb.username = rh.username AND rb.book_id = rh.book_id
          )
      `;

      const orderBy = ['title', 'author', 'series', 'rating'].includes(sort)
        ? resolveBookAliasSort(sort, 'b', order)
        : applyOrder('rh.last_opened_at DESC, rh.open_count DESC, b.id DESC', order);
      const pageSql = `
        SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo, b.ext, b.lang, b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted,
               rh.last_opened_at AS lastOpenedAt, rh.open_count AS openCount,
               COALESCE(rp.progress, 0) AS readProgress
        FROM (
          SELECT rh.book_id, MAX(rh.last_opened_at) AS last_opened_at, SUM(COALESCE(rh.open_count, 0)) AS open_count
          FROM reading_history rh
          WHERE rh.username = ?
            AND NOT EXISTS (
              SELECT 1 FROM read_books rb
              WHERE rb.username = rh.username AND rb.book_id = rh.book_id
            )
          GROUP BY rh.book_id
        ) rh
        JOIN active_books b ON b.id = rh.book_id
        LEFT JOIN reading_positions rp ON rp.book_id = b.id AND rp.username = ?
        ORDER BY ${orderBy}
        LIMIT ? OFFSET ?
      `;
      return readLibraryPage(countSql, [normalizedUsername], pageSql,
        [normalizedUsername, normalizedUsername, pageSize, offset], background, rows => {
          const items = rows.map(mapBookListRow);
          withKosyncReadProgress(normalizedUsername, items);
          attachSeriesListsToBooks(items);
          attachCachedAnnotationsToBooks(items);
          return items;
        });
    }

    if (view === 'following') {
      return getFollowingNewBooks(username, { page, pageSize, lang, langs, background });
    }

    if (view === 'want') {
      const normalizedUsername = String(username || '').trim();
      if (!normalizedUsername) {
        return { total: 0, items: [] };
      }
      /* Opened / read books are also removed by recordReadingHistory / toggleReadBook; the
         NOT EXISTS guards cover read marks made elsewhere (e.g. progress ≥ 99 in the reader). */
      const wantFilter = `
        w.username = ?
        AND NOT EXISTS (SELECT 1 FROM read_books rb WHERE rb.username = w.username AND rb.book_id = w.book_id)
        AND NOT EXISTS (SELECT 1 FROM reading_history rh WHERE rh.username = w.username AND rh.book_id = w.book_id)`;
      const countSql = `
        SELECT COUNT(*) AS count
        FROM want_to_read w
        JOIN active_books b ON b.id = w.book_id
        WHERE ${wantFilter}
      `;
      const orderBy = sort === 'rating'
        ? applyOrder('b.lib_rate DESC, b.title_sort ASC, b.id DESC', order)
        : sort === 'title'
          ? applyOrder('b.title_sort ASC, b.id ASC', order)
          : sort === 'author'
            ? applyOrder('b.author_sort ASC, b.title_sort ASC, b.id ASC', order)
            : sort === 'series'
              ? resolveBookAliasSort('series', 'b', order)
            : applyOrder('w.created_at DESC, b.id DESC', order);
      const pageSql = `
        SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo, b.ext, b.lang, b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted
        FROM want_to_read w
        JOIN active_books b ON b.id = w.book_id
        WHERE ${wantFilter}
        ORDER BY ${orderBy}
        LIMIT ? OFFSET ?
      `;
      return readLibraryPage(countSql, [normalizedUsername], pageSql,
        [normalizedUsername, pageSize, offset], background, rows => {
          const items = rows.map(mapBookListRow);
          attachSeriesListsToBooks(items);
          attachCachedAnnotationsToBooks(items);
          return items;
        });
    }

    /* «Мои оценки»: books the user rated, best first; each item carries `myRating` (1–5). */
    if (view === 'rated') {
      const normalizedUsername = String(username || '').trim();
      if (!normalizedUsername) {
        return { total: 0, items: [] };
      }
      const countSql = `
        SELECT COUNT(*) AS count
        FROM book_ratings r
        JOIN active_books b ON b.id = r.book_id
        WHERE r.username = ?
      `;
      const orderBy = sort === 'title'
        ? applyOrder('b.title_sort ASC, b.id ASC', order)
        : sort === 'author'
          ? applyOrder('b.author_sort ASC, b.title_sort ASC, b.id ASC', order)
          : sort === 'series'
            ? resolveBookAliasSort('series', 'b', order)
          : sort === 'recent'
            ? applyOrder('r.created_at DESC, b.id DESC', order)
            : applyOrder('r.rating DESC, r.created_at DESC, b.id DESC', order);
      const pageSql = `
        SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo, b.ext, b.lang, b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted,
          r.rating AS myRating
        FROM book_ratings r
        JOIN active_books b ON b.id = r.book_id
        WHERE r.username = ?
        ORDER BY ${orderBy}
        LIMIT ? OFFSET ?
      `;
      return readLibraryPage(countSql, [normalizedUsername], pageSql,
        [normalizedUsername, pageSize, offset], background, rows => {
          const items = rows.map((row) => ({ ...mapBookListRow(row), myRating: Number(row.myRating) || 0 }));
          attachSeriesListsToBooks(items);
          attachCachedAnnotationsToBooks(items);
          return items;
        });
    }

    if (view === 'read') {
      const normalizedUsername = String(username || '').trim();
      if (!normalizedUsername) {
        return { total: 0, items: [] };
      }

      if (type === 'series') {
        const readSeriesCte = `
          WITH candidate_series AS (
            SELECT DISTINCT sc.id AS series_id, sc.name AS name
            FROM read_books rb
            JOIN active_books ab ON ab.id = rb.book_id
            JOIN book_series bs ON bs.book_id = rb.book_id
            JOIN series_catalog sc ON sc.id = bs.series_id
            WHERE rb.username = ?
          ),
          volumes AS (
            SELECT bs.series_id AS series_id,
                   COALESCE(NULLIF(bs.series_no, ''), COALESCE(b.series_no, '')) AS volume_no,
                   COALESCE(NULLIF(b.title_sort, ''), LOWER(COALESCE(b.title, ''))) AS title_key,
                   MAX(CASE WHEN rb.book_id IS NOT NULL THEN 1 ELSE 0 END) AS is_read,
                   COUNT(*) AS edition_count
            FROM book_series bs
            JOIN active_books b ON b.id = bs.book_id
            LEFT JOIN read_books rb ON rb.username = ? AND rb.book_id = b.id
            WHERE bs.series_id IN (SELECT series_id FROM candidate_series)
            GROUP BY bs.series_id,
                     COALESCE(NULLIF(bs.series_no, ''), COALESCE(b.series_no, '')),
                     COALESCE(NULLIF(b.title_sort, ''), LOWER(COALESCE(b.title, '')))
          ),
          completed_series AS (
            SELECT v.series_id AS series_id, SUM(v.edition_count) AS book_count
            FROM volumes v
            GROUP BY v.series_id
            HAVING MIN(v.is_read) = 1
          )
        `;
        const countSql = `${readSeriesCte} SELECT COUNT(*) AS count FROM completed_series`;
        const pageSql = `
          ${readSeriesCte}
          SELECT cs.name AS name, comp.book_count AS bookCount
          FROM candidate_series cs
          JOIN completed_series comp ON comp.series_id = cs.series_id
          ORDER BY cs.name COLLATE NOCASE
          LIMIT ? OFFSET ?
        `;
        const params = [normalizedUsername, normalizedUsername];
        return readLibraryPage(countSql, params, pageSql, [...params, pageSize, offset],
          background, rows => rows, 'series');
      }

      const countSql = `
        SELECT COUNT(*) AS count
        FROM read_books rb
        JOIN active_books b ON b.id = rb.book_id
        WHERE rb.username = ?
      `;

      const orderBy = ['title', 'author', 'series', 'rating'].includes(sort)
        ? resolveBookAliasSort(sort, 'b', order)
        : applyOrder('rb.created_at DESC', order);
      const pageSql = `
        SELECT rb.created_at AS readAt, b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo, b.ext, b.lang, b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted
        FROM read_books rb
        JOIN active_books b ON b.id = rb.book_id
        WHERE rb.username = ?
        ORDER BY ${orderBy}, b.id
        LIMIT ? OFFSET ?
      `;
      return readLibraryPage(countSql, [normalizedUsername], pageSql,
        [normalizedUsername, pageSize, offset], background, rows => {
          const items = rows.map(row => ({ ...mapBookListRow(row), readAt: row.readAt }));
          attachSeriesListsToBooks(items);
          return items;
        });
    }

    // Новинки: окно по created_at + те же additive-фильтры, что у /api/catalog.
    return getRecentArrivals({ groupEditions, page, pageSize, sort, order, genre, genreMode, lang, langs, format, year, minRate, hasSeries, hideReadUser }, { background });
  }

  return {
    resetStatements,
    warmRecentLanguages,
    clearRecentCutoffMemo,
    invalidateRecentTotalsForUser: invalidateRecentTotalsForUserLocal,
    resolveRecentCatalogCutoff,
    attachCachedAnnotationsToBooks,
    getRecentArrivals,
    listRecentSectionGenres,
    listGenresForBookIds,
    getLibrarySections,
    hasContinueBooks,
    getLibraryView
  };
}
