import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { once } from 'node:events';
import { gzipSync } from 'node:zlib';
import Database from 'better-sqlite3';
import {
  computeAdaptiveBatchSize,
  shouldYieldToForeground,
  yieldIfForegroundBusy
} from '../src/services/maintenance-gate.js';
import { receiveIndexPressure } from '../src/services/index-pressure.js';
import { backgroundChildren, launchBackground, runBackground } from '../src/services/background-process.js';
import { stopDbMaintenance } from '../src/services/db-maintenance.js';
import {
  cancelPostIndexMaintenance,
  runSeriesQualifierMergeDetached
} from '../src/services/post-index-maintenance.js';
import {
  importPortableBackup,
  PORTABLE_BACKUP_FORMAT
} from '../src/services/portable-backup.js';

const CATALOG_COUNTS_WORKER_URL = new URL('../src/services/catalog-counts-worker.js', import.meta.url);
const DB_MAINT_WORKER_URL = new URL('../src/services/db-maintenance-worker.js', import.meta.url);

function requestWorker(worker, id, op) {
  return new Promise((resolve, reject) => {
    const onMessage = (msg) => {
      if (msg?.id !== id) return;
      worker.off('message', onMessage);
      if (msg.ok) resolve(msg);
      else reject(new Error(msg.error || 'worker op failed'));
    };
    worker.on('message', onMessage);
    worker.send({ id, op });
  });
}

test('maintenance-gate: shouldYieldToForeground & yieldIfForegroundBusy honor pressure and bounded delay', async () => {
  receiveIndexPressure({ type: 'index-pressure', busy: false });
  assert.equal(shouldYieldToForeground(), false);
  assert.equal(await yieldIfForegroundBusy({ ms: 10 }), false);

  receiveIndexPressure({ type: 'index-pressure', busy: true });
  try {
    assert.equal(shouldYieldToForeground(), true);
    const t0 = Date.now();
    assert.equal(await yieldIfForegroundBusy({ ms: 1 }), true, 'clamps below 5ms up to 5ms');
    assert.ok(Date.now() - t0 >= 3);
  } finally {
    receiveIndexPressure({ type: 'index-pressure', busy: false });
  }
  assert.equal(shouldYieldToForeground(), false);
});

test('maintenance-gate: computeAdaptiveBatchSize shrinks on slow tx and recovers gradually on fast tx', () => {
  const shrunk = computeAdaptiveBatchSize(500, 80, { min: 32, max: 500, targetTxMs: 30 });
  assert.ok(shrunk < 500 && shrunk >= 32, `expected shrink from 500, got ${shrunk}`);

  const atMin = computeAdaptiveBatchSize(32, 200, { min: 32, max: 500, targetTxMs: 30 });
  assert.equal(atMin, 32, 'never shrinks below min');

  const steady = computeAdaptiveBatchSize(200, 25, { min: 32, max: 500, targetTxMs: 30 });
  assert.equal(steady, 200, 'stays steady between fast and slow thresholds');

  const grown = computeAdaptiveBatchSize(200, 5, { min: 32, max: 500, targetTxMs: 30 });
  assert.ok(grown > 200 && grown <= 300, `expected gradual growth from 200, got ${grown}`);

  const capped = computeAdaptiveBatchSize(480, 2, { min: 32, max: 500, targetTxMs: 30 });
  assert.equal(capped, 500, 'never grows above max');

  const pressured = computeAdaptiveBatchSize(200, 5, { min: 32, max: 500, targetTxMs: 30, underPressure: true });
  assert.equal(pressured, 200, 'does not grow while under foreground pressure');
});

