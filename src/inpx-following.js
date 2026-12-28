import { readLibraryPage } from './services/library-page.js';
import { db, getMeta, setMeta, getReadBookIdSet } from './db.js';
import { workerMemoryMB } from './services/cache-registry.js';
import { queryAsync } from './services/query-pool.js';
import { languageFilterClause } from './user-content-langs.js';
import { buildCatalogExtraFilters } from './inpx-filters.js';

/** Row has a usable ISO `YYYY-MM-DD` catalog date (INPX `date`). */
export const ISO_DATE_PRED = (alias = '') => {
  const col = alias ? `${alias}.date` : 'date';
  return `${col} IS NOT NULL AND LENGTH(TRIM(${col})) >= 10 AND SUBSTR(${col}, 1, 10) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'`;
};

/** Row has a usable ISO `YYYY-MM-DD[ HH:MM:SS]` first-added timestamp (`books.created_at`). */
export const ADDED_AT_PRED = (alias = '') => {
  const col = alias ? `${alias}.created_at` : 'created_at';
  // The ten required characters already exclude NULL and short strings.
  return `${col} GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'`;
};

/** Normalize a `YYYY-MM-DD` or `YYYY-MM-DD HH:MM:SS` stamp to 19 chars for lexicographical comparison. */
export function normalizeAddedStamp(value, { endOfDay = false } = {}) {
  const s = String(value || '').trim();
  if (s.length < 10) return '';
  if (s.length === 10) return `${s} ${endOfDay ? '23:59:59' : '00:00:00'}`;
  return s.slice(0, 19);
}

/*
 * «Новое у любимых»: unread books of the user's favorite authors and series added to the
 * catalog (`created_at`) within FOLLOWING_WINDOW_DAYS of the newest dated book. The sidebar
 * badge counts the ones newer than the last visit of /library/following (meta following_seen:<user>).
 */
const FOLLOWING_WINDOW_DAYS = 90;
const FOLLOWING_BADGE_TTL_MS = 600_000;

/* One scan of the favorites' recent books per user (≈ 0.15–0.5 s with dozens of favorite authors) serves the page,
   the total, the sidebar badge and the home shelf: they used to run 3 – 4 such scans per request. */
const FOLLOWING_LIST_TTL_MS = 600_000;
const FOLLOWING_LIST_CACHE_LIMIT = 5000;
const windowLimit = workerMemoryMB <= 2048 ? 12000 : 40000;

function followingSeenKey(username) {
  return `following_seen:${username}`;
}

