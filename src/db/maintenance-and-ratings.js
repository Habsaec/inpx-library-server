import { sqliteUtcToIso } from '../utils/sqlite-date.js';

const DB_TABLE_TO_CATEGORY = {
  books: 'books', books_fts: 'books', books_fts_data: 'books', books_fts_idx: 'books',
  books_fts_docsize: 'books', books_fts_config: 'books',
  library_dedup_projection: 'books', meta: 'books', excluded_filters: 'books',
  suppressed_books: 'books', sources: 'books', settings: 'books',
  authors: 'catalogs', series_catalog: 'catalogs', genres_catalog: 'catalogs',
  book_authors: 'catalogs', book_series: 'catalogs', book_genres: 'catalogs',
  book_details_cache: 'covers',
  book_reviews: 'sidecar', flibusta_author_shard: 'sidecar', flibusta_author_portrait: 'sidecar',
  users: 'activity', oauth_users: 'activity',
  bookmarks: 'activity', read_books: 'activity', book_ratings: 'activity',
  reading_history: 'activity', reading_positions: 'activity', reader_bookmarks: 'activity',
  favorite_authors: 'activity', favorite_series: 'activity', not_recommended_authors: 'activity',
  shelves: 'activity', shelf_books: 'activity',
  system_events: 'activity', scan_schedule_log: 'activity', user_activity_log: 'activity'
};

function classifyDbObject(name) {
  if (DB_TABLE_TO_CATEGORY[name]) return DB_TABLE_TO_CATEGORY[name];
  if (name.startsWith('idx_book_details_cache')) return 'covers';
  if (name.startsWith('idx_books_') || name.startsWith('idx_dedup_projection')) return 'books';
  if (name.startsWith('idx_book_authors') || name.startsWith('idx_book_series') || name.startsWith('idx_book_genres')) return 'catalogs';
  if (name.startsWith('idx_authors_') || name.startsWith('idx_series_catalog_') || name.startsWith('idx_genres_catalog_')) return 'catalogs';
  if (name.startsWith('idx_bookmarks_') || name.startsWith('idx_reading_') || name.startsWith('idx_reader_bookmarks_')) return 'activity';
  if (name.startsWith('idx_read_books_') || name.startsWith('idx_favorite_') || name.startsWith('idx_shelves_') || name.startsWith('idx_shelf_books_')) return 'activity';
  if (name.startsWith('idx_book_ratings_') || name.startsWith('idx_system_events_') || name.startsWith('idx_scan_schedule_log_')) return 'activity';
  if (name.startsWith('idx_user_activity_log_')) return 'activity';
  if (name.startsWith('idx_sources_')) return 'books';
  return 'other';
}

const DB_BREAKDOWN_TTL_MS = 60 * 60_000;
const DB_CATEGORY_ORDER = ['books', 'catalogs', 'covers', 'sidecar', 'activity', 'other'];
const SCAN_SCHEDULE_LOG_MAX = 50;

export function getSuppressedBookSubquery() {
  return 'SELECT book_id FROM suppressed_books';
}

