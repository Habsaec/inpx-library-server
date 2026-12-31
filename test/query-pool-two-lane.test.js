import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-query-pool-stage1-'));
process.env.DATA_DIR = tmpDir;
process.env.LIBRARY_PATH = tmpDir;

const { db, initDb } = await import('../src/db.js');
const { config, automaticSqliteMemory } = await import('../src/config.js');
const {
  resolveQueryPoolConfig,
  retireIdleReaders,
  queryAsync,
  getQueryPoolStats,
  stopQueryWorker
} = await import('../src/services/query-pool.js');

initDb();

test.after(() => {
  stopQueryWorker();
  try { db.close(); } catch { /* ignore */ }
  try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Windows handle release */ }
});

test('resolveQueryPoolConfig enables 2-lane pool down to 1.5 GiB with per-lane cacheMb and 4 GiB mmap gate', () => {
  const prevCache = process.env.QUERY_WORKER_CACHE_MB;
  const prevMmap = process.env.QUERY_WORKER_MMAP_MB;
  delete process.env.QUERY_WORKER_CACHE_MB;
  delete process.env.QUERY_WORKER_MMAP_MB;

  try {
    const cap = Math.max(8, Math.floor(config.sqliteCacheSizeMb / 2));
    const ram1g = resolveQueryPoolConfig(1024 * 1024 ** 2);
    assert.equal(ram1g.lanes, 1);
    assert.equal(ram1g.hasTwoLanes, false);
    assert.equal(ram1g.has4GiB, false);
    assert.equal(ram1g.mmapMb, 0);
    assert.equal(ram1g.lowMemory, true);
    assert.equal(ram1g.totalMemMb, 1024);

    const ramBelow15g = resolveQueryPoolConfig(1536 * 1024 ** 2 - 1);
    assert.equal(ramBelow15g.lanes, 1);
    assert.equal(ramBelow15g.hasTwoLanes, false);
    assert.equal(ramBelow15g.mmapMb, 0);
    assert.equal(ramBelow15g.lowMemory, false);

    const ram15g = resolveQueryPoolConfig(1536 * 1024 ** 2);
    assert.equal(ram15g.lanes, 2);
    assert.equal(ram15g.hasTwoLanes, true);
    assert.equal(ram15g.has4GiB, false);
    assert.equal(ram15g.mmapMb, 0);
    assert.equal(ram15g.lowMemory, false);
    assert.equal(ram15g.laneCacheMb.interactive, Math.min(cap, 12));
    assert.equal(ram15g.laneCacheMb.heavy, Math.min(cap, 24));

    const ram2g = resolveQueryPoolConfig(2 * 1024 ** 3);
    assert.equal(ram2g.lanes, 2);
    assert.equal(ram2g.hasTwoLanes, true);
    assert.equal(ram2g.has4GiB, false);
    assert.equal(ram2g.mmapMb, 0);
    assert.equal(ram2g.laneCacheMb.interactive, Math.min(cap, 12));
    assert.equal(ram2g.laneCacheMb.heavy, Math.min(cap, 24));

    const ram3g = resolveQueryPoolConfig(3 * 1024 ** 3);
    assert.equal(ram3g.lanes, 2);
    assert.equal(ram3g.has4GiB, false);
    assert.equal(ram3g.mmapMb, 0);
    assert.equal(ram3g.laneCacheMb.interactive, Math.min(cap, 12));
    assert.equal(ram3g.laneCacheMb.heavy, Math.min(cap, 32));

    const ram4g = resolveQueryPoolConfig(4 * 1024 ** 3);
    assert.equal(ram4g.lanes, 2);
    assert.equal(ram4g.hasTwoLanes, true);
    assert.equal(ram4g.has4GiB, true);
    assert.equal(ram4g.lowMemory, false);
    assert.equal(ram4g.cacheMb, Math.min(cap, 64));
    assert.equal(ram4g.laneCacheMb.interactive, ram4g.cacheMb);
    assert.equal(ram4g.laneCacheMb.heavy, ram4g.cacheMb);

    process.env.QUERY_WORKER_CACHE_MB = '20';
    const overridden = resolveQueryPoolConfig(2 * 1024 ** 3);
    assert.equal(overridden.cacheMb, 20);
    assert.deepEqual(overridden.laneCacheMb, { interactive: 20, heavy: 20 });
  } finally {
    if (prevCache !== undefined) process.env.QUERY_WORKER_CACHE_MB = prevCache;
    else delete process.env.QUERY_WORKER_CACHE_MB;
    if (prevMmap !== undefined) process.env.QUERY_WORKER_MMAP_MB = prevMmap;
    else delete process.env.QUERY_WORKER_MMAP_MB;
  }
});

