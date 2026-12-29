/** Full visibility rebuild on its own connection; never falls back to main-thread SQL. */
import { startBackgroundProcess } from './background-process.js';
import { memoryMB } from './resources.js';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';

startBackgroundProcess();
const workerData = await new Promise(resolve => process.once('message', resolve));
const CHUNK_ROWS = 2000;
const started = performance.now();
let maxChunkMs = 0;
let db;
let generation;
let result;

const checkpoint = () => new Promise((resolve) => {
  process.once('message', resolve);
  process.send({ type: 'checkpoint' });
});

try {
  db = new Database(workerData.dbPath, { fileMustExist: true, timeout: 30_000 });
  const lowMemory = Boolean(workerData.lowMemory) || memoryMB <= 2048;
  db.pragma(lowMemory ? 'cache_size = -16384' : 'cache_size = -65536');
  db.pragma('mmap_size = 0');
  if (lowMemory) db.pragma('temp_store = FILE');
  // Avoid a slow automatic checkpoint while holding a chunk's write lock.
  db.pragma('wal_autocheckpoint = 0');
  const state = db.prepare('SELECT dirty, generation FROM active_books_projection_state WHERE id = 1');
  await checkpoint();
  const previous = state.get();
  generation = db.prepare(`UPDATE active_books_projection_state
    SET dirty = 2, generation = generation + 1 WHERE id = 1 RETURNING generation`).all()[0].generation;
  process.send({ type: 'progress', stage: 'building', generation, previousDirty: previous.dirty });

  // The generation check and each chunk share the same write transaction. A newer
  // worker can supersede an interrupted build, but the older worker cannot then
  // clear, insert or publish any more rows (including across cluster processes).
  const chunk = db.transaction((write) => {
    const current = state.get();
    if (current.generation !== generation) return null;
    if (current.dirty !== 2) throw Object.assign(new Error('stale'), { stale: true });
    return write();
  });
  const runChunk = async (write) => {
    await checkpoint();
    const at = performance.now();
    const changes = chunk.immediate(write);
    maxChunkMs = Math.max(maxChunkMs, Math.round(performance.now() - at));
    if (changes === null) throw Object.assign(new Error('superseded'), { superseded: true });
    // Let ordinary SQLite writers acquire the lock between maintenance chunks.
    await delay(5);
    return changes;
  };
  const clear = db.prepare('DELETE FROM active_book_ids WHERE book_id IN (SELECT book_id FROM active_book_ids LIMIT ?)');
  while (await runChunk(() => clear.run(CHUNK_ROWS).changes)) { /* bounded write transactions */ }
  const range = db.prepare('SELECT MIN(rowid) AS lo, MAX(rowid) AS hi FROM books').get();
  const { langs, genres, showDeleted } = workerData.filters;
  const langFilter = langs.length ? `AND (b.lang IS NULL OR TRIM(b.lang) = ''
    OR b.lang NOT IN (SELECT value FROM excluded_filters WHERE type = 'lang'))` : '';
  const genreFilter = genres.length ? `AND (NOT EXISTS (SELECT 1 FROM book_genres bg WHERE bg.book_id = b.id)
    OR EXISTS (SELECT 1 FROM book_genres bg JOIN genres_catalog gc ON gc.id = bg.genre_id
      WHERE bg.book_id = b.id AND gc.name NOT IN (SELECT value FROM excluded_filters WHERE type = 'genre')))` : '';
  const deletedFilter = showDeleted
    ? 'AND (b.deleted = 0 OR NOT EXISTS (SELECT 1 FROM suppressed_books sp WHERE sp.book_id = b.id))'
    : 'AND b.deleted = 0';
  const select = db.prepare(`SELECT b.id FROM books b LEFT JOIN sources s ON s.id = b.source_id
    WHERE b.rowid >= ? AND b.rowid < ? AND (b.source_id IS NULL OR s.enabled = 1)
      ${deletedFilter} ${langFilter} ${genreFilter}`);
  if (range.lo != null) {
    const insert = db.prepare('INSERT OR IGNORE INTO active_book_ids(book_id) VALUES (?)');
    for (let lo = range.lo; lo <= range.hi; lo += CHUNK_ROWS) {
      await checkpoint();
      // Read at most one chunk before taking the write lock. Slow source/filter
      // reads must not hold up position or preference writes on other connections.
      const rows = select.all(lo, lo + CHUNK_ROWS);
      await runChunk(() => {
        for (const row of rows) insert.run(row.id);
        return rows.length;
      });
    }
  }
  await checkpoint();
  const publish = db.transaction(() => {
    const read = db.prepare('SELECT value FROM settings WHERE key = ?');
    const filters = workerData.filters;
    if ((read.get('excluded_languages')?.value || '') !== filters.excluded
      || (read.get('excluded_genres')?.value || '') !== filters.excludedGenres
      || (read.get('show_deleted_books')?.value === '1') !== filters.showDeleted) return false;
    if (db.prepare(`UPDATE active_books_projection_state SET dirty = 0
      WHERE id = 1 AND dirty = 2 AND generation = ?`).run(generation).changes !== 1) return false;
    db.prepare(`INSERT INTO meta(key, value) VALUES('active_books_projection_fp', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(workerData.fingerprint);
    return true;
  });
  result = { type: 'done', published: publish.immediate() };
  // Flush this pass's WAL pages off-thread. Otherwise the next ordinary HTTP
  // writer could inherit the accumulated automatic checkpoint work.
  try { db.pragma('wal_checkpoint(PASSIVE)'); } catch { /* another connection owns maintenance */ }
} catch (error) {
  result = error.superseded || error.stale ? { type: 'done', published: false, superseded: Boolean(error.superseded) }
    : { type: 'error', message: error.message };
} finally {
  if (db && generation != null && !result?.published) {
    try { db.prepare('UPDATE active_books_projection_state SET dirty = 1 WHERE id = 1 AND generation = ? AND dirty = 2').run(generation); } catch { /* next worker recovers */ }
  }
  try { db?.close(); } catch { /* already closed */ }
}
process.send({ ...result, elapsedMs: Math.round(performance.now() - started), maxChunkMs }, () => process.exit(0));
