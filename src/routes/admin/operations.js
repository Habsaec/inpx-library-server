import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import express from 'express';
import { config } from '../../config.js';
import { runWithLocaleLang, resolveLocale, setDefaultLocale, t, tp, countLabel } from '../../i18n.js';
import { ApiErrorCode, apiFail } from '../../api-errors.js';
import { requireAdminWeb, requireAdminApi, clearSessionUserCache } from '../../middleware/auth.js';
import { clearPageDataCache } from '../../services/cache.js';
import {
  logSystemEvent, flushSystemEventsQueue, getRecentSystemEvents, retainRecentSystemEvents, clearSystemEventsTable
} from '../../services/system-events.js';
import {
  getUpdateState, isUpdateTimedOut, readUpdateLog, appendUpdateLog,
  beginUpdate, endUpdate, runUpdateFromZip
} from '../../services/self-update.js';
import { checkForUpdate, downloadUpdateAsset } from '../../services/update-check.js';
import { invalidateUiCustomizationCache } from '../../services/ui-customization.js';
import { migrateAppearanceSettings } from '../../services/theme-sets.js';
import { reloadRuntimeSettingsFromDb } from '../../services/runtime-settings.js';
import { restartScanScheduler } from '../../services/scheduler.js';
import { clearCardHtmlCache } from '../../templates/shared.js';
import { clearCoverThumbMemoryCache } from '../../services/cover.js';
import {
  invalidateSettingsCache, getSources, getSourceById,
  claimFtsRebuild, invalidateBooksFtsHealthCache, invalidateReadCache,
  getSetting, rebuildActiveBooksView
} from '../../db.js';
import {
  getIndexStatus, startBackgroundIndexing,
  requestIndexPause, requestIndexResume, requestIndexStop,
  rebuildTitleTokenDictionary, markLibraryDedupProjectionStale, clearWarmSearchBooksPages
} from '../../inpx.js';
import { invalidateAllRecommendations } from '../../services/recommendations.js';
import { refreshFlibustaSidecarForSource } from '../../flibusta-sidecar.js';
import { SYSTEM_EVENTS_RETAIN_COUNT } from '../../constants.js';
import { exportUsersBackup, importUsersBackup } from '../../services/user-backup.js';
import { writePortableBackup, importPortableBackupInWorker } from '../../services/portable-backup.js';
import {
  listPortableBackups, createPortableBackupNow, deletePortableBackup, resolvePortableBackupPath,
  getPortableBackupSchedule, savePortableBackupSchedule,
  hasBackupPassword, setBackupPassword, clearBackupPassword, getBackupEncryption
} from '../../services/portable-backup-store.js';
import { asyncHandler } from '../../utils/async-handler.js';

function readPortableAppVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(config.rootDir, 'package.json'), 'utf8')).version || '';
  } catch {
    return '';
  }
}

