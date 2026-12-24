import { db, setSetting, deleteReadingHistoryEntry, touchUserReaderRevision, invalidateReadCache, getReadBooksCount, recordUserActivity } from './db.js';
import { getKosyncPercentMap } from './kosync.js';
import { languageFilterClause } from './user-content-langs.js';
import { authorSortKey, authorDisplayName, authorSearchName, seriesCatalogKey, seriesDisplayName, seriesSearchName, seriesSortName, withAuthorDisplayNames } from './catalog-normalize.js';
import { createSortKey, normalizeText } from './text-normalize.js';
import { withGenreNameEn } from './genre-map.js';
import { invalidateAllRecommendations } from './services/recommendations.js';
import {
  resolvePendingFavoritesForAuthors,
  resolvePendingFavoritesForSeries
} from './services/pending-favorites.js';

const LOCAL_READER_BOOK_ID = /^local:[a-f0-9]{64}$/;

export function createInpxPersonalStore({
  mapBookListRow,
  resolveAuthorName,
  resolveSeriesCatalogName,
  normalizeSeriesNo,
  getRuntimeQueryCacheGeneration,
  readTimedCache,
  writeTimedCache,
  FACET_SUMMARY_CACHE_TTL_MS,
  getSeriesCatalogDisplayName,
  getAllBookIdsByFacet,
  getBookById
}) {
  let _stmtRecordHistoryUser = null;
  let _stmtRecordHistoryUpsert = null;
  let _stmtRecordHistoryExists = null;
  function recordReadingHistory(username, bookId) {
    _stmtRecordHistoryUser ??= db.prepare(`
      INSERT INTO users(username) VALUES(?)
      ON CONFLICT(username) DO NOTHING
    `);
    _stmtRecordHistoryUser.run(username);

    _stmtRecordHistoryExists ??= db.prepare('SELECT 1 FROM reading_history WHERE username = ? AND book_id = ?');
    const existed = Boolean(_stmtRecordHistoryExists.get(username, bookId));
    _stmtRecordHistoryUpsert ??= db.prepare(`
      INSERT INTO reading_history(username, book_id, last_opened_at, open_count)
      VALUES(?, ?, CURRENT_TIMESTAMP, 1)
      ON CONFLICT(username, book_id) DO UPDATE SET
        last_opened_at = CURRENT_TIMESTAMP,
        open_count = reading_history.open_count + 1
    `);
    _stmtRecordHistoryUpsert.run(username, bookId);
    if (!existed) recordUserActivity(username, 'open_book', { bookId });
    removeWantToRead(username, bookId);
    touchUserReaderRevision(username, 'reading_history_rev');
  }

  let _stmtGetReadHistory = null;
  let _stmtGetReadHistoryActive = null;
  /**
   * История открытий для «Читаю» / профиля.
   * @param {{ excludeRead?: boolean }} [opts] — по умолчанию скрывает «Прочитано»
   *   (для рекомендаций передайте excludeRead: false).
   */
  function getReadingHistory(username, limit = 20, { excludeRead = true } = {}) {
    if (!excludeRead) {
      _stmtGetReadHistory ??= db.prepare(`
        SELECT b.id, b.title, b.authors, b.ext, b.series, b.series_no AS seriesNo,
               b.lib_rate AS libRate,
               rh.last_opened_at AS lastOpenedAt, rh.open_count AS openCount,
               COALESCE(rp.progress, 0) AS readProgress
        FROM reading_history rh
        JOIN active_books b ON b.id = rh.book_id
        LEFT JOIN reading_positions rp ON rp.book_id = b.id AND rp.username = ?
        WHERE rh.username = ?
        ORDER BY rh.last_opened_at DESC
        LIMIT ?
      `);
      return withKosyncReadProgress(username, _stmtGetReadHistory.all(username, username, limit));
    }
    _stmtGetReadHistoryActive ??= db.prepare(`
      SELECT b.id, b.title, b.authors, b.ext, b.series, b.series_no AS seriesNo,
             b.lib_rate AS libRate,
             rh.last_opened_at AS lastOpenedAt, rh.open_count AS openCount,
             COALESCE(rp.progress, 0) AS readProgress
      FROM reading_history rh
      JOIN active_books b ON b.id = rh.book_id
      LEFT JOIN reading_positions rp ON rp.book_id = b.id AND rp.username = ?
      WHERE rh.username = ?
        AND NOT EXISTS (
          SELECT 1 FROM read_books rb
          WHERE rb.username = rh.username AND rb.book_id = rh.book_id
        )
      ORDER BY rh.last_opened_at DESC
      LIMIT ?
    `);
    return withKosyncReadProgress(username, _stmtGetReadHistoryActive.all(username, username, limit));
  }

  /** `readProgress` of list rows = max(own reader, KOReader via KOSync). Mutates and returns `items`. */
  function withKosyncReadProgress(username, items) {
    if (!username || !items?.length) return items;
    const kosync = getKosyncPercentMap(username, items.map((item) => item.id));
    if (!kosync.size) return items;
    for (const item of items) {
      const pct = kosync.get(String(item.id));
      if (pct > (Number(item.readProgress) || 0)) item.readProgress = pct;
    }
    return items;
  }

  /**
   * KOReader pushed progress for a book downloaded through the server (KOSync):
   * the book goes to «Читаю» like an opened one. `last_opened_at` moves at most every
   * 5 minutes (KOReader pushes on page turns), `open_count` is not bumped.
   * @returns {boolean} the history row changed
   */
  let _stmtKosyncHistory = null;
  function recordKosyncReading(username, bookId) {
    _stmtKosyncHistory ??= db.prepare(`
      INSERT INTO reading_history(username, book_id, last_opened_at, open_count)
      VALUES(?, ?, CURRENT_TIMESTAMP, 1)
      ON CONFLICT(username, book_id) DO UPDATE SET last_opened_at = CURRENT_TIMESTAMP
      WHERE julianday(reading_history.last_opened_at) IS NULL
         OR julianday(reading_history.last_opened_at) < julianday('now', '-5 minutes')
    `);
    db.prepare('INSERT OR IGNORE INTO users(username) VALUES(?)').run(username);
    const changed = _stmtKosyncHistory.run(username, bookId).changes > 0;
    if (changed) {
      removeWantToRead(username, bookId);
      touchUserReaderRevision(username, 'reading_history_rev');
    }
    return changed;
  }

  function toggleFavoriteAuthor(username, authorName) {
    const resolvedName = resolveAuthorName(authorName);
    if (!resolvedName) {
      return null;
    }

    const author = db.prepare('SELECT id, name, display_name FROM authors WHERE name = ?').get(resolvedName);
    if (!author) {
      return null;
    }
    // A restored favorite may still be waiting by name (e.g. the catalog was indexed after it).
    resolvePendingFavoritesForAuthors([author], username);

    db.prepare(`
      INSERT INTO users(username) VALUES(?)
      ON CONFLICT(username) DO NOTHING
    `).run(username);

    const exists = db.prepare('SELECT 1 FROM favorite_authors WHERE username = ? AND author_id = ?').get(username, author.id);
    if (exists) {
      db.prepare('DELETE FROM favorite_authors WHERE username = ? AND author_id = ?').run(username, author.id);
      return false;
    }

    db.prepare('INSERT INTO favorite_authors(username, author_id) VALUES(?, ?)').run(username, author.id);
    return true;
  }

  function toggleFavoriteSeries(username, seriesName) {
    const resolved = resolveSeriesCatalogName(String(seriesName || ''));
    const series = db.prepare('SELECT id, name, display_name FROM series_catalog WHERE name = ?').get(resolved);
    if (!series) {
      return null;
    }
    resolvePendingFavoritesForSeries([series], username);

    db.prepare(`
      INSERT INTO users(username) VALUES(?)
      ON CONFLICT(username) DO NOTHING
    `).run(username);

    const exists = db.prepare('SELECT 1 FROM favorite_series WHERE username = ? AND series_id = ?').get(username, series.id);
    if (exists) {
      db.prepare('DELETE FROM favorite_series WHERE username = ? AND series_id = ?').run(username, series.id);
      return false;
    }

    db.prepare('INSERT INTO favorite_series(username, series_id) VALUES(?, ?)').run(username, series.id);
    return true;
  }

  const FAVORITE_SERIES_COVERS = 6;

  function getFavoriteAuthors(username, limit = 20, sort = 'name', order = '') {
    const orderMap = {
      name: `COALESCE(a.display_name, a.name) COLLATE NOCASE ASC`,
      count: 'bookCount DESC',
      date: 'fa.created_at DESC'
    };
    let orderBy = orderMap[sort] || orderMap.name;
    if (order === 'asc' || order === 'desc') {
      const firstMatch = orderBy.match(/\b(ASC|DESC)\b/);
      const natural = firstMatch ? firstMatch[1] : 'ASC';
      if (natural !== order.toUpperCase()) {
        orderBy = orderBy.replace(/\bASC\b/, '#ASC#').replace(/\bDESC\b/, '#DESC#')
          .replace('#ASC#', 'DESC').replace('#DESC#', 'ASC');
      }
    }
    /* bookCount = precomputed authors.book_count (refreshCatalogBookCounts / adjustCatalogCountsForBook): counting
       the author's books through active_books read every book row of every favorite — 55 authors took 74 s on a
       3 GB Docker host with a cold page cache. The picture of an author is his portrait or a placeholder (clients
       ask /api/authors/portrait), never a book cover, so `coverBookId` is kept in the payload only as null. */
    return db.prepare(`
      SELECT a.name, COALESCE(a.display_name, a.name) AS displayName,
             COALESCE(a.book_count, 0) AS bookCount,
             NULL AS coverBookId
      FROM favorite_authors fa
      JOIN authors a ON a.id = fa.author_id
      WHERE fa.username = ?
      ORDER BY ${orderBy}
      LIMIT ?
    `).all(username, limit);
  }

  function getFavoriteSeries(username, limit = 20, sort = 'name', order = '') {
    const orderMap = {
      name: `COALESCE(s.display_name, s.name) COLLATE NOCASE ASC`,
      count: 'bookCount DESC',
      date: 'fs.created_at DESC'
    };
    let orderBy = orderMap[sort] || orderMap.name;
    if (order === 'asc' || order === 'desc') {
      const firstMatch = orderBy.match(/\b(ASC|DESC)\b/);
      const natural = firstMatch ? firstMatch[1] : 'ASC';
      if (natural !== order.toUpperCase()) {
        orderBy = orderBy.replace(/\bASC\b/, '#ASC#').replace(/\bDESC\b/, '#DESC#')
          .replace('#ASC#', 'DESC').replace('#DESC#', 'ASC');
      }
    }
    const rows = db.prepare(`
      SELECT s.name, COALESCE(s.display_name, s.name) AS displayName,
             COALESCE(s.book_count, 0) AS bookCount,
             s.id AS seriesId
      FROM favorite_series fs
      JOIN series_catalog s ON s.id = fs.series_id
      WHERE fs.username = ?
      ORDER BY ${orderBy}
      LIMIT ?
    `).all(username, limit);
    /* A series is shown by the covers of its first FAVORITE_SERIES_COVERS volumes (lowest number first, unnumbered
       last): only book_series rows of the series are ordered, then the first few are checked against active_books —
       never the books of the whole series. */
    const firstVolumes = db.prepare(`
      SELECT book_id FROM book_series WHERE series_id = ?
      ORDER BY (series_no IS NULL OR TRIM(series_no) = ''), CAST(series_no AS REAL), book_id
      LIMIT ${FAVORITE_SERIES_COVERS * 4}
    `);
    const candidatesByRow = rows.map((row) => firstVolumes.all(row.seriesId).map((c) => c.book_id));
    const allCandidateIds = [...new Set(candidatesByRow.flat())];
    const activeSet = new Set();
    for (let i = 0; i < allCandidateIds.length; i += 500) {
      const chunk = allCandidateIds.slice(i, i + 500);
      const activeRows = db.prepare(`SELECT id FROM active_books WHERE id IN (${chunk.map(() => '?').join(',')})`).all(...chunk);
      for (const r of activeRows) activeSet.add(r.id);
    }
    for (let i = 0; i < rows.length; i++) {
      rows[i].previewBookIds = candidatesByRow[i]
        .filter((id) => activeSet.has(id))
        .slice(0, FAVORITE_SERIES_COVERS);
      delete rows[i].seriesId;
    }
    return rows;
  }

  /* Лёгкие версии — только имя и displayName, без подсчёта bookCount через JOIN на active_books */
  let _stmtFavAuthorsLight = null;
  function getFavoriteAuthorsLight(username, limit = 20) {
    _stmtFavAuthorsLight ??= db.prepare(`
      SELECT a.name, COALESCE(a.display_name, a.name) AS displayName
      FROM favorite_authors fa
      JOIN authors a ON a.id = fa.author_id
      WHERE fa.username = ?
      ORDER BY COALESCE(a.display_name, a.name) COLLATE NOCASE ASC
      LIMIT ?
    `);
    return _stmtFavAuthorsLight.all(username, limit);
  }

  let _stmtFavSeriesLight = null;
  function getFavoriteSeriesLight(username, limit = 20) {
    _stmtFavSeriesLight ??= db.prepare(`
      SELECT s.name, COALESCE(s.display_name, s.name) AS displayName
      FROM favorite_series fs
      JOIN series_catalog s ON s.id = fs.series_id
      WHERE fs.username = ?
      ORDER BY COALESCE(s.display_name, s.name) COLLATE NOCASE ASC
      LIMIT ?
    `);
    return _stmtFavSeriesLight.all(username, limit);
  }

  let _stmtIsFavAuthor = null;
  function isFavoriteAuthor(username, authorName) {
    const resolvedName = resolveAuthorName(authorName);
    if (!resolvedName) {
      return false;
    }

    _stmtIsFavAuthor ??= db.prepare(`
      SELECT 1
      FROM favorite_authors fa
      JOIN authors a ON a.id = fa.author_id
      WHERE fa.username = ? AND a.name = ?
    `);
    return Boolean(_stmtIsFavAuthor.get(username, resolvedName));
  }

  /**
   * «Не рекомендовать» автора. `on` = true/false sets the state, undefined toggles.
   * Returns the new state, or null for an unknown author.
   */
  function setNotRecommendedAuthor(username, authorName, on) {
    const resolvedName = resolveAuthorName(authorName);
    if (!resolvedName) {
      return null;
    }
    const exists = Boolean(db.prepare('SELECT 1 FROM not_recommended_authors WHERE username = ? AND author_name = ?').get(username, resolvedName));
    const next = typeof on === 'boolean' ? on : !exists;
    if (next && !exists) {
      db.prepare('INSERT OR IGNORE INTO not_recommended_authors(username, author_name) VALUES(?, ?)').run(username, resolvedName);
    } else if (!next && exists) {
      db.prepare('DELETE FROM not_recommended_authors WHERE username = ? AND author_name = ?').run(username, resolvedName);
    }
    return next;
  }

  function isNotRecommendedAuthor(username, authorName) {
    const resolvedName = resolveAuthorName(authorName);
    if (!resolvedName) {
      return false;
    }
    return Boolean(db.prepare('SELECT 1 FROM not_recommended_authors WHERE username = ? AND author_name = ?').get(username, resolvedName));
  }

  function getNotRecommendedAuthors(username) {
    return db.prepare(`
      SELECT author_name AS name FROM not_recommended_authors
      WHERE username = ?
      ORDER BY created_at DESC
      LIMIT 1000
    `).all(username).map((row) => ({ name: row.name, displayName: authorDisplayName(row.name) }));
  }

  /** Comparable key of one author value (book `authors` part or `authors.name`). */
  function authorMatchKey(value = '') {
    return createSortKey(authorSortKey(value));
  }

  let _stmtIsFavSeries = null;
  function isFavoriteSeries(username, seriesName) {
    const resolved = resolveSeriesCatalogName(String(seriesName || ''));
    _stmtIsFavSeries ??= db.prepare(`
      SELECT 1
      FROM favorite_series fs
      JOIN series_catalog s ON s.id = fs.series_id
      WHERE fs.username = ? AND s.name = ?
    `);
    return Boolean(_stmtIsFavSeries.get(username, resolved));
  }

  const _bookmarksOrderMap = {
    title: 'b.title COLLATE NOCASE ASC',
    author: `COALESCE(b.authors, '') COLLATE NOCASE ASC, b.title COLLATE NOCASE ASC`,
    date: 'bm.created_at DESC',
    rating: 'b.lib_rate DESC, b.title_sort ASC'
  };

  function applyListOrder(orderBy, order) {
    if (order !== 'asc' && order !== 'desc') return orderBy;
    const firstMatch = orderBy.match(/\b(ASC|DESC)\b/);
    if (!firstMatch || firstMatch[1] === order.toUpperCase()) return orderBy;
    return orderBy.replace(/\bASC\b/, '#ASC#').replace(/\bDESC\b/, '#DESC#')
      .replace('#ASC#', 'DESC').replace('#DESC#', 'ASC');
  }

  let _stmtBookmarksCount = null;
  function getBookmarksCount(username) {
    _stmtBookmarksCount ??= db.prepare(`
      SELECT COUNT(*) AS count
      FROM bookmarks bm
      JOIN active_books b ON b.id = bm.book_id
      WHERE bm.username = ?
    `);
    return Number(_stmtBookmarksCount.get(username)?.count || 0);
  }

  const _stmtBookmarksBySort = new Map();
  const _stmtBookmarksLimitedBySort = new Map();
  const _stmtBookmarksPagedBySort = new Map();

  function getBookmarksPage(username, { sort = 'date', order = '', page = 1, pageSize = 24 } = {}) {
    const orderBy = applyListOrder(_bookmarksOrderMap[sort] || _bookmarksOrderMap.date, order);
    const safePage = Math.max(1, Math.floor(Number(page) || 1));
    const safeSize = Math.max(1, Math.min(100, Math.floor(Number(pageSize) || 24)));
    const offset = (safePage - 1) * safeSize;
    let stmt = _stmtBookmarksPagedBySort.get(orderBy);
    if (!stmt) {
      stmt = db.prepare(`
        SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo,
               b.ext, b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted
        FROM bookmarks bm
        JOIN active_books b ON b.id = bm.book_id
        WHERE bm.username = ?
        ORDER BY ${orderBy}
        LIMIT ? OFFSET ?
      `);
      _stmtBookmarksPagedBySort.set(orderBy, stmt);
    }
    return {
      items: stmt.all(username, safeSize, offset).map(mapBookListRow),
      total: getBookmarksCount(username)
    };
  }

  function getBookmarks(username, sort = 'date', limit = 0) {
    const orderBy = _bookmarksOrderMap[sort] || _bookmarksOrderMap.date;
    if (limit > 0) {
      let stmt = _stmtBookmarksLimitedBySort.get(orderBy);
      if (!stmt) {
        stmt = db.prepare(`
          SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo,
                 b.ext, b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted
          FROM bookmarks bm
          JOIN active_books b ON b.id = bm.book_id
          WHERE bm.username = ?
          ORDER BY ${orderBy}
          LIMIT ?
        `);
        _stmtBookmarksLimitedBySort.set(orderBy, stmt);
      }
      return stmt.all(username, limit).map(mapBookListRow);
    }
    let stmt = _stmtBookmarksBySort.get(orderBy);
    if (!stmt) {
      stmt = db.prepare(`
        SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo,
               b.ext, b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted
        FROM bookmarks bm
        JOIN active_books b ON b.id = bm.book_id
        WHERE bm.username = ?
        ORDER BY ${orderBy}
      `);
      _stmtBookmarksBySort.set(orderBy, stmt);
    }
    return stmt.all(username).map(mapBookListRow);
  }

  let _stmtIsBookmarked = null;
  function isBookmarked(username, bookId) {
    _stmtIsBookmarked ??= db.prepare('SELECT 1 FROM bookmarks WHERE username = ? AND book_id = ?');
    return Boolean(_stmtIsBookmarked.get(username, bookId));
  }

  let _stmtIsBookRead = null;
  function isBookRead(username, bookId) {
    if (!_stmtIsBookRead) {
      _stmtIsBookRead = db.prepare('SELECT 1 FROM read_books WHERE username = ? AND book_id = ?');
    }
    return Boolean(_stmtIsBookRead.get(username, bookId));
  }

  let _stmtIsSeriesFullyRead = null;
  function isSeriesFullyRead(username, seriesName, langs = null) {
    if (!username || !seriesName) return false;
    const canonical = resolveSeriesCatalogName(String(seriesName));
    const progress = getSeriesReadingProgress(username, canonical, { langs });
    return Boolean(progress && progress.total > 0 && progress.read >= progress.total);
  }
  /**
   * Series reading progress for one user: «Прочитано N из M» and the next unread book in series
   * order. Editions of one volume (same number + title, e.g. FB2 and EPUB, or two languages) count
   * once — reading any of them marks the volume read, so «next» never points at another edition.
   */
  function getSeriesReadingProgress(username, seriesName, { langs = null, afterBookId = '' } = {}) {
    const u = String(username || '').trim();
    if (!u || !seriesName) return null;
    const volumes = listSeriesVolumes(u, seriesName, { langs, anchorBookId: afterBookId });
    const read = volumes.filter((v) => v.read).length;
    const anchorIndex = afterBookId ? volumes.findIndex(v => v.containsAnchor) : -1;
    const nextVol = afterBookId && anchorIndex < 0 ? null : volumes.slice(anchorIndex + 1).find(v => !v.read) || null;
    const numbers = [...new Set(volumes.map((v) => v.number).filter((n) => n != null))];
    // Started, unread volume read most recently («Продолжить» instead of the first unread one).
    const curVol = volumes
      .filter((v) => !v.read && v.progress > 0)
      .sort((a, b) => String(b.progressAt).localeCompare(String(a.progressAt)))[0] || null;
    return {
      total: volumes.length,
      read,
      // prevRead: the volume right before `next` is read («Читать следующую» only then).
      next: nextVol ? { id: nextVol.first.id, title: nextVol.first.title, seriesNo: normalizeSeriesNo(nextVol.first.seriesNo), prevRead: volumes.indexOf(nextVol) > 0 } : null,
      // Numbered volumes, for «Отметить прочитанным до тома N».
      numbers,
      // Some volume is in «Хочу прочитать» (series «Хочу прочитать» button state).
      want: volumes.some((v) => v.want),
      current: curVol
        ? { id: curVol.progressId, title: curVol.first.title, seriesNo: normalizeSeriesNo(curVol.first.seriesNo), progress: Math.round(curVol.progress * 10) / 10 }
        : null
    };
  }

  /**
   * Series «Хочу прочитать»: when a volume of the series is already in the list → remove every edition;
   * otherwise add one edition of each unread volume. → { want, added, removed }.
   */
  function toggleSeriesWantToRead(username, seriesName, { langs = null } = {}) {
    const u = String(username || '').trim();
    if (!u || !seriesName) return { want: false, added: 0, removed: 0 };
    const volumes = listSeriesVolumes(u, seriesName, { langs });
    if (volumes.some((v) => v.want)) {
      const removed = db.prepare(`
        DELETE FROM want_to_read WHERE username = ? AND book_id IN (
          SELECT bs.book_id FROM book_series bs JOIN series_catalog sc ON sc.id = bs.series_id WHERE sc.name = ?
        )
      `).run(u, resolveSeriesCatalogName(String(seriesName))).changes;
      return { want: false, added: 0, removed };
    }
    const ids = volumes.filter((v) => !v.read).map((v) => v.first.id);
    let added = 0;
    if (ids.length) {
      db.prepare('INSERT OR IGNORE INTO users(username) VALUES(?)').run(u);
      const insert = db.prepare('INSERT OR IGNORE INTO want_to_read(username, book_id) VALUES(?, ?)');
      db.transaction(() => {
        for (const id of ids) added += insert.run(u, id).changes;
      })();
    }
    return { want: ids.length > 0, added, removed: 0 };
  }

  /**
   * Mark every numbered volume ≤ upTo read (one edition per volume — editions of a volume count once
   * in the progress anyway). Already-read volumes are skipped. → { added, total, read }.
   */
  function markSeriesReadUpTo(username, seriesName, upTo, { langs = null } = {}) {
    const u = String(username || '').trim();
    const limit = Number(upTo);
    if (!u || !seriesName || !Number.isFinite(limit)) return { added: 0 };
    const volumes = listSeriesVolumes(u, seriesName, { langs });
    const ids = volumes
      .filter((v) => !v.read && v.number != null && v.number <= limit)
      .map((v) => v.first.id);
    const result = ids.length ? addReadBooksIfMissing(u, ids) : { added: 0 };
    return { added: result.added || 0 };
  }

  /** One volume = same series number + title (editions: formats, languages). Shared by progress and series info. */
  function seriesVolumeKey(row) {
    return `${String(row.seriesNo || '').trim()}|${String(row.titleSort || row.title || '').trim().toLowerCase()}`;
  }

  /**
   * Series page facts (web hero, Android series screen, `GET /api/series-info`): books, volumes (editions
   * count once, as in the progress), authors, genres, languages, INPX date year range. Every query starts
   * from the series row (`idx_book_series_series_id`), so cost is the size of the series, not the catalog.
   * Profile languages narrow everything like the progress block.
   */
  const seriesInfoCache = new Map();
  // Read separately from the language-specific facts. No negative entries in the
  // global settings cache and no stale description in another worker.
  let descriptionStmt;
  function getSeriesDescription(canonical) {
    descriptionStmt ??= db.prepare('SELECT value FROM settings WHERE key = ?');
    return descriptionStmt.get('series_description:' + canonical)?.value || '';
  }

  function saveSeriesDescription(canonical, text) {
    if (!db.prepare('SELECT 1 FROM series_catalog WHERE name = ?').get(canonical)) return false;
    setSetting('series_description:' + canonical, text);
    return true;
  }
  const SERIES_INFO_AUTHORS_MAX = 24;
  const SERIES_INFO_GENRES_MAX = 12;
  /**
   * Author's series → its first volume (the hero shows that book's annotation), else null. The founder = an author of
   * the first volume; it counts when he has the most books of the series and at least 20% of them: «Дозоры» (Лукьяненко
   * 23 of 70 next to 47 fan authors) qualifies, a publisher series («Библиотека приключений», «Мастера фантазии»)
   * does not.
   */
  const PERIODIC_SERIES_NAME_RE = /журнал|газет|альманах|антолог|magazine|anthology/i;
  /* Collection-type series («Повести», «Романы», «Рассказы», «Сборники», «Избранное» …): the first book's annotation
     describes that book, not the series. Whole words only (lookarounds), so «Романовы» stays an ordinary series. */
  const COLLECTION_SERIES_NAME_RE = /(?<![а-яёa-z])(повесть|повести|повестей|роман|романы|романов|рассказ|рассказы|рассказов|сборник|сборники|сборников|избранное|избранные|сочинения|собрание|стихи|стихотворения|поэмы|произведения|новеллы|очерки|пьесы|публицистика|novels|stories|collection|collected works)(?![а-яёa-z])/i;

  function seriesFounderFirstBookId(rows, authors, genres, displayName = '') {
    if (rows.length < 2 || !authors.length) return null;
    // Magazines / newspapers / anthologies: an issue's «annotation» is its table of contents.
    if (genres.some((g) => g.name === 'periodic') || PERIODIC_SERIES_NAME_RE.test(displayName)) return null;
    if (COLLECTION_SERIES_NAME_RE.test(displayName)) return null;
    // Magazines / anthologies list every contributor: more authors than books → not an author's series («Если [журнал]»).
    if (authors.length > rows.length) return null;
    const firstId = firstSeriesVolumeId(rows);
    if (!firstId) return null;
    const top = authors[0].bookCount;
    if (top * 5 < rows.length) return null;
    const leaders = new Set(authors.filter((a) => a.bookCount === top).map((a) => a.name));
    const firstAuthors = db.prepare(`
      SELECT a.name AS name FROM book_authors ba JOIN authors a ON a.id = ba.author_id WHERE ba.book_id = ?`).all(firstId);
    return firstAuthors.some((a) => leaders.has(a.name)) ? firstId : null;
  }

  /** Lowest volume number first, unnumbered last. */
  function firstSeriesVolumeId(rows) {
    const num = (row) => {
      const n = Number.parseFloat(String(row.seriesNo ?? '').replace(',', '.'));
      return Number.isFinite(n) && n > 0 ? n : Infinity;
    };
    let best = null;
    for (const row of rows) {
      if (!best || num(row) < num(best) || (num(row) === num(best) && String(row.titleSort || '') < String(best.titleSort || ''))) best = row;
    }
    return best ? best.id : null;
  }

  function getSeriesInfo(seriesName, { langs = null } = {}) {
    const canonical = resolveSeriesCatalogName(String(seriesName || ''));
    if (!canonical) return null;
    const langKey = Array.isArray(langs) ? langs.join(',') : '';
    const cacheKey = `${getRuntimeQueryCacheGeneration()}|${canonical}|${langKey}`;
    const description = getSeriesDescription(canonical);
    const hit = readTimedCache(seriesInfoCache, cacheKey);
    if (hit) return description ? { ...hit, description } : hit;

    const langClause = languageFilterClause('b.lang', '', langs);
    const langWhere = langClause ? ` AND ${langClause.where}` : '';
    const params = [canonical, ...(langClause ? langClause.params : [])];
    const from = `
      FROM series_catalog sc
      JOIN book_series bs ON bs.series_id = sc.id
      JOIN active_books b ON b.id = bs.book_id`;
    const rows = db.prepare(`
      SELECT b.id AS id, b.title, b.title_sort AS titleSort, COALESCE(NULLIF(bs.series_no, ''), b.series_no) AS seriesNo,
             b.lang AS lang, b.date AS date
      ${from}
      WHERE sc.name = ?${langWhere}
    `).all(...params);

    const volumeKeys = new Set();
    const langCounts = new Map();
    let yearFrom = null;
    let yearTo = null;
    for (const row of rows) {
      volumeKeys.add(seriesVolumeKey(row));
      const code = String(row.lang || '').trim().toLowerCase();
      if (code) langCounts.set(code, (langCounts.get(code) || 0) + 1);
      const year = Number(String(row.date || '').slice(0, 4));
      if (Number.isInteger(year) && year >= 1800 && year <= 2100) {
        if (yearFrom == null || year < yearFrom) yearFrom = year;
        if (yearTo == null || year > yearTo) yearTo = year;
      }
    }

    const authors = rows.length ? db.prepare(`
      SELECT a.name AS name, COALESCE(a.display_name, a.name) AS displayName, COUNT(DISTINCT b.id) AS bookCount
      ${from}
      JOIN book_authors ba ON ba.book_id = b.id
      JOIN authors a ON a.id = ba.author_id
      WHERE sc.name = ?${langWhere}
      GROUP BY a.id
      ORDER BY bookCount DESC, COALESCE(a.sort_name, a.name) ASC
    `).all(...params) : [];
    const genres = rows.length ? db.prepare(`
      SELECT g.name AS name, COALESCE(g.display_name, g.name) AS displayName, COUNT(DISTINCT b.id) AS bookCount
      ${from}
      JOIN book_genres bg ON bg.book_id = b.id
      JOIN genres_catalog g ON g.id = bg.genre_id
      WHERE sc.name = ?${langWhere}
      GROUP BY g.id
      ORDER BY bookCount DESC, COALESCE(g.sort_name, g.name) ASC
      LIMIT ${SERIES_INFO_GENRES_MAX}
    `).all(...params) : [];

    const info = {
      name: canonical,
      displayName: getSeriesCatalogDisplayName(canonical),
      bookCount: rows.length,
      volumeCount: volumeKeys.size,
      authorCount: authors.length,
      authors: authors.slice(0, SERIES_INFO_AUTHORS_MAX),
      genres: withGenreNameEn(genres),
      languages: [...langCounts].map(([code, bookCount]) => ({ code, bookCount }))
        .sort((a, b) => b.bookCount - a.bookCount || a.code.localeCompare(b.code)),
      yearFrom,
      yearTo,
      firstBookId: seriesFounderFirstBookId(rows, authors, genres, getSeriesCatalogDisplayName(canonical) || canonical)
    };
    writeTimedCache(seriesInfoCache, cacheKey, info, FACET_SUMMARY_CACHE_TTL_MS, 300);
    return description ? { ...info, description } : info;
  }

  /** Volumes of a series for one user: editions with the same number + title count once; unnumbered last. */
  function listSeriesVolumes(u, seriesName, { langs = null, anchorBookId = '' } = {}) {
    const canonical = resolveSeriesCatalogName(String(seriesName));
    const langClause = languageFilterClause('b.lang', '', langs);
    const rows = db.prepare(`
      SELECT b.id, b.title, b.title_sort AS titleSort,
             COALESCE(NULLIF(bs.series_no, ''), b.series_no) AS seriesNo,
             EXISTS (SELECT 1 FROM read_books rb WHERE rb.username = ? AND rb.book_id = b.id) AS isRead,
             EXISTS (SELECT 1 FROM want_to_read w WHERE w.username = ? AND w.book_id = b.id) AS isWant,
             rp.progress AS progress, rp.updated_at AS progressAt
      FROM series_catalog sc
      JOIN book_series bs ON bs.series_id = sc.id
      JOIN active_books b ON b.id = bs.book_id
      LEFT JOIN reading_positions rp ON rp.username = ? AND rp.book_id = b.id
      WHERE sc.name = ?${langClause ? ` AND ${langClause.where}` : ''}
      -- unnumbered volumes (omnibus, companions) go last so «next» follows the numbering
      ORDER BY CASE WHEN COALESCE(NULLIF(bs.series_no, ''), NULLIF(b.series_no, '')) IS NULL THEN 1 ELSE 0 END ASC,
               COALESCE(CAST(NULLIF(bs.series_no, '') AS REAL), b.series_index) ASC, b.title_sort ASC, b.id ASC
    `).all(u, u, u, canonical, ...(langClause ? langClause.params : []));
    const volumes = [];
    const byKey = new Map();
    for (const row of rows) {
      const key = seriesVolumeKey(row);
      let vol = byKey.get(key);
      if (!vol) {
        const no = String(row.seriesNo || '').trim();
        const number = /^\d+(\.\d+)?$/.test(no) ? Number(no) : null;
        vol = { first: row, read: false, want: false, number, progress: 0, progressAt: '', progressId: null };
        byKey.set(key, vol);
        volumes.push(vol);
      }
      if (anchorBookId && row.id === anchorBookId) vol.containsAnchor = true;
      if (row.isRead) vol.read = true;
      if (row.isWant) vol.want = true;
      // The edition actually being read carries the volume progress.
      if (Number(row.progress) > 0 && String(row.progressAt || '') > vol.progressAt) {
        vol.progress = Number(row.progress);
        vol.progressAt = String(row.progressAt || '');
        vol.progressId = row.id;
      }
    }
    return volumes;
  }

  /** Read books per series name for one user (author page «прочитано N»); read_books of one user is small. */
  let _stmtSeriesReadCounts = null;
  function getSeriesReadCounts(username) {
    const u = String(username || '').trim();
    if (!u) return new Map();
    _stmtSeriesReadCounts ??= db.prepare(`
      SELECT sc.name AS name, COUNT(DISTINCT rb.book_id) AS n
      FROM read_books rb
      JOIN active_books b ON b.id = rb.book_id
      JOIN book_series bs ON bs.book_id = rb.book_id
      JOIN series_catalog sc ON sc.id = bs.series_id
      WHERE rb.username = ?
      GROUP BY sc.name
    `);
    return new Map(_stmtSeriesReadCounts.all(u).map((r) => [r.name, r.n]));
  }

  function removeReadBooksForSeries(username, seriesName, { langs = null } = {}) {
    if (!username || !seriesName) return { removed: 0 };
    const ids = getAllBookIdsByFacet('series', seriesName, { langs });
    let removed = 0;
    if (ids.length) {
      const deleteTx = db.transaction(() => {
        for (let i = 0; i < ids.length; i += 500) {
          const chunk = ids.slice(i, i + 500);
          const res = db.prepare(
            `DELETE FROM read_books WHERE username = ? AND book_id IN (${chunk.map(() => '?').join(',')})`
          ).run(username, ...chunk);
          removed += res.changes;
        }
      });
      deleteTx();
    }
    invalidateReadCacheAndBroadcast(username);
    if (removed > 0) {
      touchUserReaderRevision(username, 'read_books_rev');
      recordUserActivity(username, 'unread_series', { details: { series: String(seriesName), count: removed } });
    }
    return { removed };
  }

  function toggleBookmark(username, bookId) {
    const exists = isBookmarked(username, bookId);
    if (exists) {
      db.prepare('DELETE FROM bookmarks WHERE username = ? AND book_id = ?').run(username, bookId);
      return false;
    }
    db.prepare('INSERT OR IGNORE INTO users(username) VALUES(?)').run(username);
    db.prepare('INSERT OR IGNORE INTO bookmarks(username, book_id) VALUES(?, ?)').run(username, bookId);
    return true;
  }

  /**
   * Started, not finished books of one user → { [bookId]: percent } (most recent first, capped).
   * Web pages embed it so every card / list row / book page shows the reading progress.
   */
  let _stmtInProgress = null;
  function getInProgressBookMap(username, limit = 1000) {
    const u = String(username || '').trim();
    if (!u) return {};
    _stmtInProgress ??= db.prepare(`
      SELECT rp.book_id AS id, rp.progress AS progress
      FROM reading_positions rp
      WHERE rp.username = ? AND rp.progress > 0 AND rp.progress < 99
        AND NOT EXISTS (SELECT 1 FROM read_books rb WHERE rb.username = rp.username AND rb.book_id = rp.book_id)
      ORDER BY rp.updated_at DESC
      LIMIT ?
    `);
    const out = {};
    for (const row of _stmtInProgress.all(u, limit)) out[row.id] = Math.round(Number(row.progress) * 10) / 10;
    // KOReader (KOSync) progress of downloaded books; the larger value wins.
    for (const [id, pct] of getKosyncPercentMap(u)) {
      if (pct >= 99 || pct <= (out[id] || 0) || isBookRead(u, id)) continue;
      out[id] = pct;
    }
    return out;
  }

  let _stmtSingleProgress = null;
  function getBookInProgressPercent(username, bookId) {
    const u = String(username || '').trim();
    const id = String(bookId || '').trim();
    if (!u || !id) return 0;
    _stmtSingleProgress ??= db.prepare('SELECT progress FROM reading_positions WHERE username = ? AND book_id = ?');
    const row = _stmtSingleProgress.get(u, id);
    const raw = row ? Math.round(Number(row.progress) * 10) / 10 : 0;
    let pct = raw > 0 && raw < 99 ? raw : 0;
    const koPct = getKosyncPercentMap(u, [id]).get(id) || 0;
    if (koPct > pct && koPct < 99) pct = koPct;
    return pct;
  }

  /* ── «Хочу прочитать» ── a book leaves the list once it is opened or marked read. */
  let _stmtIsWantToRead = null;
  function isWantToRead(username, bookId) {
    _stmtIsWantToRead ??= db.prepare('SELECT 1 FROM want_to_read WHERE username = ? AND book_id = ?');
    return Boolean(_stmtIsWantToRead.get(username, bookId));
  }

  function toggleWantToRead(username, bookId) {
    if (isWantToRead(username, bookId)) {
      removeWantToRead(username, bookId);
      return false;
    }
    db.prepare('INSERT OR IGNORE INTO users(username) VALUES(?)').run(username);
    db.prepare('INSERT OR IGNORE INTO want_to_read(username, book_id) VALUES(?, ?)').run(username, bookId);
    return true;
  }

  let _stmtRemoveWantToRead = null;
  function removeWantToRead(username, bookId) {
    _stmtRemoveWantToRead ??= db.prepare('DELETE FROM want_to_read WHERE username = ? AND book_id = ?');
    return _stmtRemoveWantToRead.run(username, bookId).changes > 0;
  }

  /** Добавить в избранное только отсутствующие; bookIds — в порядке запроса, дубликаты пропускаются. */
  function broadcastUserReadChanged(username) {
    const name = String(username || '').trim();
    if (!name) return;
    try {
      if (typeof process.send === 'function' && process.connected) {
        process.send({ type: 'user-read-changed', username: name }, () => {});
      }
    } catch { /* non-cluster / disconnected worker */ }
  }

  function invalidateReadCacheAndBroadcast(username) {
    invalidateReadCache(username);
    broadcastUserReadChanged(username);
  }

  function canonicalStorageBookId(raw) {
    const id = String(raw ?? '');
    return getBookById(id)?.id || id;
  }

  function addBookmarksIfMissing(username, bookIds) {
    const unique = [...new Set(bookIds.map((x) => canonicalStorageBookId(String(x || '').trim())).filter(Boolean))];
    let added = 0;
    let already = 0;
    let missing = 0;
    for (const bookId of unique) {
      if (!getBookById(bookId)) {
        missing++;
        continue;
      }
      if (isBookmarked(username, bookId)) {
        already++;
        continue;
      }
      db.prepare('INSERT OR IGNORE INTO users(username) VALUES(?)').run(username);
      db.prepare('INSERT INTO bookmarks(username, book_id) VALUES(?, ?)').run(username, bookId);
      added++;
    }
    return { added, already, missing };
  }

  function toggleReadBook(username, bookId) {
    bookId = canonicalStorageBookId(bookId);
    const exists = isBookRead(username, bookId);
    if (exists) {
      const removed = db.prepare('DELETE FROM read_books WHERE username = ? AND book_id = ?').run(username, bookId).changes;
      touchUserReaderRevision(username, 'read_books_rev');
      invalidateReadCacheAndBroadcast(username);
      if (removed > 0) recordUserActivity(username, 'unread_book', { bookId });
      return false;
    }
    db.prepare('INSERT OR IGNORE INTO users(username) VALUES(?)').run(username);
    const inserted = db.prepare('INSERT OR IGNORE INTO read_books(username, book_id) VALUES(?, ?)').run(username, bookId).changes > 0;
    removeWantToRead(username, bookId);
    deleteReadingHistoryEntry(username, bookId);
    /* Manual mark-read keeps its old progress reset; DELETE history itself keeps the position. */
    db.prepare('DELETE FROM reading_positions WHERE username = ? AND book_id = ?').run(username, bookId);
    touchUserReaderRevision(username, 'read_books_rev');
    invalidateReadCacheAndBroadcast(username);
    if (inserted) recordUserActivity(username, 'read_book', { bookId });
    return true;
  }

  function removeReadBookIfPresent(username, bookId) {
    bookId = canonicalStorageBookId(bookId);
    const result = db.prepare(
      'DELETE FROM read_books WHERE username = ? AND book_id = ?',
    ).run(username, bookId);
    if (result.changes > 0) {
      touchUserReaderRevision(username, 'read_books_rev');
      invalidateReadCacheAndBroadcast(username);
      recordUserActivity(username, 'unread_book', { bookId });
      return true;
    }
    return false;
  }

  function addReadBooksIfMissing(username, bookIds) {
    const unique = [...new Set(bookIds.map((x) => canonicalStorageBookId(String(x || '').trim())).filter(Boolean))];
    let added = 0;
    let already = 0;
    let missing = 0;
    for (const bookId of unique) {
      if (!getBookById(bookId) && !LOCAL_READER_BOOK_ID.test(bookId)) {
        missing++;
        continue;
      }
      if (isBookRead(username, bookId)) {
        already++;
        continue;
      }
      db.prepare('INSERT OR IGNORE INTO users(username) VALUES(?)').run(username);
      const inserted = db.prepare('INSERT OR IGNORE INTO read_books(username, book_id) VALUES(?, ?)').run(username, bookId).changes > 0;
      removeWantToRead(username, bookId);
      added++;
      if (inserted) recordUserActivity(username, 'read_book', { bookId });
    }
    if (added > 0) {
      touchUserReaderRevision(username, 'read_books_rev');
      invalidateReadCacheAndBroadcast(username);
    }
    return { added, already, missing };
  }

  const _readBooksOrderMap = {
    title: 'b.title COLLATE NOCASE ASC',
    author: `COALESCE(b.authors, '') COLLATE NOCASE ASC, b.title COLLATE NOCASE ASC`,
    date: 'rb.created_at DESC',
    rating: 'b.lib_rate DESC, b.title_sort ASC'
  };

  const _stmtReadBooksBySort = new Map();
  const _stmtReadBooksLimitedBySort = new Map();
  const _stmtReadBooksPagedBySort = new Map();

  function getReadBooksPage(username, { sort = 'date', order = '', page = 1, pageSize = 24 } = {}) {
    const orderBy = applyListOrder(_readBooksOrderMap[sort] || _readBooksOrderMap.date, order);
    const safePage = Math.max(1, Math.floor(Number(page) || 1));
    const safeSize = Math.max(1, Math.min(100, Math.floor(Number(pageSize) || 24)));
    const offset = (safePage - 1) * safeSize;
    let stmt = _stmtReadBooksPagedBySort.get(orderBy);
    if (!stmt) {
      stmt = db.prepare(`
        SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo,
               b.ext, b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted
        FROM read_books rb
        JOIN active_books b ON b.id = rb.book_id
        WHERE rb.username = ?
        ORDER BY ${orderBy}
        LIMIT ? OFFSET ?
      `);
      _stmtReadBooksPagedBySort.set(orderBy, stmt);
    }
    return {
      items: stmt.all(username, safeSize, offset).map(mapBookListRow),
      total: getReadBooksCount(username)
    };
  }

  function getReadBooks(username, sort = 'date', limit = 0) {
    const orderBy = _readBooksOrderMap[sort] || _readBooksOrderMap.date;
    if (limit > 0) {
      let stmt = _stmtReadBooksLimitedBySort.get(orderBy);
      if (!stmt) {
        stmt = db.prepare(`
          SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo,
                 b.ext, b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted
          FROM read_books rb
          JOIN active_books b ON b.id = rb.book_id
          WHERE rb.username = ?
          ORDER BY ${orderBy}
          LIMIT ?
        `);
        _stmtReadBooksLimitedBySort.set(orderBy, stmt);
      }
      return stmt.all(username, limit).map(mapBookListRow);
    }
    let stmt = _stmtReadBooksBySort.get(orderBy);
    if (!stmt) {
      stmt = db.prepare(`
        SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo,
               b.ext, b.lib_rate AS libRate, b.archive_name AS archiveName, b.deleted
        FROM read_books rb
        JOIN active_books b ON b.id = rb.book_id
        WHERE rb.username = ?
        ORDER BY ${orderBy}
      `);
      _stmtReadBooksBySort.set(orderBy, stmt);
    }
    return stmt.all(username).map(mapBookListRow);
  }

  /** Лёгкий запрос — только ID прочитанных книг без JOIN и сортировки */
  function getReadBookIds(username) {
    return db.prepare('SELECT book_id AS id FROM read_books WHERE username = ?')
      .all(username)
      .map((r) => r.id);
  }

  function resetStatements() {
    _stmtRecordHistoryUser = null;
    _stmtRecordHistoryUpsert = null;
    _stmtGetReadHistory = null;
    _stmtGetReadHistoryActive = null;
    _stmtKosyncHistory = null;
    _stmtIsFavAuthor = null;
    _stmtIsFavSeries = null;
    _stmtIsBookmarked = null;
    _stmtIsBookRead = null;
    _stmtIsSeriesFullyRead = null;
    _stmtBookmarksBySort.clear();
    _stmtBookmarksLimitedBySort.clear();
    _stmtBookmarksPagedBySort.clear();
    _stmtReadBooksBySort.clear();
    _stmtReadBooksLimitedBySort.clear();
    _stmtReadBooksPagedBySort.clear();
    seriesInfoCache.clear();
  }

  return {
    recordReadingHistory,
    getReadingHistory,
    recordKosyncReading,
    toggleFavoriteAuthor,
    toggleFavoriteSeries,
    getFavoriteAuthors,
    getFavoriteSeries,
    getFavoriteAuthorsLight,
    getFavoriteSeriesLight,
    isFavoriteAuthor,
    setNotRecommendedAuthor,
    isNotRecommendedAuthor,
    getNotRecommendedAuthors,
    authorMatchKey,
    isFavoriteSeries,
    getBookmarksCount,
    getBookmarksPage,
    getBookmarks,
    isBookmarked,
    isBookRead,
    isSeriesFullyRead,
    getSeriesReadingProgress,
    toggleSeriesWantToRead,
    markSeriesReadUpTo,
    getSeriesInfo, getSeriesDescription, saveSeriesDescription,
    getSeriesReadCounts,
    removeReadBooksForSeries,
    toggleBookmark,
    getInProgressBookMap,
    getBookInProgressPercent,
    isWantToRead,
    toggleWantToRead,
    removeWantToRead,
    addBookmarksIfMissing,
    toggleReadBook,
    removeReadBookIfPresent,
    addReadBooksIfMissing,
    getReadBooksPage,
    getReadBooks,
    getReadBookIds,
    withKosyncReadProgress,
    resetStatements
  };
}
