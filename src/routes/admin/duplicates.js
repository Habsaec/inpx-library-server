import { t, tp } from '../../i18n.js';
import { requireAdminWeb, requireAdminApi } from '../../middleware/auth.js';
import { clearPageDataCache } from '../../services/cache.js';
import { logSystemEvent } from '../../services/system-events.js';
import {
  getSuppressedBooks, unsuppressBook, unsuppressAll,
  adjustCatalogCountsForBook, isBookInActiveView
} from '../../db.js';
import {
  getIndexStatus, getDuplicateGroups, softDeleteBook, autoCleanDuplicates,
  previewAutoClean, invalidateDuplicatesCache, getDuplicateScanMeta, runDuplicateScan
} from '../../inpx.js';
import { asyncHandler } from '../../utils/async-handler.js';
import { safePage } from '../../utils/safe-int.js';
import { invalidateAllRecommendations } from '../../services/recommendations.js';

export function registerAdminDuplicatesRoutes(app, { operationsState, getCachedStats, renderAdminDuplicates, broadcastSettingsChanged = null }) {
  const broadcastInvalidation = () => {
    invalidateAllRecommendations();
    try { broadcastSettingsChanged?.(); } catch { /* peers refresh lazily */ }
  };
  function serializeDupCleanProgress() {
    const running = Boolean(operationsState.dupCleanRunning);
    const p = operationsState.dupCleanProgress || {};
    const startedAt = Number(p.startedAt) || 0;
    return {
      running,
      stage: p.stage || (running ? 'prepare' : 'idle'),
      mode: p.mode === 'restore' ? 'restore' : 'clean',
      percent: Math.max(0, Math.min(100, Number(p.percent) || 0)),
      restored: Number(p.restored) || 0,
      deleted: Number(p.deleted) || 0,
      total: Number(p.total) || 0,
      groups: Number(p.groups) || 0,
      startedAt,
      elapsedMs: startedAt ? Math.max(0, Date.now() - startedAt) : 0,
      error: p.error || ''
    };
  }

  function dupCleanConflict(res) {
    if (!operationsState.dupCleanRunning) return false;
    res.status(409).json({
      ok: false,
      error: t('admin.duplicates.autoCleanInProgress'),
      cleanProgress: serializeDupCleanProgress()
    });
    return true;
  }

  app.get('/admin/duplicates', requireAdminWeb, (req, res) => {
    res.send(renderAdminDuplicates({
      user: req.user, stats: getCachedStats(), indexStatus: getIndexStatus(),
      flash: String(req.query.flash || ''), csrfToken: req.csrfToken || ''
    }));
  });

  app.get('/api/admin/duplicates', requireAdminApi, (req, res) => {
    const page = safePage(req.query.page);
    const pageSize = 50;
    const filter = String(req.query.filter || '').trim();
    const cleanProgress = serializeDupCleanProgress();
    if (cleanProgress.running) {
      return res.json({
        ok: true, groups: [], total: 0, page, pageSize, filter,
        preview: { totalGroups: 0, totalBooks: 0, willDelete: 0 },
        cleanProgress
      });
    }
    const result = getDuplicateGroups({ page, pageSize, filter });
    const preview = previewAutoClean();
    res.json({
      ok: true, groups: result.groups, total: result.total, page, pageSize, filter, preview, cleanProgress,
      scan: getDuplicateScanMeta()
    });
  });

  /* Поиск дубликатов запускается только вручную; результат сохраняется до следующего запуска. */
  app.post('/api/admin/duplicates/scan', requireAdminApi, (req, res) => {
    if (getIndexStatus().active) {
      return res.status(409).json({ ok: false, error: t('admin.duplicates.blockedDuringIndexing') || 'Operation is blocked during indexing' });
    }
    if (dupCleanConflict(res)) return;
    try {
      const scan = runDuplicateScan();
      invalidateDuplicatesCache();
      logSystemEvent('info', 'operations', 'duplicates scan', {
        actor: req.user.username, totalGroups: scan.totalGroups, willDelete: scan.willDelete, tookMs: scan.tookMs
      });
      res.json({
        ok: true,
        scan,
        message: tp('admin.duplicates.scanDone', { groups: scan.totalGroups, delete: scan.willDelete })
      });
    } catch (error) {
      res.status(500).json({ ok: false, error: error.message });
    }
  });

  app.get('/api/admin/duplicates/auto-clean/progress', requireAdminApi, (req, res) => {
    res.json(serializeDupCleanProgress());
  });

  app.post('/api/admin/duplicates/delete', requireAdminApi, (req, res) => {
    // Запрещаем тяжёлые мутации по книгам, пока идёт индексация:
    // они конкурируют с индексатором за SQLite WAL и могут блокировать event-loop.
    if (getIndexStatus().active) {
      return res.status(409).json({ ok: false, error: t('admin.duplicates.blockedDuringIndexing') || 'Operation is blocked during indexing' });
    }
    if (dupCleanConflict(res)) return;
    const bookId = String(req.body.bookId || '').trim();
    if (!bookId) return res.status(400).json({ ok: false, error: 'Missing book ID' });
    try {
      const changes = softDeleteBook(bookId);
      if (changes) {
        invalidateDuplicatesCache();
        clearPageDataCache();
        broadcastInvalidation();
        logSystemEvent('info', 'operations', 'duplicate book soft-deleted', { actor: req.user.username, bookId });
      }
      res.json({ ok: true, message: changes ? t('admin.duplicates.flashDeleted') : t('admin.duplicates.flashNotFound') });
    } catch (error) {
      res.status(500).json({ ok: false, error: error.message });
    }
  });

  app.post('/api/admin/duplicates/auto-clean', requireAdminApi, asyncHandler(async (req, res) => {
    if (getIndexStatus().active) {
      return res.status(409).json({ ok: false, error: t('admin.duplicates.blockedDuringIndexing') || 'Operation is blocked during indexing' });
    }
    if (operationsState.sourceDeleteRunning || operationsState.sidecarRunning) {
      return res.status(409).json({ ok: false, error: t('admin.duplicates.blockedDuringIndexing') });
    }
    if (operationsState.dupCleanRunning) {
      return res.json({ ok: true, started: true, alreadyRunning: true, cleanProgress: serializeDupCleanProgress() });
    }
    operationsState.dupCleanRunning = true;
    operationsState.dupCleanProgress = {
      stage: 'prepare', percent: 1, deleted: 0, total: 0, groups: 0,
      mode: 'clean', startedAt: Date.now(), error: ''
    };
    req.setTimeout(0);
    res.setTimeout(0);
    res.json({ ok: true, started: true, cleanProgress: serializeDupCleanProgress() });

    try {
      const result = await autoCleanDuplicates({
        onProgress(p) {
          operationsState.dupCleanProgress = { ...operationsState.dupCleanProgress, ...p, error: '' };
        }
      });
      operationsState.dupCleanProgress = {
        ...operationsState.dupCleanProgress,
        stage: 'done',
        percent: 100,
        deleted: result.totalDeleted,
        groups: result.groupsCleaned,
        error: ''
      };
      invalidateDuplicatesCache();
      clearPageDataCache();
      broadcastInvalidation();
      logSystemEvent('info', 'operations', 'auto-clean duplicates', {
        actor: req.user.username, groupsCleaned: result.groupsCleaned, totalDeleted: result.totalDeleted
      });
    } catch (error) {
      operationsState.dupCleanProgress = {
        ...operationsState.dupCleanProgress,
        stage: 'error',
        error: error.message || String(error)
      };
      logSystemEvent('error', 'operations', 'auto-clean duplicates failed', {
        actor: req.user.username, error: error.message
      });
    } finally {
      operationsState.dupCleanRunning = false;
    }
  }));

  app.get('/api/admin/suppressed', requireAdminApi, (req, res) => {
    const page = safePage(req.query.page);
    const filter = String(req.query.filter || '').trim();
    const cleanProgress = serializeDupCleanProgress();
    if (cleanProgress.running) {
      return res.json({ ok: true, total: 0, totalBooks: 0, rows: [], page, pageSize: 50, filter, cleanProgress });
    }
    const result = getSuppressedBooks({ page, pageSize: 50, filter });
    res.json({ ok: true, ...result, page, pageSize: 50, filter, cleanProgress });
  });

  app.post('/api/admin/duplicates/unsuppress', requireAdminApi, (req, res) => {
    if (getIndexStatus().active) {
      return res.status(409).json({ ok: false, error: t('admin.duplicates.blockedDuringIndexing') || 'Operation is blocked during indexing' });
    }
    if (dupCleanConflict(res)) return;
    const bookId = String(req.body.bookId || '').trim();
    if (!bookId) return res.status(400).json({ ok: false, error: 'Missing book ID' });
    try {
      const restored = unsuppressBook(bookId);
      if (restored) {
        invalidateDuplicatesCache();
        if (isBookInActiveView(bookId)) adjustCatalogCountsForBook(bookId, 1);
        broadcastInvalidation();
      }
      clearPageDataCache();
      logSystemEvent('info', 'operations', 'book unsuppressed', { actor: req.user.username, bookId });
      res.json({ ok: true, message: t('admin.duplicates.flashUnsuppressed') });
    } catch (error) {
      res.status(500).json({ ok: false, error: error.message });
    }
  });

  app.post('/api/admin/duplicates/unsuppress-all', requireAdminApi, asyncHandler(async (req, res) => {
    if (getIndexStatus().active) {
      return res.status(409).json({ ok: false, error: t('admin.duplicates.blockedDuringIndexing') || 'Operation is blocked during indexing' });
    }
    if (operationsState.sourceDeleteRunning || operationsState.sidecarRunning) {
      return res.status(409).json({ ok: false, error: t('admin.duplicates.blockedDuringIndexing') });
    }
    if (operationsState.dupCleanRunning) {
      return res.json({ ok: true, started: true, alreadyRunning: true, cleanProgress: serializeDupCleanProgress() });
    }
    operationsState.dupCleanRunning = true;
    operationsState.dupCleanProgress = {
      mode: 'restore', stage: 'prepare', percent: 1, deleted: 0, restored: 0, total: 0, groups: 0,
      startedAt: Date.now(), error: ''
    };
    req.setTimeout(0);
    res.setTimeout(0);
    res.json({ ok: true, started: true, cleanProgress: serializeDupCleanProgress() });

    try {
      const count = await unsuppressAll({
        onProgress(p) {
          operationsState.dupCleanProgress = { ...operationsState.dupCleanProgress, ...p, mode: 'restore', error: '' };
        }
      });
      operationsState.dupCleanProgress = {
        ...operationsState.dupCleanProgress,
        mode: 'restore',
        stage: 'done',
        percent: 100,
        restored: count,
        deleted: count,
        groups: count,
        error: ''
      };
      invalidateDuplicatesCache();
      clearPageDataCache();
      broadcastInvalidation();
      logSystemEvent('info', 'operations', 'all books unsuppressed', { actor: req.user.username, count });
    } catch (error) {
      operationsState.dupCleanProgress = {
        ...operationsState.dupCleanProgress,
        mode: 'restore',
        stage: 'error',
        error: error.message || String(error)
      };
      logSystemEvent('error', 'operations', 'unsuppress-all failed', {
        actor: req.user.username, error: error.message
      });
    } finally {
      operationsState.dupCleanRunning = false;
    }
  }));
}
