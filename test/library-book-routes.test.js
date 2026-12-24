/**
 * Book-level routes of `src/routes/library.js` (details, publish info, batch details, review,
 * cover, cover thumb, illustrations, author photo / portrait, reader page, raw content, admin edit)
 * against a real FB2 file in a temporary folder source. Rendered with the REAL templates.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import { initDb, db, setSetting } from '../src/db.js';
import { registerLibraryRoutes } from '../src/routes/library.js';
import { coverAlt, renderCover } from '../src/templates/shared/helpers.js';
import * as templates from '../src/templates.js';
import { stopQueryWorker } from '../src/services/query-pool.js';

// 1×1 transparent PNG
const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

const FB2 = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink">
  <description>
    <title-info>
      <genre>sf</genre>
      <author><first-name>Route</first-name><last-name>Tester</last-name></author>
      <book-title>Route Book</book-title>
      <annotation><p>An annotation for the route test.</p></annotation>
      <coverpage><image l:href="#cover.png"/></coverpage>
      <lang>en</lang>
    </title-info>
    <publish-info><publisher>Test Press</publisher><year>2001</year></publish-info>
  </description>
  <body>
    <section><title><p>Chapter 1</p></title><p>Hello route world.</p><image l:href="#pic.png"/></section>
  </body>
  <binary id="cover.png" content-type="image/png">${PNG_1PX}</binary>
  <binary id="pic.png" content-type="image/png">${PNG_1PX}</binary>
</FictionBook>`;

const SOURCE_ID = 71;
const BOOK_ID = 'route-book-1';

test('book-level library routes work against a real FB2 in a folder source', async (t) => {
  initDb();
  const anthology = { id: BOOK_ID, title: 'A & B', authors: 'Tester,Route,:Other,Writer,:' };
  assert.equal(coverAlt(anthology), 'Tester Route - A & B');
  assert.equal(coverAlt({ title: 'Title' }), 'Title');
  assert.match(renderCover(anthology), /alt="Tester Route - A &amp; B"/);
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'library-book-routes-'));
  fs.writeFileSync(path.join(folder, 'route-book.fb2'), FB2, 'utf8');
  db.prepare('DELETE FROM books WHERE id = ?').run(BOOK_ID);
  db.prepare('DELETE FROM sources WHERE id = ?').run(SOURCE_ID);
  db.prepare(`INSERT INTO sources (id, name, type, path, enabled) VALUES (?, 'route-src', 'folder', ?, 1)`).run(SOURCE_ID, folder);
  db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort, series_sort, series_index,
      title_search, authors_search, series_search, genres_search, keywords_search,
      file_name, archive_name, size, lib_id, deleted, ext, date, lang, keywords, lib_rate, source_id
    ) VALUES (?, 'Route Book', 'Tester,Route', 'sf', '', '', 'route book', 'tester route', '', 0,
      'route book', 'tester route', '', 'sf', '', 'route-book', '', ?, 'rb1', 0, 'fb2', '2026-11-01', 'en', '', 0, ?)
  `).run(BOOK_ID, Buffer.byteLength(FB2), SOURCE_ID);
  const scopedBookId = `${SOURCE_ID}:legacy\u0000main.inp\u0000book\u0000fb2`;
  const legacyScopedId = `${SOURCE_ID}:legacy\uFFFDmain.inp\uFFFDbook\uFFFDfb2`;
  db.prepare('DELETE FROM books WHERE id = ?').run(scopedBookId);
  db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort, series_sort, series_index,
      title_search, authors_search, series_search, genres_search, keywords_search,
      file_name, archive_name, size, lib_id, deleted, ext, date, lang, keywords, lib_rate, source_id
    ) VALUES (?, 'Route Book Legacy', 'Tester,Route', 'sf', '', '', 'route book legacy', 'tester route', '', 0,
      'route book legacy', 'tester route', '', 'sf', '', 'route-book', '', ?, 'rb-legacy', 0, 'fb2', '2026-11-01', 'en', '', 0, ?)
  `).run(scopedBookId, Buffer.byteLength(FB2), SOURCE_ID);

  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  let guest = true;
  app.use((req, _res, next) => { req.user = guest ? null : { username: 'admin', role: 'admin' }; req.csrfToken = 'csrf'; next(); });
  registerLibraryRoutes(app, {
    getCachedStats: () => ({ totalBooks: 1, totalAuthors: 1, totalSeries: 0, totalGenres: 1, totalLanguages: 1 }),
    templates: Object.fromEntries([
      'renderHome', 'renderCatalog', 'renderLibraryView', 'renderBrowsePage', 'renderFacetBooks',
      'renderAuthorFacetPage', 'renderAuthorOutsideSeriesPage', 'renderBook', 'renderFavorites',
      'renderShelves', 'renderShelfDetail', 'renderReader', 'renderMyLibrary',
      'renderReaderBookmarksPage', 'renderReaderNotesPage'
    ].map((name) => [name, templates[name]]))
  });
  // Errors forwarded with next(err) must not hang the request.
  app.use((err, _req, res, _next) => res.status(500).send(String(err?.message || err)));
  const server = await new Promise((resolve) => {
    const listener = http.createServer(app).listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => {
    server.close();
    stopQueryWorker();
    db.prepare('DELETE FROM books WHERE id = ?').run(BOOK_ID);
    db.prepare('DELETE FROM books WHERE id = ?').run(scopedBookId);
    db.prepare('DELETE FROM sources WHERE id = ?').run(SOURCE_ID);
    fs.rmSync(folder, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const id = encodeURIComponent(BOOK_ID);

  const guestPage = () => fetch(base + '/book/' + id).then(r => r.text());
  const openReader = () => fetch(base + '/read/' + id, { redirect: 'manual' });
  setSetting('allow_anonymous_browse', '1');
  assert.ok((await guestPage()).includes('href="/read/' + id + '"'), 'legacy guest reading');
  assert.equal((await openReader()).status, 200);
  setSetting('allow_anonymous_read', '0');
  const preview = await guestPage();
  assert.match(preview, /alt="Tester Route - Route Book"/);
  assert.match(preview, /An annotation for the route test/);
  assert.match(preview, /data-read-allowed="0"/);
  assert.doesNotMatch(preview, /href="\/read\//);
  const denied = await openReader();
  assert.equal(denied.status, 302);
  assert.equal(denied.headers.get('location'), '/login');
  for (const suffix of ['', '/book.fb2']) {
    const response = await fetch(base + '/api/books/' + id + '/content' + suffix);
    assert.equal(response.status, 401);
    assert.equal((await response.json()).code, 'UNAUTHORIZED');
  }
  setSetting('allow_anonymous_read', '1');
  assert.match(await guestPage(), /data-read-allowed="1"/);
  assert.equal((await fetch(base + '/api/books/' + id + '/content')).status, 200);
  setSetting('allow_anonymous_browse', '0');
  assert.equal((await openReader()).status, 302);
  setSetting('allow_anonymous_read', '0');
  guest = false;

  // Book page and reader page render with the real templates
  for (const page of [`/book/${id}`, `/read/${id}`]) {
    const res = await fetch(base + page, { redirect: 'manual' });
    const body = await res.text();
    assert.equal(res.status, 200, `${page} -> ${res.status} ${body.slice(0, 300)}`);
    assert.doesNotMatch(body, /Cannot read propert|is not a function|SQLITE_/i, `${page}: leaked internals`);
  }

  // Details parse the real FB2 (annotation)
  const details = await fetch(`${base}/api/books/${id}/details`);
  assert.equal(details.status, 200);
  const detailsBody = await details.json();
  assert.equal(typeof detailsBody, 'object');

  const publish = await fetch(`${base}/api/books/${id}/publish-info`);
  assert.equal(publish.status, 200);

  const batch = await fetch(`${base}/api/books/details-batch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids: [BOOK_ID, 'missing-book-id'] })
  });
  assert.equal(batch.status, 200);
  const batchLegacy = await fetch(`${base}/api/books/details-batch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids: [legacyScopedId] })
  });
  assert.equal(batchLegacy.status, 200);
  const legacyItems = (await batchLegacy.json()).items;
  assert.match(String(legacyItems[legacyScopedId]?.annotation || ''), /An annotation for the route test/);
  assert.equal(legacyItems[legacyScopedId]?.coverAvailable, true);

  // Raw content streams the original file
  const content = await fetch(`${base}/api/books/${id}/content`);
  assert.equal(content.status, 200);
  assert.match(await content.text(), /Hello route world/);

  // Cover / thumb / illustrations / review / author photo / portrait answer without a server error
  for (const endpoint of [
    `/api/books/${id}/cover`,
    `/api/books/${id}/cover-thumb`,
    `/api/books/${id}/illustrations`,
    `/api/books/${id}/illustration/0`,
    `/api/books/${id}/illustration/999`,
    `/api/books/${id}/review`,
    `/api/books/${id}/author-photo`,
    `/api/authors/portrait?name=${encodeURIComponent('Tester,Route')}`
  ]) {
    const res = await fetch(base + endpoint);
    await res.arrayBuffer();
    assert.ok(res.status < 500, `${endpoint} -> ${res.status}`);
  }

  // Unknown book: 404 everywhere, never 500
  for (const endpoint of ['/book/nope-404', '/api/books/nope-404/details', '/api/books/nope-404/content', '/read/nope-404']) {
    const res = await fetch(base + endpoint, { redirect: 'manual' });
    await res.arrayBuffer();
    assert.ok(res.status === 404 || res.status === 302, `${endpoint} -> ${res.status}`);
  }

  // Admin metadata edit redirects back to the book
  const edit = await fetch(`${base}/book/${id}/edit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ title: 'Route Book Edited' }),
    redirect: 'manual'
  });
  assert.ok(edit.status < 500, `edit -> ${edit.status}`);

  // Personal pages around the book
  const yearRedir = await fetch(`${base}/library/year?year=2026`, { redirect: 'manual' });
  assert.equal(yearRedir.status, 302);
  assert.equal(yearRedir.headers.get('location'), '/profile?year=2026');
  for (const page of ['/library/bookmarks', '/library/notes']) {
    const res = await fetch(base + page, { redirect: 'manual' });
    await res.arrayBuffer();
    assert.equal(res.status, 200, `${page} -> ${res.status}`);
  }
});
