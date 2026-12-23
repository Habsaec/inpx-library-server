import { adminFormResult } from './form-result.js';
import express from 'express';
import { getConfiguredDownloadFormats, getFb2cngConvertibleFormats, setDisabledDownloadFormats, normalizeDownloadFilenameTemplate } from '../../download-formats.js';
import { normalizeDownloadFilenameStyle, setDownloadFilenameStyle } from '../../download-filename.js';
import { normalizeFb2WebpMode, setFb2WebpMode } from '../../fb2-webp-images.js';
import {
  parseFb2cngOptionsSetting, fb2cngOptionsFromForm, diffFb2cngOptions, validateFb2cngOptions,
  getFb2cngTemplateDefaults, getFb2cngVersion, resetFb2cngVersionCache, writeCurrentConfigForCheck,
  saveVignetteImage, gcVignetteImages, ensureFb2cngBuiltinCss, saveFontFile, getFontLabel, FONT_MAX_BYTES
} from '../../fb2cng-options.js';
import { buildConversionPreview, getPreviewFile } from '../../fb2cng-preview.js';
import {
  getFb2cngBinaryPath, isFbcInstalledFromAdmin, fbcAssetName, checkLatestFbc, getCachedLatestFbc,
  installLatestFbc, resetInstalledFbc, compareVersions
} from '../../fb2cng-binary.js';
import { t, tp } from '../../i18n.js';
import { requireAdminWeb } from '../../middleware/auth.js';
import { getCachedPageData, clearPageDataCache } from '../../services/cache.js';
import { logSystemEvent } from '../../services/system-events.js';
import {
  setSetting, getSetting, getDistinctLanguages, getDistinctGenres, rebuildActiveBooksView
} from '../../db.js';
import { getIndexStatus, invalidateDuplicatesCache } from '../../inpx.js';
import { listCollections, isCollectionsMatchRunning } from '../../collections.js';
import { renderAdminCollectionsCard, renderAdminConversionCard, renderAdminConversion, renderAdminDeliveryCard } from '../../templates/admin.js';
import { asyncHandler } from '../../utils/async-handler.js';

const CONTENT_LANG_GENRE_CACHE_TTL_MS = 60_000;

export function catalogFilterData() {
  const allLangs = getCachedPageData('admin:distinct-langs', () => getDistinctLanguages(), CONTENT_LANG_GENRE_CACHE_TTL_MS);
  const excludedLangs = getSetting('excluded_languages');
  const excludedLangSet = new Set(
    excludedLangs ? excludedLangs.split(',').map((s) => s.trim()).filter(Boolean) : []
  );
  const allGenres = getCachedPageData('admin:distinct-genres', () => getDistinctGenres(), CONTENT_LANG_GENRE_CACHE_TTL_MS);
  const excludedGenres = getSetting('excluded_genres');
  const excludedGenreSet = new Set(
    excludedGenres ? excludedGenres.split(',').map((s) => s.trim()).filter(Boolean) : []
  );
  return { languages: allLangs, excludedLangSet, genres: allGenres, excludedGenreSet };
}

