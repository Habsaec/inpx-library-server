import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  precompressedStatic,
  warmPrecompressedStatic,
  createPrecompressedI18nHandler,
  createCachedManifestHandler,
  createDynamicBrotliMiddleware
} from './services/static-precompress.js';
import { reloadRuntimeSettingsFromDb } from './services/runtime-settings.js';
import { isServerBusyError, refreshMediaLimits } from './services/heavy-task-limiter.js';
import { isBookFileMissingError } from './fb2.js';
import { STATIC_ASSET_VERSION } from './templates/shared.js';
import { getClientI18nScript } from './i18n.js';
import express from 'express';
import cookieParser from 'cookie-parser';
import { themeSetPreviewMiddleware, migrateAppearanceSettings } from './services/theme-sets.js';
import compression from 'compression';

import { config } from './config.js';
import { runWithLocale, t, setDefaultLocale } from './i18n.js';
import { ApiErrorCode, apiFail } from './api-errors.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerBrowseApiRoutes } from './routes/browse-api.js';
import { attachCoverTonesToBody } from './services/cover-tones.js';
import { registerProfileApiRoutes } from './routes/profile-api.js';
import { registerOpdsRoutes } from './routes/opds.js';
import { registerOpdsV2Routes } from './routes/opds-v2.js';
import { scheduleRecommendationPrewarm, invalidateAllRecommendations, invalidateRecommendationsCache } from './services/recommendations.js';
import { registerKosyncRoutes } from './routes/kosync.js';
import { clearKosyncXmlCache } from './services/kosync-position-bridge.js';
import { registerSmartShelfRoutes } from './routes/smart-shelves.js';
import { registerCollectionRoutes } from './routes/collections.js';
import { initCollections, scheduleCollectionsMatch } from './collections.js';
import { registerAuthRoutes } from './routes/auth-routes.js';
import { registerOidcRoutes } from './routes/oidc.js';
import { registerDownloadRoutes } from './routes/download.js';
import { registerReaderRoutes } from './routes/reader.js';
import { registerUserApiRoutes } from './routes/user-api.js';
import { registerNotesRoutes } from './routes/notes.js';
import { registerFantlabRoutes } from './routes/fantlab.js';
import { registerLitresRoutes } from './routes/litres.js';
import { setDisabledDownloadFormats } from './download-formats.js';
import { setDownloadFilenameStyle } from './download-filename.js';
import { setFb2WebpMode } from './fb2-webp-images.js';
import { registerAdminRoutes } from './routes/admin.js';
import { registerLiveLogsRoutes } from './routes/live-logs.js';
import { registerLibraryRoutes, detailsCache, getDetailsFull, bookFlibustaSidecarEffective } from './routes/library.js';
import { registerLiteRoutes } from './routes/lite.js';
// --- Extracted modules ---
import { securityHeaders } from './middleware/security-headers.js';
import { registerExtendedTimeouts } from './middleware/extended-timeout.js';
import { browseLimiter } from './middleware/rate-limiter-browse.js';
import { bookRefUrlRewrite } from './middleware/book-ref-rewrite.js';
import { sendClientRequestError } from './middleware/request-errors.js';
import { drainAsyncStdout } from './utils/async-stdout.js';
import { drainAsyncLogs } from './utils/async-log-append.js';
import {
  attachSessionUser, csrfGuard,
  requireAdminWeb, invalidateSessionUserCache, invalidateDeviceMetaKey
} from './middleware/auth.js';

import {
  isRateLimited, registerFailedLogin, clearLoginAttempts,
  getClientKey, pruneExpiredEntries as pruneLoginAttempts
} from './services/rate-limiter.js';
import { getOnlineUserCount, pruneOfflineUsers } from './services/online-tracker.js';
import {
  createSharedLockSet,
  createSharedOperationsState,
  releaseSharedOperationsState
} from './services/cluster-shared-state.js';
import {
  broadcastWorkerMessage,
  createSettingsBroadcastScheduler,
  installClusterIpcListener
} from './services/cluster-ipc.js';
import { setBackgroundPressure, runBackgroundTask } from './services/background-tasks.js';
import { startLoopMonitor, createPerfMetricsMiddleware, getPerfSnapshot, recentSlowRequests, hasActiveRequests, hadRecentClientTraffic, hadRecentCacheActivity } from './services/perf-metrics.js';
import { retireIdleReaders } from './services/query-pool.js';
import { trimIdlePages, adjustPageCacheBudget, getCachedPageDataAsync, getCachedPageData, clearPageDataCache, invalidateUserPageCaches } from './services/cache.js';
import { cacheRegistry } from './services/cache-registry.js';
import { getPublicUiSettingsJson, invalidateUiCustomizationCache, serveUiAsset, bundledAssetUrl } from './services/ui-customization.js';
import { versionManifestIcons } from './services/pwa-manifest.js';
import { logSystemEvent } from './services/system-events.js';
import { releasePreviousIndexOwner } from './inpx-index-control.js';
import { drainDbWriteQueue } from './services/db-write-queue.js';

import { isRunningInDocker } from './services/self-update.js';
import { releaseIdleSqliteMemory } from './services/working-set.js';
import { resourceSnapshot, startResourceSampling } from './services/resource-pressure.js';
import { backgroundChildren, stopBackgroundProcesses } from './services/background-process.js';
import { mirrorIndexingLogsToDataFile } from './services/file-log.js';
import { installRuntimeLogCapture } from './services/runtime-logs.js';
import {
  getSystemMemoryLimitMB,
  sampleProcessCpuPercent,
  sampleEventLoopLag,
  getDiskUsageForPath,
  startEventLoopStallDetector
} from './services/server-metrics.js';
import {
  isPostIndexMaintenanceRunning,
  waitForPostIndexMaintenance,
  cancelPostIndexMaintenance,
  isBackfillEnabled,
  schedulePostIndexMaintenance,
  mergeSeriesQualifiersAfterIndex,
  schedulePeriodicWalCheckpoint,
  runSeriesQualifierMergeDetached
} from './services/post-index-maintenance.js';
import { startScanScheduler, restartScanScheduler } from './services/scheduler.js';
import { isPortableBackupRunning, startPortableBackupSchedule } from './services/portable-backup-store.js';
import { startFolderWatcher } from './services/folder-watcher.js';
import { startTelegramBot, stopTelegramBot, restartTelegramBot, isTelegramBotRunning, shouldRunTelegramBotInThisProcess, registerTelegramBotRoutes, announceNewBooksInTelegram, testAnnounceNewBooksInTelegram, syncTelegramBotProfilePhoto } from './services/telegram-bot.js';
import {
  STATS_CACHE_TTL_MS, HOME_SECTIONS_CACHE_TTL_MS
} from './constants.js';
import { clearArchiveReadCaches, trimIdleArchiveListings } from './archives.js';
import { clearEnabledContentLangCache } from './user-content-langs.js';
import { db, getUserByUsername, hasAdminUser, initDb, ensureSchemaIndexes, getSmtpSettings, getUserStats, getSetting, isGuestReadingEnabled, setSetting, invalidateSettingsCache, invalidateReadCache, setSettingsChangedNotifier, getSources, decryptValue, getMeta, setMeta, rebuildActiveBooksView, refreshCatalogBookCounts, countSuppressedBooks, countIndexedDeletedBooks, getDbBreakdown, isDbBreakdownFresh, storeDbBreakdownFromStatRows, markDbBreakdownUnsupported, getBooksFtsStatus, tryIdleWalTruncate, getLibraryStatsSnapshot, catalogLangCountsReady, isBackgroundMaintenanceBusy } from './db.js';
import { runDbMaintenance, scheduleStartupIntegrityCheck, stopDbMaintenance, shouldRunDbMaintenanceInThisProcess, shouldRefreshDbBreakdown } from './services/db-maintenance.js';
import {
  backfillCatalogSearchFields,
  refreshGenreSearchNames,
  isIndexActive,
  ensureLanguageTotals,
  prewarmBrowseTotals,
  getConfiguredInpxFile,
  getLibraryRoot,
  getIndexStatus,
  getLibrarySections,
  getStats,
  setConfiguredInpxFile,
  startBackgroundIndexing,
  resumeInterruptedIndex,
  markLibraryDedupProjectionStale,
  clearWarmSearchBooksPages,
  onIndexComplete
} from './inpx.js';

