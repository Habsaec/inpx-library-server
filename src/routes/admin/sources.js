import fs from 'node:fs';
import path from 'node:path';
import { config } from '../../config.js';
import { t, tp, translateKnownErrorMessage } from '../../i18n.js';
import { ApiErrorCode, apiFail } from '../../api-errors.js';
import { requireAdminWeb, requireAdminApi } from '../../middleware/auth.js';
import { clearPageDataCache } from '../../services/cache.js';
import { invalidateAllRecommendations } from '../../services/recommendations.js';
import { logSystemEvent } from '../../services/system-events.js';
import { getSchedulerIntervalHours, getScheduleConfig, getNextRunAt } from '../../services/scheduler.js';
import { getFolderWatchConfig, readFolderWatchStatus, reconcileFolderWatchers } from '../../services/folder-watcher.js';
import {
  refreshCoverToolsStatus,
  installMissingCoverTools,
  startInstallMissingCoverTools,
  notifyCoverToolsInstalled
} from '../../services/cover-tools-installer.js';
import {
  getSetting, getSources, getSourceById, addSource, updateSource,
  deleteSourceProgressive, forceDetachSourceRowUnsafe, convertFolderSourceToCalibre,
  refreshCatalogBookCounts, getScheduleLog, getMeta, invalidateReadCache
} from '../../db.js';
import {
  getIndexStatus, startSourceIndexing, markLibraryDedupProjectionStale,
  invalidateDuplicatesCache, getSourceScanReport
} from '../../inpx.js';
import { clearArchiveReadCaches } from '../../archives.js';
import { forgetCalibreSource, isCalibreLibraryDir } from '../../calibre.js';
import { runWriteWithRetry, isSqliteBusyError } from '../../services/db-write-queue.js';
import { asyncHandler } from '../../utils/async-handler.js';

function readFolderAttention(sourceId) {
  const raw = getMeta(`folder_attention_${sourceId}`);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    const total = Number(parsed?.total) || 0;
    if (!parsed || typeof parsed !== 'object' || total <= 0) return null;
    return {
      updatedAt: parsed.updatedAt || null,
      total,
      truncated: Boolean(parsed.truncated),
      items: Array.isArray(parsed.items) ? parsed.items : []
    };
  } catch {
    return null;
  }
}

