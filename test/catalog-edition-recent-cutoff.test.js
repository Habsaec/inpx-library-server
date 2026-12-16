import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { initDb, db } from '../src/db.js';
import { getRecentArrivals, getLibrarySections } from '../src/inpx.js';
import { registerBrowseApiRoutes } from '../src/routes/browse-api.js';
import { registerLibraryRoutes } from '../src/routes/library.js';
import * as templates from '../src/templates.js';
import { stopQueryWorker } from '../src/services/query-pool.js';

function insertEdition(id, { ext = 'fb2', date, createdAt }) {
  db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search,
      genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
      ext, date, lang, keywords, lib_rate, source_id, created_at
    ) VALUES (?, 'Свежедобавленная книга', 'Автор Свежий', '', '', '', 'свежедобавленная книга',
      'автор свежий', '', 0, 'свежедобавленная книга', 'автор свежий', '', '', '',
      ?, '', 1, ?, 0, ?, ?, 'ru', '', 0, 1, ?)
  `).run(id, `${id}.${ext}`, id, ext, date, createdAt);
}

test('recent edition selection uses the created_at cutoff, not the publication date', async (t) => {
  initDb();
  for (const table of ['book_series', 'book_authors', 'book_genres', 'books', 'authors', 'series_catalog', 'genres_catalog']) {
    db.exec(`DELETE FROM ${table}`);
  }
  db.exec('DELETE FROM sources WHERE id = 1');
  db.prepare(`INSERT INTO sources (id, name, type, path, enabled) VALUES (1, 'src', 'folder', '/', 1)`).run();

  // The genuinely recent first addition has an old publication date.
  insertEdition('recent-genuine-ed', { date: '2001-01-01', createdAt: '2026-11-01 12:00:00' });
  // The older-created edition has a newer publication date and must not replace it.
  insertEdition('recent-old-created-ed', { date: '2026-11-30', createdAt: '2020-01-01 00:00:00' });

  const recent = getRecentArrivals({ page: 1, pageSize: 24 });
  assert.equal(recent.total, 1);
  assert.deepEqual(recent.items.map((book) => book.id), ['recent-genuine-ed']);
  assert.equal(recent.cutoffStamp, '2026-10-02 00:00:00');
  const sections = getLibrarySections();
  assert.deepEqual(sections.newest.map((book) => book.id), ['recent-genuine-ed']);
  assert.equal(sections.cutoffStamp, '2026-10-02 00:00:00');

  const app = express();
  app.use((req, res, next) => {
    req.user = { username: 'admin', role: 'admin' };
    req.csrfToken = 'test-csrf';
    next();
  });
  registerBrowseApiRoutes(app);
  registerLibraryRoutes(app, {
    getCachedStats: () => ({ totalBooks: 2, totalAuthors: 1, totalSeries: 0, totalGenres: 0, totalLanguages: 1 }),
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

  const apiRecent = await (await fetch(`${base}/api/library/recent`)).json();
  assert.equal(apiRecent.total, 1);
  assert.deepEqual(apiRecent.items.map((book) => book.id), ['recent-genuine-ed']);
  assert.equal(apiRecent.items[0].editionCount, 2);

  const recentHtml = await (await fetch(`${base}/library/recent`)).text();
  assert.ok(recentHtml.includes('/book/recent-genuine-ed'), 'HTML recent keeps the recent-created edition');
  assert.ok(!recentHtml.includes('/book/recent-old-created-ed'), 'HTML recent does not switch to the old-created edition');

  const homeHtml = await (await fetch(`${base}/`)).text();
  assert.ok(homeHtml.includes('/book/recent-genuine-ed'), 'home keeps the recent-created edition');
  assert.ok(!homeHtml.includes('/book/recent-old-created-ed'), 'home does not switch to the old-created edition');
});
