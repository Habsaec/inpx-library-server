/**
 * Дочерний процесс: обслуживание SQLite вне потока HTTP.
 *
 * better-sqlite3 блокирует event loop на всё время вызова. PASSIVE checkpoint
 * большого WAL, TRUNCATE, ANALYZE и COUNT(*) снимка статистики поэтому
 * «вешают» все страницы, даже если сами по себе не держат читателей.
 * Здесь у соединения свой процесс: сайт в это время отвечает.
 *
 * TRUNCATE с коротким busy_timeout не ждёт читателей. Эксклюзивная фаза
 * checkpoint больше не выполняется в потоке, который принимает HTTP.
 */
import { removeOrphanJunctions } from '../db/junction-repair.js';
import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { startBackgroundProcess } from './background-process.js';
import Database from 'better-sqlite3';

const WAL_TRUNCATE_MIN_BYTES = 32 * 1024 * 1024;
const STATS_META_KEY = 'library_stats_snapshot';
const FTS_REBUILD_PROGRESS_KEY = 'fts_rebuild_last_rowid';
const BOOKS_FTS_COLUMNS = 'id, title_search, authors_search, genres_search, series_search, keywords_search';

function walFileSize(dbPath) {
  try {
    return fs.statSync(`${dbPath}-wal`).size;
  } catch {
    return 0;
  }
}

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function truncateWal(db, dbPath, busyMs) {
  const size = walFileSize(dbPath);
  if (size < WAL_TRUNCATE_MIN_BYTES) {
    return { skipped: true, size };
  }
  const prevBusy = db.pragma('busy_timeout', { simple: true });
  const prevMmap = db.pragma('mmap_size', { simple: true });
  try {
    db.pragma('mmap_size = 0');
    db.pragma(`busy_timeout = ${Number(busyMs) || 50}`);
    const t0 = Date.now();
    const result = db.pragma('wal_checkpoint(TRUNCATE)');
    const info = result[0] || {};
    return {
      skipped: false,
      ok: info.busy === 0,
      size,
      newSize: walFileSize(dbPath),
      busy: info.busy,
      ms: Date.now() - t0
    };
  } finally {
    db.pragma(`busy_timeout = ${Number(prevBusy) || 30000}`);
    db.pragma(`mmap_size = ${Number(prevMmap) || 0}`);
  }
}

/** Снимок счётчиков. SQL держать в паре с writeLibraryStatsSnapshot() в db.js. */
function writeStats(db) {
  const t0 = Date.now();
  const row = db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM books b
        LEFT JOIN sources s ON s.id = b.source_id
        WHERE b.deleted = 0 AND (b.source_id IS NULL OR s.enabled = 1)
      ) AS totalBooks,
      (SELECT COUNT(*) FROM authors) AS totalAuthors,
      (SELECT COUNT(*) FROM series_catalog) AS totalSeries,
      (SELECT COUNT(*) FROM genres_catalog) AS totalGenres,
      (SELECT COUNT(DISTINCT NULLIF(b.lang, '')) FROM books b
        LEFT JOIN sources s ON s.id = b.source_id
        WHERE b.deleted = 0 AND (b.source_id IS NULL OR s.enabled = 1)
      ) AS totalLanguages
  `).get();
  const snapshot = {
    totalBooks: Number(row?.totalBooks) || 0,
    totalAuthors: Number(row?.totalAuthors) || 0,
    totalSeries: Number(row?.totalSeries) || 0,
    totalGenres: Number(row?.totalGenres) || 0,
    totalLanguages: Number(row?.totalLanguages) || 0
  };
  db.prepare(`
    INSERT INTO meta(key, value) VALUES(?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(STATS_META_KEY, JSON.stringify(snapshot));
  const put = db.prepare(`
    INSERT INTO meta(key, value) VALUES(?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `);
  const bookCols = new Set(db.prepare(`PRAGMA table_info(books)`).all().map((col) => col.name));
  if (bookCols.has('lang')) {
    put.run('catalog_distinct_langs', JSON.stringify(
      db.prepare(`SELECT DISTINCT lang FROM books WHERE lang != '' ORDER BY lang`).all().map((row) => row.lang)
    ));
  }
  if (bookCols.has('ext')) {
    put.run('catalog_distinct_exts', JSON.stringify(
      db.prepare(`SELECT DISTINCT ext FROM books WHERE ext != '' ORDER BY ext`).all().map((row) => row.ext)
    ));
  }
  return { ...snapshot, ms: Date.now() - t0 };
}

