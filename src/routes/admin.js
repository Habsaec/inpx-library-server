import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import express from 'express';
import { config, parseTelegramApiBase } from '../config.js';
import { validateNewBooksAnnounceTemplate } from '../telegram-bot-defaults.js';
import { parseBotButtons } from '../telegram-bot-buttons.js';

function normalizeNewBooksAnnounceTemplate(template = '') {
  return String(template || '')
    .replace(/\{\{(https?:\/\/[^}]+)\}\}/gi, '{{url}}')
    .trim()
    .slice(0, 4096);
}
import { getConfiguredDownloadFormats, getFb2cngConvertibleFormats, setDisabledDownloadFormats } from '../download-formats.js';
import { normalizeDownloadFilenameStyle, setDownloadFilenameStyle } from '../download-filename.js';
import { normalizeFb2WebpMode, setFb2WebpMode } from '../fb2-webp-images.js';
import {
  parseFb2cngOptionsSetting, fb2cngOptionsFromForm, diffFb2cngOptions, validateFb2cngOptions,
  getFb2cngTemplateDefaults, getFb2cngVersion, resetFb2cngVersionCache, writeCurrentConfigForCheck,
  saveVignetteImage, gcVignetteImages, ensureFb2cngBuiltinCss, saveFontFile, getFontLabel, FONT_MAX_BYTES
} from '../fb2cng-options.js';
import { buildConversionPreview, getPreviewFile } from '../fb2cng-preview.js';
import {
  getFb2cngBinaryPath, isFbcInstalledFromAdmin, fbcAssetName, checkLatestFbc, getCachedLatestFbc,
  installLatestFbc, resetInstalledFbc, compareVersions
} from '../fb2cng-binary.js';
import { runWithLocaleLang, resolveLocale, t, tp, countLabel, translateKnownErrorMessage, setDefaultLocale } from '../i18n.js';
import { ApiErrorCode, apiFail } from '../api-errors.js';
import { requireAdminWeb, requireAdminApi, invalidateSessionUserCache } from '../middleware/auth.js';
import { getCachedPageData, clearPageDataCache } from '../services/cache.js';
import { invalidateAllRecommendations } from '../services/recommendations.js';
import { verifySmtpConnection } from '../services/email.js';
import { resolvePublicBaseUrl } from '../services/password-reset.js';
import {
  logSystemEvent, getSystemEventCategories, parseSystemEventsFilters,
  getRecentSystemEvents, retainRecentSystemEvents, clearSystemEventsTable, subscribeSystemEvents
} from '../services/system-events.js';
import { getRecentRuntimeLogs, subscribeRuntimeLogs, getRuntimeLogFilePath } from '../services/runtime-logs.js';
import { markStreamingResponse } from '../services/perf-metrics.js';
import { restartScanScheduler, getSchedulerIntervalHours, getScheduleConfig, getNextRunAt, parseScheduleForm } from '../services/scheduler.js';
import { getFolderWatchConfig, readFolderWatchStatus, reconcileFolderWatchers } from '../services/folder-watcher.js';
import {
  getUpdateState, isUpdateTimedOut, readUpdateLog, appendUpdateLog,
  beginUpdate, endUpdate, runUpdateFromZip
} from '../services/self-update.js';
import { checkForUpdate, downloadUpdateAsset } from '../services/update-check.js';
import {
  getUiCustomization, saveUiAsset, removeUiAsset, saveUiSettings,
  saveCoverFallbackSettings, resetCoverFallbackSettings,
  saveManuscriptSettings, resetManuscriptSettings,
  resetUiThemeColors, resetUiThemeSliders,
  resetUiThemeShape, resetUiThemeTypography,
  saveUiShapeSettings, saveUiTypographySettings,
  refreshBgThemePaletteForAdmin, refreshBgThemePaletteFromFile,
  getThemePreviewFromDraft, getUiAppearanceFormState, decorFromFlags,
  invalidateUiCustomizationCache,
} from '../services/ui-customization.js';
import {
  baseAppearanceMiddleware, listThemeSets, getThemeSchedule, saveThemeSchedule,
  createThemeSet, duplicateThemeSet, resetThemeSetToMainLook, updateThemeSet, updateThemeSetSettings, syncThemeSetFiles,
  deleteThemeSet, moveThemeSet, resolveThemeSetAt, upcomingThemeSetChanges, getThemeSet, setManualThemeLook,
  runWithThemeEdit, currentThemeEditChanges, migrateAppearanceSettings, THEME_SET_PREVIEW_COOKIE,
} from '../services/theme-sets.js';
import {
  setSetting, getSetting, invalidateSettingsCache, encryptValue, decryptValue, getSources, getSourceById,
  addSource, updateSource, deleteSourceProgressive, forceDetachSourceRowUnsafe, convertFolderSourceToCalibre,
  getSmtpSettings, setSmtpSettings, getTelegramSettings, setTelegramSettings, resolveTelegramTokenForAdmin, resolveTelegramApiBase, syncTelegramChatsFromLinkedUsers, hasAdminUser, listUsers, countAdminUsers,
  isPasswordResetEnabled, getPublicBaseUrlSetting, setPasswordResetSettings,
  getOidcSettings, setOidcSettings,
  getUserByUsername, upsertUser, updateUser, deleteUser, blockUser, unblockUser, getUserByTelegramId, normalizeTelegramId, setUserTelegramId, setUserTelegramBotAllowed, setUserEreaderEmailAllowed, setUserEreaderEmail, getEreaderEmail, setUserAccountEmail, assertAccountEmailAvailable,
  db, getDistinctLanguages, getDistinctGenres, rebuildActiveBooksView, refreshCatalogBookCounts,
  getSuppressedBooks, unsuppressBook, unsuppressAll, getScheduleLog, adjustCatalogCountsForBook, isBookInActiveView,
  setMeta, getMeta, rebuildBooksFtsFromContent, invalidateBooksFtsHealthCache,
  getDbMemoryInfo, saveDbMemorySettings
} from '../db.js';
import {
  getBookById, getIndexStatus, getConfiguredInpxFile, setConfiguredInpxFile, findInpxFiles,
  getSourceRoot, getAuthorFlibustaSourceId, startBackgroundIndexing, startSourceIndexing,
  requestIndexPause, requestIndexResume, requestIndexStop,
  splitAuthorValues, getDuplicateGroups, softDeleteBook, autoCleanDuplicates,
  previewAutoClean, markLibraryDedupProjectionStale, invalidateDuplicatesCache,
  getDuplicateScanMeta, runDuplicateScan,
  rebuildTitleTokenDictionary, getSourceScanReport
} from '../inpx.js';
import {
  detectFlibustaSidecarLayout, resolveLibraryArchiveRelPath, resolveSidecarArchivePath,
  coverPrimaryKeysForBook, flibustaAuthorKeyCandidates,
  readFlibustaAuthorPortraitBuffer, readFlibustaBookReviewHtml,
  readFlibustaAuthorPortraitForAuthorName, readFlibustaAuthorBioHtml,
  listFlibustaIllustrationsForBook, refreshFlibustaSidecarForSource
} from '../flibusta-sidecar.js';
import { clearArchiveReadCaches } from '../archives.js';
import { probeCalibreLibrary, forgetCalibreSource, isCalibreLibraryDir } from '../calibre.js';
import { clearOidcDiscoveryCache } from '../services/oidc.js';
import {
  SYSTEM_EVENTS_MAX_COUNT, SYSTEM_EVENTS_RETAIN_COUNT, SAFE_ADMIN_REDIRECTS
} from '../constants.js';
import { exportUsersBackup, importUsersBackup } from '../services/user-backup.js';
import { writePortableBackup, importPortableBackupInWorker } from '../services/portable-backup.js';
import { pipeline } from 'node:stream/promises';
import {
  listPortableBackups, createPortableBackupNow, deletePortableBackup, resolvePortableBackupPath,
  getPortableBackupSchedule, savePortableBackupSchedule,
  hasBackupPassword, setBackupPassword, clearBackupPassword, getBackupEncryption
} from '../services/portable-backup-store.js';
import { listCollections, isCollectionsMatchRunning } from '../collections.js';
import { renderAdminCollectionsCard, renderAdminConversionCard, renderAdminConversion, renderAdminDeliveryCard } from '../templates/admin.js';
import { asyncHandler } from '../utils/async-handler.js';
import { registerAdminDuplicatesRoutes } from './admin/duplicates.js';
import { registerAdminConversionContentRoutes } from './admin/conversion-content.js';
import { registerAdminMonitoringRoutes } from './admin/monitoring.js';
import { registerAdminCommunicationRoutes } from './admin/communications.js';
import { registerAdminAppearanceRoutes } from './admin/appearance.js';
import { registerAdminOperationsRoutes } from './admin/operations.js';