test('catalog-counts-worker: marks ready=0 before chunk mutations and ready=1 after completion', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-counts-stage2-'));
  const dbPath = path.join(dir, 'library.db');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const setup = new Database(dbPath);
  setup.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE active_books (id TEXT PRIMARY KEY, lang TEXT, title TEXT);
    CREATE TABLE authors (id INTEGER PRIMARY KEY, name TEXT, search_name TEXT, book_count INTEGER DEFAULT 0, is_preferred INTEGER DEFAULT 1, alias_book_count INTEGER DEFAULT 0);
    CREATE TABLE series_catalog (id INTEGER PRIMARY KEY, name TEXT, book_count INTEGER DEFAULT 0);
    CREATE TABLE genres_catalog (id INTEGER PRIMARY KEY, name TEXT, book_count INTEGER DEFAULT 0);
    CREATE TABLE book_authors (book_id TEXT, author_id INTEGER);
    CREATE TABLE book_series (book_id TEXT, series_id INTEGER, series_no TEXT);
    CREATE TABLE book_genres (book_id TEXT, genre_id INTEGER);
    CREATE TABLE catalog_lang_counts (kind INTEGER NOT NULL, id INTEGER NOT NULL, lang TEXT NOT NULL, book_count INTEGER NOT NULL, PRIMARY KEY (kind, id, lang));
    INSERT INTO meta (key, value) VALUES ('catalog_lang_counts_ready', '1'), ('authors_alias_counts_ready', '1');
    INSERT INTO active_books (id, lang) VALUES ('b1', 'ru'), ('b2', 'en');
    INSERT INTO authors (id, name, search_name) VALUES (1, 'Author One', 'author one');
    INSERT INTO series_catalog (id, name) VALUES (1, 'Series One');
    INSERT INTO genres_catalog (id, name) VALUES (1, 'sf');
    INSERT INTO book_authors VALUES ('b1', 1), ('b2', 1);
    INSERT INTO book_series (book_id, series_id) VALUES ('b1', 1);
    INSERT INTO book_genres VALUES ('b1', 1), ('b2', 1);
  `);
  setup.close();

  const timings = await runBackground(CATALOG_COUNTS_WORKER_URL, { dbPath, lowMemory: true });
  assert.equal(typeof timings.authors, 'number');

  const check = new Database(dbPath, { readonly: true });
  try {
    assert.equal(check.prepare("SELECT value FROM meta WHERE key = 'catalog_lang_counts_ready'").get().value, '1');
    assert.equal(check.prepare("SELECT value FROM meta WHERE key = 'authors_alias_counts_ready'").get().value, '1');
    assert.equal(check.prepare('SELECT book_count FROM authors WHERE id = 1').get().book_count, 2);
    assert.equal(check.prepare("SELECT book_count FROM catalog_lang_counts WHERE kind = 1 AND id = 1 AND lang = 'ru'").get().book_count, 1);
  } finally {
    check.close();
  }

  // Simulate a mid-run failure after chunking starts: ready flags must stay '0', never '1'.
  const failDb = new Database(dbPath);
  failDb.exec('DROP TABLE book_series');
  failDb.close();

  await assert.rejects(() => runBackground(CATALOG_COUNTS_WORKER_URL, { dbPath, lowMemory: true }));

  const afterCrash = new Database(dbPath, { readonly: true });
  try {
    assert.equal(afterCrash.prepare("SELECT value FROM meta WHERE key = 'catalog_lang_counts_ready'").get().value, '0');
    assert.equal(afterCrash.prepare("SELECT value FROM meta WHERE key = 'authors_alias_counts_ready'").get().value, '0');
  } finally {
    afterCrash.close();
  }
});

test('db-maintenance-worker: ftsRebuild rebuilds FTS tokens off the main thread', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-fts-worker-'));
  const dbPath = path.join(dir, 'library.db');
  const setup = new Database(dbPath);
  setup.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE books (
      id TEXT PRIMARY KEY,
      title_search TEXT,
      authors_search TEXT,
      genres_search TEXT,
      series_search TEXT,
      keywords_search TEXT
    );
    CREATE VIRTUAL TABLE books_fts USING fts5(
      id UNINDEXED,
      title_search,
      authors_search,
      genres_search,
      series_search,
      keywords_search,
      content='books',
      content_rowid='rowid'
    );
    INSERT INTO books (id, title_search, authors_search, genres_search, series_search, keywords_search)
    VALUES ('w1', 'солярис', 'лем станислав', 'sf', '', ''),
           ('w2', 'пикник на обочине', 'стругацкие', 'sf', '', '');
  `);
  setup.close();

  const worker = launchBackground(DB_MAINT_WORKER_URL, [dbPath, '1'], { role: 'db-maintenance' });
  t.after(async () => {
    worker.kill();
    await once(worker, 'exit');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const res = await requestWorker(worker, 1, 'ftsRebuild');
  assert.equal(res.done, 2);
  assert.equal(res.total, 2);

  const reader = new Database(dbPath, { readonly: true });
  try {
    assert.equal(reader.prepare('SELECT COUNT(*) AS c FROM books_fts WHERE books_fts MATCH ?').get('солярис').c, 1);
    assert.equal(reader.prepare('SELECT COUNT(*) AS c FROM books_fts WHERE books_fts MATCH ?').get('стругацкие').c, 1);
    assert.equal(reader.prepare("SELECT value FROM meta WHERE key = 'fts_rebuild_last_rowid'").get(), undefined);
  } finally {
    reader.close();
  }
});

