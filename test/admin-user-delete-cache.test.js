import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { initDb, db, createUser, deleteUser, getReadBookIdSet } from '../src/db.js';
import { getCachedPageData } from '../src/services/cache.js';
import { registerAdminUsersRoutes } from '../src/routes/admin/users.js';
import { stopQueryWorker } from '../src/services/query-pool.js';

const USER = 'deleted-cache-user';
const BOOK = 'deleted-cache-book';
const KEY = `library:read:${USER}:sort:recent:page:1:size:24:langs:`;

before(() => {
  initDb();
  db.prepare('INSERT OR IGNORE INTO books (id, title) VALUES (?, ?)').run(BOOK, 'Deleted cache book');
  createUser({ username: USER, password: 'DeletedCache1!' });
  db.prepare('INSERT OR IGNORE INTO read_books (username, book_id) VALUES (?, ?)').run(USER, BOOK);
});

test('deleting a user drops their read and page caches so a recreated account starts clean', async (t) => {
  assert.equal(getReadBookIdSet(USER).has(BOOK), true, 'warm the read-ids cache');
  assert.equal(getCachedPageData(KEY, () => 'old-read-list'), 'old-read-list', 'warm a username-keyed page cache');

  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use((req, _res, next) => {
    req.user = { username: 'admin', role: 'admin' };
    req.csrfToken = 'test-csrf';
    next();
  });
  registerAdminUsersRoutes(app);
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => { server.close(); stopQueryWorker(); });
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/admin/users/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ username: USER }),
      redirect: 'manual'
    });
    assert.equal(res.status, 302);
    assert.equal(Boolean(db.prepare('SELECT 1 FROM users WHERE username = ?').get(USER)), false, 'user row deleted');

    assert.equal(getReadBookIdSet(USER).size, 0, 'deleted read ids must not be served from _readCache');
    assert.equal(getCachedPageData(KEY, () => 'new-read-list'), 'new-read-list', 'username page cache was dropped');

    createUser({ username: USER, password: 'DeletedCache1!' });
    assert.equal(getReadBookIdSet(USER).size, 0, 'a recreated same-name account starts with an empty read list');
  } finally {
    try { deleteUser(USER); } catch { /* already gone */ }
  }
});