function lastFormFieldValue(value) {
  return Array.isArray(value) ? value[value.length - 1] : value;
}

function wantsJson(req) {
  return String(req.get('accept') || '').includes('application/json');
}

function buildRegistrationInviteUrl(req, token) {
  const value = String(token || '').trim();
  if (!value) return '';
  return `${resolvePublicBaseUrl(req)}/register?invite=${encodeURIComponent(value)}`;
}

function respondRegistrationInvite(req, res, { token = '', flash, status = 200 }) {
  if (wantsJson(req)) {
    return res.status(status).json({
      ok: status < 400,
      token,
      url: buildRegistrationInviteUrl(req, token),
      flash
    });
  }
  return res.redirect('/admin/users?flash=' + encodeURIComponent(flash));
}

function isFormFlagEnabled(value) {
  const raw = lastFormFieldValue(value);
  return raw === '1' || raw === 1 || raw === true;
}

// Self-update состояние и логика вынесены в services/self-update.js.
// i18n-ключи ниже используются при форматировании пользовательского лога апдейта.

/**
 * @param {import('express').Express} app
 * @param {object} deps - local server.js state/helpers
 * @param {object} deps.operationsState
 * @param {Function} deps.getOperationsSnapshot
 * @param {Function} deps.getServiceValidation
 * @param {Function} deps.getCachedStats
 * @param {Function} deps.clearBookDetailsCache
 * @param {Function} deps.getDetailsFull
 * @param {Function} deps.buildPublicSettingsExport
 * @param {Function} deps.runRepairMetadata
 * @param {Function} deps.bookFlibustaSidecarEffective
 * @param {Function} deps.gracefulExit
 * @param {Function} deps.setAllowAnonymousDownload
 * @param {Function} deps.setSiteName
 * @param {object} deps.templates - render functions
 */
function adminUserFieldKey(base, username) {
  return `${base}__${String(username).replace(/[^\w.-]/g, '_')}`;
}

function readAdminUserField(body, username, base) {
  const scoped = adminUserFieldKey(base, username);
  const raw = body?.[scoped] ?? body?.[base];
  if (Array.isArray(raw)) return String(raw[raw.length - 1] ?? '').trim();
  return String(raw ?? '').trim();
}

function readAdminAccountUsername(body) {
  const raw = body?.accountUsername ?? body?.username;
  if (Array.isArray(raw)) return String(raw[0] ?? '').trim();
  return String(raw ?? '').trim();
}

/** Exported for tests: scoped TG/email fields were hydrated in the browser before submit. */
export function isAdminUserScopedFieldsReady(body, username) {
  return isFormFlagEnabled(readAdminUserField(body, username, 'accountFieldsReady'));
}

function readPortableAppVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(config.rootDir, 'package.json'), 'utf8')).version || '';
  } catch {
    return '';
  }
}

