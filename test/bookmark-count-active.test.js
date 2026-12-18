import test from 'node:test';
import assert from 'node:assert/strict';
import { initDb, db, getUserStats } from '../src/db.js';
import { invalidateDuplicatesCache, getBookmarksCount } from '../src/inpx.js';

test('profile bookmarkCount counts only books visible in the bookmark list', () => {
  initDb();
  const user = 'bookmark_count_active_user';
  const bookId = 'bookmark-count-active-book';
  db.prepare('DELETE FROM bookmarks WHERE username = ?').run(user);
  db.prepare('DELETE FROM books WHERE id = ?').run(bookId);
  db.prepare("INSERT OR REPLACE INTO sources (id, name, type, path, enabled) VALUES (9919, 'bookmark-count-src', 'folder', '/tmp/bmc', 1)").run();
  db.prepare(`INSERT INTO books (id, title, authors, title_search, authors_search, genres, ext, lang, archive_name, file_name, deleted, source_id)
    VALUES (?, 'Visible Bookmark Book', 'Author T', 'visible bookmark book', 'author t', 'sf', 'fb2', 'en', '', 'bm.fb2', 0, 9919)`).run(bookId);
  db.prepare('INSERT INTO bookmarks(username, book_id) VALUES (?, ?)').run(user, bookId);

  assert.equal(getBookmarksCount(user), 1);
  assert.equal(getUserStats(user).bookmarkCount, 1);

  db.prepare('UPDATE books SET deleted = 1 WHERE id = ?').run(bookId);
  invalidateDuplicatesCache();
  assert.equal(getBookmarksCount(user), 0, 'the bookmark list hides the deleted book');
  assert.equal(getUserStats(user).bookmarkCount, 0, 'profile counter must match the list it links to');
});
