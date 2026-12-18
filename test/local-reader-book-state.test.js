import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { initDb, db, createUser, getReadBookIdSet } from '../src/db.js';
import { isBookRead } from '../src/inpx.js';
import { registerReaderRoutes } from '../src/routes/reader.js';
import { registerUserApiRoutes } from '../src/routes/user-api.js';
import { stopQueryWorker } from '../src/services/query-pool.js';

const USERNAME = 'local-reader-state-user';
const PASSWORD = 'LocalReader1!';
const LOCAL_ID = `local:${'a'.repeat(64)}`;
let server;
let baseUrl;
const auth = `Basic ${Buffer.from(`${USERNAME}:${PASSWORD}`).toString('base64')}`;

before(async () => {
  initDb();
  if (!db.prepare('SELECT 1 FROM users WHERE username = ?').get(USERNAME)) {
    createUser({ username: USERNAME, password: PASSWORD });
  }
  const app = express();
  app.use(express.json());
  registerUserApiRoutes(app, { batchEmailLocks: new Set() });
  registerReaderRoutes(app);
  app.use((error, _req, res, _next) => {
    res.status(500).json({ ok: false, error: error.message });
  });
  server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  stopQueryWorker();
});

test('mark-read and reading history persist for a local:<sha256> reader book id', async () => {
  const mark = await fetch(`${baseUrl}/api/books/${encodeURIComponent(LOCAL_ID)}/mark-read`, {
    method: 'POST', headers: { authorization: auth, 'content-type': 'application/json' }, body: '{}'
  });
  assert.equal(mark.status, 200);
  const marked = await mark.json();
  assert.equal(marked.marked, true);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM read_books WHERE username = ? AND book_id = ?').get(USERNAME, LOCAL_ID).c, 1);
  assert.equal(isBookRead(USERNAME, LOCAL_ID), true);
  assert.equal(getReadBookIdSet(USERNAME).has(LOCAL_ID), true);
  assert.equal(getReadBookIdSet(USERNAME).size, 1);

  const openedAt = '2026-11-02 10:20:30';
  const history = await fetch(`${baseUrl}/api/reading-history/${encodeURIComponent(LOCAL_ID)}`, {
    method: 'POST',
    headers: { authorization: auth, 'content-type': 'application/json' },
    body: JSON.stringify({ lastOpenedAt: openedAt, openCount: 2 })
  });
  assert.equal(history.status, 200, 'local ids must not fail the reading_history FK');
  const row = db.prepare('SELECT last_opened_at AS lastOpenedAt, open_count AS openCount FROM reading_history WHERE username = ? AND book_id = ?')
    .get(USERNAME, LOCAL_ID);
  assert.deepEqual({ ...row }, { lastOpenedAt: openedAt, openCount: 2 });

  const unmark = await fetch(`${baseUrl}/api/read/${encodeURIComponent(LOCAL_ID)}`, {
    method: 'DELETE', headers: { authorization: auth }
  });
  assert.equal(unmark.status, 200, 'DELETE /api/read/:id must accept a local id');
  assert.equal((await unmark.json()).read, false);
  assert.equal(isBookRead(USERNAME, LOCAL_ID), false);
  const markAgain = await fetch(`${baseUrl}/api/read/${encodeURIComponent(LOCAL_ID)}`, {
    method: 'POST', headers: { authorization: auth, 'content-type': 'application/json' }, body: '{}'
  });
  assert.equal(markAgain.status, 200);
  assert.equal((await markAgain.json()).read, true);
  assert.equal(isBookRead(USERNAME, LOCAL_ID), true);
  // Marking read clears the history entry (existing toggleReadBook behaviour); reopen it for the DELETE check.
  const reopen = await fetch(`${baseUrl}/api/reading-history/${encodeURIComponent(LOCAL_ID)}`, {
    method: 'POST', headers: { authorization: auth, 'content-type': 'application/json' },
    body: JSON.stringify({ lastOpenedAt: openedAt, openCount: 2 })
  });
  assert.equal(reopen.status, 200);

  const del = await fetch(`${baseUrl}/api/reading-history/${encodeURIComponent(LOCAL_ID)}`, {
    method: 'DELETE', headers: { authorization: auth }
  });
  assert.equal(del.status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM reading_history WHERE username = ? AND book_id = ?').get(USERNAME, LOCAL_ID).c, 0);
});
