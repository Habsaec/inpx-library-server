import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import Database from 'better-sqlite3';
import {
  isSqliteBusyError,
  runWriteWithRetry,
  createBatchedWriteQueue,
  drainDbWriteQueue,
  getDbWriteQueueStats,
} from '../src/services/db-write-queue.js';
import { initDb, db } from '../src/db.js';
import { createUserActivityStore } from '../src/db/user-activity-log.js';
import {
  logSystemEvent,
  getRecentSystemEvents,
  getSystemEventCategories,
  subscribeSystemEvents,
  flushSystemEventsQueue,
  setSystemEventsAsyncMode,
} from '../src/services/system-events.js';
import { registerSmartShelfRoutes } from '../src/routes/smart-shelves.js';

function makeBusyError(code = 'SQLITE_BUSY') {
  const err = new Error('database is locked');
  err.code = code;
  return err;
}

test('isSqliteBusyError matches SQLITE_BUSY variants and rejects others', () => {
  assert.equal(isSqliteBusyError(makeBusyError('SQLITE_BUSY')), true);
  assert.equal(isSqliteBusyError(makeBusyError('SQLITE_BUSY_SNAPSHOT')), true);
  assert.equal(isSqliteBusyError(makeBusyError('SQLITE_BUSY_RECOVERY')), true);
  assert.equal(isSqliteBusyError(makeBusyError('SQLITE_BUSY_TIMEOUT')), true);
  assert.equal(isSqliteBusyError({ code: 'SQLITE_BUSY_FOO' }), true);
  assert.equal(isSqliteBusyError({ code: 'SQLITE_BUSYEXTRA' }), false);
  assert.equal(isSqliteBusyError({ code: 'SQLITE_ERROR' }), false);
  assert.equal(isSqliteBusyError({ code: 'SQLITE_CONSTRAINT' }), false);
  assert.equal(isSqliteBusyError(new Error('plain')), false);
  assert.equal(isSqliteBusyError(null), false);
});

test('runWriteWithRetry succeeds after transient SQLITE_BUSY without blocking the event loop', async () => {
  let attempts = 0;
  let timerTicksDuringRetry = 0;

  const ticker = setInterval(() => {
    timerTicksDuringRetry += 1;
  }, 5);

  try {
    const result = await runWriteWithRetry(() => {
      attempts += 1;
      if (attempts === 1) throw makeBusyError('SQLITE_BUSY');
      if (attempts === 2) throw makeBusyError('SQLITE_BUSY_SNAPSHOT');
      return 'ok-after-retry';
    }, { maxAttempts: 4, baseDelayMs: 15, maxDelayMs: 40, jitter: false });

    assert.equal(result, 'ok-after-retry');
    assert.equal(attempts, 3);
    assert.ok(timerTicksDuringRetry >= 1, 'event loop remained responsive between retry attempts');
  } finally {
    clearInterval(ticker);
  }
});

test('runWriteWithRetry rethrows non-busy errors immediately without retrying', async () => {
  let attempts = 0;
  const validationErr = new Error('invalid input');
  validationErr.code = 'SQLITE_CONSTRAINT';

  await assert.rejects(
    () => runWriteWithRetry(() => {
      attempts += 1;
      throw validationErr;
    }, { maxAttempts: 5, baseDelayMs: 10, maxDelayMs: 50, jitter: false }),
    (err) => err === validationErr,
  );
  assert.equal(attempts, 1);
});

test('runWriteWithRetry rethrows SQLITE_BUSY after maxAttempts is exhausted', async () => {
  let attempts = 0;
  await assert.rejects(
    () => runWriteWithRetry(() => {
      attempts += 1;
      throw makeBusyError('SQLITE_BUSY_SNAPSHOT');
    }, { maxAttempts: 3, baseDelayMs: 5, maxDelayMs: 10, jitter: false }),
    (err) => err?.code === 'SQLITE_BUSY_SNAPSHOT',
  );
  assert.equal(attempts, 3);
});

test('createBatchedWriteQueue flushes on batchSize and on timer', async () => {
  const batches = [];
  const queue = createBatchedWriteQueue((batch) => {
    batches.push([...batch]);
  }, {
    name: 'test-size-timer',
    batchSize: 3,
    flushIntervalMs: 40,
    maxBuffer: 20,
    register: false,
  });

  // Reaching batchSize triggers an immediate async flush (no need to wait 40ms)
  queue.enqueue('a');
  queue.enqueue('b');
  queue.enqueue('c');
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.deepEqual(batches, [['a', 'b', 'c']]);

  // Below batchSize flushes when flushIntervalMs elapses
  queue.enqueue('d');
  queue.enqueue('e');
  assert.equal(batches.length, 1);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(batches, [['a', 'b', 'c'], ['d', 'e']]);
  assert.equal(queue.stats().flushedCount, 5);
  assert.equal(queue.stats().buffered, 0);
  queue.dispose();
});

