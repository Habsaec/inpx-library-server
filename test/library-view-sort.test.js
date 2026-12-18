import test from 'node:test';
import assert from 'node:assert/strict';
import { initDb, db, createUser } from '../src/db.js';
import { getLibraryView, getBookmarksPage, getReadBooksPage } from '../src/inpx.js';

test('read and continue library views honor the selected title/author/series/rating sort', () => {
  initDb();
  const sourceId = 9941;
  db.prepare('INSERT OR IGNORE INTO sources (id, name, type, path, enabled) VALUES (?, ?, ?, ?, 1)')
    .run(sourceId, 'lv-sort-src', 'folder', '/tmp/lv-sort-src');
  const rows = [
    ['lv-alpha', 'Alpha AAA', 'Zed Author', 'zed author', 'alpha aaa', 'Zeta series', 'zeta series', 1, 5],
    ['lv-zulu', 'Zulu ZZZ', 'Alan Author', 'alan author', 'zulu zzz', 'Alpha series', 'alpha series', 1, 4],
    ['lv-mike', 'Mike MMM', 'Mike Author', 'mike author', 'mike mmm', 'Alpha series', 'alpha series', 2, 1]
  ];
  const insert = db.prepare(`INSERT INTO books (
    id, title, authors, genres, series, series_no, title_sort, author_sort, series_sort, series_index,
    file_name, archive_name, size, lib_id, deleted, ext, lang, lib_rate, source_id
  ) VALUES (?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, '', 1000, ?, 0, 'fb2', 'ru', ?, ?)`);
  for (const [id, title, authors, authorSort, titleSort, series, seriesSort, no, rate] of rows) {
    insert.run(id, title, authors, series, String(no), titleSort, authorSort, seriesSort, no, `${id}.fb2`, id, rate, sourceId);
  }
  const readUser = 'lv_sort_read_user';
  const continueUser = 'lv_sort_continue_user';
  const wantUser = 'lv_sort_want_user';
  const ratedUser = 'lv_sort_rated_user';
  createUser({ username: readUser, password: 'ViewSorting1!' });
  createUser({ username: continueUser, password: 'ViewSorting1!' });
  createUser({ username: wantUser, password: 'ViewSorting1!' });
  createUser({ username: ratedUser, password: 'ViewSorting1!' });
  for (const [id, stamp] of [['lv-alpha', '2026-01-01 10:00:00'], ['lv-zulu', '2026-01-02 10:00:00'], ['lv-mike', '2026-01-03 10:00:00']]) {
    db.prepare('INSERT INTO read_books(username, book_id, created_at) VALUES(?, ?, ?)').run(readUser, id, stamp);
    db.prepare('INSERT INTO reading_history(username, book_id, last_opened_at, open_count) VALUES(?, ?, ?, 1)').run(continueUser, id, stamp);
    db.prepare('INSERT INTO bookmarks(username, book_id, created_at) VALUES(?, ?, ?)').run(readUser, id, stamp);
    db.prepare('INSERT INTO want_to_read(username, book_id, created_at) VALUES(?, ?, ?)').run(wantUser, id, stamp);
    db.prepare('INSERT INTO book_ratings(username, book_id, rating, created_at) VALUES(?, ?, 4, ?)').run(ratedUser, id, stamp);
  }
  const ids = (items) => items.map((book) => book.id);
  for (const view of ['read', 'continue']) {
    const username = view === 'read' ? readUser : continueUser;
    assert.deepEqual(ids(getLibraryView(view, { username, sort: 'title' }).items), ['lv-alpha', 'lv-mike', 'lv-zulu'], `${view} title`);
    assert.deepEqual(ids(getLibraryView(view, { username, sort: 'author' }).items), ['lv-zulu', 'lv-mike', 'lv-alpha'], `${view} author`);
    assert.deepEqual(ids(getLibraryView(view, { username, sort: 'series' }).items), ['lv-zulu', 'lv-mike', 'lv-alpha'], `${view} series`);
    assert.deepEqual(ids(getLibraryView(view, { username, sort: 'rating' }).items), ['lv-alpha', 'lv-zulu', 'lv-mike'], `${view} rating`);
    assert.deepEqual(ids(getLibraryView(view, { username, sort: 'recent' }).items), ['lv-mike', 'lv-zulu', 'lv-alpha'], `${view} recent`);
  }
  assert.deepEqual(ids(getReadBooksPage(readUser, { sort: 'title', order: 'desc' }).items), ['lv-zulu', 'lv-mike', 'lv-alpha']);
  assert.deepEqual(ids(getBookmarksPage(readUser, { sort: 'title', order: 'desc' }).items), ['lv-zulu', 'lv-mike', 'lv-alpha']);
  assert.deepEqual(ids(getBookmarksPage(readUser, { sort: 'date', order: 'asc' }).items), ['lv-alpha', 'lv-zulu', 'lv-mike']);
  assert.deepEqual(ids(getLibraryView('want', { username: wantUser, sort: 'series' }).items), ['lv-zulu', 'lv-mike', 'lv-alpha']);
  assert.deepEqual(ids(getLibraryView('rated', { username: ratedUser, sort: 'series' }).items), ['lv-zulu', 'lv-mike', 'lv-alpha']);
});