test('query-worker sets PRAGMA temp_store = FILE on <= 1024 MiB / lowMemory and MEMORY otherwise', async () => {
  const workerUrl = new URL('../src/services/query-worker.js', import.meta.url);

  const probeWorker = (workerData) => new Promise((resolve, reject) => {
    const worker = new Worker(workerUrl, { workerData });
    worker.once('message', (msg) => {
      void worker.terminate().catch(() => {}).finally(() => {
        if (!msg?.ok) reject(new Error(msg?.message || 'worker query failed'));
        else resolve(msg.result);
      });
    });
    worker.once('error', (err) => {
      void worker.terminate().catch(() => {}).finally(() => reject(err));
    });
    worker.postMessage({ id: 1, sql: 'PRAGMA temp_store', params: [], mode: 'get' });
  });

  const lowMemRow = await probeWorker({
    dbPath: config.dbPath,
    cacheMb: 12,
    mmapMb: 0,
    lane: 'interactive',
    totalMemMb: 1024,
    lowMemory: true
  });
  assert.equal(Number(lowMemRow?.temp_store), 1, 'lowMemory worker must set PRAGMA temp_store = FILE (1)');

  const lowMemByTotalRow = await probeWorker({
    dbPath: config.dbPath,
    cacheMb: 12,
    mmapMb: 0,
    lane: 'interactive',
    totalMemMb: 768
  });
  assert.equal(Number(lowMemByTotalRow?.temp_store), 1, 'totalMemMb <= 1024 must set PRAGMA temp_store = FILE (1)');

  const normalMemRow = await probeWorker({
    dbPath: config.dbPath,
    cacheMb: 12,
    mmapMb: 0,
    lane: 'interactive',
    totalMemMb: 2048,
    lowMemory: false
  });
  assert.equal(Number(normalMemRow?.temp_store), 2, '> 1024 MiB worker must set PRAGMA temp_store = MEMORY (2)');
});

test('getQueryPoolStats exposes per-lane byLane metrics with bounded 64-sample rings', async () => {
  stopQueryWorker();
  const before = getQueryPoolStats();
  assert.ok(before.byLane?.interactive, 'byLane.interactive must be present');
  assert.ok(before.byLane?.heavy, 'byLane.heavy must be present');

  const expectedKeys = [
    'active', 'queued', 'completed', 'rejected', 'timeouts',
    'maxWaitMs', 'maxSqlMs', 'waitP95Ms', 'sqlP95Ms'
  ];
  for (const laneName of ['interactive', 'heavy']) {
    for (const key of expectedKeys) {
      assert.equal(typeof before.byLane[laneName][key], 'number', `byLane.${laneName}.${key} must be a number`);
    }
  }

  // Run > 64 interactive queries to exercise ring wrap-around, plus heavy queries.
  for (let i = 0; i < 70; i++) {
    const row = await queryAsync('SELECT ? AS n', [i], { mode: 'get', lane: 'interactive' });
    assert.equal(row.n, i);
  }
  const heavyRow = await queryAsync('SELECT 99 AS n', [], { mode: 'get', lane: 'heavy' });
  assert.equal(heavyRow.n, 99);

  const after = getQueryPoolStats();
  assert.equal(after.byLane.interactive.completed - before.byLane.interactive.completed, 70);
  assert.equal(after.byLane.heavy.completed - before.byLane.heavy.completed, 1);
  assert.equal(after.byLane.interactive.active, 0);
  assert.equal(after.byLane.interactive.queued, 0);
  assert.ok(after.byLane.interactive.maxSqlMs >= 0);
  assert.ok(after.byLane.interactive.sqlP95Ms >= 0);
  assert.ok(after.byLane.interactive.waitP95Ms >= 0);
  assert.ok(after.byLane.heavy.maxSqlMs >= 0);

  stopQueryWorker();
});

test('FTS schema race discards the stale reader and restores its low-memory settings', async t => {
  const url = new URL('../src/services/query-worker.js', import.meta.url);
  // Simulate a connection that cannot reconstruct FTS even with a fresh statement.
  const worker = new Worker(`
    const Database = require('better-sqlite3');
    const prepare = Database.prototype.prepare;
    let stale;
    Database.prototype.prepare = function(sql) {
      stale ??= this;
      if (sql === 'SELECT count(*) FROM books_fts' && this === stale) {
        throw new Error('vtable constructor failed: books_fts');
      }
      if (this !== stale && stale.open) throw new Error('old reader still open');
      return prepare.call(this, sql);
    };
    import(${JSON.stringify(url.href)});
  `, { eval: true, workerData: { dbPath: config.dbPath, lowMemory: true } });
  t.after(() => worker.terminate());
  async function get(sql) {
    const reply = once(worker, 'message');
    worker.postMessage({ id: 1, sql, mode: 'get' });
    const [msg] = await reply;
    assert.ok(msg.ok, msg.message);
    return msg.result;
  }
  assert.equal((await get('PRAGMA temp_store')).temp_store, 1);
  assert.deepEqual(await get('SELECT count(*) FROM books_fts'), { 'count(*)': 0 });
  assert.equal((await get('PRAGMA temp_store')).temp_store, 1);
});