import {
  renderAdminEvents,
  renderAdminDuplicates,
  renderAdminContent,
  renderAdminUsers,
  renderBook,
  renderFavorites,
  renderBrowsePage,
  renderCatalog,
  renderSearchOverview,
  renderFacetBooks,
  renderAuthorFacetPage,
  renderAuthorOutsideSeriesPage,
  renderHome,
  renderLibraryView,
  renderOperations,
  renderShelves,
  renderShelfDetail,
  renderMyLibrary,
  renderReaderBookmarksPage,
  renderReaderNotesPage,
  renderAdminSmtp,
  renderAdminTelegram,
  renderAdminUpdate,
  renderAdminSources,
  renderAdminAppearance,
  renderAdminAppearanceTheme,
  renderAdminHelp,
  renderReader,
  renderMaintenance,
  setSiteName,
  setAllowAnonymousDownload
} from './templates.js';

mirrorIndexingLogsToDataFile();
installRuntimeLogCapture();

const app = express();
app.set('trust proxy', config.trustProxy);
// Сбор пер-роутовых таймингов (count/avg/p95/max) — для диагностики медленных страниц.
// Монтируем максимально рано, чтобы учитывать полное время обработки запроса.
app.use(createPerfMetricsMiddleware());
app.use((_req, res, next) => {
  res.set('X-Robots-Tag', 'noindex, nofollow');
  next();
});

/* `?v=<STATIC_ASSET_VERSION>` is a content hash (templates/shared.js), so those URLs can be
   cached for a year; files without it (foliate modules, position-sync.js) keep revalidating. */
const ONE_YEAR_IMMUTABLE = 'public, max-age=31536000, immutable';
function isContentHashedAsset(req) {
  return String(req?.query?.v || '') === STATIC_ASSET_VERSION;
}

/* Public static assets are mounted BEFORE securityHeaders (CSP nonce + ALS), body parsers,
   cookieParser, session/device auth, CSRF, and rate limiting. Every static response keeps
   `X-Content-Type-Options: nosniff`. `/custom/ui/:asset` stays below `themeSetPreviewMiddleware`. */
app.get('/i18n/:locale.js', createPrecompressedI18nHandler({
  getClientI18nScript,
  oneYearImmutable: ONE_YEAR_IMMUTABLE
}));
app.get('/manifest.webmanifest', createCachedManifestHandler({
  publicDir: config.publicDir,
  versionManifestIcons,
  bundledAssetUrl
}));
app.use(precompressedStatic({
  publicDir: config.publicDir,
  cacheControl: (req) => (isContentHashedAsset(req) ? ONE_YEAR_IMMUTABLE : 'no-cache')
}));
warmPrecompressedStatic(config.publicDir);
app.use(express.static(config.publicDir, {
  maxAge: '365d',
  immutable: true,
  etag: false,
  lastModified: true,
  index: false,
  redirect: false,
  setHeaders: (res, filePath) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (filePath.toLowerCase().endsWith('sw.js')) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      return;
    }
    if (isContentHashedAsset(res.req)) return;
    // JS/CSS-модули (reader.js, position-sync.js, foliate/*.js …) импортируются по
    // относительным путям БЕЗ кэш-бастера `?v=`. С `immutable, max-age=365d` браузер
    // держал бы устаревшие копии год — после обновления foliate/position-sync читалка
    // ломалась бы (старый progress.js без EqualSectionProgress, старые подписи глав).
    // Отдаём их с `no-cache` → браузер ревалидирует (обычно дешёвый 304 по Last-Modified).
    if (filePath.endsWith('.js') || filePath.endsWith('.css')) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  }
}));

// Route-level extended timeouts for long-running streaming/download/batch/OPDS routes.
// Mounted before security/parsers/auth and route registration so Express runs them before handlers.
registerExtendedTimeouts(app);

app.use(securityHeaders);
const serverStartedAt = new Date();
let lastKnownIndexActive = false;
let lastIndexProgressLog = 0;
/** Редкие system-events о ходе индексации (для Live logs / «События»), без спама каждые 12 с. */
let lastKeyIndexProgressEvent = 0;

const operationsState = createSharedOperationsState({
  reindexRunning: false,
  repairRunning: false,
  ftsRebuildRunning: false,
  sidecarRunning: false,
  sourceDeleteRunning: false,
  dupCleanRunning: false,
  dupCleanProgress: null,
  lastReindexRequestedAt: null,
  lastFtsRebuildRequestedAt: null,
  lastSidecarRequestedAt: null,
  lastSourceDeleteRequestedAt: null,
  lastRestartRequestedAt: null,
  lastStopRequestedAt: null
});
const batchEmailLocks = createSharedLockSet('lock:batch-email', { ttlMs: 5 * 60 * 1000 });

startEventLoopStallDetector({ getIndexStatus, recentSlowRequests });

export function gracefulExit(code = 0) {
  // Allow time for streaming responses, database checkpoints, and background jobs to complete
  const SHUTDOWN_TIMEOUT_MS = Number(process.env.SHUTDOWN_TIMEOUT_MS) || 8000;
  // Cancel pending maintenance timers to avoid DB ops after close
  cancelPostIndexMaintenance();
  stopTelegramBot();
  releaseSharedOperationsState(operationsState);
  batchEmailLocks.clear();
  const server = app.get('httpServer');
  const closeDb = () => {
    stopDbMaintenance();
    stopBackgroundProcesses();
    try { tryIdleWalTruncate(); } catch { /* ignore */ }
    try { db.close(); } catch {}
  };
  let closing = false;
  const deadline = setTimeout(() => {
    if (!closing) closeDb();
    process.exit(code);
  }, SHUTDOWN_TIMEOUT_MS);
  const finish = () => {
    if (closing) return;
    closing = true;
    const queueTimeoutMs = Math.min(3000, Math.max(500, Math.floor(SHUTDOWN_TIMEOUT_MS / 2)));
    drainDbWriteQueue(queueTimeoutMs)
      .catch(() => {})
      .finally(() => {
        closeDb();
        Promise.all([drainAsyncStdout(), drainAsyncLogs()]).then(() => {
          clearTimeout(deadline);
          process.exit(code);
        });
      });
  };
  if (server) server.close(finish);
  else finish();
}

