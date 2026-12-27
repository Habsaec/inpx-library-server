import os from 'node:os';
import cluster from 'node:cluster';
import { installAsyncStdout } from './utils/async-stdout.js';

/* ── Глобальная защита от необработанных ошибок ── */
// Ленивая ссылка: устанавливается после загрузки server.js,
// чтобы корректно закрыть HTTP-сервер и БД при фатальной ошибке.
let _gracefulExit = null;

process.on('uncaughtException', (err) => {
  console.error('[FATAL] Uncaught exception:', err);
  if (_gracefulExit) _gracefulExit(1);
  else process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  console.error('[FATAL] Unhandled rejection:', reason);
  if (_gracefulExit) _gracefulExit(1);
  else process.exit(1);
});

// Important: UV_THREADPOOL_SIZE must be set before importing heavy modules
// that use fs/zlib work queues (archive extraction, conversions).
if (!process.env.UV_THREADPOOL_SIZE) {
  const cpuCount = Array.isArray(os.cpus()) ? os.cpus().length : 4;
  const totalMemMb = Math.round(os.totalmem() / (1024 * 1024));
  const envProfile = (process.env.PERF_PROFILE || '').trim().toLowerCase();
  const isEmbedded = envProfile === 'embedded' || (envProfile !== 'default' && totalMemMb <= 2048);
  const tuned = isEmbedded
    ? Math.max(4, cpuCount)
    : Math.max(16, Math.min(32, cpuCount * 2));
  process.env.UV_THREADPOOL_SIZE = String(tuned);
}

/* stdout/stderr, перенаправленные в файл (scripts/server-control.js → data/server.log),
   Node пишет синхронно — это блокирует event loop на медленном I/O. Обёртка делает запись
   асинхронной; TTY и pipe (Docker) не затрагиваются. Ставится до первых console.*. */
installAsyncStdout();

/* ── Cluster-режим: CLUSTER_WORKERS=N форкает N воркеров ── */
const requestedWorkers = Number(process.env.CLUSTER_WORKERS) || 0;
const cpuCount = Array.isArray(os.cpus()) ? os.cpus().length : 4;
const numWorkers = requestedWorkers > 0 ? Math.min(requestedWorkers, cpuCount) : 0;

