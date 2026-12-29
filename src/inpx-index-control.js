import { db, getMeta, setMeta, isFtsRebuildActive } from './db.js';

export const INDEX_HEARTBEAT_INTERVAL_MS = 5_000;
export const INDEX_HEARTBEAT_STALE_MS = 30_000;
/* Живой владелец с остановленным event loop (тяжёлый синхронный SQL) тоже перестаёт обновлять heartbeat.
   Пока его pid жив, lock не отбираем — иначе две индексации пишут в одну БД. Через 10 минут тишины
   отбираем всё равно: после рестарта контейнера тот же pid может достаться уже другому процессу. */
export const INDEX_HEARTBEAT_DEAD_OWNER_MS = 10 * 60_000;

export function isProcessAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  if (n === process.pid) return true;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

// Called once by the HTTP process before any local indexer can start. Docker
// commonly gives the new process the same PID (1) as the killed owner.
export function releasePreviousIndexOwner() {
  if (getMeta('index_active') !== '1' || getMeta('index_pid') !== String(process.pid)) return false;
  return db.transaction(() => {
    if (getMeta('index_active') !== '1' || getMeta('index_pid') !== String(process.pid)) return false;
    if (getMeta('index_pause_requested') === '1' || getMeta('index_cancel_requested') === '1') setMeta('index_resume', '');
    for (const key of ['index_active', 'index_pid', 'index_heartbeat', 'index_progress', 'index_pause_requested', 'index_cancel_requested']) {
      setMeta(key, '');
    }
    return true;
  }).immediate();
}

export function isIndexLockStale(heartbeat, lockPid) {
  if (!heartbeat) return true;
  const age = Date.now() - new Date(heartbeat).getTime();
  if (!(age > INDEX_HEARTBEAT_STALE_MS)) return false;
  if (age > INDEX_HEARTBEAT_DEAD_OWNER_MS) return true;
  return !isProcessAlive(lockPid);
}

export function isIndexCancelledError(error) {
  const msg = String(error?.message || error || '').toLowerCase();
  return msg.includes('cancelled by user');
}

