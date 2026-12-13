import test from 'node:test';
import assert from 'node:assert/strict';
import {
  initDb, db, createUser, deleteUser, recordUserDownload, getUserDownloadedBooks,
} from '../src/db.js';
import { getRecommendedLibraryViewAsync, invalidateAllRecommendations } from '../src/services/recommendations.js';
import { stopQueryWorker } from '../src/services/query-pool.js';

function insertBook(id, title, authors, genres, series = '', seriesNo = '1') {
  db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search,
      genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
      ext, date, lang, keywords, lib_rate, source_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, '', '', ?, ?, '', '', '', '', ?, 'a.zip', 1000, ?, 0, 'fb2', '2026-11-01', 'ru', '', 4, 1)
  `).run(id, title, authors, genres, series, seriesNo, title.toLowerCase(), Number(seriesNo) || 0, title.toLowerCase(), `${id}.fb2`, id);
}

test('downloaded books feed recommendations and are excluded from results', async (t) => {
  initDb();
  t.after(() => stopQueryWorker());

  for (const table of ['user_downloads', 'book_genres', 'book_series', 'book_authors', 'books', 'genres_catalog', 'authors', 'series_catalog']) {
    db.exec(`DELETE FROM ${table}`);
  }
  db.exec('DELETE FROM sources WHERE id = 1');
  db.prepare(`INSERT INTO sources (id, name, type, path, enabled) VALUES (1, 'src', 'folder', '/', 1)`).run();

  const username = 'dl_recs_user';
  try { deleteUser(username); } catch { /* ignore */ }
  createUser({ username, password: 'SecretPass123!' });

  db.prepare(`INSERT INTO authors (name, display_name, sort_name, search_name, book_count) VALUES ('автор,тест', 'Автор Тест', 'автор тест', 'автор тест', 2)`).run();
  db.prepare(`INSERT INTO authors (name, display_name, sort_name, search_name, book_count) VALUES ('автор,отправка', 'Автор Отправка', 'автор отправка', 'автор отправка', 2)`).run();
  db.prepare(`INSERT INTO series_catalog (name, display_name, sort_name, search_name, book_count) VALUES ('цикл', 'Цикл', 'цикл', 'цикл', 2)`).run();
  db.prepare(`INSERT INTO series_catalog (name, display_name, sort_name, search_name, book_count) VALUES ('sent-цикл', 'Sent', 'sent-цикл', 'sent-цикл', 2)`).run();
  db.prepare(`INSERT INTO genres_catalog (name, book_count) VALUES ('sf', 2)`).run();
  db.prepare(`INSERT INTO genres_catalog (name, book_count) VALUES ('sent-genre', 2)`).run();

  const authorId = db.prepare(`SELECT id FROM authors WHERE name = 'автор,тест'`).get().id;
  const seriesId = db.prepare(`SELECT id FROM series_catalog WHERE name = 'цикл'`).get().id;
  const genreId = db.prepare(`SELECT id FROM genres_catalog WHERE name = 'sf'`).get().id;

  insertBook('dl-book-1', 'Первая книга', 'автор,тест', 'sf', 'цикл', '1');
  insertBook('dl-book-2', 'Вторая книга', 'автор,тест', 'sf', 'цикл', '2');
  insertBook('sent-book-1', 'Отправленная книга', 'автор,отправка', 'sent-genre', 'sent-цикл', '1');
  insertBook('sent-book-2', 'Брат отправленной', 'автор,отправка', 'sent-genre', 'sent-цикл', '2');

  for (const bookId of ['dl-book-1', 'dl-book-2']) {
    db.prepare(`INSERT INTO book_authors (book_id, author_id) VALUES (?, ?)`).run(bookId, authorId);
    db.prepare(`INSERT INTO book_series (book_id, series_id) VALUES (?, ?)`).run(bookId, seriesId);
    db.prepare(`INSERT INTO book_genres (book_id, genre_id) VALUES (?, ?)`).run(bookId, genreId);
  }
  const sentAuthorId = db.prepare(`SELECT id FROM authors WHERE name = 'автор,отправка'`).get().id;
  const sentSeriesId = db.prepare(`SELECT id FROM series_catalog WHERE name = 'sent-цикл'`).get().id;
  const sentGenreId = db.prepare(`SELECT id FROM genres_catalog WHERE name = 'sent-genre'`).get().id;
  for (const bookId of ['sent-book-1', 'sent-book-2']) {
    db.prepare(`INSERT INTO book_authors (book_id, author_id) VALUES (?, ?)`).run(bookId, sentAuthorId);
    db.prepare(`INSERT INTO book_series (book_id, series_id) VALUES (?, ?)`).run(bookId, sentSeriesId);
    db.prepare(`INSERT INTO book_genres (book_id, genre_id) VALUES (?, ?)`).run(bookId, sentGenreId);
  }

  recordUserDownload(username, 'dl-book-1');
  db.prepare(`INSERT INTO ereader_sends (username, book_id, year, title, authors, series, format, sent_at)
              VALUES (?, ?, '2026', 'Отправленная книга', 'автор,отправка', 'sent-цикл', 'epub', '2026-12-13 10:00:00')`)
    .run(username, 'sent-book-1');
  const downloaded = getUserDownloadedBooks(username, 10);
  assert.equal(downloaded.length, 1);
  assert.equal(downloaded[0].id, 'dl-book-1');

  invalidateAllRecommendations();
  const result = await getRecommendedLibraryViewAsync({ username, pageSize: 20 });
  const recs = result.items || [];
  assert.ok(recs.some((b) => b.id === 'dl-book-2'), 'expected sibling book to be recommended from download');
  assert.ok(!recs.some((b) => b.id === 'dl-book-1'), 'already downloaded book should be excluded');
  assert.ok(recs.some((b) => b.id === 'sent-book-2'), 'expected sibling book to be recommended from a send');
  assert.ok(!recs.some((b) => b.id === 'sent-book-1'), 'already sent book should be excluded');

  deleteUser(username);
  const remaining = db.prepare(`SELECT COUNT(*) AS cnt FROM user_downloads WHERE username = ?`).get(username).cnt;
  assert.equal(remaining, 0);
});
