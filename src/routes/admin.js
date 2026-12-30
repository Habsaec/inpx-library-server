import { registerSetupRoutes } from './admin/setup.js';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from '../config.js';
import { t, tp, getLocale, translateKnownErrorMessage, setDefaultLocale } from '../i18n.js';
import { ApiErrorCode, apiFail } from '../api-errors.js';
import { requireAdminWeb, requireAdminApi } from '../middleware/auth.js';
import { clearPageDataCache } from '../services/cache.js';
import { clearCoverThumbMemoryCache, clearCoverThumbDiskCache } from '../services/cover.js';
import { resolvePublicBaseUrl } from '../services/password-reset.js';
import {
  logSystemEvent, getSystemEventCategories, parseSystemEventsFilters, flushSystemEventsQueue, getRecentSystemEvents
} from '../services/system-events.js';
import { restartScanScheduler, getScheduleConfig, getNextRunAt, parseScheduleForm } from '../services/scheduler.js';
import { reconcileFolderWatchers } from '../services/folder-watcher.js';
import {
  setSetting, getSetting, isGuestReadingEnabled, guestSamplesOnly, encryptValue, decryptValue, getSources,
  getSmtpSettings, hasAdminUser, listUsers, countAdminUsers,
  getAdminUserActivity,
  getUserActivityLog, flushUserActivityLog,
  isPasswordResetEnabled, getPublicBaseUrlSetting, setPasswordResetSettings,
  getOidcSettings, setOidcSettings,
  getScheduleLog, getDbMemoryInfo, saveDbMemorySettings, DB_MEMORY_LIMITS
} from '../db.js';
import {
  getBookById, getIndexStatus, getConfiguredInpxFile, setConfiguredInpxFile,
  getSourceRoot, getAuthorFlibustaSourceId, startBackgroundIndexing, splitAuthorValues
} from '../inpx.js';
import {
  detectFlibustaSidecarLayout, resolveLibraryArchiveRelPath, resolveSidecarArchivePath,
  coverPrimaryKeysForBook, flibustaAuthorKeyCandidates,
  readFlibustaAuthorPortraitBuffer, readFlibustaBookReviewHtml,
  readFlibustaAuthorPortraitForAuthorName, readFlibustaAuthorBioHtml,
  listFlibustaIllustrationsForBook
} from '../flibusta-sidecar.js';
import { Worker } from 'node:worker_threads';
import { createTaskLimiter, isServerBusyError } from '../services/heavy-task-limiter.js';
import { clearOidcDiscoveryCache } from '../services/oidc.js';
import { SYSTEM_EVENTS_MAX_COUNT, SYSTEM_EVENTS_RETAIN_COUNT, SAFE_ADMIN_REDIRECTS } from '../constants.js';
import {
  listPortableBackups, getPortableBackupSchedule, hasBackupPassword
} from '../services/portable-backup-store.js';
import { isRunningInDocker } from '../services/self-update.js';
import {
  isDebugLoggingEnabled, setDebugLoggingEnabled, readRuntimeLogTail
} from '../services/runtime-logs.js';
import { buildDiagnosticReport } from '../services/diagnostics.js';
import { asyncHandler } from '../utils/async-handler.js';
import { registerAdminDuplicatesRoutes } from './admin/duplicates.js';
import { registerAdminConversionContentRoutes } from './admin/conversion-content.js';
import { registerAdminMonitoringRoutes } from './admin/monitoring.js';
import { registerAdminCommunicationRoutes } from './admin/communications.js';
import { registerAdminAppearanceRoutes, uiAdminFlashMessage } from './admin/appearance.js';
import { registerAdminOperationsRoutes } from './admin/operations.js';
import { registerAdminSourcesRoutes } from './admin/sources.js';
import { registerAdminUsersRoutes, isAdminUserScopedFieldsReady } from './admin/users.js';
import { ADMIN_HELP_LEVELS, ADMIN_HELP_SECTIONS, getAdminHelpModel } from '../help/admin-help-schema.js';
import { renderAdminHelp as defaultRenderAdminHelp } from '../templates/admin/help.js';

