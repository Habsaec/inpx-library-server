import test from 'node:test';
import assert from 'node:assert/strict';
import { initDb, db, createUser } from '../src/db.js';
import { setUserContentLangs } from '../src/user-content-langs.js';
import { getOpdsNewBooks } from '../src/opds-feeds.js';
import { clearPageDataCache } from '../src/services/cache.js';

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

test('OPDS new-books blocked-language cache key cannot poison the unfiltered feed cache', () => {
  reset();
  try {
    createUser({ username: 'opds_cache_user', password: 'OpdsCachePass1!' });
    setUserContentLangs('opds_cache_user', ['ru']);

    const blocked = getOpdsNewBooks('opds_cache_user', { sort: 'recent', lang: 'en' });
    assert.equal(blocked.total, 0, 'a language outside saved content languages is blocked');
    const open = getOpdsNewBooks('', { sort: 'recent', lang: '' });
    assert.equal(open.total, 2, 'the blocked request must not poison the shared unrestricted cache entry');

    clearPageDataCache();
    const openFirst = getOpdsNewBooks('', { sort: 'recent', lang: '' });
    assert.equal(openFirst.total, 2);
    const blockedAfter = getOpdsNewBooks('opds_cache_user', { sort: 'recent', lang: 'en' });
    assert.equal(blockedAfter.total, 0, 'the unrestricted cache entry must not leak into a blocked language scope');
  } finally {
    clearPageDataCache();
    db.prepare("DELETE FROM books WHERE id IN ('opds-cache-ru', 'opds-cache-en')").run();
  }
});
