import test from 'node:test';
import assert from 'node:assert/strict';
import { initDb, db, deleteUser } from '../src/db.js';
import { hashPassword } from '../src/auth.js';
import { exportUsersBackup, importUsersBackup } from '../src/services/user-backup.js';
import { resolvePendingFavorites } from '../src/services/pending-favorites.js';

test('admin users JSON backup round-trips favorites waiting for an unindexed catalog', () => {
  initDb();
  const user = 'ubufav_pending_user';
  const author = 'Ubufav Pending Author';
  const series = 'Ubufav Pending Series';
  try { deleteUser(user); } catch { /* absent */ }
  db.prepare('DELETE FROM authors WHERE name = ?').run(author);
  db.prepare('DELETE FROM series_catalog WHERE name = ?').run(series);
  try {
    const summary = importUsersBackup({
      version: 1,
      users: [{
        username: user,
        passwordHash: hashPassword('UbufavPass1!'),
        role: 'user',
        favoriteAuthors: [author],
        favoriteSeries: [series],
      }],
    });
    assert.equal(summary.created, 1);
    assert.equal(summary.favorites, 2);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM pending_favorite_authors WHERE username = ? AND name = ?').get(user, author).n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM pending_favorite_series WHERE username = ? AND name = ?').get(user, series).n, 1);

    const exported = exportUsersBackup();
    const row = exported.users.find((item) => item.username === user);
    assert.deepEqual(row?.favoriteAuthors, [author]);
    assert.deepEqual(row?.favoriteSeries, [series]);

    db.prepare(`INSERT INTO authors (name, display_name, sort_name, search_name, book_count) VALUES (?, ?, ?, ?, 1)`)
      .run(author, author, author.toLowerCase(), author.toLowerCase());
    db.prepare(`INSERT INTO series_catalog (name, display_name, sort_name, search_name, book_count) VALUES (?, ?, ?, ?, 1)`)
      .run(series, series, series.toLowerCase(), series.toLowerCase());
    resolvePendingFavorites(user);
    assert.equal(db.prepare(`
      SELECT COUNT(*) AS n FROM favorite_authors fa JOIN authors a ON a.id = fa.author_id
      WHERE fa.username = ? AND a.name = ?
    `).get(user, author).n, 1);
    assert.equal(db.prepare(`
      SELECT COUNT(*) AS n FROM favorite_series fs JOIN series_catalog s ON s.id = fs.series_id
      WHERE fs.username = ? AND s.name = ?
    `).get(user, series).n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM pending_favorite_authors WHERE username = ?').get(user).n, 0);
  } finally {
    deleteUser(user);
    db.prepare('DELETE FROM authors WHERE name = ?').run(author);
    db.prepare('DELETE FROM series_catalog WHERE name = ?').run(series);
  }
});

test('pending favorite names resolve via author display name and canonical series key', () => {
  initDb();
  const user = 'ubufav_display_user';
  const authorName = 'ubufavcanonical,author';
  const authorDisplay = 'Ubufav Display Author';
  const seriesCanonical = 'ubufav РІРѕР№РЅР° Рё РјРёСЂ';
  const seriesPending = 'Ubufav Р’РѕР№РЅР° Рё РјРёСЂ';
  try { deleteUser(user); } catch { /* absent */ }
  db.prepare('DELETE FROM authors WHERE name = ?').run(authorName);
  db.prepare('DELETE FROM series_catalog WHERE name = ?').run(seriesCanonical);
  try {
    importUsersBackup({
      version: 1,
      users: [{
        username: user,
        passwordHash: hashPassword('UbufavPass1!'),
        role: 'user',
        favoriteAuthors: [authorDisplay],
        favoriteSeries: [seriesPending],
      }],
    });
    db.prepare('INSERT INTO authors (name, display_name, sort_name, search_name, book_count) VALUES (?, ?, ?, ?, 1)')
      .run(authorName, authorDisplay, 'ubufav display author', 'ubufav display author');
    db.prepare('INSERT INTO series_catalog (name, display_name, sort_name, search_name, book_count) VALUES (?, ?, ?, ?, 1)')
      .run(seriesCanonical, seriesPending, seriesCanonical, seriesCanonical);
    resolvePendingFavorites(user);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM favorite_authors fa JOIN authors a ON a.id = fa.author_id WHERE fa.username = ? AND a.name = ?').get(user, authorName).n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM favorite_series fs JOIN series_catalog s ON s.id = fs.series_id WHERE fs.username = ? AND s.name = ?').get(user, seriesCanonical).n, 1);
  } finally {
    deleteUser(user);
    db.prepare('DELETE FROM authors WHERE name = ?').run(authorName);
    db.prepare('DELETE FROM series_catalog WHERE name = ?').run(seriesCanonical);
  }
});

