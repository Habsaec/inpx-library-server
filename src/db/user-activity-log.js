/**
 * Per-user action trail for Admin → Users → Statistics.
 *
 * Append-only and bounded per account. Book titles are snapshotted so the history stays readable
 * after reindexing or deleting a source. This is not the security audit log — system_events owns that.
 */
export const USER_ACTIVITY_MAX_PER_USER = 500;
export const USER_ACTIVITY_PAGE_SIZE = 50;

export function createUserActivityStore({ db }) {
  let _stmtInsert = null;
  let _stmtPrune = null;
  let _stmtBookTitle = null;
  let _stmtCount = null;
  let _stmtList = null;

  function recordUserActivity(username, action, { bookId = null, title = '', details = null } = {}) {
    const user = String(username ?? '').trim();
    const kind = String(action ?? '').trim().slice(0, 64);
    if (!user || !kind) return false;
    const book = bookId == null ? '' : String(bookId).trim();
    let bookTitle = String(title ?? '').trim().slice(0, 500);
    if (book && !bookTitle) {
      _stmtBookTitle ??= db.prepare('SELECT title FROM books WHERE id = ?');
      bookTitle = String(_stmtBookTitle.get(book)?.title || '').slice(0, 500);
    }
    let detailsText = null;
    if (details != null) {
      try {
        detailsText = typeof details === 'string' ? details : JSON.stringify(details);
      } catch {
        detailsText = String(details);
      }
      detailsText = String(detailsText).slice(0, 1000);
    }
    _stmtInsert ??= db.prepare(`
      INSERT INTO user_activity_log (username, action, book_id, book_title, details)
      VALUES (?, ?, ?, ?, ?)
    `);
    const inserted = _stmtInsert.run(user, kind, book || null, bookTitle, detailsText).changes > 0;
    if (inserted) {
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
      _stmtPrune.run(user, user, USER_ACTIVITY_MAX_PER_USER);
    }
    return inserted;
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
    _stmtInsert = null;
    _stmtPrune = null;
    _stmtBookTitle = null;
    _stmtCount = null;
    _stmtList = null;
  }

  return { recordUserActivity, getUserActivityLog, resetStatements };
}
