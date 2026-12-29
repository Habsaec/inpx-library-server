import { launchBackground, runBackground } from './background-process.js';
import { config } from '../config.js';
import { runBackgroundTask } from './background-tasks.js';
import {
  backfillCatalogSearchFields,
  markLibraryDedupProjectionStale,
  isIndexActive
} from '../inpx.js';
import { clearPageDataCache } from './cache.js';
import { runDbMaintenance, shouldRunDbMaintenanceInThisProcess } from './db-maintenance.js';
import { appendIndexDiaryLine } from './file-log.js';
import { shouldYieldToForeground } from './maintenance-gate.js';
import { hadRecentClientTraffic, registerWalCheckpointStatsProvider } from './perf-metrics.js';
import { logSystemEvent } from './system-events.js';

let postIndexMaintenanceTimer = null;
let postIndexMaintenanceRunning = false;
/* The boot-time qualifier merge scans and rewrites tens of thousands of series rows. Running it in
   this process blocked the event loop for seconds per chunk, so it runs as a one-shot child process
   and the web UI stays responsive while it works. */
let seriesQualifierMergeChild = null;

const walCheckpointStats = {
  runs: 0,
  deferred: 0,
  busyRuns: 0,
  truncates: 0,
  lastMs: 0,
  maxMs: 0,
  lastAt: 0,
  lastReclaimedBytes: 0,
  totalReclaimedBytes: 0
};

export function getWalCheckpointStats() {
  return { ...walCheckpointStats };
}

registerWalCheckpointStatsProvider(getWalCheckpointStats);

export function recordWalCheckpointResult(result) {
  if (!result || typeof result !== 'object') return;
  const ms = Math.max(0, Math.round(Number(result.ms) || 0));
  walCheckpointStats.runs += 1;
  walCheckpointStats.lastMs = ms;
  walCheckpointStats.maxMs = Math.max(walCheckpointStats.maxMs, ms);
  walCheckpointStats.lastAt = Date.now();
  const passiveBusy = Number(result.passive?.busy) > 0;
  const trunc = result.truncate;
  const truncBusy = Boolean(trunc && !trunc.skipped && (Number(trunc.busy) > 0 || trunc.ok === false));
  if (passiveBusy || truncBusy) {
    walCheckpointStats.busyRuns += 1;
  }
  if (trunc && !trunc.skipped && trunc.ok) {
    walCheckpointStats.truncates += 1;
    const reclaimed = Math.max(0, (Number(trunc.size) || 0) - (Number(trunc.newSize) || 0));
    walCheckpointStats.lastReclaimedBytes = reclaimed;
    walCheckpointStats.totalReclaimedBytes += reclaimed;
  }
}

/** Check if post-index maintenance (ANALYZE etc.) is currently running. */
export function isPostIndexMaintenanceRunning() {
  return postIndexMaintenanceRunning;
}

/**
 * Wait until post-index maintenance finishes (max ~60s). `waitForStartMs` also waits while it is only
 * scheduled: the ANALYZE starts 2 s after the 3 s index-status poll notices the pass has ended.
 */
export async function waitForPostIndexMaintenance(maxMs = 60_000, waitForStartMs = 0) {
  const start = Date.now();
  while (!postIndexMaintenanceRunning && Date.now() - start < waitForStartMs) {
    await new Promise(r => setTimeout(r, 250));
  }
  if (!postIndexMaintenanceRunning) return;
  while (postIndexMaintenanceRunning && Date.now() - start < maxMs) {
    await new Promise(r => setTimeout(r, 500));
  }
}

/** Cancel pending maintenance timers and background child processes on shutdown. */
export function cancelPostIndexMaintenance() {
  if (postIndexMaintenanceTimer) {
    clearTimeout(postIndexMaintenanceTimer);
    postIndexMaintenanceTimer = null;
  }
  try { seriesQualifierMergeChild?.kill(); } catch { /* ignore */ }
  seriesQualifierMergeChild = null;
}

/** После окончания индекса: задержка → checkpoint и ANALYZE в отдельном потоке → кэш и backfill. */
export function isBackfillEnabled() {
  const raw = String(process.env.ENABLE_SEARCH_BACKFILL || '').trim().toLowerCase();
  return ['1', 'true', 'yes', 'on'].includes(raw);
}

export function schedulePostIndexMaintenance({ warmSharedPageCaches } = {}) {
  const delayMs = config.postIndexMaintenanceDelayMs;
  postIndexMaintenanceTimer = setTimeout(() => {
    postIndexMaintenanceTimer = null;
    postIndexMaintenanceRunning = true;
    logSystemEvent('info', 'index', 'post-index maintenance started', {
      delayMs,
      walCheckpoint: 'PASSIVE'
    });
    const a0 = Date.now();
    (async () => {
      try {
        const result = await runBackgroundTask('checkpoint', () => runDbMaintenance('checkpoint'), 2000);
        recordWalCheckpointResult(result);
      } catch (err) {
        console.error('[index] post-index wal_checkpoint:', err.message);
        logSystemEvent('warn', 'index', 'post-index WAL checkpoint failed', { error: err.message });
      }
      // ANALYZE needs the writer lock. Let bursts of logins and position saves drain,
      // but never starve planner statistics on a continuously busy server.
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline && (shouldYieldToForeground() || hadRecentClientTraffic(3000))) {
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      console.log('[analyze] post-index ANALYZE (worker)…');
      try {
        await runBackgroundTask('analyze', () => runDbMaintenance('analyze'), 2000);
        const sec = ((Date.now() - a0) / 1000).toFixed(1);
        console.log(`[analyze] post-index готово за ${sec} с`);
        appendIndexDiaryLine(`ANALYZE готово за ${Date.now() - a0} ms`);
        logSystemEvent('info', 'index', 'post-index ANALYZE completed', { seconds: Number(sec) });
      } catch (error) {
        logSystemEvent('error', 'index', 'post-index ANALYZE failed', { error: error.message });
      } finally {
        postIndexMaintenanceRunning = false;
      }
      clearPageDataCache();
      warmSharedPageCaches?.();
      import('../inpx.js').then((m) => {
        try { m.clearWarmSearchBooksPages?.(); } catch { /* ignore */ }
        try {
          const warm = m.warmupSearchFts?.();
          if (warm?.ok) {
            console.log(`[search] FTS warmup after index (${warm.probes} probes)`);
          }
        } catch (err) {
          console.warn('[search] FTS warmup failed:', err.message);
        }
      }).catch(() => {});
      if (isBackfillEnabled()) {
        try {
          backfillCatalogSearchFields();
          logSystemEvent('info', 'index', 'catalog search backfill ran after index');
        } catch (err) {
          console.error('[backfill] post-index error:', err.message);
          logSystemEvent('warn', 'index', 'catalog search backfill failed', { error: err.message });
        }
      }
    })().catch((err) => {
      postIndexMaintenanceRunning = false;
      logSystemEvent('error', 'index', 'post-index maintenance failed', { error: err.message });
    });
  }, delayMs);
}

