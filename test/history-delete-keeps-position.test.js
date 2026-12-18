import test from 'node:test';
import assert from 'node:assert/strict';
import {
  initDb, db, createUser, setReadingPositionCas, getReadingPosition,
  upsertReadingHistoryEntry, deleteReadingHistoryEntry
} from '../src/db.js';
import { getReadingHistory, toggleReadBook } from '../src/inpx.js';

test('removing a reading-history entry (and Undo) keeps the saved reading position', () => {
  initDb();
  const username = 'history_keep_position_user';
  const bookId = 'history-keep-position-book';
  createUser({ username, password: 'HistoryKeep1!' });
  db.prepare(`INSERT OR IGNORE INTO books (id, title, authors, file_name, archive_name, ext)
    VALUES (?, ?, '', ?, '', 'epub')`).run(bookId, 'History keep position', `${bookId}.epub`);

  setReadingPositionCas(username, bookId, 0, 'epubcfi(/6/4!/4/2)', 50, 0.5, null, { sessionId: 'web-history-test' });
  upsertReadingHistoryEntry(username, bookId, '2026-01-02 03:04:05', 2);
  const before = getReadingPosition(username, bookId);
  assert.equal(before.progress, 50);

  assert.equal(deleteReadingHistoryEntry(username, bookId), true);
  assert.equal(getReadingHistory(username).length, 0, 'history row is removed');
  const afterDelete = getReadingPosition(username, bookId);
  assert.ok(afterDelete, 'DELETE history must not destroy the reading position');
  assert.equal(afterDelete.progress, 50);
  assert.equal(afterDelete.revision, before.revision);

  upsertReadingHistoryEntry(username, bookId, '2026-01-02 03:04:05', 2); // profile Undo payload
  assert.equal(getReadingHistory(username).length, 1, 'Undo restores the history row');
  const afterUndo = getReadingPosition(username, bookId);
  assert.ok(afterUndo);
  assert.equal(afterUndo.progress, 50);
  assert.equal(afterUndo.revision, before.revision);

  // Manual «mark read» keeps its explicit progress reset; only DELETE history/Undo preserves it.
  assert.equal(toggleReadBook(username, bookId), true);
  assert.equal(getReadingPosition(username, bookId), null);
  assert.equal(getReadingHistory(username).length, 0);
});
