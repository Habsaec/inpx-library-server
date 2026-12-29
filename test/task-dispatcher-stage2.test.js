import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DISPATCHER_LANES,
  MemoryBudget,
  HeavyTaskDispatcher,
  runDispatchedTask,
  getDispatcherStats,
  getMemoryBudgetSnapshot,
  resetDispatcherForTests
} from '../src/services/task-dispatcher.js';
import { runBackgroundTask, setBackgroundPressure } from '../src/services/background-tasks.js';
import {
  isServerBusyError,
  resolveDynamicConcurrency,
  registerLimiterRefresh,
  refreshMediaLimits
} from '../src/services/heavy-task-limiter.js';
import {
  getSevenZipMaxConcurrent,
  withSevenZipSlot,
  getSevenZipStats
} from '../src/seven-zip.js';
import {
  getSharpConcurrencyLimit,
  acquireSharpSlot,
  releaseSharpSlot,
  getSharpLimiterStats
} from '../src/services/cover.js';
import { getJxlWorkerLimit } from '../src/services/jxl-pool.js';
import { getPerfSnapshot, computeSlowdownReasons } from '../src/services/perf-metrics.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const MB = 1024 * 1024;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('MemoryBudget computes headroom, tracks reservations, and trims caches on shortfall', () => {
  let workingBytes = 700 * MB;
  let trimCalls = [];
  const budget = new MemoryBudget({
    limitBytes: 1000 * MB,
    getResourceState: () => ({ workingBytes, pressured: false, pressureLevel: 'normal', children: [{ pid: 1, rss: 40 * MB }] }),
    trimCaches: (factor) => {
      trimCalls.push(factor);
      workingBytes = 500 * MB; // simulate cache trim reclaiming 200 MB
      return { trimmed: 1, evicted: 10 };
    },
    trimCooldownMs: 0
  });

  // 85% of 1000 MB = 850 MB; 850 - 700 = 150 MB headroom
  assert.equal(budget.headroomBytes(), 150 * MB);
  assert.equal(budget.canFit(100 * MB), true);
  assert.equal(budget.canFit(200 * MB), false);

  const release = budget.reserve({ lane: 'catalog-write', name: 'index', estimatedRssMb: 100 });
  assert.equal(budget.reservedBytes, 100 * MB);
  assert.equal(budget.headroomBytes(), 50 * MB);

  // Need 200 MB -> triggers trimAll(0.25) -> workingBytes drops to 500 MB -> headroom 250 MB -> fits!
  assert.equal(budget.tryMakeRoom(200 * MB), true);
  assert.deepEqual(trimCalls, [0.25]);

  const snap = budget.snapshot();
  assert.equal(snap.limitMb, 1000);
  assert.equal(snap.reservedBytes, 100 * MB);
  assert.equal(snap.headroomBytes, 250 * MB);
  assert.equal(snap.actualChildRssBytes, 40 * MB);
  assert.equal(snap.trimCount, 1);

  release();
  release(); // idempotent
  assert.equal(budget.reservedBytes, 0);
});

test('HeavyTaskDispatcher enforces strict concurrency=1 on catalog-write lane', async () => {
  const budget = new MemoryBudget({
    limitBytes: 4096 * MB,
    getResourceState: () => ({ workingBytes: 512 * MB, pressured: false, pressureLevel: 'normal' })
  });
  const dispatcher = new HeavyTaskDispatcher({ budget, slots: 4, pollIntervalMs: 10 });

  let running = 0;
  let peak = 0;
  const order = [];
  const makeTask = (id) => dispatcher.run('catalog-write', `write-${id}`, async () => {
    running++;
    peak = Math.max(peak, running);
    order.push(`start-${id}`);
    await sleep(20);
    order.push(`end-${id}`);
    running--;
    return id;
  }, { estimatedRssMb: 120 });

  const results = await Promise.all([makeTask(1), makeTask(2), makeTask(3)]);
  assert.deepEqual(results, [1, 2, 3]);
  assert.equal(peak, 1);
  assert.deepEqual(order, ['start-1', 'end-1', 'start-2', 'end-2', 'start-3', 'end-3']);
  dispatcher.dispose();
});

