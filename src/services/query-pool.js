import { createHash } from 'node:crypto';
/** One active SQL per lane. Keep waiting work here so it can be cancelled or reprioritized. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { serverBusyError } from './heavy-task-limiter.js';
import { resolveClusterWorkerCount } from './cache-registry.js';
import { memoryBytes } from './resources.js';
import { Worker } from 'node:worker_threads';
import { config } from '../config.js';

const WORKER_FILE = new URL('./query-worker.js', import.meta.url);
const DEFAULT_TIMEOUT_MS = 120_000;
const TWO_LANE_MIN_RAM_BYTES = 1536 * 1024 ** 2; // 1.5 GiB
const MMAP_MIN_RAM_BYTES = 4 * 1024 ** 3; // 4 GiB
const LOW_MEMORY_MAX_MB = 1024;
const MAX_WORKER_MMAP_MB = 512;
const SAMPLE_RING_SIZE = 64;

export const QUERY_LANES = Object.freeze({
  INTERACTIVE: 'interactive',
  HEAVY: 'heavy'
});

const HEAVY_SQL_RE = /\bWITH\s+pairs\s+AS\s+MATERIALIZED\b|\b(?:FROM|JOIN)\s+book_genres\b[\s\S]*\bGROUP\s+BY\b|\bCOUNT\s*\(\s*\*\s*\)\s+AS\s+c\s+FROM\s+books(?:_fts_docsize)?\b|\b(?:FROM|JOIN)\s+active_books\b[\s\S]*\b(?:GROUP\s+BY|JOIN\s+book_(?:authors|series|genres))\b/i;

const workers = new Map(); // laneKey ('interactive' | 'heavy') -> Worker
let seq = 0;


let _configuredMmapMb = null;
const dispatchedByLane = { interactive: 0, heavy: 0 };

let configuredCacheMb = null;

// Worker messages share the SQL queue's FIFO port. Never interrupt a running read.
export function setQueryWorkerMemory(cacheMb, mmapMb) {
  const before = resolveQueryPoolConfig();
  configuredCacheMb = cacheMb;
  _configuredMmapMb = mmapMb;
  const next = resolveQueryPoolConfig();
  for (const [lane, thread] of workers) {
    if (before.laneCacheMb[lane] !== next.laneCacheMb[lane] || before.mmapMb !== next.mmapMb) {
      thread.postMessage({ type: 'memory', cacheMb: next.laneCacheMb[lane], mmapMb: next.mmapMb });
    }
  }
}

/**
 * Resolve worker count, per-lane page cache, and mmap budget for the given host RAM.
 * Enables 2-lane query pool down to 1.5 GiB RAM while keeping `mmapMb` gated on `>= 4 GiB`.
 */
export function resolveQueryPoolConfig(totalMemBytes = memoryBytes / resolveClusterWorkerCount()) {
  const totalMem = Math.max(0, Number(totalMemBytes) || 0);
  const totalMemMb = Math.floor(totalMem / (1024 * 1024));
  const has4GiB = totalMem >= MMAP_MIN_RAM_BYTES;
  const hasTwoLanes = totalMem >= TWO_LANE_MIN_RAM_BYTES;
  const lowMemory = totalMemMb <= LOW_MEMORY_MAX_MB;
  const lanes = hasTwoLanes ? 2 : 1;

  const envCache = Number(process.env.QUERY_WORKER_CACHE_MB);
  const hasEnvCache = Number.isFinite(envCache) && envCache > 0;
  let cacheMb;
  let laneCacheMb;
  if (hasEnvCache) {
    cacheMb = Math.max(8, Math.floor(envCache));
    laneCacheMb = { interactive: cacheMb, heavy: cacheMb };
  } else if (has4GiB) {
    cacheMb = Math.max(8, Math.min(64, Math.floor(totalMem / 2 ** 25)));
    laneCacheMb = { interactive: cacheMb, heavy: cacheMb };
  } else if (hasTwoLanes) {
    const interactiveCacheMb = 12;
    const heavyCacheMb = totalMem >= 3 * 1024 ** 3 ? 32 : 24;
    laneCacheMb = { interactive: interactiveCacheMb, heavy: heavyCacheMb };
    cacheMb = heavyCacheMb;
  } else {
    cacheMb = Math.max(8, Math.min(24, Math.floor(totalMem / 2 ** 25)));
    laneCacheMb = { interactive: cacheMb, heavy: cacheMb };
  }

  // The combined reader allowance stays within the main cache (8 MiB floor per reader).
  if (!hasEnvCache && configuredCacheMb != null) {
    const cap = Math.max(8, Math.floor(configuredCacheMb / lanes));
    for (const key of Object.keys(laneCacheMb)) laneCacheMb[key] = Math.min(cap, laneCacheMb[key]);
    cacheMb = laneCacheMb.heavy;
  }
  const envMmap = process.env.QUERY_WORKER_MMAP_MB;
  let mmapMb = 0;
  if (envMmap !== undefined && String(envMmap).trim() !== '') {
    const parsed = Math.floor(Number(envMmap));
    mmapMb = Number.isFinite(parsed) && parsed > 0 ? Math.min(MAX_WORKER_MMAP_MB, parsed) : 0;
  } else if (has4GiB) {
    const configuredMmap = Math.floor(Number(_configuredMmapMb ?? config.sqliteMmapSizeMb) || 0);
    mmapMb = configuredMmap > 0 ? Math.min(MAX_WORKER_MMAP_MB, configuredMmap) : 0;
  }
  return { has4GiB, hasTwoLanes, lanes, cacheMb, laneCacheMb, mmapMb, totalMemMb, lowMemory };
}

