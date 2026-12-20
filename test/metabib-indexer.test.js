import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { ZipArchive } from 'archiver';
import { initDb, db, addSource, getSourceById, getMeta } from '../src/db.js';
import { indexMetabib, mapMetabibRecord, isMetabibFilePath } from '../src/metabib-indexer.js';
import { getBookById } from '../src/inpx.js';

initDb();

function jsonl(records) {
  return records.map((record) => (typeof record === 'string' ? record : JSON.stringify(record))).join('\n') + '\n';
}

const BASE_RECORDS = [
  {
    title: 'Foundation', authors: ['Asimov,Isaac'], series: 'Galactic Empire', series_no: '1',
    genres: ['sf', 'classic'], lang: 'en', date: '1951-06-01', size: 1234, ext: 'fb2',
    archive: 'books.zip', file: 'foundation.fb2', deleted: false, libid: 'mb-1'
  },
  {
    title: 'Second Book', authors: 'Doe,Jane', genres: 'detective', lang: 'ru', date: 2004,
    size: 456, ext: '.EPUB', archive: 'books.zip', file: 'second', libid: 'mb-2'
  },
  {
    title: 'Deleted Book', libid: 'mb-3', deleted: true, ext: 'pdf', file: 'deleted.pdf'
  }
];

async function writeZip(file, entries) {
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(file);
    const archive = new ZipArchive({ store: true });
    out.on('close', resolve);
    archive.on('error', reject);
    archive.pipe(out);
    for (const [name, data] of entries) archive.append(data, { name });
    archive.finalize();
  });
}

