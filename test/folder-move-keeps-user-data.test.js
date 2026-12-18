import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  initDb, db, addSource, getSourceById, reattachMovedFolderUserData, stashUserDataRefsForSource
} from '../src/db.js';
import { indexFolder } from '../src/folder-indexer.js';
import { getIndexStatus } from '../src/inpx.js';

initDb();

const USER = 'mover';

function count(table, bookId) {
  return db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE book_id = ?`).get(bookId).c;
}

function bookIdByFile(sourceId, fileName) {
  return db.prepare('SELECT id FROM books WHERE source_id = ? AND file_name = ?').get(sourceId, fileName)?.id;
}

function addUserData(bookId) {
  db.prepare('INSERT INTO read_books(username, book_id) VALUES(?, ?)').run(USER, bookId);
  db.prepare('INSERT INTO reading_positions(username, book_id, position, progress) VALUES(?, ?, ?, ?)').run(USER, bookId, 'p', 37);
}

function deleteSourceKeepingUserData(sourceId) {
  stashUserDataRefsForSource(sourceId);
  db.pragma('foreign_keys = OFF');
  try {
    db.prepare('DELETE FROM books WHERE source_id = ?').run(sourceId);
  } finally {
    db.pragma('foreign_keys = ON');
  }
  db.prepare('DELETE FROM sources WHERE id = ?').run(sourceId);
}

async function withFolder(prefix, fn) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    await fn(folder);
  } finally {
    db.prepare('DELETE FROM books WHERE source_id IN (SELECT id FROM sources WHERE path = ?)').run(folder);
    db.prepare('DELETE FROM sources WHERE path = ?').run(folder);
    db.prepare('DELETE FROM read_books WHERE username = ?').run(USER);
    db.prepare('DELETE FROM reading_positions WHERE username = ?').run(USER);
    db.prepare('DELETE FROM detached_book_refs').run();
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

test('renamed and moved files keep read mark and position (incremental folder index)', () => withFolder('folder-move-', async (folder) => {
  fs.writeFileSync(path.join(folder, 'Айзек Азимов - Основание.fb2'), 'x'.repeat(101));
  fs.writeFileSync(path.join(folder, 'Станислав Лем - Солярис.fb2'), 'y'.repeat(202));
  fs.writeFileSync(path.join(folder, 'Кир Булычёв - Гостья из будущего.fb2'), 'q'.repeat(303));
  const source = addSource({ name: 'Move', type: 'folder', path: folder, fastScan: true });
  await indexFolder(source, { incremental: false });
  const renamedOld = bookIdByFile(source.id, 'Айзек Азимов - Основание');
  const movedOld = bookIdByFile(source.id, 'Станислав Лем - Солярис');
  const untouchedOld = bookIdByFile(source.id, 'Кир Булычёв - Гостья из будущего');
  addUserData(renamedOld);
  addUserData(movedOld);
  const originalCreated = '2020-01-02 03:04:05';
  db.prepare('UPDATE books SET created_at = ? WHERE id IN (?, ?, ?)').run(originalCreated, renamedOld, movedOld, untouchedOld);

  fs.renameSync(path.join(folder, 'Айзек Азимов - Основание.fb2'), path.join(folder, 'Isaac Asimov - Foundation.fb2'));
  fs.mkdirSync(path.join(folder, 'sf'));
  fs.renameSync(path.join(folder, 'Станислав Лем - Солярис.fb2'), path.join(folder, 'sf', 'Станислав Лем - Солярис.fb2'));
  fs.renameSync(path.join(folder, 'Кир Булычёв - Гостья из будущего.fb2'), path.join(folder, 'Кир Булычёв - Тайна третьей планеты.fb2'));
  await indexFolder(source, { incremental: true });

  const renamedNew = bookIdByFile(source.id, 'Isaac Asimov - Foundation');
  const movedNew = bookIdByFile(source.id, 'sf/Станислав Лем - Солярис');
  const untouchedNew = bookIdByFile(source.id, 'Кир Булычёв - Тайна третьей планеты');
  assert.ok(renamedNew && movedNew && untouchedNew);
  for (const [oldId, newId] of [[renamedOld, renamedNew], [movedOld, movedNew]]) {
    assert.notEqual(newId, oldId);
    for (const table of ['read_books', 'reading_positions']) {
      assert.equal(count(table, oldId), 0, `${table} left the old id`);
      assert.equal(count(table, newId), 1, `${table} followed the file`);
    }
  }
  for (const newId of [renamedNew, movedNew, untouchedNew]) {
    assert.equal(db.prepare('SELECT created_at FROM books WHERE id = ?').get(newId).created_at, originalCreated,
      'renaming/moving keeps the original first-added timestamp');
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM detached_book_refs').get().c, 0, 'refs are consumed');
}));

test('ambiguous move (two equal candidates) stays detached; expired refs are purged', () => withFolder('folder-move-ambiguous-', async (folder) => {
  fs.writeFileSync(path.join(folder, 'A - One.fb2'), 'z'.repeat(64));
  fs.writeFileSync(path.join(folder, 'B - Two.fb2'), 'w'.repeat(64));
  const source = addSource({ name: 'Ambiguous', type: 'folder', path: folder, fastScan: true });
  await indexFolder(source, { incremental: false });
  const oldId = bookIdByFile(source.id, 'A - One');
  addUserData(oldId);

  // Оба файла переименованы, размеры равны: одна старая книга с данными, две новые — не угадываем.
  fs.renameSync(path.join(folder, 'A - One.fb2'), path.join(folder, 'C - Three.fb2'));
  fs.renameSync(path.join(folder, 'B - Two.fb2'), path.join(folder, 'D - Four.fb2'));
  await indexFolder(source, { incremental: true });

  for (const name of ['C - Three', 'D - Four']) {
    const id = bookIdByFile(source.id, name);
    assert.equal(count('read_books', id), 0, `${name} got no guessed user data`);
  }
  assert.equal(count('read_books', oldId), 1, 'orphan rows are kept (hidden by active_books joins)');
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM detached_book_refs WHERE old_book_id = ?').get(oldId).c, 1, 'ref stays detached');

  db.prepare("UPDATE detached_book_refs SET detached_at = datetime('now', '-31 days')").run();
  assert.equal(reattachMovedFolderUserData(source.id, []), 0);
  assert.equal(count('read_books', oldId), 0, 'expired: file treated as deleted');
  assert.equal(count('reading_positions', oldId), 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM detached_book_refs').get().c, 0, 'expired ref removed');
}));

test('renamed and moved files keep read mark, position and first-added date on a FULL folder reindex', () => withFolder('folder-full-move-', async (folder) => {
  fs.writeFileSync(path.join(folder, 'A - One.fb2'), 'x'.repeat(111));
  fs.writeFileSync(path.join(folder, 'B - Two.fb2'), 'y'.repeat(222));
  const source = addSource({ name: 'Full move', type: 'folder', path: folder, fastScan: true });
  await indexFolder(source, { incremental: false });
  const renamedOld = bookIdByFile(source.id, 'A - One');
  const movedOld = bookIdByFile(source.id, 'B - Two');
  addUserData(renamedOld);
  addUserData(movedOld);
  const originalCreated = '2019-04-05 06:07:08';
  db.prepare('UPDATE books SET created_at = ? WHERE id IN (?, ?)').run(originalCreated, renamedOld, movedOld);

  fs.renameSync(path.join(folder, 'A - One.fb2'), path.join(folder, 'C - Three.fb2'));
  fs.mkdirSync(path.join(folder, 'sf'));
  fs.renameSync(path.join(folder, 'B - Two.fb2'), path.join(folder, 'sf', 'B - Two.fb2'));
  await indexFolder(getSourceById(source.id), { incremental: false });

  const renamedNew = bookIdByFile(source.id, 'C - Three');
  const movedNew = bookIdByFile(source.id, 'sf/B - Two');
  assert.ok(renamedNew && movedNew);
  for (const [oldId, newId] of [[renamedOld, renamedNew], [movedOld, movedNew]]) {
    assert.notEqual(newId, oldId);
    for (const table of ['read_books', 'reading_positions']) {
      assert.equal(count(table, oldId), 0, `${table} left the old id on a full pass`);
      assert.equal(count(table, newId), 1, `${table} followed the file on a full pass`);
    }
    assert.equal(db.prepare('SELECT created_at FROM books WHERE id = ?').get(newId).created_at, originalCreated,
      'full reindex move keeps the original first-added timestamp');
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM detached_book_refs').get().c, 0, 'source-scoped moved refs are consumed');
}));

test('full folder rename with an unchanged same-size book uses only the renamed path as the move candidate', () => withFolder('folder-full-rename-beta-', async (folder) => {
  fs.writeFileSync(path.join(folder, 'A - Alpha.fb2'), 'x'.repeat(128));
  fs.writeFileSync(path.join(folder, 'B - Beta.fb2'), 'y'.repeat(128));
  const source = addSource({ name: 'Full rename with beta', type: 'folder', path: folder, fastScan: true });
  await indexFolder(source, { incremental: false });
  const alphaOld = bookIdByFile(source.id, 'A - Alpha');
  const betaId = bookIdByFile(source.id, 'B - Beta');
  addUserData(alphaOld);
  db.prepare('UPDATE books SET created_at = ? WHERE id = ?').run('2018-01-02 03:04:05', alphaOld);
  db.prepare('UPDATE books SET created_at = ? WHERE id = ?').run('2022-06-07 08:09:10', betaId);

  fs.renameSync(path.join(folder, 'A - Alpha.fb2'), path.join(folder, 'C - Gamma.fb2'));
  await indexFolder(getSourceById(source.id), { incremental: false });

  const gammaId = bookIdByFile(source.id, 'C - Gamma');
  assert.ok(gammaId && gammaId !== alphaOld);
  for (const table of ['read_books', 'reading_positions']) {
    assert.equal(count(table, alphaOld), 0, `${table} left the old id`);
    assert.equal(count(table, gammaId), 1, `${table} followed the renamed file`);
    assert.equal(count(table, betaId), 0, `${table} did not leak to the unchanged same-size book`);
  }
  assert.equal(db.prepare('SELECT created_at FROM books WHERE id = ?').get(gammaId).created_at, '2018-01-02 03:04:05',
    'renamed book keeps its first-added timestamp');
  assert.equal(db.prepare('SELECT created_at FROM books WHERE id = ?').get(betaId).created_at, '2022-06-07 08:09:10',
    'unchanged same-size book keeps its own timestamp');
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM detached_book_refs').get().c, 0, 'refs are consumed');
}));

test('full folder reindex never attaches a deleted same-size book to an unchanged book', () => withFolder('folder-full-delete-beta-', async (folder) => {
  fs.writeFileSync(path.join(folder, 'A - Alpha.fb2'), 'x'.repeat(128));
  fs.writeFileSync(path.join(folder, 'B - Beta.fb2'), 'y'.repeat(128));
  const source = addSource({ name: 'Full delete with beta', type: 'folder', path: folder, fastScan: true });
  await indexFolder(source, { incremental: false });
  const alphaOld = bookIdByFile(source.id, 'A - Alpha');
  const betaId = bookIdByFile(source.id, 'B - Beta');
  addUserData(alphaOld);
  db.prepare('UPDATE books SET created_at = ? WHERE id = ?').run('2017-02-03 04:05:06', alphaOld);
  db.prepare('UPDATE books SET created_at = ? WHERE id = ?').run('2021-05-06 07:08:09', betaId);

  fs.unlinkSync(path.join(folder, 'A - Alpha.fb2'));
  await indexFolder(getSourceById(source.id), { incremental: false });

  assert.equal(db.prepare('SELECT 1 FROM books WHERE id = ?').get(alphaOld), undefined, 'deleted source book is gone');
  assert.ok(db.prepare('SELECT 1 FROM books WHERE id = ?').get(betaId), 'unchanged same-size book stays');
  for (const table of ['read_books', 'reading_positions']) {
    assert.equal(count(table, alphaOld), 1, `${table} stays orphaned on the old id`);
    assert.equal(count(table, betaId), 0, `${table} did not attach to the unchanged same-size book`);
  }
  assert.equal(db.prepare('SELECT created_at FROM books WHERE id = ?').get(betaId).created_at, '2021-05-06 07:08:09',
    'unchanged book does not inherit the deleted book timestamp');
  const ref = db.prepare('SELECT source_id AS sourceId FROM detached_book_refs WHERE old_book_id = ?').get(alphaOld);
  assert.equal(ref?.sourceId, null, 'unmatched vanished ref is restored to exact (source_id NULL) semantics');
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM detached_book_refs').get().c, 1);
}));

test('full folder deletion then source delete + re-add recovers the waiting user data', () => withFolder('folder-full-delete-readd-', async (folder) => {
  const alphaName = 'A - Alpha.fb2';
  fs.writeFileSync(path.join(folder, alphaName), 'x'.repeat(128));
  fs.writeFileSync(path.join(folder, 'B - Beta.fb2'), 'y'.repeat(64));
  const source = addSource({ name: 'Full delete then re-add', type: 'folder', path: folder, fastScan: true });
  await indexFolder(source, { incremental: false });
  const alphaOld = bookIdByFile(source.id, 'A - Alpha');
  addUserData(alphaOld);
  db.prepare('UPDATE books SET created_at = ? WHERE id = ?').run('2016-03-04 05:06:07', alphaOld);

  fs.unlinkSync(path.join(folder, alphaName));
  await indexFolder(getSourceById(source.id), { incremental: false });
  assert.equal(count('read_books', alphaOld), 1, 'vanished file keeps user rows waiting');
  assert.equal(db.prepare('SELECT source_id AS sourceId FROM detached_book_refs WHERE old_book_id = ?').get(alphaOld)?.sourceId,
    null, 'vanished ref is exact before source delete');

  deleteSourceKeepingUserData(source.id);
  fs.writeFileSync(path.join(folder, alphaName), 'x'.repeat(128));
  const second = addSource({ name: 'Full delete then re-add 2', type: 'folder', path: folder, fastScan: true });
  assert.notEqual(second.id, source.id);
  await indexFolder(getSourceById(second.id), { incremental: false });
  const alphaNew = bookIdByFile(second.id, 'A - Alpha');
  assert.ok(alphaNew && alphaNew !== alphaOld);
  assert.ok(bookIdByFile(second.id, 'B - Beta'), 'unchanged sibling remains indexed');
  for (const table of ['read_books', 'reading_positions']) {
    assert.equal(count(table, alphaOld), 0, `${table} left the deleted source id`);
    assert.equal(count(table, alphaNew), 1, `${table} reattached after source re-add`);
  }
  assert.equal(db.prepare('SELECT created_at FROM books WHERE id = ?').get(alphaNew).created_at, '2016-03-04 05:06:07');
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM detached_book_refs').get().c, 0, 'waiting ref consumed');
}));

test('incremental folder pass counts new books even when no moved refs are pending', () => withFolder('folder-new-count-', async (folder) => {
  fs.writeFileSync(path.join(folder, 'First.fb2'), 'x'.repeat(100));
  const source = addSource({ name: 'Count', type: 'folder', path: folder, fastScan: true });
  await indexFolder(source, { incremental: false });
  const before = Number(getIndexStatus().newBooksCount || 0);
  fs.writeFileSync(path.join(folder, 'Second.fb2'), 'y'.repeat(120));
  await indexFolder(source, { incremental: true });
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM books WHERE source_id = ?').get(source.id).c, 2);
  assert.equal(Number(getIndexStatus().newBooksCount || 0) - before, 1, 'new folder book must be counted for scan report/Telegram');
}));