// --- Graceful shutdown on SIGTERM/SIGINT ---
let shuttingDown = false;

export { isPostIndexMaintenanceRunning, waitForPostIndexMaintenance };
function handleShutdownSignal(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n[shutdown] Received ${signal}, shutting down gracefully…`);
  logSystemEvent('info', 'server', `server stopped (${signal})`);
  gracefulExit(0);
}
process.on('SIGTERM', () => handleShutdownSignal('SIGTERM'));
process.on('SIGINT', () => handleShutdownSignal('SIGINT'));

function getCachedStats() {
  return getCachedPageData('shared:stats', () => getStats(), STATS_CACHE_TTL_MS);
}

let bootSchemaIndexesReady = Promise.resolve();

// A gap between successive requests on one page is not an idle period.
setBackgroundPressure(() => hasActiveRequests() || hadRecentClientTraffic(750) ||
  isIndexActive() || isBackgroundMaintenanceBusy() || isPortableBackupRunning());

function warmSharedPageCaches() {
  if (isIndexActive()) {
    return;
  }
  // Heavy COUNT(*) / home pool queries — never run inside the listen callback.
  // Stagger so the first HTTP requests are not stuck behind a multi-second freeze.
  const warm = (fn, label) => {
    try {
      fn();
    } catch (error) {
      console.error(`Failed to warm ${label} cache`, error);
    }
  };
  const statsTimer = setTimeout(() => {
    (async () => {
      if (!shouldRunDbMaintenanceInThisProcess()) {
        if (getLibraryStatsSnapshot()) warm(() => getCachedStats(), 'stats');
        return;
      }
      try {
        await runBackgroundTask('stats', () => runDbMaintenance('stats'));
        warm(() => getCachedStats(), 'stats');
      } catch (error) {
        console.error('Failed to warm stats cache', error);
      }
    })();
  }, 1_500);
  const sectionsTimer = setTimeout(
    () => {
      /* On a first boot after a schema-index addition the worker may still be building the full
         created_at ordering index. Warming before it exists would fall back to sorting the whole
         catalog (especially with show_deleted_books=1). */
      const warmSections = () => runBackgroundTask('home-sections', () =>
        getCachedPageDataAsync('home:sections:langs:', () => getLibrarySections({ background: true }), HOME_SECTIONS_CACHE_TTL_MS)
      ).catch(error => console.warn('[home] Failed to warm sections:', error.message));
      bootSchemaIndexesReady.then(warmSections, warmSections);
    },
    2_500
  );
  if (typeof statsTimer.unref === 'function') statsTimer.unref();
  if (typeof sectionsTimer.unref === 'function') sectionsTimer.unref();
}

/** Периодический прогрев shared-кэшей — stats и sections всегда актуальны для первого запроса. */
function schedulePeriodicCacheWarm() {
  const delayMs = 5 * 60 * 1000; // 5 минут — гарантирует прогрев до истечения stats (10 мин)
  const t = setTimeout(() => {
    // Do not restart SQLite workers every five minutes in an idle library.
    if (hadRecentCacheActivity(90_000)) warmSharedPageCaches();
    schedulePeriodicCacheWarm();
  }, delayMs);
  if (typeof t.unref === 'function') t.unref();
}

// Session, CSRF, auth middleware — imported from src/middleware/auth.js and src/services/session.js

function baseUrl(req) {
  return `${req.protocol}://${req.get('host')}`;
}

function clearBookDetailsCache() {
  const deleted = db.prepare('DELETE FROM book_details_cache').run().changes;
  detailsCache.clear();
  clearPageDataCache();
  return deleted;
}

function getServiceValidation() {
  const enabled = getSources().filter(source => source.enabled);
  const needsInpx = !enabled.length || enabled.some(source => source.type === 'inpx');
  const inpxFile = needsInpx ? getConfiguredInpxFile() : '';
  const checks = {
    libraryRootExists: needsInpx ? fs.existsSync(getLibraryRoot()) : enabled.some(source => fs.existsSync(source.path)),
    inpxFileExists: fs.existsSync(inpxFile),
    dbExists: fs.existsSync(config.dbPath),
    adminUserExists: hasAdminUser(),
    sessionSecretConfigured: Boolean(String(config.sessionSecret || '').trim()),
    sessionMaxAgeValid: Number(config.sessionMaxAgeMs) > 0,
    loginRateLimitValid: Number(config.loginWindowMs) > 0 && Number(config.loginMaxAttempts) > 0
  };
  return {
    ok: Object.entries(checks).every(([key, valid]) => valid || (key === 'inpxFileExists' && !needsInpx)),
    checks
  };
}

let _cachedPackageVersion = null;
function readPackageVersion() {
  if (_cachedPackageVersion !== null) return _cachedPackageVersion;
  try {
    _cachedPackageVersion = JSON.parse(fs.readFileSync(path.join(config.rootDir, 'package.json'), 'utf8')).version || '?';
  } catch {
    _cachedPackageVersion = '?';
  }
  return _cachedPackageVersion;
}

/** Сводка настроек для экспорта: без паролей и секретов (только флаги «задано»). */
function buildPublicSettingsExport() {
  const smtp = getSmtpSettings();
  const recaptchaSecretStored = String(decryptValue(getSetting('recaptcha_secret_key')) || '').trim();
  const indexStatus = getIndexStatus();
  return {
    exportVersion: 1,
    exportedAt: new Date().toISOString(),
    appVersion: readPackageVersion(),
    note: t('settings.exportNote'),
    paths: {
      dataDir: config.dataDir,
      dbFile: path.basename(config.dbPath),
      libraryRootEnv: config.libraryRoot || '',
      inpxFile: getConfiguredInpxFile() || ''
    },
    index: {
      indexedAt: indexStatus.indexedAt || null,
      indexActive: Boolean(indexStatus.active)
    },
    settings: {
      siteName: getSetting('site_name') || '',
      allowRegistration: getSetting('allow_registration') === '1',
      allowAnonymousBrowse: getSetting('allow_anonymous_browse') === '1',
      allowAnonymousRead: isGuestReadingEnabled(),
      anonymousSamplesOnly: getSetting('anonymous_samples_only') === '1',
      allowAnonymousDownload: getSetting('allow_anonymous_download') === '1',
      allowAnonymousOpds: getSetting('allow_anonymous_opds') === '1',
      disabledDownloadFormats: getSetting('disabled_download_formats') || '',
      downloadFilenameStyle: getSetting('download_filename_style') || '',
      downloadFilenameTemplate: getSetting('download_filename_template') || '',
      fb2WebpImages: getSetting('fb2_webp_images') || '',
      overwriteFb2Info: getSetting('overwrite_fb2_info') === '1',
      recaptchaSiteKey: getSetting('recaptcha_site_key') || '',
      recaptchaSecretConfigured: Boolean(recaptchaSecretStored)
    },
    smtp: {
      host: smtp.host || '',
      port: smtp.port,
      secure: Boolean(smtp.secure),
      user: smtp.user || '',
      from: smtp.from || '',
      passwordConfigured: Boolean(smtp.pass)
    },
    runtimeHints: {
      trustProxy: Boolean(config.trustProxy),
      sessionSecureCookie: Boolean(config.sessionSecureCookie)
    }
  };
}

