import test from 'node:test';
import assert from 'node:assert/strict';
import { initDb, db } from '../src/db.js';
import { opdsQuery } from '../src/inpx.js';
import { opdsAcquisitions } from '../src/opds-common.js';
import { resetBookFilesProbe } from '../src/download-formats.js';

function resetCatalog() {
  initDb();
  for (const table of ['book_files', 'book_genres', 'book_series', 'book_authors', 'books', 'authors', 'series_catalog', 'genres_catalog']) {
    try { db.exec(`DELETE FROM ${table}`); } catch { /* optional table */ }
  }
  db.exec('DELETE FROM sources WHERE id = 1');
  db.prepare("INSERT INTO sources (id, name, type, path, enabled) VALUES (1, 'opds-audit', 'folder', '/nonexistent-opds-src', 1)").run();
  resetBookFilesProbe();
}

function insertBook(id, title, authors, ext = 'fb2') {
  db.prepare(`INSERT INTO books (
    id, title, authors, genres, series, series_no, title_sort, author_sort, series_sort, series_index,
    title_search, authors_search, series_search, genres_search, keywords_search,
    file_name, archive_name, size, lib_id, deleted, ext, date, lang, keywords, lib_rate, source_id
  ) VALUES (?, ?, ?, 'sf', '', '', ?, '', '', 0, ?, '', '', '', '', ?, '', 100, ?, 0, ?, '2026-11-01', 'ru', '', 0, 1)`)
    .run(id, title, authors, title.toLowerCase(), title.toLowerCase(), `${id}.${ext}`, id, ext);
}

test('OPDS author prefix counters count preferred author keys once', () => {
  resetCatalog();
  const insertAuthor = db.prepare('INSERT INTO authors (name, display_name, sort_name, search_name, book_count) VALUES (?, ?, ?, ?, ?)');
  const insertBookAuthor = db.prepare('INSERT INTO book_authors (book_id, author_id) VALUES (?, ?)');
  const insertBookGenre = db.prepare('INSERT INTO book_genres (book_id, genre_id) VALUES (?, ?)');
  const sfId = Number(db.prepare("INSERT INTO genres_catalog (name, display_name, sort_name, search_name) VALUES ('sf','SF','sf','sf')").run().lastInsertRowid);
  const aliasA = Number(insertAuthor.run('alias,one', 'Alias One', 'alias one', 'alias one', 1).lastInsertRowid);
  const aliasB = Number(insertAuthor.run('alias,1', 'Alias One', 'alias one', 'alias one', 1).lastInsertRowid);
  for (const [i, aid] of [[1, aliasA], [2, aliasB]]) {
    insertBook(`al${i}`, `Alias Work ${i}`, i === 1 ? 'Alias,One' : 'Alias,1');
    insertBookAuthor.run(`al${i}`, aid);
    insertBookGenre.run(`al${i}`, sfId);
  }
  for (let i = 0; i < 55; i += 1) {
    const aid = Number(insertAuthor.run(`alpha,${i}`, `Alpha ${i}`, `alpha ${i}`, `alpha ${i}`, 1).lastInsertRowid);
    insertBook(`aa${i}`, `Alpha Work ${i}`, `Alpha,${i}`);
    insertBookAuthor.run(`aa${i}`, aid);
    insertBookGenre.run(`aa${i}`, sfId);
  }
  const genreRoot = opdsQuery('authors', '', 0, 'sf');
  assert.equal(genreRoot.find((x) => x.prefix === 'a')?.count, 56, 'only preferred alias row counts under the genre prefix');
  const plainRoot = opdsQuery('authors', '', 0, '');
  assert.equal(plainRoot.find((x) => x.prefix === 'a')?.count, 56, 'plain author prefix counter also counts preferred rows once');
  assert.equal(opdsQuery('authors', 'alias', 0, 'sf').length, 1, 'author leaf feed still merges aliases');
});

test('OPDS acquisitions do not duplicate stored PDF/TXT extras already in available formats', () => {
  resetCatalog();
  insertBook('fb2-extra', 'Extra formats', 'Author,One', 'fb2');
  db.prepare("INSERT INTO book_files (book_id, ext, file_name, size) VALUES ('fb2-extra','pdf','extra-pdf',123), ('fb2-extra','txt','extra-txt',45)").run();
  resetBookFilesProbe();
  const links = opdsAcquisitions({ id: 'fb2-extra', ext: 'fb2', archiveName: '' }, { size: 100 });
  const formats = links.map((link) => String(link.href).split('format=').pop());
  assert.equal(formats.filter((format) => format === 'pdf').length <= 1, true, 'PDF appears at most once');
  assert.equal(formats.filter((format) => format === 'txt').length <= 1, true, 'TXT appears at most once');
  assert.equal(new Set(formats).size, formats.length, 'each format has one acquisition link');
});
