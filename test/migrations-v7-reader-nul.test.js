import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { MIGRATIONS, runMigrations, setSchemaVersion } from '../src/services/migrations.js';

test('migration v7 normalizes legacy U+FFFD reader book ids to NUL ids', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`
      CREATE TABLE read_books (username TEXT NOT NULL, book_id TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (username, book_id));
      CREATE TABLE reading_history (username TEXT NOT NULL, book_id TEXT NOT NULL, last_opened_at TEXT DEFAULT CURRENT_TIMESTAMP, open_count INTEGER DEFAULT 1, PRIMARY KEY (username, book_id));
      CREATE TABLE reading_positions (username TEXT NOT NULL, book_id TEXT NOT NULL, position TEXT, progress REAL DEFAULT 0, revision INTEGER DEFAULT 1, PRIMARY KEY (username, book_id));
      CREATE TABLE reader_bookmarks (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT, book_id TEXT, position TEXT, title TEXT);
      CREATE TABLE reader_annotations (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT, book_id TEXT, cfi TEXT, text TEXT, note TEXT);
      CREATE TABLE reader_book_revisions (username TEXT NOT NULL, book_id TEXT NOT NULL, bookmarks_rev TEXT, annotations_rev TEXT, PRIMARY KEY (username, book_id));
      CREATE TABLE reading_time_daily (username TEXT NOT NULL, book_id TEXT NOT NULL, day TEXT NOT NULL, seconds INTEGER DEFAULT 0, updated_at TEXT DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (username, book_id, day));
      CREATE TABLE bookmarks (username TEXT NOT NULL, book_id TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (username, book_id));
    `);
    const legacy = 'legacy\uFFFDid';
    const canonical = 'legacy\0id';
    db.prepare('INSERT INTO read_books(username, book_id) VALUES(?, ?)').run('u', legacy);
    db.prepare('INSERT INTO reading_history(username, book_id) VALUES(?, ?)').run('u', legacy);
    db.prepare('INSERT INTO reading_positions(username, book_id, progress) VALUES(?, ?, 50)').run('u', legacy);
    db.prepare('INSERT INTO reader_bookmarks(username, book_id, position) VALUES(?, ?, ?)').run('u', legacy, 'pos');
    db.prepare('INSERT INTO reader_annotations(username, book_id, cfi) VALUES(?, ?, ?)').run('u', legacy, '/cfi');
    db.prepare('INSERT INTO reader_book_revisions(username, book_id, bookmarks_rev) VALUES(?, ?, ?)').run('u', legacy, 'rev');
    db.prepare('INSERT INTO reading_time_daily(username, book_id, day, seconds) VALUES(?, ?, ?, 30)').run('u', legacy, '2026-01-01');
    db.prepare('INSERT INTO bookmarks(username, book_id) VALUES(?, ?)').run('u', legacy);
    // Canonical duplicate: the migration must keep it and drop the old raw row.
    db.prepare('INSERT INTO read_books(username, book_id) VALUES(?, ?)').run('u', canonical);
    db.prepare('INSERT INTO reader_bookmarks(username, book_id, position) VALUES(?, ?, ?)').run('u', canonical, 'pos');
    db.prepare('INSERT INTO reader_annotations(username, book_id, cfi) VALUES(?, ?, ?)').run('u', canonical, '/cfi');
    db.prepare('INSERT INTO reading_time_daily(username, book_id, day, seconds) VALUES(?, ?, ?, 60)').run('u', canonical, '2026-01-01');

    setSchemaVersion(db, 6);
    const result = runMigrations(db, MIGRATIONS.filter((migration) => migration.version === 7));
    assert.ok(result.applied.includes(7));
    for (const table of ['read_books', 'reading_history', 'reading_positions', 'reader_bookmarks', 'reader_annotations', 'reader_book_revisions', 'reading_time_daily', 'bookmarks']) {
      assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE instr(book_id, char(65533)) > 0`).get().n, 0, `${table} has no legacy ids`);
      assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE book_id = ?`).get(canonical).n, 1, `${table} has the canonical id`);
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM read_books WHERE username = ?').get('u').n, 1, 'duplicate raw read row is merged');
    assert.equal(db.prepare('SELECT progress FROM reading_positions WHERE book_id = ?').get(canonical).progress, 50);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM reader_bookmarks WHERE book_id = ? AND position = ?').get(canonical, 'pos').n, 1,
      'legacy + canonical bookmark copies are deduplicated');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM reader_annotations WHERE book_id = ? AND cfi = ?').get(canonical, '/cfi').n, 1,
      'legacy + canonical annotation copies are deduplicated');
    assert.equal(db.prepare('SELECT seconds FROM reading_time_daily WHERE username = ? AND book_id = ? AND day = ?').get('u', canonical, '2026-01-01').seconds,
      90, 'legacy and canonical reading time for the same day are summed');
  } finally {
    db.close();
  }
});