export function registerAdminConversionContentRoutes(app, { getCachedStats, renderAdminContent, broadcastSettingsChanged = null }) {
  app.get('/admin/languages', requireAdminWeb, (req, res) => res.redirect('/admin/content'));

  app.get('/admin/content', requireAdminWeb, (req, res) => {
    res.send(renderAdminContent({
      user: req.user, stats: getCachedStats(), indexStatus: getIndexStatus(),
      ...catalogFilterData(),
      showDeletedBooks: getSetting('show_deleted_books') === '1',
      fantlabEnabled: getSetting('fantlab_enabled') === '1',
      litresEnabled: getSetting('litres_enabled') === '1',
      defaultLocale: getSetting('default_locale') || 'auto',
      collectionsCardHtml: renderAdminCollectionsCard({
        collections: listCollections({ includeDisabled: true }),
        matching: isCollectionsMatchRunning(),
        csrfToken: req.csrfToken || '',
        error: String(req.query.collectionsError || '').slice(0, 300)
      }),
      flash: String(req.query.flash || ''), csrfToken: req.csrfToken || ''
    }));
  });

  // Admin → Конвертация: fbc itself, conversion settings, preview.
  app.get('/admin/conversion', requireAdminWeb, asyncHandler(async (req, res) => {
    await ensureFb2cngBuiltinCss().catch(() => '');
    const version = getFb2cngVersion();
    const latest = getCachedLatestFbc();
    const disabledDownloadFormats = getSetting('disabled_download_formats');
    res.send(renderAdminConversion({
      user: req.user, stats: getCachedStats(), indexStatus: getIndexStatus(),
      deliveryHtml: renderAdminDeliveryCard({
        disabledDownloadFormatSet: new Set(
          disabledDownloadFormats ? disabledDownloadFormats.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean) : []
        ),
        downloadFilenameStyle: normalizeDownloadFilenameStyle(getSetting('download_filename_style')),
        fb2WebpMode: normalizeFb2WebpMode(getSetting('fb2_webp_images')),
        overwriteFb2Info: getSetting('overwrite_fb2_info') === '1',
        downloadFilenameTemplate: getSetting('download_filename_template') || '',
        csrfToken: req.csrfToken || ''
      }),
      cardHtml: renderAdminConversionCard({
        fontLabel: getFontLabel,
        values: parseFb2cngOptionsSetting(getSetting('fb2cng_options')),
        templateDefaults: getFb2cngTemplateDefaults(),
        previewFormats: getFb2cngConvertibleFormats(),
        fbc: {
          version,
          source: process.env.FB2CNG_PATH ? 'env' : (isFbcInstalledFromAdmin() ? 'admin' : 'bundled'),
          latest,
          compare: latest && version ? compareVersions(latest.version, version) : 0,
          updateSupported: Boolean(fbcAssetName())
        },
        customBase: Boolean(process.env.FB2CNG_CONFIG_PATH),
        csrfToken: req.csrfToken || '',
        error: String(req.query.conversionError || '').slice(0, 300)
      }),
      flash: String(req.query.flash || ''),
      csrfToken: req.csrfToken || ''
    }));
  }));

  app.post('/admin/conversion', requireAdminWeb, asyncHandler(async (req, res) => {
    const back = (q) => res.redirect(`/admin/conversion?${q}#converter`);
    if (req.body.reset === '1') {
      setSetting('fb2cng_options', '');
      gcVignetteImages({}).catch(() => {});
      logSystemEvent('info', 'admin', 'fb2cng options reset', { admin: req.user.username });
      return back('flash=' + encodeURIComponent(t('admin.conv.saved')));
    }
    const diff = diffFb2cngOptions(fb2cngOptionsFromForm(req.body, getFb2cngTemplateDefaults()));
    const check = await validateFb2cngOptions(diff);
    if (!check.ok) return back('conversionError=' + encodeURIComponent(check.error || 'fbc rejected the configuration'));
    setSetting('fb2cng_options', Object.keys(diff).length ? JSON.stringify(diff) : '');
    gcVignetteImages(diff).catch(() => {});
    logSystemEvent('info', 'admin', 'fb2cng options updated', {
      admin: req.user.username,
      options: Object.keys(diff).join(',').slice(0, 500)
    });
    back('flash=' + encodeURIComponent(t('admin.conv.saved')));
  }));

  // Vignette image upload (base64 in JSON): stored under a content hash; the form then saves the returned token.
  app.post('/admin/conversion/vignette', requireAdminWeb, asyncHandler(async (req, res) => {
    try {
      const raw = String(req.body?.data || '');
      if (raw.length > 1_500_000 || !/^[A-Za-z0-9+/=\s]*$/.test(raw)) return res.status(400).json({ ok: false, error: t('admin.conv.vg.badImage') });
      const token = await saveVignetteImage(Buffer.from(raw, 'base64'));
      res.json({ ok: true, token, label: tp('admin.conv.vg.file', { name: token.slice(5) }) });
    } catch (error) {
      const code = String(error.message || '');
      const key = code === 'TOO_BIG' ? 'admin.conv.vg.tooBig' : 'admin.conv.vg.badImage';
      res.status(400).json({ ok: false, error: t(key) });
    }
  }));

  // Preview: convert a catalog book (or the built-in sample) with the form's current, possibly unsaved settings.
  app.post('/admin/conversion/preview', requireAdminWeb, asyncHandler(async (req, res) => {
    try {
      const result = await buildConversionPreview({
        fields: req.body?.fields && typeof req.body.fields === 'object' ? req.body.fields : {},
        book: String(req.body?.book || '').slice(0, 300),
        format: String(req.body?.format || 'epub2')
      });
      res.json({ ok: true, ...result });
    } catch (error) {
      const code = String(error.message || '');
      const known = { BOOK_NOT_FOUND: 'admin.conv.pv.notFound', NOT_FB2: 'admin.conv.pv.notFb2', TOO_LARGE: 'admin.conv.pv.tooLarge', BAD_EPUB: 'admin.conv.pv.badEpub', BAD_FORMAT: 'admin.conv.pv.badFormat' };
      res.status(400).json({ ok: false, error: known[code] ? t(known[code]) : code.slice(0, 400) });
    }
  }));

  app.get('/admin/conversion/preview/:token/*', requireAdminWeb, (req, res) => {
    const file = getPreviewFile(req.params.token, req.params[0]);
    if (!file) return res.status(404).type('text/plain').send('Not found');
    if (/xhtml|html/.test(file.type)) {
      const html = file.buffer.toString('utf8');
      const margins = '<style>html{background:#fff}body{margin:1.2em 1.8em !important}</style>';
      file.buffer = Buffer.from(/<\/head>/i.test(html) ? html.replace(/<\/head>/i, `${margins}</head>`) : html, 'utf8');
    }
    res.setHeader('Content-Type', file.type);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    if (file.type.startsWith('application/pdf')) {
      res.setHeader('Content-Disposition', 'inline; filename="preview.pdf"');
    } else if (file.type === 'application/octet-stream') {
      res.setHeader('Content-Disposition', `attachment; filename="${String(req.params[0]).split('/').pop().replace(/[^A-Za-z0-9._-]/g, '_')}"`);
    } else {
      res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; sandbox allow-same-origin");
    }
    res.send(file.buffer);
  });

  // Font upload: the raw file as application/octet-stream (no base64), original name in X-File-Name.
  app.post('/admin/conversion/font', requireAdminWeb, express.raw({ type: 'application/octet-stream', limit: FONT_MAX_BYTES }), asyncHandler(async (req, res) => {
    try {
      let name = '';
      try { name = decodeURIComponent(String(req.get('x-file-name') || '')); } catch { name = ''; }
      const token = await saveFontFile(Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), name);
      res.json({ ok: true, token, label: getFontLabel(token) });
    } catch (error) {
      const code = String(error.message || '');
      res.status(400).json({ ok: false, error: t(code === 'TOO_BIG' ? 'admin.conv.font.tooBig' : 'admin.conv.font.badType') });
    }
  }));

  app.post('/admin/conversion/fbc-check', requireAdminWeb, asyncHandler(async (req, res) => {
    try {
      const info = await checkLatestFbc({ force: true });
      res.redirect('/admin/conversion?flash=' + encodeURIComponent(tp('admin.conv.fbc.checked', { version: info.version })) + '#converter');
    } catch (error) {
      res.redirect('/admin/conversion?conversionError=' + encodeURIComponent(String(error.message || error).slice(0, 300)) + '#converter');
    }
  }));

  app.post('/admin/conversion/fbc-update', requireAdminWeb, asyncHandler(async (req, res) => {
    if (process.env.FB2CNG_PATH) {
      return res.redirect('/admin/conversion?conversionError=' + encodeURIComponent(t('admin.conv.fbc.envLocked')) + '#converter');
    }
    try {
      const previous = getFb2cngVersion();
      const result = await installLatestFbc({ validateConfigFor: (version) => writeCurrentConfigForCheck(null, version), previousVersion: previous });
      resetFb2cngVersionCache();
      logSystemEvent('info', 'admin', 'fbc updated', { admin: req.user.username, from: previous || '-', to: result.version });
      res.redirect('/admin/conversion?flash=' + encodeURIComponent(tp('admin.conv.fbc.updated', { version: result.version })) + '#converter');
    } catch (error) {
      logSystemEvent('warn', 'admin', 'fbc update failed', { admin: req.user.username, message: String(error.message || error).slice(0, 300) });
      res.redirect('/admin/conversion?conversionError=' + encodeURIComponent(String(error.message || error).slice(0, 300)) + '#converter');
    }
  }));

  app.post('/admin/conversion/fbc-reset', requireAdminWeb, asyncHandler(async (req, res) => {
    try {
      await resetInstalledFbc();
      resetFb2cngVersionCache();
      logSystemEvent('info', 'admin', 'fbc reset to bundled', { admin: req.user.username, bin: getFb2cngBinaryPath() });
      res.redirect('/admin/conversion?flash=' + encodeURIComponent(t('admin.conv.fbc.resetDone')) + '#converter');
    } catch (error) {
      res.redirect('/admin/conversion?conversionError=' + encodeURIComponent(String(error.message || error).slice(0, 300)) + '#converter');
    }
  }));

  // Admin → Конвертация → «Скачивание»: offered formats, file names, WebP in FB2.
  app.post('/admin/conversion/delivery', requireAdminWeb, (req, res) => {
    const allFmt = getConfiguredDownloadFormats();
    const rawFmt = req.body.enabled_download_format || [];
    const enabledFmt = new Set(Array.isArray(rawFmt) ? rawFmt : [rawFmt]);
    const disabledFmt = allFmt.filter((code) => !enabledFmt.has(code));
    setSetting('disabled_download_formats', disabledFmt.join(','));
    setDisabledDownloadFormats(disabledFmt);
    const filenameStyle = normalizeDownloadFilenameStyle(req.body.download_filename_style);
    setSetting('download_filename_style', filenameStyle);
    setDownloadFilenameStyle(filenameStyle);
    const filenameTemplate = normalizeDownloadFilenameTemplate(req.body.download_filename_template);
    setSetting('download_filename_template', filenameTemplate);
    const fb2WebpMode = normalizeFb2WebpMode(req.body.fb2_webp_images);
    setSetting('fb2_webp_images', fb2WebpMode);
    setFb2WebpMode(fb2WebpMode);
    const overwriteFb2Info = ['1', 'true', 'on', 'yes'].includes(String(req.body.overwrite_fb2_info ?? '').trim().toLowerCase());
    setSetting('overwrite_fb2_info', overwriteFb2Info ? '1' : '0');
    clearPageDataCache();
    logSystemEvent('info', 'admin', 'download settings updated', {
      admin: req.user.username,
      disabledFormats: disabledFmt.join(','),
      downloadFilenameStyle: filenameStyle,
      downloadFilenameTemplate: filenameTemplate,
      fb2WebpMode,
      overwriteFb2Info
    });
    res.redirect('/admin/conversion?flash=' + encodeURIComponent(t('admin.conv.deliverySaved')) + '#delivery');
  });

  app.post('/admin/content', requireAdminWeb, asyncHandler(async (req, res) => {
    if (getIndexStatus().active) {
      return adminFormResult(req, res, '/admin/content', t('admin.content.busyIndexing'), false);
    }
    const prevExcludedLangs = getSetting('excluded_languages') || '';
    const prevExcludedGenres = getSetting('excluded_genres') || '';
    const prevShowDeleted = getSetting('show_deleted_books') || '0';
    const prevFantlabEnabled = getSetting('fantlab_enabled') || '0';
    const prevLitresEnabled = getSetting('litres_enabled') || '0';
    let committed = false;
    try {
      const allLangs = getDistinctLanguages();
      const allLangCodes = allLangs.map((l) => l.code);
      const rawLang = req.body.enabled_lang || [];
      const enabledLang = new Set(Array.isArray(rawLang) ? rawLang : [rawLang]);
      const excludedLang = allLangCodes.filter((code) => !enabledLang.has(code));

      const allGenres = getDistinctGenres();
      const allGenreCodes = allGenres.map((g) => g.code);
      // A scan may have added codes since the wizard displayed its checkboxes.
      if (req.body.filtersOnly === '1' && (
        req.body.listedLanguages !== allLangCodes.sort().join(',') ||
        req.body.listedGenres !== allGenreCodes.sort().join(',')
      )) {
        return adminFormResult(req, res, '/admin/content', t('admin.content.filtersChanged'), false);
      }
      setSetting('excluded_languages', excludedLang.join(','));
      const rawGenre = req.body.enabled_genre || [];
      const enabledGenre = new Set(Array.isArray(rawGenre) ? rawGenre : [rawGenre]);
      const excludedGenre = allGenreCodes.filter((code) => !enabledGenre.has(code));
      setSetting('excluded_genres', excludedGenre.join(','));

      if (req.body.filtersOnly !== '1') {
        setSetting('show_deleted_books', req.body.show_deleted_books === '1' ? '1' : '0');
        setSetting('fantlab_enabled', req.body.fantlab_enabled === '1' ? '1' : '0');
        setSetting('litres_enabled', req.body.litres_enabled === '1' ? '1' : '0');
      }

      await rebuildActiveBooksView();
      invalidateDuplicatesCache();
      committed = true;
      clearPageDataCache();
      try { broadcastSettingsChanged?.(); } catch { /* other workers refresh lazily on next request */ }
      logSystemEvent('info', 'admin', 'content filter updated', {
        admin: req.user.username,
        excludedLangs: excludedLang.join(','),
        excludedGenres: excludedGenre.join(','),
        showDeletedBooks: getSetting('show_deleted_books') === '1'
      });
      adminFormResult(req, res, '/admin/content', t('admin.content.saved'));
    } catch (error) {
      if (!committed) {
        try {
          setSetting('excluded_languages', prevExcludedLangs);
          setSetting('excluded_genres', prevExcludedGenres);
          setSetting('show_deleted_books', prevShowDeleted);
          setSetting('fantlab_enabled', prevFantlabEnabled);
          setSetting('litres_enabled', prevLitresEnabled);
          await rebuildActiveBooksView();
          invalidateDuplicatesCache();
          try { broadcastSettingsChanged?.(); } catch { /* best-effort rollback sync */ }
        } catch (rollbackErr) {
          logSystemEvent('error', 'admin', 'content filter rollback failed', {
            admin: req.user.username, error: rollbackErr.message
          });
        }
      }
      logSystemEvent('error', 'admin', 'content filter update failed', {
        admin: req.user.username, error: error.message
      });
      adminFormResult(req, res, '/admin/content', error.message, false);
    }
  }));
}
