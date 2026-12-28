import { backgroundStats } from './background-tasks.js';
import { getQueryPoolStats, withQueryContext } from './query-pool.js';
import { getDbWriteQueueStats, getWriteRetryStats } from './db-write-queue.js';
import { logWriterStats } from './log-writer.js';
import { memoryMB, cpuQuota, cpuSlots } from './resources.js';
/**
 * Lightweight in-memory runtime performance metrics.
 */
import { cacheRegistry } from './cache-registry.js';

const ROUTE_SAMPLE_LIMIT = 120;
const MAX_ROUTES = 220;
const EVENT_LOOP_SAMPLE_LIMIT = 180;

const routeStats = new Map();
let totalRequests = 0;
let inFlight = 0;
let lastClientRequestAt = 0;

export function hadRecentClientTraffic(windowMs, now = Date.now()) {
  return lastClientRequestAt > 0 && now - lastClientRequestAt < windowMs;
}

/** Cheap idle check for background database maintenance; no route aggregation. */
export function hasActiveRequests() { return inFlight > 0; }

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
  stats = { count: 0, errors: 0, totalMs: 0, maxMs: 0, samples: [] };
  routeStats.set(label, stats);
  return stats;
}

export function createPerfMetricsMiddleware() {
  return function perfMetricsMiddleware(req, res, next) {
    totalRequests += 1;
    inFlight += 1;
    const clientRequest = req.path !== '/health' && req.path !== '/ready';
    if (clientRequest) lastClientRequestAt = Date.now();
    const startedAt = process.hrtime.bigint();
    let done = false;

    const finalize = () => {
      if (done) return;
      done = true;
      if (clientRequest) lastClientRequestAt = Date.now();
      /* An SSE response already released its slot when it became a stream. */
      if (!streamingResponses.delete(res)) inFlight = Math.max(0, inFlight - 1);
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
      const label = normalizeRouteLabel(req);
      const stats = getOrCreateRouteStats(label);
      stats.count += 1;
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
function sampleEventLoopLag() {
  const started = process.hrtime.bigint();
  setTimeout(() => {
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1_000_000;
    const lagMs = Math.max(0, elapsedMs - 10);
    lastEventLoopLagMs = Number(lagMs.toFixed(2));
    pushBounded(eventLoopLagSamples, lagMs, EVENT_LOOP_SAMPLE_LIMIT);
    const queries = getQueryPoolStats();
    const count = Math.max(1, queries.completed);
    pushBounded(history, {
      now: Date.now(), lag: lastEventLoopLagMs, sql: queries.totalSqlMs / count,
      wait: queries.totalWaitMs / count, ram: process.memoryUsage.rss() / 1048576
    }, 30);
  }, 10).unref();
}

setInterval(sampleEventLoopLag, 10_000).unref();
sampleEventLoopLag();

export function getPerfSnapshot() {
  const routes = [...routeStats.entries()].map(([route, stats]) => ({
    route,
    count: stats.count,
    errors: stats.errors,
    avgMs: stats.count ? Number((stats.totalMs / stats.count).toFixed(2)) : 0,
    p95Ms: quantile(stats.samples, 0.95),
    maxMs: Number(stats.maxMs.toFixed(2))
  }));

  routes.sort((a, b) => b.p95Ms - a.p95Ms || b.avgMs - a.avgMs || b.count - a.count);

  return {
    totalRequests,
    inFlight,
    routeCount: routeStats.size,
    sampledAt: Date.now(), history: history.slice(),
    lastEventLoopLagMs,
    eventLoopLagP95Ms: quantile(eventLoopLagSamples, 0.95),
    hottestRoutes: routes.slice(0, 15),
    resources: { memoryMB, cpuQuota, cpuSlots, ...process.memoryUsage() },
    queries: getQueryPoolStats(),
    background: backgroundStats(),
    writes: { ...logWriterStats(), retry: getWriteRetryStats(), queues: getDbWriteQueueStats() },
    caches: cacheRegistry.getStats()
  };
}
