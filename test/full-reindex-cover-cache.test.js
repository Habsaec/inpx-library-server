import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { initDb, db, addSource, getSourceById } from '../src/db.js';
import { indexFolder } from '../src/folder-indexer.js';
import { indexCalibre } from '../src/calibre-indexer.js';
import { forgetCalibreSource } from '../src/calibre.js';
import { config } from '../src/config.js';
import { getCachedCoverThumb, setCachedCoverThumb } from '../src/services/cover.js';
import { getCoverTones, setCoverTone } from '../src/services/cover-tones.js';
import { createCalibreLibrary, TINY_JPEG } from './calibre-fixture.js';

initDb();

function coverThumbDiskFile(bookId) {
  const hash = crypto.createHash('sha1').update(String(bookId).trim()).digest('hex');
  return path.join(config.dataDir, 'cover-thumb-cache', hash.slice(0, 2), `${hash}.webp`);
}

/** Seed the memory thumb, disk thumb and cover tone a reader would have cached for a book. */
function seedCachedCover(bookId) {
  setCachedCoverThumb(bookId, 'image/webp', Buffer.from('old-memory-thumb'));
  setCoverTone(bookId, '#123456', 'data:image/webp;base64,AAAA');
  const diskFile = coverThumbDiskFile(bookId);
  fs.mkdirSync(path.dirname(diskFile), { recursive: true });
  fs.writeFileSync(diskFile, Buffer.from('old-disk-thumb'));
  assert.equal(getCachedCoverThumb(bookId)?.data.toString(), 'old-memory-thumb');
  assert.equal(getCoverTones([bookId]).get(bookId)?.color, '#123456');
  assert.equal(fs.existsSync(diskFile), true);
  return diskFile;
}

async function waitForGone(filePath, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!fs.existsSync(filePath)) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return !fs.existsSync(filePath);
}

async function assertCachedCoverGone(bookId, diskFile) {
  assert.equal(getCachedCoverThumb(bookId), null, 'in-memory thumbnail is dropped');
  assert.equal(getCoverTones([bookId]).size, 0, 'cover_tones row is dropped');
  assert.equal(await waitForGone(diskFile), true, 'disk thumbnail is dropped');
}

test('full folder reindex invalidates cached cover thumbnails and tones of old books', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cover-invalidate-folder-'));
  const file = path.join(dir, 'Author One - Story.fb2');
  const source = addSource({ name: 'cover-invalidation-folder', type: 'folder', path: dir, fastScan: true });
  let diskFile = '';
  try {
    fs.writeFileSync(file, '<FictionBook>old cover bytes</FictionBook>');
    await indexFolder(getSourceById(source.id), { incremental: false });
    const first = db.prepare('SELECT id, size FROM books WHERE source_id = ?').get(source.id);
    assert.ok(first, 'folder book indexed');
    diskFile = seedCachedCover(first.id);

    // Full pass after the cover file changed: the folder id is reused (same path).
    fs.writeFileSync(file, '<FictionBook>new and longer cover bytes</FictionBook>');
    const result = await indexFolder(getSourceById(source.id), { incremental: false });
    assert.equal(result.imported, 1);
    const changed = db.prepare('SELECT id, size FROM books WHERE source_id = ?').get(source.id);
    assert.equal(changed.id, first.id);
    assert.notEqual(changed.size, first.size, 'book was re-read');
    await assertCachedCoverGone(first.id, diskFile);
  } finally {
    if (diskFile) fs.rmSync(diskFile, { force: true });
    db.prepare('DELETE FROM cover_tones WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(source.id);
    db.prepare('DELETE FROM books WHERE source_id = ?').run(source.id);
    db.prepare('DELETE FROM sources WHERE id = ?').run(source.id);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('full Calibre reindex invalidates cached cover thumbnails and tones of changed books', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cover-invalidate-calibre-'));
  const lib = createCalibreLibrary(dir);
  let source = null;
  let diskFile = '';
  try {
    const added = lib.addBook({
      title: 'Cover Book', authors: [['Cover Author', 'Cover Author']],
      formats: [{ format: 'FB2' }], cover: TINY_JPEG
    });
    source = addSource({ name: 'cover-invalidation-calibre', type: 'calibre', path: dir });
    await indexCalibre(getSourceById(source.id), { incremental: false });
    const first = db.prepare('SELECT id, title FROM books WHERE source_id = ?').get(source.id);
    assert.ok(first, 'Calibre book indexed');
    diskFile = seedCachedCover(first.id);

    fs.writeFileSync(path.join(dir, added.path, 'cover.jpg'), Buffer.concat([TINY_JPEG, Buffer.from('changed-cover')]));
    lib.renameBook(added.id, 'Cover Book Changed');
    await indexCalibre(getSourceById(source.id), { incremental: false });
    const changed = db.prepare('SELECT id, title FROM books WHERE source_id = ?').get(source.id);
    assert.equal(changed.id, first.id, 'Calibre uuid keeps the book id');
    assert.equal(changed.title, 'Cover Book Changed');
    await assertCachedCoverGone(first.id, diskFile);
  } finally {
    lib.close();
    if (diskFile) fs.rmSync(diskFile, { force: true });
    if (source) {
      db.prepare('DELETE FROM cover_tones WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(source.id);
      db.prepare('DELETE FROM book_details_cache WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(source.id);
      db.prepare('DELETE FROM book_files WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(source.id);
      db.prepare('DELETE FROM book_authors WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(source.id);
      db.prepare('DELETE FROM book_series WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(source.id);
      db.prepare('DELETE FROM book_genres WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(source.id);
      db.pragma('foreign_keys = OFF');
      db.prepare('DELETE FROM books WHERE source_id = ?').run(source.id);
      db.pragma('foreign_keys = ON');
      db.prepare('DELETE FROM calibre_book_state WHERE source_id = ?').run(source.id);
      db.prepare('DELETE FROM sources WHERE id = ?').run(source.id);
      forgetCalibreSource(source.id);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
