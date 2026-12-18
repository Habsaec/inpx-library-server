import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from '../src/config.js';
import { initDb, db, addSource, updateSourceIndexedAt } from '../src/db.js';
import { isRelevantWatchName, isRelevantCoverWatchName } from '../src/services/folder-watch-worker.js';
import {
  startFolderWatcher,
  stopFolderWatcher,
  invalidateFolderBookCovers
} from '../src/services/folder-watcher.js';
import { getCachedCoverThumb, setCachedCoverThumb } from '../src/services/cover.js';
import { coverRenderLimiter, serverBusyError } from '../src/services/heavy-task-limiter.js';
import {
  detectCoverRenderTools,
  renderDocumentFirstPageCover,
  tryRenderLooseDocumentCover
} from '../src/fb2.js';
import { TINY_JPEG } from './calibre-fixture.js';

initDb();

test('failed PDF rendering cleans up its server-owned temp folder', async t => {
  const mkdir = t.mock.method(fs.promises, 'mkdtemp');
  const result = await renderDocumentFirstPageCover('missing.pdf', 'pdf', {
    toolsOverride: { pdftoppm: path.join(config.dataDir, 'missing-tool') }
  });
  assert.equal(result, null);
  const dir = await mkdir.mock.calls[0].result;
  assert.equal(path.dirname(dir), config.conversionTempDir);
  assert.equal(fs.existsSync(dir), false);
});

