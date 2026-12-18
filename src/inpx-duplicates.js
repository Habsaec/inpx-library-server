import {
  db,
  getMeta,
  setMeta,
  refreshCatalogBookCounts,
  adjustCatalogCountsForBook,
  isBookInActiveView,
  suppressBook
} from './db.js';
import { createSortKey } from './text-normalize.js';

const DUP_SUMMARY_TTL_MS = 600_000;
const DUP_GROUPS_TTL_MS = 600_000;
const DUP_SCAN_META_KEY = 'duplicates_last_scan';

const DUP_FORMAT_RANK_SQL = `CASE lower(COALESCE(ext, ''))
  WHEN 'epub' THEN 1
  WHEN 'fb2' THEN 2
  WHEN 'mobi' THEN 3
  WHEN 'azw3' THEN 4
  WHEN 'djvu' THEN 5
  WHEN 'pdf' THEN 6
  WHEN 'doc' THEN 7
  WHEN 'docx' THEN 8
  WHEN 'rtf' THEN 9
  WHEN 'txt' THEN 10
  ELSE 99
END`;

const DUP_RANK_ORDER_SQL = `${DUP_FORMAT_RANK_SQL} ASC, COALESCE(source_id, 0) DESC, COALESCE(size, 0) DESC, id DESC`;

const DUP_LOSER_ROWS_SQL = `
  SELECT id, COALESCE(title, '') AS title, COALESCE(authors, '') AS authors,
         title_sort, COALESCE(author_sort, '') AS author_sort
  FROM (
    SELECT b.id, b.title, b.authors, b.title_sort, b.author_sort,
           ROW_NUMBER() OVER (
             PARTITION BY b.title_sort, COALESCE(b.author_sort, '')
             ORDER BY ${DUP_RANK_ORDER_SQL}
           ) AS rn
    FROM active_books b
    JOIN (
      SELECT title_sort, COALESCE(author_sort, '') AS author_sort
      FROM active_books
      WHERE title_sort IS NOT NULL AND title_sort != ''
      GROUP BY title_sort, COALESCE(author_sort, '')
      HAVING COUNT(*) > 1
    ) k ON k.title_sort = b.title_sort AND k.author_sort = COALESCE(b.author_sort, '')
    WHERE b.title_sort IS NOT NULL AND b.title_sort != ''
  ) ranked
  WHERE rn > 1
  UNION
  SELECT id, COALESCE(title, '') AS title, COALESCE(authors, '') AS authors,
         title_sort, COALESCE(author_sort, '') AS author_sort
  FROM (
    SELECT b.id, b.title, b.authors, b.title_sort, b.author_sort,
           ROW_NUMBER() OVER (
             PARTITION BY b.lib_id, archive_stem(b.archive_name)
             ORDER BY ${DUP_FORMAT_RANK_SQL.replace(/\bext\b/g, 'b.ext')} ASC,
                      COALESCE(b.source_id, 0) DESC, COALESCE(b.size, 0) DESC, b.id DESC
           ) AS rn
    FROM active_books b
    JOIN (
      SELECT lib_id, archive_stem(archive_name) AS stem
      FROM active_books
      WHERE lib_id IS NOT NULL AND TRIM(lib_id) != ''
      GROUP BY lib_id, stem
      HAVING COUNT(*) > 1 AND COUNT(DISTINCT source_id) > 1
    ) k ON k.lib_id = b.lib_id
       AND k.stem = archive_stem(b.archive_name)
  ) ranked_lib
  WHERE rn > 1
  UNION
  SELECT id, COALESCE(title, '') AS title, COALESCE(authors, '') AS authors,
         title_sort, COALESCE(author_sort, '') AS author_sort
  FROM (
    SELECT b.id, b.title, b.authors, b.title_sort, b.author_sort,
           ROW_NUMBER() OVER (
             PARTITION BY b.title_sort
             ORDER BY ${DUP_FORMAT_RANK_SQL.replace(/\bext\b/g, 'b.ext')} ASC,
                      COALESCE(b.source_id, 0) DESC, COALESCE(b.size, 0) DESC, b.id DESC
           ) AS rn
    FROM active_books b
    JOIN (
      SELECT title_sort
      FROM active_books
      WHERE title_sort IS NOT NULL AND title_sort != ''
      GROUP BY title_sort
      HAVING COUNT(*) = 2
         AND COUNT(DISTINCT source_id) = 2
         AND COUNT(DISTINCT COALESCE(author_sort, '')) > 1
    ) k ON k.title_sort = b.title_sort
  ) ranked_title
  WHERE rn > 1
`;

