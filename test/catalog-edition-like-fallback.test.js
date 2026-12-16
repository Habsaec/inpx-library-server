import test from 'node:test';
import assert from 'node:assert/strict';
import { initDb, db } from '../src/db.js';
import { searchBooks } from '../src/inpx.js';
import { catalogBooks } from '../src/routes/catalog-editions.js';

test('*contains membership lookup uses onlyIds directly beyond the global candidate cap', () => {
  initDb();
  for (const table of ['book_series', 'book_authors', 'book_genres', 'books', 'authors', 'series_catalog', 'genres_catalog']) {
    db.exec(`DELETE FROM ${table}`);
  }
  db.exec('DELETE FROM sources WHERE id = 1');
  db.prepare(`INSERT INTO sources (id, name, type, path, enabled) VALUES (1, 'src', 'folder', '/', 1)`).run();

  // More than the LIKE fallback cap (10 001) of unrelated matching rows come first.
  db.exec(`
    WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 10001)
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search,
      genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
      ext, date, lang, keywords, lib_rate, source_id, created_at
    )
    SELECT printf('dummy-like-%05d', x), 'Думми', 'Думми Автор', '', '', '', 'думми', 'думми автор',
      '', 0, 'needle dummy', '', '', 'needle', '', printf('dummy-like-%05d.fb2', x), '', 1,
      printf('dummy-like-%05d', x), 0, 'fb2', '2025-01-01', 'ru', '', 0, 1, '2020-01-01 00:00:00'
    FROM n
  `);

  const insertTarget = db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search,
      genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
      ext, date, lang, keywords, lib_rate, source_id, created_at
    ) VALUES (?, 'Целевая работа', 'Целевой Автор', 'needle', '', '', 'целевая работа', 'целевой автор',
      '', 0, 'целевая работа', 'целевой автор', '', 'needle', '', ?, '', 1, ?, 0, ?, '2025-01-01', 'ru', '', 0, 1, '2026-01-01 00:00:00')
  `);
  insertTarget.run('target-fb2', 'target-fb2.fb2', 'target-fb2', 'fb2');
  insertTarget.run('target-epub', 'target-epub.epub', 'target-epub', 'epub');

  // Force the LIKE fallback (no FTS prefix collector): the first 10 001 rowids win
  // the global collection and both target editions are beyond the cap.
  db.prepare("INSERT INTO meta (key, value) VALUES ('books_fts_dirty', '1') ON CONFLICT(key) DO UPDATE SET value = '1'").run();

  const direct = searchBooks({
    query: '*needle', field: 'all', page: 1, pageSize: 10,
    sort: 'title', order: '', totalMode: 'omit', allowTypoRetry: false,
    groupEditions: false, onlyIds: ['target-epub']
  });
  assert.deepEqual(direct.items.map((book) => book.id), ['target-epub']);

  db.exec("UPDATE users SET download_format = 'epub' WHERE username = 'admin'");
  const chosen = catalogBooks(
    { user: { username: 'admin' } },
    [{ id: 'target-fb2', title: 'Целевая работа', ext: 'fb2', lang: 'ru' }],
    { query: '*needle', field: 'books', langs: [] }
  );
  assert.equal(chosen[0].id, 'target-epub', 'catalogBooks can select a matching *needle replacement');
});
