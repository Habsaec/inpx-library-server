import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { db, initDb, setMeta } from '../src/db.js';
import {
  getFollowingNewBooks, getFollowingNewCount, markFollowingSeen,
  markLibraryDedupProjectionStale, warmFollowingWindow
} from '../src/inpx.js';

initDb();
db.exec(`
  INSERT INTO sources(id,name,type,path,enabled) VALUES(1,'sample','folder','demo',1);
  INSERT INTO authors(id,name,display_name,sort_name,search_name,book_count)
    VALUES(1,'sample','sample','sample','sample',5001);
  INSERT INTO favorite_authors(username,author_id) VALUES('admin',1);
`);
const insert = db.prepare(`INSERT INTO books(id,source_id,title,authors,lang,ext,created_at,deleted)
  VALUES(?,1,?,'sample',?,'fb2','2026-12-19 10:00:00',0)`);
const link = db.prepare('INSERT INTO book_authors(book_id,author_id) VALUES(?,1)');
function add(id, lang) {
  insert.run(id, 'Book ' + id, lang);
  link.run(id);
}

beforeEach(() => {
  db.exec('DELETE FROM read_books; DELETE FROM book_authors WHERE author_id=1; DELETE FROM books WHERE source_id=1');
  setMeta('following_seen:admin', '');
  markLibraryDedupProjectionStale();
});

test('following badge notices later arrivals in the same second regardless of id order', async () => {
  add('b\0one', 'ru');
  markLibraryDedupProjectionStale();
  markFollowingSeen('admin');
  add('a', 'en');
  add('z', 'en');
  markLibraryDedupProjectionStale();
  assert.equal(getFollowingNewCount('admin'), 2);
  await warmFollowingWindow();
  assert.equal(getFollowingNewCount('admin', { langs: ['ru'] }), 0);
  assert.equal(getFollowingNewCount('admin', { langs: ['en'] }), 2);
  markFollowingSeen('admin');
  assert.equal(getFollowingNewCount('admin', { langs: ['en'] }), 0);
  setMeta('following_seen:admin', '2026-12-19');
  markLibraryDedupProjectionStale();
  assert.equal(getFollowingNewCount('admin'), 0);
});

test('warm following lists retain matches beyond 5000 before language and read filtering', async () => {
  add('a', 'ru');
  db.transaction(() => {
    for (let i = 0; i < 5000; i++) add('x' + i, 'en');
  })();
  markLibraryDedupProjectionStale();
  const options = { langs: ['ru', 'fr'] };
  const cold = getFollowingNewBooks('admin', options);
  assert.equal(cold.total, 1);
  await warmFollowingWindow();
  assert.deepEqual(getFollowingNewBooks('admin', options), cold);
  assert.equal(getFollowingNewCount('admin', { ...options, unseenOnly: false }), 1);
  assert.equal(getFollowingNewCount('admin', { unseenOnly: false }), 5001);
  assert.equal(getFollowingNewBooks('admin', { pageSize: 10, page: 501 }).items.length, 1);
  markFollowingSeen('admin');
  add('0', 'ru');
  markLibraryDedupProjectionStale();
  await warmFollowingWindow();
  assert.equal(getFollowingNewCount('admin', options), 1);
  db.exec("INSERT INTO read_books(username, book_id) VALUES('admin','a')");
  markLibraryDedupProjectionStale();
  await warmFollowingWindow();
  assert.deepEqual(getFollowingNewBooks('admin', options).items.map(book => book.id), ['0']);
});

test('oversized following windows fall back to exact matches beyond the cache limit', async () => {
  add('a', 'ru');
  db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 40001)
    INSERT INTO books(id,source_id,title,authors,lang,ext,created_at,deleted)
    SELECT 'z'||i,1,'Other '||i,'Other','ru','fb2','2026-12-20 10:00:00',0 FROM n`);
  markLibraryDedupProjectionStale();
  await warmFollowingWindow();
  assert.equal(getFollowingNewCount('admin'), 1);
  assert.deepEqual(getFollowingNewBooks('admin').items.map(book => book.id), ['a']);
});
