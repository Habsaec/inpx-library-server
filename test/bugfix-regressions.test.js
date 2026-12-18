import test from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import {
  initDb,
  db,
  createUser,
  deleteUser,
  recordUserDownload,
  getUserDownloadedBooks,
  stashUserDataRefsForSource,
  reattachDetachedUserData,
  setPasswordResetSettings,
  isPasswordResetConfigured,
  setSetting,
} from '../src/db.js';
import { resolveConfiguredPublicBaseUrl } from '../src/services/password-reset.js';
import { parseSession } from '../src/services/session.js';
import { parseOidcFlowCookie, safeOidcReturnTo } from '../src/services/oidc.js';
import { getUserHomeLayout, setUserHomeLayout } from '../src/home-layout.js';
import { getRecentArrivals } from '../src/inpx.js';
import { setDiskCachedCoverThumb, getDiskCachedCoverThumb, invalidateCoverThumbCaches } from '../src/services/cover.js';
import { decodeXmlEntities } from '../public/reader-shared/reader-tts.js';
import { attachSessionUser, requireApiAuth } from '../src/middleware/auth.js';
import { clearLoginAttempts, isRateLimited } from '../src/services/rate-limiter.js';

function insertBook(id, title, sourceId, libId) {
  db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search,
      genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
      ext, date, lang, keywords, lib_rate, source_id
    ) VALUES (?, ?, 'автор,тест', 'sf', '', '', ?, '', '', 0, ?, '', '', '', '', ?, 'a.zip', 1000, ?, 0, 'fb2', '2026-11-01', 'ru', '', 4, ?)
  `).run(id, title, title.toLowerCase(), title.toLowerCase(), `${id}.fb2`, libId, sourceId);
}

test('parseSession and parseOidcFlowCookie reject non-string values without throwing', () => {
  for (const bad of [null, undefined, 1, {}, ['.', '.'], true]) {
    assert.equal(parseSession(bad), null);
    assert.equal(parseOidcFlowCookie(bad), null);
  }
});

test('safeOidcReturnTo rejects control characters including ASCII tab', () => {
  assert.equal(safeOidcReturnTo('/\t/evil.com'), '/');
  assert.equal(safeOidcReturnTo('/books\r\nSet-Cookie: a=1'), '/');
  assert.equal(safeOidcReturnTo('/books?q=1'), '/books?q=1');
});

test('setUserHomeLayout(username, "") clears collectionOrder as well as order/hidden/shelfOrder', () => {
  initDb();
  const username = 'home_layout_reset_user';
  try { deleteUser(username); } catch { /* ignore */ }
  createUser({ username, password: 'SecretPass123!' });

  setUserHomeLayout(username, {
    order: ['recent', 'collections'],
    hidden: ['collections'],
    shelfOrder: [1],
    collectionOrder: ['42', '43'],
  });
  assert.deepEqual(getUserHomeLayout(username).collectionOrder, ['42', '43']);

  const reset = setUserHomeLayout(username, '');
  assert.deepEqual(reset.collectionOrder, []);
  assert.deepEqual(getUserHomeLayout(username).collectionOrder, []);

  deleteUser(username);
});

test('getRecentArrivals clamps pageSize before computing offset', () => {
  initDb();
  db.exec('DELETE FROM books');
  db.exec('DELETE FROM sources WHERE id = 91');
  db.prepare(`INSERT INTO sources (id, name, type, path, enabled) VALUES (91, 'recent-src', 'folder', '/', 1)`).run();

  const today = new Date().toISOString().slice(0, 10);
  const stmt = db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search,
      genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
      ext, date, lang, keywords, lib_rate, source_id
    ) VALUES (?, ?, 'author', 'sf', '', '', ?, '', '', 0, ?, '', '', '', '', ?, 'a.zip', 100, ?, 0, 'fb2', ?, 'ru', '', 4, 91)
  `);
  for (let i = 1; i <= 105; i++) {
    const id = `recent-${i}`;
    stmt.run(id, `Book ${i}`, `book ${i}`, `book ${i}`, `${id}.fb2`, id, today);
  }

  const page2 = getRecentArrivals({ page: 2, pageSize: 500 });
  assert.equal(page2.total, 105);
  assert.equal(page2.items.length, 5);

  const badSize = getRecentArrivals({ page: 2, pageSize: 'not-a-number' });
  assert.equal(badSize.total, 105);
  assert.equal(badSize.items.length, 24);
});

