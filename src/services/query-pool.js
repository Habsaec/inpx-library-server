/**
 * Main-thread side of `query-worker.js`: `queryAsync(sql, params)` → Promise of the rows.
 * Falls back to `fallback()` (the same query on the main connection) when the worker cannot be used, so a
 * failing thread never turns into an error page — only into the old, slower behaviour.
 *
 * Hosts with >= 4 GiB RAM get a 2-lane worker pool (`interactive` vs `heavy`) and bounded `mmapMb`
 * so multi-second aggregates (genre groups, entity-by-genre, full-catalog counts) do not HoL-block
 * fast interactive queries (suggest counts, alpha index, browse page warm-ups). Hosts below 4 GiB
 * stay on a single worker with `mmapMb = 0` to preserve NAS / Raspberry Pi memory budgets.
 */
import os from 'node:os';
import { Worker } from 'node:worker_threads';
import { config } from '../config.js';

const WORKER_FILE = new URL('./query-worker.js', import.meta.url);
const DEFAULT_TIMEOUT_MS = 120_000;
const TWO_LANE_MIN_RAM_BYTES = 4 * 1024 ** 3; // 4 GiB
const MAX_WORKER_MMAP_MB = 512;

export const QUERY_LANES = Object.freeze({
  INTERACTIVE: 'interactive',
  HEAVY: 'heavy'
});

const HEAVY_SQL_RE = /\bWITH\s+pairs\s+AS\s+MATERIALIZED\b|\b(?:FROM|JOIN)\s+book_genres\b[\s\S]*\bGROUP\s+BY\b|\bCOUNT\s*\(\s*\*\s*\)\s+AS\s+c\s+FROM\s+books(?:_fts_docsize)?\b|\b(?:FROM|JOIN)\s+active_books\b[\s\S]*\b(?:GROUP\s+BY|JOIN\s+book_(?:authors|series|genres))\b/i;

const workers = new Map(); // laneKey ('interactive' | 'heavy') -> Worker
let seq = 0;
const pending = new Map();
let disabled = false;
let _configuredMmapMb = null;
const dispatchedByLane = { interactive: 0, heavy: 0 };

