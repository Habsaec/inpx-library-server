import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { parseWorkingSet } from '../src/services/working-set.js';
import { createMaintenanceAndRatingsStore } from '../src/db/maintenance-and-ratings.js';

test('separate only resident pages of this database, including multiple connections', () => {
  const expected = { serverBytes: 12288, databaseBytes: 8192 };
  assert.deepEqual(parseWorkingSet('20480 8192\r\n', 'win32'), expected);
  const maps = ['[heap]', '/a b/library.db', '/other/library.db', '/a b/library.db', '/a b/library.db-shm']
    .map(path => '1000-2000 r--s 00000000 08:02 11  ' + path + '\nSize: 32 kB\nRss: 4 kB\n').join('');
  assert.deepEqual(parseWorkingSet(maps, 'linux', '/a b/library.db'), expected);
  assert.equal(parseWorkingSet('100 101', 'win32'), null);
  assert.equal(parseWorkingSet('', 'win32'), null);
  assert.equal(parseWorkingSet('Size: 2 kB', 'linux'), null);
});

test('dashboard deletion count uses index ranges and excludes suppressed rows', () => {
  const db = new Database(':memory:');
  try {
    db.exec('CREATE TABLE books(id TEXT PRIMARY KEY, deleted INTEGER); CREATE INDEX idx_books_deleted ON books(deleted);' +
      'CREATE TABLE suppressed_books(book_id TEXT PRIMARY KEY); INSERT INTO suppressed_books VALUES (4);' +
      'INSERT INTO books VALUES (1,0),(2,-1),(3,2),(4,1),(5,NULL),(6,1)');
    let sql;
    const store = createMaintenanceAndRatingsStore({ db: { prepare(query) { sql = query; return db.prepare(query); } } });
    assert.equal(store.countIndexedDeletedBooks(), 3);
    const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all();
    assert.ok(plan.some(row => row.detail.includes('SEARCH b USING INDEX idx_books_deleted')));
  } finally { db.close(); }
});
