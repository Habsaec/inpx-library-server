import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { initDb, db, createUser, deleteUser, recordUserDownload } from '../src/db.js';
import {
  getRecommendedLibraryView, getRecommendedLibraryViewAsync, invalidateAllRecommendations
} from '../src/services/recommendations.js';
import { registerAdminSourcesRoutes } from '../src/routes/admin/sources.js';
import { stopQueryWorker } from '../src/services/query-pool.js';

function insertBook(id, title, sourceId) {
  db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search,
      genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
      ext, date, lang, keywords, lib_rate, source_id
    ) VALUES (?, ?, 'recsrc author', 'recsrcsf', 'recsrc series', '1', ?, '', '', ?, ?, '', '', '', '', ?, 'a.zip', 1000, ?, 0, 'fb2', '2026-11-01', 'ru', '', 4, ?)
  `).run(id, title, title.toLowerCase(), 1, title.toLowerCase(), `${id}.fb2`, id, sourceId);
}

test('disabling a source drops its books from cached recommendations immediately', async (t) => {
  initDb();
  t.after(() => stopQueryWorker());
  const username = 'recsrc_disable_user';
  try { deleteUser(username); } catch { /* absent */ }
  createUser({ username, password: 'Recsource123!' });
  db.prepare("INSERT OR REPLACE INTO sources (id, name, type, path, enabled) VALUES (8801, 'recsrc-on', 'folder', '/tmp/recsrc-on', 1)").run();
  db.prepare("INSERT OR REPLACE INTO sources (id, name, type, path, enabled) VALUES (8802, 'recsrc-off', 'folder', '/tmp/recsrc-off', 1)").run();
  const authorId = Number(db.prepare("INSERT INTO authors (name, display_name, sort_name, search_name, book_count) VALUES ('recsrc,author', 'Recsrc Author', 'recsrc author', 'recsrc author', 2)").run().lastInsertRowid);
  const seriesId = Number(db.prepare("INSERT INTO series_catalog (name, display_name, sort_name, search_name, book_count) VALUES ('recsrc series', 'Recsrc Series', 'recsrc series', 'recsrc series', 2)").run().lastInsertRowid);
  const genreId = Number(db.prepare("INSERT INTO genres_catalog (name, book_count) VALUES ('recsrcsf', 2)").run().lastInsertRowid);
  insertBook('recsrc-a', 'Recsrc A', 8801);
  insertBook('recsrc-b', 'Recsrc B', 8802);
  for (const id of ['recsrc-a', 'recsrc-b']) {
    db.prepare('INSERT INTO book_authors (book_id, author_id) VALUES (?, ?)').run(id, authorId);
    db.prepare('INSERT INTO book_series (book_id, series_id) VALUES (?, ?)').run(id, seriesId);
    db.prepare('INSERT INTO book_genres (book_id, genre_id) VALUES (?, ?)').run(id, genreId);
  }
  recordUserDownload(username, 'recsrc-a');
  invalidateAllRecommendations();
  const before = await getRecommendedLibraryViewAsync({ username, pageSize: 20 });
  assert.ok(before.items.some((b) => b.id === 'recsrc-b'), 'the second-source sibling is recommended first');

  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use((req, _res, next) => {
    req.user = { username: 'admin', role: 'admin' };
    req.csrfToken = 'test-csrf';
    next();
  });
  registerAdminSourcesRoutes(app, {
    operationsState: {}, getCachedStats: () => ({}), renderAdminSources: () => ''
  });
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const res = await fetch(`http://127.0.0.1:${server.address().port}/admin/sources/8802/update`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ enabled: '0' }),
    redirect: 'manual'
  });
  assert.equal(res.status, 302);

  const after = getRecommendedLibraryView({ username, pageSize: 20 });
  assert.equal(after.items.some((b) => b.id === 'recsrc-b'), false,
    'the cached pool must be dropped when a source is disabled');
  const rebuilt = await getRecommendedLibraryViewAsync({ username, pageSize: 20 });
  assert.equal(rebuilt.items.some((b) => b.id === 'recsrc-b'), false,
    'a rebuilt pool must not include books from the disabled source');
});
