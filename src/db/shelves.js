export const SHELF_NAME_MAX_LENGTH = 200;
export const SHELF_DESCRIPTION_MAX_LENGTH = 2000;

function normalizeShelfName(name) {
  if (name !== null && typeof name === 'object') throw new Error('Название полки должно быть строкой');
  const trimmed = String(name ?? '').trim();
  if (!trimmed) throw new Error('Название полки не указано');
  if (trimmed.length > SHELF_NAME_MAX_LENGTH) throw new Error('Слишком длинное название полки');
  return trimmed;
}

function normalizeShelfDescription(description) {
  if (description !== null && typeof description === 'object') throw new Error('Описание полки должно быть строкой');
  const text = String(description ?? '').trim();
  if (text.length > SHELF_DESCRIPTION_MAX_LENGTH) throw new Error('Слишком длинное описание полки');
  return text;
}

export function createShelvesStore({ db }) {
  let _stmtGetUserShelves = null;
  let _stmtGetSharedShelves = null;
  let _stmtGetShelfById = null;
  let _stmtGetVisibleShelfById = null;
  let _stmtCreateShelfDup = null;
  let _stmtCreateShelfInsert = null;
  let _stmtUpdateShelfDup = null;
  let _stmtUpdateShelf = null;
  let _stmtDeleteShelf = null;
  let _stmtAddBookToShelf = null;
  let _stmtRemoveBookFromShelf = null;
  let _stmtGetShelfBooks = null;
  let _stmtGetVisibleShelfBooks = null;
  let _stmtGetVisibleShelfBooksCount = null;

  function getUserShelves(username) {
    _stmtGetUserShelves ??= db.prepare(`
      SELECT s.id, s.name, s.description, s.created_at AS createdAt, s.on_home AS onHome,
             s.is_shared AS isShared,
             (SELECT COUNT(*) FROM shelf_books sb WHERE sb.shelf_id = s.id AND EXISTS (SELECT 1 FROM active_books bb WHERE bb.id = sb.book_id)) AS bookCount,
             (SELECT GROUP_CONCAT(sb2.book_id, '|') FROM (
                SELECT sb2.book_id FROM shelf_books sb2
                JOIN active_books b ON b.id = sb2.book_id
                WHERE sb2.shelf_id = s.id
                ORDER BY sb2.added_at DESC LIMIT 20
             ) sb2) AS previewBookIds
      FROM shelves s
      WHERE s.username = ?
      ORDER BY s.name COLLATE NOCASE
    `);
    const rows = _stmtGetUserShelves.all(username);
    for (const row of rows) {
      row.previewBookIds = row.previewBookIds ? row.previewBookIds.split('|') : [];
    }
    return rows;
  }

  function getSharedShelves(excludeUsername = '') {
    _stmtGetSharedShelves ??= db.prepare(`
      SELECT s.id, s.username AS owner, s.name, s.description, s.created_at AS createdAt,
             s.is_shared AS isShared,
             (SELECT COUNT(*) FROM shelf_books sb WHERE sb.shelf_id = s.id AND EXISTS (SELECT 1 FROM active_books bb WHERE bb.id = sb.book_id)) AS bookCount,
             (SELECT GROUP_CONCAT(sb2.book_id, '|') FROM (
                SELECT sb2.book_id FROM shelf_books sb2
                JOIN active_books b ON b.id = sb2.book_id
                WHERE sb2.shelf_id = s.id
                ORDER BY sb2.added_at DESC LIMIT 20
             ) sb2) AS previewBookIds
      FROM shelves s
      WHERE s.is_shared = 1
        AND (? = '' OR s.username != ?)
        AND EXISTS (SELECT 1 FROM users u WHERE u.username = s.username AND COALESCE(u.blocked, 0) = 0)
      ORDER BY s.name COLLATE NOCASE
    `);
    const rows = _stmtGetSharedShelves.all(excludeUsername, excludeUsername);
    for (const row of rows) {
      row.previewBookIds = row.previewBookIds ? row.previewBookIds.split('|') : [];
    }
    return rows;
  }

  function getShelfById(shelfId, username) {
    _stmtGetShelfById ??= db.prepare(`
      SELECT id, username, name, description, created_at AS createdAt, on_home AS onHome, is_shared AS isShared
      FROM shelves WHERE id = ? AND username = ?
    `);
    return _stmtGetShelfById.get(shelfId, username);
  }

  function getVisibleShelfById(shelfId, username) {
    _stmtGetVisibleShelfById ??= db.prepare(`
      SELECT id, username, name, description, created_at AS createdAt, on_home AS onHome, is_shared AS isShared
      FROM shelves WHERE id = ? AND (
        username = ? OR (is_shared = 1 AND EXISTS (SELECT 1 FROM users u WHERE u.username = shelves.username AND COALESCE(u.blocked, 0) = 0))
      )
    `);
    const row = _stmtGetVisibleShelfById.get(shelfId, username);
    if (!row) return undefined;
    return { ...row, owner: row.username, isOwner: row.username === username };
  }

  function createShelf(username, name, description = '') {
    const trimmed = normalizeShelfName(name);
    const normalizedDescription = normalizeShelfDescription(description);
    _stmtCreateShelfDup ??= db.prepare('SELECT id FROM shelves WHERE username = ? AND name = ?');
    const existing = _stmtCreateShelfDup.get(username, trimmed);
    if (existing) throw new Error('Полка с таким названием уже существует');
    _stmtCreateShelfInsert ??= db.prepare('INSERT INTO shelves(username, name, description) VALUES(?, ?, ?)');
    const result = _stmtCreateShelfInsert.run(username, trimmed, normalizedDescription);
    return result.lastInsertRowid;
  }

  function updateShelf(shelfId, username, name, description) {
    const trimmed = normalizeShelfName(name);
    const normalizedDescription = normalizeShelfDescription(description);
    _stmtUpdateShelfDup ??= db.prepare('SELECT id FROM shelves WHERE username = ? AND name = ? AND id != ?');
    const dup = _stmtUpdateShelfDup.get(username, trimmed, shelfId);
    if (dup) throw new Error('Полка с таким названием уже существует');
    _stmtUpdateShelf ??= db.prepare('UPDATE shelves SET name = ?, description = ? WHERE id = ? AND username = ?');
    return _stmtUpdateShelf.run(trimmed, normalizedDescription, shelfId, username).changes;
  }

  function setShelfOnHome(shelfId, username, onHome) {
    return db.prepare('UPDATE shelves SET on_home = ? WHERE id = ? AND username = ?').run(onHome ? 1 : 0, shelfId, username).changes;
  }

  function setShelfShared(shelfId, username, isShared) {
    return db.prepare('UPDATE shelves SET is_shared = ? WHERE id = ? AND username = ?').run(isShared ? 1 : 0, shelfId, username).changes;
  }

  function deleteShelf(shelfId, username) {
    _stmtDeleteShelf ??= db.prepare('DELETE FROM shelves WHERE id = ? AND username = ?');
    return _stmtDeleteShelf.run(shelfId, username).changes;
  }

  function addBookToShelf(shelfId, bookId) {
    _stmtAddBookToShelf ??= db.prepare('INSERT OR IGNORE INTO shelf_books(shelf_id, book_id) VALUES(?, ?)');
    return _stmtAddBookToShelf.run(shelfId, bookId).changes;
  }

  function removeBookFromShelf(shelfId, bookId) {
    _stmtRemoveBookFromShelf ??= db.prepare('DELETE FROM shelf_books WHERE shelf_id = ? AND book_id = ?');
    return _stmtRemoveBookFromShelf.run(shelfId, bookId).changes;
  }

  function getShelfBooks(shelfId, username) {
    _stmtGetShelfBooks ??= db.prepare(`
      SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo, b.ext, b.lang,
             b.archive_name AS archiveName, sb.added_at AS addedAt
      FROM shelf_books sb
      JOIN active_books b ON b.id = sb.book_id
      JOIN shelves s ON s.id = sb.shelf_id AND s.username = ?
      WHERE sb.shelf_id = ?
      ORDER BY sb.added_at DESC
    `);
    return _stmtGetShelfBooks.all(username, shelfId);
  }

  function getVisibleShelfBooks(shelfId, username, { limit = 0, offset = 0 } = {}) {
    _stmtGetVisibleShelfBooks ??= db.prepare(`
      SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo, b.ext, b.lang,
             b.archive_name AS archiveName, sb.added_at AS addedAt
      FROM shelf_books sb
      JOIN active_books b ON b.id = sb.book_id
      JOIN shelves s ON s.id = sb.shelf_id AND (
        s.username = ? OR (s.is_shared = 1 AND EXISTS (SELECT 1 FROM users u WHERE u.username = s.username AND COALESCE(u.blocked, 0) = 0))
      )
      WHERE sb.shelf_id = ?
      ORDER BY sb.added_at DESC, sb.book_id DESC
      LIMIT ? OFFSET ?
    `);
    const safeLimit = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : -1;
    const safeOffset = Number.isFinite(Number(offset)) && Number(offset) > 0 ? Math.floor(Number(offset)) : 0;
    return _stmtGetVisibleShelfBooks.all(username, shelfId, safeLimit, safeOffset);
  }

  function getVisibleShelfBooksCount(shelfId, username) {
    _stmtGetVisibleShelfBooksCount ??= db.prepare(`
      SELECT COUNT(*) AS count
      FROM shelf_books sb
      JOIN active_books b ON b.id = sb.book_id
      JOIN shelves s ON s.id = sb.shelf_id AND (
        s.username = ? OR (s.is_shared = 1 AND EXISTS (SELECT 1 FROM users u WHERE u.username = s.username AND COALESCE(u.blocked, 0) = 0))
      )
      WHERE sb.shelf_id = ?
    `);
    return Number(_stmtGetVisibleShelfBooksCount.get(username, shelfId)?.count) || 0;
  }

  function getBookShelves(username, bookId) {
    return db.prepare(`
      SELECT s.id, s.name,
             EXISTS(SELECT 1 FROM shelf_books sb WHERE sb.shelf_id = s.id AND sb.book_id = ?) AS hasBook
      FROM shelves s
      WHERE s.username = ?
      ORDER BY s.name COLLATE NOCASE
    `).all(bookId, username);
  }

  function resetStatements() {
    _stmtGetUserShelves = null;
    _stmtGetSharedShelves = null;
    _stmtGetShelfBooks = null;
    _stmtGetVisibleShelfBooks = null;
    _stmtGetVisibleShelfBooksCount = null;
  }

  return {
    getUserShelves,
    getSharedShelves,
    getShelfById,
    getVisibleShelfById,
    createShelf,
    updateShelf,
    setShelfOnHome,
    setShelfShared,
    deleteShelf,
    addBookToShelf,
    removeBookFromShelf,
    getShelfBooks,
    getVisibleShelfBooks,
    getVisibleShelfBooksCount,
    getBookShelves,
    resetStatements
  };
}
