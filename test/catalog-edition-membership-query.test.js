import test from 'node:test';
import assert from 'node:assert/strict';
import { initDb, db } from '../src/db.js';
import { catalogBooks } from '../src/routes/catalog-editions.js';

function insertEdition(id, ext, genres) {
  db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search,
      genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
      ext, date, lang, keywords, lib_rate, source_id, created_at
    ) VALUES (?, 'Книга запроса', 'Автор Запроса', ?, '', '', 'книга запроса', 'автор запроса',
      '', 0, 'книга запроса', 'автор запроса', '', ?, '', ?, '', 1, ?, 0, ?, '2025-01-01', 'ru', '', 0, 1, '2026-01-01 00:00:00')
  `).run(id, genres, genres, `${id}.${ext}`, id, ext);
}

test('catalogBooks membership lookup uses only the item query, never an exact total count', () => {
  initDb();
  for (const table of ['book_series', 'book_authors', 'book_genres', 'books', 'authors', 'series_catalog', 'genres_catalog']) {
    db.exec(`DELETE FROM ${table}`);
  }
  db.exec('DELETE FROM sources WHERE id = 1');
  db.prepare(`INSERT INTO sources (id, name, type, path, enabled) VALUES (1, 'src', 'folder', '/', 1)`).run();
  insertEdition('query-fb2', 'fb2', 'detective');
  insertEdition('query-epub', 'epub', 'detective');
  db.exec("UPDATE users SET download_format = 'epub' WHERE username = 'admin'");

  const executed = [];
  const originalPrepare = db.prepare;
  db.prepare = function capturePrepare(sql) {
    executed.push(String(sql));
    return originalPrepare.call(db, sql);
  };
  let chosen;
  try {
    chosen = catalogBooks(
      { user: { username: 'admin' } },
      [{ id: 'query-fb2', title: 'Книга запроса', ext: 'fb2', lang: 'ru' }],
      { query: 'detective', field: 'books', langs: [] }
    );
  } finally {
    db.prepare = originalPrepare;
  }

  assert.equal(chosen[0].id, 'query-epub', 'the matching preferred edition is selected');
  const ftsMatchSql = executed.filter((sql) => /books_fts\s+MATCH/i.test(sql));
  assert.deepEqual(ftsMatchSql, [], 'bounded onlyIds membership lookup must not run full-catalog books_fts MATCH scans');
  const pkBoundedSql = executed.filter((sql) =>
    /FROM active_books b/i.test(sql) && /WHERE b\.id IN \(\?/i.test(sql));
  assert.ok(pkBoundedSql.length > 0, 'the PK-bounded onlyIds membership lookup actually ran');
  assert.deepEqual(
    executed.filter((sql) => /\bCOUNT\s*\(/i.test(sql) && !/books_fts_docsize/i.test(sql)
      && !/^SELECT COUNT\(\*\) AS c FROM books$/i.test(sql.replace(/\s+/g, ' ').trim())),
    [],
    'membership lookup must not issue an exact total COUNT (FTS health probes excluded)'
  );
});