/** Forward admin `db_mmap_mb` updates (takes effect on next worker start on >= 4 GiB hosts). */
export function setQueryWorkerMmapMb(mmapMb) {
  const n = Math.floor(Number(mmapMb));
  _configuredMmapMb = Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Resolve worker count, page cache, and mmap budget for the given host RAM.
 * Strictly gates both the 2nd worker lane and default `mmapMb` on `totalMemBytes >= 4 GiB`.
 */
export function resolveQueryPoolConfig(totalMemBytes = os.totalmem()) {
  const has4GiB = Number(totalMemBytes) >= TWO_LANE_MIN_RAM_BYTES;
  const cacheMb = Math.max(8, Number(process.env.QUERY_WORKER_CACHE_MB) || 64);
  const envMmap = process.env.QUERY_WORKER_MMAP_MB;
  let mmapMb = 0;
  if (envMmap !== undefined && String(envMmap).trim() !== '') {
    const parsed = Math.floor(Number(envMmap));
    mmapMb = Number.isFinite(parsed) && parsed > 0 ? Math.min(MAX_WORKER_MMAP_MB, parsed) : 0;
  } else if (has4GiB) {
    const configuredMmap = Math.floor(Number(_configuredMmapMb ?? config.sqliteMmapSizeMb) || 0);
    mmapMb = configuredMmap > 0 ? Math.min(MAX_WORKER_MMAP_MB, configuredMmap) : 0;
  }
  const lanes = has4GiB ? 2 : 1;
  return { has4GiB, lanes, cacheMb, mmapMb };
}

/** Classify a query into `interactive` or `heavy` (explicit `lane` wins). */
export function resolveQueryLane(sql, lane = '') {
  if (lane === 'heavy' || lane === 'interactive') return lane;
  const text = String(sql || '');
  if (/\bjson_each\s*\(/i.test(text)) return 'interactive';
  if (HEAVY_SQL_RE.test(text)) return 'heavy';
  return 'interactive';
}

export function getQueryPoolStats() {
  return {
    ...resolveQueryPoolConfig(),
    activeLanes: [...workers.keys()],
    pendingCount: pending.size,
    dispatchedByLane: { ...dispatchedByLane }
  };
}

function rejectPendingFor(workerRef, error) {
  for (const [id, entry] of pending) {
    if (entry.worker !== workerRef) continue;
    pending.delete(id);
    const { reject, timer } = entry;
    clearTimeout(timer);
    reject(error);
  }
}

function retireWorker(laneKey, workerRef, error) {
  if (!workerRef) return;
  if (workers.get(laneKey) === workerRef) workers.delete(laneKey);
  void workerRef.terminate().catch(() => {});
  rejectPendingFor(workerRef, error);
}

function ensureWorker(requestedLane = 'interactive') {
  if (disabled) return null;
  const poolCfg = resolveQueryPoolConfig();
  const laneKey = poolCfg.lanes >= 2 && requestedLane === 'heavy' ? 'heavy' : 'interactive';
  const existing = workers.get(laneKey);
  if (existing) return { worker: existing, laneKey };
  let next;
  try {
    next = new Worker(WORKER_FILE, {
      workerData: {
        dbPath: config.dbPath,
        cacheMb: poolCfg.cacheMb,
        mmapMb: poolCfg.mmapMb,
        lane: laneKey
      }
    });
  } catch {
    disabled = true;
    return null;
  }
  workers.set(laneKey, next);
  next.on('message', (msg) => {
    const entry = pending.get(msg.id);
    if (!entry || entry.worker !== next) return;
    pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.ok) entry.resolve(msg.result);
    else entry.reject(new Error(msg.message || 'query failed'));
  });
  next.on('error', (error) => {
    if (workers.get(laneKey) === next) workers.delete(laneKey);
    rejectPendingFor(next, error);
  });
  next.on('exit', () => {
    if (workers.get(laneKey) === next) workers.delete(laneKey);
    rejectPendingFor(next, new Error('query worker exited'));
  });
  // Must come after the listeners: adding a 'message' listener starts (and refs) the port again,
  // so an earlier unref() would be undone and an idle worker would keep the process alive.
  next.unref?.();
  return { worker: next, laneKey };
}

/**
 * @param {string} sql
 * @param {any[]} params
 * @param {{ mode?: 'all'|'get', timeoutMs?: number, fallback?: () => any, lane?: 'interactive'|'heavy' }} opts
 */
export function queryAsync(sql, params = [], { mode = 'all', timeoutMs = DEFAULT_TIMEOUT_MS, fallback = null, lane = '' } = {}) {
  const requestedLane = resolveQueryLane(sql, lane);
  const handle = ensureWorker(requestedLane);
  if (!handle) return Promise.resolve(fallback ? fallback() : Promise.reject(new Error('query worker unavailable')));
  const { worker: w, laneKey } = handle;
  return new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => {
      if (!pending.has(id)) return;
      /* The timed-out SQL is still running synchronously in the worker: its message loop cannot
         handle anything else, so every later query on that lane would queue behind it until its own timeout.
         Retire this worker (rejecting only requests sent to it) and let the next call start a fresh one. */
      if (workers.get(laneKey) === w) retireWorker(laneKey, w, new Error('query timeout'));
      else {
        const entry = pending.get(id);
        if (!entry) return;
        pending.delete(id);
        clearTimeout(entry.timer);
        entry.reject(new Error('query timeout'));
      }
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer, worker: w });
    dispatchedByLane[requestedLane] += 1;
    try {
      w.postMessage({ id, sql, params, mode });
    } catch (error) {
      pending.delete(id);
      clearTimeout(timer);
      reject(error);
    }
  }).catch((error) => {
    if (fallback) return fallback();
    throw error;
  });
}

export function stopQueryWorker() {
  disabled = false;
  dispatchedByLane.interactive = 0;
  dispatchedByLane.heavy = 0;
  const active = [...workers.values()];
  workers.clear();
  for (const w of active) {
    void w.terminate().catch(() => {});
    rejectPendingFor(w, new Error('query worker stopped'));
  }
}