export function registerAdminRoutes(app, deps) {
  const {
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
    templates: {
      renderOperations, renderAdminUsers, renderAdminUpdate, renderAdminSmtp,
      renderAdminTelegram, renderAdminEvents, renderAdminSources, renderAdminDuplicates, renderAdminContent,
      renderAdminAppearance, renderAdminAppearanceTheme
    }
  } = deps;

  // --- Settings (web form POSTs) ---

  app.post('/admin/settings/registration', requireAdminWeb, (req, res) => {
    try {
      const enabled = req.body.enabled === '1';
      setSetting('allow_registration', enabled ? '1' : '0');
      logSystemEvent('info', 'admin', enabled ? 'registration enabled' : 'registration disabled', { admin: req.user.username });
      res.redirect('/admin/users');
    } catch (error) {
      res.redirect('/admin/users?flash=' + encodeURIComponent(translateKnownErrorMessage(error.message)));
    }
  });

  app.post('/admin/settings/registration-invite', requireAdminWeb, (req, res) => {
    try {
      const action = String(lastFormFieldValue(req.body.inviteAction ?? req.body.action) || 'save');
      if (action === 'generate') {
        const token = crypto.randomBytes(16).toString('base64url');
        setSetting('registration_invite_token', token);
        logSystemEvent('info', 'admin', 'registration invite token generated', { admin: req.user.username });
        return respondRegistrationInvite(req, res, { token, flash: t('admin.flash.inviteGenerated') });
      }
      const token = String(lastFormFieldValue(req.body.token) || '').trim();
      if (token && (token.length < 4 || token.length > 128 || /\s/.test(token))) {
        return respondRegistrationInvite(req, res, {
          token,
          flash: t('admin.users.inviteInvalid'),
          status: 400
        });
      }
      setSetting('registration_invite_token', token);
      logSystemEvent('info', 'admin', token ? 'registration invite token saved' : 'registration invite token cleared', {
        admin: req.user.username
      });
      return respondRegistrationInvite(req, res, {
        token,
        flash: token ? t('admin.flash.inviteSaved') : t('admin.flash.inviteCleared')
      });
    } catch (error) {
      return respondRegistrationInvite(req, res, {
        token: String(lastFormFieldValue(req.body.token) || '').trim(),
        flash: translateKnownErrorMessage(error.message),
        status: 400
      });
    }
  });

  app.post('/admin/settings/anonymous-access', requireAdminWeb, (req, res) => {
    try {
      const last = (v) => Array.isArray(v) ? v[v.length - 1] : v;
      const browse = last(req.body.allow_anonymous_browse) === '1' ? '1' : '0';
      const download = last(req.body.allow_anonymous_download) === '1' ? '1' : '0';
      const opds = last(req.body.allow_anonymous_opds) === '1' ? '1' : '0';
      setSetting('allow_anonymous_browse', browse);
      setSetting('allow_anonymous_download', download);
      setSetting('allow_anonymous_opds', opds);
      setAllowAnonymousDownload(download === '1');
      clearPageDataCache();
      logSystemEvent('info', 'admin', 'anonymous access settings updated', { admin: req.user.username, browse, download, opds });
      res.redirect('/admin/users?flash=' + encodeURIComponent(t('admin.flash.anonymousSaved')));
    } catch (error) {
      res.redirect('/admin/users?flash=' + encodeURIComponent(translateKnownErrorMessage(error.message)));
    }
  });

  app.post('/admin/settings/recaptcha', requireAdminWeb, (req, res) => {
    try {
      setSetting('recaptcha_site_key', String(req.body.siteKey || '').trim());
      const newSecretKey = String(req.body.secretKey || '').trim();
      if (newSecretKey) {
        setSetting('recaptcha_secret_key', encryptValue(newSecretKey));
      }
      logSystemEvent('info', 'admin', 'recaptcha settings updated', { admin: req.user.username });
      res.redirect('/admin/users?recaptcha=saved');
    } catch (error) {
      res.redirect('/admin/users?flash=' + encodeURIComponent(translateKnownErrorMessage(error.message)));
    }
  });

  /* Legacy: одиночное число часов. Оставлено для совместимости со старыми
     закладками/скриптами — внутри переводим в новую модель (mode=interval). */
  app.post('/admin/settings/scan-interval', requireAdminWeb, (req, res) => {
    try {
      const hours = Math.max(0, Math.min(8760, Math.floor(Number(req.body.hours) || 0)));
      setSetting('scan_interval_hours', String(hours));
      setSetting('scan_schedule_mode', hours > 0 ? 'interval' : 'off');
      setSetting('scan_schedule_hours', String(hours));
      restartScanScheduler();
      logSystemEvent('info', 'admin', 'scan interval updated (legacy form)', { admin: req.user.username, hours });
      res.redirect('/admin/sources?flash=' + encodeURIComponent(hours ? `Scan interval: ${hours}h` : 'Scan scheduler disabled'));
    } catch (error) {
      res.redirect('/admin/sources?flash=' + encodeURIComponent(translateKnownErrorMessage(error.message)));
    }
  });

  /* Новая, богатая форма расписания: режимы off/interval/daily/weekly + full/incremental. */
  app.post('/admin/settings/scan-schedule', requireAdminWeb, (req, res) => {
    try {
      const { mode, hours, time, dow, full } = parseScheduleForm(req.body);

      setSetting('scan_schedule_mode', mode);
      setSetting('scan_schedule_hours', String(hours));
      setSetting('scan_schedule_time', time);
      setSetting('scan_schedule_dow', dow);
      setSetting('scan_schedule_full', full ? '1' : '0');
      /* Сохраняем зеркало в legacy-ключе, чтобы getSchedulerIntervalHours() и
         внешние интеграции продолжали отдавать осмысленное число. */
      if (mode === 'interval') setSetting('scan_interval_hours', String(hours));
      else if (mode === 'off') setSetting('scan_interval_hours', '0');

      restartScanScheduler();
      logSystemEvent('info', 'admin', 'scan schedule updated', {
        admin: req.user.username, mode, hours, time, dow, full
      });
      res.redirect('/admin/sources?flash=' + encodeURIComponent(t('admin.schedule.flashSaved') || 'Schedule saved'));
    } catch (error) {
      res.redirect('/admin/sources?flash=' + encodeURIComponent(translateKnownErrorMessage(error.message)));
    }
  });

  app.post('/admin/settings/folder-watch', requireAdminWeb, (req, res) => {
    try {
      const enabled = [].concat(req.body.enabled ?? []).includes('1');
      const quietSec = Math.max(10, Math.min(3600, Math.floor(Number(req.body.quietSec) || 120)));
      setSetting('folder_watch_enabled', enabled ? '1' : '0');
      setSetting('folder_watch_quiet_sec', String(quietSec));
      reconcileFolderWatchers();
      logSystemEvent('info', 'admin', 'folder watch settings updated', { admin: req.user.username, enabled, quietSec });
      res.redirect('/admin/sources?flash=' + encodeURIComponent(t('admin.sources.watch.flashSaved')));
    } catch (error) {
      res.redirect('/admin/sources?flash=' + encodeURIComponent(translateKnownErrorMessage(error.message)));
    }
  });

  app.get('/api/admin/scan-schedule', requireAdminApi, (req, res) => {
    const cfg = getScheduleConfig();
    const nextRunAt = getNextRunAt();
    res.json({
      ok: true,
      schedule: cfg,
      nextRunAt,
      log: getScheduleLog(10)
    });
  });

  app.post('/admin/settings/covers', requireAdminWeb, (req, res) => {
    try {
      const width = Math.max(32, Math.min(1200, Math.floor(Number(req.body.width) || 220)));
      const height = Math.max(32, Math.min(1600, Math.floor(Number(req.body.height) || 320)));
      const quality = Math.max(1, Math.min(100, Math.floor(Number(req.body.quality) || 86)));
      setSetting('cover_max_width', String(width));
      setSetting('cover_max_height', String(height));
      setSetting('cover_quality', String(quality));
      logSystemEvent('info', 'admin', 'cover settings updated', { admin: req.user.username, width, height, quality });
      res.redirect('/admin/sources?flash=' + encodeURIComponent(`Covers: ${width}\u00d7${height}, quality ${quality}`));
    } catch (error) {
      res.redirect('/admin/sources?flash=' + encodeURIComponent(translateKnownErrorMessage(error.message)));
    }
  });

  // --- API Sources ---

  app.get('/api/sources', requireAdminApi, (req, res) => {
    res.json({ sources: getSources() });
  });

  app.post('/api/sources/probe', requireAdminApi, (req, res) => {
    const probePath = String(req.body.path || '').trim();
    if (!probePath) {
      return res.json({ ok: false, code: ApiErrorCode.PROBE_PATH_REQUIRED, error: t('admin.probe.pathRequired') });
    }
    const resolvedPath = path.resolve(probePath);
    try {
      if (!fs.existsSync(resolvedPath)) return res.json({ ok: true, exists: false });
      const stat = fs.statSync(resolvedPath);
      if (stat.isFile() && resolvedPath.toLowerCase().endsWith('.inpx')) {
        return res.json({ ok: true, exists: true, isFile: true, isInpx: true, inpxFiles: [path.basename(resolvedPath)] });
      }
      if (!stat.isDirectory()) {
        return res.json({ ok: false, code: ApiErrorCode.PROBE_PATH_INVALID, error: t('admin.probe.pathInvalid') });
      }
      fs.readdirSync(resolvedPath);
      // Additive: Calibre-библиотека (metadata.db в корне) + число книг в ней.
      const calibre = probeCalibreLibrary(resolvedPath);
      return res.json({
        ok: true,
        exists: true,
        isFile: false,
        isInpx: false,
        inpxFiles: findInpxFiles(resolvedPath, { maxDepth: 2 }),
        isCalibre: Boolean(calibre),
        calibreBooks: calibre ? calibre.books : null
      });
    } catch {
      return res.json({ ok: false, code: ApiErrorCode.PROBE_PATH_UNREADABLE, error: t('admin.probe.pathUnreadable') });
    }
  });

  // --- Sidecar diagnostics ---

  app.get('/api/admin/sidecar/book/:id', requireAdminApi, asyncHandler(async (req, res) => {
    const id = String(req.params.id || '').trim();
    if (!id) {
      return apiFail(res, 400, ApiErrorCode.BOOK_NOT_FOUND, t('book.notFound'));
    }
    const book = getBookById(id);
    if (!book) {
      return apiFail(res, 404, ApiErrorCode.BOOK_NOT_FOUND, t('book.notFound'));
    }
    const root = getSourceRoot(book.sourceId);
    const normalizedArchive = resolveLibraryArchiveRelPath(root, book.archiveName || '');
    const hasLayout = detectFlibustaSidecarLayout(root);
    const keys = coverPrimaryKeysForBook(book);
    const effective = bookFlibustaSidecarEffective(book) === 1;
    let cover = { ok: false, reason: 'not_checked' };
    let review = { ok: false, reason: 'not_checked' };
    let portrait = { ok: false, reason: 'no_primary_author' };
    let bio = { ok: false, reason: 'no_primary_author' };
    let illustrations = { count: 0, firstIndex: null };
    try {
      const details = await getDetailsFull(book);
      cover = details?.cover?.data?.length
        ? { ok: true, contentType: details.cover.contentType, bytes: details.cover.data.length }
        : { ok: false, reason: 'cover_not_found' };
    } catch (error) {
      cover = { ok: false, reason: 'details_error', error: error.message };
    }
    try {
      const html = await readFlibustaBookReviewHtml(book, root);
      review = html && String(html).trim()
        ? { ok: true, length: String(html).length }
        : { ok: false, reason: 'review_not_found' };
    } catch (error) {
      review = { ok: false, reason: 'review_error', error: error.message };
    }
    const primaryAuthor = book.authorsList?.[0] || splitAuthorValues(book.authors || '')[0] || '';
    if (primaryAuthor) {
      try {
        const pic = await readFlibustaAuthorPortraitForAuthorName(primaryAuthor, root);
        portrait = pic?.data?.length
          ? { ok: true, contentType: pic.contentType, bytes: pic.data.length }
          : { ok: false, reason: 'portrait_not_found' };
      } catch (error) {
        portrait = { ok: false, reason: 'portrait_error', error: error.message };
      }
      try {
        const html = await readFlibustaAuthorBioHtml(primaryAuthor, root, book.sourceId);
        bio = html && String(html).trim()
          ? { ok: true, length: String(html).length }
          : { ok: false, reason: 'bio_not_found' };
      } catch (error) {
        bio = { ok: false, reason: 'bio_error', error: error.message };
      }
    }
    try {
      const list = await listFlibustaIllustrationsForBook(root, book);
      illustrations = { count: list.length, firstIndex: list.length ? list[0].index : null };
    } catch {
      illustrations = { count: 0, firstIndex: null };
    }
    const coversArchive = resolveSidecarArchivePath(root, 'covers', normalizedArchive);
    const imagesArchive = resolveSidecarArchivePath(root, 'images', normalizedArchive);
    res.json({
      ok: true,
      source: { id: book.sourceId, root, detectedLayout: hasLayout, effectiveForBook: effective },
      book: { id: book.id, archiveName: book.archiveName, normalizedArchive, fileName: book.fileName, libId: book.libId || '', coverKeys: keys },
      sidecar: { coversArchive: coversArchive || '', imagesArchive: imagesArchive || '' },
      media: { cover, review, portrait, bio, illustrations }
    });
  }));

  app.get('/api/admin/sidecar/author', requireAdminApi, asyncHandler(async (req, res) => {
    const name = String(req.query.name || '').trim();
    if (!name) {
      return apiFail(res, 400, ApiErrorCode.VALIDATION, 'name is required');
    }
    const sourceId = getAuthorFlibustaSourceId(name);
    if (sourceId == null) {
      return res.json({ ok: true, foundInCatalog: false, name });
    }
    const root = getSourceRoot(sourceId);
    const keys = flibustaAuthorKeyCandidates(name);
    let portrait = { ok: false, reason: 'not_found' };
    let bio = { ok: false, reason: 'not_found' };
    for (const key of keys) {
      try {
        const pic = await readFlibustaAuthorPortraitBuffer(key, root);
        if (pic?.data?.length) {
          portrait = { ok: true, key, contentType: pic.contentType, bytes: pic.data.length };
          break;
        }
      } catch { /* continue */ }
    }
    try {
      const html = await readFlibustaAuthorBioHtml(name, root, sourceId);
      bio = html && String(html).trim()
        ? { ok: true, length: String(html).length }
        : { ok: false, reason: 'bio_not_found' };
    } catch (error) {
      bio = { ok: false, reason: 'bio_error', error: error.message };
    }
    res.json({
      ok: true, foundInCatalog: true, name, sourceId, root,
      detectedLayout: detectFlibustaSidecarLayout(root), md5Keys: keys, portrait, bio
    });
  }));

  // --- Monitoring / Operations / Events / Logs ---
  registerAdminMonitoringRoutes(app, { getOperationsSnapshot, getServiceValidation });

  // --- Admin pages ---

  app.get('/admin', requireAdminWeb, (req, res) => {
    const stats = getCachedStats();
    res.send(renderOperations({
      user: req.user, stats, indexStatus: getIndexStatus(),
      operations: getOperationsSnapshot(), flash: String(req.query.flash || ''),
      defaultLocale: getSetting('default_locale') || 'auto',
      dbMemory: getDbMemoryInfo(),
      csrfToken: req.csrfToken || ''
    }));
  });

  /* SQLite page cache + mmap. Applied to this process at once; other cluster workers pick it up on restart. */
  app.post('/admin/settings/db-memory', requireAdminWeb, (req, res) => {
    try {
      const action = String([].concat(req.body.action ?? 'save').pop() || 'save');
      let input;
      if (action === 'reset') input = { cacheMb: '', mmapMb: '' };
      else if (action === 'recommended') input = getDbMemoryInfo().recommended;
      else input = { cacheMb: String(req.body.cacheMb ?? '').trim(), mmapMb: String(req.body.mmapMb ?? '').trim() };
      const applied = saveDbMemorySettings(input);
      logSystemEvent('info', 'admin', 'db memory settings updated', { admin: req.user.username, action, ...applied });
      res.redirect('/admin?flash=' + encodeURIComponent(tp('admin.dbMemory.flashSaved', { cache: applied.cacheMb, mmap: applied.mmapMb })));
    } catch (error) {
      res.redirect('/admin?flash=' + encodeURIComponent(translateKnownErrorMessage(error.message)));
    }
  });

  /** Redirect to the users page with the error attached to one input (shown under that field). */
  const usersFieldRedirect = (res, field, message) => {
    const params = new URLSearchParams();
    if (field) params.set('field', field);
    params.set('fieldError', message);
    return res.redirect('/admin/users?' + params.toString());
  };
  /* Which visible users-form field an account/password validation message belongs to. */
  const userErrorField = (message) => {
    const msg = String(message || '');
    if (/Логин|Username|username/i.test(msg)) return 'username';
    if (/Пароль|password/i.test(msg)) return 'password';
    return '';
  };

  app.get('/admin/users', requireAdminWeb, (req, res) => {
    const stats = getCachedStats();
    const registrationInviteToken = String(getSetting('registration_invite_token') || '').trim();
    const registrationInviteUrl = buildRegistrationInviteUrl(req, registrationInviteToken);
    res.send(renderAdminUsers({
      user: req.user, stats, indexStatus: getIndexStatus(),
      users: listUsers(), flash: String(req.query.flash || ''),
      fieldError: String(req.query.fieldError || ''),
      errorField: String(req.query.field || ''),
      adminCount: countAdminUsers(),
      registrationEnabled: getSetting('allow_registration') === '1',
      registrationInviteToken,
      recaptchaSiteKey: getSetting('recaptcha_site_key'),
      recaptchaSecretKey: decryptValue(getSetting('recaptcha_secret_key')),
      allowAnonymousBrowse: getSetting('allow_anonymous_browse') === '1',
      allowAnonymousDownload: getSetting('allow_anonymous_download') === '1',
      allowAnonymousOpds: getSetting('allow_anonymous_opds') === '1',
      passwordResetEnabled: isPasswordResetEnabled(),
      publicBaseUrl: getPublicBaseUrlSetting(),
      registrationInviteUrl,
      oidc: getOidcSettings(),
      csrfToken: req.csrfToken || ''
    }));
  });

  app.post('/admin/settings/oidc', requireAdminWeb, (req, res) => {
    try {
      const last = (v) => Array.isArray(v) ? v[v.length - 1] : v;
      const secretRaw = String(last(req.body.clientSecret) || '');
      setOidcSettings({
        enabled: isFormFlagEnabled(req.body.enabled),
        issuer: String(last(req.body.issuer) || ''),
        clientId: String(last(req.body.clientId) || ''),
        ...(secretRaw ? { clientSecret: secretRaw } : {}),
        redirectUri: String(last(req.body.redirectUri) || ''),
        scopes: String(last(req.body.scopes) || 'openid profile email'),
        adminClaim: String(last(req.body.adminClaim) || ''),
        adminValue: String(last(req.body.adminValue) || ''),
        usernameClaim: String(last(req.body.usernameClaim) || ''),
        blockLocalRegister: isFormFlagEnabled(req.body.blockLocalRegister),
        requireEmailVerified: isFormFlagEnabled(req.body.requireEmailVerified)
      });
      clearOidcDiscoveryCache();
      logSystemEvent('info', 'admin', 'oidc settings updated', { actor: req.user.username });
      res.redirect('/admin/users?flash=' + encodeURIComponent(t('admin.oidc.saved')));
    } catch (error) {
      res.redirect('/admin/users?flash=' + encodeURIComponent(uiAdminFlashMessage(error)));
    }
  });

  app.get('/admin/update', requireAdminWeb, asyncHandler(async (req, res) => {
    res.send(renderAdminUpdate({
      user: req.user, stats: getCachedStats(), indexStatus: getIndexStatus(),
      operations: getOperationsSnapshot(), csrfToken: req.csrfToken || '',
      portable: { backups: await listPortableBackups(), schedule: getPortableBackupSchedule(), hasPassword: hasBackupPassword() }
    }));
  }));

  app.get('/admin/smtp', requireAdminWeb, (req, res) => {
    res.send(renderAdminSmtp({
      user: req.user, stats: getCachedStats(), indexStatus: getIndexStatus(),
      smtp: getSmtpSettings(),
      passwordResetEnabled: isPasswordResetEnabled(),
      publicBaseUrl: getPublicBaseUrlSetting(),
      flash: String(req.query.flash || ''),
      csrfToken: req.csrfToken || ''
    }));
  });

  app.post('/admin/settings/password-reset', requireAdminWeb, (req, res) => {
    try {
      const last = (v) => Array.isArray(v) ? v[v.length - 1] : v;
      const enabled = last(req.body.enabled) === '1';
      const publicBaseUrl = String(req.body.publicBaseUrl || '').trim().replace(/\/+$/, '');
      setPasswordResetSettings({ enabled, publicBaseUrl });
      logSystemEvent('info', 'admin', enabled ? 'password reset enabled' : 'password reset disabled', { admin: req.user.username });
      res.redirect('/admin/smtp?flash=' + encodeURIComponent(t('admin.smtp.passwordResetSaved')));
    } catch (error) {
      res.redirect('/admin/smtp?flash=' + encodeURIComponent(translateKnownErrorMessage(error.message)));
    }
  });

  registerAdminAppearanceRoutes(app, {
    getCachedStats,
    setSiteName,
    syncTelegramBotProfilePhoto,
    broadcastAppearanceChange: deps.broadcastAppearanceChange,
    renderAdminAppearance,
    renderAdminAppearanceTheme
  });

  registerAdminCommunicationRoutes(app, {
    getCachedStats,
    renderAdminTelegram,
    restartTelegramBot,
    isTelegramBotRunning,
    testAnnounceNewBooksInTelegram
  });

  app.get('/admin/events', requireAdminWeb, (req, res) => {
    const stats = getCachedStats();
    const filters = parseSystemEventsFilters(req.query);
    const result = getRecentSystemEvents({
      page: 1, pageSize: SYSTEM_EVENTS_MAX_COUNT,
      level: filters.level, category: filters.category
    });
    res.send(renderAdminEvents({
      user: req.user, stats, indexStatus: getIndexStatus(),
      events: result.items, total: result.total,
      categories: getSystemEventCategories(), filters,
      retainCount: SYSTEM_EVENTS_RETAIN_COUNT, maxCount: SYSTEM_EVENTS_MAX_COUNT,
      flash: String(req.query.flash || ''), csrfToken: req.csrfToken || ''
    }));
  });

  app.post('/admin/settings/site-name', requireAdminWeb, (req, res) => {
    const rawRedirectTo = String(req.body.redirectTo || '/admin');
    const redirectTo = SAFE_ADMIN_REDIRECTS.has(rawRedirectTo) ? rawRedirectTo : '/admin';
    try {
      /* Язык интерфейса по умолчанию для гостей без Accept-Language / lang-cookie.
         Принимает 'ru' | 'en' | 'auto'. Применяется в i18n.resolveLocale —
         критично для OPDS-клиентов вроде KOReader, которые не шлют Accept-Language. */
      const localeRaw = String(req.body.defaultLocale || '').toLowerCase().trim();
      const locale = (localeRaw === 'ru' || localeRaw === 'en') ? localeRaw : 'auto';
      setSetting('default_locale', locale);
      setDefaultLocale(locale);
      clearPageDataCache();
      logSystemEvent('info', 'settings', 'default locale updated', { actor: req.user.username, defaultLocale: locale });
      res.redirect(`${redirectTo}?flash=` + encodeURIComponent(t('admin.flash.siteNameUpdated')));
    } catch (error) {
      res.redirect(`${redirectTo}?flash=` + encodeURIComponent(translateKnownErrorMessage(error.message)));
    }
  });

  app.post('/admin/settings/inpx', requireAdminWeb, (req, res) => {
    const rawRedirectTo = String(req.body.redirectTo || '/admin');
    const redirectTo = SAFE_ADMIN_REDIRECTS.has(rawRedirectTo) ? rawRedirectTo : '/admin';
    try {
      const inpxFile = String(req.body.inpxFile || '').trim();
      const savedPath = setConfiguredInpxFile(inpxFile);
      clearPageDataCache();
      logSystemEvent('info', 'settings', 'inpx file updated', { actor: req.user.username, inpxFile: savedPath });
      res.redirect(`${redirectTo}?flash=` + encodeURIComponent(tp('admin.flash.inpxPathUpdated', { path: savedPath })));
    } catch (error) {
      res.redirect(`${redirectTo}?flash=` + encodeURIComponent(translateKnownErrorMessage(error.message)));
    }
  });

  app.get('/admin/sources', requireAdminWeb, (req, res) => {
    const stats = getCachedStats();
    // Папка с metadata.db — можно перевести в библиотеку Calibre (stat на источник, только в админке).
    const sources = getSources().map((s) => ({
      ...s,
      calibreConvertible: s.type === 'folder' && isCalibreLibraryDir(s.path),
      scanReport: getSourceScanReport(s.id)
    }));
    res.send(renderAdminSources({
      user: req.user, stats, indexStatus: getIndexStatus(), sources,
      flash: String(req.query.flash || ''), csrfToken: req.csrfToken || '',
      scanIntervalHours: getSchedulerIntervalHours(),
      scanSchedule: getScheduleConfig(),
      scanScheduleNextRunAt: getNextRunAt(),
      scanScheduleLog: getScheduleLog(10),
      folderWatch: { config: getFolderWatchConfig(), status: readFolderWatchStatus(getMeta) },
      coverWidth: Number(getSetting('cover_max_width')) || config.coverMaxWidth,
      coverHeight: Number(getSetting('cover_max_height')) || config.coverMaxHeight,
      coverQuality: Number(getSetting('cover_quality')) || config.coverQuality
    }));
  });

  app.post('/admin/sources/add', requireAdminWeb, (req, res) => {
    const isJson = req.headers.accept?.includes('application/json');
    try {
      const name = String(req.body.name || '').trim();
      const type = ['inpx', 'calibre'].includes(req.body.type) ? req.body.type : 'folder';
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
      // Форма «серия = папка» шлёт folder_series_form=1 и галочку folder_series=1 (снятая галочка не приходит).
      const folderSeries = req.body.folder_series_form !== undefined ? String(req.body.folder_series) === '1' : undefined;
      updateSource(id, { name, enabled, calibreTags, folderSeries });
      reconcileFolderWatchers();
      if (enabled !== undefined) {
        await refreshCatalogBookCounts();
      }
      clearArchiveReadCaches();
      clearPageDataCache();
      markLibraryDedupProjectionStale();
      logSystemEvent('info', 'settings', 'source updated', { actor: req.user.username, sourceId: id, calibreTags, folderSeries });
      const flashKey = calibreTags !== undefined
        ? 'admin.sources.calibreTagsSaved'
        : folderSeries !== undefined ? 'admin.sources.folderSeriesSaved' : 'admin.sources.flashUpdated';
      res.redirect('/admin/sources?flash=' + encodeURIComponent(t(flashKey)));
    } catch (error) {
      res.redirect('/admin/sources?flash=' + encodeURIComponent(translateKnownErrorMessage(error.message)));
    }
  }));

  app.post('/api/admin/sources/:id/edit', requireAdminApi, (req, res) => {
    try {
      const id = Number(req.params.id);
      const name = req.body.name !== undefined ? String(req.body.name).trim() : undefined;
      const sourcePath = req.body.path !== undefined ? String(req.body.path).trim() : undefined;
      if (name === '' || sourcePath === '') {
        return apiFail(res, 400, ApiErrorCode.PROBE_PATH_REQUIRED, t('admin.probe.pathRequired'));
      }
      if (sourcePath) {
        const resolvedPath = path.resolve(sourcePath);
        if (!fs.existsSync(resolvedPath)) {
          return res.status(400).json({ ok: false, error: t('admin.probe.pathMissing') });
        }
      }
      const source = updateSource(id, { name, path: sourcePath });
      clearArchiveReadCaches();
      clearPageDataCache();
      logSystemEvent('info', 'settings', 'source edited', { actor: req.user?.username || 'admin', sourceId: id });
      res.json({ ok: true, source });
    } catch (error) {
      return apiFail(res, 500, ApiErrorCode.INTERNAL, translateKnownErrorMessage(error.message));
    }
  });

  app.get('/api/admin/sources/:id/check-path', requireAdminApi, (req, res) => {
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
        if (fs.existsSync(resolvedPath)) {
          const stat = fs.statSync(resolvedPath);
          exists = true;
          isDirectory = stat.isDirectory();
          isFile = stat.isFile();
          if (isDirectory) {
            fileCount = fs.readdirSync(resolvedPath).length;
          }
        }
      } catch {
        /* ignore */
      }
      res.json({ ok: true, exists, isDirectory, isFile, fileCount, path: resolvedPath });
    } catch (error) {
      return apiFail(res, 500, ApiErrorCode.INTERNAL, translateKnownErrorMessage(error.message));
    }
  });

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

      // Run deletion in background after sending response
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
          const detached = forceDetachSourceRowUnsafe(id);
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
        invalidateDuplicatesCache();
        invalidateAllRecommendations();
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

  /*
   * Папочный источник с metadata.db → библиотека Calibre: тип меняется, сразу запускается полный проход,
   * который переносит пользовательские данные со старых книг (id = путь) на книги Calibre (calibre-indexer.js).
   */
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
      // Не запустилась (другой воркер индексирует) — метка перевода остаётся, следующий проход будет полным.
      back(tp(started ? 'admin.sources.convertCalibreStarted' : 'admin.sources.convertCalibreQueued', { name: source.name }));
    } catch (error) {
      back(translateKnownErrorMessage(error.message));
    }
  });

  app.post('/admin/sources/:id/reindex', requireAdminWeb, (req, res) => {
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
      const started = startSourceIndexing(id, force);
      if (!started) {
        return res.redirect('/admin/sources?flash=' + encodeURIComponent(t('admin.reindexAlreadyRunning')));
      }
      clearPageDataCache();
      logSystemEvent('info', 'operations', `source reindex started (${force ? 'full' : 'incremental'})`, { actor: req.user.username, source: source.name });
      if (req.headers.accept?.includes('application/json')) return res.json({ ok: true, sourceId: id, mode: force ? 'full' : 'incremental' });
      res.redirect('/admin/sources?flash=' + encodeURIComponent(tp('admin.sources.flashReindex', { name: source.name })));
    } catch (error) {
      if (req.headers.accept?.includes('application/json')) {
        return apiFail(res, 500, ApiErrorCode.INTERNAL, translateKnownErrorMessage(error.message));
      }
      res.redirect('/admin/sources?flash=' + encodeURIComponent(translateKnownErrorMessage(error.message)));
    }
  });

  // --- User management ---

  app.post('/admin/users/create', requireAdminWeb, (req, res) => {
    try {
      const username = readAdminAccountUsername(req.body);
      const password = String(req.body.newPassword || req.body.password || '');
      const role = req.body.role === 'admin' ? 'admin' : 'user';
      if (!username) {
        return usersFieldRedirect(res, 'username', t('admin.users.flashNeedCredentials'));
      }
      if (!password) {
        return usersFieldRedirect(res, 'password', t('admin.users.flashNeedCredentials'));
      }
      if (getUserByUsername(username)) {
        return usersFieldRedirect(res, 'username', tp('admin.users.flashExists', { username }));
      }
      upsertUser({ username, password, role });
      logSystemEvent('info', 'auth', 'user created', { actor: req.user.username, username, role });
      res.redirect('/admin/users?flash=' + encodeURIComponent(tp('admin.users.flashSaved', { username })));
    } catch (error) {
      const message = translateKnownErrorMessage(error.message);
      const field = userErrorField(error.message);
      if (field) return usersFieldRedirect(res, field, message);
      res.redirect('/admin/users?flash=' + encodeURIComponent(message));
    }
  });

  app.post('/admin/users/update', requireAdminWeb, (req, res) => {
    try {
      const username = readAdminAccountUsername(req.body);
      const password = readAdminUserField(req.body, username, 'newPassword') || String(req.body.password || '');
      const role = req.body.role === 'admin' ? 'admin' : 'user';
      if (!username) {
        return res.redirect('/admin/users?flash=' + encodeURIComponent(t('admin.users.flashUpdateMissing')));
      }
      const existing = getUserByUsername(username);
      if (!existing) {
        return res.redirect('/admin/users?flash=' + encodeURIComponent(t('validation.userNotFound')));
      }
      const rawTelegramId = readAdminUserField(req.body, username, 'accountTelegramId')
        || readAdminUserField(req.body, username, 'telegramId');
      const prevTelegramId = String(existing.telegramId ?? '').trim();
      const rawEreaderEmail = readAdminUserField(req.body, username, 'accountEreaderEmail')
        || readAdminUserField(req.body, username, 'ereaderEmail');
      const scopedField = (base) => adminUserFieldKey(base, username);
      if (rawEreaderEmail && !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(rawEreaderEmail)) {
        return usersFieldRedirect(res, scopedField('accountEreaderEmail'), translateKnownErrorMessage('Invalid email'));
      }
      const rawAccountEmail = readAdminUserField(req.body, username, 'accountEmail');
      try {
        assertAccountEmailAvailable(username, rawAccountEmail);
      } catch (error) {
        return usersFieldRedirect(res, scopedField('accountEmail'), translateKnownErrorMessage(error.message));
      }
      if (rawTelegramId !== prevTelegramId && rawTelegramId) {
        const normalizedTg = normalizeTelegramId(rawTelegramId);
        if (!normalizedTg) {
          return usersFieldRedirect(res, scopedField('accountTelegramId'), translateKnownErrorMessage('Invalid Telegram ID'));
        }
        const owner = getUserByTelegramId(normalizedTg);
        if (owner && owner.username !== username) {
          return usersFieldRedirect(res, scopedField('accountTelegramId'),
            translateKnownErrorMessage('This Telegram account is already linked to another user'));
        }
      }
      updateUser({ username, password, role });
      invalidateSessionUserCache(username);
      if (isAdminUserScopedFieldsReady(req.body, username)) {
        if (rawTelegramId !== prevTelegramId) {
          setUserTelegramId(username, rawTelegramId);
        }
        const prevEreaderEmail = String(getEreaderEmail(username) || '').trim();
        if (rawEreaderEmail !== prevEreaderEmail) {
          setUserEreaderEmail(username, rawEreaderEmail);
        }
        if (rawAccountEmail.toLowerCase() !== String(existing.email || '').trim().toLowerCase()) {
          setUserAccountEmail(username, rawAccountEmail);
        }
      }
      setUserTelegramBotAllowed(username, isFormFlagEnabled(req.body.telegramBotAllowed));
      setUserEreaderEmailAllowed(username, isFormFlagEnabled(req.body.ereaderEmailAllowed));
      logSystemEvent('info', 'auth', 'user updated', {
        actor: req.user.username,
        username,
        role,
        passwordChanged: Boolean(password),
        telegramBotAllowed: isFormFlagEnabled(req.body.telegramBotAllowed),
        ereaderEmailAllowed: isFormFlagEnabled(req.body.ereaderEmailAllowed),
      });
      res.redirect('/admin/users?flash=' + encodeURIComponent(tp('admin.users.flashUpdated', { username })));
    } catch (error) {
      const message = translateKnownErrorMessage(error.message);
      const field = userErrorField(error.message);
      if (field === 'password') {
        return usersFieldRedirect(res, adminUserFieldKey('newPassword', readAdminAccountUsername(req.body)), message);
      }
      res.redirect('/admin/users?flash=' + encodeURIComponent(message));
    }
  });

  app.post('/admin/users/delete', requireAdminWeb, (req, res) => {
    try {
      const username = readAdminAccountUsername(req.body);
      if (!username) {
        return res.redirect('/admin/users?flash=' + encodeURIComponent(t('admin.users.flashDeleteMissing')));
      }
      if (username === req.user.username) {
        return res.redirect('/admin/users?flash=' + encodeURIComponent(t('admin.users.flashCannotDeleteSelf')));
      }
      deleteUser(username);
      invalidateSessionUserCache(username);
      logSystemEvent('info', 'auth', 'user deleted', { actor: req.user.username, username });
      res.redirect('/admin/users?flash=' + encodeURIComponent(tp('admin.users.flashDeleted', { username })));
    } catch (error) {
      res.redirect('/admin/users?flash=' + encodeURIComponent(translateKnownErrorMessage(error.message)));
    }
  });

  app.post('/admin/users/block', requireAdminWeb, (req, res) => {
    try {
      const username = readAdminAccountUsername(req.body);
      const action = String(req.body.action || '');
      if (!username) {
        return res.redirect('/admin/users?flash=' + encodeURIComponent(t('admin.users.flashBlockMissing')));
      }
      if (username === req.user.username) {
        return res.redirect('/admin/users?flash=' + encodeURIComponent(t('admin.users.flashCannotBlockSelf')));
      }
      if (action === 'unblock') {
        unblockUser(username);
        invalidateSessionUserCache(username);
        logSystemEvent('info', 'admin', 'user unblocked', { actor: req.user.username, username });
        res.redirect('/admin/users?flash=' + encodeURIComponent(tp('admin.users.flashUnblocked', { username })));
      } else {
        blockUser(username);
        invalidateSessionUserCache(username);
        logSystemEvent('info', 'admin', 'user blocked', { actor: req.user.username, username });
        res.redirect('/admin/users?flash=' + encodeURIComponent(tp('admin.users.flashBlocked', { username })));
      }
    } catch (error) {
      res.redirect('/admin/users?flash=' + encodeURIComponent(translateKnownErrorMessage(error.message)));
    }
  });

  // --- Operations, Backups, Updates, Duplicates, Content/Conversion ---
  registerAdminOperationsRoutes(app, {
    operationsState,
    getOperationsSnapshot,
    clearBookDetailsCache,
    buildPublicSettingsExport,
    runRepairMetadata,
    gracefulExit
  });
  registerAdminDuplicatesRoutes(app, { operationsState, getCachedStats, renderAdminDuplicates });
  registerAdminConversionContentRoutes(app, { getCachedStats, renderAdminContent });
}
