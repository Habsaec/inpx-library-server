import { formatGenreLabel, withGenreNameEn } from '../genre-map.js';

function normalizeUiBrowseView(value) {
  return String(value || '').toLowerCase() === 'list' ? 'list' : 'grid';
}

const READ_CACHE_TTL_MS = 30 * 60_000;
const YEAR_REVIEW_COVERS = 60;

export function createUserPrefsStatsStore({
  db,
  getUserByUsername,
  getUserByEmail,
  normalizeLookupEmail,
  isEreaderEmailAllowedForUser,
  recordUserActivity = () => false
}) {
  let _stmtGetBrowseViewPrefs = null;
  let _stmtGetContentLangs = null;
  let _stmtSetContentLangs = null;
  let _stmtGetHideRead = null;
  let _stmtSetHideRead = null;
  let _stmtGetDownloadFormat = null;
  let _stmtSetDownloadFormat = null;
  let _stmtGetHomeLayout = null;
  let _stmtSetHomeLayout = null;
  let _stmtGetTelegramDigest = null;
  let _stmtSetTelegramDigest = null;
  let _stmtSetBrowseViewPrefs = null;
  let _stmtGetEreaderEmail = null;
  let _stmtSetEreaderEmail = null;
  let _stmtSetAccountEmail = null;
  let _stmtRecordUserDownload = null;
  let _stmtGetUserDownloadedBooks = null;
  let _stmtGetUserSentBooks = null;
  let _stmtReadBooksCount = null;
  let _stmtReadIds = null;
  let _stmtReadSeries = null;
  let _stmtReadSeriesByLang = new Map();
  let _stmtUserStats = null;
  let _stmtReadByYear = null;
  let _stmtReadTopAuthors = null;
  let _stmtReadTopGenres = null;
  let _stmtReadByMonth = null;
  let _yearReviewStmts = null;
  let _stmtGetReadingGoal = null;
  let _stmtSetReadingGoal = null;
  let _stmtDeleteReadingGoal = null;
  let _stmtAdminActivityUser = null;
  let _adminActivityStmts = null;

  const _readCache = new Map();

  function getUserBrowseViewPrefs(username) {
    _stmtGetBrowseViewPrefs ??= db.prepare(`
      SELECT COALESCE(ui_home_view, 'grid') AS homeView,
             COALESCE(ui_catalog_view, 'grid') AS catalogView
      FROM users WHERE username = ?
    `);
    const row = _stmtGetBrowseViewPrefs.get(username);
    return {
      homeView: normalizeUiBrowseView(row?.homeView),
      catalogView: normalizeUiBrowseView(row?.catalogView)
    };
  }

  function getUserContentLangsRaw(username) {
    const name = String(username || '').trim();
    if (!name) return '';
    _stmtGetContentLangs ??= db.prepare(`SELECT COALESCE(content_langs, '') AS contentLangs FROM users WHERE username = ?`);
    return _stmtGetContentLangs.get(name)?.contentLangs || '';
  }

  function setUserContentLangsRaw(username, value) {
    const user = getUserByUsername(username);
    if (!user) throw new Error('User not found');
    _stmtSetContentLangs ??= db.prepare('UPDATE users SET content_langs = ? WHERE username = ?');
    _stmtSetContentLangs.run(String(value || ''), username);
  }

  function getUserHideRead(username) {
    const name = String(username || '').trim();
    if (!name) return false;
    try {
      _stmtGetHideRead ??= db.prepare('SELECT hide_read AS hideRead FROM users WHERE username = ?');
      return Number(_stmtGetHideRead.get(name)?.hideRead) === 1;
    } catch {
      return false;
    }
  }

  function setUserHideRead(username, hide) {
    _stmtSetHideRead ??= db.prepare('UPDATE users SET hide_read = ? WHERE username = ?');
    _stmtSetHideRead.run(hide ? 1 : 0, String(username || ''));
  }

  function getUserDownloadFormat(username) {
    const name = String(username || '').trim();
    if (!name) return '';
    try {
      _stmtGetDownloadFormat ??= db.prepare('SELECT download_format AS f FROM users WHERE username = ?');
      return String(_stmtGetDownloadFormat.get(name)?.f || '');
    } catch {
      return '';
    }
  }

  function setUserDownloadFormat(username, format) {
    _stmtSetDownloadFormat ??= db.prepare('UPDATE users SET download_format = ? WHERE username = ?');
    _stmtSetDownloadFormat.run(String(format || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12), String(username || ''));
  }

  function getUserHomeLayoutRaw(username) {
    const name = String(username || '').trim();
    if (!name) return '';
    try {
      _stmtGetHomeLayout ??= db.prepare('SELECT home_layout AS l FROM users WHERE username = ?');
      return String(_stmtGetHomeLayout.get(name)?.l || '');
    } catch {
      return '';
    }
  }

  function setUserHomeLayoutRaw(username, json) {
    _stmtSetHomeLayout ??= db.prepare('UPDATE users SET home_layout = ? WHERE username = ?');
    /* Normalized layout is bounded by home-layout.js (100 section/shelf/collection ids each,
       collection slugs up to 64 chars), so it can legitimately exceed 2000 chars. Slicing the
       JSON mid-token made it unparsable and the next read silently fell back to defaults. */
    _stmtSetHomeLayout.run(String(json || ''), String(username || ''));
  }

  function getUserTelegramDigest(username) {
    _stmtGetTelegramDigest ??= db.prepare('SELECT telegram_digest AS d FROM users WHERE username = ?');
    return Number(_stmtGetTelegramDigest.get(String(username || ''))?.d) === 1;
  }

  function setUserTelegramDigest(username, on) {
    _stmtSetTelegramDigest ??= db.prepare('UPDATE users SET telegram_digest = ? WHERE username = ?');
    _stmtSetTelegramDigest.run(on ? 1 : 0, String(username || ''));
  }

  function setUserBrowseViewPrefs(username, { homeView, catalogView } = {}) {
    const user = getUserByUsername(username);
    if (!user) throw new Error('User not found');
    _stmtSetBrowseViewPrefs ??= db.prepare(
      'UPDATE users SET ui_home_view = ?, ui_catalog_view = ? WHERE username = ?'
    );
    _stmtSetBrowseViewPrefs.run(
      normalizeUiBrowseView(homeView),
      normalizeUiBrowseView(catalogView),
      username
    );
  }

  function getEreaderEmail(username) {
    _stmtGetEreaderEmail ??= db.prepare('SELECT ereader_email FROM users WHERE username = ?');
    const row = _stmtGetEreaderEmail.get(username);
    return row?.ereader_email || '';
  }

  function assertEreaderEmailAvailable(username, email) {
    const raw = String(email || '').trim();
    const normalized = raw ? normalizeLookupEmail(raw) : '';
    if (raw && !normalized) throw new Error('Invalid email');
    if (normalized) {
      const accountOwner = getUserByEmail(normalized);
      if (accountOwner && accountOwner.username !== username) throw new Error('Email already in use');
      const ereaderOwner = db.prepare(`
        SELECT username FROM users
        WHERE username <> ? AND TRIM(COALESCE(ereader_email, '')) != ''
          AND LOWER(TRIM(ereader_email)) = ?
        LIMIT 1
      `).get(username, normalized);
      if (ereaderOwner) throw new Error('Email already in use');
    }
    return normalized;
  }

  function setUserEreaderEmail(username, email) {
    const user = getUserByUsername(username);
    if (!user) throw new Error('User not found');
    const normalized = assertEreaderEmailAvailable(username, email);
    _stmtSetEreaderEmail ??= db.prepare('UPDATE users SET ereader_email = ? WHERE username = ?');
    try {
      _stmtSetEreaderEmail.run(normalized || '', username);
    } catch (error) {
      if (/Email already in use|SQLITE_CONSTRAINT/i.test(String(error?.message || ''))) throw new Error('Email already in use');
      throw error;
    }
  }

  function assertAccountEmailAvailable(username, email) {
    const raw = String(email || '').trim();
    if (!raw) return '';
    const normalized = normalizeLookupEmail(raw);
    if (!normalized) throw new Error('Invalid email');
    const owner = getUserByEmail(normalized);
    if (owner && owner.username !== username) throw new Error('Email already in use');
    const ereaderOwner = db.prepare(`
      SELECT username FROM users
      WHERE username <> ? AND TRIM(COALESCE(ereader_email, '')) != ''
        AND LOWER(TRIM(ereader_email)) = ?
      LIMIT 1
    `).get(username, normalized);
    if (ereaderOwner) throw new Error('Email already in use');
    return normalized;
  }

  function setUserAccountEmail(username, email) {
    if (!getUserByUsername(username)) throw new Error('User not found');
    const normalized = assertAccountEmailAvailable(username, email);
    _stmtSetAccountEmail ??= db.prepare('UPDATE users SET email = ? WHERE username = ?');
    try {
      _stmtSetAccountEmail.run(normalized, username);
    } catch (error) {
      if (/Email already in use|SQLITE_CONSTRAINT/i.test(String(error?.message || ''))) throw new Error('Email already in use');
      throw error;
    }
    return normalized;
  }

  function setEreaderEmail(username, email) {
    const user = getUserByUsername(username);
    if (!user) throw new Error('User not found');
    if (!isEreaderEmailAllowedForUser(user)) throw new Error('E-reader email access denied');
    setUserEreaderEmail(username, email);
  }

  function recordUserDownload(username, bookId) {
    const user = String(username || '').trim();
    const id = String(bookId || '').trim();
    if (!user || !id) return false;
    _stmtRecordUserDownload ??= db.prepare(`
      INSERT INTO user_downloads (username, book_id, downloaded_at)
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(username, book_id) DO UPDATE SET downloaded_at = CURRENT_TIMESTAMP
    `);
    const changed = _stmtRecordUserDownload.run(user, id).changes > 0;
    if (changed) recordUserActivity(user, 'download_book', { bookId: id });
    return changed;
  }

  function getUserDownloadedBooks(username, limit = 50) {
    const user = String(username || '').trim();
    if (!user) return [];
    const lim = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 50)));
    _stmtGetUserDownloadedBooks ??= db.prepare(`
      SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo,
             b.ext, b.lib_rate AS libRate, b.archive_name AS archiveName
      FROM user_downloads ud
      JOIN active_books b ON b.id = ud.book_id
      WHERE ud.username = ?
      ORDER BY ud.downloaded_at DESC
      LIMIT ?
    `);
    return _stmtGetUserDownloadedBooks.all(user, lim);
  }

  /** Books sent to an e-reader, in the same shape as downloaded books, for recommendation signals. */
  function getUserSentBooks(username, limit = 50) {
    const user = String(username || '').trim();
    if (!user) return [];
    const lim = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 50)));
    _stmtGetUserSentBooks ??= db.prepare(`
      SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo,
             b.ext, b.lib_rate AS libRate, b.archive_name AS archiveName
      FROM ereader_sends es
      JOIN active_books b ON b.id = es.book_id
      WHERE es.username = ?
      GROUP BY b.id
      ORDER BY MAX(es.sent_at) DESC
      LIMIT ?
    `);
    return _stmtGetUserSentBooks.all(user, lim);
  }

  function getReadBooks(username, sort = 'title', order = '') {
    const orderMap = {
      title: 'b.title COLLATE NOCASE ASC',
      author: `COALESCE(b.authors, '') COLLATE NOCASE ASC, b.title COLLATE NOCASE ASC`,
      date: 'rb.created_at DESC',
      rating: 'b.lib_rate DESC, b.title_sort ASC'
    };
    let orderBy = orderMap[sort] || orderMap.title;
    if (order === 'asc' || order === 'desc') {
      const firstMatch = orderBy.match(/\b(ASC|DESC)\b/);
      const natural = firstMatch ? firstMatch[1] : 'ASC';
      if (natural !== order.toUpperCase()) {
        orderBy = orderBy.replace(/\bASC\b/, '#ASC#').replace(/\bDESC\b/, '#DESC#')
          .replace('#ASC#', 'DESC').replace('#DESC#', 'ASC');
      }
    }
    return db.prepare(`
      SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo,
             b.ext, b.lib_rate AS libRate, b.archive_name AS archiveName
      FROM read_books rb
      JOIN active_books b ON b.id = rb.book_id
      WHERE rb.username = ?
      ORDER BY ${orderBy}
    `).all(username);
  }

  function getReadBooksCount(username) {
    _stmtReadBooksCount ??= db.prepare('SELECT COUNT(*) AS cnt FROM read_books rb JOIN active_books b ON b.id = rb.book_id WHERE rb.username = ?');
    const row = _stmtReadBooksCount.get(username);
    return row?.cnt || 0;
  }

  function _readSeriesSql(langWhere = '') {
    return `
        WITH candidate_series AS (
          SELECT DISTINCT sc.id AS series_id, sc.name AS series_name
          FROM read_books rb
          JOIN book_series bs ON bs.book_id = rb.book_id
          JOIN series_catalog sc ON sc.id = bs.series_id
          WHERE rb.username = ?
        ),
        volumes AS (
          SELECT bs.series_id AS series_id,
                 COALESCE(NULLIF(bs.series_no, ''), COALESCE(b.series_no, '')) AS volume_no,
                 COALESCE(NULLIF(b.title_sort, ''), LOWER(COALESCE(b.title, ''))) AS title_key,
                 MAX(CASE WHEN rb.book_id IS NOT NULL THEN 1 ELSE 0 END) AS is_read
          FROM book_series bs
          JOIN active_books b ON b.id = bs.book_id
          LEFT JOIN read_books rb ON rb.username = ? AND rb.book_id = b.id
          WHERE bs.series_id IN (SELECT series_id FROM candidate_series) ${langWhere}
          GROUP BY bs.series_id, COALESCE(NULLIF(bs.series_no, ''), COALESCE(b.series_no, '')),
                   COALESCE(NULLIF(b.title_sort, ''), LOWER(COALESCE(b.title, '')))
        )
        SELECT cs.series_name
        FROM candidate_series cs
        WHERE NOT EXISTS (
          SELECT 1 FROM volumes v WHERE v.series_id = cs.series_id AND v.is_read = 0
        )
        AND EXISTS (SELECT 1 FROM volumes v WHERE v.series_id = cs.series_id)
      `;
  }

  function _ensureReadStmts() {
    if (!_stmtReadIds) {
      _stmtReadIds = db.prepare(`
        SELECT rb.book_id FROM read_books rb
        WHERE rb.username = ?
          AND (rb.book_id LIKE 'local:%' OR EXISTS (SELECT 1 FROM active_books b WHERE b.id = rb.book_id))
      `);
    }
    if (!_stmtReadSeries) _stmtReadSeries = db.prepare(_readSeriesSql(''));
  }

  function _getCachedRead(username) {
    const c = _readCache.get(username);
    if (c && Date.now() < c.expiresAt) return c;
    _readCache.delete(username);
    return null;
  }

  function _buildReadCache(username) {
    _ensureReadStmts();
    const rows = _stmtReadIds.all(username);
    const ids = new Set(rows.map((r) => r.book_id));
    const entry = { ids, series: null, expiresAt: Date.now() + READ_CACHE_TTL_MS };
    _readCache.set(username, entry);
    if (_readCache.size > 200) {
      const oldest = _readCache.keys().next().value;
      if (oldest !== undefined) _readCache.delete(oldest);
    }
    return entry;
  }

  function _readSeriesOf(entry, username, langs = null) {
    const rawLangs = Array.isArray(langs) ? langs : [];
    const codes = [...new Set(rawLangs.map((l) => String(l || '').trim().toLowerCase()).filter(Boolean))].sort();
    const key = codes.join(',');
    if (!entry.seriesByLang) entry.seriesByLang = new Map();
    if (!entry.seriesByLang.has(key)) {
      /* A user-controlled ?lang= must not create unbounded per-user caches. */
      if (entry.seriesByLang.size >= 16) entry.seriesByLang.delete(entry.seriesByLang.keys().next().value);
      let rows;
      if (!key) {
        _ensureReadStmts();
        rows = _stmtReadSeries.all(username, username);
      } else {
        const valid = codes.filter((code) => /^[a-z]{2,8}$/.test(code));
        let stmt = _stmtReadSeriesByLang.get(key);
        if (!stmt) {
          if (_stmtReadSeriesByLang.size >= 32) _stmtReadSeriesByLang.clear();
          const langWhere = valid.length
            ? ` AND lower(trim(b.lang)) IN (${valid.map(() => '?').join(',')})`
            : ' AND 0';
          stmt = db.prepare(_readSeriesSql(langWhere));
          _stmtReadSeriesByLang.set(key, stmt);
        }
        rows = stmt.all(username, username, ...valid);
      }
      const names = new Set(rows.map((r) => String(r.series_name || '')).filter(Boolean));
      entry.seriesByLang.set(key, names);
      if (!key) entry.series = names;
    }
    return entry.seriesByLang.get(key);
  }

  function invalidateReadCache(username) {
    if (username) _readCache.delete(username);
    else _readCache.clear();
  }

  function getReadBookIdSet(username) {
    if (!username) return new Set();
    const c = _getCachedRead(username);
    return c ? c.ids : _buildReadCache(username).ids;
  }

  function getFullyReadSeriesNames(username, langs = null) {
    if (!username) return new Set();
    const c = _getCachedRead(username);
    return _readSeriesOf(c || _buildReadCache(username), username, langs);
  }

  function _ensureUserStatsStmt() {
    if (!_stmtUserStats) {
      _stmtUserStats = db.prepare(`
        SELECT
          (SELECT COUNT(*) FROM reading_history rh
            JOIN active_books b ON b.id = rh.book_id
            WHERE rh.username = ?
              AND NOT EXISTS (
                SELECT 1 FROM read_books rb
                WHERE rb.username = rh.username AND rb.book_id = rh.book_id
              )
          ) AS readingCount,
          (SELECT COUNT(*) FROM bookmarks bk WHERE bk.username = ? AND EXISTS (SELECT 1 FROM active_books bb WHERE bb.id = bk.book_id)) AS bookmarkCount,
          (SELECT COUNT(*) FROM read_books rb2 JOIN active_books ab2 ON ab2.id = rb2.book_id WHERE rb2.username = ?) AS readBooksCount,
          (SELECT COUNT(*) FROM favorite_authors WHERE username = ?) AS favoriteAuthorsCount,
          (SELECT COUNT(*) FROM favorite_series WHERE username = ?) AS favoriteSeriesCount,
          (SELECT COUNT(*) FROM shelves WHERE username = ?) AS shelvesCount,
          (SELECT COUNT(*) FROM smart_shelves WHERE username = ?) AS smartShelvesCount,
          (SELECT COUNT(*) FROM reader_bookmarks rbm WHERE rbm.username = ? AND (rbm.book_id LIKE 'local:%' OR EXISTS (SELECT 1 FROM active_books ab3 WHERE ab3.id = rbm.book_id))) AS readerBookmarksCount,
          (SELECT COUNT(*) FROM reader_annotations ra WHERE ra.username = ? AND (ra.book_id LIKE 'local:%' OR EXISTS (SELECT 1 FROM active_books ab4 WHERE ab4.id = ra.book_id))) AS readerAnnotationsCount,
          (SELECT created_at FROM users WHERE username = ?) AS createdAt,
          (SELECT COUNT(*) FROM want_to_read w JOIN active_books ab5 ON ab5.id = w.book_id
            WHERE w.username = ?
              AND NOT EXISTS (SELECT 1 FROM read_books rb5 WHERE rb5.username = w.username AND rb5.book_id = w.book_id)
              AND NOT EXISTS (SELECT 1 FROM reading_history rh5 WHERE rh5.username = w.username AND rh5.book_id = w.book_id)
          ) AS wantCount,
          (SELECT COUNT(*) FROM book_ratings br6 JOIN active_books ab6 ON ab6.id = br6.book_id WHERE br6.username = ?) AS ratedCount
      `);
    }
    return _stmtUserStats;
  }

  function getUserStats(username) {
    const row = _ensureUserStatsStmt().get(username, username, username, username, username, username, username, username, username, username, username, username);
    return {
      sentCount: db.prepare('SELECT COUNT(DISTINCT book_id) AS n FROM ereader_sends WHERE username = ?').get(username).n,
      downloadedCount: db.prepare(`
        SELECT COUNT(*) AS n FROM user_downloads ud
        JOIN active_books b ON b.id = ud.book_id WHERE ud.username = ?
      `).get(username).n,
      readingCount: row?.readingCount || 0,
      bookmarkCount: row?.bookmarkCount || 0,
      readBooksCount: row?.readBooksCount || 0,
      favoriteAuthorsCount: row?.favoriteAuthorsCount || 0,
      favoriteSeriesCount: row?.favoriteSeriesCount || 0,
      shelvesCount: row?.shelvesCount || 0,
      smartShelvesCount: row?.smartShelvesCount || 0,
      readerBookmarksCount: row?.readerBookmarksCount || 0,
      readerAnnotationsCount: row?.readerAnnotationsCount || 0,
      wantCount: row?.wantCount || 0,
      ratedCount: row?.ratedCount || 0,
      createdAt: row?.createdAt || null
    };
  }

  function getReadingGoal(username, year = new Date().getFullYear()) {
    _stmtGetReadingGoal ??= db.prepare('SELECT goal FROM reading_goals WHERE username = ? AND year = ?');
    return Number(_stmtGetReadingGoal.get(String(username || ''), Number(year))?.goal) || 0;
  }

  function setReadingGoal(username, year, goal) {
    const y = Math.floor(Number(year));
    const g = Math.floor(Number(goal) || 0);
    if (!Number.isFinite(y) || y < 1900 || y > 3000) throw new Error('Invalid year');
    if (g <= 0) {
      _stmtDeleteReadingGoal ??= db.prepare('DELETE FROM reading_goals WHERE username = ? AND year = ?');
      _stmtDeleteReadingGoal.run(String(username || ''), y);
      return 0;
    }
    const value = Math.min(1000, g);
    _stmtSetReadingGoal ??= db.prepare(`
      INSERT INTO reading_goals (username, year, goal) VALUES (?, ?, ?)
      ON CONFLICT(username, year) DO UPDATE SET goal = excluded.goal
    `);
    _stmtSetReadingGoal.run(String(username || ''), y, value);
    return value;
  }

  function getUserReadingStats(username) {
    _stmtReadByYear ??= db.prepare(`
      SELECT substr(rb.created_at, 1, 4) AS year, COUNT(*) AS count
      FROM read_books rb
      JOIN active_books b ON b.id = rb.book_id
      WHERE rb.username = ? AND substr(rb.created_at, 1, 4) GLOB '[0-9][0-9][0-9][0-9]'
      GROUP BY year
      ORDER BY year DESC
      LIMIT 8
    `);
    _stmtReadTopAuthors ??= db.prepare(`
      SELECT a.name AS name, a.display_name AS displayName, COUNT(*) AS count
      FROM read_books rb
      JOIN active_books b ON b.id = rb.book_id
      JOIN book_authors ba ON ba.book_id = rb.book_id
      JOIN authors a ON a.id = ba.author_id
      WHERE rb.username = ?
      GROUP BY a.id
      ORDER BY count DESC, a.name
      LIMIT 5
    `);
    _stmtReadTopGenres ??= db.prepare(`
      SELECT g.name AS name, COUNT(*) AS count
      FROM read_books rb
      JOIN active_books b ON b.id = rb.book_id
      JOIN book_genres bg ON bg.book_id = rb.book_id
      JOIN genres_catalog g ON g.id = bg.genre_id
      WHERE rb.username = ?
      GROUP BY g.id
      ORDER BY count DESC, g.name
      LIMIT 5
    `);
    const year = new Date().getFullYear();
    _stmtReadByMonth ??= db.prepare(`
      SELECT CAST(substr(rb.created_at, 6, 2) AS INTEGER) AS month, COUNT(*) AS count
      FROM read_books rb
      JOIN active_books b ON b.id = rb.book_id
      WHERE rb.username = ? AND substr(rb.created_at, 1, 4) = ?
      GROUP BY month
    `);
    const byMonth = Array.from({ length: 12 }, () => 0);
    for (const row of _stmtReadByMonth.all(username, String(year))) {
      if (row.month >= 1 && row.month <= 12) byMonth[row.month - 1] = Number(row.count) || 0;
    }
    return {
      year,
      goal: getReadingGoal(username, year),
      readThisYear: byMonth.reduce((sum, n) => sum + n, 0),
      byMonth,
      readByYear: _stmtReadByYear.all(username),
      topAuthors: _stmtReadTopAuthors.all(username),
      topGenres: withGenreNameEn(_stmtReadTopGenres.all(username).map((g) => ({ ...g, displayName: formatGenreLabel(g.name) })))
    };
  }

  function getUserYearReview(
    username,
    year = new Date().getFullYear(),
    sentPage = 1,
    sentOnly = false,
    downloadedPage = 1,
    downloadedOnly = false
  ) {
    const allTime = year === 'all';
    const y = allTime ? '' : String(Math.trunc(Number(year)) || new Date().getFullYear());
    _yearReviewStmts ??= {
      books: db.prepare(`
        SELECT b.id AS id, b.title AS title, b.authors AS authors, b.series, b.series_no AS seriesNo, rb.created_at AS readAt
        FROM read_books rb
        JOIN active_books b ON b.id = rb.book_id
        WHERE rb.username = ? AND (? = '' OR substr(rb.created_at, 1, 4) = ?)
        ORDER BY rb.created_at DESC, b.id
      `),
      authors: db.prepare(`
        SELECT a.name AS name, COALESCE(a.display_name, a.name) AS displayName, COUNT(*) AS count
        FROM read_books rb
        JOIN active_books b ON b.id = rb.book_id
        JOIN book_authors ba ON ba.book_id = rb.book_id
        JOIN authors a ON a.id = ba.author_id
        WHERE rb.username = ? AND (? = '' OR substr(rb.created_at, 1, 4) = ?)
        GROUP BY a.id ORDER BY count DESC, a.name LIMIT 5
      `),
      genres: db.prepare(`
        SELECT g.name AS name, COUNT(*) AS count
        FROM read_books rb
        JOIN active_books b ON b.id = rb.book_id
        JOIN book_genres bg ON bg.book_id = rb.book_id
        JOIN genres_catalog g ON g.id = bg.genre_id
        WHERE rb.username = ? AND (? = '' OR substr(rb.created_at, 1, 4) = ?)
        GROUP BY g.id ORDER BY count DESC, g.name LIMIT 5
      `),
      series: db.prepare(`
        SELECT sc.name AS name, COALESCE(sc.display_name, sc.name) AS displayName, COUNT(*) AS count
        FROM read_books rb
        JOIN active_books b ON b.id = rb.book_id
        JOIN book_series bs ON bs.book_id = rb.book_id
        JOIN series_catalog sc ON sc.id = bs.series_id
        WHERE rb.username = ? AND (? = '' OR substr(rb.created_at, 1, 4) = ?)
        GROUP BY sc.id HAVING count > 1 ORDER BY count DESC, sc.name LIMIT 3
      `),
      ratings: db.prepare(`
        SELECT br.book_id AS id, br.rating AS rating
        FROM read_books rb
        JOIN active_books b ON b.id = rb.book_id
        JOIN book_ratings br ON br.username = rb.username AND br.book_id = rb.book_id
        WHERE rb.username = ? AND (? = '' OR substr(rb.created_at, 1, 4) = ?)
        ORDER BY br.rating DESC, rb.created_at DESC
      `),
      sentCount: db.prepare("SELECT COUNT(DISTINCT book_id) AS n FROM ereader_sends WHERE username = ? AND (? = '' OR year = ?)"),
      sent: db.prepare(`
        SELECT es.book_id AS id, es.title AS title, es.authors AS authors, es.series AS series,
               es.format AS format, MAX(es.sent_at) AS sentAt,
               (SELECT b.ext FROM active_books b WHERE b.id = es.book_id LIMIT 1) AS ext,
               CASE WHEN EXISTS (SELECT 1 FROM active_books b WHERE b.id = es.book_id) THEN 1 ELSE 0 END AS available
        FROM ereader_sends es WHERE es.username = ? AND (? = '' OR es.year = ?)
        GROUP BY es.book_id ORDER BY sentAt DESC, title, es.book_id LIMIT 30 OFFSET ?
      `),
      downloadedCount: db.prepare(`
        SELECT COUNT(*) AS n FROM user_downloads ud
        JOIN active_books b ON b.id = ud.book_id
        WHERE ud.username = ? AND (? = '' OR substr(ud.downloaded_at, 1, 4) = ?)
      `),
      downloaded: db.prepare(`
        SELECT b.id AS id, b.title AS title, b.authors AS authors, b.series AS series,
               b.ext AS format, b.ext AS ext, ud.downloaded_at AS downloadedAt
        FROM user_downloads ud
        JOIN active_books b ON b.id = ud.book_id
        WHERE ud.username = ? AND (? = '' OR substr(ud.downloaded_at, 1, 4) = ?)
        ORDER BY ud.downloaded_at DESC, b.title, b.id LIMIT 30 OFFSET ?
      `),
      years: db.prepare(`
        SELECT DISTINCT substr(rb.created_at, 1, 4) AS year
        FROM read_books rb
        WHERE rb.username = ? AND substr(rb.created_at, 1, 4) GLOB '[0-9][0-9][0-9][0-9]'
        UNION SELECT year FROM ereader_sends WHERE username = ?
        UNION SELECT substr(ud.downloaded_at, 1, 4) FROM user_downloads ud
          WHERE ud.username = ? AND substr(ud.downloaded_at, 1, 4) GLOB '[0-9][0-9][0-9][0-9]'
        ORDER BY year DESC
        LIMIT 20
      `),
    };
    const sentCount = _yearReviewStmts.sentCount.get(username, y, y).n;
    const pages = Math.ceil(sentCount / 30);
    const page = Math.max(1, Math.min(pages, Math.trunc(Number(sentPage)) || 1));
    const sent = { count: sentCount, page, pages, items: _yearReviewStmts.sent.all(username, y, y, (page - 1) * 30) };
    if (sentOnly) return { sent };
    const downloadedCount = _yearReviewStmts.downloadedCount.get(username, y, y).n;
    const downloadedPages = Math.ceil(downloadedCount / 30);
    const downloadedPageNum = Math.max(1, Math.min(downloadedPages, Math.trunc(Number(downloadedPage)) || 1));
    const downloaded = {
      count: downloadedCount,
      page: downloadedPageNum,
      pages: downloadedPages,
      items: _yearReviewStmts.downloaded.all(username, y, y, (downloadedPageNum - 1) * 30)
    };
    if (downloadedOnly) return { downloaded };
    const books = _yearReviewStmts.books.all(username, y, y);
    const byMonth = Array.from({ length: 12 }, () => 0);
    for (const book of books) {
      const month = Number(String(book.readAt || '').slice(5, 7));
      if (month >= 1 && month <= 12) byMonth[month - 1] += 1;
    }
    const busiest = byMonth.reduce((best, n, i) => (n > byMonth[best] ? i : best), 0);
    const perYear = new Map();
    for (const book of books) {
      const by = Number(String(book.readAt || '').slice(0, 4));
      if (by >= 1900) perYear.set(by, (perYear.get(by) || 0) + 1);
    }
    const byYear = [...perYear.entries()].sort((a, b) => a[0] - b[0]).slice(-12).map(([yr, count]) => ({ year: yr, count }));
    const ratings = _yearReviewStmts.ratings.all(username, y, y);
    const brief = (b) => (b ? { id: b.id, title: b.title, authors: b.authors || '' } : null);
    const byId = new Map(books.map((b) => [b.id, b]));
    return {
      year: allTime ? 'all' : Number(y),
      allTime,
      total: books.length,
      goal: allTime ? 0 : getReadingGoal(username, Number(y)),
      byMonth: allTime ? null : byMonth,
      busiestMonth: !allTime && books.length ? busiest + 1 : null,
      byYear: allTime ? byYear : null,
      busiestYear: allTime && byYear.length ? byYear.reduce((best, r) => (r.count > best.count ? r : best)).year : null,
      first: brief(books[books.length - 1]),
      last: brief(books[0]),
      covers: books.slice(0, YEAR_REVIEW_COVERS).map(b => ({ ...brief(b), ...(b.series ? { series: b.series, seriesNo: b.seriesNo } : {}) })),
      topAuthors: _yearReviewStmts.authors.all(username, y, y),
      topGenres: withGenreNameEn(_yearReviewStmts.genres.all(username, y, y).map((g) => ({ ...g, displayName: formatGenreLabel(g.name) }))),
      topSeries: _yearReviewStmts.series.all(username, y, y),
      ratedCount: ratings.length,
      averageRating: ratings.length ? Math.round((ratings.reduce((sum, r) => sum + r.rating, 0) / ratings.length) * 10) / 10 : null,
      favorite: ratings.length && ratings[0].rating >= 4 ? brief(byId.get(ratings[0].id)) : null,
      sent,
      downloaded,
      years: _yearReviewStmts.years.all(username, username, username).map((r) => Number(r.year)),
    };
  }

  /**
   * Admin-only overview of one account: last sign-in, counters and the most recent
   * "reading now", read and downloaded books (same visibility rules as the user's own lists).
   */
  function getAdminUserActivity(username, limit = 50) {
    const name = String(username || '').trim();
    if (!name) return null;
    const lim = Math.max(1, Math.min(200, Math.trunc(Number(limit)) || 50));
    _stmtAdminActivityUser ??= db.prepare(`
      SELECT username, role, created_at AS createdAt,
             COALESCE(blocked, 0) AS blocked, last_login_at AS lastLoginAt
      FROM users
      WHERE username = ?
    `);
    const user = _stmtAdminActivityUser.get(name);
    if (!user) return null;
    _adminActivityStmts ??= {
      reading: db.prepare(`
        SELECT b.id, b.title, b.authors, b.ext, b.series, b.series_no AS seriesNo,
               rh.last_opened_at AS lastOpenedAt, rh.open_count AS openCount,
               COALESCE(rp.progress, 0) AS readProgress
        FROM reading_history rh
        JOIN active_books b ON b.id = rh.book_id
        LEFT JOIN reading_positions rp ON rp.username = rh.username AND rp.book_id = rh.book_id
        WHERE rh.username = ?
          AND NOT EXISTS (
            SELECT 1 FROM read_books rb
            WHERE rb.username = rh.username AND rb.book_id = rh.book_id
          )
        ORDER BY rh.last_opened_at DESC
        LIMIT ?
      `),
      read: db.prepare(`
        SELECT b.id, b.title, b.authors, b.ext, b.series, b.series_no AS seriesNo,
               rb.created_at AS readAt
        FROM read_books rb
        JOIN active_books b ON b.id = rb.book_id
        WHERE rb.username = ?
        ORDER BY rb.created_at DESC, b.id
        LIMIT ?
      `),
      downloaded: db.prepare(`
        SELECT b.id, b.title, b.authors, b.ext AS format, b.series, b.series_no AS seriesNo,
               ud.downloaded_at AS downloadedAt
        FROM user_downloads ud
        JOIN active_books b ON b.id = ud.book_id
        WHERE ud.username = ?
        ORDER BY ud.downloaded_at DESC, b.title, b.id
        LIMIT ?
      `)
    };
    return {
      user,
      stats: getUserStats(name),
      limit: lim,
      reading: _adminActivityStmts.reading.all(name, lim),
      read: _adminActivityStmts.read.all(name, lim),
      downloaded: _adminActivityStmts.downloaded.all(name, lim)
    };
  }

  function resetStatements() {
    _stmtGetEreaderEmail = null;
    _stmtSetEreaderEmail = null;
    _stmtReadBooksCount = null;
    _stmtReadIds = null;
    _stmtReadSeries = null;
    _stmtReadSeriesByLang.clear();
    _stmtUserStats = null;
    _stmtReadByYear = null;
    _stmtReadTopAuthors = null;
    _stmtReadTopGenres = null;
    _stmtReadByMonth = null;
    _yearReviewStmts = null;
    _stmtGetUserDownloadedBooks = null;
    _stmtGetUserSentBooks = null;
    _stmtAdminActivityUser = null;
    _adminActivityStmts = null;
  }

  return {
    getUserBrowseViewPrefs,
    getUserContentLangsRaw,
    setUserContentLangsRaw,
    getUserHideRead,
    setUserHideRead,
    getUserDownloadFormat,
    setUserDownloadFormat,
    getUserHomeLayoutRaw,
    setUserHomeLayoutRaw,
    getUserTelegramDigest,
    setUserTelegramDigest,
    setUserBrowseViewPrefs,
    getEreaderEmail,
    setUserEreaderEmail,
    assertAccountEmailAvailable,
    assertEreaderEmailAvailable,
    setUserAccountEmail,
    setEreaderEmail,
    recordUserDownload,
    getUserDownloadedBooks,
    getUserSentBooks,
    getReadBooks,
    getReadBooksCount,
    invalidateReadCache,
    getReadBookIdSet,
    getFullyReadSeriesNames,
    getUserStats,
    getUserReadingStats,
    getUserYearReview,
    getAdminUserActivity,
    getReadingGoal,
    setReadingGoal,
    resetStatements
  };
}