test('createBatchedWriteQueue enforces maxBuffer cap and retries busy batches', async () => {
  let failOnce = true;
  const written = [];
  const queue = createBatchedWriteQueue((batch) => {
    if (failOnce) {
      failOnce = false;
      throw makeBusyError('SQLITE_BUSY');
    }
    written.push(...batch);
  }, {
    name: 'test-cap-retry',
    batchSize: 4,
    flushIntervalMs: 5000,
    maxBuffer: 5,
    retry: { maxAttempts: 3, baseDelayMs: 5, maxDelayMs: 20, jitter: false },
    register: false,
  });

  // Synchronously enqueue 8 items into a maxBuffer=5 queue: oldest 3 are dropped.
  for (let i = 1; i <= 8; i++) {
    queue.enqueue(i);
  }
  assert.equal(queue.stats().droppedCount, 3);
  await queue.flush();
  assert.deepEqual(written, [4, 5, 6, 7, 8]);
  assert.equal(queue.stats().flushedCount, 5);
  queue.dispose();
});

test('createBatchedWriteQueue drains cleanly on shutdown and registers with drainDbWriteQueue', async () => {
  const written = [];
  const queue = createBatchedWriteQueue(async (batch) => {
    await new Promise((resolve) => setTimeout(resolve, 15));
    written.push(...batch);
  }, {
    name: 'test-drain-global',
    batchSize: 50,
    flushIntervalMs: 60_000,
    maxBuffer: 100,
    register: true,
  });

  try {
    assert.ok(getDbWriteQueueStats().some((s) => s.name === 'test-drain-global'));
    queue.enqueue('x1');
    queue.enqueue('x2');
    const res = await drainDbWriteQueue(2000);
    assert.equal(res.drained, true);
    assert.equal(res.remaining, 0);
    assert.deepEqual(written, ['x1', 'x2']);
  } finally {
    queue.dispose();
  }
});

test('system-events batches async writes and drains cleanly while preserving API', async () => {
  initDb();
  const received = [];
  const unsub = subscribeSystemEvents((ev) => received.push(ev));
  setSystemEventsAsyncMode(true);
  try {
    const tag = `batch-test-${Date.now()}`;
    logSystemEvent('info', tag, 'first event', { idx: 1 });
    logSystemEvent('warn', tag, 'second event', { idx: 2 });

    // Drain flushes the buffered batch in one transaction and notifies subscribers
    await flushSystemEventsQueue();

    const recent = getRecentSystemEvents({ category: tag, pageSize: 10 });
    assert.equal(recent.total, 2);
    assert.deepEqual(recent.items.map((r) => r.message), ['second event', 'first event']);
    assert.ok(getSystemEventCategories().includes(tag));
    assert.equal(received.filter((e) => e.category === tag).length, 2);
  } finally {
    setSystemEventsAsyncMode(false);
    unsub();
  }
});

test('createBatchedWriteQueue dropWhere removes matching pending entries without affecting others', async () => {
  const written = [];
  const queue = createBatchedWriteQueue((batch) => {
    written.push(...batch);
  }, {
    name: 'test-drop-where',
    batchSize: 50,
    flushIntervalMs: 60_000,
    maxBuffer: 100,
    register: false,
  });

  try {
    queue.enqueue({ user: 'alice', id: 1 });
    queue.enqueue({ user: 'bob', id: 2 });
    queue.enqueue({ user: 'alice', id: 3 });
    queue.enqueue({ user: 'carol', id: 4 });

    const removed = queue.dropWhere((item) => item.user === 'alice');
    assert.equal(removed, 2);
    assert.equal(queue.stats().buffered, 2);

    await queue.flush();
    assert.deepEqual(written, [
      { user: 'bob', id: 2 },
      { user: 'carol', id: 4 },
    ]);
  } finally {
    queue.dispose();
  }
});