export { isAdminUserScopedFieldsReady };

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
  return res.redirect('/admin/users?flash=' + encodeURIComponent(flash) + '#access');
}

function isFormFlagEnabled(value) {
  const raw = lastFormFieldValue(value);
  return raw === '1' || raw === 1 || raw === true;
}

// Self-update состояние и логика вынесены в services/self-update.js.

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
      renderAdminAppearance, renderAdminAppearanceTheme,
      renderAdminHelp = defaultRenderAdminHelp
    }
  } = deps;

  registerSetupRoutes(app, deps, buildRegistrationInviteUrl);

  // --- Settings (web form POSTs) ---

  app.post('/admin/settings/registration', requireAdminWeb, (req, res) => {
    try {
      const enabled = req.body.enabled === '1';
      setSetting('allow_registration', enabled ? '1' : '0');
      logSystemEvent('info', 'admin', enabled ? 'registration enabled' : 'registration disabled', { admin: req.user.username });
      res.redirect('/admin/users#access');
    } catch (error) {
      res.redirect('/admin/users?flash=' + encodeURIComponent(translateKnownErrorMessage(error.message)) + '#access');
    }
  });

  app.post('/admin/settings/password-policy', requireAdminWeb, (req, res) => {
    try {
      const enabled = lastFormFieldValue(req.body.enabled) === '1';
      setSetting('relaxed_user_passwords', enabled ? '1' : '0');
      logSystemEvent('info', 'admin', enabled ? 'relaxed user passwords enabled' : 'relaxed user passwords disabled', {
        admin: req.user.username
      });
      res.redirect('/admin/users?flash=' + encodeURIComponent(t(enabled ? 'admin.flash.relaxedPasswordsEnabled' : 'admin.flash.relaxedPasswordsDisabled')) + '#access');
    } catch (error) {
      res.redirect('/admin/users?flash=' + encodeURIComponent(translateKnownErrorMessage(error.message)) + '#access');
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
      const read = last(req.body.allow_anonymous_read) === '1' ? '1' : '0';
      const download = last(req.body.allow_anonymous_download) === '1' ? '1' : '0';
      const opds = last(req.body.allow_anonymous_opds) === '1' ? '1' : '0';
      // Preserve the restriction on posts from older admin pages.
      if (req.body.anonymous_samples_only != null) {
        setSetting('anonymous_samples_only', last(req.body.anonymous_samples_only) === '1' ? '1' : '0');
      }
      setSetting('allow_anonymous_browse', browse);
      // Older forms omit this field. Preserve their current reading policy.
      if (req.body.allow_anonymous_read != null) setSetting('allow_anonymous_read', read);
      setSetting('allow_anonymous_download', download);
      setSetting('allow_anonymous_opds', opds);
      setAllowAnonymousDownload(download === '1');
      clearPageDataCache();
      logSystemEvent('info', 'admin', 'anonymous access settings updated', { admin: req.user.username, browse, read: isGuestReadingEnabled(), samplesOnly: guestSamplesOnly(), download, opds });
      res.redirect('/admin/users?flash=' + encodeURIComponent(t('admin.flash.anonymousSaved')) + '#access');
    } catch (error) {
      res.redirect('/admin/users?flash=' + encodeURIComponent(translateKnownErrorMessage(error.message)) + '#access');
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
      res.redirect('/admin/users?recaptcha=saved#access');
    } catch (error) {
      res.redirect('/admin/users?flash=' + encodeURIComponent(translateKnownErrorMessage(error.message)) + '#access');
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
      res.redirect('/admin/sources?flash=' + encodeURIComponent(hours ? `Scan interval: ${hours}h` : 'Scan scheduler disabled') + '#automation');
    } catch (error) {
      res.redirect('/admin/sources?flash=' + encodeURIComponent(translateKnownErrorMessage(error.message)) + '#automation');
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
      if (req.body.setup === '1') return res.redirect(303, '/admin/setup');
      res.redirect('/admin/sources?flash=' + encodeURIComponent(t('admin.schedule.flashSaved') || 'Schedule saved') + '#automation');
    } catch (error) {
      res.redirect('/admin/sources?flash=' + encodeURIComponent(translateKnownErrorMessage(error.message)) + '#automation');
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
      res.redirect('/admin/sources?flash=' + encodeURIComponent(t('admin.sources.watch.flashSaved')) + '#automation');
    } catch (error) {
      res.redirect('/admin/sources?flash=' + encodeURIComponent(translateKnownErrorMessage(error.message)) + '#automation');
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

  app.post('/admin/settings/covers', requireAdminWeb, async (req, res) => {
    try {
      const width = Math.max(32, Math.min(1200, Math.floor(Number(req.body.width) || 220)));
      const height = Math.max(32, Math.min(1600, Math.floor(Number(req.body.height) || 320)));
      const quality = Math.max(1, Math.min(100, Math.floor(Number(req.body.quality) || 86)));
      setSetting('cover_max_width', String(width));
      setSetting('cover_max_height', String(height));
      setSetting('cover_quality', String(quality));
      clearCoverThumbMemoryCache();
      await clearCoverThumbDiskCache();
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

  app.post('/api/sources/probe', requireAdminApi, asyncHandler(async (req, res) => {
    const probePath = String(req.body.path || '').trim();
    if (!probePath) {
      return res.json({ ok: false, code: ApiErrorCode.PROBE_PATH_REQUIRED, error: t('admin.probe.pathRequired') });
    }
    const resolvedPath = path.resolve(probePath);
    try {
      const stat = await fs.promises.stat(resolvedPath).catch(error => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
        throw error;
      });
      if (!stat) return res.json({ ok: true, exists: false });
      if (stat.isFile() && resolvedPath.toLowerCase().endsWith('.inpx')) {
        return res.json({ ok: true, exists: true, isFile: true, isInpx: true, inpxFiles: [path.basename(resolvedPath)] });
      }
      if (stat.isFile()) {
        const { isMetabibFilePath } = await import('../metabib-indexer.js');
        if (await isMetabibFilePath(resolvedPath)) {
          return res.json({
            ok: true, exists: true, isFile: true, isInpx: false, isMetabib: true,
            inpxFiles: []
          });
        }
      }
      if (!stat.isDirectory()) {
        return res.json({ ok: false, code: ApiErrorCode.PROBE_PATH_INVALID, error: t('admin.probe.pathInvalid') });
      }
      const { calibre, inpxFiles } = await probeLimiter.run(() => probeDirectory(resolvedPath));
      return res.json({
        ok: true,
        exists: true,
        isFile: false,
        isInpx: false,
        inpxFiles,
        isCalibre: Boolean(calibre),
        calibreBooks: calibre ? calibre.books : null
      });
    } catch (error) {
      if (isServerBusyError(error)) throw error;
      return res.json({ ok: false, code: ApiErrorCode.PROBE_PATH_UNREADABLE, error: t('admin.probe.pathUnreadable') });
    }
  }));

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

  /* SQLite page cache + mmap. Peers reload both values via settings-changed. */
  app.post('/admin/settings/db-memory', requireAdminWeb, (req, res) => {
    try {
      const action = String([].concat(req.body.action ?? 'save').pop() || 'save');
      let input;
      if (action === 'reset') input = { cacheMb: '', mmapMb: '' };
      else if (action === 'recommended') input = getDbMemoryInfo().recommended;
      else {
        const { cacheMb, mmapMb } = req.body;
        const valid = (value, min, max) => typeof value === 'string' && /^\d+$/.test(value.trim()) &&
          Number(value) >= min && Number(value) <= max;
        const L = DB_MEMORY_LIMITS;
        if (action !== 'save' || !valid(cacheMb, L.cacheMinMb, L.cacheMaxMb) ||
            !valid(mmapMb, L.mmapMinMb, L.mmapMaxMb)) {
          return res.redirect('/admin?flash=' + encodeURIComponent(t('admin.dbMemory.invalid')));
        }
        input = { cacheMb, mmapMb };
      }
      const applied = saveDbMemorySettings(input);
      logSystemEvent('info', 'admin', 'db memory settings updated', { admin: req.user.username, action, ...applied });
      res.redirect('/admin?flash=' + encodeURIComponent(tp('admin.dbMemory.flashSaved', { cache: applied.cacheMb, mmap: applied.mmapMb })));
    } catch (error) {
      res.redirect('/admin?flash=' + encodeURIComponent(translateKnownErrorMessage(error.message)));
    }
  });

  app.get('/admin/users', requireAdminWeb, asyncHandler(async (req, res) => {
    await flushUserActivityLog();
    if (res.destroyed) return;
    const stats = getCachedStats();
    const registrationInviteToken = String(getSetting('registration_invite_token') || '').trim();
    const registrationInviteUrl = buildRegistrationInviteUrl(req, registrationInviteToken);
    const filterQ = String(req.query.q || '').trim();
    const roleRaw = String(req.query.role || '').trim();
    const filterRole = roleRaw === 'admin' || roleRaw === 'user' ? roleRaw : '';
    const statusRaw = String(req.query.status || '').trim();
    const filterStatus = statusRaw === 'active' || statusRaw === 'blocked' ? statusRaw : '';
    const allUsers = listUsers();
    const qLower = filterQ.toLowerCase();
    const filteredUsers = allUsers.filter((account) => {
      if (filterRole && account.role !== filterRole) return false;
      if (filterStatus === 'blocked' && !account.blocked) return false;
      if (filterStatus === 'active' && account.blocked) return false;
      if (qLower) {
        const haystack = [account.username, account.email, account.ereaderEmail, account.telegramId]
          .map((value) => String(value || '').toLowerCase())
          .join('\n');
        if (!haystack.includes(qLower)) return false;
      }
      return true;
    });
    const statsLogUser = String(req.query.statsLogUser || '').trim();
    const requestedSelected = String(req.query.selected || statsLogUser || '').trim();
    const explicitMatch = requestedSelected
      ? (filteredUsers.find((account) => account.username === requestedSelected)
        || allUsers.find((account) => account.username === requestedSelected)
        || null)
      : null;
    const selectedAccount = explicitMatch || filteredUsers[0] || null;
    const explicitSelected = Boolean(explicitMatch);
    const sectionRaw = String(req.query.section || '').trim();
    const hasLegacyLogQuery = Boolean(statsLogUser || req.query.statsLogPage);
    const selectedSection = ['account', 'activity', 'books'].includes(sectionRaw)
      ? sectionRaw
      : (hasLegacyLogQuery ? 'activity' : 'account');
    const bookTabRaw = String(req.query.bookTab || '').trim();
    const selectedBookTab = ['reading', 'read', 'downloaded'].includes(bookTabRaw) ? bookTabRaw : 'reading';
    const activityLogPage = Math.max(1, Math.trunc(Number(req.query.statsLogPage)) || 1);
    const selectedActivityDetail = selectedAccount ? getAdminUserActivity(selectedAccount.username, 50) : null;
    const selectedActivityLog = selectedAccount
      ? getUserActivityLog(selectedAccount.username, { page: activityLogPage })
      : null;
    res.send(renderAdminUsers({
      user: req.user, stats, indexStatus: getIndexStatus(),
      users: filteredUsers,
      totalUsersCount: allUsers.length,
      filters: { q: filterQ, role: filterRole, status: filterStatus },
      selectedUser: selectedAccount,
      selectedUsername: selectedAccount?.username || '',
      explicitSelected,
      selectedSection,
      selectedBookTab,
      selectedActivityDetail,
      selectedActivityLog,
      flash: String(req.query.flash || ''),
      fieldError: String(req.query.fieldError || ''),
      errorField: String(req.query.field || ''),
      adminCount: countAdminUsers(),
      registrationEnabled: getSetting('allow_registration') === '1',
      relaxedUserPasswords: getSetting('relaxed_user_passwords') === '1',
      registrationInviteToken,
      recaptchaSiteKey: getSetting('recaptcha_site_key'),
      recaptchaSecretKey: decryptValue(getSetting('recaptcha_secret_key')),
      allowAnonymousBrowse: getSetting('allow_anonymous_browse') === '1',
      allowAnonymousRead: isGuestReadingEnabled(),
      anonymousSamplesOnly: guestSamplesOnly(),
      allowAnonymousDownload: getSetting('allow_anonymous_download') === '1',
      allowAnonymousOpds: getSetting('allow_anonymous_opds') === '1',
      passwordResetEnabled: isPasswordResetEnabled(),
      publicBaseUrl: getPublicBaseUrlSetting(),
      registrationInviteUrl,
      oidc: getOidcSettings(),
      csrfToken: req.csrfToken || ''
    }));
  }));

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
      res.redirect('/admin/users?flash=' + encodeURIComponent(t('admin.oidc.saved')) + '#sso');
    } catch (error) {
      res.redirect('/admin/users?flash=' + encodeURIComponent(uiAdminFlashMessage(error)) + '#sso');
    }
  });

  app.get('/admin/update', requireAdminWeb, asyncHandler(async (req, res) => {
    res.send(renderAdminUpdate({
      user: req.user, stats: getCachedStats(), indexStatus: getIndexStatus(),
      operations: getOperationsSnapshot(), csrfToken: req.csrfToken || '',
      inDocker: isRunningInDocker(),
      portable: { backups: await listPortableBackups(), schedule: getPortableBackupSchedule(), hasPassword: hasBackupPassword() }
    }));
  }));

  app.get('/admin/smtp', requireAdminWeb, (req, res) => {
    const { pass: smtpPassword, ...smtpPublic } = getSmtpSettings();
    res.send(renderAdminSmtp({
      user: req.user, stats: getCachedStats(), indexStatus: getIndexStatus(),
      smtp: { ...smtpPublic, hasPassword: Boolean(smtpPassword) },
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
      if (enabled && !publicBaseUrl && !config.publicBaseUrl) {
        return res.redirect('/admin/smtp?flash=' + encodeURIComponent(t('admin.smtp.publicBaseUrlRequired')));
      }
      if (publicBaseUrl) {
        let url;
        try {
          url = new URL(publicBaseUrl);
        } catch {
          return res.redirect('/admin/smtp?flash=' + encodeURIComponent(t('admin.smtp.publicBaseUrlRequired')));
        }
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
          return res.redirect('/admin/smtp?flash=' + encodeURIComponent(t('admin.smtp.publicBaseUrlRequired')));
        }
      }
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

  setDebugLoggingEnabled(getSetting('debug_logging') === '1');

  app.get('/admin/events', requireAdminWeb, asyncHandler(async (req, res) => {
    await flushSystemEventsQueue();
    if (res.destroyed) return;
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
      debugLogging: isDebugLoggingEnabled(),
      flash: String(req.query.flash || ''), csrfToken: req.csrfToken || ''
    }));
  }));

  app.get('/admin/help', requireAdminWeb, (req, res) => {
    const locale = getLocale();
    const helpModel = getAdminHelpModel(locale);
    const validSections = new Set(
      (Array.isArray(ADMIN_HELP_SECTIONS) && ADMIN_HELP_SECTIONS.length
        ? ADMIN_HELP_SECTIONS.map((item) => (typeof item === 'string' ? item : item?.id))
        : (helpModel?.sections || []).map((section) => section.id)
      ).filter(Boolean)
    );
    const validLevels = new Set(Array.isArray(ADMIN_HELP_LEVELS) ? ADMIN_HELP_LEVELS : ['core', 'optional', 'advanced']);
    const rawSection = String(req.query.section || '').trim();
    const activeSection = rawSection === 'all'
      ? 'all'
      : (validSections.has(rawSection) ? rawSection : (helpModel?.sections?.[0]?.id || 'overview'));
    const rawLevel = String(req.query.level || '').trim();
    const activeLevel = validLevels.has(rawLevel) ? rawLevel : 'all';
    const searchQuery = String(req.query.q || '').trim().slice(0, 120);
    res.send(renderAdminHelp({
      user: req.user,
      stats: getCachedStats(),
      indexStatus: getIndexStatus(),
      helpModel,
      activeSection,
      activeLevel,
      searchQuery,
      flash: String(req.query.flash || ''),
      csrfToken: req.csrfToken || ''
    }));
  });

  app.post('/admin/diagnostics/debug-logging', requireAdminWeb, (req, res) => {
    const enabled = lastFormFieldValue(req.body?.debug_logging) === '1';
    setSetting('debug_logging', enabled ? '1' : '0');
    setDebugLoggingEnabled(enabled);
    logSystemEvent('info', 'admin', enabled ? 'debug logging enabled' : 'debug logging disabled', { admin: req.user.username });
    res.redirect('/admin/events?flash=' + encodeURIComponent(t(enabled ? 'admin.diagnostics.debugEnabled' : 'admin.diagnostics.debugDisabled')));
  });

  app.get('/admin/diagnostics/download', requireAdminWeb, asyncHandler(async (req, res) => {
    await flushSystemEventsQueue();
    if (res.destroyed) return;
    const stats = getCachedStats();
    const ops = getOperationsSnapshot();
    const eventsResult = getRecentSystemEvents({ page: 1, pageSize: 100 });
    const report = buildDiagnosticReport({
      appVersion: ops.appVersion || '?',
      inDocker: isRunningInDocker(),
      debugLogging: isDebugLoggingEnabled(),
      stats: { ...stats, totalSources: getSources().length },
      recentEvents: eventsResult.items || [],
      runtimeLogTail: readRuntimeLogTail(256 * 1024),
    });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    res.setHeader('Content-Disposition', `attachment; filename="inpx-diagnostics-${stamp}.txt"`);
    res.type('text/plain; charset=utf-8');
    res.send(report);
  }));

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

  // --- Sources, Users, Operations, Duplicates, Content/Conversion ---
  registerAdminSourcesRoutes(app, {
    operationsState,
    getCachedStats,
    renderAdminSources,
    onCoverToolsInstalled: deps.onCoverToolsInstalled,
    broadcastSettingsChanged: deps.broadcastSettingsChanged
  });
  registerAdminUsersRoutes(app);
  registerAdminOperationsRoutes(app, {
    operationsState,
    getOperationsSnapshot,
    clearBookDetailsCache,
    buildPublicSettingsExport,
    runRepairMetadata,
    gracefulExit,
    setSiteName,
    setAllowAnonymousDownload,
    broadcastSettingsChanged: deps.broadcastSettingsChanged,
    broadcastPortableRestore: deps.broadcastPortableRestore
  });
  registerAdminDuplicatesRoutes(app, { operationsState, getCachedStats, renderAdminDuplicates, broadcastSettingsChanged: deps.broadcastSettingsChanged });
  registerAdminConversionContentRoutes(app, {
    getCachedStats,
    renderAdminContent,
    broadcastSettingsChanged: deps.broadcastSettingsChanged
  });
}

const probeLimiter = createTaskLimiter({ name: 'probe', max: 1, maxQueue: 8, timeoutMs: 30_000 });

// A recursive NAS scan and opening Calibre metadata.db can both block for seconds.
function probeDirectory(dir) {
  return new Promise((resolve, reject) => {
    const thread = new Worker(new URL('../services/source-probe-worker.js', import.meta.url), { workerData: dir });
    thread.once('message', resolve);
    thread.once('error', reject);
    thread.once('exit', () => reject(new Error('Source probe stopped without a result')));
  });
}
