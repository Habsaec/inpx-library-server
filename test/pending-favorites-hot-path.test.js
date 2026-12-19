import test from 'node:test';
import assert from 'node:assert/strict';
import { initDb, db } from '../src/db.js';
import { toggleFavoriteAuthor, toggleFavoriteSeries, updateBookMetadata } from '../src/inpx.js';

function capturePendingFullScans() {
  const original = db.prepare;
  const scans = [];
  db.prepare = function (sql) {
    const text = String(sql);
    if (
      /FROM\s+authors\b[\s\S]{0,200}lower_unicode\((?:name|display_name)\)\s+IN/i.test(text)
      || /FROM\s+series_catalog\b[\s\S]{0,200}lower_unicode\((?:name|display_name)\)\s+IN/i.test(text)
    ) scans.push(text.slice(0, 120));
    return original.call(this, sql);
  };
  return { scans, restore: () => { db.prepare = original; } };
}

test('favorite toggles resolve the touched pending names without full-catalog lower_unicode scans', () => {
  initDb();
  const user = 'pending-hot-toggle-user';
  const author = 'hot pending author';
  const series = 'hot pending series';
  try {
    db.prepare("INSERT OR IGNORE INTO users(username, password_hash, role) VALUES(?, 'x', 'user')").run(user);
    const authorId = Number(db.prepare('INSERT INTO authors(name, display_name) VALUES(?, ?)')
      .run(author, 'Hot Pending Author').lastInsertRowid);
    const seriesId = Number(db.prepare('INSERT INTO series_catalog(name, display_name) VALUES(?, ?)')
      .run(series, 'Hot Pending Series').lastInsertRowid);
    db.prepare('INSERT INTO pending_favorite_authors(username, name) VALUES(?, ?)').run(user, 'Hot Pending Author');
    db.prepare("INSERT INTO pending_favorite_authors(username, name) VALUES(?, 'Hot Missing Author')").run(user);
    db.prepare('INSERT INTO pending_favorite_series(username, name) VALUES(?, ?)').run(user, 'Hot Pending Series');
    db.prepare("INSERT INTO pending_favorite_series(username, name) VALUES(?, 'Hot Missing Series')").run(user);

    const guard = capturePendingFullScans();
    try {
      assert.equal(toggleFavoriteAuthor(user, 'Hot Pending Author'), false,
        'the pending author was resolved first, so the toggle removes it');
      assert.equal(toggleFavoriteSeries(user, 'Hot Pending Series'), false);
    } finally {
      guard.restore();
    }
    assert.deepEqual(guard.scans, [], 'toggles must not scan all authors/series with lower_unicode');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM favorite_authors WHERE username = ?').get(user).n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM favorite_series WHERE username = ?').get(user).n, 0);
    assert.deepEqual(
      db.prepare('SELECT name FROM pending_favorite_authors WHERE username = ? ORDER BY name').all(user).map((r) => r.name),
      ['Hot Missing Author'],
    );
    assert.deepEqual(
      db.prepare('SELECT name FROM pending_favorite_series WHERE username = ? ORDER BY name').all(user).map((r) => r.name),
      ['Hot Missing Series'],
    );
    assert.equal(toggleFavoriteAuthor(user, 'Hot Pending Author'), true);
    assert.equal(db.prepare('SELECT author_id FROM favorite_authors WHERE username = ?').get(user).author_id, authorId);
    assert.equal(toggleFavoriteSeries(user, 'Hot Pending Series'), true);
    assert.equal(db.prepare('SELECT series_id FROM favorite_series WHERE username = ?').get(user).series_id, seriesId);
  } finally {
    db.prepare('DELETE FROM favorite_authors WHERE username = ?').run(user);
    db.prepare('DELETE FROM favorite_series WHERE username = ?').run(user);
    db.prepare('DELETE FROM pending_favorite_authors WHERE username = ?').run(user);
    db.prepare('DELETE FROM pending_favorite_series WHERE username = ?').run(user);
    db.prepare('DELETE FROM users WHERE username = ?').run(user);
    db.prepare('DELETE FROM authors WHERE name = ?').run(author);
    db.prepare('DELETE FROM series_catalog WHERE name = ?').run(series);
  }
});

