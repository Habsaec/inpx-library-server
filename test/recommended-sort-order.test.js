import test from 'node:test';
import assert from 'node:assert/strict';
import { initDb, db, createUser } from '../src/db.js';
import { getRecommendedLibraryViewAsync, invalidateRecommendationsCache } from '../src/services/recommendations.js';
import { stopQueryWorker } from '../src/services/query-pool.js';

function insertBook({ id, title, authors, seriesNo, date, libRate }) {
  db.prepare(`
    INSERT INTO books (id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search, genres_search, keywords_search,
      file_name, archive_name, size, lib_id, deleted, ext, date, lang, keywords, lib_rate, source_id)
    VALUES (?, ?, ?, 'sf', 'Saga', ?, ?, '', 'saga', ?, '', '', '', '', '', ?, 'a.zip', 1000, ?, 0, 'fb2', ?, 'ru', '', ?, 9521)
  `).run(id, title, authors, seriesNo, title.toLowerCase(), seriesNo, `${id}.fb2`, id, date, libRate);
}

test('recommended view honors title/author/series/recent/rating sorts and order', async (t) => {
  initDb();
  t.after(() => stopQueryWorker());
  const username = 'recommended_sort_user';
  createUser({ username, password: 'RecSortPass1!' });
  db.prepare("INSERT OR REPLACE INTO sources (id, name, type, path, enabled) VALUES (9521, 'rec-sort', 'folder', '/tmp/rec-sort', 1)").run();
  const seriesId = Number(db.prepare(`
    INSERT INTO series_catalog (name, display_name, sort_name, search_name, book_count)
    VALUES ('saga', 'Saga', 'saga', 'saga', 4)
  `).run().lastInsertRowid);
  const authorNames = { 'rec-sort-a': 'Alpha Author', 'rec-sort-b': 'Zulu Author', 'rec-sort-c': 'Mike Author', 'rec-sort-d': 'Bravo Author' };
  const books = {
    'rec-sort-a': { title: 'Alpha Book', seriesNo: '3', date: '2026-01-01', libRate: 3 },
    'rec-sort-b': { title: 'Bravo Book', seriesNo: '1', date: '2026-01-04', libRate: 3 },
    'rec-sort-c': { title: 'Charlie Book', seriesNo: '2', date: '2026-01-03', libRate: 5 },
    'rec-sort-d': { title: 'Delta Book', seriesNo: '4', date: '2026-01-02', libRate: 4 },
  };
  for (const [id, spec] of Object.entries(books)) {
    insertBook({ id, authors: authorNames[id], ...spec });
    const authorId = Number(db.prepare(`
      INSERT INTO authors (name, display_name, sort_name, search_name, book_count)
      VALUES (?, ?, ?, ?, 1)
    `).run(id.replace('rec-sort-', 'author-'), authorNames[id], authorNames[id].toLowerCase(), authorNames[id].toLowerCase()).lastInsertRowid);
    db.prepare('INSERT INTO book_authors (book_id, author_id) VALUES (?, ?)').run(id, authorId);
    db.prepare('INSERT INTO book_series (book_id, series_id, series_no) VALUES (?, ?, ?)').run(id, seriesId, spec.seriesNo);
  }
  db.prepare('INSERT INTO favorite_series(username, series_id) VALUES(?, ?)').run(username, seriesId);
  invalidateRecommendationsCache(username);
  const base = await getRecommendedLibraryViewAsync({ username, page: 1, pageSize: 20 }, { waitMs: 20_000 });
  assert.equal(base.computing, false);
  assert.deepEqual(new Set(base.items.map((b) => b.id)), new Set(Object.keys(books)), 'all four favorites-series books are in the pool');

  const ids = (sort, order) => getRecommendedLibraryViewAsync(
    { username, page: 1, pageSize: 20, sort, order }, { waitMs: 20_000 }
  ).then((r) => r.items.map((b) => b.id));
  assert.deepEqual(await ids('title', 'asc'), ['rec-sort-a', 'rec-sort-b', 'rec-sort-c', 'rec-sort-d']);
  assert.deepEqual(await ids('title', 'desc'), ['rec-sort-d', 'rec-sort-c', 'rec-sort-b', 'rec-sort-a']);
  assert.deepEqual(await ids('author', 'asc'), ['rec-sort-a', 'rec-sort-d', 'rec-sort-c', 'rec-sort-b']);
  assert.deepEqual(await ids('series', 'asc'), ['rec-sort-b', 'rec-sort-c', 'rec-sort-a', 'rec-sort-d']);
  assert.deepEqual(await ids('recent', 'desc'), ['rec-sort-b', 'rec-sort-c', 'rec-sort-d', 'rec-sort-a']);
  assert.deepEqual(await ids('recent', 'asc'), ['rec-sort-a', 'rec-sort-d', 'rec-sort-c', 'rec-sort-b']);
  assert.deepEqual(await ids('rating', 'desc'), ['rec-sort-c', 'rec-sort-d', 'rec-sort-a', 'rec-sort-b']);
});
