import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { initDb, db, upsertReadingHistoryEntry } from '../src/db.js';
import { registerReaderRoutes } from '../src/routes/reader.js';
import { stopQueryWorker } from '../src/services/query-pool.js';

const USER = 'reading_open_count_user';
const BOOK = `local:${'c'.repeat(64)}`;
const OTHER = `local:${'d'.repeat(64)}`;

test('POST /api/reading-history treats omitted openCount as touch-only and explicit openCount as replace', async (t) => {
  initDb();
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { username: USER, role: 'user' }; next(); });
  registerReaderRoutes(app);
  app.use((err, _req, res, _next) => res.status(500).send(String(err?.stack || err)));
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    db.prepare('DELETE FROM reading_history WHERE username = ?').run(USER);
    db.prepare('DELETE FROM want_to_read WHERE username = ?').run(USER);
    stopQueryWorker();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (bookId, body) => fetch(`${base}/api/reading-history/${encodeURIComponent(bookId)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  const row = (bookId = BOOK) => db.prepare(
    'SELECT last_opened_at AS lastOpenedAt, open_count AS openCount FROM reading_history WHERE username = ? AND book_id = ?'
  ).get(USER, bookId);

  db.prepare(`INSERT OR REPLACE INTO reading_history(username, book_id, last_opened_at, open_count)
    VALUES(?, ?, '2026-12-18 10:00:00', 5)`).run(USER, BOOK);

  // Android's recordReadingHistoryAt() posts only { lastOpenedAt } both when the reader opens
  // and when it closes. Both calls must update the timestamp without resetting or double-counting.
  let res = await post(BOOK, { lastOpenedAt: '2026-12-19T01:00:00.000Z' });
  assert.equal(res.status, 200);
  assert.deepEqual({ ...row() }, { lastOpenedAt: '2026-12-19 01:00:00', openCount: 5 },
    'Android open keeps the existing counter instead of resetting it to 1');

  res = await post(BOOK, { lastOpenedAt: '2026-12-19T02:00:00.000Z' });
  assert.equal(res.status, 200);
  assert.deepEqual({ ...row() }, { lastOpenedAt: '2026-12-19 02:00:00', openCount: 5 },
    'Android close updates lastOpenedAt but does not double-count the session');

  // Explicit openCount replaces (web profile Undo replays the previously shown value).
  res = await post(BOOK, { lastOpenedAt: '2026-12-19T03:00:00.000Z', openCount: 2 });
  assert.equal(res.status, 200);
  assert.deepEqual({ ...row() }, { lastOpenedAt: '2026-12-19 03:00:00', openCount: 2 },
    'an explicit openCount replaces instead of incrementing');

  await fetch(`${base}/api/reading-history/${encodeURIComponent(BOOK)}`, { method: 'DELETE' });
  assert.equal(row(), undefined);
  res = await post(BOOK, { lastOpenedAt: '2026-12-19T04:00:00.000Z', openCount: 7 });
  assert.equal(res.status, 200);
  assert.equal(row().openCount, 7, 'profile Undo restores the exact previous count');

  await fetch(`${base}/api/reading-history/${encodeURIComponent(BOOK)}`, { method: 'DELETE' });
  res = await post(BOOK, { lastOpenedAt: '2026-12-19T05:00:00.000Z' });
  assert.equal(res.status, 200);
  assert.equal(row().openCount, 1, 'omitted openCount starts a new row at 1');
  res = await post(BOOK, { lastOpenedAt: '2026-12-19T05:30:00.000Z' });
  assert.equal(res.status, 200);
  assert.equal(row().openCount, 1, 'the Android close on a new session keeps that count at 1');

  // Direct DB helper callers get the same touch-only / explicit-replace contract.
  upsertReadingHistoryEntry(USER, OTHER, '2026-12-19 06:00:00');
  assert.equal(row(OTHER).openCount, 1);
  upsertReadingHistoryEntry(USER, OTHER, '2026-12-19 07:00:00');
  assert.equal(row(OTHER).openCount, 1, 'another touch preserves an existing new-row count');
  upsertReadingHistoryEntry(USER, OTHER, '2026-12-19 08:00:00', 5);
  assert.equal(row(OTHER).openCount, 5);
});
