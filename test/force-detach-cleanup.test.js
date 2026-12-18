import test from 'node:test';
import assert from 'node:assert/strict';
import { initDb, db, addSource, forceDetachSourceRowUnsafe } from '../src/db.js';
import { setCoverTone } from '../src/services/cover-tones.js';
import { stopQueryWorker } from '../src/services/query-pool.js';

const USER = 'fd28-user';

function countFor(table, where, ...args) {
  return db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE ${where}`).get(...args).c;
}

test('forceDetachSourceRowUnsafe removes derived rows, cleans orphan catalogs and refreshes counts', async () => {
  initDb();
  const source = addSource({ name: 'force-detach-28', type: 'folder', path: '/tmp/force-detach-28' });
  const survivor = addSource({ name: 'force-detach-survivor-28', type: 'folder', path: '/tmp/force-detach-survivor-28' });
  const removedId = 'fd28-book-removed';
  const survivorId = 'fd28-book-survivor';
  const insertBook = db.prepare(`
    INSERT INTO books (id, title, authors, genres, series, series_no, file_name, archive_name, size, lib_id, ext, lang, source_id)
    VALUES (?, ?, '', '', '', '', ?, '', 10, ?, 'fb2', 'en', ?)
  `);
  try {
    insertBook.run(removedId, 'Force Detach Removed', 'fd28-removed.fb2', removedId, source.id);
    insertBook.run(survivorId, 'Force Detach Survivor', 'fd28-survivor.fb2', survivorId, survivor.id);
    const addAuthor = db.prepare("INSERT INTO authors(name, display_name, sort_name, search_name, book_count) VALUES(?, ?, ?, ?, 2)");
    const addSeries = db.prepare("INSERT INTO series_catalog(name, display_name, sort_name, search_name, book_count) VALUES(?, ?, ?, ?, 2)");
    const addGenre = db.prepare("INSERT INTO genres_catalog(name, display_name, sort_name, search_name, book_count) VALUES(?, ?, ?, ?, 2)");
    const sharedAuthorId = Number(addAuthor.run('fd28 shared author', 'FD28 Shared Author', 'fd28 shared author', 'fd28 shared author').lastInsertRowid);
    const uniqueAuthorId = Number(addAuthor.run('fd28 unique author', 'FD28 Unique Author', 'fd28 unique author', 'fd28 unique author').lastInsertRowid);
    const sharedSeriesId = Number(addSeries.run('fd28 shared series', 'FD28 Shared Series', 'fd28 shared series', 'fd28 shared series').lastInsertRowid);
    const uniqueSeriesId = Number(addSeries.run('fd28 unique series', 'FD28 Unique Series', 'fd28 unique series', 'fd28 unique series').lastInsertRowid);
    const sharedGenreId = Number(addGenre.run('fd28 shared genre', 'FD28 Shared Genre', 'fd28 shared genre', 'fd28 shared genre').lastInsertRowid);
    const uniqueGenreId = Number(addGenre.run('fd28 unique genre', 'FD28 Unique Genre', 'fd28 unique genre', 'fd28 unique genre').lastInsertRowid);

    db.prepare('INSERT INTO book_authors(book_id, author_id) VALUES(?, ?)').run(removedId, sharedAuthorId);
    db.prepare('INSERT INTO book_authors(book_id, author_id) VALUES(?, ?)').run(removedId, uniqueAuthorId);
    db.prepare('INSERT INTO book_authors(book_id, author_id) VALUES(?, ?)').run(survivorId, sharedAuthorId);
    db.prepare('INSERT INTO book_series(book_id, series_id, series_no) VALUES(?, ?, ?)').run(removedId, sharedSeriesId, '1');
    db.prepare('INSERT INTO book_series(book_id, series_id, series_no) VALUES(?, ?, ?)').run(removedId, uniqueSeriesId, '2');
    db.prepare('INSERT INTO book_series(book_id, series_id, series_no) VALUES(?, ?, ?)').run(survivorId, sharedSeriesId, '1');
    db.prepare('INSERT INTO book_genres(book_id, genre_id) VALUES(?, ?)').run(removedId, sharedGenreId);
    db.prepare('INSERT INTO book_genres(book_id, genre_id) VALUES(?, ?)').run(removedId, uniqueGenreId);
    db.prepare('INSERT INTO book_genres(book_id, genre_id) VALUES(?, ?)').run(survivorId, sharedGenreId);

    db.prepare('INSERT INTO book_reviews(book_id, source_id, body) VALUES(?, ?, ?)').run(removedId, source.id, 'review body');
    db.prepare('INSERT INTO book_details_cache(book_id, title, annotation, annotation_resolved) VALUES(?, ?, ?, 1)')
      .run(removedId, 'Force Detach Removed', 'annotation');
    db.prepare('INSERT INTO book_files(book_id, ext, file_name, size) VALUES(?, ?, ?, ?)')
      .run(removedId, 'pdf', 'fd28-removed.pdf', 10);
    setCoverTone(removedId, '#123456', 'data:image/webp;base64,AAAA');
    db.prepare('INSERT INTO read_books(username, book_id) VALUES(?, ?)').run(USER, removedId);
    db.prepare('INSERT INTO reading_positions(username, book_id, position, progress) VALUES(?, ?, ?, ?)')
      .run(USER, removedId, 'p', 50);

    // forceDetachSourceRowUnsafe is async because it awaits orphan cleanup and catalog counts.
    const detached = await forceDetachSourceRowUnsafe(source.id);
    assert.equal(detached, 1, 'source row deleted');
    assert.equal(db.prepare('SELECT 1 FROM sources WHERE id = ?').get(source.id), undefined);
    assert.equal(db.prepare('SELECT 1 FROM books WHERE id = ?').get(removedId), undefined);
    assert.ok(db.prepare('SELECT 1 FROM books WHERE id = ?').get(survivorId), 'other source book untouched');

    for (const table of [
      'book_reviews', 'book_details_cache', 'cover_tones', 'book_authors', 'book_series', 'book_genres', 'book_files'
    ]) {
      assert.equal(countFor(table, 'book_id = ?', removedId), 0, `${table} row removed with the book`);
    }
    assert.deepEqual(db.pragma('foreign_key_check'), [], 'no FK violations after forced detach');

    assert.equal(countFor('read_books', 'book_id = ?', removedId), 1, 'user read mark preserved');
    assert.equal(countFor('reading_positions', 'book_id = ?', removedId), 1, 'user position preserved');
    const ref = db.prepare('SELECT 1 FROM detached_book_refs WHERE old_book_id = ?').get(removedId);
    assert.ok(ref, 'fingerprint stashed for later re-attachment');

    assert.equal(db.prepare('SELECT 1 FROM authors WHERE id = ?').get(uniqueAuthorId), undefined, 'unique author catalog cleaned');
    assert.equal(db.prepare('SELECT 1 FROM series_catalog WHERE id = ?').get(uniqueSeriesId), undefined, 'unique series catalog cleaned');
    assert.equal(db.prepare('SELECT 1 FROM genres_catalog WHERE id = ?').get(uniqueGenreId), undefined, 'unique genre catalog cleaned');
    assert.equal(db.prepare('SELECT book_count AS n FROM authors WHERE id = ?').get(sharedAuthorId)?.n, 1, 'shared author count refreshed');
    assert.equal(db.prepare('SELECT book_count AS n FROM series_catalog WHERE id = ?').get(sharedSeriesId)?.n, 1, 'shared series count refreshed');
    assert.equal(db.prepare('SELECT book_count AS n FROM genres_catalog WHERE id = ?').get(sharedGenreId)?.n, 1, 'shared genre count refreshed');
  } finally {
    for (const sid of [source.id, survivor.id]) {
      for (const table of ['book_reviews', 'book_details_cache', 'book_files']) {
        try { db.prepare(`DELETE FROM ${table} WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)`).run(sid); } catch { /* ignore */ }
      }
      try { db.prepare('DELETE FROM cover_tones WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(sid); } catch { /* ignore */ }
      for (const table of ['book_authors', 'book_series', 'book_genres']) {
        try { db.prepare(`DELETE FROM ${table} WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)`).run(sid); } catch { /* ignore */ }
      }
      try { db.prepare('DELETE FROM books WHERE source_id = ?').run(sid); } catch { /* ignore */ }
      try { db.prepare('DELETE FROM sources WHERE id = ?').run(sid); } catch { /* ignore */ }
    }
    db.prepare('DELETE FROM read_books WHERE username = ?').run(USER);
    db.prepare('DELETE FROM reading_positions WHERE username = ?').run(USER);
    db.prepare('DELETE FROM detached_book_refs').run();
    db.exec('DELETE FROM authors; DELETE FROM series_catalog; DELETE FROM genres_catalog;');
    stopQueryWorker();
  }
});
