import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { once } from 'node:events';
import { backgroundChildren, launchBackground } from '../src/services/background-process.js';
import Database from 'better-sqlite3';

const WORKER_URL = new URL('../src/services/db-maintenance-worker.js', import.meta.url);

function request(worker, id, op) {
  return new Promise((resolve, reject) => {
    const onMessage = (msg) => {
      if (msg?.id !== id) return;
      worker.off('message', onMessage);
      if (msg.ok) resolve(msg);
      else reject(new Error(msg.error || 'maintenance failed'));
    };
    worker.on('message', onMessage);
    worker.send({ id, op });
  });
}

test('maintenance worker checkpoints, analyzes and writes the stats snapshot', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-maint-'));
  const dbPath = path.join(dir, 'library.db');
  const setup = new Database(dbPath);
  setup.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE sources (id INTEGER PRIMARY KEY, enabled INTEGER);
    CREATE TABLE books (
      id INTEGER PRIMARY KEY,
      deleted INTEGER,
      source_id INTEGER,
      lang TEXT
    );
    CREATE INDEX idx_books_deleted ON books(deleted);
    CREATE INDEX idx_books_lang ON books(lang);
    CREATE VIRTUAL TABLE sample_fts USING fts5(title);
    INSERT INTO sample_fts VALUES ('sample');
    CREATE TABLE book_authors (book_id INTEGER);
    CREATE TABLE book_series (book_id INTEGER);
    CREATE TABLE book_genres (book_id INTEGER);
    INSERT INTO book_series VALUES (1), (2), (3);
    CREATE TABLE authors (id INTEGER PRIMARY KEY);
    CREATE TABLE series_catalog (id INTEGER PRIMARY KEY);
    CREATE TABLE genres_catalog (id INTEGER PRIMARY KEY);
    INSERT INTO books (id, deleted, source_id, lang) VALUES (1, 0, NULL, 'ru'), (2, 1, NULL, 'en');
    INSERT INTO authors (id) VALUES (1);
  `);
  setup.close();

  const worker = launchBackground(WORKER_URL, [dbPath]);
  try {
    const repair = await request(worker, 10, 'repairJunctions');
    assert.deepEqual(repair.removedOrphans, { authors: 0, series: 1, genres: 0 });
    const passive = await request(worker, 0, 'passive');
    assert.equal(passive.passive.busy, 0);
    assert.equal(passive.truncate, undefined);
    const checkpoint = await request(worker, 1, 'checkpoint');
    assert.equal(checkpoint.ok, true);
    assert.equal(typeof checkpoint.ms, 'number');

    const stats = await request(worker, 2, 'stats');
    assert.equal(stats.totalBooks, 1);
    assert.equal(stats.totalAuthors, 1);
    assert.equal(stats.totalLanguages, 1);

    const analyzed = await request(worker, 3, 'analyze');
    assert.ok(analyzed.tables >= 4);
    const statsReader = new Database(dbPath, { readonly: true });
    try {
      assert.equal(statsReader.prepare("SELECT COUNT(*) FROM sqlite_stat1 WHERE tbl LIKE 'sample_fts%'").pluck().get(), 0);
      assert.deepEqual(statsReader.prepare("SELECT idx FROM sqlite_stat1 WHERE tbl='books' ORDER BY idx").pluck().all(),
        ['idx_books_deleted', 'idx_books_lang']);
    } finally {
      statsReader.close();
    }

    const optimized = await request(worker, 4, 'optimize');
    assert.equal(optimized.ok, true);

    const truncate = await request(worker, 5, 'truncate');
    assert.equal(truncate.skipped, true);

    const dbstat = await request(worker, 6, 'dbstat');
    assert.equal(dbstat.supported, true);
    assert.ok(dbstat.rows.some((row) => row.name === 'books' && row.bytes > 0));
  } finally {
    worker.kill();
    await once(worker, 'exit');
  }

  const check = new Database(dbPath, { readonly: true });
  try {
    const raw = check.prepare(`SELECT value FROM meta WHERE key = 'library_stats_snapshot'`).get()?.value;
    const snapshot = JSON.parse(raw);
    assert.equal(snapshot.totalBooks, 1);
    assert.equal(snapshot.totalAuthors, 1);
    assert.equal(snapshot.totalGenres, 0);
  } finally {
    check.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runDbMaintenance stats completes while the idle worker stays unrefed', async () => {
  const { initDb } = await import('../src/db.js');
  const { runDbMaintenance, stopDbMaintenance } = await import('../src/services/db-maintenance.js');
  initDb();
  try {
    const stats = await runDbMaintenance('stats');
    assert.equal(typeof stats.totalBooks, 'number');
  } finally {
    const running = backgroundChildren().some(child => child.name === 'db-maintenance-worker.js');
    await stopDbMaintenance();
    assert.ok(running);
    assert.equal(backgroundChildren().some(child => child.name === 'db-maintenance-worker.js'), false);
  }
});

test('stats snapshot counts languages only from visible, non-deleted books', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-maint-langs-'));
  const dbPath = path.join(dir, 'library.db');
  const setup = new Database(dbPath);
  setup.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE sources (id INTEGER PRIMARY KEY, enabled INTEGER);
    CREATE TABLE books (
      id INTEGER PRIMARY KEY,
      deleted INTEGER,
      source_id INTEGER,
      lang TEXT
    );
    CREATE TABLE authors (id INTEGER PRIMARY KEY);
    CREATE TABLE series_catalog (id INTEGER PRIMARY KEY);
    CREATE TABLE genres_catalog (id INTEGER PRIMARY KEY);
    INSERT INTO sources (id, enabled) VALUES (1, 1), (2, 0);
    INSERT INTO books (id, deleted, source_id, lang) VALUES
      (1, 0, 1, 'ru'), (2, 0, 2, 'en'), (3, 1, 1, 'de'),
      (4, 0, 1, ''), (5, 0, 1, NULL), (6, 0, NULL, 'fr');
  `);
  setup.close();

  const worker = launchBackground(WORKER_URL, [dbPath]);
  try {
    const stats = await request(worker, 1, 'stats');
    assert.equal(stats.totalBooks, 4);
    assert.equal(stats.totalLanguages, 2, 'disabled-source, deleted and empty languages are not visible languages');
  } finally {
    worker.kill();
    await once(worker, 'exit');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('inline stats snapshot uses the same visible non-empty language scope', async () => {
  const { initDb, db, writeLibraryStatsSnapshot } = await import('../src/db.js');
  initDb();
  const before = writeLibraryStatsSnapshot().totalLanguages;
  db.prepare("INSERT INTO sources (id, name, type, path, enabled) VALUES (987001, 'stats-enabled', 'folder', '/stats-enabled', 1)").run();
  db.prepare("INSERT INTO sources (id, name, type, path, enabled) VALUES (987002, 'stats-disabled', 'folder', '/stats-disabled', 0)").run();
  const insertBook = db.prepare('INSERT INTO books (id, title, deleted, source_id, lang) VALUES (?, ?, ?, ?, ?)');
  insertBook.run('stats-visible-lang', 'stats visible', 0, 987001, 'zz-visible');
  insertBook.run('stats-disabled-lang', 'stats disabled', 0, 987002, 'zz-hidden');
  insertBook.run('stats-deleted-lang', 'stats deleted', 1, 987001, 'zz-deleted');
  insertBook.run('stats-empty-lang', 'stats empty', 0, 987001, '');
  try {
    const stats = writeLibraryStatsSnapshot();
    assert.equal(stats.totalLanguages, before + 1, 'only the new visible non-empty language is counted');
  } finally {
    db.prepare("DELETE FROM books WHERE id IN ('stats-visible-lang', 'stats-disabled-lang', 'stats-deleted-lang', 'stats-empty-lang')").run();
    db.prepare('DELETE FROM sources WHERE id IN (987001, 987002)').run();
    writeLibraryStatsSnapshot();
  }
});

test('shouldRefreshDbBreakdown: only on idle, stale cache and outside the retry cooldown', async () => {
  const { shouldRefreshDbBreakdown } = await import('../src/services/db-maintenance.js');
  const now = 5_000_000;
  const base = { now, retryMs: 60_000 };
  assert.equal(shouldRefreshDbBreakdown({ ...base, fresh: true, busy: false, lastAttemptAt: 0 }), false, 'fresh cache — no scan');
  assert.equal(shouldRefreshDbBreakdown({ ...base, fresh: false, busy: true, lastAttemptAt: 0 }), false, 'requests/indexing running — no scan');
  assert.equal(shouldRefreshDbBreakdown({ ...base, fresh: false, busy: false, lastAttemptAt: 0 }), true, 'first stale read scans');
  assert.equal(shouldRefreshDbBreakdown({ ...base, fresh: false, busy: false, lastAttemptAt: now - 30_000 }), false, 'retry cooldown');
  assert.equal(shouldRefreshDbBreakdown({ ...base, fresh: false, busy: false, lastAttemptAt: now - 60_000 }), true, 'cooldown passed');
});

test('startup truncate yields to a reader pinning a large WAL', { timeout: 10000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-reader-wal-'));
  const dbPath = path.join(dir, 'test.db');
  const writer = new Database(dbPath);
  writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE blobs(data BLOB)');
  const reader = new Database(dbPath);
  const worker = launchBackground(WORKER_URL, [dbPath, '1']);
  t.after(async () => {
    worker.kill();
    await once(worker, 'exit');
    reader.close();
    writer.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  reader.exec('BEGIN; SELECT * FROM blobs');
  writer.exec('INSERT INTO blobs VALUES (zeroblob(34000000))');
  const truncate = await request(worker, 1, 'truncate');
  assert.equal(truncate.busy, 1);
  assert.ok(truncate.ms < 3000);
  reader.exec('ROLLBACK');
  assert.equal((await request(worker, 2, 'truncate')).busy, 0);
});

test('dashboard restores the last breakdown across restarts without scanning or extending its TTL', async () => {
  const { createMaintenanceAndRatingsStore } = await import('../src/db/maintenance-and-ratings.js');
  const meta = new Map();
  const start = () => createMaintenanceAndRatingsStore({
    getMeta: key => meta.get(key), setMeta: (key, value) => meta.set(key, value)
  });
  const first = start();
  assert.equal(first.getDbBreakdown({ compute: false }).pending, true);
  const result = first.storeDbBreakdownFromStatRows([{ name: 'books', bytes: 75 }, { name: 'authors', bytes: 25 }]);
  assert.equal(result.segments.length, 2);
  const restarted = start();
  assert.equal(restarted.isDbBreakdownFresh(), true);
  assert.deepEqual(restarted.getDbBreakdown({ compute: false }), result);
  const [key, json] = [...meta][0];
  meta.set(key, JSON.stringify({ ...JSON.parse(json), at: Date.now() - 3_700_000 }));
  const stale = start();
  assert.deepEqual(stale.getDbBreakdown({ compute: false }), result);
  assert.equal(stale.isDbBreakdownFresh(), false);
  assert.deepEqual(stale.storeDbBreakdownFromStatRows([]), result);
  meta.set(key, '{');
  assert.equal(start().getDbBreakdown({ compute: false }).pending, true);
});
