import './test-env.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createInpxIndexControl, releasePreviousIndexOwner } from '../src/inpx-index-control.js';
import { initDb, db, getMeta, setMeta, ensureActiveBooksProjection } from '../src/db.js';
import { createUserActivityStore } from '../src/db/user-activity-log.js';
import { searchBooks, searchBooksAsync } from '../src/inpx.js';
import { getQueryPoolStats, currentQueryContext, queryAsync, stopQueryWorker, withQueryContext } from '../src/services/query-pool.js';
import Database from 'better-sqlite3';
import { createUsersStore } from '../src/db/users.js';
import { runWriteWithRetry } from '../src/services/db-write-queue.js';
import { adjustPageCacheBudget, getStaleOrSchedule, getStaleOrScheduleAsync, getCachedPageData, getCachedPageDataAsync, clearPageDataCache } from '../src/services/cache.js';
import { SizedCache } from '../src/services/sized-cache.js';
import { runBackgroundTask, setBackgroundPressure } from '../src/services/background-tasks.js';

initDb();
test.after(stopQueryWorker);

test('page refresh replaces only its own entry and async hits promote hot pages', async () => {
  const max = adjustPageCacheBudget(0, Infinity);
  if (max < 2) return;
  const fill = () => {
    clearPageDataCache();
    for (let i = 0; i < max; i++) getCachedPageData(i, () => i);
  };
  try {
    for (const refresh of [getStaleOrSchedule, getStaleOrScheduleAsync]) {
      fill();
      assert.equal(await refresh(1, () => 'new', 0), 1);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(getCachedPageData(1, () => 'miss'), 'new');
      assert.equal(getCachedPageData(0, () => 'miss'), 0);
    }
    for (const read of [getCachedPageDataAsync, getStaleOrScheduleAsync]) {
      fill();
      assert.equal(await read(0, () => 'miss'), 0);
      getCachedPageData(max, () => max);
      assert.equal(getCachedPageData(0, () => 'miss'), 0);
      assert.equal(getCachedPageData(1, () => 'miss'), 'miss');
    }
    fill();
    assert.throws(() => getCachedPageData(max, () => { throw Error('failed'); }), /failed/);
    assert.equal(getCachedPageData(0, () => 'miss'), 0);
  } finally {
    clearPageDataCache();
  }
});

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
  db.exec("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<2100) INSERT INTO books(id,title,title_sort,author_sort) SELECT i,'Title','title','writer' FROM n");
  await ensureActiveBooksProjection();
  for (const page of [30, 31, 32, 33, 205, 206, 2]) {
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
      for (const page of [2,3,4,7,8,9,130,131,132,161,162]) {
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

test('background saturation leaves space for reader requests', async () => {
  const bg = { priority: 'background', lane: 'interactive' };
  const jobs = Array.from({ length: 97 }, (_, n) => queryAsync('SELECT ?', [n], bg));
  await assert.rejects(queryAsync('SELECT 98', [], bg), /full/);
  assert.deepEqual(await queryAsync('SELECT 99 AS n', [], { priority: 'critical' }), [{ n: 99 }]);
  await Promise.all(jobs);
});

test('memory pressure evicts old pages and preserves the newest entry', () => {
  clearPageDataCache();
  const max = adjustPageCacheBudget(0, Infinity);
  try {
    for (let i = 0; i < max; i++) getCachedPageData(i, () => i);
    const reduced = adjustPageCacheBudget(Number.MAX_VALUE);
    assert.equal(adjustPageCacheBudget(0, 0), reduced);
    assert.equal(reduced, Math.max(1, Math.floor(max / 4)));
    assert.equal(getCachedPageData(max - 1, () => -1), max - 1);
    if (max > 1) assert.equal(getCachedPageData(0, () => -1), -1);
  } finally {
    clearPageDataCache();
    assert.equal(adjustPageCacheBudget(0, Infinity), max);
  }
});

test('a recovery marker is single-use and a pause or cancellation prevents boot recovery', () => {
  const control = createInpxIndexControl({ indexState: {} });
  const task = { sourceId: 1, incremental: true };
  try {
    for (const flag of ['index_pause_requested', 'index_cancel_requested']) {
      assert.ok(control.tryClaimClusterIndexLock(false, task));
      const token = getMeta('index_resume');
      assert.ok(token);
      setMeta(flag, '1');
      assert.equal(control.tryClaimClusterIndexLock(false, task, token), false);
      assert.ok(releasePreviousIndexOwner());
      assert.equal(getMeta('index_resume'), '');
    }
    assert.ok(control.tryClaimClusterIndexLock(false, task));
    const token = getMeta('index_resume');
    assert.ok(releasePreviousIndexOwner());
    assert.equal(control.tryClaimClusterIndexLock(false, task, token + 'x'), false);
    assert.ok(control.tryClaimClusterIndexLock(false, task, token));
    assert.equal(control.tryClaimClusterIndexLock(false, task, token), false);
  } finally { control.clearClusterIndexState(); }
});

test('a full SQLite database rolls back without busy retries and accepts later writes', async () => {
  const disk = new Database(':memory:');
  try {
    disk.exec('CREATE TABLE saved (data BLOB); INSERT INTO saved VALUES (1)');
    disk.pragma('max_page_count = ' + disk.pragma('page_count', { simple: true }));
    let attempts = 0;
    await assert.rejects(runWriteWithRetry(disk.transaction(() => {
      attempts++;
      disk.exec('UPDATE saved SET data=2; INSERT INTO saved VALUES (zeroblob(1000000))');
    })), { code: 'SQLITE_FULL' });
    assert.equal(attempts, 1);
    assert.deepEqual(disk.prepare('SELECT data FROM saved').all(), [{ data: 1 }]);
    await runWriteWithRetry(() => disk.exec('UPDATE saved SET data=3'));
    assert.equal(disk.prepare('SELECT data FROM saved').get().data, 3);
  } finally { disk.close(); }
});

test('account deletion takes a write lock before reading activity', () => {
  const peer = new Database(db.name, { timeout: 1 });
  try {
    db.exec("INSERT INTO users(username,password_hash,role) VALUES('locktest','test','user')");
    let checked = false;
    const store = createUsersStore({ db, getMeta, discardUserActivityLog() {
      assert.throws(() => peer.exec("INSERT INTO meta(key,value) VALUES('competing','1')"), { code: 'SQLITE_BUSY' });
      checked = true;
    } });
    assert.equal(store.deleteUser('locktest'), 1);
    assert.ok(checked);
  } finally { peer.close(); }
});

test('slow worker profiles exclude SQL and bound values', async () => {
  await queryAsync('WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<2000000) SELECT sum(i), ? AS private_alias FROM n', ['private_value']);
  const { slowQueries } = getQueryPoolStats();
  assert.ok(slowQueries.length > 0 && slowQueries.length <= 10);
  assert.ok(slowQueries[0].maxMs >= 100);
  assert.doesNotMatch(JSON.stringify(slowQueries), /private_|SELECT/);
});

test('page budgets account for replacements, touches, byte and entry limits', () => {
  const cache = new SizedCache(220);
  cache.set('a', 'a', 3);
  cache.set('b', 'b', 3);
  cache.touch('a');
  assert.equal(cache.set('c', 'c', 3), 1);
  assert.deepEqual([...cache.keys()], ['a', 'c']);
  cache.set('c', new Uint8Array(300), 3);
  assert.equal(cache.size, 1);
  assert.equal(cache.set('d', 'd', 1), 1);
  cache.delete('d');
  assert.equal(cache.bytes, 0);
});

test('each queued task gets its own pressure check even after a slow predecessor', async t => {
  let checks = 0;
  setBackgroundPressure(() => { checks++; return false; });
  t.after(() => setBackgroundPressure(() => false));
  const first = runBackgroundTask('slow-first', () => new Promise(resolve => setTimeout(resolve, 50)), 0);
  const second = runBackgroundTask('after-slow', () => checks, 20);
  await first;
  assert.ok(await second);
});
