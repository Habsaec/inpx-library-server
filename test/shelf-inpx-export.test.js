import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import unzipper from 'unzipper';
import express from 'express';
import iconv from 'iconv-lite';
import {
  initDb, db, addSource, getSourceById, createShelf, addBookToShelf,
  getVisibleShelfById, getVisibleShelfBooks, setSetting
} from '../src/db.js';
import { indexFolder } from '../src/folder-indexer.js';
import { getBookById, getBooksByIds, rebuildIndex } from '../src/inpx.js';
import { registerDownloadRoutes } from '../src/routes/download.js';
import { streamShelfInpxExport } from '../src/shelf-inpx-export.js';

initDb();

function sampleFb2(title) {
  return `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0"><description><title-info><book-title>${title}</book-title></title-info></description><body><section><p>Body of ${title}</p></section></body></FictionBook>`;
}

async function openZipEntries(buf) {
  const directory = await unzipper.Open.buffer(buf);
  const map = new Map();
  for (const file of directory.files) {
    if (file.type === 'Directory') continue;
    map.set(file.path, await file.buffer());
  }
  return map;
}

test('GET /api/shelves/:id/export-inpx streams books.zip + valid .inpx that round-trips through rebuildIndex', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-shelf-export-'));
  const libraryDir = path.join(root, 'library');
  const exportDir = path.join(root, 'exported');
  fs.mkdirSync(libraryDir);
  fs.mkdirSync(exportDir);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const file1 = path.join(libraryDir, 'first.fb2');
  const file2 = path.join(libraryDir, 'missing.fb2');
  const original1 = sampleFb2('Первая книга полки');
  fs.writeFileSync(file1, original1);
  fs.writeFileSync(file2, sampleFb2('Пропавшая книга'));
  const folderSource = addSource({ name: 'Shelf export source', type: 'folder', path: libraryDir });
  await indexFolder(folderSource, { incremental: false });
  const rows = db.prepare('SELECT id FROM books WHERE source_id = ? ORDER BY title').all(folderSource.id);
  assert.equal(rows.length, 2);
  const originalBook = [...getBooksByIds(rows.map((r) => r.id)).values()].find((b) => b.title.includes('Первая'));
  assert.ok(originalBook);
  // A shelf can exceed the SQLite host parameter limit.
  const large = Array.from({ length: 33000 }, (_, i) => 'missing-' + i);
  large.push(originalBook.id);
  assert.equal(getBooksByIds(large).get(originalBook.id)?.id, originalBook.id);
  const shelfId = createShelf('admin', 'Моя полка');
  for (const row of rows) addBookToShelf(shelfId, row.id);
  // Missing on disk after indexing: export must skip it like batch ZIP.
  fs.unlinkSync(file2);

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = { username: String(req.get('x-test-user') || 'admin'), role: 'admin' };
    next();
  });
  registerDownloadRoutes(app);
  app.use((err, req, res, _next) => {
    res.status(err?.code === 'BOOK_FILE_MISSING' ? 404 : 500).send(err?.code || err?.message || 'error');
  });
  const server = await new Promise((resolve) => {
    const listener = http.createServer(app).listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;

  assert.equal((await fetch(`${base}/api/shelves/${shelfId}/export-inpx`, { headers: { 'x-test-user': 'other' } })).status, 404);
  assert.equal((await fetch(`${base}/api/shelves/999999/export-inpx`)).status, 404);

  const res = await fetch(`${base}/api/shelves/${shelfId}/export-inpx`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /application\/zip/);
  assert.match(res.headers.get('content-disposition') || '', /attachment/i);
  assert.equal(res.headers.get('x-export-books-requested'), '2');
  const outerBuf = Buffer.from(await res.arrayBuffer());
  assert.equal(outerBuf.subarray(0, 2).toString('ascii'), 'PK');
  const outerEntries = await openZipEntries(outerBuf);
  const inpxName = [...outerEntries.keys()].find((name) => name.endsWith('.inpx'));
  assert.ok(inpxName, `outer ZIP has <shelf-slug>.inpx: ${[...outerEntries.keys()].join(', ')}`);
  assert.ok(outerEntries.has('books.zip'), 'outer ZIP has books.zip');
  assert.ok(!outerEntries.has('books-2.zip'));

  const inpxBuf = outerEntries.get(inpxName);
  const inpxEntries = await openZipEntries(inpxBuf);
  assert.ok(inpxEntries.has('version.info'));
  assert.ok(inpxEntries.has('collection.info'));
  assert.ok(inpxEntries.has('structure.info'));
  assert.ok(inpxEntries.has('shelf.inp'));
  const inpText = iconv.decode(inpxEntries.get('shelf.inp'), 'win1251');
  const lines = inpText.trim().split(/\r?\n/).filter(Boolean);
  assert.equal(lines.length, 1, 'missing book is skipped from INPX');
  assert.ok(lines[0].includes('\u0004'), 'INPX fields are separated by 0x04');
  const fields = lines[0].split('\u0004');
  assert.equal(fields.length, 15);
  assert.equal(fields[0], '');
  assert.equal(fields[2], 'Первая книга полки');
  assert.equal(fields[9], 'fb2');
  assert.equal(fields[14], 'books.zip');
  const structure = inpxEntries.get('structure.info').toString('ascii');
  assert.match(structure, /FOLDER/);

  // Extract into a library directory and verify that our own INPX indexer parses it back.
  const booksZipPath = path.join(exportDir, 'books.zip');
  fs.writeFileSync(booksZipPath, outerEntries.get('books.zip'));
  const inpxPath = path.join(exportDir, 'exported.inpx');
  fs.writeFileSync(inpxPath, inpxBuf);
  const inpxSource = addSource({ name: 'Exported INPX', type: 'inpx', path: inpxPath });
  try {
    await rebuildIndex(inpxPath, false, inpxSource.id);
    const exportedRows = db.prepare('SELECT id, title, ext, archive_name AS archiveName, file_name AS fileName, lang FROM books WHERE source_id = ?').all(inpxSource.id);
    assert.equal(exportedRows.length, 1);
    assert.equal(exportedRows[0].title, 'Первая книга полки');
    assert.equal(exportedRows[0].ext, 'fb2');
    assert.equal(exportedRows[0].archiveName, 'books.zip');
    const exportedBook = getBookById(exportedRows[0].id);
    assert.ok(exportedBook);
    const { readBookBuffer } = await import('../src/fb2.js');
    const roundTripBuffer = await readBookBuffer(exportedBook);
    assert.ok(roundTripBuffer.toString('utf8').includes('Body of Первая книга полки'));
  } finally {
    for (const table of ['book_details_cache', 'book_authors', 'book_series', 'book_genres']) {
      db.prepare(`DELETE FROM ${table} WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)`).run(inpxSource.id);
    }
    db.prepare('DELETE FROM books WHERE source_id = ?').run(inpxSource.id);
    db.prepare('DELETE FROM sources WHERE id = ?').run(inpxSource.id);
  }

  db.prepare('UPDATE books SET title = ?, authors = ? WHERE id = ?').run('日本語', '夏目漱石', originalBook.id);
  const unicode = await fetch(base + '/api/shelves/' + shelfId + '/export-inpx');
  const bundle = await openZipEntries(Buffer.from(await unicode.arrayBuffer()));
  fs.writeFileSync(inpxPath, bundle.get(inpxName));
  const unicodeSource = addSource({ name: 'Unicode', type: 'inpx', path: inpxPath });
  await rebuildIndex(inpxPath, false, unicodeSource.id);
  assert.deepEqual(db.prepare('SELECT title, authors FROM books WHERE source_id=?').get(unicodeSource.id),
    { title: '日本語', authors: '夏目漱石' });
  assert.match(bundle.get('skipped.txt').toString(), /Пропавшая книга/);

  // OverwriteFB2Info applies in memory to exported entries too, without changing the source file.
  db.prepare('UPDATE books SET title = ? WHERE id = ?').run('Экспортное название', originalBook.id);
  setSetting('overwrite_fb2_info', '1');
  try {
    const patchedRes = await fetch(`${base}/api/shelves/${shelfId}/export-inpx`);
    assert.equal(patchedRes.status, 200);
    const patchedOuter = await openZipEntries(Buffer.from(await patchedRes.arrayBuffer()));
    const patchedBooks = await openZipEntries(patchedOuter.get('books.zip'));
    const fb2Buf = [...patchedBooks.entries()].find(([name]) => name.endsWith('.fb2'))?.[1];
    assert.match(fb2Buf.toString('utf8'), /<book-title>Экспортное название<\/book-title>/);
    assert.deepEqual(fs.readFileSync(file1), Buffer.from(original1), 'source FB2 on disk is untouched');
  } finally {
    setSetting('overwrite_fb2_info', '0');
  }
  fs.unlinkSync(file1);
  for (const id of [shelfId, createShelf('admin', 'Empty')]) {
    const empty = await fetch(base + '/api/shelves/' + id + '/export-inpx');
    assert.equal(empty.status, 422);
    assert.equal(empty.headers.has('content-disposition'), false);
    assert.equal((await empty.json()).code, 'BATCH_NO_BOOKS');
    const web = await fetch(base + '/api/shelves/' + id + '/export-inpx', { headers: { Accept: 'text/html' } });
    assert.equal(web.status, 422);
    assert.match(await web.text(), /нет доступных книг|no books available/i);
  }
});