/* Every active book that belongs to at least one duplicate category (winners included).
   Used together with DUP_LOSER_ROWS_SQL: totalBooks - willDelete = number of logical groups. */
/* One ranked pass over all three duplicate categories for the exact summary. Counting distinct
   members and distinct rows with rn>1 yields the same totalBooks/willDelete as the separate
   member + loser UNIONs, but runs each window scan once instead of twice. */
const DUP_RANKED_SUMMARY_ROWS_SQL = `
  SELECT id, CASE WHEN rn > 1 THEN 1 ELSE 0 END AS loser
  FROM (
    SELECT b.id, ROW_NUMBER() OVER (
             PARTITION BY b.title_sort, COALESCE(b.author_sort, '')
             ORDER BY ${DUP_RANK_ORDER_SQL}
           ) AS rn
    FROM active_books b
    JOIN (
      SELECT title_sort, COALESCE(author_sort, '') AS author_sort
      FROM active_books
      WHERE title_sort IS NOT NULL AND title_sort != ''
      GROUP BY title_sort, COALESCE(author_sort, '')
      HAVING COUNT(*) > 1
    ) k ON k.title_sort = b.title_sort AND k.author_sort = COALESCE(b.author_sort, '')
    WHERE b.title_sort IS NOT NULL AND b.title_sort != ''
  ) ranked
  UNION ALL
  SELECT id, CASE WHEN rn > 1 THEN 1 ELSE 0 END AS loser
  FROM (
    SELECT b.id, ROW_NUMBER() OVER (
             PARTITION BY b.lib_id, archive_stem(b.archive_name)
             ORDER BY ${DUP_FORMAT_RANK_SQL.replace(/\bext\b/g, 'b.ext')} ASC,
                      COALESCE(b.source_id, 0) DESC, COALESCE(b.size, 0) DESC, b.id DESC
           ) AS rn
    FROM active_books b
    JOIN (
      SELECT lib_id, archive_stem(archive_name) AS stem
      FROM active_books
      WHERE lib_id IS NOT NULL AND TRIM(lib_id) != ''
      GROUP BY lib_id, stem
      HAVING COUNT(*) > 1 AND COUNT(DISTINCT source_id) > 1
    ) k ON k.lib_id = b.lib_id AND k.stem = archive_stem(b.archive_name)
  ) ranked_lib
  UNION ALL
  SELECT id, CASE WHEN rn > 1 THEN 1 ELSE 0 END AS loser
  FROM (
    SELECT b.id, ROW_NUMBER() OVER (
             PARTITION BY b.title_sort
             ORDER BY ${DUP_FORMAT_RANK_SQL.replace(/\bext\b/g, 'b.ext')} ASC,
                      COALESCE(b.source_id, 0) DESC, COALESCE(b.size, 0) DESC, b.id DESC
           ) AS rn
    FROM active_books b
    JOIN (
      SELECT title_sort
      FROM active_books
      WHERE title_sort IS NOT NULL AND title_sort != ''
      GROUP BY title_sort
      HAVING COUNT(*) = 2
         AND COUNT(DISTINCT source_id) = 2
         AND COUNT(DISTINCT COALESCE(author_sort, '')) > 1
    ) k ON k.title_sort = b.title_sort
  ) ranked_title
`;

const DUP_GROUP_MEMBER_ROWS_SQL = `
  SELECT a.id FROM active_books a
  JOIN (
    SELECT title_sort, COALESCE(author_sort, '') AS author_sort
    FROM active_books
    WHERE title_sort IS NOT NULL AND title_sort != ''
    GROUP BY title_sort, COALESCE(author_sort, '')
    HAVING COUNT(*) > 1
  ) k ON k.title_sort = a.title_sort AND k.author_sort = COALESCE(a.author_sort, '')
  UNION
  SELECT b.id FROM active_books b
  JOIN (
    SELECT lib_id, archive_stem(archive_name) AS stem
    FROM active_books
    WHERE lib_id IS NOT NULL AND TRIM(lib_id) != ''
    GROUP BY lib_id, stem
    HAVING COUNT(*) > 1 AND COUNT(DISTINCT source_id) > 1
  ) k ON k.lib_id = b.lib_id AND k.stem = archive_stem(b.archive_name)
  UNION
  SELECT b.id FROM active_books b
  JOIN (
    SELECT title_sort FROM active_books
    WHERE title_sort IS NOT NULL AND title_sort != ''
    GROUP BY title_sort
    HAVING COUNT(*) = 2
       AND COUNT(DISTINCT source_id) = 2
       AND COUNT(DISTINCT COALESCE(author_sort, '')) > 1
  ) k ON k.title_sort = b.title_sort
`;

