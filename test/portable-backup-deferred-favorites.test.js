import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initDb, db, addSource, getSourceById } from '../src/db.js';
import { writePortableBackupFile, importPortableBackup } from '../src/services/portable-backup.js';
import { toggleFavoriteAuthor, toggleFavoriteSeries } from '../src/inpx.js';
import { indexCalibre } from '../src/calibre-indexer.js';
import { forgetCalibreSource } from '../src/calibre.js';
import { createCalibreLibrary } from './calibre-fixture.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pbk-favorites-'));
const USER = 'pbk-fav-user';
const AUTHOR_NAME = 'pending author';
const SERIES_NAME = 'pending series';
const CREATED_AT = '2021-02-03 04:05:06';

initDb();

function cleanupUser() {
  db.prepare('DELETE FROM favorite_authors WHERE username = ?').run(USER);
  db.prepare('DELETE FROM favorite_series WHERE username = ?').run(USER);
  db.prepare('DELETE FROM pending_favorite_authors WHERE username = ?').run(USER);
  db.prepare('DELETE FROM pending_favorite_series WHERE username = ?').run(USER);
  db.prepare('DELETE FROM users WHERE username = ?').run(USER);
}

function cleanupCatalog() {
  db.prepare('DELETE FROM authors WHERE name = ?').run(AUTHOR_NAME);
  db.prepare('DELETE FROM series_catalog WHERE name = ?').run(SERIES_NAME);
}