test('streamShelfInpxExport splits large books into numbered volumes and updates FOLDER references', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-shelf-volume-'));
  const source = addSource({ name: 'Volume source', type: 'folder', path: dir });
  const previousLimit = process.env.INPX_EXPORT_VOLUME_BYTES;
  process.env.INPX_EXPORT_VOLUME_BYTES = '100000';
  try {
    fs.writeFileSync(path.join(dir, 'one日本.fb2'), sampleFb2('Volume One ' + 'A'.repeat(700)));
    fs.writeFileSync(path.join(dir, 'two.fb2'), sampleFb2('Volume Two ' + 'B'.repeat(700)));
    await indexFolder(source, { incremental: false });
    const books = db.prepare('SELECT id FROM books WHERE source_id = ? ORDER BY title').all(source.id)
      .map((r) => getBookById(r.id));
    const chunks = [];
    const { Writable } = await import('node:stream');
    const output = new Writable({ write(chunk, _enc, cb) { chunks.push(Buffer.from(chunk)); cb(); } });
    const broken = new Writable({ write(_chunk, _enc, cb) { cb(new Error('client disconnected')); } });
    await assert.rejects(streamShelfInpxExport({ id: 1, name: 'Abort' }, books, broken), /client disconnected/);
    const result = await streamShelfInpxExport({ id: 1, name: 'Volumes' }, books, output);
    assert.equal(result.included, 2);
    assert.equal(result.volumes.length, 1, 'books fit into one volume under a large limit');
    // Force a split by using a smaller threshold than one book's content.
    process.env.INPX_EXPORT_VOLUME_BYTES = '1';
    const chunks2 = [];
    const output2 = new Writable({ write(chunk, _enc, cb) { chunks2.push(Buffer.from(chunk)); cb(); } });
    const result2 = await streamShelfInpxExport({ id: 1, name: 'Volumes' }, books, output2);
    assert.equal(result2.volumes.length, 2);
    const outer = await openZipEntries(Buffer.concat(chunks2));
    assert.ok(outer.has('books.zip'));
    assert.ok(outer.has('books-2.zip'));
    assert.ok(outer.has('Volumes.inpx'));
    const inpx = await openZipEntries(outer.get('Volumes.inpx'));
    const fields = inpx.get('shelf.inp').toString('utf8').trim().split(/\r?\n/).map((l) => l.split('\u0004'));
    assert.deepEqual([...new Set(fields.map((f) => f[14]))].sort(), ['books-2.zip', 'books.zip']);
    // Each row's archive actually contains its referenced file+ext.
    for (const f of fields) {
      const archive = await openZipEntries(outer.get(f[14]));
      assert.ok(archive.has(`${f[5]}.${f[9]}`), `volume ${f[14]} has ${f[5]}.${f[9]}`);
    }
  } finally {
    if (previousLimit === undefined) delete process.env.INPX_EXPORT_VOLUME_BYTES;
    else process.env.INPX_EXPORT_VOLUME_BYTES = previousLimit;
    for (const table of ['book_details_cache', 'book_authors', 'book_series', 'book_genres']) {
      db.prepare(`DELETE FROM ${table} WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)`).run(source.id);
    }
    db.prepare('DELETE FROM books WHERE source_id = ?').run(source.id);
    db.prepare('DELETE FROM sources WHERE id = ?').run(source.id);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