export function createInpxIndexControl({ indexState }) {
  const _indexCompleteListeners = [];
  let _indexHeartbeatTimer = null;

  function assignIndexStage(key, params = {}) {
    indexState.currentStage = { key, params };
    indexState.currentArchive = '';
  }

  function assignIndexArchiveRaw(text) {
    indexState.currentStage = null;
    indexState.currentArchive = String(text || '');
  }

  function clearIndexStageDisplay() {
    indexState.currentStage = null;
    indexState.currentArchive = '';
  }

  function bumpIndexNewBooks(delta = 1) {
    const d = Math.max(0, Math.floor(Number(delta) || 0));
    if (d > 0) indexState.newBooksCount += d;
  }

  function persistIndexNewBooksCount() {
    try {
      setMeta('index_last_new_books_count', String(Math.max(0, indexState.newBooksCount || 0)));
    } catch { /* ignore */ }
  }

  /** @param {(payload: { newBooksCount: number }) => void} listener */
  function onIndexComplete(listener) {
    if (typeof listener === 'function') _indexCompleteListeners.push(listener);
  }

  function emitIndexCompleted() {
    const newBooksCount = Math.max(0, indexState.newBooksCount || 0);
    for (const listener of _indexCompleteListeners) {
      try {
        listener({ newBooksCount, unchanged: indexState.lastRunUnchanged });
      } catch { /* ignore */ }
    }
  }

  function resetIndexControlState() {
    indexState.pauseRequested = false;
    indexState.paused = false;
    indexState.cancelRequested = false;
    indexState.mode = '';
    indexState.sourceId = null;
  }

  function beginIndexControlState(mode = 'all', sourceId = null) {
    indexState.pauseRequested = false;
    indexState.paused = false;
    indexState.cancelRequested = false;
    indexState.mode = mode;
    indexState.sourceId = sourceId;
  }

  function isClusterIndexActive() {
    if (getMeta('index_active') !== '1') return false;
    const hb = getMeta('index_heartbeat');
    if (!hb) return false;
    // A stale row is replaced by the next atomic claim. A reader must never clear a newer owner.
    return !isIndexLockStale(hb, getMeta('index_pid'));
  }

  function writeClusterIndexProgress() {
    try {
      setMeta('index_progress', JSON.stringify({
        processedArchives: indexState.processedArchives,
        totalArchives: indexState.totalArchives,
        importedBooks: indexState.importedBooks,
        uniqueBooks: indexState.uniqueBooks,
        newBooksCount: indexState.newBooksCount,
        currentArchive: String(indexState.currentArchive || '').slice(0, 500),
        currentStage: indexState.currentStage || null,
        startedAt: indexState.startedAt,
        mode: indexState.mode,
        sourceId: indexState.sourceId,
        paused: indexState.paused
      }));
    } catch {}
  }

  function readClusterIndexProgress() {
    try { return JSON.parse(getMeta('index_progress') || '{}'); } catch { return {}; }
  }

  function startClusterIndexHeartbeat() {
    if (_indexHeartbeatTimer) {
      clearInterval(_indexHeartbeatTimer);
      _indexHeartbeatTimer = null;
    }
    _indexHeartbeatTimer = setInterval(() => {
      try {
        db.transaction(() => {
          if (getMeta('index_pid') !== String(process.pid)) return;
          setMeta('index_heartbeat', new Date().toISOString());
          writeClusterIndexProgress();
        }).immediate();
      } catch {}
    }, INDEX_HEARTBEAT_INTERVAL_MS);
    if (typeof _indexHeartbeatTimer.unref === 'function') _indexHeartbeatTimer.unref();
  }

  /** Атомарно захватить cluster-lock индексации (meta-таблица). */
  function tryClaimClusterIndexLock(force = false, descriptor = null, resume = '') {
    const now = new Date().toISOString();
    const myPid = String(process.pid);
    const claimed = db.transaction(() => {
      if (isFtsRebuildActive()) return false;
      if (getMeta('index_active') === '1') {
        const lockPid = getMeta('index_pid');
        if (lockPid && lockPid !== myPid && !isIndexLockStale(getMeta('index_heartbeat'), lockPid)) return false;
      }
      if (resume && (getMeta('index_resume') !== resume || getMeta('index_pause_requested') === '1'
          || getMeta('index_cancel_requested') === '1')) return false;
      // Consume a recovery attempt before launching work, including across simultaneous boots.
      setMeta('index_resume', resume || !descriptor ? '' : JSON.stringify({ ...descriptor, force, nonce: crypto.randomUUID() }));
      // A busy writer must leave neither a partial reset nor an orphaned lease.
      if (force) {
        setMeta('catalog_normalization_v1', '');
        setMeta('yo_normalization_v1', '');
      }
      setMeta('index_active', '1');
      setMeta('index_pid', myPid);
      setMeta('index_heartbeat', now);
      setMeta('index_pause_requested', '');
      setMeta('index_cancel_requested', '');
      return true;
    }).immediate();
    if (!claimed) return false;
    startClusterIndexHeartbeat();
    return true;
  }

  function clearClusterIndexState() {
    if (_indexHeartbeatTimer) {
      clearInterval(_indexHeartbeatTimer);
      _indexHeartbeatTimer = null;
    }
    try {
      db.transaction(() => {
        if (getMeta('index_pid') !== String(process.pid)) return;
        writeClusterIndexProgress();
        setMeta('index_resume', '');
        setMeta('index_active', '');
        setMeta('index_pid', '');
        setMeta('index_heartbeat', '');
        setMeta('index_pause_requested', '');
        setMeta('index_cancel_requested', '');
      }).immediate();
    } catch {}
  }

  function throwIfIndexCancelled() {
    if (indexState.cancelRequested || getMeta('index_cancel_requested') === '1') {
      indexState.cancelRequested = true;
      throw new Error('Indexing cancelled by user');
    }
  }

  async function waitIfIndexPaused() {
    const dbPause = getMeta('index_pause_requested') === '1';
    if (!indexState.pauseRequested && !dbPause) {
      indexState.paused = false;
      return;
    }
    indexState.paused = true;
    indexState.pauseRequested = true;
    // Resume may come from a different HTTP process.
    while (getMeta('index_pause_requested') === '1'
           && !indexState.cancelRequested && getMeta('index_cancel_requested') !== '1') {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    indexState.paused = false;
    indexState.pauseRequested = false;
    throwIfIndexCancelled();
  }

  async function checkIndexControlPoint() {
    throwIfIndexCancelled();
    await waitIfIndexPaused();
  }

  function requestIndexPause() {
    if (indexState.active) {
      indexState.pauseRequested = true;
      try { setMeta('index_pause_requested', '1'); } catch {}
      return true;
    }
    if (isClusterIndexActive()) {
      setMeta('index_pause_requested', '1');
      return true;
    }
    return false;
  }

  function requestIndexResume() {
    if (indexState.active) {
      indexState.pauseRequested = false;
      try { setMeta('index_pause_requested', ''); } catch {}
      return true;
    }
    if (isClusterIndexActive()) {
      setMeta('index_pause_requested', '');
      return true;
    }
    return false;
  }

  function requestIndexStop() {
    if (indexState.active) {
      indexState.cancelRequested = true;
      indexState.pauseRequested = false;
      try { setMeta('index_cancel_requested', '1'); setMeta('index_pause_requested', ''); } catch {}
      return true;
    }
    if (isClusterIndexActive()) {
      setMeta('index_cancel_requested', '1');
      setMeta('index_pause_requested', '');
      return true;
    }
    return false;
  }

  return {
    assignIndexStage,
    assignIndexArchiveRaw,
    clearIndexStageDisplay,
    bumpIndexNewBooks,
    persistIndexNewBooksCount,
    onIndexComplete,
    emitIndexCompleted,
    resetIndexControlState,
    beginIndexControlState,
    isClusterIndexActive,
    startClusterIndexHeartbeat,
    tryClaimClusterIndexLock,
    clearClusterIndexState,
    writeClusterIndexProgress,
    readClusterIndexProgress,
    throwIfIndexCancelled,
    waitIfIndexPaused,
    checkIndexControlPoint,
    requestIndexPause,
    requestIndexResume,
    requestIndexStop
  };
}
