import test from 'node:test';
import assert from 'node:assert/strict';
import { initDb, db, createUser, getUserReaderActivitySyncMeta, getFullyReadSeriesNames } from '../src/db.js';
import {
  getSeriesReadingProgress, isSeriesFullyRead, removeReadBooksForSeries
} from '../src/inpx.js';

test('a series is fully read by volumes (editions collapse) and unmarking its series bumps read_books_rev', () => {
  initDb();
  const user = 'series_volume_read_user';
  createUser({ username: user, password: 'SeriesVolRead1!' });
  db.prepare("INSERT INTO sources (id, name, type, path, enabled) VALUES (9910, 'series-vol-src', 'folder', '/series-vol-src', 1)").run();
  const seriesId = Number(db.prepare(`
    INSERT INTO series_catalog (name, display_name, sort_name, search_name, book_count)
    VALUES ('volumeseries', 'Volume Series', 'volume series', 'volume series', 3)
  `).run().lastInsertRowid);
  const insertBook = db.prepare(`
    INSERT INTO books (id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search, genres_search, keywords_search,
      file_name, archive_name, size, lib_id, deleted, ext, date, lang, keywords, lib_rate, source_id)
    VALUES (?, ?, 'Author', '', 'Volume Series', ?, ?, '', 'volume series', ?, '', '', '', '', '', ?, 'a.zip', 100, ?, 0, ?, '2026-01-01', 'ru', '', 4, 9910)
  `);
  insertBook.run('series-vol1-fb2', 'Volume One', '1', 'volume one', 1, 'series-vol1-fb2.fb2', 'series-vol1-fb2', 'fb2');
  insertBook.run('series-vol1-epub', 'Volume One', '1', 'volume one', 1, 'series-vol1-epub.epub', 'series-vol1-epub', 'epub');
  insertBook.run('series-vol2-fb2', 'Volume Two', '2', 'volume two', 2, 'series-vol2-fb2.fb2', 'series-vol2-fb2', 'fb2');
  for (const id of ['series-vol1-fb2', 'series-vol1-epub', 'series-vol2-fb2']) {
    db.prepare('INSERT INTO book_series (book_id, series_id, series_no) VALUES (?, ?, ?)').run(id, seriesId, id === 'series-vol2-fb2' ? '2' : '1');
  }
  db.prepare('INSERT INTO read_books(username, book_id) VALUES(?, ?)').run(user, 'series-vol1-fb2');
  db.prepare('INSERT INTO read_books(username, book_id) VALUES(?, ?)').run(user, 'series-vol2-fb2');

  const progress = getSeriesReadingProgress(user, 'volumeseries');
  assert.equal(progress.total, 2, 'two editions of volume 1 count as one volume');
  assert.equal(progress.read, 2);
  assert.equal(isSeriesFullyRead(user, 'volumeseries'), true,
    'one read edition per volume means the whole series is read');
  assert.equal(getFullyReadSeriesNames(user).has('volumeseries'), true,
    'the read-series list/read badge must use the same volume rule');
  assert.equal(isSeriesFullyRead(user, 'volumeseries', ['en']), false,
    'a language-scoped check cannot call an all-ru series read when no en volume is read');

  const before = getUserReaderActivitySyncMeta(user).readBooksRev;
  const result = removeReadBooksForSeries(user, 'volumeseries');
  assert.equal(result.removed, 2);
  const after = getUserReaderActivitySyncMeta(user).readBooksRev;
  assert.notEqual(after, before, 'removing a series from read state must advance Android sync revision');
});