test('user-activity-log batches async writes, prunes per user, guards deleted users, and flushes on read', async () => {
  const mem = new Database(':memory:');
  mem.exec(`
    CREATE TABLE users (username TEXT PRIMARY KEY, activity_id TEXT DEFAULT 'fixture');
    CREATE TABLE books (id TEXT PRIMARY KEY, title TEXT);
    CREATE TABLE user_activity_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL,
      action TEXT NOT NULL,
      book_id TEXT,
      book_title TEXT NOT NULL DEFAULT '',
      details TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX idx_user_activity_log_username_id ON user_activity_log(username, id DESC);
  `);
  mem.prepare('INSERT INTO users (username) VALUES (?)').run('alice');
  mem.prepare('INSERT INTO users (username) VALUES (?)').run('bob');
  mem.prepare('INSERT INTO books (id, title) VALUES (?, ?)').run('b1', 'Test Book');
  const store = createUserActivityStore({ db: mem, registerQueue: false });
  store.setAsyncMode(true);
  try {
    store.recordUserActivity('alice', 'open_book', { bookId: 'b1' });
    store.recordUserActivity('alice', 'read_book', { bookId: 'b1', details: { via: 'test' } });
    // Before async timer fires, reading via getUserActivityLog flushes synchronously
    const page = store.getUserActivityLog('alice');
    assert.equal(page.total, 2);
    assert.equal(page.items[0].action, 'read_book');
    assert.equal(page.items[0].bookTitle, 'Test Book');
    assert.deepEqual(page.items[0].details, { via: 'test' });
    assert.equal(page.items[1].action, 'open_book');

    // Also verify async flush via flushUserActivityLog
    store.recordUserActivity('bob', 'login', { details: { method: 'web' } });
    await store.flushUserActivityLog();
    const bobCount = mem.prepare("SELECT COUNT(*) AS n FROM user_activity_log WHERE username = 'bob'").get().n;
    assert.equal(bobCount, 1);

    // SQL guard: even if an activity event is flushed for a deleted user (e.g. another cluster worker),
    // WHERE EXISTS (SELECT 1 FROM users WHERE username = ?) prevents inserting orphan rows.
    store.recordUserActivity('alice', 'download_book', { bookId: 'b1' });
    mem.prepare("DELETE FROM users WHERE username = 'alice'").run();
    mem.prepare("DELETE FROM user_activity_log WHERE username = 'alice'").run();
    await store.flushUserActivityLog();
    const aliceAfterDelete = mem.prepare("SELECT COUNT(*) AS n FROM user_activity_log WHERE username = 'alice'").get().n;
    assert.equal(aliceAfterDelete, 0);
  } finally {
    store.disposeQueue();
    mem.close();
  }
});

test('smart-shelves mutation route retries transient SQLITE_BUSY and falls back to 503 when exhausted', async (t) => {
  initDb();
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { username: 'admin', role: 'admin' };
    next();
  });
  registerSmartShelfRoutes(app);
  // Mirror server.js 503 busy error handler
  app.use((error, _req, res, next) => {
    if (!isSqliteBusyError(error)) return next(error);
    res.setHeader('Retry-After', '15');
    return res.status(503).json({ ok: false, code: 'SERVICE_UNAVAILABLE', error: 'busy' });
  });

  const server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;

  // Use a second connection to the same SQLite DB file to hold an exclusive write lock
  const prevBusy = db.pragma('busy_timeout', { simple: true });
  db.pragma('busy_timeout = 10');
  const locker = new Database(db.name);
  t.after(() => {
    try { if (locker.inTransaction) locker.exec('ROLLBACK'); } catch { /* ignore */ }
    try { locker.close(); } catch { /* ignore */ }
    db.pragma(`busy_timeout = ${prevBusy}`);
  });

  // 1) Transient lock released after 35ms: runWriteWithRetry recovers and returns 200
  locker.exec('BEGIN IMMEDIATE');
  setTimeout(() => {
    try { locker.exec('ROLLBACK'); } catch { /* ignore */ }
  }, 35);

  const okRes = await fetch(`${base}/api/smart-shelves`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: `BusyRetry-${Date.now()}`, query: { q: 'test' } }),
  });
  assert.equal(okRes.status, 200);
  const okBody = await okRes.json();
  assert.equal(okBody.ok, true);
  assert.ok(okBody.id);

  // 2) Sustained lock held longer than all retries: falls through to 503 handler
  locker.exec('BEGIN IMMEDIATE');
  try {
    const busyRes = await fetch(`${base}/api/smart-shelves`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: `BusyFail-${Date.now()}`, query: { q: 'test' } }),
    });
    assert.equal(busyRes.status, 503);
    assert.equal(busyRes.headers.get('retry-after'), '15');
  } finally {
    locker.exec('ROLLBACK');
  }
});
