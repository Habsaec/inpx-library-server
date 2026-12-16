import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { ZipArchive } from 'archiver';
import { initDb, db, addSource } from '../src/db.js';
import { readBookBuffer, isBookFileMissingError } from '../src/fb2.js';
import { ARCHIVE_ENTRY_NOT_FOUND } from '../src/archives.js';

initDb();

const FB2 = (title) => `<?xml version="1.0" encoding="utf-8"?><FictionBook><description><title-info><book-title>${title}</book-title></title-info></description></FictionBook>`;

function buildZip(entries) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const sink = new Writable({ write(chunk, _enc, cb) { chunks.push(chunk); cb(); } });
    const zip = new ZipArchive({ zlib: { level: 0 } });
    zip.on('error', reject);
    sink.on('finish', () => resolve(Buffer.concat(chunks)));
    zip.pipe(sink);
    for (const { name, data } of entries) zip.append(data, { name });
    zip.finalize();
  });
}

test('a Libruks book packed as <libid>.zip inside a range archive is read from the nested zip', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nested-book-'));
  let source;
  try {
    // The dump keeps its range archives in a folder next to the .inpx, not in its root.
    const archiveDir = path.join(dir, 'Архивы Либрусек');
    fs.mkdirSync(archiveDir);
    const nested = await buildZip([{ name: '65.fb2', data: FB2('Nested') }]);
    const rangeZip = await buildZip([{ name: '65.zip', data: nested }]);
    fs.writeFileSync(path.join(archiveDir, 'fb2-1-100.zip'), rangeZip);

    source = addSource({ name: 'Libruks nested', type: 'folder', path: dir, fastScan: true });
    // The INPX names a nonexistent archive; the book is found by its libId in the range archive.
    const book = { sourceId: source.id, archiveName: 'online.zip', fileName: '65', ext: 'fb2' };
    const buffer = await readBookBuffer(book);
    assert.match(buffer.toString('utf8'), /<book-title>Nested<\/book-title>/);
  } finally {
    if (source) db.prepare('DELETE FROM sources WHERE path = ?').run(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('range fallback ignores covers/images sidecar archives with the same range name', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nested-book-sidecars-'));
  let source;
  try {
    fs.mkdirSync(path.join(dir, 'covers'));
    fs.mkdirSync(path.join(dir, 'Архивы Либрусек'));
    const nested = await buildZip([{ name: '65.fb2', data: FB2('Real book inside nested zip') }]);
    fs.writeFileSync(
      path.join(dir, 'covers', 'f.fb2-1-100.zip'),
      await buildZip([{ name: '65.jpg', data: Buffer.from('cover sidecar, not a book') }])
    );
    fs.writeFileSync(
      path.join(dir, 'Архивы Либрусек', 'f.fb2-1-100.zip'),
      await buildZip([{ name: '65.zip', data: nested }])
    );
    source = addSource({ name: 'Libruks with covers', type: 'folder', path: dir, fastScan: true });
    const buffer = await readBookBuffer({
      sourceId: source.id,
      archiveName: 'online.zip',
      fileName: '65',
      ext: 'fb2'
    });
    assert.match(buffer.toString('utf8'), /Real book inside nested zip/);
  } finally {
    if (source) db.prepare('DELETE FROM sources WHERE id = ?').run(source.id);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a flat range archive still serves its FB2 entries and an unknown libid stays a 404', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nested-book-flat-'));
  let source;
  try {
    const rangeZip = await buildZip([{ name: '7.fb2', data: FB2('Flat') }]);
    fs.writeFileSync(path.join(dir, 'f.fb2-1-10.zip'), rangeZip);
    // A nested zip that holds no book: the archive-entry error, not a silent empty book.
    const emptyNested = await buildZip([{ name: 'README.txt', data: 'no book here' }]);
    fs.writeFileSync(
      path.join(dir, 'f.fb2-11-20.zip'),
      await buildZip([{ name: '12.zip', data: emptyNested }])
    );

    source = addSource({ name: 'Libruks flat', type: 'folder', path: dir, fastScan: true });
    const flat = await readBookBuffer({ sourceId: source.id, archiveName: 'online.zip', fileName: '7', ext: 'fb2' });
    assert.match(flat.toString('utf8'), /<book-title>Flat<\/book-title>/);

    await assert.rejects(
      readBookBuffer({ sourceId: source.id, archiveName: 'online.zip', fileName: '12', ext: 'fb2' }),
      (err) => err?.code === ARCHIVE_ENTRY_NOT_FOUND
    );
    await assert.rejects(
      readBookBuffer({ sourceId: source.id, archiveName: 'online.zip', fileName: '99', ext: 'fb2' }),
      (err) => isBookFileMissingError(err)
    );
  } finally {
    if (source) db.prepare('DELETE FROM sources WHERE path = ?').run(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a corrupt <libid>.zip inside a range archive rejects cleanly with ARCHIVE_ENTRY_NOT_FOUND', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nested-book-corrupt-'));
  let source;
  try {
    const rangeZip = await buildZip([{ name: '42.zip', data: Buffer.from('not a valid zip payload') }]);
    fs.writeFileSync(path.join(dir, 'f.fb2-40-50.zip'), rangeZip);

    source = addSource({ name: 'Libruks corrupt', type: 'folder', path: dir, fastScan: true });
    await assert.rejects(
      readBookBuffer({ sourceId: source.id, archiveName: 'online.zip', fileName: '42', ext: 'fb2' }),
      (err) => err?.code === ARCHIVE_ENTRY_NOT_FOUND
    );
  } finally {
    if (source) db.prepare('DELETE FROM sources WHERE path = ?').run(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
