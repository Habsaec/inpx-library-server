import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { performance } from 'node:perf_hooks';
import { ZipArchive } from 'archiver';
import {
  addSource,
  db,
  getMeta,
  getSourceById,
  initDb,
  setMeta,
  updateSourceIndexedAt
} from '../src/db.js';
import { indexFolder, scanContainerArchives } from '../src/folder-indexer.js';
import { getOrExtractBookDetails } from '../src/fb2.js';
import { getBookById } from '../src/inpx.js';
import { findSidecarOpfPath, isFolderBookFileName } from '../src/folder-sidecar-meta.js';
import {
  invalidateFolderBookCovers,
  scheduleCoverInvalidation,
  startFolderWatcher,
  stopFolderWatcher
} from '../src/services/folder-watcher.js';
import { TINY_JPEG } from './calibre-fixture.js';

initDb();

function buildZip(entries, { level = 6 } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const sink = new Writable({
      write(chunk, _enc, cb) { chunks.push(chunk); cb(); }
    });
    const zip = new ZipArchive({ zlib: { level } });
    zip.on('error', reject);
    sink.on('finish', () => resolve(Buffer.concat(chunks)));
    zip.pipe(sink);
    for (const { name, data } of entries) zip.append(data, { name });
    zip.finalize();
  });
}

function removeSource(sourceId, dir) {
  if (sourceId) db.prepare('DELETE FROM sources WHERE id = ?').run(sourceId);
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
}

async function waitFor(predicate, timeoutMs) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return predicate();
}

const FBZ_XML = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns:l="http://www.w3.org/1999/xlink">
  <description>
    <title-info>
      <author><first-name>Ivan</first-name><last-name>Petrov</last-name></author>
      <book-title>FBZ Book</book-title>
      <annotation><p>FBZ annotation body ${'details '.repeat(80)}</p></annotation>
      <coverpage><image l:href="#cover"/></coverpage>
    </title-info>
    <publish-info><year>2003</year><isbn>978-5-17-090433-0</isbn></publish-info>
  </description>
  <body><section><p>Hello from compressed FBZ</p></section></body>
  <binary id="cover" content-type="image/jpeg">${TINY_JPEG.toString('base64')}</binary>
