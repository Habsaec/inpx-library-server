import './test-env.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createInpxIndexControl, releasePreviousIndexOwner } from '../src/inpx-index-control.js';
import { initDb, db, getMeta, setMeta, ensureActiveBooksProjection } from '../src/db.js';
import { createUserActivityStore } from '../src/db/user-activity-log.js';
import { searchBooks, searchBooksAsync } from '../src/inpx.js';
import { currentQueryContext, queryAsync, stopQueryWorker, withQueryContext } from '../src/services/query-pool.js';
import { getCachedPageDataAsync, clearPageDataCache } from '../src/services/cache.js';
import { runBackgroundTask } from '../src/services/background-tasks.js';

initDb();
test.after(stopQueryWorker);

test('a timed out worker is replaced without losing waiting jobs', async () => {
  const slow = queryAsync('SELECT 1', [], { timeoutMs: 1 });
  const next = queryAsync('SELECT 2 AS n');
  await assert.rejects(slow, /timeout/);
  assert.deepEqual(await next, [{ n: 2 }]);
});

test('queued reads respect priority, isolate subscribers and allow cancellation', async () => {
  const order = [];
  const first = queryAsync('SELECT 0');
  const low = queryAsync('SELECT 1', [], { priority: 'background' }).then(() => order.push(1));
  const high = queryAsync('SELECT 2', [], { priority: 'critical' }).then(() => order.push(2));
  const controller = new AbortController();
  const cancelled = queryAsync('SELECT 3', [], { signal: controller.signal });
  controller.abort();
  const firstRead = queryAsync('SELECT 4 AS n').then(rows => {
    rows[0].n = 9;
    return rows;
  });
  const pair = [firstRead, queryAsync('SELECT 4 AS n')];
  await assert.rejects(cancelled, { name: 'AbortError' });
  const [a, b] = await Promise.all(pair);
  assert.equal(a[0].n, 9);
  assert.equal(b[0].n, 4);
  await Promise.all([first, low, high]);
  assert.deepEqual(order, [2, 1]);
});

test('overload sheds excess work without running synchronous fallback', async () => {
  const jobs = Array.from({ length: 129 }, (_, n) => queryAsync('SELECT ?', [n]));
  await assert.rejects(queryAsync('SELECT 42', [], { fallback: () => [] }), /full/);
  await Promise.all(jobs);
});

test('a shared computation survives one disconnect but cannot repopulate invalidated entries', async () => {
  const controller = new AbortController();
  const gate = Promise.withResolvers();
  let signal;
  const first = withQueryContext({ signal: controller.signal }, () => getCachedPageDataAsync('key', () => {
    signal = currentQueryContext().signal;
    return gate.promise;
  }));
  const second = getCachedPageDataAsync('key', () => assert.fail());
  await Promise.resolve();
  controller.abort();
  assert.equal(signal.aborted, false);
  clearPageDataCache();
  await getCachedPageDataAsync('key', () => 2);
  gate.resolve(1);
  assert.deepEqual(await Promise.all([first, second]), [1, 1]);
  assert.equal(await getCachedPageDataAsync('key', () => 3), 2);
});

test('maintenance is serialized and merges duplicates', async () => {
  const order = [];
  const job = runBackgroundTask('a', async () => {
    order.push(1);
    await Promise.resolve();
    order.push(2);
  });
  assert.equal(runBackgroundTask('a', () => assert.fail()), job);
  await Promise.all([job, runBackgroundTask('b', () => order.push(3))]);
  assert.deepEqual(order, [1, 2, 3]);
});

test('deep title pages match OFFSET across identical titles and mutations', async () => {
  db.exec("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<500) INSERT INTO books(id,title,title_sort,author_sort) SELECT i,'Title','title','writer' FROM n");
  await ensureActiveBooksProjection();
  for (const page of [30, 31, 32, 33, 2]) {
    if (page === 32) db.exec("UPDATE books SET title_sort='zzz' WHERE id='99'");
    const args = { page, pageSize: 7, sort: 'title' };
    const actual = await searchBooksAsync(args);
    assert.equal(actual.items.length, 7);
    assert.deepEqual(actual.items, searchBooks(args).items);
  }
});

test('all catalog sort orders preserve page boundaries with ties and missing ratings', async () => {
  db.exec("UPDATE books SET series_sort='s'||(id%4), series_index=id%8, lib_rate=CASE WHEN id%5>0 THEN id%6 END, date='2026-01-0'||(id%7+1)");
  for (const sort of ['title','recent','rating','author','series']) {
    for (const order of ['asc','desc']) {
      for (const page of [2,3,4,7,8,9]) {
        const args = { sort, order, page, pageSize: 13 };
        assert.deepEqual((await searchBooksAsync(args)).items, searchBooks(args).items, sort + order + page);
      }
    }
  }
});

test('worker and local fallback plans agree on grouping, counts and matches', async () => {
  db.exec("UPDATE books SET title_search='title'");
  for (const query of ['*itle', '~Title']) {
    for (const groupEditions of [true, false]) {
      for (const totalMode of ['exact', 'omit', 'capped']) {
        const args = { query, field: 'title', groupEditions, totalMode, pageSize: 3 };
        const local = searchBooks(args);
        assert.ok(local.items.length);
        if (query === '*itle' && totalMode === 'omit') assert.equal(local.total, local.items.length);
        assert.deepEqual(await searchBooksAsync(args), local);
      }
    }
  }
});

test('the file-backed log writer commits account activity before flush resolves', async t => {
  const store = createUserActivityStore({ db, registerQueue: false });
  t.after(() => store.disposeQueue());
  store.setAsyncMode(true);
  const { username } = db.prepare('SELECT username FROM users LIMIT 1').get();
  assert.ok(store.recordUserActivity(username, 'read', { bookId: '1' }));
  await store.flushUserActivityLog();
  assert.equal(store.getUserActivityLog(username).items[0].bookTitle, 'Title');
});

test('boot clears a recycled PID only and full index claim rolls back all markers together', () => {
  const control = createInpxIndexControl({ indexState: {} });
  setMeta('index_active', '1');
  setMeta('index_pid', String(process.pid + 1));
  assert.equal(releasePreviousIndexOwner(), false);
  assert.equal(getMeta('index_active'), '1');
  setMeta('index_pid', String(process.pid));
  assert.equal(releasePreviousIndexOwner(), true);
  setMeta('catalog_normalization_v1', 'done');
  db.exec(`CREATE TEMP TRIGGER fail_claim BEFORE INSERT ON meta WHEN NEW.key='index_pid'
    BEGIN SELECT RAISE(ABORT, 'claim failed'); END`);
  try {
    assert.throws(() => control.tryClaimClusterIndexLock(true), /claim failed/);
    assert.equal(getMeta('catalog_normalization_v1'), 'done');
    assert.equal(getMeta('index_active'), '');
  } finally {
    db.exec('DROP TRIGGER fail_claim');
  }
  try {
    assert.ok(control.tryClaimClusterIndexLock(true));
    assert.equal(getMeta('catalog_normalization_v1'), '');
  } finally {
    control.clearClusterIndexState();
  }
});