test('portable restore keeps favorites by name until indexing creates the catalog rows', async () => {
  const backupFile = path.join(tmp, 'favorites.jsonl.gz');
  const pendingBackupFile = path.join(tmp, 'pending-favorites.jsonl.gz');
  let libDir = '';
  let lib = null;
  let source = null;
  try {
    db.prepare("INSERT OR IGNORE INTO users(username, password_hash, role) VALUES(?, 'x', 'user')").run(USER);
    const authorId = Number(db.prepare('INSERT INTO authors(name) VALUES(?)').run(AUTHOR_NAME).lastInsertRowid);
    const seriesId = Number(db.prepare('INSERT INTO series_catalog(name) VALUES(?)').run(SERIES_NAME).lastInsertRowid);
    db.prepare('INSERT INTO favorite_authors(username, author_id, created_at) VALUES(?, ?, ?)').run(USER, authorId, CREATED_AT);
    db.prepare('INSERT INTO favorite_series(username, series_id, created_at) VALUES(?, ?, ?)').run(USER, seriesId, CREATED_AT);
    await writePortableBackupFile(backupFile, { appVersion: 'test' });

    // Clean install: the account and the catalog are gone.
    cleanupUser();
    cleanupCatalog();
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM authors WHERE name = ?').get(AUTHOR_NAME).c, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM series_catalog WHERE name = ?').get(SERIES_NAME).c, 0);

    const dry = await importPortableBackup(backupFile, { dryRun: true });
    assert.equal(dry.users.created, 1);
    assert.equal(dry.favorites, 2, 'dry run previews both favorites');
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM pending_favorite_authors WHERE username = ?').get(USER).c, 0,
      'dry run writes no pending rows');

    const summary = await importPortableBackup(backupFile);
    assert.equal(summary.users.created, 1);
    assert.equal(summary.favorites, 2, 'both favorites were persisted, as pending rows');
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM favorite_authors WHERE username = ?').get(USER).c, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM favorite_series WHERE username = ?').get(USER).c, 0);
    assert.deepEqual(
      db.prepare('SELECT name, created_at FROM pending_favorite_authors WHERE username = ?').get(USER),
      { name: AUTHOR_NAME, created_at: CREATED_AT }
    );
    assert.deepEqual(
      db.prepare('SELECT name, created_at FROM pending_favorite_series WHERE username = ?').get(USER),
      { name: SERIES_NAME, created_at: CREATED_AT }
    );

    // Still unindexed: pending favorites travel with the next backup instead of disappearing.
    const pendingCounts = await writePortableBackupFile(pendingBackupFile, { appVersion: 'test' });
    assert.ok(pendingCounts.fav_author >= 1 && pendingCounts.fav_series >= 1, 'pending favorites are exported');
    cleanupUser();
    const roundTrip = await importPortableBackup(pendingBackupFile);
    assert.equal(roundTrip.favorites, 2);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM pending_favorite_authors WHERE username = ?').get(USER).c, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM pending_favorite_series WHERE username = ?').get(USER).c, 1);

    // Indexing a Calibre book creates the author / series rows and applies the pending favorites.
    libDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pbk-fav-calibre-'));
    lib = createCalibreLibrary(libDir);
    lib.addBook({
      title: 'Pending Favorite Book', authors: [['Pending Author', 'Pending Author']],
      series: 'Pending Series', formats: [{ format: 'FB2' }]
    });
    source = addSource({ name: 'deferred-favorites-calibre', type: 'calibre', path: libDir });
    await indexCalibre(getSourceById(source.id), { incremental: false });

    assert.ok(db.prepare('SELECT 1 FROM authors WHERE name = ?').get(AUTHOR_NAME), 'index created the author row');
    assert.ok(db.prepare('SELECT 1 FROM series_catalog WHERE name = ?').get(SERIES_NAME), 'index created the series row');
    assert.deepEqual(
      db.prepare(`
        SELECT a.name AS name, fa.created_at AS createdAt
        FROM favorite_authors fa JOIN authors a ON a.id = fa.author_id
        WHERE fa.username = ?
      `).all(USER),
      [{ name: AUTHOR_NAME, createdAt: CREATED_AT }]
    );
    assert.deepEqual(
      db.prepare(`
        SELECT s.name AS name, fs.created_at AS createdAt
        FROM favorite_series fs JOIN series_catalog s ON s.id = fs.series_id
        WHERE fs.username = ?
      `).all(USER),
      [{ name: SERIES_NAME, createdAt: CREATED_AT }]
    );
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM pending_favorite_authors WHERE username = ?').get(USER).c, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM pending_favorite_series WHERE username = ?').get(USER).c, 0);
  } finally {
    lib?.close();
    if (source) {
      db.prepare('DELETE FROM book_details_cache WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(source.id);
      db.prepare('DELETE FROM book_files WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(source.id);
      db.prepare('DELETE FROM book_authors WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(source.id);
      db.prepare('DELETE FROM book_series WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(source.id);
      db.prepare('DELETE FROM book_genres WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(source.id);
      db.prepare('DELETE FROM books WHERE source_id = ?').run(source.id);
      db.prepare('DELETE FROM calibre_book_state WHERE source_id = ?').run(source.id);
      db.prepare('DELETE FROM sources WHERE id = ?').run(source.id);
      forgetCalibreSource(source.id);
    }
    cleanupUser();
    cleanupCatalog();
    if (libDir) fs.rmSync(libDir, { recursive: true, force: true });
  }
});

test('a favorite toggle resolves pending favorites before choosing the new state', () => {
  const user = 'pbk-toggle-user';
  const author = 'toggle pending author';
  const series = 'toggle pending series';
  try {
    db.prepare("INSERT OR IGNORE INTO users(username, password_hash, role) VALUES(?, 'x', 'user')").run(user);
    const authorId = Number(db.prepare('INSERT INTO authors(name) VALUES(?)').run(author).lastInsertRowid);
    db.prepare('INSERT INTO series_catalog(name) VALUES(?)').run(series);
    db.prepare('INSERT INTO pending_favorite_authors(username, name) VALUES(?, ?)').run(user, author);
    db.prepare('INSERT INTO pending_favorite_series(username, name) VALUES(?, ?)').run(user, series);

    assert.equal(toggleFavoriteAuthor(user, 'Toggle Pending Author'), false,
      'the pending author was already a favorite, so toggling mirrors removing it');
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM favorite_authors WHERE username = ?').get(user).c, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM pending_favorite_authors WHERE username = ?').get(user).c, 0);
    assert.equal(toggleFavoriteSeries(user, 'Toggle Pending Series'), false);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM favorite_series WHERE username = ?').get(user).c, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM pending_favorite_series WHERE username = ?').get(user).c, 0);

    // A later toggle still adds normally.
    assert.equal(toggleFavoriteAuthor(user, 'Toggle Pending Author'), true);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM favorite_authors WHERE username = ? AND author_id = ?').get(user, authorId).c, 1);
    assert.equal(toggleFavoriteSeries(user, 'Toggle Pending Series'), true);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM favorite_series WHERE username = ?').get(user).c, 1);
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
