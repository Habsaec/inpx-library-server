import crypto from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { appendIndexDiaryLine } from '../services/file-log.js';
import { yieldIfForegroundBusy } from '../services/maintenance-gate.js';
import { queryAsync } from '../services/query-pool.js';

// Only the dedicated scan child may rebuild under its parent's index lease.
let indexOwnerPid = process.pid;
export function useParentIndexLease() {
  if (!process.connected) throw new Error('Missing index owner connection');
  indexOwnerPid = process.ppid;
}

/** Триггеры синхронизации fts5 (content='books') с таблицей books. */
/*
 * Для fts5 с content='books' токены строятся из значений, переданных в INSERT/'delete'.
 * Вставка без колонок (INSERT INTO books_fts(rowid) VALUES (?)) создаёт строку в docsize,
 * но НЕ индексирует текст — MATCH ничего не находит, поиск молча уходит в LIKE по всей таблице.
 */
const BOOKS_FTS_COLUMNS = 'id, title_search, authors_search, genres_search, series_search, keywords_search';
const BOOKS_FTS_NEW_VALUES = 'new.id, new.title_search, new.authors_search, new.genres_search, new.series_search, new.keywords_search';
const BOOKS_FTS_OLD_VALUES = 'old.id, old.title_search, old.authors_search, old.genres_search, old.series_search, old.keywords_search';

const BOOKS_FTS_TRIGGERS_SQL = `
  CREATE TRIGGER books_ai AFTER INSERT ON books BEGIN
    INSERT INTO books_fts(rowid, ${BOOKS_FTS_COLUMNS}) VALUES (new.rowid, ${BOOKS_FTS_NEW_VALUES});
  END;
  CREATE TRIGGER books_ad AFTER DELETE ON books BEGIN
    INSERT INTO books_fts(books_fts, rowid, ${BOOKS_FTS_COLUMNS}) VALUES('delete', old.rowid, ${BOOKS_FTS_OLD_VALUES});
  END;
  CREATE TRIGGER books_au AFTER UPDATE OF ${BOOKS_FTS_COLUMNS} ON books BEGIN
    INSERT INTO books_fts(books_fts, rowid, ${BOOKS_FTS_COLUMNS}) VALUES('delete', old.rowid, ${BOOKS_FTS_OLD_VALUES});
    INSERT INTO books_fts(rowid, ${BOOKS_FTS_COLUMNS}) VALUES (new.rowid, ${BOOKS_FTS_NEW_VALUES});
  END;
`;

const FTS_REBUILD_PROGRESS_KEY = 'fts_rebuild_last_rowid';
const FTS_HEALTH_TTL_MS = 60_000;
/** Above this many book rows the two COUNT(*) of the health check are full scans worth keeping off the event loop. */
const FTS_HEALTH_ASYNC_MIN_ROWID = 100_000;

