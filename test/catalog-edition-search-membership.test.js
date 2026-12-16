import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { initDb, db } from '../src/db.js';
import { registerBrowseApiRoutes } from '../src/routes/browse-api.js';
import { registerLibraryRoutes } from '../src/routes/library.js';
import * as templates from '../src/templates.js';
import { stopQueryWorker } from '../src/services/query-pool.js';

function insertEdition(id, {
  title,
  titleSort = title.toLowerCase(),
  authors = 'Иван Тестов',
  authorSort = 'тестов иван',
  authorsSearch = 'тестов иван',
  genres = '',
  genresSearch = '',
  ext = 'fb2',
  lang = 'ru',
  date = '2025-01-01',
  createdAt = '2020-01-01 00:00:00'
}) {
  db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search,
      genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
      ext, date, lang, keywords, lib_rate, source_id, created_at
    ) VALUES (?, ?, ?, ?, '', '', ?, ?, '', 0, ?, ?, '', ?, '', ?, '', 1, ?, 0, ?, ?, ?, '', 0, 1, ?)
  `).run(
    id, title, authors, genres, titleSort, authorSort, titleSort, authorsSearch,
    genresSearch, `${id}.${ext}`, id, ext, date, lang, createdAt
  );
}

test('catalog edition replacement stays inside the current text-search result', async (t) => {
  initDb();
  for (const table of ['book_series', 'book_authors', 'book_genres', 'books', 'authors', 'series_catalog', 'genres_catalog']) {
    db.exec(`DELETE FROM ${table}`);
  }
  db.exec('DELETE FROM sources WHERE id = 1');
  db.prepare(`INSERT INTO sources (id, name, type, path, enabled) VALUES (1, 'src', 'folder', '/', 1)`).run();
  db.exec("UPDATE users SET download_format = 'epub' WHERE username = 'admin'");

  // Same work: only the fb2 edition matches "detective"; the epub edition
  // matches a different genre and must not replace the search representative.
  insertEdition('search-ed-fb2', {
    title: 'Первая работа', genres: 'detective', genresSearch: 'detective', ext: 'fb2'
  });
  insertEdition('search-ed-epub', {
    title: 'Первая работа', genres: 'romance', genresSearch: 'romance', ext: 'epub'
  });
  // Control work: both editions match the query, so the preferred epub edition
  // is a valid replacement.
  insertEdition('both-ed-fb2', {
    title: 'Вторая работа', genres: 'detective', genresSearch: 'detective', ext: 'fb2'
  });
  insertEdition('both-ed-epub', {
    title: 'Вторая работа', genres: 'detective', genresSearch: 'detective', ext: 'epub'
  });
  db.exec("INSERT INTO ereader_sends VALUES ('admin','search-ed-fb2','2026','Book','Author','Series','fb2','2026-11-02')");

  const app = express();
  app.use((req, res, next) => {
    req.user = { username: 'admin', role: 'admin' };
    req.csrfToken = 'test-csrf';
    next();
  });
  registerBrowseApiRoutes(app);
  registerLibraryRoutes(app, {
    getCachedStats: () => ({ totalBooks: 4, totalAuthors: 1, totalSeries: 0, totalGenres: 2, totalLanguages: 1 }),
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

  const catalog = await (await fetch(`${base}/api/catalog?q=detective`)).json();
  assert.equal(catalog.total, 2, 'two works match the query');
  const first = catalog.items.find((book) => book.title === 'Первая работа');
  assert.equal(first?.id, 'search-ed-fb2', 'romance epub edition must not replace the detective fb2 edition');
  assert.equal(first?.editionCount, 2, 'editionCount still counts all active editions of the work');
  assert.equal(first?.sentToEreader, true, 'personal sent state is preserved');
  assert.equal(catalog.items.find((book) => book.title === 'Вторая работа')?.id, 'both-ed-epub',
    'a replacement that also matches the query is still preferred by format');

  const suggestions = await (await fetch(`${base}/api/search/suggest?q=detective`)).json();
  const suggestedFirst = suggestions.books.find((book) => book.title === 'Первая работа');
  assert.equal(suggestedFirst?.id, 'search-ed-fb2');
  assert.ok(suggestedFirst?.editionCount >= 2);
  assert.ok(!suggestions.books.some((book) => book.id === 'search-ed-epub'), 'suggestions never link to the non-matching edition');

  const html = await (await fetch(`${base}/catalog?q=detective`)).text();
  assert.ok(html.includes('/book/search-ed-fb2'), 'HTML catalog keeps the matching fb2 edition');
  assert.ok(!html.includes('/book/search-ed-epub'), 'HTML catalog does not substitute the non-matching edition');
  assert.ok(html.includes('/book/both-ed-epub'), 'HTML catalog still applies the format preference to a matching edition');
});
