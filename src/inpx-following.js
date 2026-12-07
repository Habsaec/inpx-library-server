import { db, getMeta, setMeta, getReadBookIdSet } from './db.js';
import { queryAsync } from './services/query-pool.js';
import { languageFilterClause } from './user-content-langs.js';
import { buildCatalogExtraFilters } from './inpx-filters.js';

/** Row has a usable ISO `YYYY-MM-DD` catalog date (INPX `date`). */
export const ISO_DATE_PRED = (alias = '') => {
  const col = alias ? `${alias}.date` : 'date';
  return `${col} IS NOT NULL AND LENGTH(TRIM(${col})) >= 10 AND SUBSTR(${col}, 1, 10) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'`;
};

/*
 * «Новое у любимых»: unread books of the user's favorite authors and series added to the
 * catalog (INPX `date`) within FOLLOWING_WINDOW_DAYS of the newest dated book. The sidebar
 * badge counts the ones newer than the last visit of /library/following (meta following_seen:<user>).
 */
const FOLLOWING_WINDOW_DAYS = 90;
const FOLLOWING_BADGE_TTL_MS = 600_000;

/* One scan of the favorites' recent books per user (≈ 0.15–0.5 s with dozens of favorite authors) serves the page,
   the total, the sidebar badge and the home shelf: they used to run 3 – 4 such scans per request. */
const FOLLOWING_LIST_TTL_MS = 600_000;
const FOLLOWING_LIST_MAX = 5000;

function followingSeenKey(username) {
  return `following_seen:${username}`;
}

