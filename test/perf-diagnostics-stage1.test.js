import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  sampleProcessCpuPercent,
  sampleEventLoopLag,
  refreshServerMetricsSample
} from '../src/services/server-metrics.js';
import {
  createPerfMetricsMiddleware,
  getPerfSnapshot,
  recordEventLoopStall,
  getEventLoopStallStats,
  computeSlowdownReasons
} from '../src/services/perf-metrics.js';
import {
  getWalCheckpointStats,
  recordWalCheckpointResult
} from '../src/services/post-index-maintenance.js';
import {
  runWriteWithRetry,
  getWriteRetryStats
} from '../src/services/db-write-queue.js';
import { createTaskLimiter } from '../src/services/heavy-task-limiter.js';
import { renderOperations } from '../src/templates/admin/operations.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

test('server-metrics: multiple polls read latest snapshot without resetting shared state', () => {
  refreshServerMetricsSample();
  const cpu1 = sampleProcessCpuPercent();
  const cpu2 = sampleProcessCpuPercent();
  assert.deepEqual(cpu1, cpu2);
  assert.notEqual(cpu1, cpu2);

  const lag1 = sampleEventLoopLag();
  const lag2 = sampleEventLoopLag();
  assert.deepEqual(lag1, lag2);
  assert.notEqual(lag1, lag2);
  assert.equal(typeof lag1.p50, 'number');
  assert.equal(typeof lag1.p99, 'number');
  assert.equal(typeof lag1.max, 'number');
});

test('perf-metrics: records event-loop stalls in a bounded 20-entry ring and exposes in snapshot', () => {
  const beforeCount = getEventLoopStallStats().count;
  const now = Date.now();
  for (let i = 1; i <= 25; i++) {
    recordEventLoopStall({
      at: now + i,
      durationMs: 2000 + i * 10,
      indexing: i % 2 === 0,
      slowRequests: [`GET /slow/${i} 500ms`]
    });
  }
  const stalls = getEventLoopStallStats();
  assert.equal(stalls.count, beforeCount + 25);
  assert.equal(stalls.recent.length, 20);
  assert.equal(stalls.recent[0].durationMs, 2000 + 6 * 10);
  assert.equal(stalls.recent[19].durationMs, 2000 + 25 * 10);

  const snap = getPerfSnapshot();
  assert.equal(snap.stalls.count, stalls.count);
  assert.equal(snap.stalls.recent.length, 20);
});

test('perf-metrics: tracks per-route busy503 alongside errors', () => {
  const middleware = createPerfMetricsMiddleware();

  const runReq = (routePath, statusCode) => {
    const req = {
      method: 'GET',
      path: routePath,
      baseUrl: '',
      route: { path: routePath },
      query: {}
    };
    const res = new EventEmitter();
    res.statusCode = statusCode;
    res.writableFinished = true;
    middleware(req, res, () => {
      res.emit('finish');
    });
  };

  runReq('/api/test-stage1-busy', 200);
  runReq('/api/test-stage1-busy', 503);
  runReq('/api/test-stage1-busy', 503);
  runReq('/api/test-stage1-busy', 500);

  const snap = getPerfSnapshot();
  const route = snap.hottestRoutes.find((r) => r.route === 'GET /api/test-stage1-busy');
  assert.ok(route, 'route should appear in hottestRoutes');
  assert.equal(route.count, 4);
  assert.equal(route.busy503, 2);
  assert.equal(route.errors, 3);
});

test('post-index-maintenance: records structured walCheckpointStats and exposes via getPerfSnapshot', () => {
  const before = getWalCheckpointStats();
  recordWalCheckpointResult({
    ms: 140,
    passive: { busy: 0, log: 100, checkpointed: 100 },
    truncate: { skipped: false, ok: true, size: 64 * 1024 * 1024, newSize: 0, busy: 0, ms: 40 }
  });
  recordWalCheckpointResult({
    ms: 320,
    passive: { busy: 1, log: 50, checkpointed: 10 },
    truncate: { skipped: false, ok: false, size: 40 * 1024 * 1024, newSize: 40 * 1024 * 1024, busy: 1, ms: 50 }
  });

  const after = getWalCheckpointStats();
  assert.equal(after.runs, before.runs + 2);
  assert.equal(after.busyRuns, before.busyRuns + 1);
  assert.equal(after.truncates, before.truncates + 1);
  assert.equal(after.lastMs, 320);
  assert.ok(after.maxMs >= 320);
  assert.ok(after.lastAt > 0);
  assert.equal(after.lastReclaimedBytes, 64 * 1024 * 1024);
  assert.equal(after.totalReclaimedBytes, before.totalReclaimedBytes + 64 * 1024 * 1024);

  const snap = getPerfSnapshot();
  assert.equal(snap.wal.checkpoint.runs, after.runs);
  assert.equal(snap.wal.checkpoint.totalReclaimedBytes, after.totalReclaimedBytes);
});

