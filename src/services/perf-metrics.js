import { indexingThrottled, indexUnderPressure } from './index-pressure.js';
import { resourceSnapshot } from './resource-pressure.js';
import { backgroundStats } from './background-tasks.js';
import { getQueryPoolStats, withQueryContext } from './query-pool.js';
import { getDbWriteQueueStats, getWriteRetryStats } from './db-write-queue.js';
import { logWriterStats } from './log-writer.js';
import { memoryMB, cpuQuota, cpuSlots } from './resources.js';
import { downloadLimiter, coverRenderLimiter, sampleLimiter } from './heavy-task-limiter.js';
import { getDispatcherStats, getMemoryBudgetSnapshot } from './task-dispatcher.js';
/**
 * Lightweight in-memory runtime performance metrics.
 */
import { cacheRegistry } from './cache-registry.js';

const DEFAULT_WAL_CHECKPOINT_STATS = Object.freeze({
  runs: 0,
  deferred: 0,
  busyRuns: 0,
  truncates: 0,
  lastMs: 0,
  maxMs: 0,
  lastAt: 0,
  lastReclaimedBytes: 0,
  totalReclaimedBytes: 0
});

let walCheckpointStatsProvider = null;

export function registerWalCheckpointStatsProvider(fn) {
  walCheckpointStatsProvider = typeof fn === 'function' ? fn : null;
}

function readWalCheckpointStats() {
  if (typeof walCheckpointStatsProvider === 'function') {
    try {
      return { ...DEFAULT_WAL_CHECKPOINT_STATS, ...walCheckpointStatsProvider() };
    } catch {
      return { ...DEFAULT_WAL_CHECKPOINT_STATS };
    }
  }
  return { ...DEFAULT_WAL_CHECKPOINT_STATS };
}

const ROUTE_SAMPLE_LIMIT = 120;
const MAX_ROUTES = 220;
const EVENT_LOOP_SAMPLE_LIMIT = 600;
const STALL_RING_LIMIT = 20;
const RECENT_STALL_WINDOW_MS = 5 * 60 * 1000;
const WAL_WARN_BYTES = 32 * 1024 * 1024;
const WAL_CRITICAL_BYTES = 128 * 1024 * 1024;

const routeStats = new Map();
let totalRequests = 0;
let inFlight = 0;
let lastClientRequestAt = 0;
let lastCacheActivityAt = 0;

// Position sync remains foreground traffic for maintenance, but does not use catalog caches.
export function hadRecentCacheActivity(windowMs, now = Date.now()) {
  return lastCacheActivityAt > 0 && now - lastCacheActivityAt < windowMs;
}

export function hadRecentClientTraffic(windowMs, now = Date.now()) {
  return lastClientRequestAt > 0 && now - lastClientRequestAt < windowMs;
}

/** Cheap idle check for background database maintenance; no route aggregation. */
export function hasActiveRequests() { return inFlight > 0 || indexUnderPressure(); }

const streamingResponses = new WeakSet();

/**
 * A live-log SSE response stays open for the whole admin session. Counting it as an in-flight
 * request kept `hasActiveRequests()` true forever, so the periodic WAL checkpoint was postponed
 * indefinitely (fatal with SQLITE_WAL_AUTOCHECKPOINT=0). Stop counting it once it becomes a stream.
 */
export function markStreamingResponse(res) {
  if (!res || streamingResponses.has(res)) return;
  streamingResponses.add(res);
  inFlight = Math.max(0, inFlight - 1);
}
let lastEventLoopLagMs = 0;
const eventLoopLagSamples = [];
const slowRequestRing = [];
let stallCount = 0;
const stallRing = [];

export function recordEventLoopStall({ at = Date.now(), durationMs = 0, indexing = false, slowRequests = [] } = {}) {
  const ms = Math.max(0, Math.round(Number(durationMs) || 0));
  if (!ms) return;
  stallCount += 1;
  pushBounded(stallRing, {
    at: Number(at) || Date.now(),
    durationMs: ms,
    indexing: Boolean(indexing),
    slowRequests: Array.isArray(slowRequests) ? slowRequests.slice(0, 5) : []
  }, STALL_RING_LIMIT);
}

export function getEventLoopStallStats() {
  return { count: stallCount, recent: stallRing.slice() };
}

/** Requests that finished within the last `windowMs` after taking at least 150 ms: names a suspect for a loop stall. */
export function recentSlowRequests(windowMs) {
  const since = Date.now() - windowMs;
  return slowRequestRing.filter((r) => r.endedAt >= since).map((r) => `${r.label} ${r.ms}ms`);
}