function cleanupSource(source) {
  if (!source) return;
  for (const table of ['book_details_cache', 'book_authors', 'book_series', 'book_genres']) {
    db.prepare(`DELETE FROM ${table} WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)`).run(source.id);
  }
  db.prepare('DELETE FROM read_books WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(source.id);
  db.prepare('DELETE FROM books WHERE source_id = ?').run(source.id);
  db.prepare('DELETE FROM sources WHERE id = ?').run(source.id);
  db.prepare('DELETE FROM meta WHERE key LIKE ?').run(`metabib_fp_${source.id}`);
}

test('mapMetabibRecord maps JSONL fields to the books schema and reports invalid records', () => {
  const mapped = mapMetabibRecord({
    title: '  Some Title  ', authors: ['A, One', { name: 'B, Two' }], series: 'S', series_no: 3,
    genres: ['g1', 'g2'], lang: 'RU', date: 2020, size: '99', ext: '.fb2',
    archive: 'pack.zip', file: 'dir/book.fb2', deleted: 1, libid: 77
  }, { sourceId: 5 });
  assert.equal(mapped.row.title, 'Some Title');
  assert.equal(mapped.row.authors, 'A, One:B, Two');
  assert.equal(mapped.row.genres, 'g1:g2');
  assert.equal(mapped.row.seriesNo, '3');
  assert.equal(mapped.row.lang, 'ru');
  assert.equal(mapped.row.date, '2020');
  assert.equal(mapped.row.size, 99);
  assert.equal(mapped.row.ext, 'fb2');
  assert.equal(mapped.row.archiveName, 'pack.zip');
  assert.equal(mapped.row.fileName, 'dir/book');
  assert.equal(mapped.row.deleted, 1);
  assert.equal(mapped.row.libId, '77');
  assert.ok(mapped.row.id.startsWith('5:77'));
  assert.ok(mapMetabibRecord({ title: 'No id' }).error);
  assert.ok(mapMetabibRecord({ libid: 'x' }).error);
  assert.ok(mapMetabibRecord(null).error);
  assert.ok(mapMetabibRecord({ title: 'Bad', libid: 'x', file: 'a.bin', ext: 'bin' }).row);
});

test('isMetabibFilePath detects JSONL* extensions and ZIP archives with .jsonl inside', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-metabib-probe-'));
  try {
    assert.equal(await isMetabibFilePath(path.join(dir, 'a.jsonl')), true);
    assert.equal(await isMetabibFilePath(path.join(dir, 'a.jsonl.gz')), true);
    assert.equal(await isMetabibFilePath(path.join(dir, 'a.jsonl.zst')), true);
    assert.equal(await isMetabibFilePath(path.join(dir, 'a.txt')), false);
    const zip = path.join(dir, 'a.zip');
    await writeZip(zip, [['data.jsonl', '{"title":"X"}\n']]);
    assert.equal(await isMetabibFilePath(zip), true);
    const other = path.join(dir, 'b.zip');
    await writeZip(other, [['readme.txt', 'x']]);
    assert.equal(await isMetabibFilePath(other), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('indexMetabib streams .jsonl, skips/logs broken lines, links genres and FTS, preserves user data on incremental update', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-metabib-jsonl-'));
  const file = path.join(dir, 'library.jsonl');
  const records = [
    ...BASE_RECORDS,
    '{"this is broken json',
    JSON.stringify({ libid: 'mb-no-title', file: 'x.fb2' })
  ];
  fs.writeFileSync(file, jsonl(records), 'utf8');
  const source = addSource({ name: 'Metabib JSONL', type: 'metabib', path: file });
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.join(' ')); };
  try {
    const result = await indexMetabib(getSourceById(source.id), { incremental: false });
    assert.equal(result.imported, 3);
    assert.equal(result.skipped, 2);
    assert.equal(result.diagnostics.invalidLines, 2);
    assert.equal(result.diagnostics.invalidSamples.length, 2);
    assert.equal(warnings.filter((w) => w.includes('[metabib]')).length, 2);

    const rows = db.prepare(`SELECT id, title, authors, genres, series, series_no AS seriesNo, lang, date,
      ext, file_name AS fileName, archive_name AS archiveName, size, lib_id AS libId, deleted
      FROM books WHERE source_id = ? ORDER BY lib_id`).all(source.id);
    assert.deepEqual(rows.map((r) => r.libId), ['mb-1', 'mb-2', 'mb-3']);
    const first = rows[0];
    assert.equal(first.title, 'Foundation');
    assert.equal(first.authors, 'Asimov,Isaac');
    assert.equal(first.genres, 'sf:classic');
    assert.equal(first.series, 'Galactic Empire');
    assert.equal(first.seriesNo, '1');
    assert.equal(first.lang, 'en');
    assert.equal(first.date, '1951-06-01');
    assert.equal(first.ext, 'fb2');
    assert.equal(first.fileName, 'foundation');
    assert.equal(first.archiveName, 'books.zip');
    assert.equal(first.size, 1234);
    assert.equal(rows[1].date, '2004-01-01');
    assert.equal(rows[1].ext, 'epub');
    assert.equal(rows[2].deleted, 1);
    assert.deepEqual(
      db.prepare(`SELECT g.name FROM book_genres bg JOIN genres_catalog g ON g.id = bg.genre_id
        WHERE bg.book_id = ? ORDER BY g.name`).all(first.id).map((r) => r.name),
      ['classic', 'sf']
    );
    assert.ok(db.prepare('SELECT 1 FROM books_fts WHERE rowid = (SELECT rowid FROM books WHERE id = ?)').get(first.id));
    assert.equal(getBookById(first.id).title, 'Foundation');
    assert.ok(getMeta(`metabib_fp_${source.id}`));

    // User data is kept when the JSONL file changes (same stable ids) and when fully reindexed.
    db.prepare(`INSERT INTO read_books(username, book_id) VALUES('tester', ?)`).run(first.id);
    db.prepare(`INSERT INTO book_ratings(username, book_id, rating) VALUES('tester', ?, 5)`).run(first.id);

    const unchanged = await indexMetabib(getSourceById(source.id), { incremental: true });
    assert.equal(unchanged.unchanged, true);
    assert.equal(unchanged.imported, 0);

    records[0] = { ...BASE_RECORDS[0], title: 'Foundation Updated', series_no: '2' };
    records[1] = { ...BASE_RECORDS[1], genres: ['detective', 'thriller'] };
    fs.writeFileSync(file, jsonl(records), 'utf8');
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(file, later, later);
    const incremental = await indexMetabib(getSourceById(source.id), { incremental: true });
    assert.equal(incremental.unchanged, false);
    assert.equal(incremental.imported, 3);
    const updated = db.prepare('SELECT title, series_no AS seriesNo FROM books WHERE id = ?').get(first.id);
    assert.equal(updated.title, 'Foundation Updated');
    assert.equal(updated.seriesNo, '2');
    assert.equal(db.prepare('SELECT 1 AS present FROM read_books WHERE username = ? AND book_id = ?').get('tester', first.id)?.present, 1);
    assert.equal(db.prepare('SELECT rating FROM book_ratings WHERE username = ? AND book_id = ?').get('tester', first.id).rating, 5);
    assert.deepEqual(
      db.prepare(`SELECT g.name FROM book_genres bg JOIN genres_catalog g ON g.id = bg.genre_id
        WHERE bg.book_id = ? ORDER BY g.name`).all(rows[1].id).map((r) => r.name),
      ['detective', 'thriller']
    );

    const interrupted = Array.from({ length: 601 }, (_, i) => ({ title: 'Interrupted', libid: 'abort-' + i }));
    fs.writeFileSync(file, jsonl(interrupted));
    let checks = 0;
    await assert.rejects(indexMetabib(getSourceById(source.id), {
      incremental: false,
      control: { throwIfCancelled() { if (++checks === 550) throw new Error('cancelled'); } }
    }), /cancelled/);
    assert.equal(db.prepare('SELECT count(*) AS n FROM books WHERE source_id = ?').get(source.id).n, 3);
    assert.equal(db.prepare('SELECT title FROM books WHERE id = ?').get(first.id)?.title, 'Foundation Updated');

    fs.writeFileSync(file, jsonl([records[1]]) + '\n{broken');
    await indexMetabib(getSourceById(source.id), { incremental: true });
    assert.equal(db.prepare('SELECT title FROM books WHERE id = ?').get(first.id)?.title, 'Foundation Updated');
    fs.writeFileSync(file, '{broken');
    for (const incremental of [true, false]) {
      await assert.rejects(indexMetabib(getSourceById(source.id), { incremental }), /no valid/i);
      assert.equal(db.prepare('SELECT title FROM books WHERE id = ?').get(first.id)?.title, 'Foundation Updated');
    }
    fs.writeFileSync(file, jsonl(records));
    const full = await indexMetabib(getSourceById(source.id), { incremental: false });
    assert.equal(full.imported, 3);
    assert.equal(db.prepare('SELECT 1 AS present FROM read_books WHERE username = ? AND book_id = ?').get('tester', first.id)?.present, 1);
    assert.equal(db.prepare('SELECT rating FROM book_ratings WHERE username = ? AND book_id = ?').get('tester', first.id).rating, 5);
  } finally {
    console.warn = originalWarn;
    cleanupSource(source);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('indexMetabib streams .jsonl.gz, .jsonl.zst (when available) and .zip with .jsonl inside', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-metabib-formats-'));
  const sources = [];
  try {
    const gzPath = path.join(dir, 'books.jsonl.gz');
    fs.writeFileSync(gzPath, zlib.gzipSync(Buffer.from(jsonl([
      { title: 'Gzip Book', libid: 'gz-1', authors: 'Gz,Author', ext: 'fb2' }
    ])), 'utf8'));
    const gzSource = addSource({ name: 'Metabib GZ', type: 'metabib', path: gzPath });
    sources.push(gzSource);
    const gzResult = await indexMetabib(gzSource, { incremental: false });
    assert.equal(gzResult.imported, 1);
    assert.equal(db.prepare('SELECT title FROM books WHERE source_id = ?').get(gzSource.id).title, 'Gzip Book');

    if (typeof zlib.zstdCompressSync === 'function' && typeof zlib.createZstdDecompress === 'function') {
      const zstPath = path.join(dir, 'books.jsonl.zst');
      fs.writeFileSync(zstPath, zlib.zstdCompressSync(Buffer.from(jsonl([
        { title: 'Zstd Book', libid: 'zst-1', ext: 'fb2' }
      ])), 'utf8'));
      const zstSource = addSource({ name: 'Metabib ZST', type: 'metabib', path: zstPath });
      sources.push(zstSource);
      const zstResult = await indexMetabib(zstSource, { incremental: false });
      assert.equal(zstResult.imported, 1);
      assert.equal(db.prepare('SELECT title FROM books WHERE source_id = ?').get(zstSource.id).title, 'Zstd Book');
    }

    const zipPath = path.join(dir, 'books.zip');
    await writeZip(zipPath, [
      ['readme.txt', 'ignore me'],
      ['nested/data.jsonl', jsonl([{ title: 'Zip Book', libid: 'zip-1', ext: 'fb2' }])]
    ]);
    const zipSource = addSource({ name: 'Metabib ZIP', type: 'metabib', path: zipPath });
    sources.push(zipSource);
    const zipResult = await indexMetabib(zipSource, { incremental: false });
    assert.equal(zipResult.imported, 1);
    assert.equal(db.prepare('SELECT title FROM books WHERE source_id = ?').get(zipSource.id).title, 'Zip Book');

    fs.writeFileSync(gzPath, 'bad gzip');
    await assert.rejects(indexMetabib(getSourceById(gzSource.id), { incremental: false }));
    assert.equal(db.prepare('SELECT title FROM books WHERE source_id = ?').get(gzSource.id)?.title, 'Gzip Book');

    // Unsupported extension and missing JSONL inside ZIP give clear errors.
    const bad = path.join(dir, 'books.txt');
    fs.writeFileSync(bad, 'nope');
    const badSource = addSource({ name: 'Metabib bad', type: 'metabib', path: bad });
    sources.push(badSource);
    await assert.rejects(() => indexMetabib(badSource, { incremental: false }), /Unsupported metabib source format/);
    const emptyZip = path.join(dir, 'empty.zip');
    await writeZip(emptyZip, [['readme.txt', 'x']]);
    const emptySource = addSource({ name: 'Metabib empty zip', type: 'metabib', path: emptyZip });
    sources.push(emptySource);
    await assert.rejects(() => indexMetabib(emptySource, { incremental: false }), /contains no \.jsonl/);
  } finally {
    for (const source of sources) cleanupSource(source);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('missing Metabib book never reads its extensionless neighbour', async () => {
  const root = fs.mkdtempSync(path.join(process.env.DATA_DIR, 'mb-'));
  const file = path.join(root, 'catalog.jsonl');
  fs.writeFileSync(file, jsonl([{ title: 'Book', file: 'a.fb2' }]));
  fs.writeFileSync(path.join(root, 'a'), 'unrelated');
  const source = addSource({ type: 'metabib', name: 'Loose', path: file });
  await indexMetabib(source);
  const book = getBookById(db.prepare('SELECT id FROM books WHERE source_id=?').get(source.id).id);
  const { readBookBuffer } = await import('../src/fb2.js');
  await assert.rejects(readBookBuffer(book), { code: 'BOOK_FILE_MISSING' });
});
