/**
 * Smoke test of the browser pages registered by `src/routes/library.js` on a minimal catalog.
 *
 * The route layer was the least covered part of the server (routes/library.js ~30% lines,
 * routes/admin.js ~6%): a template error or a broken query there answers 500, which no unit
 * test sees. Every page below is rendered with the REAL templates — a stub would hide exactly
 * what this test is for.
 */
import test from 'node:test';
import { runWithLocaleLang } from '../src/i18n.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { initDb, db, invalidateReadCache, createShelf, addBookToShelf, createUser, setShelfShared } from '../src/db.js';
import { registerLibraryRoutes } from '../src/routes/library.js';
import { registerBrowseApiRoutes } from '../src/routes/browse-api.js';
import { cacheRegistry } from '../src/services/cache-registry.js';
import * as templates from '../src/templates.js';
import { stopQueryWorker } from '../src/services/query-pool.js';

const AUTHOR_NAME = 'пелевин,виктор,олегович';
const AUTHOR_DISPLAY = 'Пелевин Виктор Олегович';
const SERIES_NAME = 'серия';
const SERIES_DISPLAY = 'Серия';

function insertBook(id, title, authors, series = '', seriesNo = '1') {
  db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search,
      genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
      ext, date, lang, keywords, lib_rate, source_id
    ) VALUES (?, ?, ?, 'sf', ?, ?, ?, '', '', 1, ?, '', '', '', '', ?, 'a.zip', 1000, ?, 0, 'fb2', '2026-11-01', 'ru', '', 0, 1)
  `).run(id, title, authors, series, seriesNo, title.toLowerCase(), title.toLowerCase(), `${id}.fb2`, id);
}

test('browser pages render on a minimal catalog', async (t) => {
  initDb();
  for (const table of ['book_series', 'book_authors', 'books', 'authors', 'series_catalog']) db.exec(`DELETE FROM ${table}`);
  db.exec('DELETE FROM sources WHERE id = 1');
  db.prepare(`INSERT INTO sources (id, name, type, path, enabled) VALUES (1, 'src', 'folder', '/', 1)`).run();
  db.prepare(`
    INSERT INTO authors (name, display_name, sort_name, search_name, book_count)
    VALUES (?, ?, 'пелевин виктор олегович', 'пелевин виктор олегович', 2)
  `).run(AUTHOR_NAME, AUTHOR_DISPLAY);
  db.prepare(`
    INSERT INTO series_catalog (name, display_name, sort_name, search_name, book_count)
    VALUES (?, ?, 'серия', 'серия', 1)
  `).run(SERIES_NAME, SERIES_DISPLAY);
  insertBook('s1:1', 'Книга в серии', AUTHOR_DISPLAY, SERIES_DISPLAY);
  insertBook('s1:2', 'Книга вне серий', AUTHOR_DISPLAY, '', '1');
  const authorId = db.prepare('SELECT id FROM authors').get().id;
  const seriesId = db.prepare('SELECT id FROM series_catalog').get().id;
  db.prepare('INSERT INTO book_authors (book_id, author_id) VALUES (?, ?), (?, ?)').run('s1:1', authorId, 's1:2', authorId);
  db.prepare('INSERT INTO book_series (book_id, series_id, series_no) VALUES (?, ?, ?)').run('s1:1', seriesId, '1');

  const app = express();
  app.use((_req, _res, next) => runWithLocaleLang('ru', next));
  /* The route modules expect req.user from `attachSessionUser`, which server.js installs before
     them; here a fixed admin plays that part. */
  app.use(express.urlencoded({ extended: false }));
  let role = 'admin';
  app.use((req, res, next) => { req.user = { username: 'admin', role }; next(); });
  registerLibraryRoutes(app, {
    getCachedStats: () => ({ totalBooks: 2, totalAuthors: 1, totalSeries: 1, totalGenres: 0, totalLanguages: 1 }),
    templates: Object.fromEntries([
      'renderHome', 'renderCatalog', 'renderLibraryView', 'renderBrowsePage', 'renderFacetBooks',
      'renderAuthorFacetPage', 'renderAuthorOutsideSeriesPage', 'renderBook', 'renderFavorites',
      'renderShelves', 'renderShelfDetail', 'renderReader', 'renderMyLibrary',
      'renderReaderBookmarksPage', 'renderReaderNotesPage'
    ].map((name) => [name, templates[name]]))
  });
  registerBrowseApiRoutes(app);
  const server = await new Promise((resolve) => {
    const listener = http.createServer(app).listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => { server.close(); stopQueryWorker(); });
  const base = `http://127.0.0.1:${server.address().port}`;

  const pagesCached = () => cacheRegistry.getStats().caches.pageDataCache;
  assert.equal((await fetch(base + '/catalog')).status, 200);
  const beforeApi = pagesCached();
  const sharedPage = await (await fetch(base + '/api/catalog')).json();
  assert.equal(sharedPage.items.length, 2);
  assert.equal(pagesCached().entries, beforeApi.entries, 'same raw page for HTML and API');
  assert.ok(pagesCached().hits > beforeApi.hits);
  const filtered = await (await fetch(base + '/api/catalog?format=epub')).json();
  assert.equal(filtered.items.length, 0);

  const pages = [
    '/',
    '/catalog',
    `/catalog?q=${encodeURIComponent('книга')}`,
    '/authors',
    '/series',
    '/genres',
    '/languages',
    `/facet/authors/${encodeURIComponent(AUTHOR_NAME)}`,
    `/facet/authors/${encodeURIComponent(AUTHOR_NAME)}/outside-series`,
    `/facet/series/${encodeURIComponent(SERIES_NAME)}`,
    '/library/recent',
    '/library/read',
    '/library/continue',
    '/library/want',
    '/library/rated',
    '/library/recommended',
    '/favorites',
    '/shelves',
    '/library/my',
    '/library/bookmarks',
    '/library/notes'
  ];
  for (const path of pages) {
    const res = await fetch(base + path, { redirect: 'manual' });
    const body = await res.text();
    assert.equal(res.status, 200, `${path} -> ${res.status} ${body.slice(0, 300)}`);
    assert.ok(body.length > 200, `${path}: page looks empty (${body.length} bytes)`);
    assert.doesNotMatch(body, /Cannot read propert|is not a function|SQLITE_/i, `${path}: leaked internals`);
  }

  assert.equal((await fetch(base + '/offline')).status, 404);

  /* assert.ok + includes instead of assert.match: a failed match dumps the whole page (14 KB of
     markup) into the report, which buries the actual message. */
  const outside = await (await fetch(`${base}/facet/authors/${encodeURIComponent(AUTHOR_NAME)}/outside-series`)).text();
  assert.ok(outside.includes('Книга вне серий'), 'the standalone book is on the outside-series page');
  assert.ok(!outside.includes('Книга в серии'), 'the series book is not');

  /* The author page lists the author's SERIES, not the books inside them. */
  const authorPage = await (await fetch(`${base}/facet/authors/${encodeURIComponent(AUTHOR_NAME)}`)).text();
  assert.ok(authorPage.includes('Серия'), 'the author page lists the series');

  const search = await (await fetch(`${base}/catalog?q=${encodeURIComponent('вне серий')}`)).text();
  assert.ok(search.includes('Книга вне серий'), 'free-text search finds the title');

  const seriesUrl = base + '/facet/series/' + encodeURIComponent(SERIES_NAME);
  const edit = (description) => fetch(seriesUrl + '/description', {
    method: 'POST', body: new URLSearchParams({ description }), redirect: 'manual'
  });
  assert.equal((await edit('x'.repeat(10001))).status, 400);
  const saved = await edit('Серия <b>тест</b>');
  assert.equal(saved.status, 303);
  const seriesPage = () => fetch(seriesUrl).then(r => r.text());
  assert.match(await seriesPage(), /name="description" rows="6" maxlength="10000">Серия &lt;b&gt;тест/);
  role = 'user';
  assert.equal((await edit('forbidden')).status, 302);
  const readerPage = await seriesPage();
  assert.ok(readerPage.includes('Серия &lt;b&gt;тест&lt;/b&gt;'));
  assert.ok(!readerPage.includes('name="description" rows='));
  role = 'admin';
  assert.equal((await edit('')).status, 303);
  assert.ok(!(await seriesPage()).includes('Серия &lt;b&gt;тест'));

  const mark = db.prepare("INSERT INTO read_books(username, book_id, created_at) VALUES ('admin', ?, ?)");
  mark.run('s1:2', '2025-02-01 10:00:00');
  invalidateReadCache('admin');
  const catalog = await (await fetch(base + '/catalog')).text();
  assert.equal((catalog.match(/class="read-badge" role="img" aria-label="Прочитано ✓"><\/span>/g) || []).length, 1);
  for (let i = 1; i <= 26; i++) {
    insertBook('vol' + i, 'Том ' + i, 'Фабер Ник', 'Адвокат империи', String(i));
    mark.run('vol' + i, '2026-03-01 10:00:00');
  }
  invalidateReadCache('admin');
  const read = async (group = '') => {
    const response = await fetch(base + '/library/read' + (group ? '?group=' + group : ''));
    assert.equal(response.status, 200);
    return response.text();
  };
  const grouped = await read();
  assert.equal((grouped.match(/<details class="read-group"/g) || []).length, 2);
  assert.ok(grouped.includes('Том 26') && grouped.indexOf('Том 2') < grouped.indexOf('Том 10'));
  assert.ok(grouped.includes('Отдельные произведения'));
  // Node 20 has no Map.groupBy. Exercise the real author view on newer runtimes too.
  const groupBy = Object.getOwnPropertyDescriptor(Map, 'groupBy');
  if (groupBy) {
    t.after(() => Object.defineProperty(Map, 'groupBy', groupBy));
    delete Map.groupBy;
  }
  assert.ok((await read('author')).includes('<h3>Адвокат империи</h3>'));
  const dated = await read('date');
  assert.ok(dated.includes('март 2026') && dated.indexOf('март 2026') < dated.indexOf('февраль 2025'));
  const flat = await read('all');
  assert.match(flat, /class="button is-active" href="\/library\/read\?[^"]*group=all[^"]*" aria-current="true"/);
  assert.ok(!flat.includes('class="read-group"') && flat.includes('group=all'));

  const shelf = createShelf('admin', 'Большая полка');
  const shelfPage = async (id, page) => {
    const response = await fetch(base + '/shelves/' + id + '?page=' + page);
    assert.equal(response.status, 200);
    return response.text();
  };
  const ids = html => Array.from(html.matchAll(/<article class="card" data-book-id-ref="([^"]+)"/g), match => Buffer.from(match[1], 'base64url').toString('utf8'));
  assert.doesNotMatch(await shelfPage(shelf, 1), /class="page-picker"/);
  for (let i = 0; i < 49; i++) {
    if (i === 24) assert.doesNotMatch(await shelfPage(shelf, 1), /class="page-picker"/);
    insertBook('shelf-' + i, 'Том ' + i, AUTHOR_DISPLAY);
    addBookToShelf(shelf, 'shelf-' + i);
  }
  db.prepare("UPDATE shelf_books SET added_at = '2026-01-01' WHERE shelf_id = ?").run(shelf);
  const first = await shelfPage(shelf, 1);
  const second = await shelfPage(shelf, 2);
  const third = await shelfPage(shelf, 3);
  assert.deepEqual([first, second, third].map(html => ids(html).length), [24, 24, 1]);
  assert.equal(new Set([...ids(first), ...ids(second), ...ids(third)]).size, 49);
  assert.ok(first.includes('/shelves/' + shelf + '?page=2'));
  assert.match(second, /aria-current="page">2</);
  assert.deepEqual(ids(await shelfPage(shelf, 999)), ids(third));
  createUser({ username: 'shelfowner', password: 'TestPass123!', role: 'user' });
  const shared = createShelf('shelfowner', 'Общая');
  for (const id of [...ids(first), ...ids(second)]) addBookToShelf(shared, id);
  assert.equal((await fetch(base + '/shelves/' + shared + '?page=2')).status, 404);
  setShelfShared(shared, 'shelfowner', true);
  const readOnly = await shelfPage(shared, 2);
  assert.equal((readOnly.match(/<article class="card"/g) || []).length, 24);
  assert.doesNotMatch(readOnly, /data-shelf-remove-book/);
});
