import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import {
  initDb, db, createUser, createShelf, addBookToShelf,
  getUserShelves, getSharedShelves, setShelfShared
} from '../src/db.js';
import { registerUserApiRoutes } from '../src/routes/user-api.js';
import { registerLibraryRoutes } from '../src/routes/library.js';
import * as templates from '../src/templates.js';

function startTestServer(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => server.close(r))
      });
    });
  });
}

test('shared shelves: owner toggles visibility, other users get read-only access and cannot mutate', async (t) => {
  initDb();
  for (const name of ['alice_sh', 'bob_sh']) {
    if (!db.prepare('SELECT 1 FROM users WHERE username = ?').get(name)) {
      createUser({ username: name, password: 'Password1!', role: 'user' });
    }
  }
  db.exec('DELETE FROM shelves WHERE username IN (\'alice_sh\', \'bob_sh\')');
  db.prepare(`
    INSERT OR REPLACE INTO sources (id, name, type, path, enabled)
    VALUES (991, 'shared-test-src', 'folder', '/tmp/shared-test-src', 1)
  `).run();
  db.prepare(`
    INSERT OR REPLACE INTO books (id, title, authors, genres, ext, lang, archive_name, file_name, deleted, source_id)
    VALUES ('sh-book-1', 'Family Favorite', 'Author One', 'sf', 'fb2', 'en', '', 'book.fb2', 0, 991)
  `).run();

  const shelfId = Number(createShelf('alice_sh', 'Family Picks', 'Great sci-fi'));
  addBookToShelf(shelfId, 'sh-book-1');

  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  app.use((req, res, next) => {
    const u = String(req.headers['x-test-user'] || 'alice_sh');
    req.user = { username: u, role: 'user' };
    req.csrfToken = 'csrf-tok';
    next();
  });
  registerUserApiRoutes(app, {
    baseUrl: () => 'http://127.0.0.1',
    getCachedStats: () => ({ totalBooks: 1 })
  });
  registerLibraryRoutes(app, {
    getCachedStats: () => ({ totalBooks: 1 }),
    templates
  });

  const srv = await startTestServer(app);
  t.after(() => srv.close());

  const as = (user, url, opts = {}) => fetch(`${srv.baseUrl}${url}`, {
    ...opts,
    headers: { 'x-test-user': user, ...(opts.headers || {}) }
  });

  // Private by default: Bob cannot see or read it
  assert.equal(getSharedShelves('bob_sh').length, 0);
  assert.equal((await as('bob_sh', `/api/shelves/${shelfId}/books`)).status, 404);
  assert.equal((await as('bob_sh', `/shelves/${shelfId}`)).status, 404);

  // Alice shares the shelf via API
  const shareRes = await as('alice_sh', `/api/shelves/${shelfId}/shared`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ on: true })
  });
  assert.equal(shareRes.status, 200);
  assert.deepEqual(await shareRes.json(), { ok: true, isShared: 1 });
  assert.equal(getUserShelves('alice_sh').find((s) => s.id === shelfId)?.isShared, 1);

  // Bob sees it in /api/shelves/shared and can read its books
  const sharedListRes = await as('bob_sh', '/api/shelves/shared');
  assert.equal(sharedListRes.status, 200);
  const sharedList = await sharedListRes.json();
  assert.equal(sharedList.length, 1);
  assert.equal(sharedList[0].id, shelfId);
  assert.equal(sharedList[0].owner, 'alice_sh');
  assert.equal(sharedList[0].bookCount, 1);

  // Alice's own /api/shelves/shared excludes her own shelf
  const aliceShared = await (await as('alice_sh', '/api/shelves/shared')).json();
  assert.equal(aliceShared.some((s) => s.id === shelfId), false);

  const bobBooksRes = await as('bob_sh', `/api/shelves/${shelfId}/books`);
  assert.equal(bobBooksRes.status, 200);
  const bobBooks = await bobBooksRes.json();
  assert.equal(bobBooks.length, 1);
  assert.equal(bobBooks[0].id, 'sh-book-1');

  // Web UI: Bob sees Shared Shelves section on /shelves and read-only view on /shelves/:id
  const bobShelvesHtml = await (await as('bob_sh', '/shelves')).text();
  assert.match(bobShelvesHtml, /Family Picks/);
  assert.match(bobShelvesHtml, /alice_sh/);

  const bobDetailHtml = await (await as('bob_sh', `/shelves/${shelfId}`)).text();
  assert.match(bobDetailHtml, /Family Picks/);
  assert.match(bobDetailHtml, /alice_sh/);
  assert.doesNotMatch(bobDetailHtml, /data-shelf-remove-book/);

  // Web UI: Alice sees the remove-book action and share toggle on her own shelf
  const aliceDetailHtml = await (await as('alice_sh', `/shelves/${shelfId}`)).text();
  assert.match(aliceDetailHtml, /data-shelf-remove-book/);
  assert.match(aliceDetailHtml, new RegExp(`/shelves/${shelfId}/shared`));

  // Bob CANNOT mutate Alice's shared shelf
  assert.equal((await as('bob_sh', `/api/shelves/${shelfId}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Hijacked' })
  })).status, 404);
  assert.equal((await as('bob_sh', `/api/shelves/${shelfId}`, { method: 'DELETE' })).status, 404);
  assert.equal((await as('bob_sh', `/api/shelves/${shelfId}/shared`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ on: false })
  })).status, 404);
  assert.equal((await as('bob_sh', `/api/shelves/${shelfId}/books`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ bookId: 'sh-book-1' })
  })).status, 404);

  // Alice unshares via web form -> Bob loses access again
  const unshareWeb = await as('alice_sh', `/shelves/${shelfId}/shared`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'on=0&next=/shelves',
    redirect: 'manual'
  });
  assert.equal(unshareWeb.status, 303);
  assert.equal(setShelfShared(shelfId, 'bob_sh', true), 0);
  assert.equal((await as('bob_sh', `/api/shelves/${shelfId}/books`)).status, 404);
});