test('boot FTS recovery runs off the main thread via db-maintenance worker without blocking main db.exec', async () => {
  const {
    initDb, db, setMeta, getMeta, ensureBooksFtsTriggers,
    scheduleBootFtsRecoveryIfNeeded, invalidateBooksFtsHealthCache
  } = await import('../src/db.js');
  initDb();
  ensureBooksFtsTriggers();
  db.prepare("DELETE FROM books WHERE id = 'stage2-boot-fts-1'").run();
  db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search,
      genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
      ext, date, lang, keywords, lib_rate, source_id
    ) VALUES ('stage2-boot-fts-1', 'Дюна', 'Герберт', '', '', '', 'дюна', 'герберт', '', 0,
      'дюна', 'герберт фрэнк', '', '', '', 'dune.fb2', 'a.zip', 1, 'stage2-boot-fts-1', 0,
      'fb2', '', 'ru', '', 0, NULL)
  `).run();
  db.exec("INSERT INTO books_fts(books_fts) VALUES('delete-all')");
  setMeta('books_fts_dirty', '1');
  invalidateBooksFtsHealthCache();

  const originalExec = db.exec.bind(db);
  const mainThreadFtsRebuilds = [];
  db.exec = (sql) => {
    const s = String(sql);
    if (/books_fts\s*\)\s*VALUES\s*\(\s*'(?:delete-all|rebuild)'\s*\)/i.test(s)) {
      mainThreadFtsRebuilds.push(s.slice(0, 120));
    }
    return originalExec(sql);
  };
  try {
    scheduleBootFtsRecoveryIfNeeded();
    const deadline = Date.now() + 15_000;
    while (getMeta('books_fts_dirty') === '1' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(getMeta('books_fts_dirty'), '0', 'boot FTS recovery cleared dirty flag');
    assert.equal(getMeta('fts_rebuild_owner'), null, 'boot FTS recovery released owner lock');
    assert.deepEqual(mainThreadFtsRebuilds, [], 'boot FTS delete-all/rebuild must stay off the main thread');
    assert.equal(
      db.prepare('SELECT COUNT(*) AS c FROM books_fts WHERE books_fts MATCH ?').get('герберт').c,
      1
    );
  } finally {
    db.exec = originalExec;
    db.prepare("DELETE FROM books WHERE id = 'stage2-boot-fts-1'").run();
    stopDbMaintenance();
  }
});

test('runSeriesQualifierMergeDetached tracks child in backgroundChildren via launchBackground', async (t) => {
  const { initDb } = await import('../src/db.js');
  initDb();
  t.after(() => cancelPostIndexMaintenance());

  const started = runSeriesQualifierMergeDetached();
  assert.equal(started, true);
  const tracked = backgroundChildren();
  assert.ok(
    tracked.some((c) => c.name === 'merge-series-qualifiers.js'),
    `expected merge-series-qualifiers.js in backgroundChildren(), got ${JSON.stringify(tracked)}`
  );
  // Wait for the quick boot merge process to exit cleanly.
  const deadline = Date.now() + 15_000;
  while (backgroundChildren().some((c) => c.name === 'merge-series-qualifiers.js') && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(!backgroundChildren().some(c => c.name === 'merge-series-qualifiers.js'));
});

test('staged portable restore handles 20,000 records with event-loop yields', async (t) => {
  const { initDb, db } = await import('../src/db.js');
  initDb();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-pbk-20k-'));
  const file = path.join(dir, 'large-20k.jsonl.gz');
  const username = 'pbk-chunk-20k-user';
  t.after(() => {
    db.pragma('foreign_keys = OFF');
    db.prepare('DELETE FROM read_books WHERE username = ?').run(username);
    db.prepare("DELETE FROM detached_book_refs WHERE old_book_id LIKE 'restore:20260101T000000Z:bulk-%'").run();
    db.prepare('DELETE FROM users WHERE username = ?').run(username);
    db.pragma('foreign_keys = ON');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const lines = [
    JSON.stringify({ format: PORTABLE_BACKUP_FORMAT, version: 1, createdAt: '2026-01-01T00:00:00Z' }),
    JSON.stringify({ t: 'user', r: { username, password_hash: 'x', role: 'user' } })
  ];
  for (let i = 0; i < 20_000; i += 1) {
    lines.push(JSON.stringify({
      t: 'read_books',
      r: { username },
      fp: { id: `bulk-${i}`, lib: `bulklib-${i}`, arc: 'a.zip', file: `f-${i}.fb2`, ext: 'fb2' }
    }));
  }
  fs.writeFileSync(file, gzipSync(lines.join('\n') + '\n'));

  let timerTicks = 0;
  const ticker = setInterval(() => { timerTicks += 1; }, 5);
  try {
    const summary = await importPortableBackup(file);
    assert.equal(summary.bookRows, 20_000);
    assert.equal(summary.users.created, 1);
    assert.ok(timerTicks > 0, `expected event loop to yield while staging restore records (ticks=${timerTicks})`);
  } finally {
    clearInterval(ticker);
  }

  const count = db.prepare('SELECT COUNT(*) AS c FROM read_books WHERE username = ?').get(username).c;
  assert.equal(count, 20_000);
});

test('late restore failure rolls back records from earlier batches', async t => {
  const { initDb, db } = await import('../src/db.js');
  initDb();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-atomic-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'fail.gz');
  const records = [{ format: PORTABLE_BACKUP_FORMAT, version: 1 },
    ...Array.from({ length: 250 }, () => ({ t: 'setting', r: { key: 'restore_atomic_test', value: 'partial' } })),
    { t: 'setting', r: { key: 'restore_end', value: 'fail' } }];
  fs.writeFileSync(file, gzipSync(records.map(x => JSON.stringify(x)).join('\n')));
  db.exec("CREATE TEMP TRIGGER fail_restore BEFORE INSERT ON settings WHEN NEW.key='restore_end' BEGIN SELECT RAISE(ABORT, 'late failure'); END");
  t.after(() => db.exec("DROP TRIGGER fail_restore"));
  await assert.rejects(importPortableBackup(file, { includeSettings: true }), /late failure/);
  assert.equal(db.prepare("SELECT value FROM settings WHERE key='restore_atomic_test'").get(), undefined);
});