let _stmtCacheStats;
let _stmtBookmarkCount;
let _stmtHistoryCount;
let _stmtTotalUsers;

let _opsCountsCache = { at: 0, value: null };
const OPS_COUNTS_TTL_MS = 30_000;
let _dbBreakdownRefresh = null;
let _dbBreakdownRetryTimer = null;
let _dbBreakdownLastAttemptAt = 0;
/* dbstat сканирует все страницы файла (секунды на 1.8 ГБ): считаем разбивку только когда нет
   HTTP-трафика/индексации и не чаще раза в час (кэш живёт столько же). Отложенную попытку
   повторяем через 5 минут, чтобы дашборд не запускал скан на каждом заходе. */
const DB_BREAKDOWN_REFRESH_RETRY_MS = 5 * 60_000;

function scheduleDbBreakdownRefresh(delay = DB_BREAKDOWN_REFRESH_RETRY_MS) {
  if (_dbBreakdownRetryTimer || _dbBreakdownRefresh || isDbBreakdownFresh()) return;
  _dbBreakdownRetryTimer = setTimeout(() => {
    _dbBreakdownRetryTimer = null;
    requestDbBreakdownRefresh();
  }, delay);
  if (typeof _dbBreakdownRetryTimer.unref === 'function') _dbBreakdownRetryTimer.unref();
}

/** Запускает dbstat в worker'е, только если сервер простаивает; дашборд тем временем видит кэш. */
function requestDbBreakdownRefresh() {
  if (_dbBreakdownRefresh) return;
  const busy = hasActiveRequests() || isIndexActive() || isBackgroundMaintenanceBusy();
  if (!shouldRefreshDbBreakdown({
    fresh: isDbBreakdownFresh(),
    busy,
    lastAttemptAt: _dbBreakdownLastAttemptAt,
    retryMs: DB_BREAKDOWN_REFRESH_RETRY_MS
  })) {
    scheduleDbBreakdownRefresh();
    return;
  }
  _dbBreakdownLastAttemptAt = Date.now();
  _dbBreakdownRefresh = runDbMaintenance('dbstat').then((result) => {
    if (result?.supported === false) markDbBreakdownUnsupported();
    else storeDbBreakdownFromStatRows(result?.rows || []);
    if ((result?.ms || 0) >= 500) {
      console.log(`[db] dbstat ${result.ms}ms (worker)`);
    }
  }).catch((err) => {
    console.warn('[ops snapshot] db breakdown worker failed:', err.message);
  }).finally(() => {
    _dbBreakdownRefresh = null;
    if (!isDbBreakdownFresh()) scheduleDbBreakdownRefresh();
  });
}

const dockerDashboard = isRunningInDocker();
function getOperationsSnapshot() {
  const { containerBytes } = resourceSnapshot();
  const dbStats = fs.existsSync(config.dbPath) ? fs.statSync(config.dbPath) : null;
  const inpxFile = getConfiguredInpxFile();
  if (!_stmtCacheStats) {
    /* Не SUM(LENGTH(cover_data)): чтение всех BLOB на 2с poll админки замораживает /health. */
    _stmtCacheStats = db.prepare(`SELECT COUNT(*) AS count FROM book_details_cache`);
    _stmtBookmarkCount = db.prepare('SELECT COUNT(*) AS count FROM bookmarks');
    _stmtHistoryCount = db.prepare('SELECT COUNT(*) AS count FROM reading_history');
    _stmtTotalUsers = db.prepare('SELECT COUNT(*) AS count FROM users');
  }
  const now = Date.now();
  if (!_opsCountsCache.value || now - _opsCountsCache.at >= OPS_COUNTS_TTL_MS) {
    _opsCountsCache = {
      at: now,
      value: {
        cacheCount: _stmtCacheStats.get()?.count || 0,
        bookmarkCount: _stmtBookmarkCount.get().count,
        historyCount: _stmtHistoryCount.get().count,
        totalUsers: _stmtTotalUsers.get().count,
        suppressedCount: 0,
        deletedCount: 0
      }
    };
    try { _opsCountsCache.value.suppressedCount = countSuppressedBooks(); } catch { /* ignore */ }
    try { _opsCountsCache.value.deletedCount = countIndexedDeletedBooks(); } catch { /* ignore */ }
  }
  const bookCacheStats = { count: _opsCountsCache.value.cacheCount, approx_bytes: 0 };
  const bookmarkCount = _opsCountsCache.value.bookmarkCount;
  const historyCount = _opsCountsCache.value.historyCount;
  const validation = getServiceValidation();
  const mem = process.memoryUsage();
  const disk = getDiskUsageForPath(config.dbPath);
  /*
   * Библиотечные счётчики для дашборда — через getCachedStats() (10-мин TTL).
   * Это не «несвежие данные»: все мутирующие маршруты (softDeleteBook,
   * autoCleanDuplicates, unsuppressBook, unsuppressAll, и т.п.) уже вызывают
   * clearPageDataCache() сразу после изменений → следующий polling-цикл (5 сек)
   * подхватит свежие значения. При этом избегаем 5 COUNT(*)-запросов на каждый
   * тик опроса (раз в 5 секунд × N открытых дашбордов = заметная нагрузка
   * на больших библиотеках).
   */
  let liveStats = null;
  try {
    liveStats = getCachedStats();
  } catch (err) {
    console.warn('[ops snapshot] getCachedStats failed:', err.message);
  }
  const suppressedCount = _opsCountsCache.value.suppressedCount;
  const deletedCount = _opsCountsCache.value.deletedCount;
  let dbBreakdown = null;
  try {
    dbBreakdown = getDbBreakdown({ compute: false });
    // Check for idle after this HTTP request finishes, never during the poll itself.
    if (!isDbBreakdownFresh()) scheduleDbBreakdownRefresh(_dbBreakdownLastAttemptAt ? DB_BREAKDOWN_REFRESH_RETRY_MS : 750);
  } catch (err) {
    console.warn('[ops snapshot] getDbBreakdown failed:', err.message);
  }
  const coverSegBytes = Number((dbBreakdown?.segments || []).find((s) => s.key === 'covers')?.bytes) || 0;
  const idx = getIndexStatus({ refreshFts: false });
  return {
    ...operationsState,
    pid: process.pid,
    nodeVersion: process.version,
    platform: process.platform,
    uptimeSeconds: Math.round(process.uptime()),
    serviceValidation: validation,
    dbPath: config.dbPath,
    inpxFile,
    dbSizeBytes: dbStats?.size || 0,
    dbUpdatedAt: dbStats?.mtime?.toISOString?.() || '',
    cacheCount: bookCacheStats.count,
    cacheApproxBytes: coverSegBytes || bookCacheStats.approx_bytes,
    bookmarkCount,
    historyCount,
    loginRateLimitWindowMs: config.loginWindowMs,
    loginRateLimitMaxAttempts: config.loginMaxAttempts,
    sessionMaxAgeMs: config.sessionMaxAgeMs,
    serverStartedAt: serverStartedAt.toISOString(),
    totalUsers: _opsCountsCache.value.totalUsers,
    onlineUsers: getOnlineUserCount(),
    memoryMB: Math.round(mem.rss / 1024 / 1024),
    ...(dockerDashboard && Number.isFinite(containerBytes)
      ? { containerMemoryMB: containerBytes / 1048576 } : {}),
    systemMemoryMB: getSystemMemoryLimitMB(),
    heapUsedMB: Math.round(mem.heapUsed / 1024 / 1024),
    heapTotalMB: Math.round(mem.heapTotal / 1024 / 1024),
    diskTotalMB: disk?.totalMB ?? null,
    diskFreeMB: disk?.freeMB ?? null,
    /* CPU: оба значения. cpuPercent оставлен для обратной совместимости
       (= cpuAll, % от общей мощности); cpuSingle — % от одного ядра. */
    ...((() => { const cpu = sampleProcessCpuPercent(); return {
      cpuPercent: cpu.all,
      cpuAll: cpu.all,
      cpuSingle: cpu.single
    }; })()),
    /* Event-loop lag (median / p99 / max в мс за последние ~5 сек): главный сигнал
       что сервер «висит». Высокий p99 при низком CPU = синхронная блокировка SQLite. */
    ...((() => { const lag = sampleEventLoopLag(); return {
      loopLagP50Ms: lag.p50,
      loopLagP99Ms: lag.p99,
      loopLagMaxMs: lag.max
    }; })()),
    appVersion: readPackageVersion(),
    sources: getSources(),
    /* Живые счётчики для верхней панели дашборда. */
    totalBooks: Number(liveStats?.totalBooks) || 0,
    totalAuthors: Number(liveStats?.totalAuthors) || 0,
    totalSeries: Number(liveStats?.totalSeries) || 0,
    suppressedCount,
    deletedCount,
    showDeletedBooks: getSetting('show_deleted_books') === '1',
    /* Разбивка содержимого БД по категориям (стэковый бар на дашборде). */
    dbBreakdown,
    /* Сводка по последней (или текущей) индексации — переживает завершение
       indexing-сессии и доступна на дашборде до следующего запуска. */
    lastIndexImported: Math.max(0, Math.floor(Number(idx?.importedBooks) || 0)),
    lastIndexUnique: Math.max(0, Math.floor(Number(idx?.uniqueBooks) || 0)),
    lastIndexArchives: Number(idx?.totalArchives) || 0,
    /* Дата последней индексации переживает рестарт: дашборд не показывает «нет данных»,
       когда на /admin/sources дата сканирования известна. */
    lastIndexedAt: String(idx?.indexedAt || ''),
    ftsStatus: idx?.ftsStatus || (() => {
      try { return getBooksFtsStatus({ recover: false, refresh: false }); } catch { return null; }
    })()
  };
}

