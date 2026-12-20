import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {
  MIGRATIONS,
  runMigrations,
  getCurrentSchemaVersion,
  setSchemaVersion,
  clearReviewLinksForBook,
  clearReviewLinksForBooks
} from '../src/services/migrations.js';

function makeDb() {
  return new Database(':memory:');
}

test('migration aligns old ISO reading-history dates with SQLite UTC ordering', () => {
  const db = makeDb();
  try {
    db.exec(`
      CREATE TABLE reading_history (book_id TEXT, last_opened_at TEXT);
      INSERT INTO reading_history VALUES
        ('morning', '2026-02-03T11:05:06.123+07:00'),
        ('evening', '2026-02-03 20:00:00'),
        ('previous-day', '2026-02-03T01:02:03.000+03:00');
    `);
    setSchemaVersion(db, 1);
    assert.ok(runMigrations(db, MIGRATIONS).applied.includes(2));
    assert.deepEqual(db.prepare('SELECT * FROM reading_history ORDER BY last_opened_at DESC').all(), [
      { book_id: 'evening', last_opened_at: '2026-02-03 20:00:00' },
      { book_id: 'morning', last_opened_at: '2026-02-03 04:05:06.123' },
      { book_id: 'previous-day', last_opened_at: '2026-02-02 22:02:03' },
    ]);
  } finally {
    db.close();
  }
});

test('runMigrations applies pending migrations in order', () => {
  const db = makeDb();
  const order = [];
  const migrations = [
    {
      version: 1, name: 'create_t1',
      up(d) { d.exec('CREATE TABLE t1 (id INTEGER)'); order.push(1); }
    },
    {
      version: 2, name: 'create_t2',
      up(d) { d.exec('CREATE TABLE t2 (id INTEGER)'); order.push(2); }
    }
  ];
  const result = runMigrations(db, migrations);
  assert.deepEqual(result.applied, [1, 2]);
  assert.equal(result.current, 2);
  assert.deepEqual(order, [1, 2]);
  // Idempotent re-run
  const result2 = runMigrations(db, migrations);
  assert.deepEqual(result2.applied, []);
  assert.equal(result2.current, 2);
});

test('runMigrations skips already-applied versions', () => {
  const db = makeDb();
  setSchemaVersion(db, 5);
  const calls = [];
  const migrations = [
    { version: 3, name: 'old', up() { calls.push(3); } },
    { version: 5, name: 'same', up() { calls.push(5); } },
    { version: 7, name: 'new', up() { calls.push(7); } }
  ];
  const result = runMigrations(db, migrations);
  assert.deepEqual(result.applied, [7]);
  assert.deepEqual(calls, [7]);
  assert.equal(getCurrentSchemaVersion(db), 7);
});

test('runMigrations is transactional: failed migration rolls back', () => {
  const db = makeDb();
  const migrations = [
    {
      version: 1, name: 'good',
      up(d) { d.exec('CREATE TABLE good (id INTEGER)'); }
    },
    {
      version: 2, name: 'bad',
      up(d) {
        d.exec('CREATE TABLE bad (id INTEGER)');
        throw new Error('boom');
      }
    }
  ];
  assert.throws(() => runMigrations(db, migrations), /boom/);
  // version stays at 1 (good was applied)
  assert.equal(getCurrentSchemaVersion(db), 1);
  // bad table was rolled back
  const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all().map(r => r.name);
  assert.ok(tables.includes('good'));
  assert.ok(!tables.includes('bad'));
});

test('runMigrations rejects duplicate or invalid versions', () => {
  const db = makeDb();
  assert.throws(() => runMigrations(db, [
    { version: 1, name: 'a', up() {} },
    { version: 1, name: 'b', up() {} }
  ]), /Duplicate/);
  assert.throws(() => runMigrations(db, [
    { version: 0, name: 'zero', up() {} }
  ]), /Invalid migration version/);
  assert.throws(() => runMigrations(db, [
    { version: 1, name: 'no-up' }
  ]), /must define up/);
});

test('runMigrations with empty migration list is a no-op', () => {
  const db = makeDb();
  const result = runMigrations(db, []);
  assert.deepEqual(result.applied, []);
  assert.equal(result.current, 0);
});