export function createInpxFollowingStore({
  resolveRecentCatalogCutoff,
  mapBookListRow,
  attachSeriesListsToBooks,
  attachCachedAnnotationsToBooks
}) {
  const _followingBadgeMemo = new Map(); // one language selection per username and count mode
  const _followingListMemo = new Map(); // username -> { rows: [{ id, d, lang }], at, cutoff }

  /* The books of the 90-day window with their author / series ids: shared by every user (one ~0.15 s scan per
     catalog change / 10 min). A user's list is then a JS filter over ~11k rows by his favorite ids, language and
     read set — no SQL per user, which was 0.3–0.5 s with dozens of favorite authors. */
  let _followingWindowMemo = null; // { cutoff, books: [{ id, d, lang, authors: number[], series: number[] }], at }
  let _followingWindowRefresh = null;
  let _followingWindowGeneration = 0;

  /** Catalog changed: drop per-user lists/badges and the shared window (new rows must show at once). */
  function clearCaches() {
    _followingListMemo.clear();
    _followingBadgeMemo.clear();
    _followingWindowGeneration += 1;
    _followingWindowRefresh = null; // an older in-flight refresh is ignored by its generation guard
    _followingWindowMemo = null;
  }

  function followingCutoffDate() {
    const bounds = resolveRecentCatalogCutoff();
    if (!bounds?.maxDate) return null;
    const d = new Date(`${bounds.maxDate}T00:00:00Z`);
    if (Number.isNaN(d.getTime())) return null;
    d.setUTCDate(d.getUTCDate() - FOLLOWING_WINDOW_DAYS);
    const cutoff = d.toISOString().slice(0, 10);
    const maxStamp = bounds.maxStamp || normalizeAddedStamp(bounds.maxDate, { endOfDay: true });
    return { cutoff, cutoffStamp: `${cutoff} 00:00:00`, maxDate: bounds.maxDate, maxStamp };
  }

  /** Prefer favorite links for matches estimated below a quarter of the recent window. */
  function followingFavoritesDriven(username, cutoffStamp) {
    try {
      const fav = db.prepare(`
        SELECT (SELECT COALESCE(SUM(a.book_count), 0) FROM favorite_authors fa JOIN authors a ON a.id = fa.author_id WHERE fa.username = ?)
             + (SELECT COALESCE(SUM(s.book_count), 0) FROM favorite_series fs JOIN series_catalog s ON s.id = fs.series_id WHERE fs.username = ?) AS volume
      `).get(username, username).volume;
      if (!fav) return true;
      // Only need to know whether there is a row beyond this threshold.
      return !!db.prepare(`SELECT 1 FROM books WHERE deleted = 0 AND SUBSTR(created_at, 1, 19) >= ? LIMIT 1 OFFSET ?`)
        .get(cutoffStamp, 4 * fav);
    } catch {
      return true;
    }
  }

  /** FROM/WHERE shared by the list and the counter; positional params in order. */
  function followingSqlParts(username, cutoffStamp, { lang = '', langs = null, newerThan = '', seenIds = null } = {}) {
    const extra = buildCatalogExtraFilters({ lang, langs });
    const newerStamp = normalizeAddedStamp(newerThan, { endOfDay: true });
    const stamp = 'SUBSTR(active_books.created_at, 1, 19)';
    const after = seenIds
      ? [`(${stamp} > ? OR (${stamp} = ? AND active_books.id NOT IN (SELECT value FROM json_each(?))))`]
      : newerStamp ? [`${stamp} > ?`] : [];
    const afterParams = seenIds ? [newerStamp, newerStamp, seenIds] : newerStamp ? [newerStamp] : [];
    const where = [
      ADDED_AT_PRED('active_books'),
      `${stamp} >= ?`,
      `NOT EXISTS (SELECT 1 FROM read_books rb WHERE rb.username = ? AND rb.book_id = active_books.id)`,
      ...after,
      ...extra.map((f) => f.where)
    ];
    if (followingFavoritesDriven(username, cutoffStamp)) {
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
      const params = [username, username, cutoffStamp, username, ...afterParams, ...extra.flatMap((f) => f.params)];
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
    const params = [cutoffStamp, username, ...afterParams, ...extra.flatMap((f) => f.params), username, username];
    return { cte, body, params };
  }

  function buildFollowingWindow(cutoffStamp, bookRows, authorRows, seriesRows) {
    const books = bookRows.map((r) => ({ id: r.id, d: r.d, lang: String(r.lang || '').trim().toLowerCase(), authors: [], series: [] }));
    const byId = new Map(books.map((b) => [b.id, b]));
    for (const row of authorRows) byId.get(row.bookId)?.authors.push(row.refId);
    for (const row of seriesRows) byId.get(row.bookId)?.series.push(row.refId);
    _followingWindowMemo = { cutoff: cutoffStamp, books, at: Date.now() };
    return books;
  }

  function followingWindowSql() {
    const pred = `${ADDED_AT_PRED('ab')} AND SUBSTR(ab.created_at, 1, 19) >= ?`;
    return {
      books: `SELECT ab.id AS id, SUBSTR(ab.created_at, 1, 19) AS d, ab.lang AS lang FROM active_books ab WHERE ${pred} ORDER BY d DESC, ab.id DESC`,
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
      if (hit && hit.cutoff === window.cutoffStamp && Date.now() - hit.at < FOLLOWING_LIST_TTL_MS) return;
      if (!_followingWindowRefresh) {
        const generation = _followingWindowGeneration;
        const q = followingWindowSql();
        const params = [window.cutoffStamp];
        const job = (async () => {
          // A first import can put the entire catalog in the 90-day window.
          // Bound every worker result, including many-to-many links, before cloning.
          const options = { lane: 'heavy', priority: 'background' };
          const cutoff = window.cutoffStamp;
          const oversized = () => {
            if (generation === _followingWindowGeneration) {
              _followingWindowMemo = { cutoff, books: null, at: Date.now() };
              _followingListMemo.clear();
            }
          };
          const overflow = await queryAsync(
            'SELECT 1 FROM books WHERE SUBSTR(created_at, 1, 19) >= ? LIMIT 1 OFFSET ?',
            [cutoff, windowLimit], { ...options, mode: 'get' });
          if (overflow) return oversized();
          const rows = [];
          for (const sql of [q.books, q.authors, q.series]) {
            if (generation !== _followingWindowGeneration) return;
            const limit = sql === q.books ? windowLimit : windowLimit * 4;
            const part = await queryAsync(sql + ' LIMIT ?', [...params, limit + 1], options);
            if (part.length > limit) return oversized();
            rows.push(part);
          }
          if (generation === _followingWindowGeneration) buildFollowingWindow(cutoff, ...rows);
        })()
          .catch(() => {})
          .finally(() => { if (_followingWindowRefresh === job) _followingWindowRefresh = null; });
        _followingWindowRefresh = job;
      }
      await _followingWindowRefresh;
    } catch { /* exact SQL remains available */ }
  }

  function followingWindowBooks(cutoffStamp) {
    const hit = _followingWindowMemo;
    if (hit && hit.cutoff === cutoffStamp) {
      // a stale window is still good for a while: serve it and refresh in the background
      if (Date.now() - hit.at >= FOLLOWING_LIST_TTL_MS) void warmFollowingWindow();
      return hit.books;
    }
    return null;
  }

  /** True when the shared in-memory window matches the current catalog cutoff and can serve a request. */
  function hasWarmFollowingWindow(window) {
    return Boolean(window && _followingWindowMemo?.books && _followingWindowMemo.cutoff === window.cutoffStamp);
  }

  function followingRows(username, langs) {
    // Favorite-matched window books are memoized per user; the read set and the languages are applied on every
    // call (cheap, a few hundred rows) so that marking a book read shows up at once.
    let matched = null;
    const hit = _followingListMemo.get(username);
    const window = followingCutoffDate();
    if (!window) return [];
    if (hit && Date.now() - hit.at < FOLLOWING_LIST_TTL_MS && hit.cutoff === window.cutoffStamp) {
      matched = hit.rows;
    } else {
      matched = [];
      const favAuthors = new Set(db.prepare('SELECT author_id AS id FROM favorite_authors WHERE username = ?').all(username).map((r) => r.id));
      const favSeries = new Set(db.prepare('SELECT series_id AS id FROM favorite_series WHERE username = ?').all(username).map((r) => r.id));
      if (favAuthors.size || favSeries.size) {
        const books = followingWindowBooks(window.cutoffStamp);
        if (!books) return null;
        for (const book of books) {
          if (book.authors.some((id) => favAuthors.has(id)) || book.series.some((id) => favSeries.has(id))) {
            // The limit bounds memo memory only. Use exact SQL for larger lists.
            if (matched.length === FOLLOWING_LIST_CACHE_LIMIT) {
              matched = null;
              break;
            }
            matched.push(book);
          }
        }
      }
      if (_followingListMemo.size >= 200) _followingListMemo.delete(_followingListMemo.keys().next().value);
      _followingListMemo.set(username, { rows: matched, at: Date.now(), cutoff: window.cutoffStamp });
    }
    if (!matched?.length) return matched;
    const clause = languageFilterClause('lang', '', langs);
    if (clause && clause.where === '0') return [];
    const allowed = clause ? new Set(clause.params.map((l) => String(l).toLowerCase())) : null;
    const read = getReadBookIdSet(username);
    return matched.filter((r) => (!allowed || allowed.has(r.lang)) && !read.has(r.id));
  }

  function getFollowingNewBooks(username, { page = 1, pageSize = 24, lang = '', langs = null, newerThan = '', background = false } = {}) {
    const u = String(username || '').trim();
    const window = followingCutoffDate();
    if (!u || !window) return { total: 0, items: [] };
    const offset = (Math.max(1, page) - 1) * pageSize;
    const all = !lang && hasWarmFollowingWindow(window) ? followingRows(u, langs) : null;
    if (all === null) {
      // Explicit language, cold window or too many matches for the per-user memo.
      const { cte, body, params } = followingSqlParts(u, window.cutoffStamp, { lang, langs, newerThan });
      const countSql = `${cte} SELECT COUNT(*) AS count ${body}`;
      const pageSql = `${cte}
        SELECT active_books.id, active_books.title, active_books.authors, active_books.genres, active_books.series,
               active_books.series_no AS seriesNo, active_books.ext, active_books.lang, active_books.lib_rate AS libRate,
               active_books.archive_name AS archiveName, active_books.deleted, active_books.date
        ${body}
        ORDER BY SUBSTR(active_books.created_at, 1, 19) DESC, active_books.id DESC
        LIMIT ? OFFSET ?`;
      return readLibraryPage(countSql, params, pageSql, [...params, pageSize, offset], background, rows => {
        const items = rows.map(mapBookListRow);
        attachSeriesListsToBooks(items);
        attachCachedAnnotationsToBooks(items);
        return items;
      });
    }
    const newerStamp = normalizeAddedStamp(newerThan, { endOfDay: true });
    const rows = newerStamp ? all.filter((r) => r.d > newerStamp) : all;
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
    const languageKey = JSON.stringify(langs);
    const memo = _followingBadgeMemo.get(memoKey);
    if (memo && memo.languageKey === languageKey && Date.now() - memo.at < FOLLOWING_BADGE_TTL_MS) return memo.count;
    let count = 0;
    try {
      const hasFavorites = db.prepare(`
        SELECT 1 FROM favorite_authors WHERE username = ? UNION ALL SELECT 1 FROM favorite_series WHERE username = ? LIMIT 1
      `).get(u, u);
      const window = followingCutoffDate();
      if (hasFavorites && window) {
        // Legacy markers are just dates or timestamps. New markers also identify the
        // books already present in the last second, regardless of lexical id order.
        const marker = unseenOnly ? getMeta(followingSeenKey(u)) : '';
        const [date, seenIds] = String(marker || '').split('\n');
        const seen = normalizeAddedStamp(date, { endOfDay: true });
        const rows = hasWarmFollowingWindow(window) ? followingRows(u, langs) : null;
        if (rows !== null) {
          const known = seenIds ? new Set(JSON.parse(seenIds)) : null;
          count = seen ? rows.filter(r => r.d > seen || (known && r.d === seen && !known.has(r.id))).length : rows.length;
        } else {
          const { cte, body, params } = followingSqlParts(u, window.cutoffStamp, { langs, newerThan: seen, seenIds });
          count = Number(db.prepare(`${cte} SELECT COUNT(*) AS count ${body}`).get(...params).count) || 0;
        }
      }
    } catch (err) {
      console.warn('[following] badge count failed:', err.message);
    }
    _followingBadgeMemo.set(memoKey, { count, languageKey, at: Date.now() });
    return count;
  }

  /** Visiting /library/following marks everything up to the newest added timestamp as seen. */
  function markFollowingSeen(username) {
    const u = String(username || '').trim();
    const window = followingCutoffDate();
    if (!u || !window) return;
    const stamp = window.maxStamp || window.maxDate;
    // Keep only the boundary second, not the entire 90-day history. Stable ids survive
    // rebuilds, whereas SQLite rowids can change or be reused.
    const ids = db.prepare(`
      SELECT json_group_array(b.id) AS ids
      FROM active_books b
      WHERE SUBSTR(b.created_at, 1, 19) = ?
        AND (EXISTS (SELECT 1 FROM book_authors ba JOIN favorite_authors fa ON fa.author_id = ba.author_id
                     WHERE ba.book_id = b.id AND fa.username = ?)
          OR EXISTS (SELECT 1 FROM book_series bs JOIN favorite_series fs ON fs.series_id = bs.series_id
                     WHERE bs.book_id = b.id AND fs.username = ?))
    `).get(stamp, u, u).ids;
    setMeta(followingSeenKey(u), stamp + '\n' + ids);
    _followingBadgeMemo.delete(u);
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
