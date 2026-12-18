import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { initDb, db, createUser, deleteUser, recordUserDownload } from '../src/db.js';
import {
  getRecommendedLibraryView, getRecommendedLibraryViewAsync, invalidateAllRecommendations
} from '../src/services/recommendations.js';
import { updateBookMetadata } from '../src/inpx.js';
import { registerAdminDuplicatesRoutes } from '../src/routes/admin/duplicates.js';
import { stopQueryWorker } from '../src/services/query-pool.js';

function insertBook(id, title) {
  db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search,
      genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
      ext, date, lang, keywords, lib_rate, source_id
    ) VALUES (?, ?, 'recadmin author', 'recadminsf', 'recadmin series', '1', ?, '', '', 1, ?, '', '', '', '', ?, 'a.zip', 1000, ?, 0, 'fb2', '2026-11-01', 'ru', '', 4, 8811)
  `).run(id, title, title.toLowerCase(), title.toLowerCase(), `${id}.fb2`, id);
}

test('admin duplicate hide and book metadata edit drop cached recommendation pools', async (t) => {
  initDb();
  t.after(() => stopQueryWorker());
  const username = 'recadmin_user';
  try { deleteUser(username); } catch { /* absent */ }
  createUser({ username, password: 'Recadmin123!' });
  db.prepare("INSERT OR REPLACE INTO sources (id, name, type, path, enabled) VALUES (8811, 'recadmin-src', 'folder', '/tmp/recadmin-src', 1)").run();
  const authorId = Number(db.prepare("INSERT INTO authors (name, display_name, sort_name, search_name, book_count) VALUES ('recadmin,author', 'Recadmin Author', 'recadmin author', 'recadmin author', 2)").run().lastInsertRowid);
  const seriesId = Number(db.prepare("INSERT INTO series_catalog (name, display_name, sort_name, search_name, book_count) VALUES ('recadmin series', 'Recadmin Series', 'recadmin series', 'recadmin series', 2)").run().lastInsertRowid);
  const genreId = Number(db.prepare("INSERT INTO genres_catalog (name, book_count) VALUES ('recadminsf', 2)").run().lastInsertRowid);
  insertBook('recadmin-a', 'Recadmin A');
  insertBook('recadmin-b', 'Recadmin B');
  for (const id of ['recadmin-a', 'recadmin-b']) {
    db.prepare('INSERT INTO book_authors (book_id, author_id) VALUES (?, ?)').run(id, authorId);
    db.prepare('INSERT INTO book_series (book_id, series_id) VALUES (?, ?)').run(id, seriesId);
    db.prepare('INSERT INTO book_genres (book_id, genre_id) VALUES (?, ?)').run(id, genreId);
  }
  recordUserDownload(username, 'recadmin-a');
  invalidateAllRecommendations();
  const before = await getRecommendedLibraryViewAsync({ username, pageSize: 20 });
  assert.ok(before.items.some((b) => b.id === 'recadmin-b'), 'sibling is recommended initially');

  let broadcasts = 0;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { username: 'admin', role: 'admin' }; req.csrfToken = 'test-csrf'; next(); });
  registerAdminDuplicatesRoutes(app, {
    operationsState: {}, getCachedStats: () => ({}), renderAdminDuplicates: () => '',
    broadcastSettingsChanged: () => { broadcasts += 1; }
  });
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const scanRes = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/duplicates/scan`, { method: 'POST' });
  assert.equal(scanRes.status, 200);
  assert.ok(getRecommendedLibraryView({ username, pageSize: 20 }).items.some((b) => b.id === 'recadmin-b'),
    'a read-only duplicate scan must not wipe everyone’s warm recommendation pool');
  const hideRes = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/duplicates/delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bookId: 'recadmin-b' })
  });
  assert.equal(hideRes.status, 200);
  assert.equal((await hideRes.json()).ok, true);
  assert.ok(broadcasts >= 1, 'duplicate mutation broadcasts cache invalidation to peer workers');
  assert.equal(getRecommendedLibraryView({ username, pageSize: 20 }).items.some((b) => b.id === 'recadmin-b'), false,
    'cached recommendations must drop an admin-hidden book immediately');
  const afterHide = await getRecommendedLibraryViewAsync({ username, pageSize: 20 });
  assert.equal(afterHide.items.some((b) => b.id === 'recadmin-b'), false,
    'rebuilt recommendations must not contain an admin-hidden book');

  // Restore the book and verify a metadata edit invalidates the cached recommendation snapshot.
  db.prepare('UPDATE books SET deleted = 0 WHERE id = ?').run('recadmin-b');
  db.prepare('DELETE FROM suppressed_books WHERE book_id = ?').run('recadmin-b');
  invalidateAllRecommendations();
  const beforeEdit = await getRecommendedLibraryViewAsync({ username, pageSize: 20 });
  assert.ok(beforeEdit.items.some((b) => b.id === 'recadmin-b' && b.title === 'Recadmin B'));
  assert.equal(updateBookMetadata('recadmin-b', {
    title: 'Recadmin B Edited', authors: 'Recadmin Author', series: 'Recadmin Series', seriesNo: '1', genres: 'recadminsf', lang: 'ru', libRate: '4'
  }), true);
  let afterEdit = await getRecommendedLibraryViewAsync({ username, pageSize: 20 });
  for (let i = 0; i < 100 && !afterEdit.items.some((b) => b.id === 'recadmin-b'); i += 1) {
    await new Promise((r) => setTimeout(r, 20));
    afterEdit = await getRecommendedLibraryViewAsync({ username, pageSize: 20 });
  }
  assert.ok(afterEdit.items.some((b) => b.id === 'recadmin-b' && b.title === 'Recadmin B Edited'),
    'cached recommendation cards must show the edited title');
});