async function analyzeAll(db) {
  const t0 = Date.now();
  const rows = db.prepare(`
    SELECT name FROM pragma_table_list
    WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite_%'
    ORDER BY name
  `).all();
  // Keep the write lock short even when a table has dozens of large indexes.
  const limit = db.pragma('analysis_limit', { simple: true });
  try {
    db.pragma('analysis_limit = 1000');
    for (const row of rows) {
      const indexes = db.pragma(`index_list(${quoteIdent(row.name)})`);
      if (indexes.length > 1) {
        for (const index of indexes) {
          db.exec(`ANALYZE ${quoteIdent(index.name)}`);
          // Give waiting HTTP writers a chance to acquire the lock between indexes.
          await delay(12);
        }
      } else {
        db.exec(`ANALYZE ${quoteIdent(row.name)}`);
        await delay(12);
      }
    }
  } finally {
    db.pragma(`analysis_limit = ${limit}`);
  }
  return { tables: rows.length, ms: Date.now() - t0 };
}

/**
 * Boot schema indexes: CREATE INDEX over a 600k+ row books table is a multi-second
 * synchronous SQLite call. Running the same IF NOT EXISTS statements on this worker
 * connection keeps the HTTP thread responsive while still creating each missing index once.
 */
function createIndexes(db, statements) {
  const t0 = Date.now();
  const countIndexes = () => Number(db.prepare(
    `SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'index'`
  ).get()?.c) || 0;
  let created = 0;
  const errors = [];
  for (const sql of Array.isArray(statements) ? statements : []) {
    try {
      const before = countIndexes();
      db.exec(String(sql));
      const after = countIndexes();
      if (after > before) created += after - before;
    } catch (err) {
      errors.push({ code: err?.code, sql: String(sql).slice(0, 160), error: err?.message || String(err) });
    }
  }
  return { ms: Date.now() - t0, created, errors };
}

async function rebuildFtsInWorker(db) {
  const t0 = Date.now();
  try {
    const savedProgress = db.prepare('SELECT value FROM meta WHERE key = ?').get(FTS_REBUILD_PROGRESS_KEY);
    let lastRowid = savedProgress ? Number(savedProgress.value) : 0;
    const resuming = lastRowid > 0;

    if (!resuming) {
      db.exec(`INSERT INTO books_fts(books_fts) VALUES('delete-all')`);
      await delay(10);
    }

    const total = Number(db.prepare('SELECT COUNT(*) AS c FROM books').get()?.c) || 0;
    const batchSize = total > 500_000 ? 300 : 500;
    const sel = db.prepare(`
      SELECT MAX(rowid) AS through FROM (
        SELECT rowid FROM books WHERE rowid > ? ORDER BY rowid LIMIT ?
      )
    `);
    const ins = db.prepare(`
      INSERT INTO books_fts(rowid, ${BOOKS_FTS_COLUMNS})
      SELECT rowid, ${BOOKS_FTS_COLUMNS} FROM books WHERE rowid > ? AND rowid <= ? ORDER BY rowid
    `);
    const saveProgress = db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)');
    const saveBatch = db.transaction((after) => {
      const row = sel.get(after, batchSize);
      if (row?.through == null) return null;
      const { changes } = ins.run(after, row.through);
      saveProgress.run(FTS_REBUILD_PROGRESS_KEY, String(row.through));
      return { through: row.through, changes };
    });

    let done = resuming
      ? Number(db.prepare('SELECT COUNT(*) AS c FROM books WHERE rowid <= ?').get(lastRowid)?.c) || 0
      : 0;
    for (;;) {
      const batch = saveBatch.immediate(lastRowid);
      if (!batch) break;
      lastRowid = batch.through;
      done += batch.changes;
      await delay(10);
    }
    db.transaction(() => {
      db.prepare('DELETE FROM meta WHERE key = ?').run(FTS_REBUILD_PROGRESS_KEY);
    }).immediate();
    return { done, total, ms: Date.now() - t0 };
  } catch (err) {
    if (err?.code?.startsWith('SQLITE_BUSY')) throw err;
    db.exec(`INSERT INTO books_fts(books_fts) VALUES('rebuild')`);
    try {
      db.transaction(() => {
        db.prepare('DELETE FROM meta WHERE key = ?').run(FTS_REBUILD_PROGRESS_KEY);
      }).immediate();
    } catch { /* ignore */ }
    return { fallback: true, ms: Date.now() - t0 };
  }
}

