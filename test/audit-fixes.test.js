/**
 * Regression tests for server bug and performance fixes:
 * - read-only rate-limiter checks do not block or throw on unknown IPs
 * - getLibraryView('read', { type: 'series' }) CTE and removeReadBooksForSeries batch delete
 * - getBookInProgressPercent O(1) lookup
 * - /api/library/read?type=series does not poison /api/library/read cache
 * - /api/browse/authors/:value/grouped handles literal % without URIError 500
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { initDb, db, createUser } from '../src/db.js';
import {
  getLibraryView,
  removeReadBooksForSeries,
  getBookInProgressPercent
} from '../src/inpx.js';
import { clearPageDataCache } from '../src/services/cache.js';
import {
  isRateLimited,
  isPasswordResetRateLimited,
  isPairingRedeemRateLimited
} from '../src/services/rate-limiter.js';
import { registerBrowseApiRoutes } from '../src/routes/browse-api.js';
import { stopQueryWorker } from '../src/services/query-pool.js';

test('read-only rate-limit checks return false for unseen clients', () => {
  const req = { ip: '198.51.100.42' };
  assert.equal(isRateLimited(req), false);
  assert.equal(isPasswordResetRateLimited(req), false);
  assert.equal(isPairingRedeemRateLimited(req), false);
});

test('read series CTE, batch removeReadBooksForSeries, single progress, and browse-api cache/percent safety', async (t) => {
  initDb();
  clearPageDataCache();
  const username = 'audituser';
  if (!db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) {
    createUser({ username, password: 'AuditUser1!', role: 'user' });
  }
  db.exec('DELETE FROM read_books WHERE username = \'audituser\'');
  db.exec('DELETE FROM reading_positions WHERE username = \'audituser\'');
  db.exec('DELETE FROM book_series');
  db.exec('DELETE FROM book_authors');
  db.exec('DELETE FROM books');
  db.exec('DELETE FROM series_catalog');
  db.exec('DELETE FROM authors');
  db.exec('DELETE FROM sources');

  db.prepare(`INSERT INTO sources (id, name, type, path, enabled) VALUES (1, 'src', 'folder', '/lib', 1)`).run();
  db.prepare(`
    INSERT INTO series_catalog (id, name, display_name, sort_name, search_name, book_count)
    VALUES (1, 'AuditSeries', 'AuditSeries', 'auditseries', 'auditseries', 2)
  `).run();
  db.prepare(`
    INSERT INTO authors (id, name, display_name, sort_name, search_name, book_count)
    VALUES (1, 'Author 100%', 'Author 100%', 'author 100%', 'author 100%', 1)
  `).run();
  const insertBook = db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search,
      genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
      ext, date, lang, keywords, lib_rate, source_id
    ) VALUES (?, ?, 'Author 100%', 'sf', 'AuditSeries', ?, ?, 'author 100%', 'auditseries', 1, ?, 'author 100%', 'auditseries', 'sf', '', ?, 'a.zip', 1000, ?, 0, 'fb2', '2026-11-01', 'ru', '', 0, 1)
  `);
  insertBook.run('audit-b1', 'Book 1', '1', 'book 1', 'book 1', 'b1.fb2', 'audit-b1');
  insertBook.run('audit-b2', 'Book 2', '2', 'book 2', 'book 2', 'b2.fb2', 'audit-b2');
  db.prepare(`INSERT INTO book_series (book_id, series_id, series_no) VALUES ('audit-b1', 1, '1'), ('audit-b2', 1, '2')`).run();
  db.prepare(`INSERT INTO book_authors (book_id, author_id) VALUES ('audit-b1', 1)`).run();

  // Only 1 of 2 read -> series is NOT fully read yet
  db.prepare('INSERT INTO read_books (username, book_id) VALUES (?, ?)').run(username, 'audit-b1');
  let readSeries = getLibraryView('read', { username, type: 'series', page: 1, pageSize: 24 });
  assert.equal(readSeries.total, 0);
  assert.equal(readSeries.itemType, 'series');

  // Both read -> series IS fully read
  db.prepare('INSERT INTO read_books (username, book_id) VALUES (?, ?)').run(username, 'audit-b2');
  readSeries = getLibraryView('read', { username, type: 'series', page: 1, pageSize: 24 });
  assert.equal(readSeries.total, 1);
  assert.equal(readSeries.items[0].name, 'AuditSeries');
  assert.equal(readSeries.items[0].bookCount, 2);

  // Single-book progress lookup
  db.prepare('INSERT INTO reading_positions (username, book_id, position, progress) VALUES (?, ?, ?, ?)').run(username, 'audit-b1', 'cfi-1', 42.6);
  assert.equal(getBookInProgressPercent(username, 'audit-b1'), 42.6);
  assert.equal(getBookInProgressPercent(username, 'audit-missing'), 0);

  // HTTP tests: cache key separation for /api/library/read?type=series vs /api/library/read, and % in author param
  const app = express();
  app.use((req, res, next) => { req.user = { username, role: 'user' }; next(); });
  registerBrowseApiRoutes(app);
  const server = await new Promise((resolve) => {
    const listener = http.createServer(app).listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => { server.close(); stopQueryWorker(); });
  const base = `http://127.0.0.1:${server.address().port}`;

  clearPageDataCache();
  const seriesRes = await fetch(`${base}/api/library/read?type=series`);
  assert.equal(seriesRes.status, 200);
  const seriesJson = await seriesRes.json();
  assert.equal(seriesJson.total, 1);
  assert.equal(seriesJson.items[0].name, 'AuditSeries');

  const booksRes = await fetch(`${base}/api/library/read`);
  assert.equal(booksRes.status, 200);
  const booksJson = await booksRes.json();
  assert.equal(booksJson.total, 2);
  assert.ok(booksJson.items.every((b) => typeof b.id === 'string' && typeof b.title === 'string'));

  // Author name containing literal % must not throw 500 URIError
  const pctAuthorRes = await fetch(`${base}/api/browse/authors/${encodeURIComponent('Author 100%')}/grouped`);
  assert.equal(pctAuthorRes.status, 200);

  // Batch removeReadBooksForSeries
  const removed = removeReadBooksForSeries(username, 'AuditSeries');
  assert.equal(removed.removed, 2);
  assert.equal(getLibraryView('read', { username, type: 'series', page: 1, pageSize: 24 }).total, 0);
});