test('getDiskCachedCoverThumb detects stored JPEG MIME instead of hardcoding image/webp', async () => {
  const bookId = 'disk-thumb-jpeg-test';
  invalidateCoverThumbCaches(bookId);
  const jpegBytes = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46]);
  setDiskCachedCoverThumb(bookId, 'image/jpeg', jpegBytes);
  // setDiskCachedCoverThumb writes asynchronously (fire-and-forget); a fixed 50 ms sleep
  // was flaky under coverage/IO load. Poll until the write is visible instead.
  let hit = null;
  const deadline = Date.now() + 3000;
  while (!hit && Date.now() < deadline) {
    hit = await getDiskCachedCoverThumb(bookId);
    if (!hit) await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(hit);
  assert.equal(hit.contentType, 'image/jpeg');
  invalidateCoverThumbCaches(bookId);
});

test('decodeXmlEntities handles out-of-range numeric entities without throwing', () => {
  assert.equal(decodeXmlEntities('A &#9999999; &#x110000; &#65; B'), 'A &#9999999; &#x110000; A B');
});

test('failed Basic Auth is evaluated and counted once per request across attachSessionUser and requireApiAuth', () => {
  initDb();
  const ip = '10.99.88.77';
  const makeReq = () => ({
    ip,
    headers: { authorization: `Basic ${Buffer.from('no_such_user:wrong').toString('base64')}` },
    cookies: {},
    socket: { remoteAddress: ip },
    get: () => '',
  });
  const makeRes = () => ({
    statusCode: 200,
    headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    json() { return this; },
    send() { return this; },
  });

  clearLoginAttempts(makeReq());
  const maxAttempts = config.loginMaxAttempts;
  // With double counting, maxAttempts - 1 requests would already exceed the limit.
  for (let i = 0; i < maxAttempts - 1; i++) {
    const req = makeReq();
    attachSessionUser(req, makeRes(), () => {});
    requireApiAuth(req, makeRes(), () => {});
  }
  assert.equal(isRateLimited(makeReq()), false);

  const lastReq = makeReq();
  attachSessionUser(lastReq, makeRes(), () => {});
  requireApiAuth(lastReq, makeRes(), () => {});
  assert.equal(isRateLimited(makeReq()), true);
  clearLoginAttempts(makeReq());
});

test('user_downloads survives source delete stash and reattachDetachedUserData', () => {
  initDb();
  db.exec('DELETE FROM user_downloads');
  db.exec('DELETE FROM books');
  db.exec('DELETE FROM sources WHERE id IN (92, 93)');
  db.prepare(`INSERT INTO sources (id, name, type, path, enabled) VALUES (92, 'dl-src-1', 'folder', '/dl-src-1', 1)`).run();

  const username = 'dl_reattach_user';
  try { deleteUser(username); } catch { /* ignore */ }
  createUser({ username, password: 'SecretPass123!' });

  insertBook('dl-old-1', 'Книга для переноса', 92, 'lib-92-1');
  recordUserDownload(username, 'dl-old-1');
  assert.equal(getUserDownloadedBooks(username, 10).length, 1);

  stashUserDataRefsForSource(92);
  db.pragma('foreign_keys = OFF');
  try {
    db.prepare('DELETE FROM books WHERE source_id = ?').run(92);
  } finally {
    db.pragma('foreign_keys = ON');
  }
  db.prepare('DELETE FROM sources WHERE id = ?').run(92);
  assert.equal(getUserDownloadedBooks(username, 10).length, 0);

  db.prepare(`INSERT INTO sources (id, name, type, path, enabled) VALUES (93, 'dl-src-2', 'folder', '/dl-src-2', 1)`).run();
  insertBook('dl-new-1', 'Книга для переноса', 93, 'lib-92-1');
  db.prepare(`UPDATE books SET file_name = 'dl-old-1.fb2' WHERE id = 'dl-new-1'`).run();
  reattachDetachedUserData(93);

  const restored = getUserDownloadedBooks(username, 10);
  assert.equal(restored.length, 1);
  assert.equal(restored[0].id, 'dl-new-1');

  deleteUser(username);
});

test('isPasswordResetConfigured and resolveConfiguredPublicBaseUrl require explicit public_base_url', () => {
  initDb();
  const prevPubEnv = config.publicBaseUrl;
  config.publicBaseUrl = '';
  setSetting('smtp_host', 'smtp.example.com');
  setPasswordResetSettings({ enabled: true, publicBaseUrl: '' });
  try {
    assert.equal(resolveConfiguredPublicBaseUrl(), '');
    assert.equal(isPasswordResetConfigured(), false);

    setPasswordResetSettings({ enabled: true, publicBaseUrl: 'https://books.example.com/' });
    assert.equal(resolveConfiguredPublicBaseUrl(), 'https://books.example.com');
    assert.equal(isPasswordResetConfigured(), true);
  } finally {
    config.publicBaseUrl = prevPubEnv;
    setPasswordResetSettings({ enabled: false, publicBaseUrl: '' });
    setSetting('smtp_host', '');
  }
});