export function registerAdminSourcesRoutes(app, { operationsState, getCachedStats, renderAdminSources, onCoverToolsInstalled = null, broadcastSettingsChanged = null }) {
  app.get('/admin/sources', requireAdminWeb, asyncHandler(async (req, res) => {
    const stats = getCachedStats();
    const sources = getSources().map((s) => ({
      ...s,
      calibreConvertible: s.type === 'folder' && isCalibreLibraryDir(s.path),
      scanReport: getSourceScanReport(s.id),
      attentionReport: s.type === 'folder' ? readFolderAttention(s.id) : null
    }));
    const coverToolsStatus = await refreshCoverToolsStatus({ forceProbe: true });
    res.send(renderAdminSources({
      user: req.user, stats, indexStatus: getIndexStatus(), sources,
      flash: String(req.query.flash || ''), csrfToken: req.csrfToken || '',
      scanIntervalHours: getSchedulerIntervalHours(),
      scanSchedule: getScheduleConfig(),
      scanScheduleNextRunAt: getNextRunAt(),
      scanScheduleLog: getScheduleLog(10),
      folderWatch: { config: getFolderWatchConfig(), status: readFolderWatchStatus(getMeta) },
      coverToolsStatus,
      coverWidth: Number(getSetting('cover_max_width')) || config.coverMaxWidth,
      coverHeight: Number(getSetting('cover_max_height')) || config.coverMaxHeight,
      coverQuality: Number(getSetting('cover_quality')) || config.coverQuality
    }));
  }));

  app.post('/admin/sources/add', requireAdminWeb, (req, res) => {
    const isJson = req.headers.accept?.includes('application/json');
    try {
      const name = String(req.body.name || '').trim();
      const type = ['inpx', 'calibre', 'metabib'].includes(req.body.type) ? req.body.type : 'folder';
      const sourcePath = String(req.body.path || '').trim();
      if (!name || !sourcePath) {
        if (isJson) return apiFail(res, 400, ApiErrorCode.ADMIN_SOURCE_NAME_PATH, t('admin.sources.errorNamePath'));
        return res.redirect('/admin/sources?flash=' + encodeURIComponent(t('admin.sources.errorNamePath')));
      }
      const fastScan = ['1', 'true'].includes(String(req.body.fast_scan));
      const folderSeries = ['1', 'true'].includes(String(req.body.folder_series));
      const source = addSource({ name, type, path: sourcePath, fastScan, calibreTags: req.body.calibre_tags, folderSeries });
      reconcileFolderWatchers();
      clearPageDataCache();
      markLibraryDedupProjectionStale();
      logSystemEvent('info', 'settings', 'source added', { actor: req.user.username, source: source.name, type, path: sourcePath, fastScan: Boolean(source.fastScan), folderSeries: Boolean(source.folderSeries) });
      if (isJson) return res.json({ ok: true, source });
      res.redirect('/admin/sources?flash=' + encodeURIComponent(tp('admin.sources.flashAdded', { name: source.name })));
    } catch (error) {
      if (isJson) return apiFail(res, 500, ApiErrorCode.INTERNAL, translateKnownErrorMessage(error.message));
      res.redirect('/admin/sources?flash=' + encodeURIComponent(translateKnownErrorMessage(error.message)));
    }
  });

  app.post('/admin/sources/:id/update', requireAdminWeb, asyncHandler(async (req, res) => {
    try {
      const id = Number(req.params.id);
      const name = req.body.name !== undefined ? String(req.body.name).trim() : undefined;
      const enabled = req.body.enabled !== undefined ? req.body.enabled === '1' : undefined;
      const calibreTags = req.body.calibre_tags !== undefined ? String(req.body.calibre_tags) : undefined;
      const folderSeries = req.body.folder_series_form !== undefined ? String(req.body.folder_series) === '1' : undefined;
      updateSource(id, { name, enabled, calibreTags, folderSeries });
      clearArchiveReadCaches();
      clearPageDataCache();
      invalidateReadCache();
      markLibraryDedupProjectionStale();
      /* Recommendation pools are a separate cache (10 min fresh + stale-while-revalidate) and the
         catalog counts refresh does not touch them when the active-books projection is fresh.
         A disabled source's books must disappear from home/Android/OPDS recommendations at once. */
      invalidateAllRecommendations();
      try { broadcastSettingsChanged?.(); } catch { /* peers also drop their pools on settings-changed */ }
      reconcileFolderWatchers();
      if (enabled !== undefined) {
        await refreshCatalogBookCounts();
      }
      logSystemEvent('info', 'settings', 'source updated', { actor: req.user.username, sourceId: id, calibreTags, folderSeries });
      const flashKey = calibreTags !== undefined
        ? 'admin.sources.calibreTagsSaved'
        : folderSeries !== undefined ? 'admin.sources.folderSeriesSaved' : 'admin.sources.flashUpdated';
      res.redirect('/admin/sources?flash=' + encodeURIComponent(t(flashKey)));
    } catch (error) {
      res.redirect('/admin/sources?flash=' + encodeURIComponent(translateKnownErrorMessage(error.message)));
    }
  }));

  app.post('/api/admin/sources/:id/edit', requireAdminApi, asyncHandler(async (req, res) => {
    try {
      const id = Number(req.params.id);
      const name = req.body.name !== undefined ? String(req.body.name).trim() : undefined;
      const sourcePath = req.body.path !== undefined ? String(req.body.path).trim() : undefined;
      if (name === '' || sourcePath === '') {
        return apiFail(res, 400, ApiErrorCode.PROBE_PATH_REQUIRED, t('admin.probe.pathRequired'));
      }
      if (sourcePath) {
        const resolvedPath = path.resolve(sourcePath);
        try {
          await fs.promises.access(resolvedPath);
        } catch {
          return res.status(400).json({ ok: false, error: t('admin.probe.pathMissing') });
        }
      }
      const source = await runWriteWithRetry(() => updateSource(id, { name, path: sourcePath }));
      clearArchiveReadCaches();
      clearPageDataCache();
      logSystemEvent('info', 'settings', 'source edited', { actor: req.user?.username || 'admin', sourceId: id });
      res.json({ ok: true, source });
    } catch (error) {
      return apiFail(res, 500, ApiErrorCode.INTERNAL, translateKnownErrorMessage(error.message));
    }
  }));

  app.get('/api/admin/sources/:id/check-path', requireAdminApi, asyncHandler(async (req, res) => {
    try {
      const id = Number(req.params.id);
      const source = getSourceById(id);
      if (!source) {
        return apiFail(res, 404, ApiErrorCode.ADMIN_SOURCE_NOT_FOUND, t('admin.sources.notFound'));
      }
      const resolvedPath = path.resolve(source.path);
      let exists = false;
      let isDirectory = false;
      let isFile = false;
      let fileCount = 0;
      try {
        const stat = await fs.promises.stat(resolvedPath);
        exists = true;
        isDirectory = stat.isDirectory();
        isFile = stat.isFile();
        if (isDirectory) fileCount = (await fs.promises.readdir(resolvedPath)).length;
      } catch {
        /* ignore */
      }
      res.json({ ok: true, exists, isDirectory, isFile, fileCount, path: resolvedPath });
    } catch (error) {
      return apiFail(res, 500, ApiErrorCode.INTERNAL, translateKnownErrorMessage(error.message));
    }
  }));

  app.post('/api/admin/sources/:id/delete', requireAdminApi, asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    try {
      const status = getIndexStatus();
      if (status.active) {
        return res.status(409).json({ ok: false, error: t('admin.sources.deleteBlockedDuringIndexing') });
      }
      if (operationsState.sidecarRunning) {
        return res.status(409).json({ ok: false, error: 'Sidecar rebuild is in progress' });
      }
      if (operationsState.dupCleanRunning) {
        return res.status(409).json({ ok: false, error: t('admin.duplicates.autoCleanInProgress') });
      }
      const source = getSourceById(id);
      if (!source) {
        return res.status(404).json({ ok: false, error: t('admin.sources.notFound') });
      }
      if (operationsState.sourceDeleteRunning) {
        return res.status(409).json({ ok: false, error: t('admin.sources.deleteInProgress') });
      }
      operationsState.sourceDeleteRunning = true;
      operationsState.sourceDeleteProgress = { deleted: 0, total: 0, stage: 'prepare', sourceId: id, sourceName: source.name };
      operationsState.lastSourceDeleteRequestedAt = new Date().toISOString();
      logSystemEvent('info', 'settings', 'source delete started', { actor: req.user.username, source: source.name, sourceId: id });
      res.json({ ok: true, started: true, sourceId: id, sourceName: source.name });

      try {
        await deleteSourceProgressive(id, {
          deleteSourceRow: true,
          onProgress(p) { operationsState.sourceDeleteProgress = { ...p, sourceId: id, sourceName: source.name }; }
        });
        if (source.type === 'calibre') forgetCalibreSource(id);
        logSystemEvent('info', 'settings', 'source deleted', { actor: req.user.username, source: source.name, sourceId: id, mode: 'inline' });
      } catch (error) {
        const message = String(error?.message || error);
        if (/database disk image is malformed|SQLITE_CORRUPT|malformed/i.test(message)) {
          const detached = await forceDetachSourceRowUnsafe(id);
          if (detached > 0) {
            logSystemEvent('warn', 'settings', 'source detached after delete failure', {
              actor: req.user.username, source: source.name, sourceId: id,
              mode: 'detach-only-inline', reason: message
            });
          } else {
            logSystemEvent('error', 'settings', 'source delete failed', { actor: req.user.username, source: source.name, error: message });
          }
        } else {
          logSystemEvent('error', 'settings', 'source delete failed', { actor: req.user.username, source: source.name, error: message });
        }
      } finally {
        operationsState.sourceDeleteRunning = false;
        clearArchiveReadCaches();
        invalidateReadCache();
        invalidateDuplicatesCache();
        invalidateAllRecommendations();
        try { broadcastSettingsChanged?.(); } catch { /* peers also drop their pools on settings-changed */ }
        clearPageDataCache();
        markLibraryDedupProjectionStale();
      }
    } catch (error) {
      operationsState.sourceDeleteRunning = false;
      return res.status(500).json({ ok: false, error: error.message });
    }
  }));

  app.get('/api/admin/sources/delete-progress', requireAdminApi, (req, res) => {
    if (!operationsState.sourceDeleteRunning) {
      return res.json({ running: false, stage: 'done' });
    }
    const p = operationsState.sourceDeleteProgress || {};
    res.json({
      running: true,
      deleted: p.deleted || 0,
      total: p.total || 0,
      stage: p.stage || 'prepare',
      sourceName: p.sourceName || '',
      ftsDone: p.ftsDone || 0,
      ftsTotal: p.ftsTotal || 0
    });
  });

  app.post('/admin/sources/:id/convert-calibre', requireAdminWeb, (req, res) => {
    const back = (msg) => res.redirect('/admin/sources?flash=' + encodeURIComponent(msg));
    try {
      const id = Number(req.params.id);
      const source = getSourceById(id);
      if (!source) return back(t('admin.sources.notFound'));
      if (source.type !== 'folder' || !isCalibreLibraryDir(source.path)) return back(t('admin.sources.convertCalibreNotLibrary'));
      if (getIndexStatus().active || operationsState.sourceDeleteRunning || operationsState.sidecarRunning) {
        return back(t('admin.reindexAlreadyRunning'));
      }
      convertFolderSourceToCalibre(id);
      reconcileFolderWatchers();
      const started = startSourceIndexing(id, true);
      clearPageDataCache();
      markLibraryDedupProjectionStale();
      logSystemEvent('info', 'settings', 'folder source converted to Calibre', { actor: req.user.username, sourceId: id, source: source.name, started });
      back(tp(started ? 'admin.sources.convertCalibreStarted' : 'admin.sources.convertCalibreQueued', { name: source.name }));
    } catch (error) {
      back(translateKnownErrorMessage(error.message));
    }
  });

  app.post('/admin/sources/:id/reindex', requireAdminWeb, asyncHandler(async (req, res) => {
    try {
      const id = Number(req.params.id);
      const source = getSourceById(id);
      if (!source) {
        if (req.headers.accept?.includes('application/json')) {
          return apiFail(res, 404, ApiErrorCode.ADMIN_SOURCE_NOT_FOUND, t('admin.sources.notFound'));
        }
        return res.redirect('/admin/sources?flash=' + encodeURIComponent(t('admin.sources.notFound')));
      }
      if (operationsState.sourceDeleteRunning) {
        return res.redirect('/admin/sources?flash=' + encodeURIComponent(t('admin.sources.deleteInProgress')));
      }
      if (operationsState.sidecarRunning) {
        return res.redirect('/admin/sources?flash=' + encodeURIComponent('Sidecar rebuild is in progress'));
      }
      const force = req.body.mode === 'full';
      const started = await runWriteWithRetry(() => {
        if (operationsState.sourceDeleteRunning || operationsState.sidecarRunning || !getSourceById(id)) return false;
        return startSourceIndexing(id, force);
      });
      if (!started) {
        return res.redirect('/admin/sources?flash=' + encodeURIComponent(t('admin.reindexAlreadyRunning')));
      }
      clearPageDataCache();
      logSystemEvent('info', 'operations', `source reindex started (${force ? 'full' : 'incremental'})`, { actor: req.user.username, source: source.name });
      if (req.headers.accept?.includes('application/json')) return res.json({ ok: true, sourceId: id, mode: force ? 'full' : 'incremental' });
      res.redirect('/admin/sources?flash=' + encodeURIComponent(tp('admin.sources.flashReindex', { name: source.name })));
    } catch (error) {
      if (isSqliteBusyError(error)) throw error;
      if (req.headers.accept?.includes('application/json')) {
        return apiFail(res, 500, ApiErrorCode.INTERNAL, translateKnownErrorMessage(error.message));
      }
      res.redirect('/admin/sources?flash=' + encodeURIComponent(translateKnownErrorMessage(error.message)));
    }
  }));

  app.get('/admin/sources/cover-tools-status', requireAdminWeb, asyncHandler(async (req, res) => {
    const status = await refreshCoverToolsStatus();
    res.json(status);
  }));

  app.post('/admin/sources/install-cover-tools', requireAdminWeb, asyncHandler(async (req, res) => {
    const isJson = req.headers.accept?.includes('application/json');
    const back = (msg) => res.redirect('/admin/sources?flash=' + encodeURIComponent(msg) + '#tools');
    try {
      const target = ['pdf', 'djvu', 'all'].includes(String(req.body?.target || '')) ? String(req.body.target) : 'all';
      if (isJson) {
        const started = startInstallMissingCoverTools({ target, onInstalled: onCoverToolsInstalled });
        logSystemEvent('info', 'settings', 'cover tools install started', {
          actor: req.user.username,
          target,
          started: started.started
        });
        return res.status(202).json({ ok: true, status: started.status });
      }
      const result = await installMissingCoverTools({ target });
      notifyCoverToolsInstalled(result, onCoverToolsInstalled);
      logSystemEvent(result.ok ? 'info' : 'warn', 'settings', 'cover tools install', {
        actor: req.user.username,
        target,
        ok: Boolean(result.ok),
        installed: result.installed || [],
        message: result.message || ''
      });
      if (result.ok) {
        const msg = result.installed?.length
          ? tp('admin.sources.coverTools.flashInstalled', { tools: result.installed.join(', ') })
          : t('admin.sources.coverTools.flashAlreadyAvailable');
        return back(msg);
      }
      return back(result.message || t('admin.sources.coverTools.flashFailed'));
    } catch (error) {
      logSystemEvent('warn', 'settings', 'cover tools install failed', {
        actor: req.user.username,
        error: error.message
      });
      if (isJson) return res.status(500).json({ ok: false, error: translateKnownErrorMessage(error.message) });
      return back(translateKnownErrorMessage(error.message));
    }
  }));
}