test('pending resolver prefers exact canonical names and folds Unicode case', () => {
  initDb();
  const user = 'ubufav_precedence_user';
  const exactName = 'ubufav leo tolstoy';
  const shadowName = 'ubufav,tolstoy';
  const seriesKey = 'ubufav war and peace';
  const seriesShadow = 'ubufav,war';
  try { deleteUser(user); } catch { /* absent */ }
  db.prepare('DELETE FROM authors WHERE name IN (?, ?)').run(exactName, shadowName);
  db.prepare('DELETE FROM series_catalog WHERE name IN (?, ?)').run(seriesKey, seriesShadow);
  try {
    importUsersBackup({
      version: 1,
      users: [{
        username: user,
        passwordHash: hashPassword('UbufavPass1!'),
        role: 'user',
        favoriteAuthors: [exactName],
        favoriteSeries: ['Ubufav War And Peace'],
      }],
    });
    const shadowId = Number(db.prepare('INSERT INTO authors (name, display_name, sort_name, search_name, book_count) VALUES (?, ?, ?, ?, 1)')
      .run(shadowName, exactName, exactName, exactName).lastInsertRowid);
    const exactId = Number(db.prepare('INSERT INTO authors (name, display_name, sort_name, search_name, book_count) VALUES (?, ?, ?, ?, 1)')
      .run(exactName, 'Exact Author', exactName, exactName).lastInsertRowid);
    assert.notEqual(shadowId, exactId);
    const seriesShadowId = Number(db.prepare('INSERT INTO series_catalog (name, display_name, sort_name, search_name, book_count) VALUES (?, ?, ?, ?, 1)')
      .run(seriesShadow, 'Ubufav War And Peace', seriesShadow, seriesShadow).lastInsertRowid);
    const seriesExactId = Number(db.prepare('INSERT INTO series_catalog (name, display_name, sort_name, search_name, book_count) VALUES (?, ?, ?, ?, 1)')
      .run(seriesKey, 'Exact Series', seriesKey, seriesKey).lastInsertRowid);
    assert.notEqual(seriesShadowId, seriesExactId);

    const result = resolvePendingFavorites(user);
    assert.deepEqual(result, { authors: 1, series: 1 });
    assert.equal(db.prepare('SELECT author_id FROM favorite_authors WHERE username = ?').get(user).author_id, exactId);
    assert.equal(db.prepare('SELECT series_id FROM favorite_series WHERE username = ?').get(user).series_id, seriesExactId);

    // Case-insensitive canonical author name acceptance (same as user-backup).
    importUsersBackup({
      version: 1,
      users: [{
        username: user,
        passwordHash: hashPassword('UbufavPass1!'),
        role: 'user',
        favoriteAuthors: ['UBUFAV CYR,LEV'],
      }],
    });
    const cyrId = Number(db.prepare('INSERT INTO authors (name, display_name, sort_name, search_name, book_count) VALUES (?, ?, ?, ?, 1)')
      .run('ubufav cyr,lev', 'Ubufav Cyr Author', 'ubufav cyr,lev', 'ubufav cyr,lev').lastInsertRowid);
    resolvePendingFavorites(user);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM favorite_authors fa JOIN authors a ON a.id = fa.author_id WHERE fa.username = ? AND a.id = ?').get(user, cyrId).n, 1);
  } finally {
    deleteUser(user);
    db.prepare('DELETE FROM authors WHERE name IN (?, ?, ?)').run(exactName, shadowName, 'ubufav cyr,lev');
    db.prepare('DELETE FROM series_catalog WHERE name IN (?, ?)').run(seriesKey, seriesShadow);
  }
});
