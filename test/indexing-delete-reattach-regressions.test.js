import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { ZipArchive } from 'archiver';
import iconv from 'iconv-lite';
import {
  initDb, db, addSource, getSourceById, deleteSourceProgressive,
} from '../src/db.js';
import { indexFolder } from '../src/folder-indexer.js';
import { rebuildIndex } from '../src/inpx.js';
import {
  coverThumbCacheKey, setCachedCoverThumb, getCachedCoverThumb,
  setDiskCachedCoverThumb, getDiskCachedCoverThumb,
  clearCoverThumbMemoryCache, clearCoverThumbDiskCache,
} from '../src/services/cover.js';

const serverStubHook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === './server.js' && context.parentURL === new URL('../src/db.js', import.meta.url).href) {
      return { url: 'data:text/javascript,export async function waitForPostIndexMaintenance() {}', shortCircuit: true };
    }
    return next(specifier, context);
  },
});
process.on('exit', () => serverStubHook.deregister());

function makeFolder(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitFor(check, timeoutMs = 1000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return Boolean(await check());
}

test('source delete demotes incremental moved refs so a re-added source reattaches user data', async () => {
  initDb();
  const folder = makeFolder('inpx-src-delete-readd-');
  const alpha = 'A - Alpha.fb2';
  let first = null;
  let second = null;
  try {
    fs.writeFileSync(path.join(folder, alpha), 'x'.repeat(128));
    fs.writeFileSync(path.join(folder, 'B - Beta.fb2'), 'y'.repeat(64));
    first = addSource({ name: 'moved-ref-delete-first', type: 'folder', path: folder, fastScan: true });
    await indexFolder(first, { incremental: false });
    const oldId = db.prepare('SELECT id FROM books WHERE source_id = ? AND file_name = ?').get(first.id, 'A - Alpha')?.id;
    assert.ok(oldId);
    db.prepare('INSERT INTO read_books(username, book_id) VALUES(?, ?)').run('audit-s3', oldId);
    db.prepare('INSERT INTO reading_positions(username, book_id, position, progress) VALUES(?, ?, ?, ?)')
      .run('audit-s3', oldId, 'p', 37);

    fs.unlinkSync(path.join(folder, alpha));
    await indexFolder(getSourceById(first.id), { incremental: true });
    assert.equal(db.prepare('SELECT source_id FROM detached_book_refs WHERE old_book_id = ?').get(oldId)?.source_id, first.id);

    await deleteSourceProgressive(first.id, { deleteSourceRow: true });
    first = null;
    assert.equal(db.prepare('SELECT source_id FROM detached_book_refs WHERE old_book_id = ?').get(oldId)?.source_id, null);

    fs.writeFileSync(path.join(folder, alpha), 'x'.repeat(128));
    second = addSource({ name: 'moved-ref-delete-second', type: 'folder', path: folder, fastScan: true });
    await indexFolder(second, { incremental: false });
    const newId = db.prepare('SELECT id FROM books WHERE source_id = ? AND file_name = ?').get(second.id, 'A - Alpha')?.id;
    assert.ok(newId);
    assert.notEqual(newId, oldId);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM read_books WHERE username = ? AND book_id = ?').get('audit-s3', newId).c, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM reading_positions WHERE username = ? AND book_id = ?').get('audit-s3', newId).c, 1);
  } finally {
    db.prepare("DELETE FROM read_books WHERE username = 'audit-s3'").run();
    db.prepare("DELETE FROM reading_positions WHERE username = 'audit-s3'").run();
    if (first) await deleteSourceProgressive(first.id, { deleteSourceRow: true }).catch(() => {});
    if (second) await deleteSourceProgressive(second.id, { deleteSourceRow: true }).catch(() => {});
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test('incremental folder deletion removes orphan cover tones and invalidates thumbnails for the recreated path', async () => {
  initDb();
  clearCoverThumbMemoryCache();
  await clearCoverThumbDiskCache();
  const folder = makeFolder('inpx-folder-delete-cover-');
  const alpha = 'A - Alpha.fb2';
  let source = null;
  try {
    fs.writeFileSync(path.join(folder, alpha), 'x'.repeat(128));
    fs.writeFileSync(path.join(folder, 'B - Beta.fb2'), 'y'.repeat(64));
    source = addSource({ name: 'folder-delete-cover', type: 'folder', path: folder, fastScan: true });
    await indexFolder(source, { incremental: false });
    const oldId = db.prepare('SELECT id FROM books WHERE source_id = ? AND file_name = ?').get(source.id, 'A - Alpha').id;
    db.prepare("INSERT OR REPLACE INTO cover_tones(book_id, color, lqip) VALUES(?, '#112233', 'old-tone')").run(oldId);
    const key = coverThumbCacheKey(oldId, false);
    setCachedCoverThumb(key, 'image/webp', Buffer.from('OLDTHUMB'));
    setDiskCachedCoverThumb(key, 'image/webp', Buffer.from('OLDTHUMB'));
    assert.ok(await waitFor(async () => (await getDiskCachedCoverThumb(key))?.data?.toString() === 'OLDTHUMB'));

    fs.unlinkSync(path.join(folder, alpha));
    await indexFolder(getSourceById(source.id), { incremental: true });
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM books WHERE id = ?').get(oldId).c, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM cover_tones WHERE book_id = ?').get(oldId).c, 0);
    assert.equal(db.pragma('foreign_key_check').some((row) => row.table === 'cover_tones'), false);
    assert.equal(getCachedCoverThumb(key), null);
    assert.equal(await getDiskCachedCoverThumb(key), null, 'stale disk thumbnail is hidden while async unlink is pending');

    fs.writeFileSync(path.join(folder, alpha), 'z'.repeat(512));
    await indexFolder(getSourceById(source.id), { incremental: true });
    const newId = db.prepare('SELECT id FROM books WHERE source_id = ? AND file_name = ?').get(source.id, 'A - Alpha').id;
    assert.equal(newId, oldId);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM cover_tones WHERE book_id = ?').get(oldId).c, 0);
    assert.equal(await getDiskCachedCoverThumb(key), null);
  } finally {
    clearCoverThumbMemoryCache();
    await clearCoverThumbDiskCache();
    if (source) await deleteSourceProgressive(source.id, { deleteSourceRow: true }).catch(() => {});
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

function inpLine({ author, title, libId, series = '', serno = '' }) {
  return [`${author}:`, 'sf:', title, series, serno, libId, '1000', libId, '0', 'fb2', '2024-01-01', 'ru'].join('\x04');
}

async function writeInpx(filePath, lines) {
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(filePath);
    const zip = new ZipArchive();
    out.on('close', resolve);
    zip.on('error', reject);
    zip.pipe(out);
    zip.append(iconv.encode(`${lines.map(inpLine).join('\r\n')}\r\n`, 'win1251'), { name: 'main.inp' });
    zip.finalize();
  });
}

test('incremental INPX re-read replaces changed series links and updates series number', async () => {
  initDb();
  const dir = makeFolder('inpx-series-change-');
  const inpxPath = path.join(dir, 'lib.inpx');
  let source = null;
  try {
    const book = { author: 'Author', title: 'Book', libId: '101' };
    await writeInpx(inpxPath, [{ ...book, series: 'Old Series', serno: '1' }]);
    source = addSource({ name: 'inpx-series-change', type: 'inpx', path: inpxPath });
    await rebuildIndex(inpxPath, false, source.id);
    const id = `${source.id}:101`;
    assert.deepEqual(
      db.prepare('SELECT s.name AS name FROM book_series bs JOIN series_catalog s ON s.id = bs.series_id WHERE bs.book_id = ? ORDER BY s.name').all(id).map((r) => r.name),
      ['old series'],
    );

    await writeInpx(inpxPath, [{ ...book, series: 'New Series', serno: '2' }]);
    await rebuildIndex(inpxPath, true, source.id);
    assert.equal(db.prepare('SELECT series, series_no AS seriesNo FROM books WHERE id = ?').get(id).series, 'New Series');
    assert.deepEqual(
      db.prepare('SELECT s.name AS name FROM book_series bs JOIN series_catalog s ON s.id = bs.series_id WHERE bs.book_id = ? ORDER BY s.name').all(id).map((r) => r.name),
      ['new series'],
    );
    assert.equal(db.prepare('SELECT series_no AS seriesNo FROM book_series bs JOIN series_catalog s ON s.id = bs.series_id WHERE bs.book_id = ? AND s.name = ?').get(id, 'new series').seriesNo, '2');
  } finally {
    if (source) await deleteSourceProgressive(source.id, { deleteSourceRow: true }).catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