function quantile(values, q) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const pos = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * q)));
  return Number(sorted[pos].toFixed(2));
}

function pushBounded(array, value, max) {
  array.push(value);
  if (array.length > max) array.shift();
}

function normalizeRouteLabel(req) {
  const routePath = req.route?.path;
  const baseUrl = req.baseUrl || '';
  if (routePath) {
    const route = typeof routePath === 'string' ? routePath : String(routePath);
    return `${req.method} ${baseUrl}${route}`;
  }
  const normalizedPath = String(req.path || '/')
    .replace(/\/[0-9a-f]{8,}/gi, '/:id')
    .replace(/\/[0-9]{2,}/g, '/:n')
    .replace(/\/[A-Za-z0-9_-]{20,}/g, '/:token');
  return `${req.method} ${normalizedPath}`;
}

function getOrCreateRouteStats(label) {
  let stats = routeStats.get(label);
  if (stats) return stats;
  if (routeStats.size >= MAX_ROUTES) {
    const oldest = routeStats.keys().next().value;
    if (oldest !== undefined) routeStats.delete(oldest);
  }
  stats = { count: 0, errors: 0, busy503: 0, totalMs: 0, maxMs: 0, samples: [] };
  routeStats.set(label, stats);
  return stats;
}

// An open dashboard must not keep an otherwise idle library warm indefinitely.
const probes = new Set(['/health', '/ready', '/health/perf', '/api/index-status', '/monitoring/snapshot', '/api/operations']);

export function createPerfMetricsMiddleware() {
  return function perfMetricsMiddleware(req, res, next) {
    totalRequests += 1;
    inFlight += 1;
    const clientRequest = !probes.has(req.path);
    const cacheActivity = clientRequest && !/^\/api\/books\/[^/]+\/position\/?$/.test(req.path);
    if (clientRequest) {
      lastClientRequestAt = Date.now();
      if (cacheActivity) lastCacheActivityAt = lastClientRequestAt;
    }
    const startedAt = process.hrtime.bigint();
    let done = false;

    const finalize = () => {
      if (done) return;
      done = true;
      if (clientRequest) {
        lastClientRequestAt = Date.now();
        if (cacheActivity) lastCacheActivityAt = lastClientRequestAt;
      }
      /* An SSE response already released its slot when it became a stream. */
      if (!streamingResponses.delete(res)) inFlight = Math.max(0, inFlight - 1);
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
      const label = normalizeRouteLabel(req);
      const stats = getOrCreateRouteStats(label);
      stats.count += 1;
      if (res.statusCode === 503) stats.busy503 += 1;
      if (res.statusCode >= 500) stats.errors += 1;
      stats.totalMs += durationMs;
      stats.maxMs = Math.max(stats.maxMs, durationMs);
      pushBounded(stats.samples, durationMs, ROUTE_SAMPLE_LIMIT);
      if (durationMs >= 150) pushBounded(slowRequestRing, { label, ms: Math.round(durationMs), endedAt: Date.now() }, 40);
    };

    res.on('finish', finalize);
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) controller.abort();
      finalize();
    });
    const path = req.path || '';
    const priority = /\/(?:position|bookmarks|annotations|login)(?:\/|$)/.test(path) ? 'critical'
      : /^\/(?:api\/)?books?\//.test(path) ? 'interactive'
      : /\/(?:search|authors|series|facets)(?:\/|$)/.test(path) || req.query?.q ? 'normal' : undefined;
    withQueryContext({ signal: controller.signal, priority }, next);
  };
}

const history = [];
let lastTick = performance.now();
const intervalMs = 100;
export function startLoopMonitor() {
  lastTick = performance.now();
  setInterval(() => {
    const now = performance.now();
    const lag = Math.max(0, now - lastTick - intervalMs);
    lastTick = now;
    lastEventLoopLagMs = Number(lag.toFixed(2));
    pushBounded(eventLoopLagSamples, lag, EVENT_LOOP_SAMPLE_LIMIT);
  }, intervalMs).unref();
}
// Keep cumulative totals in /health/perf, but expire transient alerts after a minute.
const counterHistory = [];
function sampleEventLoopLag() {
  const queries = getQueryPoolStats();
  pushBounded(counterHistory, { queries, retry: getWriteRetryStats(), budget: getMemoryBudgetSnapshot() }, 6);
  const count = Math.max(1, queries.completed);
  pushBounded(history, {
    now: Date.now(), lag: Math.max(0, ...eventLoopLagSamples.slice(-100)), sql: queries.totalSqlMs / count,
    wait: queries.totalWaitMs / count, ram: process.memoryUsage.rss() / 1048576
  }, 30);
}