</FictionBook>`;

test('compressed .fbz details decode the inner FB2 (annotation, cover, publish info)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbz-details-'));
  let source;
  try {
    fs.writeFileSync(
      path.join(dir, 'Author - FBZ Book.fbz'),
      await buildZip([{ name: 'book.fb2', data: Buffer.from(FBZ_XML, 'utf8') }])
    );
    source = addSource({ name: 'FBZ details', type: 'folder', path: dir });
    await indexFolder(getSourceById(source.id), { incremental: false });
    const row = db.prepare('SELECT id, ext FROM books WHERE source_id = ?').get(source.id);
    assert.equal(row.ext, 'fbz');
    db.prepare('DELETE FROM book_details_cache WHERE book_id = ?').run(row.id);
    const details = await getOrExtractBookDetails(getBookById(row.id));
    assert.match(details.annotation, /FBZ annotation body/);
    assert.ok(details.cover?.data?.length > 0, 'cover from inner FB2');
    assert.equal(details.publishYear, 2003);
    assert.equal(details.isbn, '978-5-17-090433-0');
    assert.equal(details.annotationResolved, true);
    assert.equal(details.metaResolved, true);
  } finally {
    removeSource(source?.id, dir);
  }
});

test('an unreadable .fbz is not cached as a resolved empty book', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbz-broken-'));
  let source;
  try {
    fs.writeFileSync(
      path.join(dir, 'Broken Author - Broken FBZ.fbz'),
      await buildZip([{ name: 'readme.txt', data: 'no FictionBook here' }])
    );
    source = addSource({ name: 'Broken FBZ', type: 'folder', path: dir });
    await indexFolder(getSourceById(source.id), { incremental: false });
    const row = db.prepare('SELECT id FROM books WHERE source_id = ?').get(source.id);
    db.prepare('DELETE FROM book_details_cache WHERE book_id = ?').run(row.id);
    const details = await getOrExtractBookDetails(getBookById(row.id));
    assert.equal(details.annotationResolved, false);
    assert.equal(details.metaResolved, false);
    assert.equal(details.annotation, '');
    assert.equal(
      db.prepare('SELECT 1 FROM book_details_cache WHERE book_id = ?').get(row.id),
      undefined
    );
  } finally {
    removeSource(source?.id, dir);
  }
});

test('shared metadata.opf in a single-book folder is found for fbz and cb7', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-opf-exts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'metadata.opf'), '<package><metadata><dc:title>Shared</dc:title></metadata></package>');
  fs.writeFileSync(path.join(dir, 'Book.fbz'), 'placeholder');
  fs.writeFileSync(path.join(dir, 'Book.cb7'), 'placeholder');
  assert.equal(isFolderBookFileName('Book.fbz'), true);
  assert.equal(isFolderBookFileName('Book.cb7'), true);
  assert.equal(
    await findSidecarOpfPath(path.join(dir, 'Book.fbz'), isFolderBookFileName),
    path.join(dir, 'metadata.opf')
  );
  assert.equal(
    await findSidecarOpfPath(path.join(dir, 'Book.cb7'), isFolderBookFileName),
    path.join(dir, 'metadata.opf')
  );
});

test('folder attention survives unchanged incremental passes and clears recovered read errors', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'folder-attention-fix-'));
  let source;
  try {
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.writeFileSync(path.join(dir, '001.txt'), 'unparseable file name');
    fs.writeFileSync(path.join(dir, 'sub', 'Nested Author - Nested Book.txt'), 'nested');
    const fb2 = '<?xml version="1.0"?><FictionBook><description><title-info><book-title>In archive</book-title><author><last-name>Writer</last-name></author></title-info></description><body/></FictionBook>';
    fs.writeFileSync(path.join(dir, 'pack.zip'), await buildZip([{ name: 'inside.fb2', data: fb2 }]));
    source = addSource({ name: 'Attention fixes', type: 'folder', path: dir });
    await indexFolder(getSourceById(source.id), { incremental: false });
    const key = `folder_attention_${source.id}`;
    const ghosts = Array.from({ length: 99 }, (_, i) => ({ path: `ghost-${i}.txt`, reason: 'unparseable_name' }));

    setMeta(key, JSON.stringify({
      updatedAt: '2020-01-01T00:00:00.000Z',
      total: 250,
      truncated: true,
      items: [{ path: '001.txt', reason: 'unparseable_name' }, ...ghosts]
    }));
    const unchanged = await indexFolder(getSourceById(source.id), { incremental: true });
    assert.equal(unchanged.unchanged, true);
    const keptReport = JSON.parse(getMeta(key));
    assert.equal(keptReport.total, 250);
    assert.equal(keptReport.truncated, true);
    assert.equal(keptReport.items.length, 100);
    assert.ok(keptReport.items.some((item) => item.path === '001.txt'));

    setMeta(key, JSON.stringify({
      updatedAt: '2020-01-01T00:00:00.000Z',
      total: 250,
      truncated: true,
      items: [
        { path: '001.txt', reason: 'unparseable_name' },
        { path: 'sub', reason: 'read_error' },
        { path: 'pack.zip', reason: 'read_error' },
        ...ghosts.slice(0, 97)
      ]
    }));
    const afterRecovery = await indexFolder(getSourceById(source.id), { incremental: true });
    assert.equal(afterRecovery.unchanged, true);
    const recoveredReport = JSON.parse(getMeta(key));
    assert.equal(recoveredReport.total, 248);
    assert.equal(recoveredReport.truncated, true);
    assert.equal(recoveredReport.items.length, 98);
    assert.equal(recoveredReport.items.some((item) => item.reason === 'read_error'), false);
    assert.ok(recoveredReport.items.some((item) => item.path === '001.txt'));
  } finally {
    removeSource(source?.id, dir);
  }
});

test('rereading an existing folder book invalidates its FantLab and LitRes link rows', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'folder-reread-links-'));
  let source;
  try {
    const file = path.join(dir, 'Author - Same Size.txt');
    fs.writeFileSync(file, 'AAAA');
    source = addSource({ name: 'Reread links', type: 'folder', path: dir });
    await indexFolder(getSourceById(source.id), { incremental: false });
    const row = db.prepare('SELECT id FROM books WHERE source_id = ?').get(source.id);
    db.prepare('INSERT OR REPLACE INTO fantlab_book_links(book_id, work_id, fetched_at) VALUES (?, 101, ?)')
      .run(row.id, '2026-01-01T00:00:00.000Z');
    db.prepare('INSERT OR REPLACE INTO litres_book_links(book_id, art_id, fetched_at) VALUES (?, 202, ?)')
      .run(row.id, '2026-01-01T00:00:00.000Z');
    fs.writeFileSync(file, 'BBBB');
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(file, future, future);
    const result = await indexFolder(getSourceById(source.id), { incremental: true });
    assert.equal(result.processed, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM fantlab_book_links WHERE book_id = ?').get(row.id).n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM litres_book_links WHERE book_id = ?').get(row.id).n, 0);
  } finally {
    removeSource(source?.id, dir);
  }
});

test('rereading a CBZ after cover invalidation rehydrates the first-page cover', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cbz-cover-rehydrate-'));
  let source;
  try {
    fs.writeFileSync(
      path.join(dir, 'Author - Comic.cbz'),
      await buildZip([{ name: '001.jpg', data: TINY_JPEG }], { level: 0 })
    );
    source = addSource({ name: 'CBZ invalidation', type: 'folder', path: dir });
    await indexFolder(getSourceById(source.id), { incremental: false });
    const row = db.prepare('SELECT id FROM books WHERE source_id = ?').get(source.id);
    db.prepare('DELETE FROM book_details_cache WHERE book_id = ?').run(row.id);
    const before = await getOrExtractBookDetails(getBookById(row.id));
    assert.equal(before.cover?.data?.length, TINY_JPEG.length);
    assert.equal(invalidateFolderBookCovers(source.id, ['unrelated.jpg']), 1);
    const after = await getOrExtractBookDetails(getBookById(row.id));
    assert.equal(after.annotationResolved, true);
    assert.equal(after.cover?.data?.length, TINY_JPEG.length);
    const saved = db.prepare('SELECT cover_data FROM book_details_cache WHERE book_id = ?').get(row.id);
    assert.equal(saved?.cover_data?.length, TINY_JPEG.length);
  } finally {
    removeSource(source?.id, dir);
  }
});

test('rereading a loose FB2 after cover invalidation restores its embedded cover and metadata', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb2-cover-rehydrate-'));
  let source;
  try {
    fs.writeFileSync(path.join(dir, 'Author - FB2 Book.fb2'), FBZ_XML);
    source = addSource({ name: 'FB2 invalidation', type: 'folder', path: dir });
    await indexFolder(getSourceById(source.id), { incremental: false });
    const row = db.prepare('SELECT id FROM books WHERE source_id = ?').get(source.id);
    db.prepare('DELETE FROM book_details_cache WHERE book_id = ?').run(row.id);
    const before = await getOrExtractBookDetails(getBookById(row.id));
    assert.match(before.annotation, /FBZ annotation body/);
    assert.equal(before.publishYear, 2003);
    assert.equal(before.cover?.data?.length, TINY_JPEG.length);

    assert.equal(invalidateFolderBookCovers(source.id, ['unrelated.jpg']), 1);
    assert.equal(db.prepare('SELECT 1 FROM book_details_cache WHERE book_id = ?').get(row.id), undefined);

    const after = await getOrExtractBookDetails(getBookById(row.id));
    assert.equal(after.annotationResolved, true);
    assert.match(after.annotation, /FBZ annotation body/);
    assert.equal(after.publishYear, 2003);
    assert.equal(after.cover?.data?.length, TINY_JPEG.length);
    const saved = db.prepare(`
      SELECT annotation, publish_year AS publishYear, cover_data AS coverData
      FROM book_details_cache WHERE book_id = ?
    `).get(row.id);
    assert.match(saved?.annotation || '', /FBZ annotation body/);
    assert.equal(saved?.publishYear, 2003);
    assert.equal(saved?.coverData?.length, TINY_JPEG.length);
  } finally {
    removeSource(source?.id, dir);
  }
});

test('cover invalidation flushes full batches instead of dropping files over 500', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cover-batch-cap-'));
  let source;
  try {
    source = addSource({ name: 'Cover batch cap', type: 'folder', path: dir, fastScan: true });
    updateSourceIndexedAt(source.id);
    const fired = [];
    startFolderWatcher({
      trigger: () => true,
      onCoverInvalidate: (_id, files) => { fired.push(...files); },
      quietMs: 60,
      reconcileMs: 60_000
    });
    const files = Array.from({ length: 1205 }, (_, i) => `f${i}.jpg`);
    scheduleCoverInvalidation(source.id, files);
    assert.equal(fired.length, 1000, 'two full batches flush synchronously');
    assert.equal(await waitFor(() => fired.length === 1205, 3000), true, 'remainder is processed too');
    assert.equal(new Set(fired).size, 1205);
  } finally {
    stopFolderWatcher();
    removeSource(source?.id, dir);
  }
});

test('ZIP OPF matching stays linear in a large flat archive with an OPF', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zip-opf-linear-'));
  try {
    const entries = [{ name: 'metadata.opf', data: '<package><metadata><dc:title>Shared</dc:title></metadata></package>' }];
    for (let i = 0; i < 5000; i += 1) {
      entries.push({ name: `book-${i}.fb2`, data: 'x' });
    }
    const zipPath = path.join(dir, 'large.zip');
    fs.writeFileSync(zipPath, await buildZip(entries, { level: 0 }));
    const started = performance.now();
    const result = await scanContainerArchives(dir, [{ fullPath: zipPath, relativePath: 'large.zip', ext: 'zip' }]);
    const elapsed = performance.now() - started;
    assert.equal(result.entries.length, 5000);
    assert.equal(result.entries.some((entry) => entry.sidecarOpfEntry !== null), false);
    assert.ok(elapsed < 2500, `OPF scan took ${Math.round(elapsed)} ms for 5000 entries`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('folder attention removes errors hidden beyond the 100-item display cap after incremental recovery', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'folder-attention-hidden-'));
  let source;
  try {
    for (let i = 1; i <= 1001; i += 1) {
      fs.writeFileSync(path.join(dir, `${String(i).padStart(4, '0')}.txt`), 'unparseable file name');
    }
    source = addSource({ name: 'Hidden attention', type: 'folder', path: dir });
    await indexFolder(getSourceById(source.id), { incremental: false });
    const key = `folder_attention_${source.id}`;
    let report = JSON.parse(getMeta(key));
    assert.equal(report.total, 1001);
    assert.equal(report.items.length, 100);
    assert.equal(report.hiddenItems?.length, 901, 'hidden error paths are retained up to the storage cap');
    assert.equal(report.truncated, true);

    const future = new Date(Date.now() + 2000);
    for (let i = 1; i <= 1001; i += 1) {
      fs.utimesSync(path.join(dir, `${String(i).padStart(4, '0')}.txt`), future, future);
    }
    await indexFolder(getSourceById(source.id), { incremental: true });
    report = JSON.parse(getMeta(key));
    assert.equal(report.total, 1001, 'touching all broken files must not inflate the opaque hidden count');

    fs.unlinkSync(path.join(dir, '0500.txt'));
    await indexFolder(getSourceById(source.id), { incremental: true });
    report = JSON.parse(getMeta(key));
    assert.equal(report.total, 1000, 'the hidden fixed file is removed from the count');
    assert.equal(report.items.length, 100);
    assert.equal(report.hiddenItems?.length, 900);
    assert.equal(report.truncated, true);

    for (let i = 1002; i <= 2002; i += 1) {
      fs.writeFileSync(path.join(dir, `${String(i).padStart(4, '0')}.txt`), 'unparseable file name');
    }
    await indexFolder(getSourceById(source.id), { incremental: true });
    report = JSON.parse(getMeta(key));
    assert.equal(report.total, 2001, 'newly discovered hidden errors add to the previous count');
    assert.equal(report.hiddenItems?.length, 1901);
    assert.ok((report.items.length + (report.hiddenItems?.length || 0)) <= 10000,
      'incremental merge still obeys the stored-path cap');
  } finally {
    removeSource(source?.id, dir);
  }
});