test('book metadata edit resolves pending favorites only for the authors/series rows it touched', async () => {
  initDb();
  const user = 'pending-hot-edit-user';
  const bookId = 'pending-hot-edit-book';
  const sourceId = 989901;
  try {
    db.prepare("INSERT OR IGNORE INTO users(username, password_hash, role) VALUES(?, 'x', 'user')").run(user);
    db.prepare("INSERT INTO sources(id, name, type, path, enabled) VALUES(?, 'pending hot edit', 'folder', '/', 1)").run(sourceId);
    db.prepare("INSERT INTO books(id, title, authors, deleted, source_id) VALUES(?, 'Old Title', '', 0, ?)").run(bookId, sourceId);
    db.prepare("INSERT INTO pending_favorite_authors(username, name) VALUES(?, 'Edited New Author')").run(user);
    db.prepare("INSERT INTO pending_favorite_authors(username, name) VALUES(?, 'Edited Still Missing')").run(user);
    db.prepare("INSERT INTO pending_favorite_series(username, name) VALUES(?, 'Edited New Series')").run(user);
    db.prepare("INSERT INTO pending_favorite_series(username, name) VALUES(?, 'Edited Missing Series')").run(user);

    const guard = capturePendingFullScans();
    try {
      assert.equal(updateBookMetadata(bookId, {
        title: 'Edited Title',
        authors: 'Edited New Author',
        series: 'Edited New Series',
        seriesNo: '2',
        genres: '',
        lang: 'en',
        date: '',
        keywords: '',
        libRate: '0',
      }), true);
    } finally {
      guard.restore();
    }
    assert.deepEqual(guard.scans, [], 'metadata edit must not scan all authors/series with lower_unicode');
    assert.equal(db.prepare(`
      SELECT COUNT(*) AS n FROM favorite_authors fa JOIN authors a ON a.id = fa.author_id
      WHERE fa.username = ? AND a.name = 'edited new author'
    `).get(user).n, 1);
    assert.equal(db.prepare(`
      SELECT COUNT(*) AS n FROM favorite_series fs JOIN series_catalog s ON s.id = fs.series_id
      WHERE fs.username = ? AND s.name LIKE 'edited new series%'
    `).get(user).n, 1);
    assert.deepEqual(
      db.prepare('SELECT name FROM pending_favorite_authors WHERE username = ?').all(user).map((r) => r.name),
      ['Edited Still Missing'],
    );
    assert.deepEqual(
      db.prepare('SELECT name FROM pending_favorite_series WHERE username = ?').all(user).map((r) => r.name),
      ['Edited Missing Series'],
    );
  } finally {
    await new Promise((resolve) => setTimeout(resolve, 100));
    db.prepare('DELETE FROM favorite_authors WHERE username = ?').run(user);
    db.prepare('DELETE FROM favorite_series WHERE username = ?').run(user);
    db.prepare('DELETE FROM pending_favorite_authors WHERE username = ?').run(user);
    db.prepare('DELETE FROM pending_favorite_series WHERE username = ?').run(user);
    db.prepare('DELETE FROM users WHERE username = ?').run(user);
    db.prepare('DELETE FROM book_authors WHERE book_id = ?').run(bookId);
    db.prepare('DELETE FROM book_series WHERE book_id = ?').run(bookId);
    db.prepare('DELETE FROM book_genres WHERE book_id = ?').run(bookId);
    db.prepare('DELETE FROM books WHERE id = ?').run(bookId);
    db.prepare('DELETE FROM sources WHERE id = ?').run(sourceId);
    db.prepare("DELETE FROM authors WHERE name = 'edited new author'").run();
    db.prepare("DELETE FROM series_catalog WHERE name LIKE 'edited new series%'").run();
  }
});