test('automatic SQLite memory leaves room for the OS and caps large hosts', () => {
  for (const ram of [256, 512]) {
    assert.deepEqual(automaticSqliteMemory(ram), { cacheMb: 16, mmapMb: 0 });
  }
  for (const ram of [513, 1024, 1536, 2048]) {
    assert.deepEqual(automaticSqliteMemory(ram), { cacheMb: 16, mmapMb: 0 });
  }
  for (const ram of [2049, 4095]) {
    assert.deepEqual(automaticSqliteMemory(ram), { cacheMb: 16, mmapMb: 64 });
  }
  for (const ram of [4096, 7692, 8192, 16384, 65536]) {
    assert.deepEqual(automaticSqliteMemory(ram), { cacheMb: 16, mmapMb: 256 });
  }
});

test('automatic SQLite budgets apply at startup and when readers restart', async (t) => {
  const prev = { ...process.env };
  t.after(() => {
    for (const key of ['QUERY_WORKER_CACHE_MB', 'QUERY_WORKER_MMAP_MB']) {
      if (prev[key] == null) delete process.env[key];
      else process.env[key] = prev[key];
    }
    stopQueryWorker();
  });
  delete process.env.QUERY_WORKER_CACHE_MB;
  delete process.env.QUERY_WORKER_MMAP_MB;
  const read = (lane, pragma) => queryAsync('PRAGMA ' + pragma, [], { mode: 'get', lane }).then(row => row[pragma]);
  async function check() {
    const readers = resolveQueryPoolConfig();
    const { sqliteCacheSizeMb: cacheMb, sqliteMmapSizeMb: mmapMb } = config;
    assert.equal(db.pragma('cache_size', { simple: true }), -cacheMb * 1024);
    assert.equal(db.pragma('mmap_size', { simple: true }), mmapMb * 1048576);
    for (const lane of readers.lanes === 2 ? ['interactive', 'heavy'] : ['interactive']) {
      assert.equal(await read(lane, 'cache_size'), -readers.laneCacheMb[lane] * 1024);
      assert.equal(await read(lane, 'mmap_size'), readers.mmapMb * 1048576);
    }
  }
  stopQueryWorker();
  await check();
  stopQueryWorker();
  await check();
  process.env.QUERY_WORKER_CACHE_MB = '21';
  process.env.QUERY_WORKER_MMAP_MB = '32';
  stopQueryWorker();
  assert.equal(resolveQueryPoolConfig().cacheMb, 21);
  assert.equal(resolveQueryPoolConfig().mmapMb, 32);
  await check();
});

test('idle readers release memory without interrupting work or losing the next request', async () => {
  stopQueryWorker();
  const read = n => queryAsync('SELECT ? AS n', [n], { mode: 'get', lane: 'interactive' });
  const first = read(1);
  const next = read(2);
  retireIdleReaders(90_000, performance.now() + 100_000);
  assert.deepEqual(await Promise.all([first, next]), [{ n: 1 }, { n: 2 }]);
  const now = performance.now();
  retireIdleReaders(90_000, now + 10_000);
  assert.deepEqual(getQueryPoolStats().activeLanes, ['interactive']);
  const failures = getQueryPoolStats().failures;
  retireIdleReaders(90_000, now + 100_000);
  assert.deepEqual(getQueryPoolStats().activeLanes, []);
  assert.deepEqual(await read(3), { n: 3 });
  assert.equal(getQueryPoolStats().failures, failures);
  stopQueryWorker();
});

test('passive status polling does not restart readers for an expired healthy FTS snapshot', async t => {
  const { getBooksFtsStatus } = await import('../src/db.js');
  const { getIndexStatus } = await import('../src/inpx.js');
  const snapshot = getBooksFtsStatus({ force: true });
  assert.ok(['empty', 'ok'].includes(snapshot.status));
  stopQueryWorker();
  const later = Date.now() + 120_000;
  t.mock.method(Date, 'now', () => later);
  assert.deepEqual(getIndexStatus({ refreshFts: false }).ftsStatus, snapshot);
  assert.deepEqual(getQueryPoolStats().activeLanes, []);
  const { registerAdminMonitoringRoutes } = await import('../src/routes/admin/monitoring.js');
  const routes = new Map();
  registerAdminMonitoringRoutes({ get: (url, ...handlers) => routes.set(url, handlers.at(-1)) }, {
    getOperationsSnapshot: () => ({}), getServiceValidation: () => ({ ok: true })
  });
  for (const url of ['/monitoring/snapshot', '/api/operations']) {
    const body = await new Promise((resolve, reject) => {
      routes.get(url)({ query: {} }, { json: resolve }, reject);
    });
    assert.deepEqual(body.indexStatus.ftsStatus, snapshot);
    assert.deepEqual(getQueryPoolStats().activeLanes, [], url);
  }
  assert.deepEqual(getIndexStatus().ftsStatus, snapshot);
  assert.ok(getQueryPoolStats().activeLanes.length > 0);
  await queryAsync('SELECT 1', [], { lane: 'heavy' });
});