setInterval(sampleEventLoopLag, 10_000).unref();

const SEVERITY_ORDER = { critical: 0, warn: 1, info: 2 };

export function computeSlowdownReasons({
  resources = {},
  writes = {},
  background = {},
  limiters = {},
  queries = {},
  wal = {},
  stalls = {},
  dispatcher = {},
  memoryBudget = {},
  indexingPressure = false,
  now = Date.now()
} = {}) {
  const reasons = [];

  if (resources.pressured) {
    const workingMb = Number.isFinite(resources.workingBytes)
      ? `${(resources.workingBytes / 1048576).toFixed(0)} MB`
      : 'high';
    reasons.push({
      code: 'memory_pressure',
      severity: 'critical',
      detail: `Memory pressure active (${workingMb})`
    });
  }

  if (indexingPressure) {
    reasons.push({
      code: 'indexing_pressure',
      severity: 'warn',
      detail: 'Indexing active under resource pressure'
    });
  }

  const retry = writes.retry || {};
  if ((retry.waiting || 0) > 0) {
    reasons.push({
      code: 'sqlite_write_contention',
      severity: retry.waiting >= 3 ? 'critical' : 'warn',
      detail: `${retry.waiting} SQLite write(s) waiting on lock (max backoff ${retry.maxBackoffMs || 0}ms)`
    });
  } else if ((retry.exhausted || 0) > 0) {
    reasons.push({
      code: 'sqlite_write_exhausted',
      severity: 'warn',
      detail: `${retry.exhausted} SQLite write(s) exhausted SQLITE_BUSY retries`
    });
  }

  if ((background.deferred || 0) > 0) {
    reasons.push({
      code: 'background_deferred',
      severity: 'info',
      detail: `${background.deferred} background task(s) deferred due to load`
    });
  }

  const dispatcherDeferred = Number(dispatcher?.deferredTotal) || 0;
  const dispatcherQueued = Number(dispatcher?.queuedTotal) || 0;
  if (dispatcherDeferred > 0 || dispatcherQueued > 0) {
    reasons.push({
      code: 'dispatcher_deferred',
      severity: dispatcherQueued >= 4 ? 'warn' : 'info',
      detail: `Task dispatcher: ${dispatcherDeferred} deferred, ${dispatcherQueued} queued`
    });
  }

  const budgetThrottled = Number(memoryBudget?.throttledCount) || 0;
  const budgetRejected = Number(memoryBudget?.rejectedCount) || 0;
  if (budgetThrottled > 0 || budgetRejected > 0) {
    reasons.push({
      code: 'memory_budget_throttled',
      severity: budgetRejected > 0 ? 'critical' : 'warn',
      detail: `Memory budget: ${budgetThrottled} throttled, ${budgetRejected} rejected` +
        (memoryBudget?.headroomMb != null ? ` (headroom ${memoryBudget.headroomMb} MB)` : '')
    });
  }

  for (const [name, st] of Object.entries(limiters || {})) {
    if (!st || typeof st !== 'object') continue;
    if ((st.queued || 0) > 0) {
      const highQueue = st.maxQueue > 0 && st.queued >= Math.max(1, Math.floor(st.maxQueue * 0.75));
      reasons.push({
        code: `limiter_queued_${name}`,
        severity: highQueue ? 'critical' : 'warn',
        detail: `${name} queue: ${st.queued}/${st.maxQueue || '?'} waiting (max wait ${st.maxWaitMs || 0}ms)`
      });
    } else if ((st.rejected || 0) > 0 || (st.timedOut || 0) > 0) {
      reasons.push({
        code: `limiter_throttled_${name}`,
        severity: 'warn',
        detail: `${name} throttled: ${st.rejected || 0} rejected, ${st.timedOut || 0} timed out`
      });
    }
  }

  if ((queries.rejected || 0) > 0 || (queries.timeouts || 0) > 0) {
    reasons.push({
      code: 'query_pool_saturated',
      severity: (queries.timeouts || 0) > 0 ? 'critical' : 'warn',
      detail: `SQL pool: ${queries.rejected || 0} rejected, ${queries.timeouts || 0} timed out (pending ${queries.pendingCount || 0})`
    });
  }

  if (queries.byLane && typeof queries.byLane === 'object') {
    for (const [lane, laneStats] of Object.entries(queries.byLane)) {
      if (!laneStats || typeof laneStats !== 'object') continue;
      const waitP95 = Number(laneStats.waitP95Ms) || 0;
      const queued = Number(laneStats.queued) || 0;
      const isInteractive = lane === 'interactive';
      const triggered = isInteractive ? (waitP95 >= 100 || queued >= 4) : (waitP95 >= 500 || queued >= 8);
      if (triggered) {
        reasons.push({
          code: `query_lane_wait_${lane}`,
          severity: isInteractive && waitP95 >= 500 ? 'critical' : 'warn',
          detail: `SQL ${lane} lane: p95 wait ${waitP95}ms, queued ${queued}`
        });
      }
    }
  }

  const walBytes = Number(wal.bytes ?? resources.walBytes) || 0;
  if (walBytes >= WAL_WARN_BYTES) {
    const deferred = Number(wal.checkpoint?.deferred) || 0;
    reasons.push({
      code: 'wal_large',
      severity: walBytes >= WAL_CRITICAL_BYTES ? 'critical' : 'warn',
      detail: `WAL size ${(walBytes / 1048576).toFixed(1)} MB${deferred ? ` (${deferred} checkpoints deferred)` : ''}`
    });
  }

  const recentStalls = Array.isArray(stalls.recent)
    ? stalls.recent.filter((entry) => entry && now - (Number(entry.at) || 0) <= RECENT_STALL_WINDOW_MS)
    : [];
  if (recentStalls.length > 0) {
    const maxStallMs = Math.max(...recentStalls.map((entry) => Number(entry.durationMs) || 0));
    reasons.push({
      code: 'event_loop_stalls',
      severity: maxStallMs >= 5000 || recentStalls.length >= 3 ? 'critical' : 'warn',
      detail: `${recentStalls.length} event-loop stall(s) in last 5m (max ${maxStallMs}ms)`
    });
  }

  reasons.sort((a, b) => (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9));
  return reasons;
}