const DUP_SNAPSHOT_KEYS_CTE = `
  dup_keys AS (
    SELECT title_sort, author_sort FROM duplicate_scan_keys
  )`;

const DUP_AUTHOR_FILTER_SQL = '(CAST(? AS INTEGER) = 0 OR instr(dk.author_sort, ?) > 0 OR instr(dk.title_sort, ?) > 0)';

export function getBookDuplicateCandidates(_bookId, _limit = 8) {
  return [];
}

export function createInpxDuplicatesStore({ readTimedCache, writeTimedCache }) {
  let _dupSummaryCache = null;
  const dupGroupsCache = new Map();
  let _stmtDupSummary = null;
  let _stmtDupSingleSummary = null;
  let _stmtDupLibSummary = null;
  let _stmtDupTitlePairSummary = null;
  let _stmtDupAuthorTotal = null;
  let _stmtDupAuthorPage = null;

  function getDuplicateScanMeta() {
    try {
      const raw = getMeta(DUP_SCAN_META_KEY);
      if (!raw) return null;
      const meta = JSON.parse(raw);
      return meta && meta.scannedAt ? meta : null;
    } catch {
      return null;
    }
  }

  function getDuplicatesSummary() {
    if (_dupSummaryCache && Date.now() < _dupSummaryCache.expiresAt) {
      return _dupSummaryCache.value;
    }
    const enabledSources = Number(db.prepare('SELECT COUNT(*) AS c FROM sources WHERE enabled = 1').get()?.c) || 0;
    if (enabledSources < 2) {
      /* With one enabled source only title+author groups exist; keep the old cheap aggregate
         instead of the cross-source UNION/window scans. */
      _stmtDupSingleSummary ??= db.prepare(`
        SELECT COALESCE(SUM(c), 0) AS totalBooks, COUNT(*) AS totalGroups
        FROM (
          SELECT COUNT(*) AS c FROM active_books
          WHERE title_sort IS NOT NULL AND title_sort != ''
          GROUP BY title_sort, COALESCE(author_sort, '')
          HAVING COUNT(*) > 1
        )
      `);
      const single = _stmtDupSingleSummary.get() || { totalBooks: 0, totalGroups: 0 };
      const totalBooks = Math.max(0, Number(single.totalBooks) || 0);
      const totalGroups = Math.max(0, Number(single.totalGroups) || 0);
      const value = { totalBooks, totalGroups, willDelete: Math.max(0, totalBooks - totalGroups) };
      _dupSummaryCache = { value, expiresAt: Date.now() + DUP_SUMMARY_TTL_MS };
      return value;
    }
    _stmtDupSummary ??= db.prepare(`
      SELECT COUNT(DISTINCT id) AS totalBooks,
             COUNT(DISTINCT CASE WHEN loser = 1 THEN id END) AS willDelete
      FROM (${DUP_RANKED_SUMMARY_ROWS_SQL})
    `);
    /* Count exactly the rows autoCleanDuplicates will hide (the three categories UNION-deduped);
       totalBooks counts distinct books in those groups (winners included), so groups = books - losers. */
    const summary = _stmtDupSummary.get() || { totalBooks: 0, willDelete: 0 };
    const willDelete = Math.max(0, Number(summary.willDelete) || 0);
    const totalBooks = Math.max(willDelete, Number(summary.totalBooks) || 0);
    const totalGroups = Math.max(0, totalBooks - willDelete);
    const value = { totalBooks, totalGroups, willDelete };
    _dupSummaryCache = { value, expiresAt: Date.now() + DUP_SUMMARY_TTL_MS };
    return value;
  }

  function runDuplicateScan({ summaryOverride = null } = {}) {
    const t0 = Date.now();
    db.transaction(() => {
      db.prepare('DELETE FROM duplicate_scan_keys').run();
      db.prepare(`
        INSERT INTO duplicate_scan_keys(title_sort, author_sort)
        SELECT title_sort, COALESCE(author_sort, '')
        FROM active_books
        WHERE title_sort IS NOT NULL AND title_sort != ''
        GROUP BY title_sort, COALESCE(author_sort, '')
        HAVING COUNT(*) > 1
      `).run();
    })();
    dupGroupsCache.clear();
    _dupSummaryCache = null;
    /* After auto-clean every loser (all three categories) is hidden, so no duplicate group can
       remain; callers may supply the known zero summary instead of paying for both UNION scans. */
    const summary = summaryOverride || getDuplicatesSummary();
    const meta = {
      scannedAt: new Date().toISOString(),
      tookMs: Date.now() - t0,
      totalGroups: summary.totalGroups,
      totalBooks: summary.totalBooks,
      willDelete: summary.willDelete
    };
    setMeta(DUP_SCAN_META_KEY, JSON.stringify(meta));
    return meta;
  }

  function getDuplicateGroups({ page = 1, pageSize = 50, filter = '' } = {}) {
    const needle = createSortKey(filter);
    const hasFilter = needle ? 1 : 0;
    const safePage = Math.min(1_000_000_000, Math.max(1, Math.floor(Number(page) || 1)));
    const safePageSize = Math.max(1, Math.min(200, Math.floor(Number(pageSize) || 50)));
    const offset = (safePage - 1) * safePageSize;
    if (!getDuplicateScanMeta()) return { total: 0, groups: [], scanned: false };
    const cacheKey = `${safePage}|${safePageSize}|${needle}`;
    const cachedGroups = readTimedCache(dupGroupsCache, cacheKey);
    if (cachedGroups) return cachedGroups;

    _stmtDupAuthorTotal ??= db.prepare(`
      WITH ${DUP_SNAPSHOT_KEYS_CTE}
      SELECT COUNT(*) AS count FROM (
        SELECT dk.author_sort FROM dup_keys dk
        WHERE ${DUP_AUTHOR_FILTER_SQL}
        GROUP BY dk.author_sort
      )
    `);
    _stmtDupAuthorPage ??= db.prepare(`
      WITH ${DUP_SNAPSHOT_KEYS_CTE},
      author_page AS (
        SELECT dk.author_sort FROM dup_keys dk
        WHERE ${DUP_AUTHOR_FILTER_SQL}
        GROUP BY dk.author_sort
        ORDER BY dk.author_sort ASC
        LIMIT ? OFFSET ?
      )
      SELECT b.id, b.title, b.authors, b.ext, b.lang, b.size, b.file_name, b.archive_name,
             b.title_sort, b.author_sort, b.source_id
      FROM active_books b
      JOIN dup_keys dk ON dk.title_sort = b.title_sort AND dk.author_sort = COALESCE(b.author_sort, '')
      JOIN author_page ap ON ap.author_sort = dk.author_sort
      ORDER BY COALESCE(b.author_sort, '') ASC, b.title_sort ASC, b.ext ASC, b.id ASC
    `);

    const total = Number(_stmtDupAuthorTotal.get(hasFilter, needle, needle)?.count) || 0;
    const rows = _stmtDupAuthorPage.all(hasFilter, needle, needle, safePageSize, offset);
    const groups = [];
    let current = null;
    for (const row of rows) {
      const key = row.author_sort || '';
      if (!current || current.key !== key) {
        const authors = row.authors || '';
        current = { key, title: authors, authors, items: [] };
        groups.push(current);
      }
      current.items.push(row);
    }
    for (const group of groups) {
      const perTitle = new Map();
      for (const item of group.items) {
        const k = item.title_sort || '';
        perTitle.set(k, (perTitle.get(k) || 0) + 1);
      }
      group.items = group.items.filter((item) => perTitle.get(item.title_sort || '') > 1);
    }
    const result = { total, groups: groups.filter((group) => group.items.length), scanned: true };
    writeTimedCache(dupGroupsCache, cacheKey, result, DUP_GROUPS_TTL_MS, 40);
    return result;
  }

  function adjustDuplicateScanAfterDelete(book) {
    const meta = getDuplicateScanMeta();
    if (!meta || !book.title_sort) return;
    const authorSort = book.author_sort || '';
    const inSnapshot = db.prepare('SELECT 1 FROM duplicate_scan_keys WHERE title_sort = ? AND author_sort = ?').get(book.title_sort, authorSort);
    if (!inSnapshot) return;
    const remaining = Number(db.prepare(`
      SELECT COUNT(*) AS c FROM active_books WHERE title_sort = ? AND COALESCE(author_sort, '') = ?
    `).get(book.title_sort, authorSort)?.c) || 0;
    meta.willDelete = Math.max(0, (Number(meta.willDelete) || 0) - 1);
    meta.totalBooks = Math.max(0, (Number(meta.totalBooks) || 0) - 1);
    if (remaining < 2) {
      db.prepare('DELETE FROM duplicate_scan_keys WHERE title_sort = ? AND author_sort = ?').run(book.title_sort, authorSort);
      meta.totalBooks = Math.max(0, meta.totalBooks - remaining);
      meta.totalGroups = Math.max(0, (Number(meta.totalGroups) || 0) - 1);
    }
    setMeta(DUP_SCAN_META_KEY, JSON.stringify(meta));
  }

  function softDeleteBook(bookId) {
    const book = db.prepare('SELECT id, title, authors, title_sort, author_sort FROM books WHERE id = ? AND deleted = 0').get(String(bookId));
    if (!book) return 0;
    const wasVisible = isBookInActiveView(bookId);
    db.prepare('UPDATE books SET deleted = 1 WHERE id = ?').run(String(bookId));
    suppressBook(bookId, book.title || '', book.authors || '', 'user');
    if (wasVisible) adjustCatalogCountsForBook(bookId, -1);
    if (wasVisible) adjustDuplicateScanAfterDelete(book);
    return 1;
  }

  async function autoCleanDuplicates({ onProgress } = {}) {
    const t0 = Date.now();
    const report = (stage, extra = {}) => {
      onProgress?.({ stage, ...extra });
    };
    const yieldLoop = () => new Promise((resolve) => setImmediate(resolve));

    report('prepare', { percent: 2, deleted: 0, total: 0, groups: 0 });
    await yieldLoop();

    db.exec('DROP TABLE IF EXISTS dup_losers');
    try {
      report('rank', { percent: 8 });
      await yieldLoop();
      db.exec(`
        CREATE TEMP TABLE dup_losers AS
        ${DUP_LOSER_ROWS_SQL}
      `);
      const total = Number(db.prepare('SELECT COUNT(*) AS c FROM dup_losers').get()?.c) || 0;
      const totalBooksBefore = Number(db.prepare(`SELECT COUNT(*) AS c FROM (${DUP_GROUP_MEMBER_ROWS_SQL})`).get()?.c) || 0;
      report('rank', { percent: 48, total, deleted: 0 });
      await yieldLoop();

      report('hide', { percent: 52, total });
      const totalDeleted = db.prepare(`
        UPDATE books SET deleted = 1
        WHERE deleted = 0 AND id IN (SELECT id FROM dup_losers)
      `).run().changes;
      report('hide', { percent: 62, total, deleted: totalDeleted });
      await yieldLoop();

      report('suppress', { percent: 65, total, deleted: totalDeleted });
      db.exec(`
        INSERT INTO suppressed_books(book_id, title, authors, reason)
        SELECT id, title, authors, 'auto_clean' FROM dup_losers
        WHERE true
        ON CONFLICT(book_id) DO UPDATE SET
          reason = 'auto_clean',
          suppressed_at = CURRENT_TIMESTAMP
      `);
      const groupsCleaned = Math.max(0, totalBooksBefore - totalDeleted);
      report('suppress', { percent: 72, total, deleted: totalDeleted, groups: groupsCleaned });
      await yieldLoop();

      await refreshCatalogBookCounts({
        onProgress: (p) => report(p.stage, { ...p, total, deleted: totalDeleted, groups: groupsCleaned })
      });

      if (getDuplicateScanMeta()) {
        runDuplicateScan({ summaryOverride: { totalGroups: 0, totalBooks: 0, willDelete: 0 } });
      }

      console.log(`[autoCleanDuplicates] groups=${groupsCleaned} deleted=${totalDeleted} in ${Date.now() - t0}ms`);
      report('done', { percent: 100, total, deleted: totalDeleted, groups: groupsCleaned });
      return { groupsCleaned, totalDeleted };
    } finally {
      try { db.exec('DROP TABLE IF EXISTS dup_losers'); } catch { /* ignore */ }
    }
  }

  function previewAutoClean() {
    const meta = getDuplicateScanMeta();
    if (!meta) return { totalGroups: 0, totalBooks: 0, willDelete: 0 };
    return {
      totalGroups: Number(meta.totalGroups) || 0,
      totalBooks: Number(meta.totalBooks) || 0,
      willDelete: Math.max(0, Number(meta.willDelete) || 0)
    };
  }

  function clearCache() {
    dupGroupsCache.clear();
    _dupSummaryCache = null;
  }

  function resetStatements() {
    _stmtDupSummary = null;
    _stmtDupSingleSummary = null;
    _dupSummaryCache = null;
    _stmtDupLibSummary = null;
    _stmtDupTitlePairSummary = null;
    _stmtDupAuthorTotal = null;
    _stmtDupAuthorPage = null;
  }

  return {
    getDuplicateScanMeta,
    runDuplicateScan,
    getDuplicateGroups,
    softDeleteBook,
    autoCleanDuplicates,
    previewAutoClean,
    clearCache,
    resetStatements
  };
}
