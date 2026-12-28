import { editionKey } from './editions.js';
import { queryAsync } from './services/query-pool.js';
import { db } from './db.js';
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
  return db.prepare(`
    SELECT b.id, b.title, b.authors, b.series, b.series_no AS seriesNo, rb.created_at AS readAt
    FROM read_books rb JOIN active_books b ON b.id = rb.book_id
    WHERE rb.username = ? ORDER BY rb.created_at DESC, b.id
  `).all(username);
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
    _recentCutoffMemo = null;
    _stmtLibSections = null;
    _stmtLibSectionsLang.clear();
    _stmtHasContinue = null;
    _stmtContinueCount = null;
    _stmtReadSeriesCount = null;
    _stmtReadSeriesItems = null;
    _stmtReadViewCount = null;
    _stmtWantViewCount = null;
    _stmtRatedViewCount = null;
  }

  /**
   * Novinki window in days, relative to the newest first-added `books.created_at`
   * in the DB (not wall-clock — offline dumps stay meaningful after import).
   */
  const RECENT_ARRIVAL_WINDOW_DAYS = 30;


  let _recentCutoffMemo = null;

  function invalidateRecentTotalsForUserLocal(username) {
    const u = String(username || '').trim();
    if (!u || !_recentCutoffMemo?.totals?.size) return;
    const quoted = JSON.stringify(u);
    for (const key of [..._recentCutoffMemo.totals.keys()]) {
      if (!key.includes('read_books rb WHERE rb.username = ?') || !key.includes(quoted)) continue;
      _recentCutoffMemo.totals.delete(key);
    }
  }
  _recentTotalsInvalidators.add(invalidateRecentTotalsForUserLocal);

  /* Самая новая дата каталога меняется только при индексации; memo сбрасывается вместе
     с prepared statements (view rebuild) и по TTL — иначе это полный скан на каждую страницу новинок. */
  function resolveRecentCatalogCutoff() {
    if (_recentCutoffMemo && (Date.now() - _recentCutoffMemo.at) < PAGE_CACHE_TTL_MS) return _recentCutoffMemo.bounds;
    const maxStamp = db.prepare(`
      SELECT MAX(SUBSTR(created_at, 1, 19)) AS ts
      FROM active_books
      WHERE ${ADDED_AT_PRED()}
    `).get()?.ts;
    const maxDate = maxStamp ? maxStamp.slice(0, 10) : null;
    const cutoff = maxDate
      ? db.prepare(`SELECT date(?, ?) AS d`).get(maxDate, `-${RECENT_ARRIVAL_WINDOW_DAYS} days`)?.d
      : null;
    const bounds = maxDate && cutoff ? { maxDate, maxStamp, cutoff, cutoffStamp: `${cutoff} 00:00:00` } : null;
    _recentCutoffMemo = { bounds, at: Date.now(), totals: new Map() };
    return bounds;
  }

  /**
   * Books newly added to the catalog (`books.created_at`), not the full library / reindex stamp.
   * Additive catalog filters: genre (OR), lang, format, year, minRate, hasSeries.
   */
  function getRecentArrivals({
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
  } = {}, { background = false } = {}) {
    const limit = Math.max(1, Math.min(100, Math.floor(Number(pageSize) || 24)));
    const offset = (Math.max(1, Math.floor(Number(page) || 1)) - 1) * limit;
    const bounds = resolveRecentCatalogCutoff();
    if (!bounds) return { total: 0, items: [], cutoff: null, cutoffStamp: null };

    const whereParts = [`${ADDED_AT_PRED('b')}`, 'SUBSTR(b.created_at, 1, 19) >= ?'];
    const whereParams = [bounds.cutoffStamp];
    const genreFilter = buildGenreFilterSql(genre, genreMode);
    if (genreFilter) {
      whereParts.push(genreFilter.where.replace(/active_books\./g, 'b.'));
      whereParams.push(...genreFilter.params);
    }
    for (const ef of buildCatalogExtraFilters({ lang, langs, format, year, minRate, hasSeries, hideReadUser })) {
      // unary plus: keep the planner on the narrow date index (idx_books_lang scanned 540k rows, 1 s, same answer)
      whereParts.push(ef.where.replace(/active_books\./g, 'b.').replace(/\bb\.lang\b/g, '+b.lang'));
      whereParams.push(...ef.params);
    }
    const whereSql = whereParts.join(' AND ');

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
    // OPDS pages are ungrouped. Keep the bounded streaming edition path for grouped callers.
    background = background && !groupEditions && !hideReadUser;
    const totals = _recentCutoffMemo?.totals;
    const totalKey = `${groupEditions ? 'g' : 'p'}|${whereSql}|${JSON.stringify(whereParams)}`;
    const cachedTotal = totals?.get(totalKey);
    function readPage(total) {
      if (!total || offset >= total) return { total, items: [], cutoff: bounds.cutoff, cutoffStamp: bounds.cutoffStamp };
      if (background) {
        return queryAsync(pageSql, [...whereParams, limit, offset], { lane: 'heavy' })
          .then(rows => finish(rows.map(mapBookListRow), total));
      }
      return readLocalPage(total);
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
    if (background) return queryAsync(countSql, whereParams, { mode: 'get', lane: 'heavy' }).then(counted);
    return counted(db.prepare(countSql).get(...whereParams));

    function readLocalPage(total) {
      const streamRecent = groupEditions
        && (sort === 'recent' || !sort)
        && listOrderBy === 'SUBSTR(b.created_at, 1, 19) DESC, b.id DESC';
      let items;
      if (streamRecent) {
        /* Do not GROUP BY the 30-day window (after an import it is the whole catalog) just to
           show one page: walk idx_books_created_at19 in display order, keep the first (newest)
           edition per work and stop once the requested page is full. */
        const rows = db.prepare(`
          SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo, b.ext, b.lang,
                 b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted,
                 ${editionKey('b')} AS __workKey
          FROM active_books b
          WHERE ${whereSql}
          ORDER BY ${listOrderBy}
        `).iterate(...whereParams);
        const seen = new Set();
        let skipped = 0;
        items = [];
        for (const row of rows) {
          if (seen.has(row.__workKey)) continue;
          seen.add(row.__workKey);
          if (skipped < offset) { skipped += 1; continue; }
          const { __workKey, ...bookRow } = row;
          items.push(mapBookListRow(bookRow));
          if (items.length >= limit) break;
        }
      } else {
        items = db.prepare(pageSql).all(...whereParams, limit, offset).map(mapBookListRow);
      }
      if (groupEditions && !streamRecent) for (const book of items) delete book.newestKey;
      return finish(items, total);
    }

    function finish(items, total) {
      attachSeriesListsToBooks(items);
      attachCachedAnnotationsToBooks(items);
      return { total, items, cutoff: bounds.cutoff, cutoffStamp: bounds.cutoffStamp };
    }
  }

  /** Genres that actually appear in the novinki window, with counts from that window. */
  function listRecentSectionGenres({
    lang = '',
    langs = null,
    format = '',
    year = 0,
    minRate = 0,
    hasSeries = null
  } = {}) {
    const bounds = resolveRecentCatalogCutoff();
    if (!bounds) return [];

    const whereParts = [`${ADDED_AT_PRED('b')}`, 'SUBSTR(b.created_at, 1, 19) >= ?'];
    const whereParams = [bounds.cutoffStamp];
    for (const ef of buildCatalogExtraFilters({ lang, langs, format, year, minRate, hasSeries })) {
      whereParts.push(ef.where.replace(/active_books\./g, 'b.').replace(/\bb\.lang\b/g, '+b.lang'));
      whereParams.push(...ef.params);
    }

    const excludedSet = getExcludedGenreSet();
    const rows = db.prepare(`
      SELECT g.name AS name,
             COALESCE(g.display_name, g.name) AS displayName,
             COUNT(DISTINCT bg.book_id) AS bookCount
      FROM active_books b
      JOIN book_genres bg ON bg.book_id = b.id
      JOIN genres_catalog g ON g.id = bg.genre_id
      WHERE ${whereParts.join(' AND ')}
      GROUP BY g.id
    `).all(...whereParams);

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
  function getLibrarySections({ langs = null } = {}) {
    const POOL_SIZE = 200;
    const bounds = resolveRecentCatalogCutoff();
    if (!bounds) {
      return { newest: [], titles: [], authors: [], series: [], genres: [], languages: [], cutoff: null, cutoffStamp: null };
    }
    const languageClause = languageFilterClause('active_books.lang', '', langs);
    const sectionsSql = (languageWhere) => `
      SELECT id, title, authors, genres, series, series_no AS seriesNo, ext, lang, lib_rate AS libRate, archive_name AS archiveName,
             ${editionKey('active_books')} AS workKey
      FROM active_books
      WHERE ${ADDED_AT_PRED()} AND SUBSTR(created_at, 1, 19) >= ?
        ${languageWhere ? `AND ${languageWhere}` : ''}
      ORDER BY SUBSTR(created_at, 1, 19) DESC, id DESC
    `;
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
    const seen = new Set();
    const pool = [];
    for (const row of stmt.iterate(bounds.cutoffStamp, ...(languageClause?.params || []))) {
      if (seen.has(row.workKey)) continue;
      seen.add(row.workKey);
      pool.push(mapBookListRow(row));
      if (pool.length >= POOL_SIZE) break;
    }
    return {
      newest: pool, cutoff: bounds.cutoff, cutoffStamp: bounds.cutoffStamp,
      titles: [],
      authors: [],
      series: [],
      genres: [],
      languages: []
    };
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

  let _stmtContinueCount = null;
  let _stmtReadSeriesCount = null;
  let _stmtReadSeriesItems = null;
  let _stmtReadViewCount = null;
  let _stmtWantViewCount = null;
  let _stmtRatedViewCount = null;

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
  } = {}) {
    const offset = (page - 1) * pageSize;

    if (view === 'continue') {
      const normalizedUsername = String(username || '').trim();
      if (!normalizedUsername) {
        return { total: 0, items: [] };
      }

      _stmtContinueCount ??= db.prepare(`
        SELECT COUNT(DISTINCT rh.book_id) AS count
        FROM reading_history rh
        JOIN active_books b ON b.id = rh.book_id
        WHERE rh.username = ?
          AND NOT EXISTS (
            SELECT 1 FROM read_books rb
            WHERE rb.username = rh.username AND rb.book_id = rh.book_id
          )
      `);
      const total = _stmtContinueCount.get(normalizedUsername).count;

      const orderBy = ['title', 'author', 'series', 'rating'].includes(sort)
        ? resolveBookAliasSort(sort, 'b', order)
        : applyOrder('rh.last_opened_at DESC, rh.open_count DESC, b.id DESC', order);
      const items = db.prepare(`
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
      `).all(normalizedUsername, normalizedUsername, pageSize, offset).map(mapBookListRow);
      withKosyncReadProgress(normalizedUsername, items);
      attachSeriesListsToBooks(items);
      attachCachedAnnotationsToBooks(items);
      return { total, items };
    }

    if (view === 'following') {
      return getFollowingNewBooks(username, { page, pageSize, lang, langs });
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
      _stmtWantViewCount ??= db.prepare(`
        SELECT COUNT(*) AS count
        FROM want_to_read w
        JOIN active_books b ON b.id = w.book_id
        WHERE ${wantFilter}
      `);
      const total = _stmtWantViewCount.get(normalizedUsername).count;
      const orderBy = sort === 'rating'
        ? applyOrder('b.lib_rate DESC, b.title_sort ASC, b.id DESC', order)
        : sort === 'title'
          ? applyOrder('b.title_sort ASC, b.id ASC', order)
          : sort === 'author'
            ? applyOrder('b.author_sort ASC, b.title_sort ASC, b.id ASC', order)
            : sort === 'series'
              ? resolveBookAliasSort('series', 'b', order)
            : applyOrder('w.created_at DESC, b.id DESC', order);
      const items = db.prepare(`
        SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo, b.ext, b.lang, b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted
        FROM want_to_read w
        JOIN active_books b ON b.id = w.book_id
        WHERE ${wantFilter}
        ORDER BY ${orderBy}
        LIMIT ? OFFSET ?
      `).all(normalizedUsername, pageSize, offset).map(mapBookListRow);
      attachSeriesListsToBooks(items);
      attachCachedAnnotationsToBooks(items);
      return { total, items };
    }

    /* «Мои оценки»: books the user rated, best first; each item carries `myRating` (1–5). */
    if (view === 'rated') {
      const normalizedUsername = String(username || '').trim();
      if (!normalizedUsername) {
        return { total: 0, items: [] };
      }
      _stmtRatedViewCount ??= db.prepare(`
        SELECT COUNT(*) AS count
        FROM book_ratings r
        JOIN active_books b ON b.id = r.book_id
        WHERE r.username = ?
      `);
      const total = _stmtRatedViewCount.get(normalizedUsername).count;
      const orderBy = sort === 'title'
        ? applyOrder('b.title_sort ASC, b.id ASC', order)
        : sort === 'author'
          ? applyOrder('b.author_sort ASC, b.title_sort ASC, b.id ASC', order)
          : sort === 'series'
            ? resolveBookAliasSort('series', 'b', order)
          : sort === 'recent'
            ? applyOrder('r.created_at DESC, b.id DESC', order)
            : applyOrder('r.rating DESC, r.created_at DESC, b.id DESC', order);
      const items = db.prepare(`
        SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo, b.ext, b.lang, b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted,
          r.rating AS myRating
        FROM book_ratings r
        JOIN active_books b ON b.id = r.book_id
        WHERE r.username = ?
        ORDER BY ${orderBy}
        LIMIT ? OFFSET ?
      `).all(normalizedUsername, pageSize, offset).map((row) => ({ ...mapBookListRow(row), myRating: Number(row.myRating) || 0 }));
      attachSeriesListsToBooks(items);
      attachCachedAnnotationsToBooks(items);
      return { total, items };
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
        _stmtReadSeriesCount ??= db.prepare(`
          ${readSeriesCte}
          SELECT COUNT(*) AS count
          FROM completed_series
        `);
        const totalRow = _stmtReadSeriesCount.get(normalizedUsername, normalizedUsername);

        _stmtReadSeriesItems ??= db.prepare(`
          ${readSeriesCte}
          SELECT cs.name AS name, comp.book_count AS bookCount
          FROM candidate_series cs
          JOIN completed_series comp ON comp.series_id = cs.series_id
          ORDER BY cs.name COLLATE NOCASE
          LIMIT ? OFFSET ?
        `);
        const items = _stmtReadSeriesItems.all(normalizedUsername, normalizedUsername, pageSize, offset);

        return { total: totalRow.count, items, itemType: 'series' };
      }

      _stmtReadViewCount ??= db.prepare(`
        SELECT COUNT(*) AS count
        FROM read_books rb
        JOIN active_books b ON b.id = rb.book_id
        WHERE rb.username = ?
      `);
      const total = _stmtReadViewCount.get(normalizedUsername).count;

      const orderBy = ['title', 'author', 'series', 'rating'].includes(sort)
        ? resolveBookAliasSort(sort, 'b', order)
        : applyOrder('rb.created_at DESC', order);
      const items = db.prepare(`
        SELECT rb.created_at AS readAt, b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo, b.ext, b.lang, b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted
        FROM read_books rb
        JOIN active_books b ON b.id = rb.book_id
        WHERE rb.username = ?
        ORDER BY ${orderBy}, b.id
        LIMIT ? OFFSET ?
      `).all(normalizedUsername, pageSize, offset).map(row => ({ ...mapBookListRow(row), readAt: row.readAt }));
      attachSeriesListsToBooks(items);
      return { total, items };
    }

    // Новинки: окно по created_at + те же additive-фильтры, что у /api/catalog.
    return getRecentArrivals({ groupEditions, page, pageSize, sort, order, genre, genreMode, lang, langs, format, year, minRate, hasSeries, hideReadUser });
  }

  return {
    resetStatements,
    clearRecentCutoffMemo: () => { _recentCutoffMemo = null; },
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
