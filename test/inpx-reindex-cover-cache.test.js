import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ZipArchive } from 'archiver';
import iconv from 'iconv-lite';
import { initDb, db, addSource } from '../src/db.js';
import { rebuildIndex, getBookById } from '../src/inpx.js';
import { stopQueryWorker } from '../src/services/query-pool.js';
import { getOrExtractBookDetails } from '../src/fb2.js';
import { getCoverTones, setCoverTone } from '../src/services/cover-tones.js';
import {
  coverThumbCacheKey, setCachedCoverThumb, getCachedCoverThumb,
  setDiskCachedCoverThumb, getDiskCachedCoverThumb, clearCoverThumbDiskCache,
  invalidateCoverThumbCaches
} from '../src/services/cover.js';

after(() => {
  try { stopQueryWorker(); } catch { /* ignore */ }
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function inpLine({ author, title, libId }) {
  return [`${author}:`, 'sf:', title, '', '', libId, '1000', libId, '0', 'fb2', '2024-01-01', 'en'].join('\x04');
}

function writeInpx(filePath, inps) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(filePath);
    const zip = new ZipArchive();
    out.on('close', resolve);
    zip.on('error', reject);
    zip.pipe(out);
    for (const [name, lines] of Object.entries(inps)) {
      zip.append(iconv.encode(`${lines.map(inpLine).join('\r\n')}\r\n`, 'win1251'), { name });
    }
    zip.finalize();
  });
}

function seedDetailsCache(bookId, annotation) {
  db.prepare(`INSERT OR REPLACE INTO book_details_cache (
      book_id, title, annotation, annotation_is_html, annotation_resolved,
      cover_content_type, cover_data, publish_year, isbn, meta_version
    ) VALUES (?, 'Old Details', ?, 0, 1, 'image/jpeg', ?, 1999, 'old-isbn', 1)`)
    .run(bookId, annotation, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
}

async function seedCoverCaches(bookId) {
  const cacheKey = coverThumbCacheKey(bookId);
  setCachedCoverThumb(cacheKey, 'image/webp', Buffer.from('old-memory-thumb'));
  setCoverTone(bookId, '#123456', 'data:image/webp;base64,OLD');
  setDiskCachedCoverThumb(cacheKey, 'image/webp', Buffer.from('old-disk-thumb'));
  let disk = null;
  for (let i = 0; i < 100; i += 1) {
    disk = await getDiskCachedCoverThumb(cacheKey);
    if (disk?.data?.length) break;
    await sleep(10);
  }
  assert.equal(disk?.data?.toString(), 'old-disk-thumb', 'seeded disk thumbnail');
  assert.equal(getCachedCoverThumb(cacheKey)?.data.toString(), 'old-memory-thumb', 'seeded memory thumbnail');
  assert.equal(getCoverTones([bookId]).get(bookId)?.color, '#123456', 'seeded cover tone');
  return cacheKey;
}

async function assertCoverCachesGone(bookId) {
  const cacheKey = coverThumbCacheKey(bookId);
  assert.equal(getCachedCoverThumb(cacheKey), null, 'memory thumbnail dropped');
  assert.equal(getCoverTones([bookId]).size, 0, 'cover_tones row dropped');
  let disk = null;
  for (let i = 0; i < 100; i += 1) {
    disk = await getDiskCachedCoverThumb(cacheKey);
    if (!disk) break;
    await sleep(10);
  }
  assert.equal(disk, null, 'disk thumbnail dropped');
}

async function cleanupSource(source, dir, bookIds) {
  for (const id of bookIds) invalidateCoverThumbCaches(id);
  if (source) {
    const sid = source.id;
    db.prepare('DELETE FROM cover_tones WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(sid);
    db.prepare('DELETE FROM book_details_cache WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(sid);
    db.prepare('DELETE FROM book_reviews WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(sid);
    db.prepare('DELETE FROM book_authors WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(sid);
    db.prepare('DELETE FROM book_series WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(sid);
    db.prepare('DELETE FROM book_genres WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(sid);
    db.prepare('DELETE FROM books WHERE source_id = ?').run(sid);
    db.prepare('DELETE FROM sources WHERE id = ?').run(sid);
  }
  await clearCoverThumbDiskCache();
  fs.rmSync(dir, { recursive: true, force: true });
}

test('incremental INPX re-read drops stale details cache and cover caches of existing books', async () => {
  initDb();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-inc-cover-audit28-'));
  const inpxPath = path.join(dir, 'lib.inpx');
  let source = null;
  let bookId = '';
  try {
    await writeInpx(inpxPath, { 'main.inp': [{ author: 'Author One', title: 'Cover Audit Book', libId: '101' }] });
    source = addSource({ name: 'INPX incremental cover audit', type: 'inpx', path: inpxPath });
    await rebuildIndex(inpxPath, false, source.id);
    bookId = db.prepare('SELECT id FROM books WHERE source_id = ?').get(source.id).id;
    seedDetailsCache(bookId, 'OLD ANNOTATION FROM OLD ARCHIVE');
    await seedCoverCaches(bookId);

    await sleep(25);
    await writeInpx(inpxPath, { 'main.inp': [{ author: 'Author One', title: 'Cover Audit Book v2', libId: '101' }] });
    const result = await rebuildIndex(inpxPath, true, source.id);
    assert.equal(result.unchangedArchives, 0, 'changed .inp was re-read');
    assert.equal(db.prepare('SELECT title FROM books WHERE id = ?').get(bookId).title, 'Cover Audit Book v2');

    const details = await getOrExtractBookDetails(getBookById(bookId));
    assert.equal(details?.title, 'Cover Audit Book v2', 'details follow the re-read row');
    assert.notEqual(details?.annotation, 'OLD ANNOTATION FROM OLD ARCHIVE', 'old annotation cache is not served');
    const cachedRow = db.prepare('SELECT annotation FROM book_details_cache WHERE book_id = ?').get(bookId);
    assert.notEqual(cachedRow?.annotation, 'OLD ANNOTATION FROM OLD ARCHIVE', 'old details row replaced or dropped');
    await assertCoverCachesGone(bookId);
  } finally {
    await cleanupSource(source, dir, bookId ? [bookId] : []);
  }
});

test('full INPX reindex drops cover tone and disk/memory thumbnails of old source ids', async () => {
  initDb();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-full-cover-audit28-'));
  const inpxPath = path.join(dir, 'lib.inpx');
  let source = null;
  let bookId = '';
  try {
    await writeInpx(inpxPath, { 'main.inp': [{ author: 'Author One', title: 'Cover Audit Book', libId: '201' }] });
    source = addSource({ name: 'INPX full cover audit', type: 'inpx', path: inpxPath });
    await rebuildIndex(inpxPath, false, source.id);
    bookId = db.prepare('SELECT id FROM books WHERE source_id = ?').get(source.id).id;
    await seedCoverCaches(bookId);

    await sleep(25);
    await writeInpx(inpxPath, { 'main.inp': [{ author: 'Author One', title: 'Cover Audit Book', libId: '201' }] });
    await rebuildIndex(inpxPath, false, source.id);
    const idAfter = db.prepare('SELECT id FROM books WHERE source_id = ?').get(source.id)?.id;
    assert.equal(idAfter, bookId, 'INPX source-scoped id stays the same across a full reindex');
    await assertCoverCachesGone(bookId);
  } finally {
    await cleanupSource(source, dir, bookId ? [bookId] : []);
  }
});
