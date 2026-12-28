import { safePage } from '../utils/safe-int.js';

export const READER_ANNOTATION_COLORS = ['yellow', 'green', 'blue', 'pink', 'underline'];

const ANNOTATION_COLOR_RANK_SQL = `CASE ra.color WHEN 'yellow' THEN 0 WHEN 'green' THEN 1 WHEN 'blue' THEN 2 WHEN 'pink' THEN 3 WHEN 'underline' THEN 4 ELSE 5 END`;
const ANNOTATION_QUERY_MAX_IDS = 5000;
const ANNOTATION_BOOK_SCOPE_SQL = "(ra.book_id LIKE 'local:%' OR EXISTS (SELECT 1 FROM active_books b WHERE b.id = ra.book_id))";
const ANNOTATION_BOOK_TITLE_SQL = "COALESCE((SELECT b.title FROM active_books b WHERE b.id = ra.book_id), ra.book_id)";
const ANNOTATION_BOOK_AUTHORS_SQL = "COALESCE((SELECT b.authors FROM active_books b WHERE b.id = ra.book_id), '')";
const ANNOTATION_BOOK_EXT_SQL = "COALESCE((SELECT b.ext FROM active_books b WHERE b.id = ra.book_id), '')";

function normalizeAnnotationIds(ids) {
  if (!Array.isArray(ids)) return null;
  const out = [];
  for (const raw of ids) {
    const id = Number(raw);
    if (Number.isInteger(id) && id > 0) out.push(id);
    if (out.length >= ANNOTATION_QUERY_MAX_IDS) break;
  }
  return out;
}

