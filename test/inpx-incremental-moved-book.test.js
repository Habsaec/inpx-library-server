import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ZipArchive } from 'archiver';
import iconv from 'iconv-lite';
import { initDb, db, addSource, getUserReaderActivitySyncMeta, getReadBookIdSet } from '../src/db.js';
import { rebuildIndex } from '../src/inpx.js';

initDb();

function inpLine({ author, title, libId }) {
  // AUTHOR;GENRE;TITLE;SERIES;SERNO;FILE;SIZE;LIBID;DEL;EXT;DATE;LANG
  return [`${author}:`, 'sf:', title, '', '', libId, '1000', libId, '0', 'fb2', '2024-01-01', 'ru'].join('\x04');
}

async function writeInpx(filePath, inps) {
  await new Promise((resolve, reject) => {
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

test('incremental INPX keeps user data of a book that moved to another .inp', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-moved-'));
  const inpxPath = path.join(dir, 'lib.inpx');
  const moved = { author: 'Лем,Станислав', title: 'Солярис', libId: '101' };
  const gone = { author: 'Азимов,Айзек', title: 'Основание', libId: '102' };
  const stays = { author: 'Брэдбери,Рэй', title: 'Вино из одуванчиков', libId: '201' };
  let source;
  try {
    await writeInpx(inpxPath, { 'daily-1.inp': [moved, gone], 'main.inp': [stays] });
    source = addSource({ name: 'Moved', type: 'inpx', path: inpxPath });
    await rebuildIndex(inpxPath, false, source.id);
    db.prepare("UPDATE books SET created_at = '2001-02-03 04:05:06' WHERE source_id = ?").run(source.id);
    await rebuildIndex(inpxPath, false, source.id);
    assert.deepEqual(db.prepare('SELECT DISTINCT created_at FROM books WHERE source_id = ?').pluck().all(source.id), ['2001-02-03 04:05:06']);

    const movedId = `${source.id}:101`;
    const goneId = `${source.id}:102`;
    assert.ok(db.prepare('SELECT 1 FROM books WHERE id = ?').get(movedId));
    db.prepare('INSERT INTO read_books(username, book_id) VALUES(?, ?)').run('mover', movedId);
    db.prepare('INSERT INTO read_books(username, book_id) VALUES(?, ?)').run('mover', goneId);
    db.prepare('INSERT INTO reading_history(username, book_id) VALUES(?, ?)').run('mover', goneId);
    db.prepare('INSERT INTO reading_history(username, book_id) VALUES(?, ?)').run('mover', movedId);
    assert.ok(getReadBookIdSet('mover').has(goneId), 'read-id cache warmed before the purge');
    const revBefore = getUserReaderActivitySyncMeta('mover');

    // Daily .inp merged into main.inp: the moved book keeps its lib_id, the other one vanished.
    await writeInpx(inpxPath, { 'main.inp': [stays, moved] });
    await rebuildIndex(inpxPath, true, source.id);

    const row = db.prepare('SELECT archive_name AS archive FROM books WHERE id = ?').get(movedId);
    assert.ok(row, 'moved book still indexed');
    assert.equal(row.archive, 'main.zip');
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM read_books WHERE book_id = ?').get(movedId).c, 1,
      'read mark of the moved book survives');
    assert.equal(db.prepare('SELECT 1 FROM books WHERE id = ?').get(goneId), undefined, 'vanished book purged');
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM read_books WHERE book_id = ?').get(goneId).c, 0,
      'the purged orphan does not leave stale read state for a re-added same id');
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM reading_history WHERE book_id = ?').get(goneId).c, 0);
    const revAfter = getUserReaderActivitySyncMeta('mover');
    assert.notEqual(revAfter.readBooksRev, revBefore.readBooksRev, 'purge must bump read_books_rev');
    assert.notEqual(revAfter.readingHistoryRev, revBefore.readingHistoryRev, 'purge must bump reading_history_rev');
    assert.equal(getReadBookIdSet('mover').has(goneId), false, 'purged id must disappear from the cached read-id set');
  } finally {
    if (source) {
      db.prepare('DELETE FROM books WHERE source_id = ?').run(source.id);
      db.prepare('DELETE FROM sources WHERE id = ?').run(source.id);
    }
    db.prepare("DELETE FROM read_books WHERE username = 'mover'").run();
    db.prepare("DELETE FROM reading_history WHERE username = 'mover'").run();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('incremental INPX does not purge a suppressed duplicate of a changed .inp', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-suppressed-'));
  const inpxPath = path.join(dir, 'lib.inpx');
  const dup = { author: 'Лем,Станислав', title: 'Эдем', libId: '301' };
  const other = { author: 'Лем,Станислав', title: 'Непобедимый', libId: '302' };
  let source;
  try {
    await writeInpx(inpxPath, { 'main.inp': [dup] });
    source = addSource({ name: 'Suppressed', type: 'inpx', path: inpxPath });
    await rebuildIndex(inpxPath, false, source.id);
    const dupId = `${source.id}:301`;
    db.prepare('INSERT INTO suppressed_books(book_id) VALUES(?)').run(dupId);
    db.prepare('INSERT INTO read_books(username, book_id) VALUES(?, ?)').run('mover', dupId);

    await writeInpx(inpxPath, { 'main.inp': [dup, other] });
    await rebuildIndex(inpxPath, true, source.id);

    assert.ok(db.prepare('SELECT 1 FROM books WHERE id = ?').get(dupId), 'suppressed row kept');
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM read_books WHERE book_id = ?').get(dupId).c, 1);
    assert.ok(db.prepare('SELECT 1 FROM books WHERE id = ?').get(`${source.id}:302`));
  } finally {
    if (source) {
      db.prepare('DELETE FROM suppressed_books WHERE book_id LIKE ?').run(`${source.id}:%`);
      db.prepare('DELETE FROM books WHERE source_id = ?').run(source.id);
      db.prepare('DELETE FROM sources WHERE id = ?').run(source.id);
    }
    db.prepare("DELETE FROM read_books WHERE username = 'mover'").run();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('incremental INPX preserves a duplicate id owned by an unchanged archive', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-owner-'));
  const inpxPath = path.join(dir, 'lib.inpx');
  const first = { author: 'A', title: 'First', libId: '911' };
  const second = { ...first, title: 'Other' };
  const source = addSource({ name: 'Owner', type: 'inpx', path: inpxPath });
  try {
    await writeInpx(inpxPath, { 'a.inp': [first, first], 'b.inp': [second] });
    await rebuildIndex(inpxPath, false, source.id);
    const titles = db.prepare('SELECT title FROM books WHERE source_id = ? ORDER BY archive_name').pluck();
    assert.deepEqual(titles.all(source.id), ['First', 'Other']);
    await writeInpx(inpxPath, { 'a.inp': [first, first], 'b.inp': [{ ...second, title: 'Revised' }] });
    await rebuildIndex(inpxPath, true, source.id);
    assert.deepEqual(titles.all(source.id), ['First', 'Revised']);
    assert.equal((await rebuildIndex(inpxPath, true, source.id)).unchanged, true);
    await writeInpx(inpxPath, { 'a.inp': [first, first] });
    assert.equal((await rebuildIndex(inpxPath, true, source.id)).unchanged, false);
    assert.deepEqual(titles.all(source.id), ['First']);
  } finally {
    db.prepare('DELETE FROM books WHERE source_id = ?').run(source.id);
    db.prepare('DELETE FROM sources WHERE id = ?').run(source.id);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