export function createInpxFollowingStore({
  resolveRecentCatalogCutoff,
  mapBookListRow,
  attachSeriesListsToBooks,
  attachCachedAnnotationsToBooks
}) {
  const _followingBadgeMemo = new Map(); // username -> { count, at }
  const _followingListMemo = new Map(); // username -> { rows: [{ id, d, lang }], at, cutoff }

  /* The books of the 90-day window with their author / series ids: shared by every user (one ~0.15 s scan per
     catalog change / 10 min). A user's list is then a JS filter over ~11k rows by his favorite ids, language and
     read set — no SQL per user, which was 0.3–0.5 s with dozens of favorite authors. */
  let _followingWindowMemo = null; // { cutoff, books: [{ id, d, lang, authors: number[], series: number[] }], at }
  let _followingWindowRefresh = null;

  /** Catalog changed: per-user lists are dropped, the shared window is served once more and rebuilt off-thread. */
  function clearCaches() {
    _followingListMemo.clear();
    if (_followingWindowMemo) _followingWindowMemo.at = 0;
  }

  function followingCutoffDate() {
    const bounds = resolveRecentCatalogCutoff();
    if (!bounds?.maxDate) return null;
    const d = new Date(`${bounds.maxDate}T00:00:00Z`);
    if (Number.isNaN(d.getTime())) return null;
    d.setUTCDate(d.getUTCDate() - FOLLOWING_WINDOW_DAYS);
    return { cutoff: d.toISOString().slice(0, 10), maxDate: bounds.maxDate };
  }

  /** True when the favorites cover fewer books than a quarter of the recent window (decided from catalog counters). */
  function followingFavoritesDriven(username, cutoff) {
    try {
      const fav = db.prepare(`
        SELECT (SELECT COALESCE(SUM(a.book_count), 0) FROM favorite_authors fa JOIN authors a ON a.id = fa.author_id WHERE fa.username = ?)
             + (SELECT COALESCE(SUM(s.book_count), 0) FROM favorite_series fs JOIN series_catalog s ON s.id = fs.series_id WHERE fs.username = ?) AS volume
      `).get(username, username).volume;
      const windowBooks = db.prepare(`SELECT COUNT(*) AS c FROM books WHERE deleted = 0 AND SUBSTR(date, 1, 10) >= ?`).get(cutoff).c;
      return Number(fav) * 4 < Number(windowBooks);
    } catch {
      return true;
    }
  }

  /** FROM/WHERE shared by the list and the counter; positional params in order. */
  function followingSqlParts(username, cutoff, { lang = '', langs = null, newerThan = '' } = {}) {
    const extra = buildCatalogExtraFilters({ lang, langs });
    const where = [
      `${ISO_DATE_PRED('active_books')}`,
      `SUBSTR(active_books.date, 1, 10) >= ?`,
      `NOT EXISTS (SELECT 1 FROM read_books rb WHERE rb.username = ? AND rb.book_id = active_books.id)`,
      ...(newerThan ? [`SUBSTR(active_books.date, 1, 10) > ?`] : []),
      ...extra.map((f) => f.where)
    ];
    if (followingFavoritesDriven(username, cutoff)) {
      // Few favorites: start from their books (cheap when the favorites are small)
      const cte = `
      WITH fav(book_id) AS (
        SELECT ba.book_id FROM favorite_authors fa JOIN book_authors ba ON ba.author_id = fa.author_id WHERE fa.username = ?
        UNION
        SELECT bs.book_id FROM favorite_series fs JOIN book_series bs ON bs.series_id = fs.series_id WHERE fs.username = ?
      )`;
      const body = `
      FROM fav
      JOIN active_books ON active_books.id = fav.book_id
      WHERE ${where.join(' AND ')}`;
      const params = [username, username, cutoff, username, ...(newerThan ? [newerThan] : []), ...extra.flatMap((f) => f.params)];
      return { cte, body, params };
    }
    /* Many favorites: start from the recent window instead. Its books were imported together, so they sit in
       neighbouring pages of `books` (the date index narrows it), while the favorites' books are scattered over the
       whole table — 55 favorite authors meant tens of thousands of random page reads (~minute on a cold 3 GB
       Docker host). Membership in the favorites is then a cheap lookup by book id. */
    const cte = '';
    const body = `
      FROM active_books
      WHERE ${where.join(' AND ')}
        AND (EXISTS (SELECT 1 FROM book_authors ba JOIN favorite_authors fa ON fa.author_id = ba.author_id
                     WHERE ba.book_id = active_books.id AND fa.username = ?)
          OR EXISTS (SELECT 1 FROM book_series bs JOIN favorite_series fs ON fs.series_id = bs.series_id
                     WHERE bs.book_id = active_books.id AND fs.username = ?))`;
    const params = [cutoff, username, ...(newerThan ? [newerThan] : []), ...extra.flatMap((f) => f.params), username, username];
    return { cte, body, params };
  }

  function buildFollowingWindow(cutoff, bookRows, authorRows, seriesRows) {
    const books = bookRows.map((r) => ({ id: r.id, d: r.d, lang: String(r.lang || '').trim().toLowerCase(), authors: [], series: [] }));
    const byId = new Map(books.map((b) => [b.id, b]));
    for (const row of authorRows) byId.get(row.bookId)?.authors.push(row.refId);
    for (const row of seriesRows) byId.get(row.bookId)?.series.push(row.refId);
    _followingWindowMemo = { cutoff, books, at: Date.now() };
    return books;
  }

  function followingWindowSql() {
    const pred = `${ISO_DATE_PRED('ab')} AND SUBSTR(ab.date, 1, 10) >= ?`;
    return {
      books: `SELECT ab.id AS id, SUBSTR(ab.date, 1, 10) AS d, ab.lang AS lang FROM active_books ab WHERE ${pred} ORDER BY d DESC, ab.id DESC`,
      authors: `SELECT ba.book_id AS bookId, ba.author_id AS refId FROM active_books ab JOIN book_authors ba ON ba.book_id = ab.id WHERE ${pred}`,
      series: `SELECT bs.book_id AS bookId, bs.series_id AS refId FROM active_books ab JOIN book_series bs ON bs.book_id = ab.id WHERE ${pred}`
    };
  }

  /** Builds / refreshes the shared window on the query worker, so no request (sidebar badge included) scans it. */
  async function warmFollowingWindow() {
    try {
      const window = followingCutoffDate();
      if (!window) return;
      const hit = _followingWindowMemo;
      if (hit && hit.cutoff === window.cutoff && Date.now() - hit.at < FOLLOWING_LIST_TTL_MS) return;
      if (!_followingWindowRefresh) {
        const q = followingWindowSql();
        const params = [window.cutoff];
        _followingWindowRefresh = Promise.all([queryAsync(q.books, params), queryAsync(q.authors, params), queryAsync(q.series, params)])
          .then(([b, a, s2]) => { buildFollowingWindow(window.cutoff, b, a, s2); })
          .catch(() => {})
          .finally(() => { _followingWindowRefresh = null; });
      }
      await _followingWindowRefresh;
    } catch { /* the sync build below still works */ }
  }

  function followingWindowBooks(cutoff) {
    const hit = _followingWindowMemo;
    if (hit && hit.cutoff === cutoff) {
      // a stale window is still good for a while: serve it and refresh in the background
      if (Date.now() - hit.at >= FOLLOWING_LIST_TTL_MS) void warmFollowingWindow();
      return hit.books;
    }
    const q = followingWindowSql();
    return buildFollowingWindow(
      cutoff, db.prepare(q.books).all(cutoff), db.prepare(q.authors).all(cutoff), db.prepare(q.series).all(cutoff)
    );
  }

  function followingRows(username, langs) {
    // Favorite-matched window books are memoized per user; the read set and the languages are applied on every
    // call (cheap, a few hundred rows) so that marking a book read shows up at once.
    let matched = null;
    const hit = _followingListMemo.get(username);
    const window = followingCutoffDate();
    if (!window) return [];
    if (hit && Date.now() - hit.at < FOLLOWING_LIST_TTL_MS && hit.cutoff === window.cutoff) {
      matched = hit.rows;
    } else {
      matched = [];
      const favAuthors = new Set(db.prepare('SELECT author_id AS id FROM favorite_authors WHERE username = ?').all(username).map((r) => r.id));
      const favSeries = new Set(db.prepare('SELECT series_id AS id FROM favorite_series WHERE username = ?').all(username).map((r) => r.id));
      if (favAuthors.size || favSeries.size) {
        for (const book of followingWindowBooks(window.cutoff)) {
          if (book.authors.some((id) => favAuthors.has(id)) || book.series.some((id) => favSeries.has(id))) {
            matched.push({ id: book.id, d: book.d, lang: book.lang });
            if (matched.length >= FOLLOWING_LIST_MAX) break;
          }
        }
      }
      if (_followingListMemo.size >= 200) _followingListMemo.delete(_followingListMemo.keys().next().value);
      _followingListMemo.set(username, { rows: matched, at: Date.now(), cutoff: window.cutoff });
    }
    if (!matched.length) return matched;
    const clause = languageFilterClause('lang', '', langs);
    if (clause && clause.where === '0') return [];
    const allowed = clause ? new Set(clause.params.map((l) => String(l).toLowerCase())) : null;
    const read = getReadBookIdSet(username);
    return matched.filter((r) => (!allowed || allowed.has(r.lang)) && !read.has(r.id));
  }

  function getFollowingNewBooks(username, { page = 1, pageSize = 24, lang = '', langs = null, newerThan = '' } = {}) {
    const u = String(username || '').trim();
    const window = followingCutoffDate();
    if (!u || !window) return { total: 0, items: [] };
    const offset = (Math.max(1, page) - 1) * pageSize;
    if (lang) {
      // an explicit page language: the rare path stays a direct query
      const { cte, body, params } = followingSqlParts(u, window.cutoff, { lang, langs, newerThan });
      const total = db.prepare(`${cte} SELECT COUNT(*) AS count ${body}`).get(...params).count;
      const items = db.prepare(`${cte}
        SELECT active_books.id, active_books.title, active_books.authors, active_books.genres, active_books.series,
               active_books.series_no AS seriesNo, active_books.ext, active_books.lang, active_books.lib_rate AS libRate,
               active_books.archive_name AS archiveName, active_books.deleted, active_books.date
        ${body}
        ORDER BY SUBSTR(active_books.date, 1, 10) DESC, active_books.id DESC
        LIMIT ? OFFSET ?`).all(...params, pageSize, offset).map(mapBookListRow);
      attachSeriesListsToBooks(items);
      attachCachedAnnotationsToBooks(items);
      return { total, items };
    }
    const all = followingRows(u, langs);
    const rows = newerThan ? all.filter((r) => r.d > newerThan) : all;
    const ids = rows.slice(offset, offset + pageSize).map((r) => r.id);
    let items = [];
    if (ids.length) {
      const byId = new Map(db.prepare(`
        SELECT id, title, authors, genres, series, series_no AS seriesNo, ext, lang, lib_rate AS libRate,
               archive_name AS archiveName, deleted, date
        FROM active_books WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids).map((row) => [row.id, row]));
      items = ids.map((id) => byId.get(id)).filter(Boolean).map(mapBookListRow);
      attachSeriesListsToBooks(items);
      attachCachedAnnotationsToBooks(items);
    }
    return { total: rows.length, items };
  }

  /** Unseen «Новое у любимых» for the sidebar badge (memoized; cleared on favorite changes and visits).
   *  `unseenOnly: false` counts the whole list — the «Моя библиотека» hub shows totals, like the page itself. */
  function getFollowingNewCount(username, { langs = null, unseenOnly = true } = {}) {
    const u = String(username || '').trim();
    if (!u) return 0;
    const memoKey = unseenOnly ? u : `${u}\u0000all`;
    const memo = _followingBadgeMemo.get(memoKey);
    if (memo && Date.now() - memo.at < FOLLOWING_BADGE_TTL_MS) return memo.count;
    let count = 0;
    try {
      const hasFavorites = db.prepare(`
        SELECT 1 FROM favorite_authors WHERE username = ? UNION ALL SELECT 1 FROM favorite_series WHERE username = ? LIMIT 1
      `).get(u, u);
      if (hasFavorites && followingCutoffDate()) {
        const seen = unseenOnly ? String(getMeta(followingSeenKey(u)) || '') : '';
        const rows = followingRows(u, langs);
        count = seen ? rows.filter((r) => r.d > seen).length : rows.length;
      }
    } catch (err) {
      console.warn('[following] badge count failed:', err.message);
    }
    _followingBadgeMemo.set(memoKey, { count, at: Date.now() });
    return count;
  }

  /** Visiting /library/following marks everything up to the newest catalog date as seen. */
  function markFollowingSeen(username) {
    const u = String(username || '').trim();
    const window = followingCutoffDate();
    if (!u || !window) return;
    setMeta(followingSeenKey(u), window.maxDate);
    // everything up to maxDate is seen now: the badge is 0, no recount needed
    _followingBadgeMemo.set(u, { count: 0, at: Date.now() });
  }

  function invalidateFollowingBadge(username) {
    if (username) {
      const u = String(username).trim();
      _followingBadgeMemo.delete(u);
      _followingBadgeMemo.delete(`${u}\u0000all`);
      _followingListMemo.delete(u);
    } else {
      _followingBadgeMemo.clear();
      _followingListMemo.clear();
    }
  }

  return {
    clearCaches,
    followingCutoffDate,
    warmFollowingWindow,
    getFollowingNewBooks,
    getFollowingNewCount,
    markFollowingSeen,
    invalidateFollowingBadge
  };
}
