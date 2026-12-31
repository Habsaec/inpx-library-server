/**
 * Очередь обслуживания SQLite в дочернем процессе.
 * Поток HTTP только отправляет задание и принимает ответ.
 */
import fs from 'node:fs';
import { isClusterLeader } from '../utils/cluster-leader.js';
import { launchBackground } from './background-process.js';
import { config } from '../config.js';

const WORKER_URL = new URL('./db-maintenance-worker.js', import.meta.url);
// Reuse the child during a burst, release it between periodic WAL checkpoints.
const DEFAULT_IDLE_RETIRE_MS = 10_000;
const envIdleRetireMs = Number.parseInt(String(process.env.DB_MAINTENANCE_IDLE_MS ?? '').trim(), 10);

let worker = null;
const children = new Set();
let idleTimer = null;
let idleRetireMs = Number.isFinite(envIdleRetireMs) && envIdleRetireMs >= 0 ? envIdleRetireMs : DEFAULT_IDLE_RETIRE_MS;
let stopping = false;
let seq = 0;
let chain = Promise.resolve();
const pending = new Map();

/** Периодический checkpoint и прогрев статистики — в одном процессе кластера. */
export function shouldRunDbMaintenanceInThisProcess() {
  return isClusterLeader();
}

export function setDbMaintenanceIdleTimeoutMs(ms) {
  const parsed = Number(ms);
  idleRetireMs = Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : DEFAULT_IDLE_RETIRE_MS;
  if (worker && pending.size === 0 && !stopping) scheduleIdleRetire();
}

export function isDbMaintenanceWorkerRunning() {
  return Boolean(worker && worker.exitCode === null && !worker.killed);
}

function clearIdleTimer() {
  if (!idleTimer) return;
  clearTimeout(idleTimer);
  idleTimer = null;
}

function retireIdleWorker() {
  clearIdleTimer();
  if (!worker || pending.size > 0) return;
  const current = worker;
  worker = null;
  current.kill();
}

function scheduleIdleRetire() {
  clearIdleTimer();
  if (stopping || !worker || pending.size > 0 || idleRetireMs <= 0) return;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    retireIdleWorker();
  }, idleRetireMs);
  idleTimer.unref?.();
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
  worker.channel?.unref();
  worker.unref();
  scheduleIdleRetire();
}

function ensureWorker() {
  if (worker) return worker;
  const next = launchBackground(WORKER_URL, [config.dbPath, config.totalMemMb <= 1024 ? '1' : '0'], {
    role: 'db-maintenance'
  });
  children.add(next);
  next.once('close', () => children.delete(next));
  next.on('message', (msg) => {
    const entry = pending.get(msg?.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.ok) entry.resolve(msg);
    else entry.reject(Object.assign(new Error(msg.error || 'db maintenance failed'), { code: msg.code }));
    unrefIfIdle();
  });
  next.on('error', (err) => {
    if (worker !== next) return;
    clearIdleTimer();
    next.kill();
    worker = null;
    failPending(err);
  });
  next.on('exit', (code) => {
    if (worker !== next) return;
    clearIdleTimer();
    worker = null;
    if (stopping) return;
    failPending(new Error(`db maintenance worker exited (${code})`));
  });
  worker = next;
  return next;
}

function exec(op) {
  if (stopping) return Promise.reject(new Error('db maintenance stopped'));
  clearIdleTimer();
  const id = ++seq;
  const current = ensureWorker();
  /* Keep the event loop alive while a reply is pending. An idle unref'd worker
     would let Node 20 tests exit with cancelledByParent before stats return. */
  current.ref();
  current.channel?.ref();
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    current.send({ id, op }, error => {
      if (error && worker === current) {
        clearIdleTimer();
        current.kill();
        worker = null;
        failPending(error);
      }
    });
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
  clearIdleTimer();
  worker = null;
  failPending(new Error('db maintenance stopped'));
  // An index subprocess must reap even an idle, unref'ed worker before exiting.
  return Promise.all(Array.from(children, child => new Promise(resolve => {
    child.ref();
    child.once('close', resolve);
    if (!child.killed) child.kill();
  })));
}

/**
 * PRAGMA quick_check reads the whole DB file. On multi‑GB libraries with a cold
 * OS page cache this can take minutes, blocks the event loop, and used to delay
 * HTTP bind until it finished. Large DBs skip it unless DB_QUICK_CHECK=1.
 */
async function runStartupIntegrityCheck() {
  try {
    const t0 = Date.now();
    const { result } = await runDbMaintenance('quickCheck');
    const seconds = Number(((Date.now() - t0) / 1000).toFixed(1));
    if (result[0]?.quick_check !== 'ok') {
      console.error('[db] DATABASE INTEGRITY WARNING:', result);
      // logSystemEvent deferred to avoid circular import at module init
      import('./system-events.js').then((m) =>
        m.logSystemEvent('error', 'database', 'integrity check failed at startup', { result, seconds })
      ).catch(() => {});
    } else {
      console.log(`[db] integrity check passed (${seconds}s)`);
      if (seconds >= 5) {
        import('./system-events.js').then((m) =>
          m.logSystemEvent('info', 'database', 'startup integrity check completed', { seconds })
        ).catch(() => {});
      }
    }
  } catch (err) {
    console.error('[db] integrity check error:', err.message);
  }
}

function envFlagTrue(name) {
  return ['1', 'true', 'yes'].includes(String(process.env[name] || '').trim().toLowerCase());
}

export function scheduleStartupIntegrityCheck() {
  const LARGE_DB_QUICK_CHECK_MB = 256;
  let dbFileSizeMb = 0;
  try {
    dbFileSizeMb = fs.statSync(config.dbPath).size / (1024 * 1024);
  } catch {
    dbFileSizeMb = 0;
  }

  if (envFlagTrue('SKIP_DB_QUICK_CHECK')) {
    console.log('[db] integrity check skipped (SKIP_DB_QUICK_CHECK)');
  } else if (dbFileSizeMb >= LARGE_DB_QUICK_CHECK_MB && !envFlagTrue('DB_QUICK_CHECK')) {
    console.log(
      `[db] integrity check skipped on large DB (${dbFileSizeMb.toFixed(0)} MB). ` +
        'Set DB_QUICK_CHECK=1 to force, or SKIP_DB_QUICK_CHECK=1 to silence this message.'
    );
  } else {
    // Schedule outside module initialization so the maintenance process can read the initialized DB.
    setImmediate(runStartupIntegrityCheck);
  }
}