test('HeavyTaskDispatcher enforces catalog-write and file-mutation mutual exclusion on <= 2 GiB RAM', async () => {
  const lowRamBudget = new MemoryBudget({
    limitBytes: 2048 * MB,
    getResourceState: () => ({ workingBytes: 400 * MB, pressured: false, pressureLevel: 'normal' })
  });
  const lowRamDispatcher = new HeavyTaskDispatcher({ budget: lowRamBudget, slots: 2, pollIntervalMs: 10 });
  assert.equal(lowRamDispatcher.stats().lowRamMode, true);

  let overlap = 0;
  let maxOverlap = 0;
  const t1 = lowRamDispatcher.run('catalog-write', 'index', async () => {
    overlap++;
    maxOverlap = Math.max(maxOverlap, overlap);
    await sleep(30);
    overlap--;
  }, { estimatedRssMb: 150 });
  const t2 = lowRamDispatcher.run('file-mutation', 'book-write', async () => {
    overlap++;
    maxOverlap = Math.max(maxOverlap, overlap);
    await sleep(30);
    overlap--;
  }, { estimatedRssMb: 150 });
  await Promise.all([t1, t2]);
  assert.equal(maxOverlap, 1, 'catalog-write and file-mutation must not overlap on <= 2 GiB RAM');
  lowRamDispatcher.dispose();

  // On > 2 GiB RAM with ample headroom, they CAN overlap.
  const highRamBudget = new MemoryBudget({
    limitBytes: 4096 * MB,
    getResourceState: () => ({ workingBytes: 400 * MB, pressured: false, pressureLevel: 'normal' })
  });
  const highRamDispatcher = new HeavyTaskDispatcher({ budget: highRamBudget, slots: 4, pollIntervalMs: 10 });
  assert.equal(highRamDispatcher.stats().lowRamMode, false);

  let highOverlap = 0;
  let highMaxOverlap = 0;
  const gate = Promise.withResolvers();
  const h1 = highRamDispatcher.run('catalog-write', 'index', async () => {
    highOverlap++;
    highMaxOverlap = Math.max(highMaxOverlap, highOverlap);
    await gate.promise;
    highOverlap--;
  }, { estimatedRssMb: 150 });
  const h2 = highRamDispatcher.run('file-mutation', 'book-write', async () => {
    highOverlap++;
    highMaxOverlap = Math.max(highMaxOverlap, highOverlap);
    gate.resolve();
    await sleep(10);
    highOverlap--;
  }, { estimatedRssMb: 150 });
  await Promise.all([h1, h2]);
  assert.equal(highMaxOverlap, 2, 'catalog-write and file-mutation may overlap on > 2 GiB RAM');
  highRamDispatcher.dispose();
});

test('HeavyTaskDispatcher defers maintenance while interactive-io is active', async () => {
  const budget = new MemoryBudget({
    limitBytes: 4096 * MB,
    getResourceState: () => ({ workingBytes: 400 * MB, pressured: false, pressureLevel: 'normal' })
  });
  const dispatcher = new HeavyTaskDispatcher({ budget, slots: 4, pollIntervalMs: 10 });

  const events = [];
  const gate = Promise.withResolvers();
  const ioTask = dispatcher.run('interactive-io', 'download', async () => {
    events.push('io-start');
    await gate.promise;
    events.push('io-end');
  }, { estimatedRssMb: 32 });

  const maintTask = dispatcher.run('maintenance', 'db-maint', async () => {
    events.push('maint-run');
  }, { estimatedRssMb: 16 });

  await sleep(25);
  assert.deepEqual(events, ['io-start'], 'maintenance must defer while interactive-io is active');
  assert.ok(dispatcher.stats().lanes.maintenance.deferred >= 1);

  gate.resolve();
  await Promise.all([ioTask, maintTask]);
  assert.deepEqual(events, ['io-start', 'io-end', 'maint-run']);
  dispatcher.dispose();
});