function runRepairMetadata() {
  if (operationsState.repairRunning) {
    return false;
  }

  operationsState.repairRunning = true;
  operationsState.lastRepairError = '';
  logSystemEvent('info', 'operations', 'repair metadata started');
  const child = spawn(process.execPath, ['scripts/repair-metadata.js'], {
    cwd: config.rootDir,
    stdio: 'ignore'
  });
  child.on('exit', (code) => {
    operationsState.repairRunning = false;
    if (code === 0) {
      operationsState.lastRepairAt = new Date().toISOString();
      logSystemEvent('info', 'operations', 'repair metadata completed', { finishedAt: operationsState.lastRepairAt });
      return;
    }
    operationsState.lastRepairError = `repair exited with code ${code}`;
    logSystemEvent('error', 'operations', 'repair metadata failed', { code });
  });
  child.on('error', (error) => {
    operationsState.repairRunning = false;
    operationsState.lastRepairError = error.message;
    logSystemEvent('error', 'operations', 'repair metadata process error', { message: error.message });
  });
  return true;
}

const urlencoded100kb = express.urlencoded({ extended: false, limit: '100kb' });
// Admin → Content → «Подборки»: a JSON list up to 1 MB, percent-encoded Cyrillic is ~3× bigger.
const urlencodedCollectionImport = express.urlencoded({ extended: false, limit: '4mb' });
app.use((req, res, next) => (req.method === 'POST' && (req.path === '/admin/collections/import' || req.path === '/admin/conversion')
  ? urlencodedCollectionImport(req, res, next)
  : urlencoded100kb(req, res, next)));
const json100kb = express.json({ limit: '100kb' });
const jsonUsersImport = express.json({ limit: '2mb' });
app.use((req, res, next) => {
  if (req.method === 'POST' && (req.path === '/api/operations/users-import' || req.path === '/api/import/reading' || req.path === '/admin/conversion/vignette' || req.path === '/admin/conversion/preview')) {
    return jsonUsersImport(req, res, next);
  }
  return json100kb(req, res, next);
});
registerTelegramBotRoutes(app);
app.use(cookieParser());
// gzip/deflate — обрабатывается пакетом compression (fallback для клиентов без Brotli).
app.use(compression({
  threshold: 1024,
  filter: (req, res) => !res._brotliApplied && compression.filter(req, res)
}));

// Brotli (br) — ~15-20 % эффективнее gzip для текстовых ответов.
// Используем встроенный zlib (Node 18+). Middleware стоит ПОСЛЕ compression:
// наш патч res.end вызывается первым; если br применён, compression видит
// Content-Encoding: br и пропускает повторное сжатие.
app.use(createDynamicBrotliMiddleware());
app.use((req, res, next) => runWithLocale(req, () => next()));
app.get('/set-lang', (req, res) => {
  const lang = req.query.lang === 'en' ? 'en' : 'ru';
  res.cookie('lang', lang, {
    maxAge: 365 * 24 * 60 * 60 * 1000,
    sameSite: 'lax',
    httpOnly: false,
    path: '/'
  });
  const ref = req.get('referer');
  if (ref) {
    try {
      const u = new URL(ref);
      const host = req.get('host') || '';
      if (u.host === host || u.hostname === host.split(':')[0]) {
        return res.redirect(ref);
      }
    } catch { /* ignore */ }
  }
  res.redirect('/');
});
app.use(attachSessionUser);
/* an admin previewing a theme set sees it on every page of his own requests (Admin → Appearance → Наборы) */
app.use(themeSetPreviewMiddleware);
app.use(bookRefUrlRewrite);
app.use(csrfGuard);

/**
 * HTML страницы каталога не кэшируем в дисковом/forward-кэше и не держим в bfcache (Chromium и др.):
 * иначе после «назад» и повторного входа скрипт не переинициализируется, возможны «зависшие» UI и старый DOM.
 */
function browseHtmlNoStore(req, res, next) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const p = req.path || '';
  if (
    p === '/' ||
    p === '/catalog' ||
    p === '/authors' ||
    p === '/series' ||
    p === '/genres' ||
    p === '/languages' ||
    p === '/favorites' ||
    p === '/profile' ||
    p.startsWith('/facet/') ||
    p.startsWith('/book/') ||
    p.startsWith('/library/') ||
    p === '/shelves' ||
    p.startsWith('/shelves/') ||
    p.startsWith('/lite/')
  ) {
    res.setHeader('Cache-Control', 'private, no-store, max-age=0, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
  }
  next();
}
app.use(browseHtmlNoStore);

