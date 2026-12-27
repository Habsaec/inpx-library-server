import { createBatchedWriteQueue } from '../services/db-write-queue.js';

/**
 * Per-user action trail for Admin → Users → Statistics.
 *
 * Append-only and bounded per account. Book titles are snapshotted so the history stays readable
 * after reindexing or deleting a source. This is not the security audit log — system_events owns that.
 */
export const USER_ACTIVITY_MAX_PER_USER = 500;
export const USER_ACTIVITY_PAGE_SIZE = 50;

export function createUserActivityStore({ db, registerQueue = true } = {}) {
  let _stmtAccount = null;
  let _stmtInsert = null;
  let _stmtPrune = null;
  let _stmtBookTitle = null;
  let _stmtCount = null;
  let _stmtList = null;
  let _forceAsync = false;

  function flushBatch(batch) {
    _stmtInsert ??= db.prepare(`
      INSERT INTO user_activity_log (username, action, book_id, book_title, details)
      SELECT ?, ?, ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM users WHERE username = ? AND activity_id = ?)
    `);
    _stmtPrune ??= db.prepare(`
      DELETE FROM user_activity_log
      WHERE username = ?
        AND id IN (
          SELECT id FROM user_activity_log
          WHERE username = ?
          ORDER BY id DESC
          LIMIT -1 OFFSET ?
        )
    `);
    const touchedUsers = new Set();
    db.transaction((rows) => {
      for (const row of rows) {
        let bookTitle = row.bookTitle;
        if (row.book && !bookTitle) {
          _stmtBookTitle ??= db.prepare('SELECT title FROM books WHERE id = ?');
          bookTitle = String(_stmtBookTitle.get(row.book)?.title || '').slice(0, 500);
        }
        const inserted = _stmtInsert.run(row.user, row.kind, row.book || null, bookTitle, row.detailsText, row.user, row.activityId).changes > 0;
        if (inserted) touchedUsers.add(row.user);
      }
      for (const user of touchedUsers) {
        _stmtPrune.run(user, user, USER_ACTIVITY_MAX_PER_USER);
      }
    })(batch);
  }

  const queue = createBatchedWriteQueue(flushBatch, {
    name: 'user_activity_log',
    batchSize: 50,
    flushIntervalMs: 500,
    maxBuffer: 2000,
    retry: { maxAttempts: 5, baseDelayMs: 25, maxDelayMs: 250 },
    register: registerQueue,
    onError(error) {
      if (process.env.INPX_TEST_RUN === '1') return;
      if (error?.code === 'SQLITE_ERROR') return;
      console.error('Failed to write user activity log', error);
    },
  });

  function recordUserActivity(username, action, { bookId = null, title = '', details = null } = {}) {
    const user = String(username ?? '').trim();
    const kind = String(action ?? '').trim().slice(0, 64);
    if (!user || !kind) return false;
    const book = bookId == null ? '' : String(bookId).trim();
    const bookTitle = String(title ?? '').trim().slice(0, 500);
    let detailsText = null;
    if (details != null) {
      try {
        detailsText = typeof details === 'string' ? details : JSON.stringify(details);
      } catch {
        detailsText = String(details);
      }
      detailsText = String(detailsText).slice(0, 1000);
    }
    let activityId;
    try {
      _stmtAccount ??= db.prepare('SELECT activity_id FROM users WHERE username = ?');
      activityId = _stmtAccount.get(user)?.activity_id;
    } catch (error) {
      if (!error.code?.startsWith('SQLITE_BUSY')) throw error;
      return false;
    }
    if (!activityId) return false;
    queue.enqueue({ user, activityId, kind, book, bookTitle, detailsText });
    if (process.env.INPX_TEST_RUN === '1' && !_forceAsync && !db.inTransaction) {
      queue.flushSync();
    }
    return true;
  }

  function parseDetails(raw) {
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  /** Newest-first page of actions for one account (admin only). */
  function getUserActivityLog(username, { page = 1, pageSize = USER_ACTIVITY_PAGE_SIZE } = {}) {
    if (!db.inTransaction) queue.flushSync();
    const name = String(username || '').trim();
    const size = Math.max(1, Math.min(100, Math.trunc(Number(pageSize)) || USER_ACTIVITY_PAGE_SIZE));
    if (!name) return { total: 0, page: 1, pages: 0, pageSize: size, items: [] };
    _stmtCount ??= db.prepare('SELECT COUNT(*) AS n FROM user_activity_log WHERE username = ?');
    const total = Number(_stmtCount.get(name)?.n) || 0;
    const pages = Math.ceil(total / size);
    const requested = Math.max(1, Math.trunc(Number(page)) || 1);
    const safePage = pages > 0 ? Math.min(requested, pages) : 1;
    _stmtList ??= db.prepare(`
      SELECT l.id, l.action, l.book_id AS bookId,
             COALESCE(NULLIF(l.book_title, ''), b.title, '') AS bookTitle,
             l.details, l.created_at AS createdAt
      FROM user_activity_log l
      LEFT JOIN books b ON b.id = l.book_id
      WHERE l.username = ?
      ORDER BY l.id DESC
      LIMIT ? OFFSET ?
    `);
    const items = _stmtList.all(name, size, (safePage - 1) * size).map((row) => ({
      ...row,
      details: parseDetails(row.details)
    }));
    return { total, page: safePage, pages, pageSize: size, items };
  }

  function resetStatements() {
    _stmtAccount = null;
    _stmtInsert = null;
    _stmtPrune = null;
    _stmtBookTitle = null;
    _stmtCount = null;
    _stmtList = null;
  }

  function discardUserActivityLog(username) {
    const name = String(username ?? '').trim();
    if (!name) return 0;
    return queue.dropWhere((row) => row.user === name);
  }

  function flushUserActivityLog() {
    return queue.flush();
  }

  function setAsyncMode(enabled) {
    _forceAsync = Boolean(enabled);
  }

  return {
    recordUserActivity,
    getUserActivityLog,
    discardUserActivityLog,
    resetStatements,
    flushUserActivityLog,
    setAsyncMode,
    disposeQueue: queue.dispose,
  };
}