if (numWorkers > 1 && cluster.isPrimary) {
  if (process.platform === 'win32') {
    cluster.setupPrimary({ windowsHide: true });
  }
  let leaderWorker = null;
  const CLUSTER_BROADCAST_IPC_TYPES = new Set([
    'appearance-changed',
    'catalog-indexed',
    'settings-changed',
    'portable-restore',
    'cover-tools-installed',
    'cover-cache-invalidated',
    'user-read-changed',
    'auth-invalidated',
    'cache-invalidate'
  ]);
  const forkClusterWorker = (isLeader) => {
    const worker = cluster.fork({
      ...process.env,
      INPX_CLUSTER_LEADER: isLeader ? '1' : '0',
      INPX_CLUSTER_WORKERS: String(numWorkers)
    });
    if (isLeader) leaderWorker = worker;
    return worker;
  };
  console.log(`[cluster] Primary ${process.pid}: запуск ${numWorkers} воркеров`);
  // Let one worker enable WAL and finish schema initialization on a fresh database.
  cluster.once('listening', () => {
    if (_shuttingDown) return;
    for (let i = 1; i < numWorkers; i++) forkClusterWorker(false);
  });
  forkClusterWorker(true);

  cluster.on('message', (worker, msg) => {
    if (msg?.type === 'telegram-update-forward' && msg.update) {
      const w1 = leaderWorker && leaderWorker.isConnected() ? leaderWorker : null;
      w1?.send({ type: 'telegram-update', update: msg.update });
    } else if (msg?.type === 'telegram-send-card-forward') {
      const w1 = leaderWorker && leaderWorker.isConnected() ? leaderWorker : null;
      if (!w1) {
        if (worker.isConnected()) {
          worker.send({
            type: 'telegram-send-card-reply',
            reqId: msg.reqId,
            ok: false,
            code: 'SEND_FAILED',
            error: 'Primary telegram worker unavailable'
          }, () => {});
        }
        return;
      }
      w1.send({
        type: 'telegram-send-card',
        reqId: msg.reqId,
        fromWorkerId: worker.id,
        chatId: msg.chatId,
        bookId: msg.bookId,
        ownerUsername: msg.ownerUsername
      }, () => {});
    } else if (msg?.type === 'telegram-send-card-reply') {
      const target = Object.values(cluster.workers || {}).find((w) => w.id === msg.fromWorkerId && w.isConnected());
      target?.send(msg, () => {});
    } else if (msg?.type === 'collections-rematch') {
      const w1 = leaderWorker && leaderWorker.isConnected() ? leaderWorker : null;
      if (w1 && w1.id !== worker.id) w1.send({ type: 'collections-rematch', immediate: Boolean(msg.immediate) }, () => {});
    } else if (CLUSTER_BROADCAST_IPC_TYPES.has(msg?.type)) {
      for (const other of Object.values(cluster.workers || {})) {
        if (other.id !== worker.id && other.isConnected()) other.send(msg, () => {});
      }
    }
  });

  const RESTART_WINDOW_MS = 60_000;
  const MAX_RESTARTS_IN_WINDOW = 5;
  let _recentRestarts = [];
  let _shuttingDown = false;
  let _shutdownTimer = null;
  let _shutdownPids = new Set();

  const shutdownCluster = (signal) => {
    if (_shuttingDown) return;
    _shuttingDown = true;
    const workers = Object.values(cluster.workers || {}).filter((w) => w?.process?.pid);
    if (!workers.length) {
      process.exit(0);
      return;
    }
    _shutdownPids = new Set(workers.map((w) => w.process.pid));
    _shutdownTimer = setTimeout(() => {
      for (const pid of _shutdownPids) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
      }
      process.exit(1);
    }, 10_000);
    _shutdownTimer.unref?.();
    for (const worker of workers) {
      /* IPC shutdown lets workers run gracefulExit on Windows too, where process.kill
         terminates immediately without delivering SIGTERM/SIGINT handlers. */
      try {
        if (worker.isConnected()) worker.send({ type: 'shutdown', signal }, () => {});
        else worker.process.kill(signal);
      } catch {
        try { worker.process.kill(signal); } catch { /* exited between snapshot and kill */ }
      }
    }
  };
  process.on('SIGTERM', () => shutdownCluster('SIGTERM'));
  process.on('SIGINT', () => shutdownCluster('SIGINT'));

  cluster.on('exit', (worker, code, signal) => {
    const wasLeader = worker === leaderWorker;
    if (wasLeader) leaderWorker = null;
    if (_shuttingDown) {
      console.log(`[cluster] Worker ${worker.process.pid} exited during shutdown, not restarting`);
      if (_shutdownPids.delete(worker.process.pid) && _shutdownPids.size === 0) {
        if (_shutdownTimer) clearTimeout(_shutdownTimer);
        process.exit(0);
      }
      return;
    }

    const now = Date.now();
    _recentRestarts = _recentRestarts.filter(t => now - t < RESTART_WINDOW_MS);
    _recentRestarts.push(now);

    if (_recentRestarts.length > MAX_RESTARTS_IN_WINDOW) {
      console.error(`[cluster] Worker crash loop detected (${_recentRestarts.length} restarts in ${RESTART_WINDOW_MS / 1000}s), backing off`);
      const backoffMs = Math.min(30_000, 1000 * Math.pow(2, _recentRestarts.length - MAX_RESTARTS_IN_WINDOW));
      setTimeout(() => { forkClusterWorker(wasLeader && !leaderWorker); }, backoffMs);
    } else {
      console.log(`[cluster] Воркер ${worker.process.pid} завершился (code=${code}, signal=${signal}). Перезапуск...`);
      forkClusterWorker(wasLeader && !leaderWorker);
    }
  });
} else {
  // Одиночный режим или воркер кластера
  const { gracefulExit } = await import('./server.js');
  _gracefulExit = gracefulExit;
}
