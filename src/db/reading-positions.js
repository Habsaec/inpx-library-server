import { IDLE_MS, sessionStatusFromActivityAt } from '../../public/position-sync.js';

export function createReadingPositionsStore({ db, recordUserActivity = () => false }) {
  const READER_SYNC_EPOCH = '1970-01-01T00:00:00.000Z';

  function touchReaderBookRevision(username, bookId, field) {
    const u = String(username || '').trim();
    const id = String(bookId ?? '');
    if (!u || !id) return;
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO reader_book_revisions (username, book_id, ${field}) VALUES (?, ?, ?)
      ON CONFLICT(username, book_id) DO UPDATE SET ${field} = excluded.${field}`).run(u, id, now);
  }

  function touchUserReaderRevision(username, field) {
    const u = String(username || '').trim();
    if (!u) return;
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO user_reader_revisions (username, ${field}) VALUES (?, ?)
      ON CONFLICT(username) DO UPDATE SET ${field} = excluded.${field}`).run(u, now);
  }

  function getReaderBookSyncMeta(username, bookId) {
    const u = String(username || '').trim();
    const id = String(bookId ?? '');
    const row = db.prepare('SELECT bookmarks_rev AS bookmarksRev, annotations_rev AS annotationsRev FROM reader_book_revisions WHERE username = ? AND book_id = ?').get(u, id);
    const pos = db.prepare('SELECT updated_at AS updatedAt, progress, revision FROM reading_positions WHERE username = ? AND book_id = ?').get(u, id);
    const bmCount = db.prepare('SELECT COUNT(*) AS cnt FROM reader_bookmarks WHERE username = ? AND book_id = ?').get(u, id)?.cnt || 0;
    const annCount = db.prepare('SELECT COUNT(*) AS cnt FROM reader_annotations WHERE username = ? AND book_id = ?').get(u, id)?.cnt || 0;
    const revision = pos?.revision != null ? Math.max(0, Number(pos.revision) || 0) : 0;
    return {
      bookmarksRev: row?.bookmarksRev || READER_SYNC_EPOCH,
      annotationsRev: row?.annotationsRev || READER_SYNC_EPOCH,
      positionUpdatedAt: pos?.updatedAt || null,
      positionProgress: Number(pos?.progress) || 0,
      positionRevision: revision,
      bookmarkCount: bmCount,
      annotationCount: annCount,
    };
  }

  const READER_SYNC_INDEX_MAX_IDS = 200;

  /**
   * Bulk dirty-check for silent background sync.
   * @param {string} username
   * @param {string[]} bookIds
   */
  function getReaderSyncIndex(username, bookIds) {
    const u = String(username || '').trim();
    const ids = [...new Set(
      (Array.isArray(bookIds) ? bookIds : [])
        .map((id) => String(id ?? '').trim())
        .filter(Boolean),
    )].slice(0, READER_SYNC_INDEX_MAX_IDS);

    const activity = getUserReaderActivitySyncMeta(u);
    if (ids.length === 0) {
      return { activity, books: [], unknownIds: [] };
    }

    const placeholders = ids.map(() => '?').join(',');
    const revRows = db.prepare(
      `SELECT book_id AS bookId, bookmarks_rev AS bookmarksRev, annotations_rev AS annotationsRev
       FROM reader_book_revisions WHERE username = ? AND book_id IN (${placeholders})`,
    ).all(u, ...ids);
    const posRows = db.prepare(
      `SELECT book_id AS bookId, updated_at AS updatedAt, progress, revision
       FROM reading_positions WHERE username = ? AND book_id IN (${placeholders})`,
    ).all(u, ...ids);
    const bmRows = db.prepare(
      `SELECT book_id AS bookId, COUNT(*) AS cnt FROM reader_bookmarks
       WHERE username = ? AND book_id IN (${placeholders}) GROUP BY book_id`,
    ).all(u, ...ids);
    const annRows = db.prepare(
      `SELECT book_id AS bookId, COUNT(*) AS cnt FROM reader_annotations
       WHERE username = ? AND book_id IN (${placeholders}) GROUP BY book_id`,
    ).all(u, ...ids);

    const revById = new Map(revRows.map((r) => [String(r.bookId), r]));
    const posById = new Map(posRows.map((r) => [String(r.bookId), r]));
    const bmById = new Map(bmRows.map((r) => [String(r.bookId), Number(r.cnt) || 0]));
    const annById = new Map(annRows.map((r) => [String(r.bookId), Number(r.cnt) || 0]));

    const books = ids.map((bookId) => {
      const rev = revById.get(bookId);
      const pos = posById.get(bookId);
      const revision = pos?.revision != null ? Math.max(0, Number(pos.revision) || 0) : 0;
      return {
        bookId,
        bookmarksRev: rev?.bookmarksRev || READER_SYNC_EPOCH,
        annotationsRev: rev?.annotationsRev || READER_SYNC_EPOCH,
        positionUpdatedAt: pos?.updatedAt || null,
        positionProgress: Number(pos?.progress) || 0,
        positionRevision: revision,
        bookmarkCount: bmById.get(bookId) || 0,
        annotationCount: annById.get(bookId) || 0,
      };
    });

    // Ids this catalog does not have (book downloaded from another server, or a source added
    // again under a new id). The client maps them with POST /api/books/resolve.
    const knownIds = new Set(
      db.prepare(`SELECT id FROM active_books WHERE id IN (${placeholders})`).all(...ids).map((r) => String(r.id)),
    );
    const unknownIds = ids.filter((id) => !knownIds.has(id) && !/^local:[a-f0-9]{64}$/.test(id));

    return { activity, books, unknownIds };
  }

  function getUserReaderActivitySyncMeta(username) {
    const u = String(username || '').trim();
    const row = db.prepare('SELECT read_books_rev AS readBooksRev, reading_history_rev AS readingHistoryRev FROM user_reader_revisions WHERE username = ?').get(u);
    const readCount = db.prepare(`
      SELECT COUNT(*) AS cnt FROM read_books rb
      JOIN active_books b ON b.id = rb.book_id
      WHERE rb.username = ?
    `).get(u)?.cnt || 0;
    const histCount = db.prepare(`
      SELECT COUNT(*) AS cnt FROM reading_history rh
      JOIN active_books b ON b.id = rh.book_id
      WHERE rh.username = ?
    `).get(u)?.cnt || 0;
    return {
      readBooksRev: row?.readBooksRev || READER_SYNC_EPOCH,
      readingHistoryRev: row?.readingHistoryRev || READER_SYNC_EPOCH,
      readBookCount: readCount,
      readingHistoryCount: histCount,
    };
  }

  let _stmtGetReadPos = null;
  function nullableFiniteNumber(value) {
    if (value == null || value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }

  function normalizeHolderSessionId(value) {
    const id = String(value ?? '').trim();
    if (!id || id.length > 128) return null;
    return id;
  }

  function getReadingPosition(username, bookId) {
    _stmtGetReadPos ??= db.prepare(
      `SELECT position, progress, fraction, fb2_href AS fb2Href, updated_at AS updatedAt,
              section_index AS sectionIndex, section_page_fraction AS sectionPageFraction,
              paginator_page AS paginatorPage, paginator_pages AS paginatorPages,
              layout_mode AS layoutMode, text_offset AS textOffset, text_quote AS textQuote,
              text_section_length AS textSectionLength,
              position_version AS positionVersion, revision,
              holder_session_id AS sessionId, last_user_activity_at AS lastUserActivityAt
       FROM reading_positions WHERE username = ? AND book_id = ?`,
    );
    const row = _stmtGetReadPos.get(username, bookId);
    if (!row) return null;
    const sessionId = row.sessionId ? String(row.sessionId) : null;
    const lastUserActivityAt = row.lastUserActivityAt || null;
    return {
      position: row.position || '',
      progress: Number(row.progress) || 0,
      fraction: row.fraction != null && Number.isFinite(Number(row.fraction)) ? Number(row.fraction) : null,
      fb2Href: row.fb2Href || null,
      sectionIndex: nullableFiniteNumber(row.sectionIndex),
      sectionPageFraction: nullableFiniteNumber(row.sectionPageFraction),
      paginatorPage: nullableFiniteNumber(row.paginatorPage),
      paginatorPages: nullableFiniteNumber(row.paginatorPages),
      layoutMode: typeof row.layoutMode === 'string' ? row.layoutMode : null,
      textOffset: nullableFiniteNumber(row.textOffset),
      textQuote: typeof row.textQuote === 'string' ? row.textQuote : null,
      textSectionLength: nullableFiniteNumber(row.textSectionLength),
      updatedAt: row.updatedAt || null,
      positionVersion: Number(row.positionVersion) || 1,
      revision: Math.max(1, Number(row.revision) || 1),
      sessionId,
      lastUserActivityAt,
      sessionStatus: sessionStatusFromActivityAt(lastUserActivityAt),
    };
  }

  let _stmtMigrateReadPos = null;
  let _stmtResetAndMigrateReadPos = null;
  function migrateReadingPositionToV4(username, bookId, { reset = false } = {}) {
    const sql = reset
      ? `UPDATE reading_positions SET
           position = '',
           progress = 0,
           fraction = NULL,
           fb2_href = NULL,
           section_index = NULL,
           section_page_fraction = NULL,
           paginator_page = NULL,
           paginator_pages = NULL,
           layout_mode = NULL,
           text_offset = NULL,
           text_quote = NULL,
           text_section_length = NULL,
           position_version = 4,
           revision = revision + 1,
           updated_at = datetime('now')
         WHERE username = ? AND book_id = ? AND position_version < 4`
      : `UPDATE reading_positions SET
           progress = 0,
           fraction = NULL,
           fb2_href = NULL,
           section_index = NULL,
           section_page_fraction = NULL,
           paginator_page = NULL,
           paginator_pages = NULL,
           layout_mode = NULL,
           text_offset = NULL,
           text_quote = NULL,
           text_section_length = NULL,
           position_version = 4,
           revision = revision + 1,
           updated_at = datetime('now')
         WHERE username = ? AND book_id = ? AND position_version < 4`;
    if (reset) {
      _stmtResetAndMigrateReadPos ??= db.prepare(sql);
      _stmtResetAndMigrateReadPos.run(username, bookId);
    } else {
      _stmtMigrateReadPos ??= db.prepare(sql);
      _stmtMigrateReadPos.run(username, bookId);
    }
    return getReadingPosition(username, bookId);
  }

  let _stmtSetReadPosCas = null;
  let _stmtSetReadPosIdleSteal = null;
  const IDLE_SQL_MODIFIER = `-${Math.round(IDLE_MS / 1000)} seconds`;

  function readingPositionWriteFields(position, progress, fraction, fb2Href, anchors = {}) {
    const fractionVal = Number.isFinite(Number(fraction)) ? Math.max(0, Math.min(1, Number(fraction))) : null;
    const fb2HrefVal = fb2Href != null && String(fb2Href).trim() ? String(fb2Href).trim() : null;
    const layoutMode =
      anchors?.layoutMode != null && String(anchors.layoutMode).trim()
        ? String(anchors.layoutMode).trim()
        : null;
    return {
      position: String(position),
      progress: Number(progress) || 0,
      fractionVal,
      fb2HrefVal,
      sectionIndex: nullableFiniteNumber(anchors?.sectionIndex),
      sectionPageFraction: nullableFiniteNumber(anchors?.sectionPageFraction),
      paginatorPage: nullableFiniteNumber(anchors?.paginatorPage),
      paginatorPages: nullableFiniteNumber(anchors?.paginatorPages),
      layoutMode,
      textOffset: nullableFiniteNumber(anchors?.textOffset),
      textQuote: anchors?.textQuote != null ? String(anchors.textQuote) : null,
      textSectionLength: nullableFiniteNumber(anchors?.textSectionLength),
      sessionId: normalizeHolderSessionId(anchors?.sessionId),
    };
  }

  function setReadingPositionCas(
    username,
    bookId,
    baseRevision,
    position,
    progress,
    fraction = null,
    fb2Href = null,
    anchors = {},
  ) {
    _stmtSetReadPosCas ??= db.prepare(`INSERT INTO reading_positions (
        username, book_id, position, progress, fraction, fb2_href,
        section_index, section_page_fraction, paginator_page, paginator_pages, layout_mode,
        text_offset, text_quote, text_section_length,
        holder_session_id, last_user_activity_at,
        position_version, revision, updated_at
      )
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), 4, 1, datetime('now')
      WHERE ? = 0 OR EXISTS (
        SELECT 1 FROM reading_positions
        WHERE username = ? AND book_id = ? AND revision = ?
      )
      ON CONFLICT(username, book_id) DO UPDATE SET
        position = excluded.position,
        progress = excluded.progress,
        fraction = excluded.fraction,
        fb2_href = excluded.fb2_href,
        section_index = excluded.section_index,
        section_page_fraction = excluded.section_page_fraction,
        paginator_page = excluded.paginator_page,
        paginator_pages = excluded.paginator_pages,
        layout_mode = excluded.layout_mode,
        text_offset = excluded.text_offset,
        text_quote = excluded.text_quote,
        text_section_length = excluded.text_section_length,
        holder_session_id = excluded.holder_session_id,
        last_user_activity_at = excluded.last_user_activity_at,
        position_version = 4,
        revision = reading_positions.revision + 1,
        updated_at = excluded.updated_at
      WHERE reading_positions.revision = ?
        AND (
          ? IS NULL
          OR reading_positions.holder_session_id IS NULL
          OR reading_positions.holder_session_id = ?
          OR reading_positions.last_user_activity_at IS NULL
          OR datetime(reading_positions.last_user_activity_at) <= datetime('now', ?)
        )
      RETURNING revision`);
    const fields = readingPositionWriteFields(position, progress, fraction, fb2Href, anchors);
    const normalizedBaseRevision = Number(baseRevision);
    const saved = _stmtSetReadPosCas.get(
      username,
      bookId,
      fields.position,
      fields.progress,
      fields.fractionVal,
      fields.fb2HrefVal,
      fields.sectionIndex,
      fields.sectionPageFraction,
      fields.paginatorPage,
      fields.paginatorPages,
      fields.layoutMode,
      fields.textOffset,
      fields.textQuote,
      fields.textSectionLength,
      fields.sessionId,
      normalizedBaseRevision,
      username,
      bookId,
      normalizedBaseRevision,
      normalizedBaseRevision,
      fields.sessionId,
      fields.sessionId,
      IDLE_SQL_MODIFIER,
    );
    return saved ? getReadingPosition(username, bookId) : null;
  }

  /**
   * A reader that closes gives up its hold: the next open (a new sessionId, on this or another
   * device) may write at once instead of getting 409 until the closed session turns idle (4 min).
   * Only the holder's own session can release; coordinates and revision are untouched.
   */
  function releaseReadingPositionSession(username, bookId, sessionId) {
    const id = String(sessionId || '').trim();
    if (!id) return false;
    const info = db.prepare(`
      UPDATE reading_positions SET last_user_activity_at = NULL
      WHERE username = ? AND book_id = ? AND holder_session_id = ? AND last_user_activity_at IS NOT NULL
    `).run(username, bookId, id);
    return info.changes > 0;
  }

  function setReadingPositionIdleSteal(
    username,
    bookId,
    expectedHolderSessionId,
    position,
    progress,
    fraction = null,
    fb2Href = null,
    anchors = {},
  ) {
    const holder = normalizeHolderSessionId(expectedHolderSessionId);
    const incoming = normalizeHolderSessionId(anchors?.sessionId);
    if (!holder || !incoming || holder === incoming) return null;
    _stmtSetReadPosIdleSteal ??= db.prepare(`UPDATE reading_positions SET
        position = ?,
        progress = ?,
        fraction = ?,
        fb2_href = ?,
        section_index = ?,
        section_page_fraction = ?,
        paginator_page = ?,
        paginator_pages = ?,
        layout_mode = ?,
        text_offset = ?,
        text_quote = ?,
        text_section_length = ?,
        holder_session_id = ?,
        last_user_activity_at = datetime('now'),
        position_version = 4,
        revision = revision + 1,
        updated_at = datetime('now')
      WHERE username = ?
        AND book_id = ?
        AND holder_session_id = ?
        AND (
          last_user_activity_at IS NULL
          OR datetime(last_user_activity_at) <= datetime('now', ?)
        )
      RETURNING revision`);
    const fields = readingPositionWriteFields(position, progress, fraction, fb2Href, anchors);
    const saved = _stmtSetReadPosIdleSteal.get(
      fields.position,
      fields.progress,
      fields.fractionVal,
      fields.fb2HrefVal,
      fields.sectionIndex,
      fields.sectionPageFraction,
      fields.paginatorPage,
      fields.paginatorPages,
      fields.layoutMode,
      fields.textOffset,
      fields.textQuote,
      fields.textSectionLength,
      incoming,
      username,
      bookId,
      holder,
      IDLE_SQL_MODIFIER,
    );
    return saved ? getReadingPosition(username, bookId) : null;
  }

  let _stmtDeleteReadHistory = null;
  function deleteReadingHistoryEntry(username, bookId) {
    const u = String(username || '').trim();
    const id = String(bookId ?? '');
    _stmtDeleteReadHistory ??= db.prepare('DELETE FROM reading_history WHERE username = ? AND book_id = ?');
    const result = _stmtDeleteReadHistory.run(u, id);
    if (result.changes > 0) {
      /* Removing a history row (or Undo) must not destroy the saved reading position. */
      touchUserReaderRevision(u, 'reading_history_rev');
    }
    return result.changes > 0;
  }

  /** Восстановление строки истории (для отмены удаления в профиле). */
  let _stmtUpsertReadHistory = null;
  let _stmtTouchReadHistory = null;
  let _stmtHistoryExists = null;

  /**
   * The history index sorts timestamp text. Store UTC with a space, as SQLite's CURRENT_TIMESTAMP does,
   * so a restored morning entry cannot sort ahead of a normal evening entry on the same day.
   */
  function normalizeReadingHistoryTimestamp(value) {
    const trimmed = typeof value === 'string' ? value.trim() : '';
    const sqliteUtc = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/.exec(trimmed);
    const iso = sqliteUtc ? `${sqliteUtc[1]}T${sqliteUtc[2]}Z` : trimmed;
    const parsed = /^\d{4}-\d{2}-\d{2}T/.test(iso) ? Date.parse(iso) : NaN;
    return new Date(Number.isFinite(parsed) ? parsed : Date.now())
      .toISOString().replace('T', ' ').replace(/(?:\.000)?Z$/, '');
  }

  function upsertReadingHistoryEntry(username, bookId, lastOpenedAt, openCount) {
    const opened = normalizeReadingHistoryTimestamp(lastOpenedAt);
    _stmtHistoryExists ??= db.prepare('SELECT 1 FROM reading_history WHERE username = ? AND book_id = ?');
    const existed = Boolean(_stmtHistoryExists.get(username, bookId));
    if (openCount === undefined) {
      // Omitted openCount is a touch: Android posts it on BOTH open and close (and for Undo),
      // so it must only move lastOpenedAt and preserve the existing counter (1 for a new row).
      // Web/lite book opens bump the counter once via recordReadingHistory().
      _stmtTouchReadHistory ??= db.prepare(`
        INSERT INTO reading_history(username, book_id, last_opened_at, open_count)
        VALUES(?, ?, ?, 1)
        ON CONFLICT(username, book_id) DO UPDATE SET
          last_opened_at = excluded.last_opened_at
      `);
      _stmtTouchReadHistory.run(username, bookId, opened);
    } else {
      // Explicit openCount replaces the counter (web Undo posts the previously shown value).
      const count = Math.max(1, Number(openCount) || 1);
      _stmtUpsertReadHistory ??= db.prepare(`
        INSERT INTO reading_history(username, book_id, last_opened_at, open_count)
        VALUES(?, ?, ?, ?)
        ON CONFLICT(username, book_id) DO UPDATE SET
          last_opened_at = excluded.last_opened_at,
          open_count = excluded.open_count
      `);
      _stmtUpsertReadHistory.run(username, bookId, opened, count);
    }
    if (!existed) recordUserActivity(username, 'open_book', { bookId });
    // An opened book leaves «Хочу прочитать» (Android reports opens through this path).
    db.prepare('DELETE FROM want_to_read WHERE username = ? AND book_id = ?').run(username, bookId);
    touchUserReaderRevision(username, 'reading_history_rev');
  }

  function resetStatements() {
    _stmtGetReadPos = null;
    _stmtMigrateReadPos = null;
    _stmtResetAndMigrateReadPos = null;
    _stmtSetReadPosCas = null;
    _stmtSetReadPosIdleSteal = null;
    _stmtDeleteReadHistory = null;
    _stmtUpsertReadHistory = null;
    _stmtTouchReadHistory = null;
    _stmtHistoryExists = null;
  }

  return {
    touchReaderBookRevision,
    touchUserReaderRevision,
    getReaderBookSyncMeta,
    getReaderSyncIndex,
    getUserReaderActivitySyncMeta,
    getReadingPosition,
    migrateReadingPositionToV4,
    setReadingPositionCas,
    releaseReadingPositionSession,
    setReadingPositionIdleSteal,
    deleteReadingHistoryEntry,
    normalizeReadingHistoryTimestamp,
    upsertReadingHistoryEntry,
    resetStatements
  };
}