test('db-write-queue: tracks backoffSamples p95/p99 and per-tag retry stats', async () => {
  const before = getWriteRetryStats();
  let calls = 0;
  const result = await runWriteWithRetry(() => {
    calls += 1;
    if (calls < 3) {
      const err = new Error('database is locked');
      err.code = 'SQLITE_BUSY';
      throw err;
    }
    return 'ok';
  }, { maxAttempts: 4, baseDelayMs: 5, maxDelayMs: 20, jitter: false, tag: 'stage1-tag-ok' });
  assert.equal(result, 'ok');

  await assert.rejects(() => runWriteWithRetry(() => {
    const err = new Error('database is locked');
    err.code = 'SQLITE_BUSY_SNAPSHOT';
    throw err;
  }, { maxAttempts: 2, baseDelayMs: 5, maxDelayMs: 10, jitter: false, tag: 'stage1-tag-fail' }), /database is locked/);

  const after = getWriteRetryStats();
  assert.equal(after.retries, before.retries + 3);
  assert.equal(after.exhausted, before.exhausted + 1);
  assert.equal(typeof after.p95BackoffMs, 'number');
  assert.equal(typeof after.p99BackoffMs, 'number');
  assert.ok(after.p95BackoffMs >= 0);
  assert.ok(after.p99BackoffMs >= after.p95BackoffMs);
  assert.equal(after.byTag['stage1-tag-ok'].retries, 2);
  assert.equal(after.byTag['stage1-tag-ok'].exhausted, 0);
  assert.equal(after.byTag['stage1-tag-fail'].retries, 1);
  assert.equal(after.byTag['stage1-tag-fail'].exhausted, 1);
});

test('heavy-task-limiter: stats() tracks rejected, timedOut, and maxWaitMs', async () => {
  const limiter = createTaskLimiter({
    name: 'test-stage1',
    max: 1,
    maxQueue: 1,
    timeoutMs: 35
  });

  const release1 = await limiter.acquire();
  const queuedTimeout = limiter.acquire();
  await assert.rejects(() => limiter.acquire(), /queue is full/);
  await assert.rejects(() => queuedTimeout, /waited too long/);

  const statsAfterErrors = limiter.stats();
  assert.equal(statsAfterErrors.rejected, 1);
  assert.equal(statsAfterErrors.timedOut, 1);
  assert.ok(statsAfterErrors.maxWaitMs >= 20, `expected maxWaitMs >= 20, got ${statsAfterErrors.maxWaitMs}`);

  // Also verify wait time recorded when a queued task is granted
  const queuedGrant = limiter.acquire();
  await new Promise((r) => setTimeout(r, 15));
  release1();
  const release2 = await queuedGrant;
  release2();
  const finalStats = limiter.stats();
  assert.equal(finalStats.active, 0);
  assert.equal(finalStats.queued, 0);
  assert.equal(finalStats.rejected, 1);
  assert.equal(finalStats.timedOut, 1);
});

test('perf-metrics: computeSlowdownReasons synthesizes and prioritizes active signals', () => {
  assert.deepEqual(computeSlowdownReasons({}), []);

  const now = Date.now();
  const reasons = computeSlowdownReasons({
    now,
    resources: { pressured: true, workingBytes: 900 * 1024 * 1024 },
    indexingPressure: true,
    writes: { retry: { waiting: 2, exhausted: 0, maxBackoffMs: 120 } },
    background: { deferred: 4 },
    limiters: {
      download: { active: 4, queued: 10, max: 4, maxQueue: 100, rejected: 0, timedOut: 0, maxWaitMs: 450 },
      sample: { active: 0, queued: 0, max: 2, maxQueue: 20, rejected: 3, timedOut: 0, maxWaitMs: 0 }
    },
    queries: {
      rejected: 1,
      timeouts: 2,
      pendingCount: 12,
      byLane: {
        interactive: { queued: 5, waitP95Ms: 600 },
        heavy: { queued: 2, waitP95Ms: 100 }
      }
    },
    wal: { bytes: 150 * 1024 * 1024, checkpoint: { deferred: 3 } },
    stalls: { count: 2, recent: [{ at: now - 10_000, durationMs: 3100 }] }
  });

  const codes = reasons.map((r) => r.code);
  assert.ok(codes.includes('memory_pressure'));
  assert.ok(codes.includes('indexing_pressure'));
  assert.ok(codes.includes('sqlite_write_contention'));
  assert.ok(codes.includes('background_deferred'));
  assert.ok(codes.includes('limiter_queued_download'));
  assert.ok(codes.includes('limiter_throttled_sample'));
  assert.ok(codes.includes('query_pool_saturated'));
  assert.ok(codes.includes('query_lane_wait_interactive'));
  assert.ok(!codes.includes('query_lane_wait_heavy'));
  assert.ok(codes.includes('wal_large'));
  assert.ok(codes.includes('event_loop_stalls'));

  // Sorted by severity: critical before warn before info
  const order = { critical: 0, warn: 1, info: 2 };
  for (let i = 1; i < reasons.length; i++) {
    assert.ok(order[reasons[i - 1].severity] <= order[reasons[i].severity]);
  }
});

test('admin performance card shows only the three timing charts', () => {
  const html = renderOperations({
    user: { id: 1, username: 'admin', role: 'admin' },
    stats: { totalBooks: 10, totalAuthors: 5, totalSeries: 2 },
    indexStatus: { active: false },
    operations: { uptimeSeconds: 120, sources: [] },
    csrfToken: 'tok'
  });
  const card = html.match(/data-admin-perf[\s\S]*?<\/section>/)?.[0];
  assert.ok(card);
  assert.deepEqual([...card.matchAll(/data-chart="([^"]+)"/g)].map(m => m[1]), ['lag', 'sql', 'wait']);
  assert.doesNotMatch(card, /data-perf-(reasons|lanes|routes|caches|details)|data-total=|<table/);
});

test('scripts/load-test.js passes HEADERS to /health/perf and prints structured deltas', () => {
  const src = fs.readFileSync(path.join(repoRoot, 'scripts', 'load-test.js'), 'utf8');
  assert.match(src, /fetch\(BASE \+ '\/health\/perf', \{ signal: AbortSignal\.timeout\(30000\), headers: HEADERS \}\)/);
  assert.match(src, /ok = res\.ok/);
  assert.match(src, /memBefore\.perf\.pid === memAfter/);
  assert.match(src, /printPerfDelta/);
  assert.match(src, /slowdownReasons/);
});
