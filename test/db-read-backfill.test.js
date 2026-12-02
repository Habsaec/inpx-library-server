import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { db, initDb } from '../src/db.js';
import { stopQueryWorker } from '../src/services/query-pool.js';

after(() => stopQueryWorker());

test('startup read backfill preserves detached positions and skips missing books', () => {
  initDb();
  const username = 'backfill-user';
  const stamp = '2026-01-02 03:04:05';
  const insertBook = db.prepare('INSERT INTO books(id, title) VALUES (?, ?)');
  const insertPosition = db.prepare(`INSERT INTO reading_positions
    (username, book_id, position, progress, updated_at) VALUES (?, ?, ?, ?, ?)`);
  for (const [id, progress] of [
    ['backfill-removed', 100], ['backfill-complete', 99],
    ['backfill-incomplete', 98.99], ['backfill-existing', 100],
  ]) {
    insertBook.run(id, id);
    insertPosition.run(username, id, 'saved-position', progress, stamp);
  }
  db.prepare('INSERT INTO read_books(username, book_id, created_at) VALUES (?, ?, ?)')
    .run(username, 'backfill-existing', '2025-01-01 00:00:00');
  // reading_positions intentionally has no book FK: a removed book may return on reindex.
  db.prepare('DELETE FROM books WHERE id = ?').run('backfill-removed');
  const detached = db.prepare('SELECT * FROM reading_positions WHERE book_id = ?')
    .get('backfill-removed');
  assert.deepEqual(db.pragma('foreign_key_check'), []);

  assert.doesNotThrow(() => initDb());
  const readRows = () => db.prepare(`SELECT book_id, created_at FROM read_books
    WHERE username = ? ORDER BY book_id`).all(username);
  const expected = [
    { book_id: 'backfill-complete', created_at: stamp },
    { book_id: 'backfill-existing', created_at: '2025-01-01 00:00:00' },
  ];
  assert.deepEqual(readRows(), expected);
  assert.deepEqual(db.prepare('SELECT * FROM reading_positions WHERE book_id = ?')
    .get('backfill-removed'), detached);
  assert.equal(db.pragma('foreign_keys', { simple: true }), 1);
  assert.deepEqual(db.pragma('foreign_key_check'), []);

  initDb();
  assert.deepEqual(readRows(), expected);
  insertBook.run('backfill-removed', 'Restored book');
  initDb();
  assert.deepEqual(readRows(), [
    ...expected, { book_id: 'backfill-removed', created_at: stamp },
  ]);
});