function annotationFilterSql(username, { color = '', bookId = '', q = '', ids = null } = {}, { skipColor = false } = {}) {
  const where = ['ra.username = ?'];
  const params = [username];
  if (!skipColor && READER_ANNOTATION_COLORS.includes(color)) {
    where.push('ra.color = ?');
    params.push(color);
  }
  if (bookId) {
    where.push('ra.book_id = ?');
    params.push(String(bookId));
  }
  const needle = String(q || '').trim().toLowerCase().slice(0, 200);
  if (needle) {
    const like = `%${needle.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    where.push(`(lower_unicode(ra.text) LIKE ? ESCAPE '\\' OR lower_unicode(ra.note) LIKE ? ESCAPE '\\' OR lower_unicode(${ANNOTATION_BOOK_TITLE_SQL}) LIKE ? ESCAPE '\\')`);
    params.push(like, like, like);
  }
  const idList = normalizeAnnotationIds(ids);
  if (idList) {
    if (idList.length) {
      where.push(`ra.id IN (${idList.map(() => '?').join(',')})`);
      params.push(...idList);
    } else {
      where.push('0');
    }
  }
  return { where: where.join(' AND '), params };
}

export function createReaderBookmarksAnnotationsStore({ db, touchReaderBookRevision }) {
  db.exec(`CREATE TABLE IF NOT EXISTS reader_annotations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL,
    book_id TEXT NOT NULL,
    cfi TEXT NOT NULL,
    text TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    color TEXT NOT NULL DEFAULT 'yellow',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_reader_annotations_user_book ON reader_annotations(username, book_id)');

  let _stmtGetReaderBookmarks = null;
  let _stmtAllReaderBm = null;
  let _stmtAllReaderBmPage = null;
  let _stmtAllReaderBmCount = null;
  let _stmtAddReaderBm = null;
  let _stmtFindReaderBmByPosition = null;
  let _stmtDelReaderBm = null;

  let _stmtGetReaderAnnotations = null;
  let _stmtAllReaderAnnotations = null;
  let _stmtAllReaderAnnPage = null;
  let _stmtAllReaderAnnCount = null;
  let _stmtAddReaderAnnotation = null;
  let _stmtFindReaderAnnotationByCfi = null;
  let _stmtUpdateReaderAnnotation = null;
  let _stmtDelReaderAnnotation = null;

  function getReaderBookmarks(username, bookId) {
    _stmtGetReaderBookmarks ??= db.prepare('SELECT id, position, title, created_at AS createdAt FROM reader_bookmarks WHERE username = ? AND book_id = ? ORDER BY created_at');
    return _stmtGetReaderBookmarks.all(username, bookId);
  }

  function getAllReaderBookmarks(username, limit = 10) {
    _stmtAllReaderBm ??= db.prepare(`
      SELECT rb.id, rb.book_id AS bookId, rb.position, rb.title AS label, rb.created_at AS createdAt,
             COALESCE((SELECT b.title FROM active_books b WHERE b.id = rb.book_id), rb.book_id) AS bookTitle,
             COALESCE((SELECT b.authors FROM active_books b WHERE b.id = rb.book_id), '') AS authors
      FROM reader_bookmarks rb
      WHERE rb.username = ? AND (rb.book_id LIKE 'local:%' OR EXISTS (SELECT 1 FROM active_books b WHERE b.id = rb.book_id))
      ORDER BY rb.created_at DESC
      LIMIT ?
    `);
    return _stmtAllReaderBm.all(username, limit);
  }

  function getAllReaderBookmarksPage(username, { page = 1, pageSize = 100 } = {}) {
    const safePageNum = safePage(page);
    const size = Math.min(500, Math.max(1, Math.floor(Number(pageSize) || 100)));
    const offset = (safePageNum - 1) * size;
    _stmtAllReaderBmPage ??= db.prepare(`
      SELECT rb.id, rb.book_id AS bookId, rb.position, rb.title AS label, rb.created_at AS createdAt,
             COALESCE((SELECT b.title FROM active_books b WHERE b.id = rb.book_id), rb.book_id) AS bookTitle,
             COALESCE((SELECT b.authors FROM active_books b WHERE b.id = rb.book_id), '') AS authors,
             COALESCE((SELECT b.ext FROM active_books b WHERE b.id = rb.book_id), '') AS ext
      FROM reader_bookmarks rb
      WHERE rb.username = ? AND (rb.book_id LIKE 'local:%' OR EXISTS (SELECT 1 FROM active_books b WHERE b.id = rb.book_id))
      ORDER BY rb.created_at DESC
      LIMIT ? OFFSET ?
    `);
    _stmtAllReaderBmCount ??= db.prepare(`
      SELECT COUNT(*) AS n
      FROM reader_bookmarks rb
      WHERE rb.username = ? AND (rb.book_id LIKE 'local:%' OR EXISTS (SELECT 1 FROM active_books b WHERE b.id = rb.book_id))
    `);
    const items = _stmtAllReaderBmPage.all(username, size, offset);
    const total = _stmtAllReaderBmCount.get(username)?.n || 0;
    return { items, total, page: safePageNum, pageSize: size };
  }

  function addReaderBookmark(username, bookId, position, title) {
    const anchor = String(position);
    _stmtAddReaderBm ??= db.prepare(`
      INSERT INTO reader_bookmarks (username, book_id, position, title)
      SELECT ?, ?, ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM reader_bookmarks WHERE username = ? AND book_id = ? AND position = ?)
    `);
    const info = _stmtAddReaderBm.run(username, bookId, anchor, String(title || ''), username, bookId, anchor);
    if (info.changes > 0) {
      touchReaderBookRevision(username, bookId, 'bookmarks_rev');
      return info.lastInsertRowid;
    }
    _stmtFindReaderBmByPosition ??= db.prepare(
      'SELECT id FROM reader_bookmarks WHERE username = ? AND book_id = ? AND position = ? ORDER BY id LIMIT 1'
    );
    return _stmtFindReaderBmByPosition.get(username, bookId, anchor)?.id ?? null;
  }

  function deleteReaderBookmark(id, username, bookId = null) {
    _stmtDelReaderBm ??= db.prepare(`
      DELETE FROM reader_bookmarks
      WHERE id = ? AND username = ? AND (? IS NULL OR book_id = ?)
      RETURNING book_id
    `);
    const [row] = _stmtDelReaderBm.all(id, username, bookId, bookId);
    if (!row) return false;
    if (row.book_id) touchReaderBookRevision(username, row.book_id, 'bookmarks_rev');
    return true;
  }

  function updateReaderBookmarkTitle(id, username, title, bookId = null) {
    const [row] = db.prepare(`
      UPDATE reader_bookmarks SET title = ?
      WHERE id = ? AND username = ? AND (? IS NULL OR book_id = ?)
      RETURNING book_id
    `).all(String(title || ''), id, username, bookId, bookId);
    if (!row) return false;
    touchReaderBookRevision(username, row.book_id, 'bookmarks_rev');
    return true;
  }

  function getReaderAnnotations(username, bookId) {
    _stmtGetReaderAnnotations ??= db.prepare('SELECT id, cfi, text, note, color, created_at AS createdAt FROM reader_annotations WHERE username = ? AND book_id = ? ORDER BY created_at');
    return _stmtGetReaderAnnotations.all(username, bookId);
  }

  function getAllReaderAnnotations(username, limit = 10) {
    _stmtAllReaderAnnotations ??= db.prepare(`
      SELECT ra.id, ra.book_id AS bookId, ra.cfi, ra.text, ra.note, ra.color, ra.created_at AS createdAt,
             ${ANNOTATION_BOOK_TITLE_SQL} AS bookTitle, ${ANNOTATION_BOOK_AUTHORS_SQL} AS authors
      FROM reader_annotations ra
      WHERE ra.username = ? AND ${ANNOTATION_BOOK_SCOPE_SQL}
      ORDER BY ra.created_at DESC
      LIMIT ?
    `);
    return _stmtAllReaderAnnotations.all(username, limit);
  }

  function getAllReaderAnnotationsPage(username, { page = 1, pageSize = 100 } = {}) {
    const safePageNum = safePage(page);
    const size = Math.min(500, Math.max(1, Math.floor(Number(pageSize) || 100)));
    const offset = (safePageNum - 1) * size;
    _stmtAllReaderAnnPage ??= db.prepare(`
      SELECT ra.id, ra.book_id AS bookId, ra.cfi, ra.text, ra.note, ra.color, ra.created_at AS createdAt,
             ${ANNOTATION_BOOK_TITLE_SQL} AS bookTitle, ${ANNOTATION_BOOK_AUTHORS_SQL} AS authors, ${ANNOTATION_BOOK_EXT_SQL} AS ext
      FROM reader_annotations ra
      WHERE ra.username = ? AND ${ANNOTATION_BOOK_SCOPE_SQL}
      ORDER BY ra.created_at DESC
      LIMIT ? OFFSET ?
    `);
    _stmtAllReaderAnnCount ??= db.prepare(`
      SELECT COUNT(*) AS n
      FROM reader_annotations ra
      WHERE ra.username = ? AND ${ANNOTATION_BOOK_SCOPE_SQL}
    `);
    const items = _stmtAllReaderAnnPage.all(username, size, offset);
    const total = _stmtAllReaderAnnCount.get(username)?.n || 0;
    return { items, total, page: safePageNum, pageSize: size };
  }

  function queryReaderAnnotations(username, {
    color = '', bookId = '', q = '', ids = null, sort = 'new', group = 'book', page = 1, pageSize = 50, limit = 0
  } = {}) {
    const { where, params } = annotationFilterSql(username, { color, bookId, q, ids });
    const bookEdge = (fn) => `(SELECT ${fn}(x.created_at) FROM reader_annotations x WHERE x.username = ra.username AND x.book_id = ra.book_id)`;
    const oldestFirst = sort === 'old';
    const inBook = oldestFirst || sort === 'title' ? 'ra.created_at ASC, ra.id ASC' : 'ra.created_at DESC, ra.id DESC';
    let orderBy;
    if (group === 'color') {
      orderBy = `${ANNOTATION_COLOR_RANK_SQL}, ${sort === 'title' ? `${ANNOTATION_BOOK_TITLE_SQL} COLLATE NOCASE, ra.created_at ASC, ra.id ASC` : inBook}`;
    } else if (sort === 'title') {
      orderBy = `${ANNOTATION_BOOK_TITLE_SQL} COLLATE NOCASE, ra.book_id, ${inBook}`;
    } else {
      orderBy = `${bookEdge(oldestFirst ? 'MIN' : 'MAX')} ${oldestFirst ? 'ASC' : 'DESC'}, ra.book_id, ${inBook}`;
    }
    const safePageNum = safePage(page);
    const size = limit > 0
      ? Math.min(ANNOTATION_QUERY_MAX_IDS, Math.floor(limit))
      : Math.min(200, Math.max(1, Math.floor(Number(pageSize) || 50)));
    const offset = limit > 0 ? 0 : (safePageNum - 1) * size;
    const from = `FROM reader_annotations ra
      WHERE ${where} AND ${ANNOTATION_BOOK_SCOPE_SQL}`;
    const items = db.prepare(`
      SELECT ra.id, ra.book_id AS bookId, ra.cfi, ra.text, ra.note, ra.color, ra.created_at AS createdAt,
             ${ANNOTATION_BOOK_TITLE_SQL} AS bookTitle, ${ANNOTATION_BOOK_AUTHORS_SQL} AS authors, ${ANNOTATION_BOOK_EXT_SQL} AS ext
      ${from}
      ORDER BY ${orderBy}
      LIMIT ? OFFSET ?
    `).all(...params, size, offset);
    const total = db.prepare(`SELECT COUNT(*) AS n ${from}`).get(...params)?.n || 0;
    return { items, total, page: safePageNum, pageSize: size };
  }

  function getReaderAnnotationFacets(username, { bookId = '', q = '' } = {}) {
    const { where, params } = annotationFilterSql(username, { bookId, q }, { skipColor: true });
    const rows = db.prepare(`
      SELECT ra.color AS color, COUNT(*) AS n
      FROM reader_annotations ra
      WHERE ${where} AND ${ANNOTATION_BOOK_SCOPE_SQL}
      GROUP BY ra.color
    `).all(...params);
    const colorCounts = { all: 0 };
    for (const color of READER_ANNOTATION_COLORS) colorCounts[color] = 0;
    for (const row of rows) {
      colorCounts.all += row.n;
      if (row.color in colorCounts) colorCounts[row.color] = row.n;
    }
    const books = db.prepare(`
      SELECT ra.book_id AS bookId, ${ANNOTATION_BOOK_TITLE_SQL} AS title, COUNT(*) AS n
      FROM reader_annotations ra
      WHERE ra.username = ? AND ${ANNOTATION_BOOK_SCOPE_SQL}
      GROUP BY ra.book_id
      ORDER BY ${ANNOTATION_BOOK_TITLE_SQL} COLLATE NOCASE
      LIMIT 300
    `).all(username);
    return { colorCounts, books };
  }

  function touchAnnotationBooks(username, bookIds) {
    for (const bookId of new Set(bookIds)) touchReaderBookRevision(username, bookId, 'annotations_rev');
  }

  const deleteReaderAnnotationsBulk = db.transaction((username, ids) => {
    const list = normalizeAnnotationIds(ids) || [];
    if (!list.length) return 0;
    const marks = list.map(() => '?').join(',');
    const rows = db.prepare(`SELECT id, book_id FROM reader_annotations WHERE username = ? AND id IN (${marks})`).all(username, ...list);
    if (!rows.length) return 0;
    db.prepare(`DELETE FROM reader_annotations WHERE username = ? AND id IN (${marks})`).run(username, ...list);
    touchAnnotationBooks(username, rows.map((r) => r.book_id));
    return rows.length;
  });

  const setReaderAnnotationsColorBulk = db.transaction((username, ids, color) => {
    if (!READER_ANNOTATION_COLORS.includes(color)) return 0;
    const list = normalizeAnnotationIds(ids) || [];
    if (!list.length) return 0;
    const marks = list.map(() => '?').join(',');
    const rows = db.prepare(`SELECT id, book_id FROM reader_annotations WHERE username = ? AND id IN (${marks})`).all(username, ...list);
    if (!rows.length) return 0;
    db.prepare(`UPDATE reader_annotations SET color = ? WHERE username = ? AND id IN (${marks})`).run(color, username, ...list);
    touchAnnotationBooks(username, rows.map((r) => r.book_id));
    return rows.length;
  });

  function addReaderAnnotation(username, bookId, cfi, text, note, color) {
    const anchor = String(cfi);
    _stmtAddReaderAnnotation ??= db.prepare(`
      INSERT INTO reader_annotations (username, book_id, cfi, text, note, color)
      SELECT ?, ?, ?, ?, ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM reader_annotations WHERE username = ? AND book_id = ? AND cfi = ?)
    `);
    const info = _stmtAddReaderAnnotation.run(
      username, bookId, anchor, String(text || ''), String(note || ''), String(color || 'yellow'),
      username, bookId, anchor
    );
    if (info.changes > 0) {
      touchReaderBookRevision(username, bookId, 'annotations_rev');
      return info.lastInsertRowid;
    }
    _stmtFindReaderAnnotationByCfi ??= db.prepare(
      'SELECT id FROM reader_annotations WHERE username = ? AND book_id = ? AND cfi = ? ORDER BY id LIMIT 1'
    );
    return _stmtFindReaderAnnotationByCfi.get(username, bookId, anchor)?.id ?? null;
  }

  function updateReaderAnnotation(id, username, { note, color } = {}, bookId = null) {
    if (note === undefined && color === undefined) {
      return Boolean(db.prepare('SELECT 1 FROM reader_annotations WHERE id = ? AND username = ? AND (? IS NULL OR book_id = ?)')
        .get(id, username, bookId, bookId));
    }
    _stmtUpdateReaderAnnotation ??= db.prepare(`
      UPDATE reader_annotations SET note = COALESCE(?, note), color = COALESCE(?, color)
      WHERE id = ? AND username = ? AND (? IS NULL OR book_id = ?)
      RETURNING book_id
    `);
    const [row] = _stmtUpdateReaderAnnotation.all(
      note === undefined ? null : String(note), color === undefined ? null : String(color),
      id, username, bookId, bookId
    );
    if (!row) return false;
    if (row.book_id) touchReaderBookRevision(username, row.book_id, 'annotations_rev');
    return true;
  }

  function deleteReaderAnnotation(id, username, bookId = null) {
    _stmtDelReaderAnnotation ??= db.prepare(`
      DELETE FROM reader_annotations
      WHERE id = ? AND username = ? AND (? IS NULL OR book_id = ?)
      RETURNING book_id
    `);
    const [row] = _stmtDelReaderAnnotation.all(id, username, bookId, bookId);
    if (!row) return false;
    if (row.book_id) touchReaderBookRevision(username, row.book_id, 'annotations_rev');
    return true;
  }

  function resetStatements() {
    _stmtGetReaderBookmarks = null;
    _stmtAllReaderBm = null;
    _stmtAllReaderBmPage = null;
    _stmtAllReaderBmCount = null;
    _stmtAddReaderBm = null;
    _stmtFindReaderBmByPosition = null;
    _stmtDelReaderBm = null;
    _stmtGetReaderAnnotations = null;
    _stmtAllReaderAnnotations = null;
    _stmtAllReaderAnnPage = null;
    _stmtAllReaderAnnCount = null;
    _stmtAddReaderAnnotation = null;
    _stmtFindReaderAnnotationByCfi = null;
    _stmtUpdateReaderAnnotation = null;
    _stmtDelReaderAnnotation = null;
  }

  return {
    getReaderBookmarks,
    getAllReaderBookmarks,
    getAllReaderBookmarksPage,
    addReaderBookmark,
    deleteReaderBookmark,
    updateReaderBookmarkTitle,
    getReaderAnnotations,
    getAllReaderAnnotations,
    getAllReaderAnnotationsPage,
    queryReaderAnnotations,
    getReaderAnnotationFacets,
    deleteReaderAnnotationsBulk,
    setReaderAnnotationsColorBulk,
    addReaderAnnotation,
    updateReaderAnnotation,
    deleteReaderAnnotation,
    resetStatements
  };
}
