import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { MIGRATIONS, runMigrations, setSchemaVersion } from '../src/services/migrations.js';

test('migration v6 removes the books FK from read state while preserving existing rows', () => {
  const db = new Database(':memory:');
  try {
    db.pragma('foreign_keys = ON');
    db.exec(`
      CREATE TABLE books (id TEXT PRIMARY KEY);
      CREATE TABLE read_books (
        username TEXT NOT NULL, book_id TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (username, book_id), FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE
      );
      CREATE TABLE reading_history (
        username TEXT NOT NULL, book_id TEXT NOT NULL, last_opened_at TEXT DEFAULT CURRENT_TIMESTAMP,
        open_count INTEGER DEFAULT 1, PRIMARY KEY (username, book_id),
        FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE
      );
      INSERT INTO books(id) VALUES ('book-1');
      INSERT INTO read_books(username, book_id) VALUES ('user-1', 'book-1');
      INSERT INTO reading_history(username, book_id) VALUES ('user-1', 'book-1');
    `);
    setSchemaVersion(db, 5);
    const result = runMigrations(db, MIGRATIONS);
    assert.ok(result.applied.includes(6));
    assert.deepEqual(db.prepare('PRAGMA foreign_key_list(read_books)').all(), []);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_list(reading_history)').all(), []);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM read_books WHERE username = 'user-1'").get().n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM reading_history WHERE username = 'user-1'").get().n, 1);

    const localId = `local:${'b'.repeat(64)}`;
    db.prepare("INSERT INTO read_books(username, book_id) VALUES('user-1', ?)").run(localId);
    db.prepare("INSERT INTO reading_history(username, book_id) VALUES('user-1', ?)").run(localId);
    db.prepare("DELETE FROM books WHERE id = 'book-1'").run();
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM read_books WHERE book_id = 'book-1'").get().n, 1,
      'deleting a catalog book does not silently drop user read state');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM reading_history WHERE book_id = 'book-1'").get().n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM read_books WHERE book_id = ?').get(localId).n, 1, 'local rows stay');
  } finally {
    db.close();
  }
});