export function getPerfSnapshot() {
  const routes = [...routeStats.entries()].map(([route, stats]) => ({
    route,
    count: stats.count,
    errors: stats.errors,
    busy503: stats.busy503,
    avgMs: stats.count ? Number((stats.totalMs / stats.count).toFixed(2)) : 0,
    p95Ms: quantile(stats.samples, 0.95),
    p99Ms: quantile(stats.samples, 0.99),
    maxMs: Number(stats.maxMs.toFixed(2))
  }));

  routes.sort((a, b) => b.p95Ms - a.p95Ms || b.avgMs - a.avgMs || b.count - a.count);

  const now = Date.now();
  const resources = { ...resourceSnapshot(), memoryMB, cpuQuota, cpuSlots, ...process.memoryUsage() };
  const queries = getQueryPoolStats();
  const background = backgroundStats();
  const writes = { ...logWriterStats(), retry: getWriteRetryStats(), queues: getDbWriteQueueStats() };
  const limiters = {
    download: downloadLimiter.stats(),
    coverRender: coverRenderLimiter.stats(),
    sample: sampleLimiter.stats()
  };
  const wal = {
    bytes: Number(resources.walBytes) || 0,
    checkpoint: readWalCheckpointStats()
  };
  const stalls = getEventLoopStallStats();
  const dispatcher = getDispatcherStats();
  const memoryBudget = getMemoryBudgetSnapshot();
  const baseline = counterHistory[0];
  const delta = (value, previous) => Math.max(0, (value || 0) - (previous || 0));
  const slowdownReasons = computeSlowdownReasons({
    resources,
    writes: { ...writes, retry: { ...writes.retry, exhausted: delta(writes.retry.exhausted, baseline?.retry.exhausted) } },
    background,
    limiters,
    queries: { ...queries, rejected: delta(queries.rejected, baseline?.queries.rejected),
      timeouts: delta(queries.timeouts, baseline?.queries.timeouts) },
    wal,
    stalls,
    dispatcher,
    memoryBudget: { ...memoryBudget,
      throttledCount: delta(memoryBudget.throttledCount, baseline?.budget.throttledCount),
      rejectedCount: delta(memoryBudget.rejectedCount, baseline?.budget.rejectedCount) },
    indexingPressure: indexingThrottled(),
    now
  });

  return {
    pid: process.pid,
    totalRequests,
    inFlight,
    routeCount: routeStats.size,
    sampledAt: now,
    history: history.slice(),
    lastEventLoopLagMs,
    eventLoopLagMaxMs: Math.max(0, ...eventLoopLagSamples),
    eventLoopLagP99Ms: quantile(eventLoopLagSamples, 0.99),
    eventLoopLagP95Ms: quantile(eventLoopLagSamples, 0.95),
    stalls,
    slowdownReasons,
    hottestRoutes: routes.slice(0, 15),
    resources,
    wal,
    queries,
    background,
    dispatcher,
    memoryBudget,
    limiters,
    writes,
    caches: cacheRegistry.getStats()
  };
}
