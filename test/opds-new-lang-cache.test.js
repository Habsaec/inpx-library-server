import test from 'node:test';
import assert from 'node:assert/strict';
import { initDb, db, createUser } from '../src/db.js';
import { setUserContentLangs } from '../src/user-content-langs.js';
import { ADDED_AT_PRED } from '../src/inpx-following.js';
import { getRecentArrivals } from '../src/inpx.js';
import { getOpdsNewBooks } from '../src/opds-feeds.js';
import { clearPageDataCache } from '../src/services/cache.js';

test('first-added prefix check preserves the original 10-character date filter', () => {
  const match = db.prepare(`
    SELECT CASE WHEN ${ADDED_AT_PRED('b')} THEN 1 ELSE 0 END AS current,
           CASE WHEN created_at IS NOT NULL AND LENGTH(TRIM(created_at)) >= 10
             AND SUBSTR(created_at, 1, 10) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
           THEN 1 ELSE 0 END AS previous
    FROM (SELECT ? AS created_at) b
  `);
  for (const value of [null, '', '2026', '2026-01-0', '2026-01-01', '2026-01-01 01:02:03',
    '2026-01-01T10:20:30Z', ' 2026-01-01', '2026-01-01 ', '2026/01/01', '2026-1x-09', '2026-99-99']) {
    const row = match.get(value);
    assert.equal(row.current, row.previous, String(value));
  }
});

function reset() {
  initDb();
  clearPageDataCache();
  db.prepare("DELETE FROM books WHERE id IN ('opds-cache-ru', 'opds-cache-en')").run();
  db.prepare("INSERT OR IGNORE INTO sources (id, name, type, path, enabled) VALUES (9912, 'opds-cache-src', 'folder', '/opds-cache', 1)").run();
  const insert = db.prepare(`
    INSERT INTO books (id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search, genres_search,
      keywords_search, file_name, archive_name, size, lib_id, deleted, ext, date, lang,
      keywords, lib_rate, source_id, created_at)
    VALUES (?, ?, 'Author', '', '', '', ?, '', '', 0, ?, '', '', '', '', ?, 'a.zip', 1, ?, 0, 'fb2', '', ?, '', 0, 9912, '2026-01-01 10:00:00')
  `);
  insert.run('opds-cache-ru', 'Русская книга', 'русская книга', 'русская книга', 'opds-cache-ru.fb2', 'opds-cache-ru', 'ru');
  insert.run('opds-cache-en', 'English book', 'english book', 'english book', 'opds-cache-en.fb2', 'opds-cache-en', 'en');
}

test('OPDS new-books blocked-language cache key cannot poison the unfiltered feed cache', async () => {
  reset();
  try {
    createUser({ username: 'opds_cache_user', password: 'OpdsCachePass1!' });
    setUserContentLangs('opds_cache_user', ['ru']);

    for (const opts of [
      { pageSize: 1, page: 2, sort: 'title' },
      { pageSize: 1, page: 1, sort: 'rating', lang: 'ru' },
      { pageSize: 1, page: 3, sort: 'recent' },
    ]) {
      const feed = await getOpdsNewBooks('', opts);
      assert.deepEqual(feed, getRecentArrivals(opts));
    }
    const blocked = await getOpdsNewBooks('opds_cache_user', { sort: 'recent', lang: 'en' });
    assert.equal(blocked.total, 0, 'a language outside saved content languages is blocked');
    const open = await getOpdsNewBooks('', { sort: 'recent', lang: '' });
    assert.equal(open.total, 2, 'the blocked request must not poison the shared unrestricted cache entry');

    clearPageDataCache();
    const openFirst = await getOpdsNewBooks('', { sort: 'recent', lang: '' });
    assert.equal(openFirst.total, 2);
    const blockedAfter = await getOpdsNewBooks('opds_cache_user', { sort: 'recent', lang: 'en' });
    assert.equal(blockedAfter.total, 0, 'the unrestricted cache entry must not leak into a blocked language scope');
  } finally {
    clearPageDataCache();
    db.prepare("DELETE FROM books WHERE id IN ('opds-cache-ru', 'opds-cache-en')").run();
  }
});