export function registerAdminOperationsRoutes(app, {
  operationsState,
  getOperationsSnapshot,
  clearBookDetailsCache,
  buildPublicSettingsExport,
  runRepairMetadata,
  gracefulExit,
  setSiteName = null,
  setAllowAnonymousDownload = null,
  broadcastSettingsChanged = null,
  broadcastPortableRestore = null
}) {
  app.get('/api/operations/portable-backup', requireAdminApi, async (req, res, next) => {
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const encryption = getBackupEncryption();
      res.setHeader('Content-Disposition', `attachment; filename="inpx-portable-backup-${stamp}.jsonl.gz${encryption ? '.enc' : ''}"`);
      res.type(encryption ? 'application/octet-stream' : 'application/gzip');
      res.setHeader('Content-Encoding', 'identity');
      const counts = await writePortableBackup(res, { appVersion: readPortableAppVersion(), encryption });
      logSystemEvent('info', 'operations', 'portable backup exported', { user: req.user.username, counts });
    } catch (error) {
      if (res.headersSent) { res.destroy(error); return; }
      next(error);
    }
  });

  app.get('/api/operations/portable-backups', requireAdminApi, asyncHandler(async (req, res) => {
    res.json({ ok: true, backups: await listPortableBackups(), schedule: getPortableBackupSchedule() });
  }));

  app.post('/api/operations/portable-backups', requireAdminApi, asyncHandler(async (req, res) => {
    try {
      const made = await createPortableBackupNow({ reason: 'manual', appVersion: readPortableAppVersion() });
      res.json({ ok: true, ...made });
    } catch (error) {
      if (error?.code === 'BACKUP_BUSY') return apiFail(res, 409, ApiErrorCode.CONFLICT, t('admin.portable.busy'));
      return apiFail(res, 500, ApiErrorCode.INTERNAL, error.message);
    }
  }));

  app.get('/api/operations/portable-backups/:name', requireAdminApi, (req, res) => {
    const full = resolvePortableBackupPath(req.params.name);
    if (!full || !fs.existsSync(full)) return apiFail(res, 404, ApiErrorCode.NOT_FOUND, t('admin.portable.invalid'));
    res.download(full, req.params.name);
  });

  app.delete('/api/operations/portable-backups/:name', requireAdminApi, asyncHandler(async (req, res) => {
    try {
      const ok = await deletePortableBackup(req.params.name);
      if (!ok) return apiFail(res, 404, ApiErrorCode.NOT_FOUND, t('admin.portable.invalid'));
      res.json({ ok: true });
    } catch {
      return apiFail(res, 404, ApiErrorCode.NOT_FOUND, t('admin.portable.invalid'));
    }
  }));

  app.post('/api/operations/portable-backup-password', requireAdminApi, (req, res) => {
    try {
      if (req.body?.clear) clearBackupPassword();
      else setBackupPassword(req.body?.password);
      logSystemEvent('info', 'operations', 'portable backup password changed', { user: req.user.username, cleared: Boolean(req.body?.clear) });
      res.json({ ok: true, hasPassword: hasBackupPassword() });
    } catch (error) {
      if (error?.code === 'BACKUP_PASSWORD_SHORT') return apiFail(res, 400, ApiErrorCode.VALIDATION, t('admin.portable.passwordShort'));
      return apiFail(res, 500, ApiErrorCode.INTERNAL, error.message);
    }
  });

  app.post('/api/operations/portable-backup-schedule', requireAdminApi, (req, res) => {
    savePortableBackupSchedule({ enabled: Boolean(req.body?.enabled), keep: req.body?.keep });
    res.json({ ok: true, schedule: getPortableBackupSchedule() });
  });

  let portableRestoreRunning = false;
  app.post('/api/operations/portable-restore', requireAdminApi, asyncHandler(async (req, res) => {
    if (portableRestoreRunning) return apiFail(res, 409, ApiErrorCode.CONFLICT, t('admin.portable.busy'));
    portableRestoreRunning = true;
    const tmpDir = path.join(config.dataDir, 'tmp');
    const tmpFile = path.join(tmpDir, `portable-restore-${Date.now()}.gz`);
    try {
      const flag = (name) => ['1', 'true', 'yes'].includes(String(req.query[name] || '').toLowerCase());
      const stored = req.query.file ? resolvePortableBackupPath(req.query.file) : null;
      if (req.query.file && (!stored || !fs.existsSync(stored))) {
        return apiFail(res, 404, ApiErrorCode.NOT_FOUND, t('admin.portable.invalid'));
      }
      if (!stored) {
        fs.mkdirSync(tmpDir, { recursive: true });
        const MAX_BYTES = 1024 * 1024 * 1024;
        let received = 0;
        req.on('data', (chunk) => {
          received += chunk.length;
          if (received > MAX_BYTES) req.destroy(new Error('too large'));
        });
        await pipeline(req, fs.createWriteStream(tmpFile));
      }
      const dryRun = flag('dryRun');
      const summary = await importPortableBackupInWorker(stored || tmpFile, {
        dryRun,
        replaceUsers: flag('replaceUsers'),
        password: String(req.get('x-backup-password') || ''),
        includeSettings: !('includeSettings' in req.query) || flag('includeSettings'),
        includeSources: !('includeSources' in req.query) || flag('includeSources')
      });
      if (!dryRun) {
        invalidateSettingsCache();
        reloadRuntimeSettingsFromDb();
        setSiteName?.(getSetting('site_name'));
        setAllowAnonymousDownload?.(getSetting('allow_anonymous_download') === '1');
        setDefaultLocale(getSetting('default_locale'));
        migrateAppearanceSettings();
        invalidateUiCustomizationCache();
        /* excluded_languages/genres/show_deleted_books and excluded_filters are derived
           state for active_books; the worker wrote settings, so rebuild the view + projection
           in this process (it also clears/repopulates excluded_filters). */
        await rebuildActiveBooksView();
        clearWarmSearchBooksPages();
        clearPageDataCache();
        clearBookDetailsCache?.();
        clearCardHtmlCache();
        clearCoverThumbMemoryCache();
        /* The restore runs in a worker with its own module state: the main process's
           username-keyed caches would otherwise keep serving the pre-restore read list,
           session rows, recommendations and following/facet memos. */
        invalidateReadCache();
        clearSessionUserCache();
        invalidateAllRecommendations();
        markLibraryDedupProjectionStale();
        restartScanScheduler();
        try { (broadcastPortableRestore || broadcastSettingsChanged)?.(); } catch { /* other workers refresh on next message */ }
        logSystemEvent('info', 'operations', 'portable backup restored', { user: req.user.username, ...summary, header: undefined });
      }
      res.json({ ok: true, ...summary });
    } catch (error) {
      if (error?.code === 'INVALID_BACKUP') {
        return apiFail(res, 400, ApiErrorCode.VALIDATION, t('admin.portable.invalid'));
      }
      if (error?.code === 'BACKUP_PASSWORD') {
        return apiFail(res, 400, ApiErrorCode.VALIDATION, t('admin.portable.badPassword'));
      }
      logSystemEvent('error', 'operations', 'portable restore failed', { user: req.user?.username, error: error.message });
      return apiFail(res, 500, ApiErrorCode.INTERNAL, error.message);
    } finally {
      portableRestoreRunning = false;
      fs.promises.unlink(tmpFile).catch(() => {});
    }
  }));

  app.get('/api/operations/users-export', requireAdminApi, (req, res) => {
    const payload = exportUsersBackup();
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    logSystemEvent('info', 'operations', 'users export', {
      user: req.user.username,
      count: payload.users.length
    });
    res.setHeader('Content-Disposition', `attachment; filename="inpx-users-${stamp}.json"`);
    res.type('application/json; charset=utf-8');
    res.send(`${JSON.stringify(payload, null, 2)}\n`);
  });

  app.post('/api/operations/users-import', requireAdminApi, (req, res) => {
    try {
      const summary = importUsersBackup(req.body);
      logSystemEvent('info', 'operations', 'users import', {
        user: req.user.username,
        created: summary.created,
        skipped: summary.skipped,
        favorites: summary.favorites,
        invalid: summary.invalid
      });
      res.json({ ok: true, ...summary });
    } catch (error) {
      if (error?.code === 'INVALID_BACKUP') {
        return apiFail(res, 400, ApiErrorCode.VALIDATION, t('admin.update.importUsersInvalid'));
      }
      throw error;
    }
  });

  app.get('/api/operations/settings-export', requireAdminApi, (req, res) => {
    const payload = buildPublicSettingsExport();
    const wantDownload = ['1', 'true', 'yes'].includes(String(req.query.download || '').toLowerCase());
    logSystemEvent('info', 'operations', 'settings export', { user: req.user.username, download: wantDownload });
    if (wantDownload) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      res.setHeader('Content-Disposition', `attachment; filename="inpx-library-settings-${stamp}.json"`);
      res.type('application/json; charset=utf-8');
      return res.send(`${JSON.stringify(payload, null, 2)}\n`);
    }
    res.json(payload);
  });

  app.post('/api/operations/reindex', requireAdminApi, (req, res) => {
    const mode = String(req.body?.mode || req.query?.mode || 'incremental');
    const force = mode === 'full';
    if (operationsState.sourceDeleteRunning) {
      return apiFail(res, 409, ApiErrorCode.CONFLICT, t('admin.sources.deleteInProgress'));
    }
    if (operationsState.dupCleanRunning) {
      return apiFail(res, 409, ApiErrorCode.CONFLICT, t('admin.duplicates.autoCleanInProgress'));
    }
    if (operationsState.sidecarRunning) {
      return apiFail(res, 409, ApiErrorCode.CONFLICT, 'Sidecar rebuild is in progress');
    }
    operationsState.lastReindexRequestedAt = new Date().toISOString();
    clearPageDataCache();
    const started = startBackgroundIndexing(force, !force);
    if (!started) {
      return apiFail(res, 409, ApiErrorCode.CONFLICT, t('admin.reindexAlreadyRunning'));
    }
    operationsState.reindexRunning = true;
    logSystemEvent('info', 'operations', `reindex requested (${mode})`, { mode, requestedAt: operationsState.lastReindexRequestedAt, user: req.user.username });
    res.json({ ok: true, started: true, mode, requestedAt: operationsState.lastReindexRequestedAt });
  });

  app.post('/api/operations/reindex-pause', requireAdminApi, (req, res) => {
    const ok = requestIndexPause();
    if (!ok) {
      return res.json({ ok: true, paused: false, skipped: true, reason: 'index_not_active', indexStatus: getIndexStatus() });
    }
    logSystemEvent('info', 'operations', 'reindex pause requested', { user: req.user.username });
    res.json({ ok: true, paused: true, indexStatus: getIndexStatus() });
  });

  app.post('/api/operations/reindex-resume', requireAdminApi, (req, res) => {
    const ok = requestIndexResume();
    if (!ok) {
      return res.json({ ok: true, paused: false, skipped: true, reason: 'index_not_active', indexStatus: getIndexStatus() });
    }
    logSystemEvent('info', 'operations', 'reindex resume requested', { user: req.user.username });
    res.json({ ok: true, paused: false, indexStatus: getIndexStatus() });
  });

  app.post('/api/operations/reindex-stop', requireAdminApi, (req, res) => {
    const ok = requestIndexStop();
    if (!ok) {
      return res.json({ ok: true, stopping: false, skipped: true, reason: 'index_not_active', indexStatus: getIndexStatus() });
    }
    logSystemEvent('warn', 'operations', 'reindex stop requested', { user: req.user.username });
    res.json({ ok: true, stopping: true, indexStatus: getIndexStatus() });
  });

  app.post('/api/operations/reindex-toggle-pause', requireAdminApi, (req, res) => {
    const status = getIndexStatus();
    if (!status.active) {
      return res.json({ ok: true, paused: false, skipped: true, reason: 'index_not_active', indexStatus: status });
    }
    const shouldResume = Boolean(status.pauseRequested || status.paused);
    const ok = shouldResume ? requestIndexResume() : requestIndexPause();
    if (!ok) {
      return res.json({ ok: true, paused: false, skipped: true, reason: 'index_not_active', indexStatus: getIndexStatus() });
    }
    logSystemEvent('info', 'operations', shouldResume ? 'reindex resume requested' : 'reindex pause requested', { user: req.user.username });
    return res.json({ ok: true, paused: !shouldResume, indexStatus: getIndexStatus() });
  });

  app.post('/api/operations/sidecar-rebuild', requireAdminApi, (req, res) => {
    if (operationsState.sidecarRunning) {
      return apiFail(res, 409, ApiErrorCode.CONFLICT, 'Sidecar rebuild already running');
    }
    if (operationsState.sourceDeleteRunning) {
      return apiFail(res, 409, ApiErrorCode.CONFLICT, t('admin.sources.deleteInProgress'));
    }
    if (operationsState.dupCleanRunning) {
      return apiFail(res, 409, ApiErrorCode.CONFLICT, t('admin.duplicates.autoCleanInProgress'));
    }
    if (getIndexStatus().active) {
      return apiFail(res, 409, ApiErrorCode.CONFLICT, 'Operation is blocked during indexing');
    }
    const sourceIdRaw = req.body?.sourceId;
    const sourceId = sourceIdRaw == null || String(sourceIdRaw).trim() === '' ? null : Number(sourceIdRaw);
    if (sourceIdRaw != null && String(sourceIdRaw).trim() !== '' && (!Number.isFinite(sourceId) || sourceId <= 0)) {
      return apiFail(res, 400, ApiErrorCode.VALIDATION, 'sourceId must be a positive number');
    }
    const sources = sourceId
      ? [getSourceById(sourceId)].filter(Boolean)
      : getSources().filter((s) => s.enabled);
    if (!sources.length) {
      return apiFail(res, 404, ApiErrorCode.NOT_FOUND, 'No sources found');
    }
    operationsState.sidecarRunning = true;
    operationsState.lastSidecarRequestedAt = new Date().toISOString();
    logSystemEvent('info', 'operations', 'sidecar rebuild requested', {
      user: req.user.username, sourceId: sourceId || null, count: sources.length
    });
    res.json({
      ok: true, started: true, requestedAt: operationsState.lastSidecarRequestedAt,
      sources: sources.map((s) => ({ id: s.id, name: s.name, type: s.type }))
    });
    (async () => {
      const failures = [];
      try {
        for (const source of sources) {
          const root = source.type === 'inpx' || source.type === 'metabib'
            ? path.dirname(path.resolve(String(source.path || '')))
            : path.resolve(String(source.path || ''));
          try {
            await refreshFlibustaSidecarForSource(source.id, root, { rebuildAuxiliary: true });
          } catch (error) {
            failures.push({ id: source.id, name: source.name, error: error.message });
          }
        }
      } catch (error) {
        logSystemEvent('error', 'operations', 'sidecar rebuild failed', { error: error.message });
      } finally {
        operationsState.sidecarRunning = false;
        if (failures.length) {
          logSystemEvent('error', 'operations', 'sidecar rebuild completed with errors', { failures });
        } else {
          logSystemEvent('info', 'operations', 'sidecar rebuild completed', { count: sources.length });
        }
      }
    })().catch((error) => {
      operationsState.sidecarRunning = false;
      console.error('[admin] sidecar rebuild unhandled:', error);
    });
  });

  app.post('/api/operations/repair', requireAdminApi, (req, res) => {
    const started = runRepairMetadata();
    res.json({ ok: started, started, operations: getOperationsSnapshot() });
  });

  app.post('/api/operations/fts-rebuild', requireAdminApi, (req, res) => {
    const indexStatus = getIndexStatus();
    if (operationsState.ftsRebuildRunning) {
      return res.status(409).json({
        ok: false,
        started: false,
        error: t('admin.ftsRebuildBusy'),
        operations: getOperationsSnapshot()
      });
    }
    if (operationsState.reindexRunning || indexStatus.active) {
      return res.status(409).json({
        ok: false,
        started: false,
        error: t('admin.ftsRebuildBlocked'),
        operations: getOperationsSnapshot()
      });
    }

    const lock = claimFtsRebuild();
    if (!lock) {
      return res.status(409).json({ ok: false, started: false, error: t('admin.ftsRebuildBusy'), operations: getOperationsSnapshot() });
    }
    operationsState.ftsRebuildRunning = true;
    operationsState.lastFtsRebuildRequestedAt = new Date().toISOString();
    setImmediate(async () => {
      const t0 = Date.now();
      try {
        await lock.run();
        await lock.finish();
        invalidateBooksFtsHealthCache();
        try {
          rebuildTitleTokenDictionary({ force: true });
        } catch (dictErr) {
          console.warn('[ops] title token dictionary rebuild failed:', dictErr.message);
        }
        const seconds = Math.round((Date.now() - t0) / 1000);
        console.log(`[ops] FTS rebuild completed (${seconds} s)`);
        logSystemEvent('info', 'operations', 'FTS rebuild completed', { seconds });
      } catch (err) {
        console.error('[ops] FTS rebuild failed:', err.message);
        logSystemEvent('error', 'operations', 'FTS rebuild failed', { error: err.message });
      } finally {
        operationsState.ftsRebuildRunning = false;
        await lock.releaseAsync();
        invalidateBooksFtsHealthCache();
      }
    });
    invalidateBooksFtsHealthCache();
    logSystemEvent('info', 'operations', 'FTS rebuild requested', {
      user: req.user.username,
      requestedAt: operationsState.lastFtsRebuildRequestedAt
    });
    res.json({ ok: true, started: true, operations: getOperationsSnapshot() });
  });

  app.post('/api/operations/cache-clear', requireAdminApi, (req, res) => {
    const deleted = clearBookDetailsCache();
    logSystemEvent('info', 'operations', 'book details cache cleared', { user: req.user.username, deleted });
    res.json({ ok: true, deleted, operations: getOperationsSnapshot() });
  });

  app.post('/api/operations/restart', requireAdminApi, (req, res) => {
    logSystemEvent('info', 'operations', 'server restart requested', { user: req.user.username });
    res.json({ ok: true, message: t('admin.operations.restarting') });
    setTimeout(() => {
      if (!process.env.INVOCATION_ID) {
        const child = spawn(process.execPath, [path.join(config.rootDir, 'scripts', 'server-control.js'), 'restart'], {
          cwd: config.rootDir, detached: true, stdio: 'ignore'
        });
        child.unref();
        gracefulExit();
      } else {
        gracefulExit(1);
      }
    }, 500);
  });

  app.get('/api/operations/update-log', requireAdminApi, (req, res) => {
    try {
      res.json({ ok: true, log: readUpdateLog(), running: getUpdateState().running });
    } catch (error) {
      res.json({
        ok: false, code: ApiErrorCode.UPDATE_LOG_READ_ERROR,
        log: '', running: getUpdateState().running, error: error.message
      });
    }
  });

  const makeUpdateLogLine = (locale) => (key, params = {}) => {
    runWithLocaleLang(locale, () => {
      const fullKey = `update.log.${key}`;
      const line = Object.keys(params).length
        ? tp(fullKey, { ...params, unit: t('common.unitMB') })
        : t(fullKey);
      appendUpdateLog(line);
    });
  };

  const updateScheduleRestart = () => {
    if (!process.env.INVOCATION_ID) {
      const child = spawn(process.execPath, [path.join(config.rootDir, 'scripts', 'server-control.js'), 'restart'], {
        cwd: config.rootDir, detached: true, stdio: 'ignore'
      });
      child.unref();
      gracefulExit();
    } else {
      gracefulExit(1);
    }
  };

  app.post('/api/operations/update', requireAdminApi, express.raw({ type: '*/*', limit: '200mb' }), (req, res) => {
    const logLine = makeUpdateLogLine(resolveLocale(req));

    const prev = getUpdateState();
    const wasTimedOut = prev.running && isUpdateTimedOut();
    if (!beginUpdate()) {
      return apiFail(res, 409, ApiErrorCode.UPDATE_RUNNING, t('admin.update.running'));
    }
    if (wasTimedOut) logLine('timeoutReset');
    const zipBuffer = req.body;
    if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length < 100) {
      endUpdate();
      return apiFail(res, 400, ApiErrorCode.UPDATE_BAD_ARCHIVE, t('admin.update.badArchive'));
    }
    logSystemEvent('info', 'operations', 'update started', { user: req.user.username, size: zipBuffer.length });
    res.json({ ok: true, message: t('admin.update.started') });

    void runUpdateFromZip(zipBuffer, {
      log: logLine,
      sysLog: (msg, meta = {}) => logSystemEvent('info', 'operations', msg, { ...meta, user: req.user.username }),
      sysLogError: (msg, meta = {}) => logSystemEvent('error', 'operations', msg, { ...meta, user: req.user.username }),
      username: req.user.username,
      scheduleRestart: updateScheduleRestart
    });
  });

  app.get('/api/operations/update-check', requireAdminApi, asyncHandler(async (req, res) => {
    try {
      const result = await checkForUpdate({ force: req.query.force === '1' });
      res.json({ ok: true, ...result });
    } catch (error) {
      apiFail(res, 502, ApiErrorCode.UPDATE_CHECK_FAILED, `${t('admin.update.checkFail')}: ${error.message}`);
    }
  }));

  app.post('/api/operations/update-apply', requireAdminApi, asyncHandler(async (req, res) => {
    let check;
    try {
      check = await checkForUpdate({ force: true });
    } catch (error) {
      return apiFail(res, 502, ApiErrorCode.UPDATE_CHECK_FAILED, `${t('admin.update.checkFail')}: ${error.message}`);
    }
    if (!check.updateAvailable || !check.assetUrl) {
      return apiFail(res, 409, ApiErrorCode.UPDATE_CHECK_FAILED, t('admin.update.noUpdate'));
    }
    const prev = getUpdateState();
    const wasTimedOut = prev.running && isUpdateTimedOut();
    if (!beginUpdate()) {
      return apiFail(res, 409, ApiErrorCode.UPDATE_RUNNING, t('admin.update.running'));
    }
    const logLine = makeUpdateLogLine(resolveLocale(req));
    if (wasTimedOut) logLine('timeoutReset');
    const username = req.user.username;
    logSystemEvent('info', 'operations', 'update-apply started', { user: username, version: check.latestVersion });
    res.json({ ok: true, message: t('admin.update.started'), version: check.latestVersion });

    setImmediate(async () => {
      let zipBuffer;
      try {
        logLine('downloadStart', { name: check.assetName });
        zipBuffer = await downloadUpdateAsset(check.assetUrl);
        logLine('downloadDone', { size: (zipBuffer.length / 1024 / 1024).toFixed(1) });
      } catch (error) {
        logLine('downloadFail', { message: error.message });
        appendUpdateLog('[update:done] error');
        logSystemEvent('error', 'operations', 'update download failed', { user: username, error: error.message });
        endUpdate();
        return;
      }
      void runUpdateFromZip(zipBuffer, {
        log: logLine,
        sysLog: (msg, meta = {}) => logSystemEvent('info', 'operations', msg, { ...meta, user: username }),
        sysLogError: (msg, meta = {}) => logSystemEvent('error', 'operations', msg, { ...meta, user: username }),
        username,
        scheduleRestart: updateScheduleRestart
      });
    });
  }));

  app.post('/api/operations/events-retain', requireAdminApi, asyncHandler(async (req, res) => {
    await flushSystemEventsQueue();
    if (res.destroyed) return;
    const deleted = retainRecentSystemEvents(SYSTEM_EVENTS_RETAIN_COUNT);
    logSystemEvent('info', 'operations', 'system events retained', { user: req.user.username, deleted, kept: SYSTEM_EVENTS_RETAIN_COUNT });
    await flushSystemEventsQueue();
    res.json({ ok: true, deleted, kept: SYSTEM_EVENTS_RETAIN_COUNT, operations: getOperationsSnapshot(), events: getRecentSystemEvents() });
  }));

  app.post('/admin/events/clear', requireAdminWeb, asyncHandler(async (req, res) => {
    await flushSystemEventsQueue();
    if (res.destroyed) return;
    try {
      const deleted = clearSystemEventsTable();
      logSystemEvent('info', 'operations', 'system events cleared', { user: req.user.username, deleted });
      res.redirect('/admin/events?flash=' + encodeURIComponent(`${t('admin.events.clearedFlash')} ${countLabel('record', deleted)}.`));
    } catch (error) {
      res.redirect('/admin/events?flash=' + encodeURIComponent(error.message));
    }
  }));
}