export function createMaintenanceAndRatingsStore({ db, getMeta, setMeta, refreshCatalogBookCounts }) {
  let _stmtCountSuppressed;
  let _stmtCountIndexedDeleted;
  let _dbBreakdownCache = null;
  let restored = false;
  const snapshotKey = 'dashboard_db_breakdown_v1';

  function restoreBreakdown() {
    if (restored || _dbBreakdownCache) return;
    restored = true;
    try {
      const saved = JSON.parse(getMeta?.(snapshotKey) || 'null');
      if (!saved || !Number.isSafeInteger(saved.at) || saved.at > Date.now()) return;
      const buckets = saved.buckets;
      if (!buckets || !Object.values(buckets).every(bytes => Number.isSafeInteger(bytes) && bytes >= 0)) return;
      const value = buildBreakdown(buckets);
      if (value.total) _dbBreakdownCache = { value, expiresAt: saved.at + DB_BREAKDOWN_TTL_MS };
    } catch { /* Missing or invalid snapshots are rebuilt in the background. */ }
  }
  let _stmtDbStat = null;
  let _dbStatSupported = null;
  let _stmtScheduleLogInsert = null;
  let _stmtScheduleLogTrim = null;
  let _stmtScheduleLogList = null;

  function suppressBook(bookId, title = '', authors = '', reason = 'user') {
    db.prepare(`INSERT INTO suppressed_books(book_id, title, authors, reason) VALUES(?, ?, ?, ?)
      ON CONFLICT(book_id) DO UPDATE SET reason = excluded.reason, suppressed_at = CURRENT_TIMESTAMP`
    ).run(String(bookId), title, authors, reason);
  }

  function unsuppressBook(bookId) {
    const id = String(bookId);
    const removed = db.prepare('DELETE FROM suppressed_books WHERE book_id = ?').run(id).changes;
    if (removed) db.prepare('UPDATE books SET deleted = 0 WHERE id = ?').run(id);
    return removed;
  }

  async function unsuppressAll({ onProgress } = {}) {
    const report = (stage, extra = {}) => {
      onProgress?.({ stage, mode: 'restore', ...extra });
    };
    const yieldLoop = () => new Promise((resolve) => setImmediate(resolve));

    report('prepare', { percent: 2, restored: 0, total: 0, deleted: 0 });
    await yieldLoop();

    const total = Number(db.prepare('SELECT COUNT(*) AS c FROM suppressed_books').get()?.c) || 0;
    report('restore', { percent: 12, restored: 0, total, deleted: 0 });
    await yieldLoop();

    const restored = db.prepare(`
      UPDATE books SET deleted = 0
      WHERE id IN (SELECT book_id FROM suppressed_books)
    `).run().changes;
    report('restore', { percent: 55, restored, total, deleted: restored });
    await yieldLoop();

    report('clear', { percent: 65, restored, total, deleted: restored });
    db.prepare('DELETE FROM suppressed_books').run();
    await yieldLoop();

    if (total > 0) {
      await refreshCatalogBookCounts({
        onProgress: (p) => report(p.stage, { ...p, restored, total, deleted: restored })
      });
    }

    report('done', { percent: 100, restored, total, deleted: restored, groups: restored });
    return restored;
  }

  function isBookSuppressed(bookId) {
    return Boolean(db.prepare('SELECT 1 FROM suppressed_books WHERE book_id = ?').get(String(bookId)));
  }

  function getSuppressedBooks({ page = 1, pageSize = 50, filter = '' } = {}) {
    const safePage = Math.min(1_000_000_000, Math.max(1, Math.floor(Number(page) || 1)));
    const offset = (safePage - 1) * pageSize;
    const normalizedFilter = String(filter || '').trim().toLowerCase();
    const tokens = normalizedFilter.split(/\s+/).filter(Boolean);
    const hasTokens = tokens.length > 0;

    let filterWhere;
    let filterParams;
    if (tokens.length === 1) {
      const word = tokens[0];
      filterWhere = 'WHERE (lower_unicode(title) LIKE ? OR lower_unicode(authors) LIKE ?)';
      filterParams = [`%${word}%`, `%${word}%`];
    } else if (tokens.length > 1) {
      const titleClauses = tokens.map(() => `(' ' || lower_unicode(title) || ' ') LIKE ?`).join(' AND ');
      const authorsClauses = tokens.map(() => `(' ' || COALESCE(lower_unicode(authors), '') || ' ') LIKE ?`).join(' AND ');
      filterWhere = `WHERE (${titleClauses} OR ${authorsClauses})`;
      filterParams = [...tokens.map((t) => `% ${t}%`), ...tokens.map((t) => `% ${t}%`)];
    } else {
      filterWhere = '';
      filterParams = [];
    }

    const totalBooksSql = `SELECT COUNT(*) AS count FROM suppressed_books ${filterWhere}`;
    const totalBooks = db.prepare(totalBooksSql).get(...filterParams)?.count || 0;
    if (!totalBooks) {
      return { total: 0, totalBooks: 0, rows: [] };
    }

    const authorsSql = `
      SELECT DISTINCT COALESCE(authors, '') AS authors
      FROM suppressed_books
      ${filterWhere}
      ORDER BY authors ASC
      LIMIT ? OFFSET ?
    `;
    const authorRows = db.prepare(authorsSql).all(...filterParams, pageSize, offset);

    if (!authorRows.length) {
      const totalAuthorsSql = `SELECT COUNT(DISTINCT COALESCE(authors, '')) AS count FROM suppressed_books ${filterWhere}`;
      const total = db.prepare(totalAuthorsSql).get(...filterParams)?.count || 0;
      return { total, totalBooks: 0, rows: [] };
    }

    const authors = authorRows.map((r) => r.authors);
    const placeholders = authors.map(() => '?').join(',');

    const booksSql = `
      SELECT * FROM suppressed_books
      WHERE COALESCE(authors, '') IN (${placeholders})
        ${hasTokens ? `AND ${filterWhere.replace(/^WHERE /, '')}` : ''}
      ORDER BY COALESCE(authors, '') ASC, title ASC
    `;
    const booksParams = [...authors];
    if (hasTokens) booksParams.push(...filterParams);
    const rows = db.prepare(booksSql).all(...booksParams);

    const totalAuthorsSql = `SELECT COUNT(DISTINCT COALESCE(authors, '')) AS count FROM suppressed_books ${filterWhere}`;
    const total = db.prepare(totalAuthorsSql).get(...filterParams)?.count || 0;

    return { total, totalBooks, rows };
  }

  function countSuppressedBooks() {
    _stmtCountSuppressed ??= db.prepare('SELECT COUNT(*) AS count FROM suppressed_books');
    return _stmtCountSuppressed.get()?.count || 0;
  }

  function countIndexedDeletedBooks() {
    // Two index ranges preserve != 0 semantics without scanning every book on dashboard polls.
    _stmtCountIndexedDeleted ??= db.prepare(`
      SELECT COUNT(*) AS count FROM books b
      WHERE (b.deleted < 0 OR b.deleted > 0)
        AND NOT EXISTS (SELECT 1 FROM suppressed_books sp WHERE sp.book_id = b.id)
    `);
    return _stmtCountIndexedDeleted.get()?.count || 0;
  }

  function markDbBreakdownUnsupported() {
    const value = _dbBreakdownCache?.value || { supported: false, total: 0, segments: [] };
    _dbBreakdownCache = { value, expiresAt: Date.now() + DB_BREAKDOWN_TTL_MS };
    return value;
  }

  function storeDbBreakdownFromStatRows(rows) {
    const buckets = Object.create(null);
    for (const row of rows || []) {
      const bytes = Number(row.bytes) || 0;
      if (bytes <= 0) continue;
      const category = classifyDbObject(String(row.name || ''));
      buckets[category] = (buckets[category] || 0) + bytes;
    }
    const value = buildBreakdown(buckets);
    if (!value.total) return markDbBreakdownUnsupported();
    const at = Date.now();
    _dbBreakdownCache = { value, expiresAt: at + DB_BREAKDOWN_TTL_MS };
    try {
      setMeta?.(snapshotKey, JSON.stringify({ at, buckets }));
    } catch (err) { console.warn('[db] breakdown snapshot not saved:', err.message); }
    return value;
  }

  function buildBreakdown(buckets) {
    const total = DB_CATEGORY_ORDER.reduce((sum, key) => sum + (buckets[key] || 0), 0);
    const segments = DB_CATEGORY_ORDER
      .map((key) => ({
        key,
        bytes: buckets[key] || 0,
        pct: total > 0 ? ((buckets[key] || 0) / total) * 100 : 0
      }))
      .filter((s) => s.bytes > 0);
    return { supported: true, total, segments };
  }

  function getDbBreakdown({ compute = true } = {}) {
    restoreBreakdown();
    const now = Date.now();
    if (_dbBreakdownCache && now < _dbBreakdownCache.expiresAt) return _dbBreakdownCache.value;
    if (!compute) {
      return _dbBreakdownCache?.value || { supported: false, pending: true, total: 0, segments: [] };
    }

    if (_dbStatSupported === null) {
      try {
        db.prepare('SELECT 1 FROM dbstat LIMIT 1').get();
        _dbStatSupported = true;
      } catch (err) {
        _dbStatSupported = false;
        console.warn('[db] dbstat virtual table unavailable:', err.message);
      }
    }

    if (!_dbStatSupported) {
      return markDbBreakdownUnsupported();
    }

    try {
      _stmtDbStat ??= db.prepare('SELECT name, SUM(pgsize) AS bytes FROM dbstat GROUP BY name');
      return storeDbBreakdownFromStatRows(_stmtDbStat.all());
    } catch (err) {
      console.warn('[db] getDbBreakdown failed:', err.message);
      _dbStatSupported = false;
      return markDbBreakdownUnsupported();
    }
  }

  function isDbBreakdownFresh() {
    restoreBreakdown();
    return Boolean(_dbBreakdownCache && Date.now() < _dbBreakdownCache.expiresAt);
  }

  function addScheduleLog({ mode = '', full = false, status = 'started', message = '' } = {}) {
    _stmtScheduleLogInsert ??= db.prepare(
      'INSERT INTO scan_schedule_log(mode, full, status, message) VALUES(?, ?, ?, ?)'
    );
    _stmtScheduleLogInsert.run(String(mode), full ? 1 : 0, String(status), String(message || ''));
    _stmtScheduleLogTrim ??= db.prepare(`
      DELETE FROM scan_schedule_log
      WHERE id NOT IN (SELECT id FROM scan_schedule_log ORDER BY id DESC LIMIT ?)
    `);
    _stmtScheduleLogTrim.run(SCAN_SCHEDULE_LOG_MAX);
  }

  function getScheduleLog(limit = 10) {
    const n = Math.max(1, Math.min(SCAN_SCHEDULE_LOG_MAX, Math.floor(Number(limit) || 10)));
    _stmtScheduleLogList ??= db.prepare(
      'SELECT id, ran_at AS ranAt, mode, full, status, message FROM scan_schedule_log ORDER BY id DESC LIMIT ?'
    );
    return _stmtScheduleLogList.all(n).map((row) => ({ ...row, ranAt: sqliteUtcToIso(row.ranAt) }));
  }

  function getSuppressedBookIds() {
    const ids = new Set();
    for (const row of db.prepare('SELECT book_id FROM suppressed_books').iterate()) {
      ids.add(row.book_id);
    }
    if (ids.size > 50000) {
      console.warn(`[db] Large suppression list: ${ids.size} entries – consider SQL subquery approach`);
    }
    return ids;
  }

  function setBookRating(username, bookId, rating) {
    if (rating < 1 || rating > 5) throw new Error('Rating must be 1-5');
    db.prepare(`
      INSERT INTO book_ratings (username, book_id, rating) VALUES (?, ?, ?)
      ON CONFLICT(username, book_id) DO UPDATE SET rating = excluded.rating
    `).run(username, bookId, rating);
  }

  function removeBookRating(username, bookId) {
    db.prepare('DELETE FROM book_ratings WHERE username = ? AND book_id = ?').run(username, bookId);
  }

  function getBookRating(username, bookId) {
    return db.prepare('SELECT rating FROM book_ratings WHERE username = ? AND book_id = ?').get(username, bookId)?.rating || 0;
  }

  function getBookAverageRating(bookId) {
    const row = db.prepare('SELECT AVG(rating) AS avg, COUNT(*) AS cnt FROM book_ratings WHERE book_id = ?').get(bookId);
    return { average: row?.avg ? Math.round(row.avg * 10) / 10 : 0, count: row?.cnt || 0 };
  }

  function resetStatements() {
    _stmtCountSuppressed = null;
    _stmtCountIndexedDeleted = null;
  }

  return {
    suppressBook,
    unsuppressBook,
    unsuppressAll,
    isBookSuppressed,
    getSuppressedBooks,
    countSuppressedBooks,
    countIndexedDeletedBooks,
    getDbBreakdown,
    isDbBreakdownFresh,
    markDbBreakdownUnsupported,
    storeDbBreakdownFromStatRows,
    addScheduleLog,
    getScheduleLog,
    getSuppressedBookIds,
    setBookRating,
    removeBookRating,
    getBookRating,
    getBookAverageRating,
    resetStatements
  };
}