// Cache-Control для API: не кэшировать на клиенте (данные персонализированы / динамичны).
app.use('/api/', (req, res, next) => {
  if (!res.getHeader('Cache-Control')) {
    res.setHeader('Cache-Control', 'private, no-cache');
  }
  next();
});
// OPDS-клиенты выигрывают от кратковременного кэша (5 мин).
app.use('/opds', (req, res, next) => {
  if (!res.getHeader('Cache-Control')) {
    res.setHeader('Cache-Control', 'private, max-age=300');
  }
  next();
});

app.use(browseLimiter);

/* Cover tones (additive `coverColor` / `coverLqip`) are attached when a book list is sent: list
   results are cached, often from before the server saw the cover. One query per response. */
app.use('/api', (req, res, next) => {
  const json = res.json.bind(res);
  res.json = (body) => {
    try { attachCoverTonesToBody(body); } catch { /* tones are decoration only */ }
    return json(body);
  };
  next();
});

// Публичные диагностические маршруты — до express.static, чтобы не пересекаться с файлами из public/.
registerHealthRoutes(app, { getCachedStats, getServiceValidation, getPerfSnapshot });
registerBrowseApiRoutes(app);
registerProfileApiRoutes(app);

app.get('/custom/ui/:asset', (req, res) => {
  if (!serveUiAsset(String(req.params.asset || ''), res, String(req.query.s || ''))) {
    res.status(404).end();
  }
});

app.get('/api/settings/ui', (req, res) => {
  res.json(getPublicUiSettingsJson());
});

registerAuthRoutes(app, { getCachedStats });
registerOidcRoutes(app);

// ── Maintenance gate: block user-facing pages when a heavy DB operation is running ──
function isMaintenanceActive() {
  return operationsState.reindexRunning ||
    operationsState.repairRunning ||
    operationsState.sourceDeleteRunning ||
    operationsState.sidecarRunning ||
    operationsState.dupCleanRunning;
}
app.use((req, res, next) => {
  if (!isMaintenanceActive()) return next();
  // Let through: admin pages, API endpoints, static assets, auth, downloads, health, set-lang
  const p = req.path;
  if (
    p.startsWith('/admin') ||
    p.startsWith('/api/') ||
    p.startsWith('/login') ||
    p.startsWith('/register') ||
    p.startsWith('/logout') ||
    p.startsWith('/forgot-password') ||
    p.startsWith('/reset-password') ||
    p.startsWith('/download/') ||
    p.startsWith('/health') ||
    p === '/set-lang' ||
    p.startsWith('/lite') ||
    p === '/manifest.webmanifest' ||
    p.toLowerCase() === '/sw.js' ||
    p.startsWith('/custom/ui/')
  ) return next();
  // Only intercept GET/HEAD HTML requests
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const accept = req.get('accept') || '';
  if (!accept.includes('text/html')) return next();
  res.status(503).send(renderMaintenance({
    user: req.user,
    stats: getCachedStats(),
    csrfToken: req.csrfToken || ''
  }));
});

registerLiveLogsRoutes(app, { requireAdminWeb });

registerLibraryRoutes(app, {
  getCachedStats,
  broadcastSettingsChanged: () => broadcastWorkerMessage('settings-changed'),
  templates: {
    renderHome, renderCatalog, renderSearchOverview, renderLibraryView, renderBrowsePage,
    renderFacetBooks, renderAuthorFacetPage, renderAuthorOutsideSeriesPage,
    renderBook, renderFavorites, renderShelves, renderShelfDetail, renderReader,
    renderMyLibrary, renderReaderBookmarksPage, renderReaderNotesPage
  }
});

registerLiteRoutes(app, { getCachedStats });

registerReaderRoutes(app);
registerUserApiRoutes(app, { batchEmailLocks });
registerSmartShelfRoutes(app);
registerCollectionRoutes(app, { getCachedStats });
registerNotesRoutes(app, { batchEmailLocks });
registerFantlabRoutes(app);
registerLitresRoutes(app);
function invalidateIndexedCatalog() {
  clearEnabledContentLangCache();
  markLibraryDedupProjectionStale();
  invalidateReadCache();
  clearWarmSearchBooksPages();
  clearKosyncXmlCache();
  cacheRegistry.invalidateByTag('catalog');
}

function invalidateCoverDependentCaches() {
  cacheRegistry.invalidateByTag('covers');
}

const scheduleSettingsChangedBroadcast = createSettingsBroadcastScheduler();
/* Every setSetting() (including SMTP/OIDC/password-reset/telegram helpers) ends up here;
   coalesce the writes of one tick into one settings-changed message to the peer workers. */
setSettingsChangedNotifier(scheduleSettingsChangedBroadcast);

installClusterIpcListener({
  handleShutdownSignal,
  invalidateSessionUserCache,
  invalidateDeviceMetaKey,
  invalidateReadCache,
  invalidateUserPageCaches,
  invalidateRecommendationsCache,
  invalidateIndexedCatalog,
  invalidateCoverDependentCaches,
  scheduleCollectionsMatch,
  cacheRegistry,
  invalidateSettingsCache,
  reloadRuntimeSettingsFromDb,
  getSetting,
  setSiteName,
  setAllowAnonymousDownload,
  setDefaultLocale,
  invalidateAllRecommendations,
  markLibraryDedupProjectionStale,
  clearArchiveReadCaches,
  clearWarmSearchBooksPages,
  restartScanScheduler,
  invalidateUiCustomizationCache,
  clearPageDataCache
});
registerAdminRoutes(app, {
  operationsState,
  getOperationsSnapshot,
  getServiceValidation,
  getCachedStats,
  clearBookDetailsCache,
  getDetailsFull,
  buildPublicSettingsExport,
  runRepairMetadata,
  bookFlibustaSidecarEffective,
  gracefulExit,
  setAllowAnonymousDownload,
  setSiteName,
  restartTelegramBot,
  isTelegramBotRunning,
  testAnnounceNewBooksInTelegram,
  syncTelegramBotProfilePhoto,
  broadcastAppearanceChange: () => broadcastWorkerMessage('appearance-changed'),
  broadcastSettingsChanged: () => broadcastWorkerMessage('settings-changed'),
  broadcastPortableRestore: () => broadcastWorkerMessage('portable-restore'),
  onCoverToolsInstalled: () => {
    invalidateCoverDependentCaches();
    broadcastWorkerMessage('cover-tools-installed');
  },
  templates: {
    renderOperations, renderAdminUsers, renderAdminUpdate, renderAdminSmtp,
    renderAdminTelegram, renderAdminEvents, renderAdminSources, renderAdminDuplicates, renderAdminContent,
    renderAdminAppearance, renderAdminAppearanceTheme, renderAdminHelp
  }
});

registerDownloadRoutes(app);

registerOpdsRoutes(app, { baseUrl });
registerOpdsV2Routes(app, { baseUrl });
registerKosyncRoutes(app);

// Avoid writing another system event to the same full disk.
app.use((error, req, res, next) => {
  if (error?.code !== 'SQLITE_FULL' && error?.code !== 'ENOSPC') return next(error);
  if (res.headersSent) return next(error);
  const message = t('errors.diskFull');
  if (req.path.startsWith('/api/')) {
    return res.status(507).json({ ok: false, code: ApiErrorCode.INTERNAL, error: message });
  }
  return res.status(507).type('text/plain').send(message);
});

