import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { initDb, db } from '../src/db.js';
import { markLibraryDedupProjectionStale, opdsQuery, warmOpdsQuery } from '../src/inpx.js';
import { registerOpdsRoutes } from '../src/routes/opds.js';
import { registerOpdsV2Routes } from '../src/routes/opds-v2.js';
import { stopQueryWorker } from '../src/services/query-pool.js';

test('OPDS author/series genre navigation is warmed on the query worker', async (t) => {
  initDb();
  const SOURCE = 995;
  const GENRE = 'opds-genre-warm';
  db.prepare('INSERT OR REPLACE INTO sources (id, name, type, path, enabled) VALUES (?, ?, ?, ?, 1)')
    .run(SOURCE, 'opds-genre-warm-src', 'folder', '/tmp/opds-genre-warm-src');
  db.prepare('INSERT OR IGNORE INTO genres_catalog (name) VALUES (?)').run(GENRE);
  const genreId = db.prepare('SELECT id FROM genres_catalog WHERE name = ?').get(GENRE).id;
  const addAuthor = db.prepare(`INSERT INTO authors (name, display_name, sort_name, search_name, book_count)
    VALUES (?, ?, ?, ?, 1)`);
  const addBook = db.prepare(`INSERT INTO books (id, title, authors, genres, ext, lang, archive_name, file_name, deleted, source_id)
    VALUES (?, ?, ?, ?, 'fb2', 'ru', '', ?, 0, ?)`);
  const linkAuthor = db.prepare('INSERT INTO book_authors (book_id, author_id) VALUES (?, ?)');
  const linkGenre = db.prepare('INSERT INTO book_genres (book_id, genre_id) VALUES (?, ?)');
  for (let i = 0; i < 51; i += 1) {
    const name = `warmauthor${String(i).padStart(2, '0')}`;
    const authorId = Number(addAuthor.run(name, `Warm Author ${i}`, name, name).lastInsertRowid);
    const bookId = `opds-warm-book-${i}`;
    addBook.run(bookId, `Warm Book ${i}`, 'Warm Author', GENRE, `${bookId}.fb2`, SOURCE);
    linkAuthor.run(bookId, authorId);
    linkGenre.run(bookId, genreId);
  }
  const seriesId = Number(db.prepare(`INSERT INTO series_catalog (name, display_name, sort_name, search_name, book_count)
    VALUES ('Warm Series', 'Warm Series', 'warm series', 'warm series', 1)`).run().lastInsertRowid);
  db.prepare("INSERT INTO book_series (book_id, series_id, series_no) VALUES ('opds-warm-book-0', ?, '1')").run(seriesId);

  const app = express();
  app.use((req, _res, next) => {
    req.user = { username: 'opds-warm-user', role: 'user' };
    next();
  });
  registerOpdsRoutes(app, { baseUrl: () => 'http://opds.test' });
  registerOpdsV2Routes(app, { baseUrl: () => 'http://opds.test' });
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => { server.close(); stopQueryWorker(); });
  const base = `http://127.0.0.1:${server.address().port}`;

  // Sanity check that the warmed result equals what the synchronous path returns.
  markLibraryDedupProjectionStale();
  await warmOpdsQuery('authors', '', GENRE);
  const warmedAuthors = opdsQuery('authors', '', 0, GENRE);
  assert.ok(warmedAuthors.length > 0);
  markLibraryDedupProjectionStale();
  const syncAuthors = opdsQuery('authors', '', 0, GENRE);
  assert.deepEqual(warmedAuthors, syncAuthors, 'warmed authors navigation equals the sync result');

  for (const [url, label] of [
    ['/opds/author?genre=opds-genre-warm', 'OPDS 1 authors'],
    ['/opds/series?genre=opds-genre-warm', 'OPDS 1 series'],
    ['/opds/v2/authors?genre=opds-genre-warm', 'OPDS 2 authors'],
    ['/opds/v2/series?genre=opds-genre-warm', 'OPDS 2 series']
  ]) {
    markLibraryDedupProjectionStale();
    const originalPrepare = db.prepare;
    const seen = [];
    db.prepare = function (sql) {
      seen.push(String(sql));
      return originalPrepare.call(this, sql);
    };
    let status;
    try {
      const res = await fetch(base + url);
      status = res.status;
      await res.text();
    } finally {
      db.prepare = originalPrepare;
    }
    assert.equal(status, 200, label);
    assert.equal(seen.some((sql) => /book_genres/i.test(sql)), false,
      `${label}: the genre GROUP BY must run on the query worker, not the main connection`);
  }
});
