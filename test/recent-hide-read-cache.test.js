import test from 'node:test';
import assert from 'node:assert/strict';
import { initDb, db, createUser, setUserHideRead } from '../src/db.js';
import { getRecentArrivals, searchCatalog } from '../src/inpx.js';
import { getCachedPageData, invalidateUserPageCaches } from '../src/services/cache.js';

test('marking a book read drops the recent-total memo and hide-read page caches for the user', () => {
  initDb();
  db.prepare("INSERT INTO sources (id, name, type, path, enabled) VALUES (1, 'hide-read-recent', 'folder', '/', 1)").run();
  const insert = db.prepare(`
    INSERT INTO books (id, title, authors, title_sort, author_sort, deleted, source_id, created_at, lang, ext, file_name)
    VALUES (?, ?, 'Author', ?, 'author', 0, 1, ?, 'ru', 'fb2', ?)
  `);
  insert.run('hr-a', 'Hide Read A', 'hide a', '2026-03-18 10:00:00', 'hr-a.fb2');
  insert.run('hr-b', 'Hide Read B', 'hide b', '2026-03-19 10:00:00', 'hr-b.fb2');
  insert.run('hr-c', 'Hide Read C', 'hide c', '2026-03-20 10:00:00', 'hr-c.fb2');
  const user = 'hide_read_recent_user';
  createUser({ username: user, password: 'HideReadPass1!' });
  setUserHideRead(user, true);

  const before = getRecentArrivals({ groupEditions: true, page: 1, pageSize: 24, sort: 'recent', hideReadUser: user });
  assert.equal(before.total, 3);
  assert.equal(before.items.length, 3);
  const browseBefore = searchCatalog({ query: '', page: 1, pageSize: 24, field: 'all', sort: 'title', groupEditions: true, hideReadUser: user });
  assert.equal(browseBefore.total, 3);

  db.prepare('INSERT INTO read_books(username, book_id) VALUES(?, ?)').run(user, 'hr-c');
  invalidateUserPageCaches(user);
  const after = getRecentArrivals({ groupEditions: true, page: 1, pageSize: 24, sort: 'recent', hideReadUser: user });
  assert.equal(after.total, 2, 'the memoized total must be recomputed after the read-state change');
  assert.equal(after.items.length, 2);
  assert.equal(after.items.some((book) => book.id === 'hr-c'), false);
  const browseAfter = searchCatalog({ query: '', page: 1, pageSize: 24, field: 'all', sort: 'title', groupEditions: true, hideReadUser: user });
  assert.equal(browseAfter.total, 2, 'the separate browse total memo must not keep the pre-read count');
  assert.equal(browseAfter.items.length, 2);

  const recentKey = `library:recent:grouped:sort:recent::f:x:r:${user}:page:1:size:24`;
  const catalogKey = `catalog:v5:books:title:::0:::0:::0:false::p1:r:${user}`;
  const apiKey = `api:catalog:v4:books:title:::0:::0:::0:false::p1:s24:r:${user}`;
  assert.equal(getCachedPageData(recentKey, () => 'old-recent'), 'old-recent');
  assert.equal(getCachedPageData(catalogKey, () => 'old-catalog'), 'old-catalog');
  assert.equal(getCachedPageData(apiKey, () => 'old-api'), 'old-api');
  invalidateUserPageCaches(user);
  assert.equal(getCachedPageData(recentKey, () => 'new-recent'), 'new-recent');
  assert.equal(getCachedPageData(catalogKey, () => 'new-catalog'), 'new-catalog');
  assert.equal(getCachedPageData(apiKey, () => 'new-api'), 'new-api');
});
