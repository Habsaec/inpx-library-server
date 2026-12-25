/**
 * Smoke test of the OPDS routes on the isolated test DB: every feed answers 200 with well-formed output (v1 = XML
 * without stray `&`, v2 = JSON), including the feeds added later (Новинки, Подборки, Читаю / Прочитано / Мои оценки).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import { initDb, db, setSetting, createShelf, addBookToShelf, unsuppressBook, adjustCatalogCountsForBook } from '../src/db.js';
import { toggleFavoriteAuthor, toggleFavoriteSeries, getAlphaIndex, invalidateDuplicatesCache, softDeleteBook } from '../src/inpx.js';
import { createSmartShelf } from '../src/smart-shelves.js';
import { registerOpdsRoutes } from '../src/routes/opds.js';
import { registerOpdsV2Routes } from '../src/routes/opds-v2.js';
import { registerDownloadRoutes } from '../src/routes/download.js';
import { stopQueryWorker } from '../src/services/query-pool.js';

function insertBook(id, title, authors, series = '') {
  db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search,
      genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
      ext, date, lang, keywords, lib_rate, source_id
    ) VALUES (?, ?, ?, 'sf', ?, '1', ?, '', '', 1, ?, '', '', '', '', ?, '', 1000, ?, 0, 'fb2', '2026-11-01', 'ru', '', 0, 1)
  `).run(id, title, authors, series, title.toLowerCase(), title.toLowerCase(), id.replace(':', '-'), id);
}

test('OPDS v1 / v2 feeds answer 200 with well-formed output', async (t) => {
  initDb();
  const booksDir = path.join(process.env.DATA_DIR, 'books');
  await fs.mkdir(booksDir);
  await fs.writeFile(path.join(booksDir, 's1-1.fb2'), `<?xml version="1.0" encoding="UTF-8"?>
    <FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">
      <description><title-info><book-title>Первая &amp; книга</book-title>
        <annotation><p>Описание тестовой книги</p></annotation>
      </title-info></description>
      <body><section><p>Текст тестовой книги</p></section></body>
    </FictionBook>`);
  for (const table of ['book_series', 'book_authors', 'books', 'authors', 'series_catalog']) db.exec(`DELETE FROM ${table}`);
  db.exec('DELETE FROM sources WHERE id = 1');
  db.prepare(`INSERT INTO sources (id, name, type, path, enabled) VALUES (1, 'src', 'folder', ?, 1)`).run(booksDir);
  db.prepare(`INSERT INTO authors (name, display_name, sort_name, search_name, book_count) VALUES ('автор,имя', 'Автор Имя', 'автор имя', 'автор имя', 2)`).run();
  db.prepare(`INSERT INTO series_catalog (name, display_name, sort_name, search_name, book_count) VALUES ('серия', 'Серия', 'серия', 'серия', 1)`).run();
  insertBook('s1:1', 'Первая & книга', 'Автор,Имя', 'Серия');
  insertBook('s1:2', 'Вторая', 'Автор,Имя');
  const aid = db.prepare('SELECT id FROM authors').get().id;
  const sid = db.prepare('SELECT id FROM series_catalog').get().id;
  db.prepare('INSERT INTO book_authors (book_id, author_id) VALUES (?, ?), (?, ?)').run('s1:1', aid, 's1:2', aid);
  db.prepare('INSERT INTO book_series (book_id, series_id, series_no) VALUES (?, ?, ?)').run('s1:1', sid, '1');

  /* Regression: a NULL/empty search_name row used to turn the Authors navigation into a 500 —
     SUBSTR() returns NULL, and the Cyrillic-first prefix sorter called .charAt(0) on it. The extra
     filler authors keep the prefix count above the short-list fallback, so the sorting branch runs. */
  db.prepare(`INSERT INTO authors (name, display_name, sort_name, search_name, book_count)
    VALUES ('null-author', 'Null Author', NULL, NULL, 1)`).run();
  db.prepare(`INSERT INTO authors (name, display_name, sort_name, search_name, book_count)
    VALUES ('empty-author', 'Empty Author', '', '', 1)`).run();
  const insertFillerAuthor = db.prepare(`INSERT INTO authors (name, display_name, sort_name, search_name, book_count)
    VALUES (?, ?, ?, ?, 1)`);
  for (let i = 0; i < 60; i += 1) insertFillerAuthor.run(`filler,${i}`, `Filler ${i}`, `filler ${i}`, `filler ${i}`);

  const app = express();
  registerOpdsRoutes(app, { baseUrl: () => 'http://x' });
  registerOpdsV2Routes(app, { baseUrl: () => 'http://x' });
  registerDownloadRoutes(app);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => { server.close(); stopQueryWorker(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const auth = { Authorization: `Basic ${Buffer.from('admin:admin').toString('base64')}` };

  const v1 = [
    '/opds', '/opds/new', '/opds/new?sort=title', '/opds/new?lang=ru', '/opds/collections', '/opds/user',
    '/opds/user/continue', '/opds/user/read', '/opds/user/rated', '/opds/user/shelves', '/opds/user/favorite-series',
    '/opds/author', '/opds/series', '/opds/title',
    `/opds/author?author=${encodeURIComponent('=Автор,Имя')}`, `/opds/series?series=${encodeURIComponent('=серия')}`,
    '/opds/book?uid=s1:1', '/opds/genre',
  ];
  for (const path of v1) {
    const res = await fetch(base + path, { headers: auth });
    const body = await res.text();
    assert.equal(res.status, 200, `${path} → ${res.status} ${body.slice(0, 200)}`);
    assert.match(body, /^<\?xml/, path);
    assert.doesNotMatch(body, /&(?!amp;|lt;|gt;|quot;|#)/, `${path}: stray &`);
    if (path === '/opds/book?uid=s1:1') assert.match(body, /Описание тестовой книги/);
  }
  const authorFeed = await (await fetch(base + `/opds/author?author=${encodeURIComponent('=Автор,Имя')}`, { headers: auth })).text();
  assert.match(authorFeed, /Серия/);
  assert.match(authorFeed, /Вторая/);

  /* Root author navigation (both OPDS versions) must skip NULL/empty search_name rows, not crash. */
  const rootAuthors = await fetch(base + '/opds/author', { headers: auth });
  const rootAuthorsBody = await rootAuthors.text();
  assert.equal(rootAuthors.status, 200, `/opds/author root -> ${rootAuthors.status} ${rootAuthorsBody.slice(0, 200)}`);
  assert.match(rootAuthorsBody, /^<\?xml/, '/opds/author root is XML');
  assert.doesNotMatch(rootAuthorsBody, /null-author|empty-author/i, 'NULL/empty search_name rows are not listed');
  const rootAuthorsV2 = await fetch(base + '/opds/v2/authors', { headers: auth });
  const rootAuthorsV2Body = await rootAuthorsV2.text();
  assert.equal(rootAuthorsV2.status, 200, `/opds/v2/authors root -> ${rootAuthorsV2.status} ${rootAuthorsV2Body.slice(0, 200)}`);
  assert.doesNotThrow(() => JSON.parse(rootAuthorsV2Body), '/opds/v2/authors root is JSON');

  const shelfId = createShelf('admin', 'OPDS Полка');
  addBookToShelf(shelfId, 's1:1');
  const smartShelfId = createSmartShelf('admin', 'OPDS Умная', { lang: 'ru' });
  toggleFavoriteAuthor('admin', 'автор,имя');
  toggleFavoriteSeries('admin', 'серия');

  const v1Extra = [
    '/opds/root',
    '/opds/opensearch',
    '/opds/user/bookmarks',
    `/opds/user/shelves/${shelfId}`,
    '/opds/user/smart-shelves',
    `/opds/user/smart-shelves/${smartShelfId}`,
    '/opds/user/favorite-authors',
    `/opds/search?q=${encodeURIComponent('Первая')}`,
    `/opds/search?q=${encodeURIComponent('Автор')}&type=authors`,
    `/opds/search?q=${encodeURIComponent('Серия')}&type=series`,
    `/opds/author?author=${encodeURIComponent('а')}`,
    `/opds/author?author=${encodeURIComponent('=Автор,Имя')}&series=${encodeURIComponent('серия')}`,
    `/opds/title?title=${encodeURIComponent('п')}`,
    '/opds/genre?genre=sf'
  ];
  for (const path of v1Extra) {
    const res = await fetch(base + path, { headers: auth });
    const body = await res.text();
    assert.equal(res.status, 200, `${path} → ${res.status} ${body.slice(0, 200)}`);
    assert.match(body, /^<\?xml/, path);
    assert.doesNotMatch(body, /&(?!amp;|lt;|gt;|quot;|#)/, `${path}: stray &`);
  }
  assert.equal((await fetch(base + '/opds/collections/no-such-collection', { headers: auth })).status, 404);
  assert.equal((await fetch(base + '/opds/user/shelves/999999', { headers: auth })).status, 404);
  assert.equal((await fetch(base + '/opds/user/smart-shelves/999999', { headers: auth })).status, 404);
  assert.equal((await fetch(base + '/opds/book?uid=s1:999', { headers: auth })).status, 404);

  const v2 = [
    '/opds/v2',
    '/opds/v2/new',
    '/opds/v2/new?sort=title&lang=ru',
    '/opds/v2/collections',
    '/opds/v2/user',
    '/opds/v2/user/continue',
    '/opds/v2/user/read',
    '/opds/v2/user/rated',
    '/opds/v2/user/bookmarks',
    '/opds/v2/user/shelves',
    `/opds/v2/user/shelves/${shelfId}`,
    '/opds/v2/user/smart-shelves',
    `/opds/v2/user/smart-shelves/${smartShelfId}`,
    '/opds/v2/user/favorite-authors',
    '/opds/v2/user/favorite-series',
    '/opds/v2/authors',
    `/opds/v2/authors?prefix=${encodeURIComponent('а')}`,
    `/opds/v2/authors?author=${encodeURIComponent('=Автор,Имя')}`,
    '/opds/v2/series',
    `/opds/v2/series?prefix=${encodeURIComponent('=серия')}`,
    '/opds/v2/titles',
    `/opds/v2/titles?prefix=${encodeURIComponent('п')}`,
    '/opds/v2/genres',
    '/opds/v2/genres?genre=sf',
    `/opds/v2/search?q=${encodeURIComponent('Первая')}`,
    '/opds/v2/search',
    '/opds/v2/book/s1:1'
  ];
  for (const path of v2) {
    const res = await fetch(base + path, { headers: auth });
    const body = await res.text();
    assert.equal(res.status, 200, `${path} → ${res.status} ${body.slice(0, 200)}`);
    assert.doesNotThrow(() => JSON.parse(body), path);
  }
  assert.equal((await fetch(base + '/opds/v2/book/s1:999', { headers: auth })).status, 404);
  assert.equal((await fetch(base + '/opds/v2/user/shelves/999999', { headers: auth })).status, 404);
  assert.equal((await fetch(base + '/opds/v2/user/smart-shelves/999999', { headers: auth })).status, 404);
  assert.equal((await fetch(base + '/opds/v2/collections/no-such-collection', { headers: auth })).status, 404);
  // Caching: an unchanged feed revalidates with 304 (Express weak ETag on res.send), no body sent again
  const first = await fetch(base + '/opds/collections', { headers: auth });
  const etag = first.headers.get('etag');
  assert.ok(etag, 'feed has an ETag');
  // node:http, not fetch: fetch adds Cache-Control: no-cache to a conditional request, which (rightly) disables 304
  const status = await new Promise((resolve, reject) => {
    http.get(base + '/opds/collections', { headers: { ...auth, 'If-None-Match': etag } }, (r) => { r.resume(); resolve(r.statusCode); }).on('error', reject);
  });
  assert.equal(status, 304);

  const unauthorized = await fetch(base + '/opds/new');
  assert.equal(unauthorized.status, 401);

  // Anonymous OPDS + samples-only: catalog stays browseable, downloads challenge with 401 Basic auth.
  setSetting('allow_anonymous_opds', '1');
  setSetting('anonymous_samples_only', '1');
  try {
    const anonV1 = await fetch(base + '/opds/new');
    assert.equal(anonV1.status, 200);
    assert.match(await anonV1.text(), /\/download\/s1%3A1\?opds=1/);
    const anonV2 = await fetch(base + '/opds/v2/new');
    assert.equal(anonV2.status, 200);
    assert.match(await anonV2.text(), /\/download\/s1%3A1\?opds=1/);
    const anonDl = await fetch(base + '/download/s1:1?opds=1&format=fb2', { redirect: 'manual' });
    assert.equal(anonDl.status, 401);
    assert.match(anonDl.headers.get('www-authenticate') || '', /^Basic /i);
    assert.equal(anonDl.headers.get('content-disposition'), null);
    const authedDl = await fetch(base + '/download/s1:1?opds=1&format=fb2', { headers: auth });
    assert.equal(authedDl.status, 200);
    assert.match(authedDl.headers.get('cache-control') || '', /no-store/);
  } finally {
    setSetting('allow_anonymous_opds', '0');
    setSetting('anonymous_samples_only', '0');
  }

  const checkVisibility = async (visible) => {
    for (const route of ['/opds/title', '/opds/v2/titles']) {
      const response = await fetch(base + route, { headers: auth });
      assert.equal(response.status, 200);
      const body = await response.text();
      assert.ok(body.includes('Вторая'), route);
      assert.equal(body.includes('Первая'), visible, route);
    }
    assert.equal((await getAlphaIndex('series')).total, Number(visible));
  };
  await checkVisibility(true);
  assert.equal(softDeleteBook('s1:1'), 1);
  invalidateDuplicatesCache();
  await checkVisibility(false);
  assert.equal(unsuppressBook('s1:1'), 1);
  adjustCatalogCountsForBook('s1:1', 1);
  invalidateDuplicatesCache();
  await checkVisibility(true);
});
