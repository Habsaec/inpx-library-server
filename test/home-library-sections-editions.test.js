import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { initDb, db, createUser, setSetting } from '../src/db.js';
import { getLibrarySections } from '../src/inpx.js';
import { registerLibraryRoutes } from '../src/routes/library.js';
import * as templates from '../src/templates.js';
import { stopQueryWorker } from '../src/services/query-pool.js';

const BASE = Date.UTC(2026, 10, 1, 12, 0, 0);
const stamp = (secondsAgo) => new Date(BASE - secondsAgo * 1000).toISOString().slice(0, 19).replace('T', ' ');

function insertBook(id, {
  title,
  titleSort = title.toLowerCase(),
  authors = 'Обычный Автор',
  authorSort = 'обычный автор',
  authorsSearch = 'обычный автор',
  ext = 'fb2',
  lang = 'ru',
  createdAt
}) {
  db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search,
      genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
      ext, date, lang, keywords, lib_rate, source_id, created_at
    ) VALUES (?, ?, ?, '', '', '', ?, ?, '', 0, ?, ?, '', '', '', ?, '', 1, ?, 0, ?, '2025-01-01', ?, '', 0, 1, ?)
  `).run(
    id, title, authors, titleSort, authorSort, titleSort, authorsSearch,
    `${id}.${ext}`, id, ext, lang, createdAt
  );
}

test('home newest pool groups editions and filters languages before LIMIT', async (t) => {
  initDb();
  for (const table of ['book_series', 'book_authors', 'book_genres', 'books', 'authors', 'series_catalog', 'genres_catalog']) {
    db.exec(`DELETE FROM ${table}`);
  }
  db.exec('DELETE FROM sources WHERE id = 1');
  db.prepare(`INSERT INTO sources (id, name, type, path, enabled) VALUES (1, 'src', 'folder', '/', 1)`).run();

  const run = db.transaction(() => {
    // 205 editions of one work: without grouping before LIMIT they fill the
    // 200-row pool and hide every other work after dedupe.
    const work = { title: 'Звёздная работа', titleSort: 'звёздная работа', authors: 'Звёздный Автор', authorSort: 'звёздный автор', authorsSearch: 'звёздный автор' };
    for (let i = 0; i < 205; i += 1) {
      insertBook(`starve-ru-${String(i).padStart(3, '0')}`, { ...work, createdAt: stamp(i) });
    }
    insertBook('starve-en-w', { ...work, lang: 'en', ext: 'epub', createdAt: stamp(1000) });
    for (let i = 1; i <= 25; i += 1) {
      const num = String(i).padStart(2, '0');
      insertBook(`other-ru-${num}`, {
        title: `Прочая книга ${num}`, titleSort: `прочая книга ${num}`,
        authors: 'Прочий Автор', authorSort: `прочий автор ${num}`, authorsSearch: `прочий автор ${num}`,
        lang: 'ru', createdAt: stamp(300 + i)
      });
      insertBook(`other-en-${num}`, {
        title: `Other book ${num}`, titleSort: `other book ${num}`,
        authors: 'Other Author', authorSort: `other author ${num}`, authorsSearch: `other author ${num}`,
        lang: 'en', createdAt: stamp(400 + i)
      });
    }
  });
  run();

  const all = getLibrarySections();
  assert.equal(all.newest.length, 51, 'one representative per work before LIMIT');
  assert.equal(new Set(all.newest.map((book) => book.workKey)).size, 51);
  assert.equal(all.newest[0].id, 'starve-ru-000', 'the newest representative of the repeated work is first');
  assert.ok(all.newest.some((book) => book.id === 'other-ru-01'));
  assert.ok(all.newest.some((book) => book.id === 'other-en-01'));
  assert.ok(!all.newest.some((book) => book.id.startsWith('starve-ru-00') && book.id !== 'starve-ru-000'),
    'only one edition of the repeated work is kept');

  const en = getLibrarySections({ langs: ['en'] });
  assert.equal(en.newest.length, 26);
  assert.ok(en.newest.every((book) => book.lang === 'en'));
  assert.equal(en.newest[0].id, 'other-en-01', 'newest ordering by created_at/id is kept');
  assert.equal(en.newest[en.newest.length - 1].id, 'starve-en-w');
  assert.ok(!en.newest.some((book) => book.id.startsWith('starve-ru-')));

  setSetting('home_newest_count', '200');
  createUser({ username: 'home-en', password: 'Password123!' });
  db.exec("UPDATE users SET content_langs = 'en' WHERE username = 'home-en'");
  db.exec("UPDATE users SET content_langs = '' WHERE username = 'admin'");

  let currentUser = { username: 'admin', role: 'admin' };
  const app = express();
  app.use((req, res, next) => {
    req.user = currentUser;
    req.csrfToken = 'test-csrf';
    next();
  });
  registerLibraryRoutes(app, {
    getCachedStats: () => ({ totalBooks: 256, totalAuthors: 52, totalSeries: 0, totalGenres: 0, totalLanguages: 2 }),
    templates: Object.fromEntries([
      'renderHome', 'renderCatalog', 'renderLibraryView', 'renderBrowsePage', 'renderFacetBooks',
      'renderAuthorFacetPage', 'renderAuthorOutsideSeriesPage', 'renderBook', 'renderFavorites',
      'renderShelves', 'renderShelfDetail', 'renderReader', 'renderMyLibrary',
      'renderReaderBookmarksPage', 'renderReaderNotesPage'
    ].map((name) => [name, templates[name]]))
  });
  const server = await new Promise((resolve) => {
    const listener = http.createServer(app).listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => { server.close(); stopQueryWorker(); });
  const base = `http://127.0.0.1:${server.address().port}`;

  const adminHomeRes = await fetch(`${base}/`);
  const adminHome = await adminHomeRes.text();
  assert.equal(adminHomeRes.status, 200, adminHome.slice(0, 500));
  assert.ok(adminHome.includes('/book/other-ru-01'), 'other works are not starved by duplicate editions');
  assert.ok(adminHome.includes('/book/other-en-01'));
  const starveLinks = [...new Set(adminHome.match(/\/book\/starve-(?:ru-\d+|en-w)/g) || [])];
  assert.equal(starveLinks.length, 1, 'home shows one representative of the repeated work, not duplicate editions');

  currentUser = { username: 'home-en', role: 'user' };
  const enHome = await (await fetch(`${base}/`)).text();
  assert.ok(enHome.includes('/book/starve-en-w'), 'the en edition is the work representative for an en-only profile');
  assert.ok(enHome.includes('/book/other-en-01'));
  assert.ok(!enHome.includes('/book/starve-ru-000'), 'home cache is keyed by effective content languages');
  assert.ok(!enHome.includes('/book/other-ru-01'));
});