test('HeavyTaskDispatcher clamps interactive-io to 1 under pressure and rejects with 503 SERVER_BUSY at critical >= 92%', async () => {
  let state = { workingBytes: 860 * MB, pressured: true, pressureLevel: 'elevated' };
  let trimCalls = 0;
  const budget = new MemoryBudget({
    limitBytes: 1000 * MB,
    getResourceState: () => state,
    trimCaches: () => { trimCalls++; return { trimmed: 1, evicted: 0 }; },
    trimCooldownMs: 0
  });
  const dispatcher = new HeavyTaskDispatcher({ budget, slots: 4, interactiveMax: 4, pollIntervalMs: 10 });

  // Under elevated pressure, interactive-io clamps to 1 concurrent slot.
  let running = 0;
  let peak = 0;
  const runIo = (id) => dispatcher.run('interactive-io', `dl-${id}`, async () => {
    running++;
    peak = Math.max(peak, running);
    await sleep(20);
    running--;
    return id;
  }, { estimatedRssMb: 32 });

  const out = await Promise.all([runIo(1), runIo(2), runIo(3)]);
  assert.deepEqual(out, [1, 2, 3]);
  assert.equal(peak, 1, 'interactive-io must clamp to 1 slot under elevated memory pressure');
  assert.ok(trimCalls >= 1, 'trimAll(0.25) should be attempted when headroom is exceeded');
  assert.ok(budget.snapshot().throttledCount >= 1);

  // At critical >= 92% pressure, interactive-io rejects cleanly with structured SERVER_BUSY / 503.
  state = { workingBytes: 930 * MB, pressured: true, pressureLevel: 'critical' };
  await assert.rejects(
    dispatcher.run('interactive-io', 'dl-critical', async () => 'nope', { estimatedRssMb: 32 }),
    (err) => isServerBusyError(err) && err.status === 503 && err.retryAfterSeconds > 0
  );
  assert.equal(budget.snapshot().rejectedCount, 1);
  dispatcher.dispose();
});

test('HeavyTaskDispatcher defers catalog-write cleanly when memory headroom is exhausted and runs when freed', async () => {
  let workingBytes = 820 * MB; // 850 MB target - 820 MB = 30 MB headroom < 150 MB needed
  let trimCalls = 0;
  const budget = new MemoryBudget({
    limitBytes: 1000 * MB,
    getResourceState: () => ({ workingBytes, pressured: false, pressureLevel: 'normal' }),
    trimCaches: () => { trimCalls++; return { trimmed: 1, evicted: 0 }; },
    trimCooldownMs: 0
  });
  const dispatcher = new HeavyTaskDispatcher({ budget, slots: 2, pollIntervalMs: 10 });

  let started = false;
  const job = dispatcher.run('catalog-write', 'index-deferred', async () => {
    started = true;
    return 'completed';
  }, { estimatedRssMb: 150 });

  await sleep(30);
  assert.equal(started, false, 'catalog-write must defer when estimatedRssMb exceeds headroom');
  assert.ok(trimCalls >= 1);
  assert.ok(dispatcher.stats().lanes['catalog-write'].deferred >= 1);

  workingBytes = 500 * MB; // headroom becomes 350 MB >= 150 MB
  dispatcher.drain();
  assert.equal(await job, 'completed');
  assert.equal(started, true);
  dispatcher.dispose();
});

test('singleton dispatcher helpers and background-tasks maintenance wiring work end-to-end', async (t) => {
  resetDispatcherForTests({
    budget: new MemoryBudget({
      limitBytes: 4096 * MB,
      getResourceState: () => ({ workingBytes: 300 * MB, pressured: false, pressureLevel: 'normal' })
    }),
    slots: 4,
    pollIntervalMs: 10
  });
  t.after(() => {
    setBackgroundPressure(() => false);
    resetDispatcherForTests();
  });

  const events = [];
  const gate = Promise.withResolvers();
  const io = runDispatchedTask('interactive-io', 'cover', async () => {
    events.push('io-start');
    await gate.promise;
    events.push('io-end');
    return 'io-ok';
  }, { estimatedRssMb: 16 });

  const bg1 = runBackgroundTask('stage2-bg-job', async () => {
    events.push('bg-run');
    return 'bg-ok';
  }, 5_000);
  const bg2 = runBackgroundTask('stage2-bg-job', () => assert.fail('must coalesce duplicate'));
  assert.equal(bg1, bg2);

  await sleep(25);
  assert.deepEqual(events, ['io-start']);

  gate.resolve();
  assert.deepEqual(await Promise.all([io, bg1]), ['io-ok', 'bg-ok']);
  assert.deepEqual(events, ['io-start', 'io-end', 'bg-run']);

  const stats = getDispatcherStats();
  assert.deepEqual(Object.keys(stats.lanes), [...DISPATCHER_LANES]);
  assert.ok(stats.lanes['interactive-io'].completed >= 1);
  assert.ok(stats.lanes.maintenance.completed >= 1);
  assert.equal(getMemoryBudgetSnapshot().reservedBytes, 0);
});

