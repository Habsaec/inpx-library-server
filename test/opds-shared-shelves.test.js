import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {
  initDb, db, createUser, createShelf, addBookToShelf, setShelfShared
} from '../src/db.js';
import { registerOpdsRoutes } from '../src/routes/opds.js';
import { registerOpdsV2Routes } from '../src/routes/opds-v2.js';

test('OPDS 1 and 2 list shared shelves and serve their books read-only to another user', async (t) => {
  initDb();
  for (const name of ['opds_alice', 'opds_bob']) {
    if (!db.prepare('SELECT 1 FROM users WHERE username = ?').get(name)) {
      createUser({ username: name, password: 'Password1!', role: 'user' });
    }
  }
  db.prepare(`INSERT OR REPLACE INTO sources (id, name, type, path, enabled)
    VALUES (992, 'opds-shared-src', 'folder', '/tmp/opds-shared-src', 1)`).run();
  db.prepare(`INSERT OR REPLACE INTO books (id, title, authors, genres, ext, lang, archive_name, file_name, deleted, source_id)
    VALUES ('opds-shared-book', 'Shared OPDS Book', 'Author One', 'sf', 'fb2', 'en', '', 'opds-shared.fb2', 0, 992)`).run();
  const shelfId = Number(createShelf('opds_alice', 'Shared Picks', 'Great sci-fi'));
  addBookToShelf(shelfId, 'opds-shared-book');
  setShelfShared(shelfId, 'opds_alice', true);

  const app = express();
  app.use((req, _res, next) => {
    req.user = { username: String(req.headers['x-test-user'] || 'opds_bob'), role: 'user' };
    next();
  });
  registerOpdsRoutes(app, { baseUrl: () => 'http://example' });
  registerOpdsV2Routes(app, { baseUrl: () => 'http://example' });
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const asBob = (url) => fetch(`${base}${url}`, { headers: { 'x-test-user': 'opds_bob' } });

  const v1List = await asBob('/opds/user/shelves');
  assert.equal(v1List.status, 200);
  const v1ListHtml = await v1List.text();
  assert.ok(v1ListHtml.includes('Shared Picks'), 'OPDS 1 shelf navigation lists the shared shelf');
  assert.ok(v1ListHtml.includes('opds_alice'), 'the shared entry names its owner');
  assert.ok(v1ListHtml.includes(`/opds/user/shelves/${shelfId}`));

  const v1Books = await asBob(`/opds/user/shelves/${shelfId}`);
  assert.equal(v1Books.status, 200, 'OPDS 1 resolves a shared shelf for a non-owner');
  assert.ok((await v1Books.text()).includes('Shared OPDS Book'));

  const v2List = await asBob('/opds/v2/user/shelves');
  assert.equal(v2List.status, 200);
  const v2ListText = await v2List.text();
  assert.ok(v2ListText.includes('Shared Picks'), 'OPDS 2 shelf navigation lists the shared shelf');
  assert.ok(v2ListText.includes(`/opds/v2/user/shelves/${shelfId}`));

  const v2Books = await asBob(`/opds/v2/user/shelves/${shelfId}`);
  assert.equal(v2Books.status, 200, 'OPDS 2 resolves a shared shelf for a non-owner');
  assert.ok((await v2Books.text()).includes('Shared OPDS Book'));

  // Unsharing removes it from OPDS again.
  setShelfShared(shelfId, 'opds_alice', false);
  assert.equal((await asBob(`/opds/user/shelves/${shelfId}`)).status, 404);
  assert.equal((await asBob(`/opds/v2/user/shelves/${shelfId}`)).status, 404);
});