function livePid(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

// The HTTP connection waits only 50 ms for another SQLite writer. Yield between
// attempts without dropping ownership or restarting a partially built index.
async function withFtsWriteRetry(write) {
  for (let attempt = 0; ; attempt++) {
    try { return write(); } catch (err) {
      if (!err?.code?.startsWith('SQLITE_BUSY') || attempt >= 8) throw err;
      await new Promise(resolve => setTimeout(resolve, Math.min(250, 25 * (attempt + 1))));
    }
  }
}

export function createFtsMaintenanceStore({ db, getMeta, setMeta }) {
  // Workers share one progress marker. Hold the SQLite write lock only for the claim.
  const ftsProcess = process.pid + ':' + crypto.randomUUID() + ':';
  let _ftsHealthCache = { at: 0, status: null };
  let _ftsRebuildScheduled = false;
  let ftsRecoveryRetry = null;
  let _ftsHealthRefreshing = false;
  let _ftsHealthAsyncOff = false;

  function dropBooksFtsTriggers() {
    db.exec('DROP TRIGGER IF EXISTS books_ai');
    db.exec('DROP TRIGGER IF EXISTS books_au');
    db.exec('DROP TRIGGER IF EXISTS books_ad');
  }

  function ensureBooksFtsTriggers() {
    // Старые БД содержат триггеры без значений колонок — пересоздаём, а не IF NOT EXISTS.
    dropBooksFtsTriggers();
    db.exec(BOOKS_FTS_TRIGGERS_SQL);
  }

  async function rebuildFtsBatches(options = {}) {
    const { onProgress } = options;
    try {
      // Check for saved progress from a previous interrupted rebuild
      const savedProgress = db.prepare('SELECT value FROM meta WHERE key = ?').get(FTS_REBUILD_PROGRESS_KEY);
      let lastRowid = savedProgress ? Number(savedProgress.value) : 0;
      const resuming = lastRowid > 0;

      await new Promise((resolve) => setImmediate(resolve));

      if (!resuming) {
        // Fresh rebuild — delete all FTS content first
        appendIndexDiaryLine('FTS: команда delete-all (может занять до нескольких минут на огромной БД)…');
        console.log('[index] FTS: delete-all…');
        const tDel0 = Date.now();
        await withFtsWriteRetry(() => db.exec(`INSERT INTO books_fts(books_fts) VALUES('delete-all')`));
        console.log(`[index] FTS: delete-all готово за ${((Date.now() - tDel0) / 1000).toFixed(1)} с`);
        appendIndexDiaryLine(`FTS: delete-all завершён за ${Date.now() - tDel0} ms`);
      } else {
        console.log(`[index] FTS: resuming rebuild from rowid ${lastRowid}`);
        appendIndexDiaryLine(`FTS: resuming rebuild from rowid ${lastRowid}`);
      }

      const total = db.prepare('SELECT COUNT(*) AS c FROM books').get()?.c ?? 0;
      // Адаптивный размер батча: меньше для крупных библиотек, чтобы не блокировать HTTP
      // Каждая строка токенизируется (слабый CPU NAS: ~1000 строк = секунды блокировки) — батчи небольшие.
      const BATCH = total > 500_000 ? 300 : 500;
      const sel = db.prepare(`
        SELECT MAX(rowid) AS through FROM (
          SELECT rowid FROM books WHERE rowid > ? ORDER BY rowid LIMIT ?
        )
      `);
      const ins = db.prepare(`
        INSERT INTO books_fts(rowid, ${BOOKS_FTS_COLUMNS})
        SELECT rowid, ${BOOKS_FTS_COLUMNS} FROM books WHERE rowid > ? AND rowid <= ? ORDER BY rowid
      `);
      let done = resuming ? db.prepare('SELECT COUNT(*) AS c FROM books WHERE rowid <= ?').get(lastRowid)?.c ?? 0 : 0;
      let batchNum = 0;
      const saveProgress = db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)');
      // FTS5 reads its shadow tables before the first write. Reserve the writer
      // before those reads so another boot worker cannot invalidate our snapshot.
      const saveBatch = db.transaction((after) => {
        const { through } = sel.get(after, BATCH);
        if (through == null) return null;
        const { changes } = ins.run(after, through);
        saveProgress.run(FTS_REBUILD_PROGRESS_KEY, String(through));
        return { through, changes };
      });
      for (;;) {
        const batch = await withFtsWriteRetry(() => saveBatch.immediate(lastRowid));
        if (!batch) break;
        lastRowid = batch.through;
        done += batch.changes;
        batchNum += 1;
        if (typeof onProgress === 'function') {
          try {
            onProgress({ done: Math.min(done, total), total });
          } catch {
            /* ignore */
          }
        }
        if (batchNum === 1 || batchNum % 20 === 0 || done >= total) {
          console.log(`[index] FTS: батч ${batchNum}, в индексе ~${done}/${total} строк`);
        }
        if (options.yieldMs > 0) {
          await delay(options.yieldMs);
        } else if (!(await yieldIfForegroundBusy({ ms: 10 }))) {
          await new Promise((resolve) => setImmediate(resolve));
        }
      }
      // Rebuild complete — remove progress marker
      await withFtsWriteRetry(() => db.prepare('DELETE FROM meta WHERE key = ?').run(FTS_REBUILD_PROGRESS_KEY));
      console.log(`[index] FTS: поэтапная сборка завершена (${done} документов)`);
    } catch (err) {
      // Lock contention is not index corruption. Keep the last committed checkpoint.
      if (err?.code?.startsWith('SQLITE_BUSY')) throw err;
      console.warn('[index] FTS: поэтапная пересборка не удалась, одна команда rebuild:', err?.message || err);
      db.exec(`INSERT INTO books_fts(books_fts) VALUES('rebuild')`);
      // Clean up progress marker after fallback full rebuild
      try { db.prepare('DELETE FROM meta WHERE key = ?').run(FTS_REBUILD_PROGRESS_KEY); } catch {}
    }
  }

  function rebuildFtsSync() {
    db.exec(`INSERT INTO books_fts(books_fts) VALUES('rebuild')`);
  }

  /**
   * Полная пересборка FTS после массового импорта без триггеров.
   * Одна команда VALUES('rebuild') блокирует event loop на минуты при сотнях тысяч книг;
   * поэтому по умолчанию: delete-all + батчи INSERT с уступкой циклу; при сбое — классический rebuild.
   */
  async function rebuildBooksFtsFromContent(options = {}) {
    const lock = await withFtsWriteRetry(() => claimFtsRebuild({ indexing: true }));
    if (!lock) throw new Error('FTS rebuild already running');
    try {
      await lock.run(options);
    } finally {
      await lock.releaseAsync();
    }
  }

  /** Синхронный полный rebuild — только если нужен явный fallback (тесты, скрипты). */
  function rebuildBooksFtsFromContentSync() {
    const lock = claimFtsRebuild({ indexing: true });
    if (!lock) throw new Error('FTS rebuild already running');
    try { rebuildFtsSync(); } finally { lock.release(); }
  }

  /** @returns {boolean} */
  function isBootFtsRecoveryPending() {
    return db.prepare(`SELECT value FROM meta WHERE key = 'books_fts_dirty'`).get()?.value === '1';
  }

  function countBooksFtsDocs() {
    try {
      return Number(db.prepare('SELECT COUNT(*) AS c FROM books_fts_docsize').get()?.c) || 0;
    } catch {
      return 0;
    }
  }

  /**
   * false — в docsize есть строки, но инвертированный индекс пуст (сборка без значений колонок):
   * MATCH ничего не находит, а счётчик строк выглядит «здоровым».
   */
  function booksFtsHasTokens() {
    try {
      return Boolean(db.prepare('SELECT 1 FROM books_fts_idx LIMIT 1').get());
    } catch {
      return true;
    }
  }

  /**
   * FTS health for admin / search hot path.
   * status: ok | dirty | rebuilding | desynced | empty
   */
  function buildFtsSnapshot(booksCount, ftsDocCount) {
    const dirty = getMeta('books_fts_dirty') === '1';
    const rebuildProgress = getMeta(FTS_REBUILD_PROGRESS_KEY);
    let status = 'ok';
    if (dirty && rebuildProgress) status = 'rebuilding';
    else if (dirty) status = 'dirty';
    else if (booksCount === 0) status = 'empty';
    else if (ftsDocCount === 0 || ftsDocCount < Math.floor(booksCount * 0.5) || !booksFtsHasTokens()) status = 'desynced';
    return {
      status,
      dirty,
      booksCount,
      ftsDocCount,
      rebuilding: status === 'rebuilding' || Boolean(rebuildProgress)
    };
  }

  /** Recount on the query worker; an unhealthy result drops the cache so the next caller takes the sync (recovering) path. */
  function refreshFtsHealthAsync() {
    if (_ftsHealthRefreshing) return;
    _ftsHealthRefreshing = true;
    Promise.all([
      queryAsync('SELECT COUNT(*) AS c FROM books', [], { mode: 'get', lane: 'heavy' }),
      queryAsync('SELECT COUNT(*) AS c FROM books_fts_docsize', [], { mode: 'get', lane: 'heavy' })
    ]).then(([books, docs]) => {
      const snapshot = buildFtsSnapshot(Number(books?.c) || 0, Number(docs?.c) || 0);
      _ftsHealthCache = snapshot.status === 'ok' || snapshot.status === 'empty'
        ? { at: Date.now(), status: snapshot }
        : { at: 0, status: null };
    }).catch(() => {
      // no worker: back to the exact check on the main connection
      _ftsHealthAsyncOff = true;
      _ftsHealthCache = { at: 0, status: null };
    }).finally(() => {
      _ftsHealthRefreshing = false;
    });
  }

  function invalidateBooksFtsHealthCache() {
    _ftsHealthCache = { at: 0, status: null };
  }

  function getBooksFtsStatus({ force = false, recover = false, refresh = true } = {}) {
    const now = Date.now();
    if (_ftsHealthCache.status && _ftsHealthCache.status.dirty !== isBootFtsRecoveryPending()) {
      invalidateBooksFtsHealthCache();
    }
    if (!force && _ftsHealthCache.status && now - _ftsHealthCache.at < FTS_HEALTH_TTL_MS) {
      return { ..._ftsHealthCache.status };
    }
    /* A healthy snapshot that expired is served as is while the counts are redone on the query worker: on a large
       catalog they are two full scans (9 s on a cold disk at the first request after boot, ~10 ms warm every minute). */
    if (!force && _ftsHealthCache.status
      && (_ftsHealthCache.status.status === 'ok' || _ftsHealthCache.status.status === 'empty')
      && getMeta('books_fts_dirty') !== '1') {
      // Passive monitoring must not wake a reader every minute in an idle catalog.
      if (refresh || recover) refreshFtsHealthAsync();
      return { ..._ftsHealthCache.status };
    }
    /* First call after boot on a large catalog: cheap probes only (both tables have rows, the index has tokens, not
       dirty) → «ok» with the row-id range as a provisional count; the exact counts follow from the worker. */
    if (!force && !_ftsHealthAsyncOff && !_ftsHealthCache.status && getMeta('books_fts_dirty') !== '1') {
      try {
        const maxRowid = Number(db.prepare('SELECT MAX(rowid) AS m FROM books').get()?.m) || 0;
        if (maxRowid >= FTS_HEALTH_ASYNC_MIN_ROWID
          && db.prepare('SELECT 1 FROM books_fts_docsize LIMIT 1').get()
          && booksFtsHasTokens()) {
          const maxDoc = Number(db.prepare('SELECT MAX(id) AS m FROM books_fts_docsize').get()?.m) || 0;
          const provisional = { status: 'ok', dirty: false, booksCount: maxRowid, ftsDocCount: maxDoc, rebuilding: false };
          _ftsHealthCache = { at: 0, status: provisional };
          refreshFtsHealthAsync();
          return { ...provisional };
        }
      } catch { /* fall through to the exact check */ }
    }

    const booksCount = Number(db.prepare('SELECT COUNT(*) AS c FROM books').get()?.c) || 0;
    const ftsDocCount = countBooksFtsDocs();
    const snapshot = buildFtsSnapshot(booksCount, ftsDocCount);
    const { status } = snapshot;
    _ftsHealthCache = { at: now, status: snapshot };

    if (recover && !_ftsRebuildScheduled) {
      if (status === 'desynced') {
        console.warn(
          `[fts] index desynced (books=${booksCount}, fts_docs=${ftsDocCount}) — marking dirty and scheduling rebuild`
        );
        setMeta('books_fts_dirty', '1');
        import('../services/system-events.js').then((m) => {
          m.logSystemEvent('warn', 'database', 'FTS index desynced — recovery scheduled', {
            booksCount,
            ftsDocCount
          });
        }).catch(() => {});
        invalidateBooksFtsHealthCache();
        scheduleBootFtsRecoveryIfNeeded();
        return getBooksFtsStatus({ force: true, recover: false });
      }
      if (status === 'dirty') {
        /* Search hot path: do not wait for next boot — rebuild in background. */
        scheduleBootFtsRecoveryIfNeeded();
      }
    }

    return { ...snapshot };
  }

  /** True when search may use books_fts MATCH (not dirty/desynced/rebuilding). */
  function isBooksFtsUsable() {
    if (isBootFtsRecoveryPending()) {
      if (!isFtsRebuildActive()) scheduleBootFtsRecoveryIfNeeded();
      return false;
    }
    const snap = getBooksFtsStatus({ recover: true });
    return snap.status === 'ok' || snap.status === 'empty';
  }

  function isFtsRebuildActive() {
    const owner = getMeta('fts_rebuild_owner');
    if (!owner) return false;
    const pid = Number(owner.split(':')[0]);
    return pid === process.pid ? owner.startsWith(ftsProcess) : livePid(pid);
  }

  function claimFtsRebuild({ recovery = false, indexing = false } = {}) {
    const ftsOwner = ftsProcess + crypto.randomUUID();
    const claimed = db.transaction(() => {
      if (recovery && !isBootFtsRecoveryPending()) return false;
      if (isFtsRebuildActive()) return false;
      if (getMeta('index_active') === '1') {
        const pid = Number(getMeta('index_pid'));
        const heartbeat = Date.parse(getMeta('index_heartbeat'));
        const previousRun = pid === process.pid && heartbeat < Date.now() - process.uptime() * 1000 - 1000;
        if (!(indexing && pid === indexOwnerPid) && !previousRun && livePid(pid)) return false;
      }
      if (!recovery && !indexing) setMeta('books_fts_dirty', '1');
      setMeta('fts_rebuild_owner', ftsOwner);
      return true;
    }).immediate();
    if (!claimed) return null;
    return {
      run: rebuildFtsBatches,
      finish: () => withFtsWriteRetry(db.transaction(() => {
        ensureBooksFtsTriggers();
        setMeta('books_fts_dirty', '0');
        db.prepare('DELETE FROM meta WHERE key = ?').run(FTS_REBUILD_PROGRESS_KEY);
      }).immediate),
      release: () => db.prepare("DELETE FROM meta WHERE key = 'fts_rebuild_owner' AND value = ?").run(ftsOwner),
      async releaseAsync() {
        try { await withFtsWriteRetry(this.release); } catch (err) {
          if (!err?.code?.startsWith('SQLITE_BUSY')) throw err;
          // A delayed cleanup can only delete this exact claim, never a successor.
          setTimeout(() => this.releaseAsync().catch(error => console.error('[fts] release:', error.message)), 1000).unref();
        }
      }
    };
  }

  function retryFtsRecovery() {
    if (ftsRecoveryRetry) return;
    ftsRecoveryRetry = setTimeout(() => {
      ftsRecoveryRetry = null;
      scheduleBootFtsRecoveryIfNeeded();
    }, 5000).unref();
  }

  function scheduleBootFtsRecoveryIfNeeded() {
    if (_ftsRebuildScheduled || ftsRecoveryRetry || !isBootFtsRecoveryPending()) return;
    _ftsRebuildScheduled = true;
    setImmediate(async () => {
      let lock;
      try {
        lock = await withFtsWriteRetry(() => claimFtsRebuild({ recovery: true }));
        if (!lock) {
          if (isBootFtsRecoveryPending()) retryFtsRecovery();
          return;
        }
        console.warn('[boot] FTS index marked dirty — rebuilding in background…');
        import('../services/system-events.js').then((m) => {
          m.logSystemEvent('info', 'database', 'FTS boot recovery started');
        }).catch(() => {});
        const t0 = Date.now();
        let rebuiltInWorker = false;
        if (!db.memory) {
          try {
            const { runDbMaintenance } = await import('../services/db-maintenance.js');
            await runDbMaintenance('ftsRebuild');
            rebuiltInWorker = true;
          } catch (workerErr) {
            if (/db maintenance stopped/i.test(String(workerErr?.message || ''))) return;
            throw workerErr;
          }
        }
        if (!rebuiltInWorker) {
          await lock.run({ yieldMs: 10 });
        }
        await lock.finish();
        invalidateBooksFtsHealthCache();
        const seconds = Math.round((Date.now() - t0) / 1000);
        console.log(`[boot] FTS index rebuilt in background (${seconds} s)`);
        import('../services/system-events.js').then((m) => {
          m.logSystemEvent('info', 'database', 'FTS boot recovery completed', { seconds });
        }).catch(() => {});
        import('../search-enhance.js').then((m) => {
          try { m.warmupSearchFts(); } catch { /* ignore */ }
        }).catch(() => {});
      } catch (err) {
        if (err?.code?.startsWith('SQLITE_BUSY')) retryFtsRecovery();
        console.error('[boot] FTS background rebuild failed:', err.message);
        import('../services/system-events.js').then((m) => {
          m.logSystemEvent('error', 'database', 'FTS boot recovery failed', { error: err.message });
        }).catch(() => {});
      } finally {
        _ftsRebuildScheduled = false;
        if (lock) await lock.releaseAsync();
        invalidateBooksFtsHealthCache();
      }
    });
  }

  return {
    ensureBooksFtsTriggers,
    dropBooksFtsTriggers,
    rebuildBooksFtsFromContent,
    rebuildBooksFtsFromContentSync,
    isBootFtsRecoveryPending,
    getBooksFtsStatus,
    invalidateBooksFtsHealthCache,
    isBooksFtsUsable,
    isFtsRebuildActive,
    claimFtsRebuild,
    scheduleBootFtsRecoveryIfNeeded
  };
}
