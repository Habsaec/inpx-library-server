import { parentPort, Worker, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { SYSTEM_EVENTS_MAX_COUNT } from '../constants.js';

export const USER_ACTIVITY_MAX_PER_USER = 500;

function insertEvents(db, batch) {
  const insertStmt = db.prepare(`
    INSERT INTO system_events(level, category, message, details)
    VALUES(?, ?, ?, ?)
  `);
  const pruneStmt = db.prepare(`
    DELETE FROM system_events
    WHERE id NOT IN (
      SELECT id FROM system_events ORDER BY id DESC LIMIT ?
    )
  `);
  const inserted = [];
  db.transaction((rows) => {
    for (const row of rows) {
      const result = insertStmt.run(row.level, row.category, row.message, row.detailsJson);
      inserted.push({
        id: Number(result.lastInsertRowid || 0),
        level: row.level,
        category: row.category,
        message: row.message,
        details: row.detailsJson,
        createdAt: row.createdAt,
      });
    }
    pruneStmt.run(SYSTEM_EVENTS_MAX_COUNT);
  }).immediate(batch);
  return inserted;
}

function insertActivity(db, batch) {
  let _stmtBookTitle;
  const _stmtInsert = db.prepare(`
    INSERT INTO user_activity_log (username, action, book_id, book_title, details)
    SELECT ?, ?, ?, ?, ?
    WHERE EXISTS (SELECT 1 FROM users WHERE username = ? AND activity_id = ?)
  `);
  const _stmtPrune = db.prepare(`
    DELETE FROM user_activity_log
    WHERE username = ?
      AND id IN (
        SELECT id FROM user_activity_log
        WHERE username = ?
        ORDER BY id DESC
        LIMIT -1 OFFSET ?
      )
  `);
  const touchedUsers = new Set();
  db.transaction((rows) => {
    for (const row of rows) {
      let bookTitle = row.bookTitle;
      if (row.book && !bookTitle) {
        _stmtBookTitle ??= db.prepare('SELECT title FROM books WHERE id = ?');
        bookTitle = String(_stmtBookTitle.get(row.book)?.title || '').slice(0, 500);
      }
      const inserted = _stmtInsert.run(row.user, row.kind, row.book || null, bookTitle, row.detailsText, row.user, row.activityId).changes > 0;
      if (inserted) touchedUsers.add(row.user);
    }
    for (const user of touchedUsers) {
      _stmtPrune.run(user, user, USER_ACTIVITY_MAX_PER_USER);
    }
  }).immediate(batch);
}

// Only the two bounded, best-effort log queues use this writer. Each sends one batch at a time.
let writer;
let sequence = 0;
const pending = new Map();
const stats = { completed: 0, failed: 0, busy: 0, maxWaitMs: 0, maxWriteMs: 0 };
export function logWriterStats() { return { ...stats, pending: pending.size }; }

function startWriter(db) {
  const walPages = db.pragma('wal_autocheckpoint', { simple: true });
  const thread = new Worker(new URL(import.meta.url), { workerData: { logDatabase: db.name, walPages } });
  function fail(error) {
    if (writer !== thread) return;
    writer = null;
    stats.failed += pending.size;
    for (const job of pending.values()) job.reject(error);
    pending.clear();
  }
  thread.on('error', fail);
  thread.on('exit', () => fail(new Error('Log writer stopped')));
  thread.on('message', ({ id, result, error, elapsed }) => {
    const job = pending.get(id);
    if (!job) return;
    pending.delete(id);
    if (!pending.size) thread.unref();
    stats.maxWaitMs = Math.max(stats.maxWaitMs, Date.now() - job.start - elapsed);
    stats.maxWriteMs = Math.max(stats.maxWriteMs, elapsed);
    if (error) {
      if (error.code?.startsWith('SQLITE_BUSY')) stats.busy++;
      stats.failed++;
      job.reject(Object.assign(new Error(error.message), { code: error.code }));
    } else {
      stats.completed++;
      job.resolve(result);
    }
  });
  return thread;
}

export function writeLogBatch(db, kind, batch, forceAsync) {
  if (db.memory || !db.name || (process.env.INPX_TEST_RUN === '1' && !forceAsync)) {
    return kind === 'events' ? insertEvents(db, batch) : insertActivity(db, batch);
  }
  if (writer && writer.path !== db.name) throw new Error('Log database changed');
  if (!writer) {
    writer = startWriter(db);
    writer.path = db.name;
  }
  return new Promise((resolve, reject) => {
    const id = ++sequence;
    writer.postMessage({ id, kind, batch });
    writer.ref();
    pending.set(id, { resolve, reject, start: Date.now() });
  });
}

if (workerData?.logDatabase) {
  const db = new Database(workerData.logDatabase, { fileMustExist: true, timeout: 5000 });
  db.pragma(`wal_autocheckpoint = ${workerData.walPages}`);
  db.pragma('synchronous = NORMAL');
  db.pragma('cache_size = -4096');
  parentPort.on('message', ({ id, kind, batch }) => {
    const start = Date.now();
    try {
      const result = kind === 'events' ? insertEvents(db, batch) : insertActivity(db, batch);
      parentPort.postMessage({ id, result, elapsed: Date.now() - start });
    } catch (error) {
      parentPort.postMessage({ id, error: { code: error.code, message: error.message }, elapsed: Date.now() - start });
    }
  });
}
