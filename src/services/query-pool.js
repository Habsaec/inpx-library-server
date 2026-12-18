/**
 * Main-thread side of `query-worker.js`: `queryAsync(sql, params)` → Promise of the rows.
 * Falls back to `fallback()` (the same query on the main connection) when the worker cannot be used, so a
 * failing thread never turns into an error page — only into the old, slower behaviour.
 */
import { Worker } from 'node:worker_threads';
import { config } from '../config.js';

const WORKER_FILE = new URL('./query-worker.js', import.meta.url);
const DEFAULT_TIMEOUT_MS = 120_000;

let worker = null;
let seq = 0;
const pending = new Map();
let disabled = false;

function rejectPendingFor(workerRef, error) {
  for (const [id, entry] of pending) {
    if (entry.worker !== workerRef) continue;
    pending.delete(id);
    const { reject, timer } = entry;
    clearTimeout(timer);
    reject(error);
  }
}

function retireWorker(workerRef, error) {
  if (!workerRef) return;
  if (worker === workerRef) worker = null;
  void workerRef.terminate().catch(() => {});
  rejectPendingFor(workerRef, error);
}

function ensureWorker() {
  if (worker || disabled) return worker;
  let next;
  try {
    next = new Worker(WORKER_FILE, {
      workerData: {
        dbPath: config.dbPath,
        cacheMb: Number(process.env.QUERY_WORKER_CACHE_MB) || 64,
        mmapMb: Number(process.env.QUERY_WORKER_MMAP_MB) || 0
      }
    });
  } catch {
    disabled = true;
    return null;
  }
  worker = next;
  next.on('message', (msg) => {
    const entry = pending.get(msg.id);
    if (!entry || entry.worker !== next) return;
    pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.ok) entry.resolve(msg.result);
    else entry.reject(new Error(msg.message || 'query failed'));
  });
  next.on('error', (error) => {
    if (worker === next) worker = null;
    rejectPendingFor(next, error);
  });
  next.on('exit', () => {
    if (worker === next) worker = null;
    rejectPendingFor(next, new Error('query worker exited'));
  });
  // Must come after the listeners: adding a 'message' listener starts (and refs) the port again,
  // so an earlier unref() would be undone and an idle worker would keep the process alive.
  next.unref?.();
  return next;
}

/**
 * @param {string} sql
 * @param {any[]} params
 * @param {{ mode?: 'all'|'get', timeoutMs?: number, fallback?: () => any }} opts
 */
export function queryAsync(sql, params = [], { mode = 'all', timeoutMs = DEFAULT_TIMEOUT_MS, fallback = null } = {}) {
  const w = ensureWorker();
  if (!w) return Promise.resolve(fallback ? fallback() : Promise.reject(new Error('query worker unavailable')));
  return new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => {
      if (!pending.has(id)) return;
      /* The timed-out SQL is still running synchronously in the worker: its message loop cannot
         handle anything else, so every later query would queue behind it until its own timeout.
         Retire this worker (rejecting only requests sent to it) and let the next call start a fresh one. */
      if (worker === w) retireWorker(w, new Error('query timeout'));
      else {
        const entry = pending.get(id);
        if (!entry) return;
        pending.delete(id);
        clearTimeout(entry.timer);
        entry.reject(new Error('query timeout'));
      }
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer, worker: w });
    w.postMessage({ id, sql, params, mode });
  }).catch((error) => {
    if (fallback) return fallback();
    throw error;
  });
}

export function stopQueryWorker() {
  disabled = false;
  const w = worker;
  worker = null;
  if (w) {
    void w.terminate().catch(() => {});
    rejectPendingFor(w, new Error('query worker stopped'));
  }
}
