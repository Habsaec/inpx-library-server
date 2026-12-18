import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { initDb, db, createUser } from '../src/db.js';
import { isBookRead } from '../src/inpx.js';
import { registerUserApiRoutes } from '../src/routes/user-api.js';
import { registerReaderRoutes } from '../src/routes/reader.js';

test('POST/DELETE /api/read/:id toggle the canonical book id for legacy U+FFFD-replacement URLs', async (t) => {
  initDb();
  const username = 'nul_read_user';
  const password = 'NulReadPass1!';
  createUser({ username, password });
  const canonicalId = 'nul\0id';
  db.prepare(`INSERT INTO books (id, title, authors, genres, file_name, archive_name, ext, deleted)
    VALUES (?, 'NUL Book', 'Author', '', 'nul.fb2', '', 'fb2', 0)`).run(canonicalId);
  const app = express();
  app.use(express.json());
  registerUserApiRoutes(app, { batchEmailLocks: new Set() });
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const auth = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
  const url = `${base}/api/read/${encodeURIComponent('nul\uFFFDid')}`;

  const mark = await fetch(url, { method: 'POST', headers: { authorization: auth } });
  assert.equal(mark.status, 200);
  assert.equal((await mark.json()).read, true);
  assert.equal(isBookRead(username, canonicalId), true, 'the mark must be stored under the canonical id from getBookById');
  assert.equal(db.prepare('SELECT book_id FROM read_books WHERE username = ?').get(username).book_id, canonicalId);

  const unmark = await fetch(url, { method: 'DELETE', headers: { authorization: auth } });
  assert.equal(unmark.status, 200);
  assert.equal(isBookRead(username, canonicalId), false);
});

test('legacy U+FFFD reader endpoints store the canonical NUL book id', async (t) => {
  initDb();
  const username = 'nul_reader_endpoint_user';
  const password = 'NulReaderPass1!';
  createUser({ username, password });
  const canonicalId = 'nul\0reader-id';
  db.prepare(`INSERT OR IGNORE INTO books (id, title, authors, genres, file_name, archive_name, ext, deleted)
    VALUES (?, 'NUL Reader Book', 'Author', '', 'nul-reader.fb2', '', 'fb2', 0)`).run(canonicalId);
  const app = express();
  app.use(express.json());
  registerReaderRoutes(app);
  registerUserApiRoutes(app, { batchEmailLocks: new Set() });
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const auth = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
  const legacyUrl = encodeURIComponent('nul\uFFFDreader-id');
  const canonicalUrl = encodeURIComponent('nul\0reader-id');

  const saved = await fetch(`${base}/api/books/${legacyUrl}/position`, {
    method: 'POST', headers: { authorization: auth, 'content-type': 'application/json' },
    body: JSON.stringify({ positionVersion: 4, baseRevision: 0, progress: 100, fraction: 1 }),
  });
  assert.equal(saved.status, 200);
  assert.equal(db.prepare('SELECT book_id FROM reading_positions WHERE username = ?').get(username).book_id, canonicalId);
  assert.equal(db.prepare('SELECT book_id FROM read_books WHERE username = ?').get(username).book_id, canonicalId);
  assert.equal(isBookRead(username, canonicalId), true);

  const fetched = await fetch(`${base}/api/books/${canonicalUrl}/position`, { headers: { authorization: auth } });
  assert.equal(fetched.status, 200);
  assert.equal((await fetched.json()).progress, 100, 'canonical GET finds the saved position');

  const history = await fetch(`${base}/api/reading-history/${legacyUrl}`, {
    method: 'POST', headers: { authorization: auth, 'content-type': 'application/json' },
    body: JSON.stringify({ lastOpenedAt: '2026-03-04T05:06:07Z', openCount: 1 }),
  });
  assert.equal(history.status, 200);
  assert.equal(db.prepare('SELECT book_id FROM reading_history WHERE username = ?').get(username).book_id, canonicalId);

  const bookmark = await fetch(`${base}/api/books/${legacyUrl}/bookmarks`, {
    method: 'POST', headers: { authorization: auth, 'content-type': 'application/json' },
    body: JSON.stringify({ position: 'legacy-pos', title: 'Legacy' }),
  });
  assert.equal(bookmark.status, 200);
  assert.equal(db.prepare('SELECT book_id FROM reader_bookmarks WHERE username = ?').get(username).book_id, canonicalId);
  const list = await fetch(`${base}/api/reader-bookmarks?pageSize=100`, { headers: { authorization: auth } });
  assert.equal(list.status, 200);
  assert.ok((await list.json()).items.some((row) => row.bookId === canonicalId), 'legal id bookmark is in the global list');

  const syncIndex = await fetch(`${base}/api/reader-sync-index?ids=${legacyUrl}`, { headers: { authorization: auth } });
  assert.equal(syncIndex.status, 200);
  const index = await syncIndex.json();
  assert.equal(index.books[0]?.bookId, 'nul\uFFFDreader-id', 'sync-index echoes the requested legacy id');
  assert.ok(index.books[0]?.positionProgress > 0, 'sync-index reads the canonical position row');
});