test('migration v5 cleanly removes review links on delete and meaningful book metadata updates (FK off)', () => {
  const db = makeDb();
  try {
    db.exec(`
      CREATE TABLE books (
        id TEXT PRIMARY KEY,
        title TEXT,
        authors TEXT,
        lib_id TEXT,
        file_name TEXT,
        archive_name TEXT,
        ext TEXT,
        size INTEGER,
        imported_at TEXT
      );
      INSERT INTO books (id, title, authors, lib_id, file_name, archive_name, ext, size, imported_at)
      VALUES ('b1', 'Old title', 'Old author', 'lib-1', 'old', 'a.zip', 'fb2', 100, '2026-01-01');
      INSERT INTO books (id, title, authors, lib_id, file_name, archive_name, ext, size, imported_at)
      VALUES ('b2', 'Second title', 'Second author', 'lib-2', 'second', 'a.zip', 'fb2', 100, '2026-01-01');
    `);
    db.pragma('foreign_keys = OFF');
    setSchemaVersion(db, 2);
    const beforeLifecycle = runMigrations(db, MIGRATIONS.filter((m) => m.version <= 4));
    assert.deepEqual(beforeLifecycle.applied, [3, 4]);

    // Old orphan rows disappear during the v5 migration.
    db.exec(`
      INSERT INTO fantlab_book_links (book_id, work_id, fetched_at) VALUES ('ghost', 1, 'now');
      INSERT INTO litres_book_links (book_id, art_id, fetched_at) VALUES ('ghost', 1, 'now');
    `);
    const result = runMigrations(db, MIGRATIONS);
    assert.ok(result.applied.includes(5));
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM fantlab_book_links WHERE book_id = 'ghost'").get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM litres_book_links WHERE book_id = 'ghost'").get().n, 0);
    assert.equal(clearReviewLinksForBook(db, 'does-not-exist'), 0); // helper is harmless on a missing id

    const insertLinks = () => db.exec(`
        INSERT INTO fantlab_book_links (book_id, work_id, fetched_at) VALUES ('b1', 500, 'now');
        INSERT INTO litres_book_links (book_id, art_id, fetched_at) VALUES ('b1', 700, 'now');
      `);
    const linkCount = () => ({
      fantlab: db.prepare("SELECT COUNT(*) AS n FROM fantlab_book_links WHERE book_id = 'b1'").get().n,
      litres: db.prepare("SELECT COUNT(*) AS n FROM litres_book_links WHERE book_id = 'b1'").get().n
    });

    insertLinks();
    db.prepare("UPDATE books SET imported_at = '2026-02-02' WHERE id = 'b1'").run();
    assert.deepEqual(linkCount(), { fantlab: 1, litres: 1 }, 'non-identity update keeps links');
    db.prepare("UPDATE books SET title = title WHERE id = 'b1'").run();
    assert.deepEqual(linkCount(), { fantlab: 1, litres: 1 }, 'setting the same title keeps links');

    db.prepare("UPDATE books SET title = 'New title' WHERE id = 'b1'").run();
    assert.deepEqual(linkCount(), { fantlab: 0, litres: 0 });

    insertLinks();
    db.prepare("UPDATE books SET authors = 'New author' WHERE id = 'b1'").run();
    assert.deepEqual(linkCount(), { fantlab: 0, litres: 0 });

    insertLinks();
    db.prepare("UPDATE books SET file_name = 'renamed' WHERE id = 'b1'").run();
    assert.deepEqual(linkCount(), { fantlab: 0, litres: 0 });

    insertLinks();
    db.prepare("UPDATE books SET size = 200 WHERE id = 'b1'").run();
    assert.deepEqual(linkCount(), { fantlab: 0, litres: 0 });

    insertLinks();
    db.prepare("DELETE FROM books WHERE id = 'b1'").run();
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM fantlab_book_links WHERE book_id = 'b1'").get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM litres_book_links WHERE book_id = 'b1'").get().n, 0);

    // Explicit helper contract for reread paths where metadata columns did not change.
    db.exec(`
      INSERT INTO fantlab_book_links (book_id, work_id, fetched_at) VALUES ('b2', 501, 'now');
      INSERT INTO litres_book_links (book_id, art_id, fetched_at) VALUES ('b2', 701, 'now');
    `);
    assert.equal(clearReviewLinksForBooks(db, ['b2']), 2);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM fantlab_book_links WHERE book_id = 'b2'").get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM litres_book_links WHERE book_id = 'b2'").get().n, 0);
  } finally {
    db.close();
  }
});

test('migration v10 adds pending favorite tables to an existing database without touching favorites', () => {
  const db = makeDb();
  try {
    db.exec(`
      CREATE TABLE favorite_authors (username TEXT NOT NULL, author_id INTEGER NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE favorite_series (username TEXT NOT NULL, series_id INTEGER NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
      INSERT INTO favorite_authors(username, author_id) VALUES('alice', 1);
    `);
    setSchemaVersion(db, 9);
    const result = runMigrations(db, MIGRATIONS);
    assert.deepEqual(result.applied, [10, 11, 12]);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
    assert.ok(tables.includes('pending_favorite_authors'));
    assert.ok(tables.includes('pending_favorite_series'));
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM favorite_authors').get().c, 1);
  } finally {
    db.close();
  }
});