async function runOp(db, dbPath, op) {
  if (op && typeof op === 'object' && op.type === 'createIndexes') {
    return createIndexes(db, op.statements);
  }
  if (op === 'ftsRebuild') {
    db.pragma('wal_autocheckpoint = 1000');
    try { return await rebuildFtsInWorker(db); }
    finally { db.pragma('wal_autocheckpoint = 0'); }
  }
  if (op === 'repairJunctions') return { removedOrphans: removeOrphanJunctions(db) };
  if (op === 'passive') {
    // Bulk imports leave readers and writers running. Never escalate to TRUNCATE here.
    return { passive: db.pragma('wal_checkpoint(PASSIVE)')[0] || {} };
  }
  if (op === 'checkpoint') {
    const t0 = Date.now();
    const passive = db.pragma('wal_checkpoint(PASSIVE)')[0] || {};
    const truncate = truncateWal(db, dbPath, 50);
    return { ms: Date.now() - t0, passive, truncate };
  }
  if (op === 'truncate') {
    const t0 = Date.now();
    const truncate = truncateWal(db, dbPath, 50);
    return { ...truncate, ok: true, ms: Date.now() - t0 };
  }
  if (op === 'quickCheck') return { result: db.pragma('quick_check') };
  if (op === 'stats') return writeStats(db);
  if (op === 'analyze') return analyzeAll(db);
  if (op === 'optimize') {
    const t0 = Date.now();
    db.pragma('optimize');
    return { ms: Date.now() - t0 };
  }
  if (op === 'dbstat') {
    const t0 = Date.now();
    try {
      const rows = db.prepare('SELECT name, SUM(pgsize) AS bytes FROM dbstat GROUP BY name').all();
      return {
        supported: true,
        ms: Date.now() - t0,
        rows: rows.map((row) => ({ name: row.name, bytes: Number(row.bytes) || 0 }))
      };
    } catch (err) {
      return { supported: false, ms: Date.now() - t0, rows: [], error: err?.message || String(err) };
    }
  }
  throw new Error(`unknown maintenance op: ${op}`);
}

startBackgroundProcess();
const [, , dbPath, lowMemory] = process.argv;
if (!dbPath || !process.send) throw Error('Missing maintenance process arguments');

const db = new Database(dbPath, { timeout: 30000 });
db.pragma('journal_mode = WAL');
db.pragma('busy_timeout = 30000');
db.pragma('wal_autocheckpoint = 0');
db.pragma(lowMemory === '1' ? 'temp_store = FILE' : 'temp_store = MEMORY');

process.on('message', async (msg) => {
  const id = msg?.id;
  try {
    process.send({ id, ok: true, op: msg?.op, ...await runOp(db, dbPath, msg?.op) });
  } catch (err) {
    process.send({ id, ok: false, op: msg?.op, code: err?.code, error: err?.message || String(err) });
  }
});