/* Download / 7z queues full: an expected overload, not a server fault — 503 + Retry-After. */
let _busyLoggedAt = 0;
app.use((error, req, res, next) => {
  if (!isServerBusyError(error) && !/^SQLITE_BUSY(?:_|$)/.test(error?.code || '')) return next(error);
  const now = Date.now();
  if (now - _busyLoggedAt > 60_000) {
    _busyLoggedAt = now;
    logSystemEvent('warn', 'server', 'server busy, answered 503', { message: error.message, path: req.path });
  }
  if (res.headersSent) return res.end();
  res.setHeader('Retry-After', '15');
  if (req.path.startsWith('/api/')) {
    return res.status(503).json({ ok: false, code: ApiErrorCode.SERVICE_UNAVAILABLE, error: t('errors.serverBusy') });
  }
  return res.status(503).type('text/plain').send(t('errors.serverBusy'));
});

/* The book's file or archive is gone from disk (deleted / moved outside the catalog, volume not mounted): 404. */
app.use((error, req, res, next) => {
  if (!isBookFileMissingError(error)) return next(error);
  logSystemEvent('warn', 'server', 'book file missing on disk', { message: error.message, path: req.path });
  if (res.headersSent) return res.end();
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ ok: false, code: ApiErrorCode.BOOK_FILE_MISSING, error: t('errors.bookFileMissing') });
  }
  return res.status(404).type('text/plain').send(t('errors.bookFileMissing'));
});

/* Malformed / oversized / unsupported-charset request bodies are the caller's fault: answer
   400/413/415 and do NOT report them as unhandled (anyone can trigger those anonymously — the
   parsers run before auth; the final handler below would answer 500 and write an ERROR event). */
app.use((error, req, res, next) => {
  if (!sendClientRequestError(req, res, error)) return next(error);
});

app.use((error, req, res, next) => {
  console.error(error);
  logSystemEvent('error', 'server', 'unhandled request error', { message: error.message, path: req.path });
  // a response already on its way (stream, ZIP): let Express close the connection
  if (res.headersSent) return next(error);
  if (req.path.startsWith('/api/')) {
    return res.status(500).json({ ok: false, code: ApiErrorCode.INTERNAL, error: t('errors.internal') });
  }
  res.status(500).send(t('errors.internal'));
});

