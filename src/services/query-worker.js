import { readEditionPage } from './edition-page.js';
/**
 * worker_threads: read-only SQL for heavy aggregates (COUNT / GROUP BY over hundreds of thousands of books).
 *
 * Why a thread: these queries take 0.5–6 s on a 620k-book catalog; run on the main connection they stop the
 * whole server (web, OPDS, Android) for that long. Here they run on their own read-only connection (WAL: no
 * blocking of the writer), the main thread only waits for the answer. One long-lived worker: its page cache
 * stays warm between queries.
 */
import { parentPort, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';

let { cacheMb, mmapMb } = workerData;

function applyMemory(reader) {
  reader.pragma(`cache_size = -${Math.max(8, Number(cacheMb) || 64) * 1024}`);
  reader.pragma(`mmap_size = ${Math.floor((Number(mmapMb) || 0) * 1024 * 1024)}`);
}

function openReader() {
  const db = new Database(workerData.dbPath, { readonly: true, fileMustExist: true });
  try {
    applyMemory(db);
    const totalMemMb = Number(workerData.totalMemMb);
    const lowMemory = Boolean(workerData.lowMemory) ||
      (Number.isFinite(totalMemMb) && totalMemMb > 0 && totalMemMb <= 1024);
    db.pragma(`temp_store = ${lowMemory ? 'FILE' : 'MEMORY'}`);
    db.pragma('busy_timeout = 30000');
  } catch { /* defaults are fine */ }
  return db;
}

let db = openReader();
const statements = new Map();

parentPort.on('message', async (msg) => {
  if (msg.type === 'memory') {
    const shrink = msg.cacheMb < cacheMb;
    ({ cacheMb, mmapMb } = msg);
    if (db) {
      applyMemory(db);
      if (shrink) db.pragma('shrink_memory');
    }
    return;
  }
  const { id, sql, params = [], mode = 'all' } = msg;
  const start = performance.now();
  for (let attempt = 0; ; attempt++) try {
    db ??= openReader();
    let stmt = statements.get(sql);
    if (!stmt) {
      stmt = db.prepare(sql);
      if (statements.size > 200) statements.clear();
      statements.set(sql, stmt);
    }
    const result = mode === 'editionPage' ? readEditionPage(stmt, params)
      : mode === 'homePool' ? readEditionPage(stmt, params, 'workKey')
      : mode === 'get' ? stmt.get(...params) : stmt.all(...params);
    parentPort.postMessage({ id, ok: true, result, elapsed: performance.now() - start });
    return;
  } catch (error) {
    // FTS can briefly be unavailable while a background rebuild changes its schema.
    if (db && /^vtable constructor failed: books_fts$/.test(error.message)) {
      // Dropping triggers invalidates the schema. A cached FTS handle can stay
      // invalid across prepares on the same connection. No query spans an await.
      statements.clear();
      db.close();
      db = null;
      if (attempt < 2) {
        await new Promise(resolve => setTimeout(resolve, 25 * (attempt + 1)));
        continue;
      }
    }
    parentPort.postMessage({ id, ok: false, message: error.message });
    return;
  }
});