test('SERVER_BUSY from the cover render limiter is rethrown and does not poison the failed-render cache', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cover-busy-'));
  const pdfPath = path.join(dir, 'busy.pdf');
  fs.writeFileSync(pdfPath, '%PDF-1.4\n%%EOF\n');
  const book = { id: `cover-busy-${process.pid}-${Date.now()}` };
  const toolsOverride = { pdftoppm: 'pdftoppm', gs: null, ddjvu: null };
  let calls = 0;
  const mock = t.mock.method(coverRenderLimiter, 'run', () => {
    calls += 1;
    if (calls === 1) return Promise.reject(serverBusyError('cover-render: queue is full'));
    if (calls === 2) return Promise.resolve({ contentType: 'image/jpeg', data: TINY_JPEG });
    return Promise.reject(serverBusyError('cover-render: queue is full'));
  });
  try {
    const first = await tryRenderLooseDocumentCover(book, pdfPath, 'pdf', { toolsOverride });
    assert.equal(first, null);
    assert.equal(calls, 1);

    const retry = await tryRenderLooseDocumentCover(book, pdfPath, 'pdf', { toolsOverride });
    assert.equal(retry?.contentType, 'image/jpeg');
    assert.equal(retry?.data?.length, TINY_JPEG.length);
    assert.equal(calls, 2, 'retry reached the limiter instead of returning a negative-cache miss');

    await assert.rejects(
      () => renderDocumentFirstPageCover(pdfPath, 'pdf', { toolsOverride }),
      (err) => err?.code === 'SERVER_BUSY'
    );
    assert.equal(calls, 3);
  } finally {
    mock.mock.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function waitFor(predicate, timeoutMs) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return predicate();
}

test('isRelevantCoverWatchName detects cover image extensions and ignores non-cover files', () => {
  for (const name of [
    'cover.jpg', 'sub/cover.JPEG', 'Book Name.png', 'dir/folder.webp', 'art.GIF', 'scan.bmp'
  ]) {
    assert.equal(isRelevantCoverWatchName(name), true, String(name));
    assert.equal(isRelevantWatchName(name), false, `not a book/index event: ${name}`);
  }
  for (const name of [
    'book.fb2', 'book.pdf', 'book.djvu', 'book.opf', '.jpg', '.hidden', 'cover.jpg.part',
    'New folder', '', null, undefined
  ]) {
    assert.equal(isRelevantCoverWatchName(name), false, String(name));
  }
});

test('invalidateFolderBookCovers clears cover cache only for loose books in affected directory', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cover-inv-'));
  let sourceId = 0;
  const ids = [];
  try {
    const source = addSource({ name: 'CoverInv', type: 'folder', path: dir, fastScan: true });
    sourceId = source.id;
    const insertBook = db.prepare(`
      INSERT INTO books (id, source_id, title, file_name, ext, archive_name, deleted)
      VALUES (?, ?, ?, ?, ?, ?, 0)
    `);
    const insertCache = db.prepare(`
      INSERT INTO book_details_cache (book_id, title, annotation, annotation_is_html, annotation_resolved, cover_content_type, cover_data)
      VALUES (?, ?, '', 0, 1, 'image/jpeg', ?)
    `);
    const fakeJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

    const rootBook = `${sourceId}:root1`;
    const subBook = `${sourceId}:sub1`;
    const otherSubBook = `${sourceId}:other1`;
    const archivedBook = `${sourceId}:arch1`;
    ids.push(rootBook, subBook, otherSubBook, archivedBook);

    insertBook.run(rootBook, sourceId, 'Root', 'RootBook', 'pdf', '');
    insertBook.run(subBook, sourceId, 'Sub', 'Author/SubBook', 'pdf', '');
    insertBook.run(otherSubBook, sourceId, 'Other', 'Other/Book', 'pdf', '');
    insertBook.run(archivedBook, sourceId, 'Arch', 'RootArch', 'fb2', 'pack.zip');

    for (const id of ids) {
      insertCache.run(id, id, fakeJpg);
      setCachedCoverThumb(id, 'image/webp', fakeJpg);
    }

    const countSub = invalidateFolderBookCovers(sourceId, ['Author/cover.jpg']);
    assert.equal(countSub, 1);
    assert.equal(db.prepare('SELECT 1 FROM book_details_cache WHERE book_id = ?').get(subBook), undefined);
    assert.equal(getCachedCoverThumb(subBook), null);
    assert.ok(db.prepare('SELECT cover_data FROM book_details_cache WHERE book_id = ?').get(rootBook)?.cover_data);
    assert.ok(db.prepare('SELECT cover_data FROM book_details_cache WHERE book_id = ?').get(otherSubBook)?.cover_data);
    assert.ok(db.prepare('SELECT cover_data FROM book_details_cache WHERE book_id = ?').get(archivedBook)?.cover_data);

    const countRoot = invalidateFolderBookCovers(sourceId, ['folder.png']);
    assert.equal(countRoot, 1);
    assert.equal(db.prepare('SELECT 1 FROM book_details_cache WHERE book_id = ?').get(rootBook), undefined);
    assert.equal(getCachedCoverThumb(rootBook), null);
    assert.ok(db.prepare('SELECT cover_data FROM book_details_cache WHERE book_id = ?').get(archivedBook)?.cover_data);
  } finally {
    for (const id of ids) {
      db.prepare('DELETE FROM book_details_cache WHERE book_id = ?').run(id);
      db.prepare('DELETE FROM books WHERE id = ?').run(id);
    }
    if (sourceId) db.prepare('DELETE FROM sources WHERE id = ?').run(sourceId);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('folder watcher reacts to cover.jpg with lightweight invalidation and no full reindex', async () => {
  const watched = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-cover-'));
  let sourceId = 0;
  let bookId = '';
  const reindexCalls = [];
  const coverEvents = [];
  try {
    const source = addSource({ name: 'WatchCover', type: 'folder', path: watched, fastScan: true });
    sourceId = source.id;
    updateSourceIndexedAt(sourceId);
    bookId = `${sourceId}:loose-pdf`;
    const fakeJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    db.prepare(`
      INSERT INTO books (id, source_id, title, file_name, ext, archive_name, deleted)
      VALUES (?, ?, 'Loose PDF', 'Sample', 'pdf', '', 0)
    `).run(bookId, sourceId);
    db.prepare(`
      INSERT INTO book_details_cache (book_id, title, annotation, annotation_is_html, annotation_resolved, cover_content_type, cover_data)
      VALUES (?, 'Loose PDF', '', 0, 1, 'image/jpeg', ?)
    `).run(bookId, fakeJpg);

    startFolderWatcher({
      trigger: (id) => { reindexCalls.push(id); return true; },
      onCoverInvalidate: (id, files, count) => { coverEvents.push({ id, files, count }); },
      quietMs: 300,
      reconcileMs: 60_000
    });
    await new Promise((resolve) => setTimeout(resolve, 1500));

    fs.writeFileSync(path.join(watched, 'cover.jpg'), fakeJpg);
    assert.ok(await waitFor(() => coverEvents.length > 0, 8000), 'cover invalidation fires');
    assert.equal(coverEvents[0].id, sourceId);
    assert.equal(coverEvents[0].count, 1);
    assert.equal(db.prepare('SELECT 1 FROM book_details_cache WHERE book_id = ?').get(bookId), undefined);
    assert.deepEqual(reindexCalls, [], 'cover change must not trigger full reindex');

    fs.unlinkSync(path.join(watched, 'cover.jpg'));
    assert.ok(await waitFor(() => coverEvents.length > 1, 8000), 'cover deletion invalidation fires');
    await new Promise((resolve) => setTimeout(resolve, 1200));
    assert.deepEqual(reindexCalls, [], 'cover deletion must not trigger full reindex');
  } finally {
    stopFolderWatcher();
    if (bookId) {
      db.prepare('DELETE FROM book_details_cache WHERE book_id = ?').run(bookId);
      db.prepare('DELETE FROM books WHERE id = ?').run(bookId);
    }
    if (sourceId) db.prepare('DELETE FROM sources WHERE id = ?').run(sourceId);
    fs.rmSync(watched, { recursive: true, force: true });
  }
});

test('coverRenderLimiter is configured and renderDocumentFirstPageCover degrades gracefully when tools are absent', async () => {
  const stats = coverRenderLimiter.stats();
  assert.equal(stats.max >= 1, true);
  assert.equal(stats.active, 0);

  const detected = await detectCoverRenderTools();
  assert.equal(typeof detected, 'object');
  assert.ok('pdftoppm' in detected && 'gs' in detected && 'ddjvu' in detected);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cover-render-'));
  try {
    const pdfPath = path.join(dir, 'sample.pdf');
    const djvuPath = path.join(dir, 'sample.djvu');
    fs.writeFileSync(pdfPath, '%PDF-1.4\n%%EOF\n');
    fs.writeFileSync(djvuPath, 'AT&TFORM');

    const noTools = { pdftoppm: null, gs: null, ddjvu: null };
    assert.equal(await renderDocumentFirstPageCover(pdfPath, 'pdf', { toolsOverride: noTools }), null);
    assert.equal(await renderDocumentFirstPageCover(djvuPath, 'djvu', { toolsOverride: noTools }), null);
    assert.equal(await renderDocumentFirstPageCover(djvuPath, 'djv', { toolsOverride: noTools }), null);
    assert.equal(await renderDocumentFirstPageCover(pdfPath, 'fb2', { toolsOverride: noTools }), null);

    // Strictly read-only toward user folder: no sidecar image files created.
    assert.deepEqual(fs.readdirSync(dir).sort(), ['sample.djvu', 'sample.pdf']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
