import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { initDb, db, createUser } from '../src/db.js';
import { isBookRead } from '../src/inpx.js';
import { registerUserApiRoutes } from '../src/routes/user-api.js';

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