test('dynamic concurrency scaling clamps 7z, sharp, and jxl-pool to 1 under memory pressure', async () => {
  assert.equal(resolveDynamicConcurrency('', { slots: 4, min: 1, max: 6, pressured: false }), 4);
  assert.equal(resolveDynamicConcurrency('', { slots: 4, min: 1, max: 6, pressured: true }), 1);

  assert.equal(getSevenZipMaxConcurrent({ slots: 4, pressured: false }), 4);
  assert.equal(getSevenZipMaxConcurrent({ slots: 4, pressured: true }), 1);
  assert.equal(getSharpConcurrencyLimit({ slots: 4, pressured: false }), 4);
  assert.equal(getSharpConcurrencyLimit({ slots: 4, pressured: true }), 1);
  assert.equal(getJxlWorkerLimit({ slots: 4, pressured: false }), 3);
  assert.equal(getJxlWorkerLimit({ slots: 4, pressured: true }), 1);

  // JXL_WORKERS=0 still disables pool even under pressure
  const prevJxl = process.env.JXL_WORKERS;
  process.env.JXL_WORKERS = '0';
  try {
    assert.equal(getJxlWorkerLimit({ slots: 4, pressured: true }), 0);
  } finally {
    if (prevJxl === undefined) delete process.env.JXL_WORKERS;
    else process.env.JXL_WORKERS = prevJxl;
  }

  // withSevenZipSlot releases slot even on error
  await assert.rejects(
    withSevenZipSlot(async () => {
      assert.equal(getSevenZipStats().active, 1);
      throw new Error('7z-boom');
    }),
    /7z-boom/
  );
  assert.equal(getSevenZipStats().active, 0);

  // sharp slot acquire/release and stats
  await acquireSharpSlot();
  assert.equal(getSharpLimiterStats().active, 1);
  releaseSharpSlot();
  assert.equal(getSharpLimiterStats().active, 0);

  // registerLimiterRefresh hook fires on refreshMediaLimits
  let refreshed = 0;
  const unregister = registerLimiterRefresh(() => { refreshed++; });
  try {
    refreshMediaLimits();
    assert.equal(refreshed, 1);
  } finally {
    unregister();
  }

  // book-archive-edit routes 7z through seven-zip's withSevenZipSlot semaphore
  const archiveEditSrc = fs.readFileSync(path.join(repoRoot, 'src', 'services', 'book-archive-edit.js'), 'utf8');
  assert.match(archiveEditSrc, /withSevenZipSlot/);
});

test('perf-metrics exposes dispatcher and memoryBudget and reports slowdownReasons', () => {
  const snap = getPerfSnapshot();
  assert.ok(snap.dispatcher && typeof snap.dispatcher === 'object');
  assert.ok(snap.dispatcher.lanes['interactive-io']);
  assert.ok(snap.dispatcher.lanes['catalog-write']);
  assert.ok(snap.dispatcher.lanes['file-mutation']);
  assert.ok(snap.dispatcher.lanes.maintenance);
  assert.ok(snap.memoryBudget && typeof snap.memoryBudget === 'object');
  assert.equal(typeof snap.memoryBudget.reservedBytes, 'number');

  const reasons = computeSlowdownReasons({
    dispatcher: { deferredTotal: 3, queuedTotal: 5 },
    memoryBudget: { throttledCount: 2, rejectedCount: 1, headroomMb: 12.5 }
  });
  const byCode = Object.fromEntries(reasons.map((r) => [r.code, r]));
  assert.ok(byCode.dispatcher_deferred);
  assert.equal(byCode.dispatcher_deferred.severity, 'warn');
  assert.ok(byCode.memory_budget_throttled);
  assert.equal(byCode.memory_budget_throttled.severity, 'critical');
});