/** Classify a query into `interactive` or `heavy` (explicit `lane` wins). */
export function resolveQueryLane(sql, lane = '') {
  if (lane === 'heavy' || lane === 'interactive') return lane;
  const text = String(sql || '');
  if (/\bjson_each\s*\(/i.test(text)) return 'interactive';
  if (HEAVY_SQL_RE.test(text)) return 'heavy';
  return 'interactive';
}

const context = new AsyncLocalStorage();
export const withQueryContext = (options, task) => context.run(options, task);
export const currentQueryContext = () => context.getStore();
const MAX_PENDING = 128;
const slowQueries = new Map();

function recordSlowQuery(job, elapsed) {
  if (elapsed < 100) return;
  const id = createHash('sha256').update(job.sql).digest('hex').slice(0, 12);
  const old = slowQueries.get(id);
  const sample = old || { id, count: 0, maxMs: 0 };
  sample.count++;
  if (elapsed > sample.maxMs) {
    Object.assign(sample, { maxMs: elapsed, waitMs: job.waitMs, lane: job.requested, mode: job.mode,
      table: job.sql.match(/\b(?:books_fts|book_authors|book_series|active_books|books|authors|series|book_genres)\b/i)?.[0].toLowerCase() || 'other' });
  }
  slowQueries.set(id, sample);
  if (slowQueries.size > 10) {
    const smallest = [...slowQueries.values()].sort((a, b) => a.maxMs - b.maxMs)[0];
    slowQueries.delete(smallest.id);
  }
}
const priorities = { critical: 0, interactive: 1, normal: 2, heavy: 3, background: 4 };
const stats = { rejected: 0, cancelled: 0, timeouts: 0, merged: 0, fallbacks: 0, failures: 0, completed: 0,
  maxWaitMs: 0, maxSqlMs: 0, totalWaitMs: 0, totalSqlMs: 0 };
const lanes = new Map();

export function hasForegroundQueries() {
  for (const lane of lanes.values()) {
    if (lane.active?.priority < priorities.background ||
        lane.queue.some(job => job.priority < priorities.background)) return true;
  }
  return false;
}

function createSampleRing(size = SAMPLE_RING_SIZE) {
  const buf = new Float64Array(size);
  let count = 0;
  let idx = 0;
  return {
    push(value) {
      const v = Number(value);
      if (!Number.isFinite(v) || v < 0) return;
      buf[idx] = v;
      idx = (idx + 1) % size;
      if (count < size) count++;
    },
    p95() {
      if (count === 0) return 0;
      const sorted = Array.from(buf.subarray(0, count)).sort((a, b) => a - b);
      const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
      return Math.round(sorted[rank] * 100) / 100;
    }
  };
}

function createLaneMetrics() {
  return {
    completed: 0,
    rejected: 0,
    timeouts: 0,
    maxWaitMs: 0,
    maxSqlMs: 0,
    waitRing: createSampleRing(SAMPLE_RING_SIZE),
    sqlRing: createSampleRing(SAMPLE_RING_SIZE)
  };
}

const laneMetrics = {
  interactive: createLaneMetrics(),
  heavy: createLaneMetrics()
};

function laneMetricsSnapshot(name) {
  const lm = laneMetrics[name];
  let active = 0;
  let queued = 0;
  for (const lane of lanes.values()) {
    if (lane.active?.requested === name) active++;
    for (const job of lane.queue) {
      if (job.requested === name) queued++;
    }
  }
  return {
    active,
    queued,
    completed: lm.completed,
    rejected: lm.rejected,
    timeouts: lm.timeouts,
    maxWaitMs: lm.maxWaitMs,
    maxSqlMs: Math.round(lm.maxSqlMs * 100) / 100,
    waitP95Ms: lm.waitRing.p95(),
    sqlP95Ms: lm.sqlRing.p95()
  };
}

export function getQueryPoolStats() {
  return {
    ...resolveQueryPoolConfig(), ...stats,
    slowQueries: [...slowQueries.values()].map(item => ({ ...item })).sort((a, b) => b.maxMs - a.maxMs),
    activeLanes: [...workers.keys()],
    pendingCount: [...lanes.values()].reduce((n, lane) => n + lane.queue.length + Number(!!lane.active), 0),
    dispatchedByLane: { ...dispatchedByLane },
    byLane: {
      interactive: laneMetricsSnapshot('interactive'),
      heavy: laneMetricsSnapshot('heavy')
    }
  };
}

function finish(lane, job, error, result, elapsed = 0) {
  clearTimeout(job.timer);
  job.signal?.removeEventListener('abort', job.cancel);
  if (lane.active === job) lane.active = null;
  else {
    const index = lane.queue.indexOf(job);
    if (index >= 0) lane.queue.splice(index, 1);
  }
  if (error) job.reject(error);
  else {
    recordSlowQuery(job, elapsed);
    stats.completed++;
    stats.totalSqlMs += elapsed;
    stats.maxSqlMs = Math.max(stats.maxSqlMs, elapsed);
    const lm = laneMetrics[job.requested];
    if (lm) {
      lm.completed++;
      lm.maxSqlMs = Math.max(lm.maxSqlMs, elapsed);
      lm.sqlRing.push(elapsed);
    }
    job.resolve(result);
  }
  dispatch(lane);
}

function ensureWorker(lane) {
  const { key } = lane;
  if (workers.has(key)) return workers.get(key);
  const cfg = resolveQueryPoolConfig();
  const cacheMb = cfg.laneCacheMb?.[key] ?? cfg.cacheMb;
  const thread = new Worker(WORKER_FILE, {
    workerData: {
      dbPath: config.dbPath,
      cacheMb,
      mmapMb: cfg.mmapMb,
      lane: key,
      totalMemMb: cfg.totalMemMb,
      lowMemory: cfg.lowMemory
    }
  });
  workers.set(key, thread);
  function failed() {
    if (workers.get(key) !== thread) return;
    workers.delete(key);
    stats.failures++;
    if (lane.active) finish(lane, lane.active, serverBusyError('query worker unavailable'));
  }
  thread.on('message', (msg) => {
    if (workers.get(key) !== thread || lane.active?.id !== msg.id) return;
    if (!msg.ok) stats.failures++;
    finish(lane, lane.active, msg.ok ? null : Object.assign(new Error(msg.message || 'query failed'), { queryFailed: true }), msg.result, msg.elapsed);
  });
  thread.on('error', failed);
  thread.on('exit', failed);
  thread.unref();
  return thread;
}

function dispatch(lane) {
  if (lane.stopping || lane.active || !lane.queue.length) return;
  const now = Date.now();
  // Age by one priority level per second. FIFO breaks ties.
  const score = job => job.priority - Math.floor((now - job.start) / 1000);
  const job = lane.queue.reduce((best, item) => score(item) < score(best) ? item : best);
  lane.queue.splice(lane.queue.indexOf(job), 1);
  lane.active = job;
  job.waitMs = now - job.start;
  job.signal?.removeEventListener('abort', job.cancel);
  stats.maxWaitMs = Math.max(stats.maxWaitMs, job.waitMs);
  stats.totalWaitMs += job.waitMs;
  const lm = laneMetrics[job.requested];
  if (lm) {
    lm.maxWaitMs = Math.max(lm.maxWaitMs, job.waitMs);
    lm.waitRing.push(job.waitMs);
  }
  try {
    const { id, sql, params, mode } = job;
    ensureWorker(lane).postMessage({ id, sql, params, mode });
    dispatchedByLane[job.requested]++;
  } catch (error) {
    stats.failures++;
    finish(lane, job, error);
  }
}

export function queryAsync(sql, params = [], options = {}) {
  const result = enqueueQuery(sql, params, options);
  if (!options.fallback) return result;
  return result.catch(error => {
    if (error.queryFailed) {
      stats.fallbacks++;
      return options.fallback(error);
    }
    throw error;
  });
}

function enqueueQuery(sql, params, {
  mode = 'all', timeoutMs = DEFAULT_TIMEOUT_MS, lane = '', priority, signal, requestBound = false
} = {}) {
  const requested = resolveQueryLane(sql, lane);
  const key = resolveQueryPoolConfig().lanes === 1 ? 'interactive' : requested;
  if (!lanes.has(key)) lanes.set(key, { key, active: null, queue: [] });
  const state = lanes.get(key);
  const scope = context.getStore();
  if (requestBound) signal ??= scope?.signal;
  if (signal?.aborted) return Promise.reject(signal.reason);
  const rank = priorities[priority ?? scope?.priority] ?? priorities[requested];
  // Only coalesce work that has not started yet. An already running read may predate a write.
  if (!signal && Array.isArray(params) && params.length <= 64 && !/\brandom(?:blob)?\s*\(/i.test(sql)) {
    const shared = state.queue.find(j => !j.signal && j.subscribers < 16 && j.sql === sql && j.mode === mode &&
      j.timeoutMs === timeoutMs && j.params.length === params.length && params.every((v, i) => v === j.params[i]));
    if (shared) {
      shared.subscribers++;
      stats.merged++;
      shared.priority = Math.min(shared.priority, rank);
      return shared.promise.then(value => structuredClone(value));
    }
  }
  // Leave queue slots for foreground work even when lanes share a thread.
  const reserve = rank >= priorities.background ? 32 : rank >= priorities.heavy ? 16 : 0;
  if (state.queue.length >= MAX_PENDING - reserve) {
    stats.rejected++;
    if (laneMetrics[requested]) laneMetrics[requested].rejected++;
    return Promise.reject(serverBusyError('query queue is full'));
  }
  const job = { subscribers: 1, id: ++seq, sql, params, requested, mode, signal, timeoutMs, priority: rank, start: Date.now() };
  job.promise = new Promise((resolve, reject) => {
    job.resolve = resolve;
    job.reject = reject;
  });
  job.cancel = () => {
    stats.cancelled++;
    finish(state, job, signal.reason);
  };
  signal?.addEventListener('abort', job.cancel, { once: true });
  job.timer = setTimeout(() => {
    stats.timeouts++;
    if (laneMetrics[requested]) laneMetrics[requested].timeouts++;
    if (state.active === job) {
      const thread = workers.get(key);
      workers.delete(key);
      // A native SQLite call can outlive terminate(). Don't oversubscribe this lane.
      state.stopping = true;
      void thread.terminate().catch(() => {}).finally(() => {
        state.stopping = false;
        dispatch(state);
      });
    }
    finish(state, job, serverBusyError('query timeout'));
  }, timeoutMs);
  state.queue.push(job);
  dispatch(state);
  // Keep the shared result private. The first caller may mutate rows before
  // a later subscriber's promise handler has had a chance to clone them.
  return job.promise.then(value => job.subscribers > 1 ? structuredClone(value) : value);
}

export function stopQueryWorker() {
  for (const lane of lanes.values()) {
    const waiting = lane.queue.splice(0);
    if (lane.active) waiting.push(lane.active);
    for (const job of waiting) finish(lane, job, new Error('query worker stopped'));
  }
  lanes.clear();
  for (const thread of workers.values()) void thread.terminate().catch(() => {});
  workers.clear();
  dispatchedByLane.interactive = dispatchedByLane.heavy = 0;
}
