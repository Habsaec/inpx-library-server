import test from 'node:test';
import assert from 'node:assert/strict';
import { initDb, db, ensureSchemaIndexes, setMeta } from '../src/db.js';
import { getRecentArrivals, markLibraryDedupProjectionStale } from '../src/inpx.js';

import { createInpxLibraryViewsStore } from '../src/inpx-library-views.js';

test('grouped recent default page walks the created_at index and memoizes the filtered total', async (t) => {
  initDb();
  db.prepare("INSERT INTO sources (id, name, type, path, enabled) VALUES (1, 'recent-plan', 'folder', '/', 1)").run();
  const insert = db.prepare(`
    INSERT INTO books (id, title, authors, title_sort, author_sort, deleted, source_id, created_at, lang, ext, file_name)
    VALUES (?, ?, 'Author', ?, 'author', 0, 1, ?, 'ru', 'fb2', ?)
  `);
  const seed = db.transaction(() => {
    insert.run('wa-new', 'Work A', 'work a', '2026-03-19 10:00:00', 'wa-new.fb2');
    insert.run('wa-old', 'Work A', 'work a', '2026-03-18 10:00:00', 'wa-old.fb2');
    insert.run('wb-new', 'Work B', 'work b', '2026-03-20 10:00:00', 'wb-new.fb2');
    insert.run('wb-old', 'Work B', 'work b', '2026-03-01 10:00:00', 'wb-old.fb2');
    insert.run('wc-1', 'Work C', 'work c', '2026-03-17 10:00:00', 'wc-1.fb2');
    insert.run('wc-2', 'Work C', 'work c', '2026-03-16 10:00:00', 'wc-2.fb2');
    for (let i = 0; i < 200; i += 1) {
      const stamp = `2026-02-20 ${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00`;
      insert.run(`filler-${i}`, `Filler ${i}`, `filler ${i}`, stamp, `filler-${i}.fb2`);
    }
  });
  seed();
  ensureSchemaIndexes({ sync: true });
  db.exec('ANALYZE');
  const expected = getRecentArrivals({ groupEditions: true, page: 1, pageSize: 24, sort: 'recent' });
  assert.equal(expected.total, 203, 'three works from paired editions plus 200 fillers');
  assert.deepEqual(expected.items.slice(0, 3).map((b) => b.id), ['wb-new', 'wa-new', 'wc-1']);

  for (const options of [
    { groupEditions: true, page: 3, pageSize: 1 },
    { groupEditions: true, sort: 'title', lang: 'ru' },
    { hideReadUser: 'reader', page: 2 },
    { groupEditions: true, lang: 'en' }
  ]) {
    const [a, b] = await Promise.all([1, 2].map(() => getRecentArrivals(options, { background: true })));
    assert.deepEqual(a, getRecentArrivals(options));
    assert.deepEqual(b, a);
  }
  const store = createInpxLibraryViewsStore({
    applyOrder: sql => sql, mapBookListRow: row => row, attachSeriesListsToBooks() {}
  });
  await store.warmRecentLanguages();
  for (const options of [{}, { lang: 'ru' }, { langs: ['ru', 'en'] }, { lang: 'en' }, { format: 'epub' }]) {
    assert.equal(store.getRecentArrivals(options).total, getRecentArrivals(options).total);
  }

  // Recompute the cutoff/total memo, then inspect the SQL and query plan of the hot call.
  markLibraryDedupProjectionStale();
  const prepared = t.mock.method(db, 'prepare');
  const result = getRecentArrivals({ groupEditions: true, page: 1, pageSize: 24, sort: 'recent' });
  assert.deepEqual(result.items.slice(0, 3).map((b) => b.id), ['wb-new', 'wa-new', 'wc-1']);

  const sqlsNow = () => prepared.mock.calls.map((call) => String(call.arguments[0]));
  const sqls = sqlsNow();
  const countSqls = () => sqlsNow().filter((sql) => sql.includes('SELECT COUNT(DISTINCT') && sql.includes('FROM active_books b')).length;
  const pageSql = sqls.find((sql) => sql.includes('AS __workKey') && sql.includes('FROM active_books b'));
  assert.ok(pageSql, 'the grouped recent page should use the streaming edition walk');
  assert.doesNotMatch(pageSql, /\bGROUP BY\b/, 'no full-window GROUP BY (TEMP B-TREE over the whole 30-day window)');
  assert.match(pageSql, /ORDER BY SUBSTR\(b\.created_at, 1, 19\) DESC, b\.id DESC/);

  const plan = db.prepare(`EXPLAIN QUERY PLAN ${pageSql}`).all(result.cutoffStamp)
    .map((row) => row.detail).join(' | ');
  assert.match(plan, /idx_books_created_at19/, 'page walk uses the created_at index');
  assert.doesNotMatch(plan, /TEMP B-TREE/, 'no temporary sort/group B-tree for the recent page');

  // Sampled stats on a large catalog can make deleted=0 appear highly selective.
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='sqlite_stat4'").get()) {
    db.exec("DELETE FROM sqlite_stat4 WHERE tbl='books'");
  }
  db.exec(`
    UPDATE sqlite_stat1 SET stat='673738' || substr(stat,instr(stat,' ')) WHERE tbl='books';
    UPDATE sqlite_stat1 SET stat='522979 1001' WHERE idx='idx_books_deleted_deleted0';
    UPDATE sqlite_stat1 SET stat='673738 1001 1' WHERE idx LIKE 'idx_books_created_at19%';

    ANALYZE sqlite_schema;
  `);

  setMeta('library_stats_snapshot', JSON.stringify({ totalBooks: 522979 }));
  markLibraryDedupProjectionStale();
  const large = getRecentArrivals({ groupEditions: true, page: 1, pageSize: 24, sort: 'recent' });
  assert.deepEqual(large.items, result.items);
  const largeSql = sqlsNow().findLast(sql => sql.includes('AS __workKey'));
  const sampled = db.prepare(`EXPLAIN QUERY PLAN ${largeSql}`).all(result.cutoffStamp)
    .map(row => row.detail).join(' | ');
  assert.match(sampled, /idx_books_created_at19/);
  assert.doesNotMatch(sampled, /TEMP B-TREE/);

  const beforeSecond = countSqls();
  getRecentArrivals({ groupEditions: true, page: 1, pageSize: 24, sort: 'recent' });
  assert.equal(countSqls(), beforeSecond, 'the grouped total is memoized for the same filters');

  insert.run('wd-new', 'Work D', 'work d', '2026-03-10 10:00:00', 'wd-new.fb2');
  markLibraryDedupProjectionStale();
  const afterInsert = getRecentArrivals({ groupEditions: true, page: 1, pageSize: 24, sort: 'recent' });
  assert.equal(afterInsert.total, 204, 'catalog invalidation drops the memoized total');
});