/**
 * The indexers recreate the suffixed series rows, so the qualifier dedup has to run after every pass —
 * but a pass also schedules post-index ANALYZE, and a merge started inside it used to fail with
 * SQLITE_BUSY («database is locked») before the fingerprint was stored, so the dedup never applied.
 * Wait for the maintenance (it may only be scheduled yet) and retry a busy attempt.
 */
export async function mergeSeriesQualifiersAfterIndex() {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    await waitForPostIndexMaintenance(60_000, 10_000);
    try {
      const merged = await runBackground(new URL('./index-process.js', import.meta.url), { type: 'mergeSeries' });
      if (merged) markLibraryDedupProjectionStale();
      return;
    } catch (error) {
      const busy = String(error?.code || '').startsWith('SQLITE_BUSY')
        || /database is locked/i.test(String(error?.message || ''));
      if (attempt === 3 || !busy) {
        console.error('[series] qualifier merge:', error.message);
        return;
      }
      console.warn(`[series] qualifier merge: database busy (attempt ${attempt}), retrying`);
    }
  }
}

export function scheduleDeferredOptimize() {
  const delayMs = 45_000;
  const t = setTimeout(() => {
    if (isIndexActive()) {
      scheduleDeferredOptimize();
      return;
    }
    runBackgroundTask('optimize', () => runDbMaintenance('optimize'), 2000).catch((err) => {
      console.warn('[db] deferred optimize:', err.message);
    });
  }, delayMs);
  if (typeof t.unref === 'function') t.unref();
}

/**
 * Периодический PASSIVE checkpoint в отдельном процессе; TRUNCATE только если читателей нет.
 * На медленном диске checkpoint занимает 0.5–3.5 с и держит writer-lock SQLite, из-за чего
 * записи пользователей могут ждать освобождения БД. Поэтому под HTTP-нагрузкой
 * тик переносится: фоновая уборка WAL не конкурирует с запросами пользователей.
 */
export function schedulePeriodicWalCheckpoint(delayMs = 2 * 60 * 1000) {
  const t = setTimeout(() => {
    let nextDelay = 2 * 60 * 1000;
    (async () => {
      if (!shouldRunDbMaintenanceInThisProcess() || isIndexActive()) return;
      if (shouldYieldToForeground()) {
        walCheckpointStats.deferred += 1;
        nextDelay = 30_000; // повторим, когда запросы закончатся
        return;
      }
      try {
        const result = await runBackgroundTask('checkpoint', () => runDbMaintenance('checkpoint'), 2000);
        recordWalCheckpointResult(result);
        if ((result?.ms || 0) >= 500) {
          console.log(`[db] WAL checkpoint ${result.ms}ms (worker)`);
        }
        const trunc = result?.truncate;
        if (trunc && !trunc.skipped && trunc.ok) {
          console.log(`[db] WAL TRUNCATE ${trunc.size} → ${trunc.newSize} bytes`);
        }
      } catch (err) {
        console.warn('[db] WAL checkpoint не удался:', err.message);
      }
    })().catch((err) => {
      console.warn('[db] WAL checkpoint:', err.message);
    }).finally(() => schedulePeriodicWalCheckpoint(nextDelay));
  }, delayMs);
  if (typeof t.unref === 'function') t.unref();
}

export function runSeriesQualifierMergeDetached() {
  if (seriesQualifierMergeChild) return false;
  try {
    const child = launchBackground(
      new URL('../../scripts/merge-series-qualifiers.js', import.meta.url),
      [],
      { role: 'series-merge' }
    );
    seriesQualifierMergeChild = child;
    logSystemEvent('info', 'index', 'series qualifier merge started in background process');
    child.on('exit', (code) => {
      if (seriesQualifierMergeChild === child) seriesQualifierMergeChild = null;
      if (code === 0) {
        logSystemEvent('info', 'index', 'series qualifier merge completed in background process');
      } else {
        logSystemEvent('error', 'index', 'series qualifier merge process failed', { code });
      }
    });
    child.on('error', (error) => {
      if (seriesQualifierMergeChild === child) seriesQualifierMergeChild = null;
      logSystemEvent('error', 'index', 'series qualifier merge process error', { message: error.message });
    });
    return true;
  } catch (error) {
    logSystemEvent('error', 'index', 'series qualifier merge spawn failed', { message: error.message });
    return false;
  }
}
