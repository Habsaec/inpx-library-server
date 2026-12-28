/**
 * Очередь обслуживания SQLite в отдельном потоке.
 * Поток HTTP только отправляет задание и принимает ответ.
 */
import { isClusterLeader } from '../utils/cluster-leader.js';
import { Worker } from 'node:worker_threads';
import { config } from '../config.js';

const WORKER_URL = new URL('./db-maintenance-worker.js', import.meta.url);

let worker = null;
let stopping = false;
let seq = 0;
let chain = Promise.resolve();
const pending = new Map();

/** Периодический checkpoint и прогрев статистики — в одном процессе кластера. */
export function shouldRunDbMaintenanceInThisProcess() {
  return isClusterLeader();
}

function failPending(err) {
  for (const [, entry] of pending) {
    entry.reject(err);
  }
  pending.clear();
  unrefIfIdle();
}

function unrefIfIdle() {
  if (pending.size > 0 || !worker || typeof worker.unref !== 'function') return;
  worker.unref();
}

function ensureWorker() {
  if (worker) return worker;
  const next = new Worker(WORKER_URL, {
    workerData: { dbPath: config.dbPath, lowMemory: config.totalMemMb <= 1024 },
    execArgv: []
  });
  next.on('message', (msg) => {
    const entry = pending.get(msg?.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.ok) entry.resolve(msg);
    else entry.reject(new Error(msg.error || 'db maintenance failed'));
    unrefIfIdle();
  });
  next.on('error', (err) => {
    worker = null;
    failPending(err);
  });
  next.on('exit', (code) => {
    if (worker !== next) return;
    worker = null;
    if (stopping) return;
    failPending(new Error(`db maintenance worker exited (${code})`));
  });
  worker = next;
  return next;
}

function exec(op) {
  if (stopping) return Promise.reject(new Error('db maintenance stopped'));
  const id = ++seq;
  const current = ensureWorker();
  /* Keep the event loop alive while a reply is pending. An idle unref'd worker
     would let Node 20 tests exit with cancelledByParent before stats return. */
  if (typeof current.ref === 'function') current.ref();
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    current.postMessage({ id, op });
  });
}

export function runDbMaintenance(op) {
  const run = chain.then(() => exec(op));
  chain = run.then(() => {}, () => {});
  return run;
}

/**
 * Пора ли пересчитывать разбивку БД через dbstat (полный скан файла — секунды на 1.8 ГБ).
 * Только когда нет HTTP-трафика и фоновой перестройки каталога, не чаще, чем раз в `retryMs`
 * (после неудачной попытки), и только если кэш уже несвежий.
 */
export function shouldRefreshDbBreakdown({ fresh, busy, lastAttemptAt, now = Date.now(), retryMs }) {
  if (fresh) return false;
  if (busy) return false;
  return now - (Number(lastAttemptAt) || 0) >= Number(retryMs) || Number(lastAttemptAt) === 0;
}

export function stopDbMaintenance() {
  stopping = true;
  const current = worker;
  worker = null;
  failPending(new Error('db maintenance stopped'));
  if (current) {
    current.terminate().catch(() => {});
  }
}