async function bootstrap() {
  initDb();
  releasePreviousIndexOwner();
  if (db.prepare('SELECT 1 FROM book_swaps LIMIT 1').get()) {
    const { recoverBookFileSwaps } = await import('./services/book-file-edit.js');
    await recoverBookFileSwaps();
  }
  migrateAppearanceSettings();
  initCollections();
  // Book ids change on folder reindex / source re-add: re-match the collection lists in the background.
  onIndexComplete(({ unchanged }) => {
    if (unchanged) return;
    // A small folder can finish between two status polls. Drop pages read
    // during the scan immediately, independently of deferred maintenance.
    invalidateIndexedCatalog();
    broadcastWorkerMessage('catalog-indexed');
    scheduleCollectionsMatch();
    setTimeout(() => { prewarmBrowseTotals().catch(() => {}); }, 30_000).unref?.();
    setTimeout(() => {
      mergeSeriesQualifiersAfterIndex().catch((err) => console.error('[series] qualifier merge:', err.message));
    }, 5000);
  });
  onIndexComplete(({ newBooksCount }) => {
    if (newBooksCount <= 0) return;
    announceNewBooksInTelegram(newBooksCount).catch((err) => {
      logSystemEvent('warn', 'telegram-bot', 'ошибка анонса новинок', { error: err.message, count: newBooksCount });
    });
    try { setMeta('index_last_new_books_count', ''); } catch { /* ignore */ }
  });
  // Индексы создаём в фоне — на большой БД это секунды-минуты блокировки event loop.
  bootSchemaIndexesReady = new Promise((resolve) => {
    setImmediate(() => {
      Promise.resolve()
        .then(() => ensureSchemaIndexes())
        .catch((err) => console.warn('[boot] schema indexes:', err.message))
        .finally(resolve);
    });
  });
  // Run DB optimize manually/offline; in-process optimize can block HTTP loop on large datasets.
  setSiteName(getSetting('site_name'));
  setAllowAnonymousDownload(getSetting('allow_anonymous_download') === '1');
  setDisabledDownloadFormats(getSetting('disabled_download_formats') || '');
  setDownloadFilenameStyle(getSetting('download_filename_style'));
  setFb2WebpMode(getSetting('fb2_webp_images'));
  setDefaultLocale(getSetting('default_locale'));

  // HTTP handlers share the event loop. Leave long lock waits to background connections.
  db.pragma('busy_timeout = 50');
  startLoopMonitor();
  let released = false;
  const startedAt = performance.now();
  startResourceSampling(config.dbPath, backgroundChildren, ({ pressured }) => {
    if (pressured) adjustPageCacheBudget(undefined, 0);
    refreshMediaLimits();
    const idleMs = pressured ? 15_000 : 90_000;
    retireIdleReaders(idleMs);
    if (hadRecentCacheActivity(idleMs)) {
      released = false;
    } else if (!released && performance.now() - startedAt >= idleMs &&
        db.open && !db.inTransaction && !hasActiveRequests() &&
        !isIndexActive() && !isPortableBackupRunning() && !isBackgroundMaintenanceBusy()) {
      released = true;
      trimIdlePages();
      trimIdleArchiveListings();
      releaseIdleSqliteMemory(db);
    }
  });
  const httpServer = app.listen(config.port, () => {
    checkStartupPaths().catch(error => console.warn('[startup] source paths:', error.message));
    console.log(`INPX Library Server listening on http://localhost:${config.port}`);
    console.log(`Library root: ${getLibraryRoot()}`);
    logSystemEvent('info', 'server', 'server started', { port: config.port, libraryRoot: getLibraryRoot() });
    warmSharedPageCaches();
    // fbc version for the download-format menus: asked here, not synchronously inside the first page render
    import('./fb2cng-options.js').then((m) => m.warmFb2cngVersion()).catch(() => {});
    // WAL в несколько ГБ нельзя ужимать в потоке HTTP: health и логин молчат десятки минут.
    if (shouldRunDbMaintenanceInThisProcess()) {
      scheduleStartupIntegrityCheck();
      setImmediate(() => {
        runDbMaintenance('truncate').then((result) => {
          if (result?.skipped) return;
          console.log(`[db] WAL TRUNCATE ${result.ms}ms busy=${result.busy ?? '?'} ${result.size} → ${result.newSize} bytes`);
          if (result.busy !== 0) {
            console.warn('[db] WAL TRUNCATE не завершён (busy). Файл может остаться большим.');
          }
        }).catch((err) => {
          console.warn('[db] WAL TRUNCATE after listen failed:', err?.message || err);
        });
      });
    }
  });
  httpServer.on('error', (err) => {
    if (err?.code === 'EADDRINUSE') {
      console.error(`[FATAL] Порт ${config.port} уже занят. Остановите другой экземпляр: npm run server:stop`);
    } else {
      console.error('[FATAL] Не удалось запустить HTTP-сервер:', err?.message || err);
    }
    process.exit(1);
  });
  app.set('httpServer', httpServer);

  // --- Таймауты для защиты от утечки соединений при нагрузке ---
  const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS) || 30_000;
  httpServer.keepAliveTimeout = 10 * 60_000; // 10 минут — предотвращает TCP-разрыв при простое
  httpServer.headersTimeout   = 11 * 60_000; // чуть больше keepAlive (обязательно)
  httpServer.requestTimeout = REQUEST_TIMEOUT_MS;
  if (typeof httpServer.maxRequestsPerSocket !== 'undefined') {
    httpServer.maxRequestsPerSocket = 200;
  }

  setTimeout(async () => {
    /* New schema indexes/ANALYZE run in the worker with a write lock; startup writers
       (Telegram init, watchers, filter rebuild) must wait instead of failing with SQLITE_BUSY
       while the 50 ms HTTP busy_timeout is exceeded. */
    await bootSchemaIndexesReady;
    try {
      // Full catalog recount is multi-second on huge libraries — only when filters changed.
      const fingerprint = `v2\n${getSetting('excluded_languages') || ''}\n${getSetting('excluded_genres') || ''}\n${getSetting('show_deleted_books') === '1' ? '1' : '0'}`;
      if (getMeta('active_books_filter_fp') === fingerprint) {
        /* Старая база без catalog_lang_counts: один пересчёт в worker, иначе списки авторов /
           серий / жанров с языками профиля считаются по всем книгам (десятки секунд). */
        if (!catalogLangCountsReady() && getLibraryStatsSnapshot()?.totalBooks > 0) {
          await refreshCatalogBookCounts();
        }
        return;
      }
      await rebuildActiveBooksView();
    } catch (err) {
      console.error('[startup] rebuildActiveBooksView failed:', err.message);
      // Даже если view не пересоздана, пересчитаем counts на основе текущей view
      try {
        await refreshCatalogBookCounts();
      } catch (e) {
        console.error('[startup] refreshCatalogBookCounts fallback failed:', e.message);
      }
    }
  }, 5_000);

  setTimeout(async () => {
    await bootSchemaIndexesReady;
    try {
      refreshGenreSearchNames();
    } catch (error) {
      console.error('[startup] genre search names:', error.message);
    }

    ensureLanguageTotals().catch((error) => console.error('[startup] language totals:', error.message));
    setTimeout(() => { prewarmBrowseTotals().catch(() => {}); }, 8000).unref?.();
    // pools of the users who opened recommendations recently, so the site / OPDS open them at once
    scheduleRecommendationPrewarm(120_000);
    runSeriesQualifierMergeDetached();

    if (isBackfillEnabled()) {
      try {
        backfillCatalogSearchFields();
      } catch (error) {
        console.error('Background init error:', error.message);
      }
    }

    if (process.argv.includes('--reindex')) {
      startBackgroundIndexing(true, false);
    } else {
      void resumeInterruptedIndex().catch(error => console.warn('[index] recovery:', error.message));
    }

    {
      if (shouldRunTelegramBotInThisProcess()) {
        startTelegramBot().catch((err) => {
          console.warn('[telegram-bot] Ошибка запуска:', err.message);
          logSystemEvent('warn', 'telegram-bot', 'ошибка запуска', { error: err.message });
        });
      }
      // Weekly «Новое у любимых» digest: only where the bot polls (each pass checks it is running).
      if (shouldRunTelegramBotInThisProcess()) {
        import('./services/telegram-digest.js')
          .then(({ startTelegramDigest }) => startTelegramDigest())
          .catch((err) => console.warn('[telegram-digest]', err.message));
      }
    }

    // Start scan scheduler (if SCAN_INTERVAL_HOURS > 0)
    startScanScheduler(({ full = false } = {}) => startBackgroundIndexing(full, !full));
    startFolderWatcher({
      onCoverInvalidate: () => {
        invalidateCoverDependentCaches();
        broadcastWorkerMessage('cover-cache-invalidated');
      }
    });
    startPortableBackupSchedule({ appVersion: readPackageVersion() });
  }, 100);

  setInterval(() => {
    const status = getIndexStatus({ refreshFts: false });
    operationsState.reindexRunning = status.active;
    if (status.active && !lastKnownIndexActive) {
      logSystemEvent('info', 'index', 'background indexing started', {
        startedAt: status.startedAt,
        totalArchives: status.totalArchives
      });
    }
    if (status.active) {
      const now = Date.now();
      if (now - lastIndexProgressLog > 12000) {
        lastIndexProgressLog = now;
        console.log(
          `[index] progress: archives ${status.processedArchives}/${status.totalArchives}, imported_total=${status.importedBooks}, current: ${status.currentArchive || '—'}`
        );
      }
      if (now - lastKeyIndexProgressEvent > 120000) {
        lastKeyIndexProgressEvent = now;
        logSystemEvent('info', 'index', 'indexing progress', {
          archives: `${status.processedArchives}/${status.totalArchives}`,
          importedBooks: status.importedBooks,
          current: String(status.currentArchive || '').slice(0, 500),
          startedAt: status.startedAt || ''
        });
      }
    }
    if (!status.active && lastKnownIndexActive) {
      lastIndexProgressLog = 0;
      lastKeyIndexProgressEvent = 0;
      if (status.error) {
        logSystemEvent('error', 'index', 'background indexing failed', { error: status.error, finishedAt: status.finishedAt });
      } else {
        logSystemEvent('info', 'index', 'background indexing completed', {
          finishedAt: status.finishedAt,
          indexedAt: status.indexedAt,
          ...(status.lastRunUnchanged ? { unchanged: true } : {})
        });
        // A pass that changed nothing needs no WAL checkpoint / ANALYZE.
        if (!status.lastRunUnchanged) schedulePostIndexMaintenance({ warmSharedPageCaches });
      }
    }
    lastKnownIndexActive = status.active;
  }, 3000).unref();

  // Периодический PASSIVE checkpoint — сдерживает рост WAL без блокировки читателей
  schedulePeriodicWalCheckpoint();
  schedulePeriodicCacheWarm();
  /* Дашборду нужна разбивка БД, но dbstat читает весь файл: заполняем кэш один раз после
     старта, когда утихнет boot-нагрузка; дальше — только на простое и не чаще раза в час. */
  setTimeout(() => requestDbBreakdownRefresh(), 30_000).unref?.();

  setInterval(() => {
    pruneLoginAttempts();
    pruneOfflineUsers();
  }, 15 * 60 * 1000).unref();
}

bootstrap().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function checkStartupPaths() {
  const accessible = path => fs.promises.access(path).then(() => true, () => false);
  /* Проверка путей источников при старте — предупреждение, если не найдены */
  const libRoot = getLibraryRoot();
  if (libRoot && !await accessible(libRoot)) {
    console.warn(`[WARN] Library root not found: ${libRoot}. Update the path in admin panel → Sources or set LIBRARY_ROOT / INPX_FILE.`);
    logSystemEvent('warn', 'server', 'library root not found at startup', { libraryRoot: libRoot });
  }
  try {
    const sources = getSources();
    for (const s of sources) {
      if (s.path && !await accessible(s.path)) {
        console.warn(`[WARN] Source path not found: ${s.name} → ${s.path}`);
        logSystemEvent('warn', 'server', 'source path not found at startup', { sourceId: s.id, sourceName: s.name, path: s.path });
      }
    }
  } catch {
    /* ignore */
  }
}
