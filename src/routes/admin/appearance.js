import express from 'express';
import { config } from '../../config.js';
import { t, tp, translateKnownErrorMessage } from '../../i18n.js';
import { ApiErrorCode, apiFail } from '../../api-errors.js';
import { requireAdminWeb, requireAdminApi } from '../../middleware/auth.js';
import { clearPageDataCache } from '../../services/cache.js';
import { logSystemEvent } from '../../services/system-events.js';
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
} from '../../services/ui-customization.js';
import {
  baseAppearanceMiddleware, listThemeSets, getThemeSchedule, saveThemeSchedule,
  createThemeSet, duplicateThemeSet, resetThemeSetToMainLook, updateThemeSet, updateThemeSetSettings, syncThemeSetFiles,
  deleteThemeSet, moveThemeSet, resolveThemeSetAt, upcomingThemeSetChanges, getThemeSet, setManualThemeLook,
  runWithThemeEdit, currentThemeEditChanges, THEME_SET_PREVIEW_COOKIE,
} from '../../services/theme-sets.js';
import { setSetting, getSetting } from '../../db.js';
import { getIndexStatus } from '../../inpx.js';
import { asyncHandler } from '../../utils/async-handler.js';

function lastFormFieldValue(value) {
  return Array.isArray(value) ? value[value.length - 1] : value;
}

function isFormFlagEnabled(value) {
  const raw = lastFormFieldValue(value);
  return raw === '1' || raw === 1 || raw === true;
}

export function uiAdminFlashMessage(error) {
  const msg = String(error?.message || '');
  return msg.startsWith('admin.') ? t(msg) : translateKnownErrorMessage(msg);
}

function readUiAssetOriginalName(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

const uiUploadRawParser = express.raw({ type: '*/*', limit: '5mb' });

function parseUiUploadBody(req, res, next) {
  uiUploadRawParser(req, res, (err) => {
    if (err) {
      if (err.type === 'entity.too.large' || err.status === 413) {
        return apiFail(res, 400, ApiErrorCode.VALIDATION, t('admin.ui.errorTooLarge'));
      }
      return next(err);
    }
    next();
  });
}

function uiSettingsInputFromForm(body, dynamicThemeFromBg = isFormFlagEnabled(body.dynamicThemeFromBg)) {
  return {
    bgBlur: lastFormFieldValue(body.bgBlur),
    bgOverlay: lastFormFieldValue(body.bgOverlay),
    surfaceOpacity: lastFormFieldValue(body.surfaceOpacity),
    surfaceBlur: lastFormFieldValue(body.surfaceBlur),
    dynamicThemeFromBg,
    glassColorDark: lastFormFieldValue(body.glassColorDark),
    glassColorLight: lastFormFieldValue(body.glassColorLight),
    glassTextDark: lastFormFieldValue(body.glassTextDark),
    glassTextLight: lastFormFieldValue(body.glassTextLight),
    glassTextAutoDark: isFormFlagEnabled(body.glassTextAutoDark),
    glassTextAutoLight: isFormFlagEnabled(body.glassTextAutoLight),
    glassMutedDark: lastFormFieldValue(body.glassMutedDark),
    glassMutedLight: lastFormFieldValue(body.glassMutedLight),
    glassMutedAutoDark: isFormFlagEnabled(body.glassMutedAutoDark),
    glassMutedAutoLight: isFormFlagEnabled(body.glassMutedAutoLight),
    glassLinkDark: lastFormFieldValue(body.glassLinkDark),
    glassLinkLight: lastFormFieldValue(body.glassLinkLight),
    glassLinkAutoDark: isFormFlagEnabled(body.glassLinkAutoDark),
    glassLinkAutoLight: isFormFlagEnabled(body.glassLinkAutoLight),
    accentDark: lastFormFieldValue(body.accentDark),
    accentLight: lastFormFieldValue(body.accentLight),
    accentAutoDark: isFormFlagEnabled(body.accentAutoDark),
    accentAutoLight: isFormFlagEnabled(body.accentAutoLight),
    overlayColorDark: lastFormFieldValue(body.overlayColorDark),
    overlayColorLight: lastFormFieldValue(body.overlayColorLight),
    overlayColorAutoDark: isFormFlagEnabled(body.overlayColorAutoDark),
    overlayColorAutoLight: isFormFlagEnabled(body.overlayColorAutoLight),
    bgSize: lastFormFieldValue(body.bgSize),
    bgPosition: lastFormFieldValue(body.bgPosition),
    headerHeight: lastFormFieldValue(body.headerHeight),
    headerPosition: lastFormFieldValue(body.headerPosition),
    headerSize: lastFormFieldValue(body.headerSize),
    showHeader: isFormFlagEnabled(body.showHeader),
    showLogo: isFormFlagEnabled(body.showLogo),
    showLogoOnLogin: isFormFlagEnabled(body.showLogoOnLogin),
    manuscriptWash: isFormFlagEnabled(body.manuscriptWash),
    book3d: isFormFlagEnabled(body.book3d),
    pageTransitions: isFormFlagEnabled(body.pageTransitions),
    decor: decorFromFlags({
      decorSnow: isFormFlagEnabled(body.decorSnow),
      decorLeaves: isFormFlagEnabled(body.decorLeaves),
      decorGarland: isFormFlagEnabled(body.decorGarland),
    }),
    coverDim: isFormFlagEnabled(body.coverDim),
  };
}

export function registerAdminAppearanceRoutes(app, {
  getCachedStats,
  setSiteName,
  syncTelegramBotProfilePhoto,
  broadcastAppearanceChange,
  renderAdminAppearance,
  renderAdminAppearanceTheme
}) {
  /* Appearance admin sees and edits the main look, never the theme set the schedule shows right now
     (AsyncLocalStorage: safe across the awaits of an async handler). */
  app.use(['/admin/appearance', '/admin/settings/ui', '/api/admin/ui'], baseAppearanceMiddleware);

  const afterAppearanceChange = () => {
    invalidateUiCustomizationCache();
    clearPageDataCache();
    broadcastAppearanceChange?.();
  };

  const previewCookieOptions = { httpOnly: true, sameSite: 'lax', path: '/' };

  const editTargetFrom = (source = {}) => {
    const id = String(lastFormFieldValue(source.theme) || '').trim();
    if (!id) return { theme: null, error: '' };
    const theme = getThemeSet(id);
    return { theme, error: theme ? '' : 'admin.ui.sets.errorNotFound' };
  };

  const listPath = (flash = '', hash = '') => `/admin/appearance${flash ? `?flash=${encodeURIComponent(flash)}` : ''}${hash}`;

  const editorPath = (themeId = '', flash = '', hash = '') => {
    const params = [];
    if (themeId) params.push(`theme=${encodeURIComponent(themeId)}`);
    if (flash) params.push(`flash=${encodeURIComponent(flash)}`);
    return `/admin/appearance/theme${params.length ? `?${params.join('&')}` : ''}${hash}`;
  };

  const appearanceState = (theme) => (theme
    ? runWithThemeEdit(getThemeSet(theme.id) || theme, () => ({
      ui: getUiCustomization(),
      appearance: getUiAppearanceFormState(),
    }))
    : { ui: getUiCustomization(), appearance: getUiAppearanceFormState() });

  const themeDraftChanges = (theme) => currentThemeEditChanges(theme?.settings || {});

  const commitThemeDraft = (theme) => {
    const changes = themeDraftChanges(theme);
    if (changes && Object.keys(changes).length) updateThemeSetSettings(theme.id, changes);
    return getThemeSet(theme.id) || theme;
  };

  app.get('/admin/appearance', requireAdminWeb, (req, res) => {
    const legacyTheme = String(req.query.theme || '').trim();
    if (legacyTheme && getThemeSet(legacyTheme)) return res.redirect(editorPath(legacyTheme));
    const now = new Date();
    const main = getUiCustomization();
    res.send(renderAdminAppearance({
      user: req.user, stats: getCachedStats(), indexStatus: getIndexStatus(),
      siteName: getSetting('site_name') || '',
      homeSubtitle: getSetting('home_subtitle') || '',
      homeNewestCount: getSetting('home_newest_count') || '',
      homeNewestCountDefault: config.homeNewestCount,
      showProjectLogo: getSetting('ui_show_project_logo') === '1',
      showAppDownload: getSetting('ui_show_app_download') !== '0',
      mainLook: {
        backgroundUrl: main.backgroundUrl,
        headerUrl: main.headerUrl,
        headerVariants: main.headerVariants,
        glassColorDark: main.glassColorDark,
        glassColorLight: main.glassColorLight,
        glassAccentDark: main.glassAccentDark,
        glassAccentLight: main.glassAccentLight,
      },
      themeSets: {
        sets: listThemeSets(),
        schedule: getThemeSchedule(),
        active: resolveThemeSetAt(now),
        upcoming: upcomingThemeSetChanges(now, 3),
      },
      flash: String(req.query.flash || ''),
      csrfToken: req.csrfToken || ''
    }));
  });

  app.get('/admin/appearance/theme', requireAdminWeb, (req, res) => {
    const { theme: editedTheme, error } = editTargetFrom(req.query);
    if (error) return res.redirect(listPath(t(error), '#themes'));
    const now = new Date();
    const ui = editedTheme
      ? runWithThemeEdit(editedTheme, () => getUiCustomization())
      : getUiCustomization();
    res.send(renderAdminAppearanceTheme({
      user: req.user, stats: getCachedStats(), indexStatus: getIndexStatus(),
      ui,
      editedTheme,
      themeSets: {
        sets: listThemeSets(),
        schedule: getThemeSchedule(),
        active: resolveThemeSetAt(now),
      },
      flash: String(req.query.flash || ''),
      csrfToken: req.csrfToken || ''
    }));
  });

  app.post('/admin/settings/site', requireAdminWeb, (req, res) => {
    try {
      const name = String(lastFormFieldValue(req.body.siteName) || '').trim();
      setSetting('site_name', name);
      setSiteName(name);
      const subtitle = String(lastFormFieldValue(req.body.homeSubtitle) || '').trim();
      setSetting('home_subtitle', subtitle);
      const rawHomeNewestCount = String(lastFormFieldValue(req.body.homeNewestCount) || '').trim();
      if (!rawHomeNewestCount) {
        setSetting('home_newest_count', '');
      } else {
        const homeNewestCount = Math.max(1, Math.min(200, Math.floor(Number(rawHomeNewestCount) || config.homeNewestCount)));
        setSetting('home_newest_count', String(homeNewestCount));
      }
      const showProjectLogo = isFormFlagEnabled(req.body.showProjectLogo);
      setSetting('ui_show_project_logo', showProjectLogo ? '1' : '0');
      const showAppDownload = isFormFlagEnabled(req.body.showAppDownload);
      setSetting('ui_show_app_download', showAppDownload ? '1' : '0');
      afterAppearanceChange();
      logSystemEvent('info', 'settings', 'ui site settings updated', {
        actor: req.user.username,
        siteName: name || '(default)',
        homeSubtitle: subtitle || '(default)',
        showAppDownload, showProjectLogo,
      });
      res.redirect(listPath(t('admin.ui.flashSaved'), '#site'));
    } catch (error) {
      res.redirect(listPath(uiAdminFlashMessage(error), '#site'));
    }
  });

  app.post('/admin/settings/ui', requireAdminWeb, asyncHandler(async (req, res) => {
    const target = editTargetFrom(req.body);
    const editedTheme = target.theme;
    if (target.error) {
      return res.redirect(listPath(uiAdminFlashMessage(new Error(target.error))));
    }
    try {
      const dynamicThemeFromBg = isFormFlagEnabled(req.body.dynamicThemeFromBg);
      const applyForm = async () => {
        if (dynamicThemeFromBg) {
          await refreshBgThemePaletteFromFile();
        }
        saveUiSettings(uiSettingsInputFromForm(req.body, dynamicThemeFromBg));
        saveCoverFallbackSettings({
          coverTitleFont: lastFormFieldValue(req.body.coverTitleFont),
          coverTitleSize: lastFormFieldValue(req.body.coverTitleSize),
          coverTitleX: lastFormFieldValue(req.body.coverTitleX),
          coverTitleY: lastFormFieldValue(req.body.coverTitleY),
          coverTitleColor: lastFormFieldValue(req.body.coverTitleColor),
          coverTitleShadow: lastFormFieldValue(req.body.coverTitleShadow),
        });
        saveManuscriptSettings({
          manuscriptFont: lastFormFieldValue(req.body.manuscriptFont),
          manuscriptInk: lastFormFieldValue(req.body.manuscriptInk),
          manuscriptSize: lastFormFieldValue(req.body.manuscriptSize),
          manuscriptText: lastFormFieldValue(req.body.manuscriptText),
        });
        saveUiShapeSettings({
          radiusPreset: lastFormFieldValue(req.body.radiusPreset),
          radiusScale: lastFormFieldValue(req.body.radiusScale),
          shadowPreset: lastFormFieldValue(req.body.shadowPreset),
        });
        saveUiTypographySettings({
          fontSize: lastFormFieldValue(req.body.fontSize),
          headingScale: lastFormFieldValue(req.body.headingScale),
          density: lastFormFieldValue(req.body.density),
          fontFamily: lastFormFieldValue(req.body.fontFamily),
        });
      };

      if (editedTheme) {
        await runWithThemeEdit(editedTheme, async () => {
          await applyForm();
          commitThemeDraft(editedTheme);
        });
      } else {
        await applyForm();
      }
      afterAppearanceChange();
      logSystemEvent('info', 'settings', editedTheme ? 'theme updated' : 'ui appearance settings updated', {
        actor: req.user.username,
        theme: editedTheme ? `${editedTheme.id} «${editedTheme.name}»` : '(main look)',
      });
      res.redirect(editorPath(editedTheme?.id, t('admin.ui.flashSaved')));
    } catch (error) {
      res.redirect(editorPath(editedTheme?.id, uiAdminFlashMessage(error)));
    }
  }));

  const setsRedirect = (res, key, hash = '#themes') => res.redirect(listPath(t(key), hash));
  const setsError = (res, error) => res.redirect(listPath(uiAdminFlashMessage(error), '#themes'));
  const afterSetsChange = (req, action, extra = {}) => {
    afterAppearanceChange();
    logSystemEvent('info', 'settings', `ui theme ${action}`, { actor: req.user.username, ...extra });
  };

  app.post('/admin/settings/ui/sets/schedule', requireAdminWeb, (req, res) => {
    try {
      const schedule = saveThemeSchedule({
        mode: lastFormFieldValue(req.body.mode),
        every: lastFormFieldValue(req.body.every),
        unit: lastFormFieldValue(req.body.unit),
        includeBase: isFormFlagEnabled(req.body.includeBase),
      });
      afterSetsChange(req, 'schedule', { mode: schedule.mode, every: schedule.every, unit: schedule.unit });
      setsRedirect(res, 'admin.ui.sets.flashSchedule');
    } catch (error) { setsError(res, error); }
  });

  app.post('/admin/settings/ui/sets/resume', requireAdminWeb, (req, res) => {
    try {
      setManualThemeLook();
      afterSetsChange(req, 'resume');
      setsRedirect(res, 'admin.ui.sets.flashResume');
    } catch (error) { setsError(res, error); }
  });

  app.post('/admin/settings/ui/sets/create', requireAdminWeb, (req, res) => {
    try {
      const source = getThemeSet(String(lastFormFieldValue(req.body.source ?? req.body.theme) || '').trim());
      const typedName = String(lastFormFieldValue(req.body.name ?? req.body.setName) || '').trim();
      const set = createThemeSet({
        sourceId: source ? source.id : '',
        name: typedName || tp('admin.ui.sets.defaultName', { n: listThemeSets().length + 1 }),
      });
      afterSetsChange(req, 'created', { id: set.id, name: set.name });
      res.redirect(editorPath(set.id, t('admin.ui.sets.flashCreated'), '#theme'));
    } catch (error) { setsError(res, error); }
  });

  app.post('/admin/settings/ui/sets/:id/duplicate', requireAdminWeb, (req, res) => {
    const id = String(req.params.id || '');
    try {
      const source = getThemeSet(id);
      if (!source) throw new Error('admin.ui.sets.errorNotFound');
      const set = duplicateThemeSet(id, { name: tp('admin.ui.sets.copyName', { name: source.name }) });
      afterSetsChange(req, 'duplicated', { id: set.id, name: set.name });
      res.redirect(editorPath(set.id, t('admin.ui.sets.flashDuplicated'), '#theme'));
    } catch (error) { setsError(res, error); }
  });

  app.post('/admin/settings/ui/sets/:id/reset-base', requireAdminWeb, (req, res) => {
    const id = String(req.params.id || '');
    try {
      resetThemeSetToMainLook(id);
      afterSetsChange(req, 'reset to main look', { id });
      res.redirect(editorPath(id, t('admin.ui.sets.flashResetToBase'), '#theme'));
    } catch (error) {
      res.redirect(editorPath(id, uiAdminFlashMessage(error), '#theme'));
    }
  });

  app.get('/admin/settings/ui/sets/preview-stop', requireAdminWeb, (req, res) => {
    res.clearCookie(THEME_SET_PREVIEW_COOKIE, previewCookieOptions);
    res.redirect(listPath('', '#themes'));
  });

  app.get('/admin/settings/ui/sets/:id/preview', requireAdminWeb, (req, res) => {
    const set = getThemeSet(req.params.id);
    if (!set) return setsError(res, new Error('admin.ui.sets.errorNotFound'));
    res.cookie(THEME_SET_PREVIEW_COOKIE, set.id, previewCookieOptions);
    res.redirect('/');
  });

  app.post('/admin/settings/ui/sets/:id/update', requireAdminWeb, (req, res) => {
    const id = String(req.params.id || '');
    try {
      updateThemeSet(id, {
        name: lastFormFieldValue(req.body.name),
        from: lastFormFieldValue(req.body.from),
        to: lastFormFieldValue(req.body.to),
      });
      afterAppearanceChange();
      logSystemEvent('info', 'settings', 'ui theme changed', { actor: req.user.username, id });
      res.redirect(editorPath(id, t('admin.ui.sets.flash_update'), '#theme'));
    } catch (error) {
      res.redirect(editorPath(id, uiAdminFlashMessage(error), '#theme'));
    }
  });

  app.post('/admin/settings/ui/sets/:id/activate', requireAdminWeb, (req, res) => {
    const id = String(req.params.id || '');
    try {
      setManualThemeLook(id);
      res.clearCookie(THEME_SET_PREVIEW_COOKIE, previewCookieOptions);
      afterSetsChange(req, 'activate', { id });
      setsRedirect(res, 'admin.ui.sets.flash_activate');
    } catch (error) { setsError(res, error); }
  });

  app.post('/admin/settings/ui/sets/:id/deactivate', requireAdminWeb, (req, res) => {
    try {
      setManualThemeLook('main');
      res.clearCookie(THEME_SET_PREVIEW_COOKIE, previewCookieOptions);
      afterSetsChange(req, 'deactivate', { id: String(req.params.id || '') });
      setsRedirect(res, 'admin.ui.sets.flash_deactivate');
    } catch (error) { setsError(res, error); }
  });

  app.post('/admin/settings/ui/sets/main', requireAdminWeb, (req, res) => {
    try {
      setManualThemeLook('main');
      res.clearCookie(THEME_SET_PREVIEW_COOKIE, previewCookieOptions);
      afterSetsChange(req, 'main-look');
      setsRedirect(res, 'admin.ui.sets.flash_deactivate');
    } catch (error) { setsError(res, error); }
  });

  app.post('/admin/settings/ui/sets/:id/:action', requireAdminWeb, (req, res) => {
    const id = String(req.params.id || '');
    const action = String(req.params.action || '');
    if (action !== 'up' && action !== 'down' && action !== 'delete') return res.status(404).end();
    try {
      if (action === 'up' || action === 'down') {
        moveThemeSet(id, action);
        afterSetsChange(req, 'move', { id });
        setsRedirect(res, 'admin.ui.sets.flash_move');
      } else {
        deleteThemeSet(id);
        afterSetsChange(req, 'delete', { id });
        setsRedirect(res, 'admin.ui.sets.flash_delete');
      }
    } catch (error) { setsError(res, error); }
  });

  app.post('/admin/settings/ui/remove', requireAdminWeb, (req, res) => {
    const themeId = String(lastFormFieldValue(req.body.theme) || '').trim();
    const theme = getThemeSet(themeId);
    try {
      if (themeId && !theme) throw new Error('admin.ui.sets.errorNotFound');
      const asset = String(lastFormFieldValue(req.body.asset) || '').trim();
      if (theme) {
        runWithThemeEdit(theme, () => {
          removeUiAsset(asset);
          syncThemeSetFiles(theme.id, themeDraftChanges(theme));
        });
      } else {
        removeUiAsset(asset);
        if (asset === 'logo') {
          void syncTelegramBotProfilePhoto({ force: true }).catch((err) => {
            logSystemEvent('warn', 'telegram-bot', 'аватар бота не сброшен после удаления логотипа', { error: err.message });
          });
        }
      }
      afterAppearanceChange();
      logSystemEvent('info', 'settings', theme ? 'ui theme asset removed' : 'ui asset removed', {
        actor: req.user.username, asset, theme: theme?.id || '',
      });
      res.redirect(editorPath(theme?.id, t('admin.ui.flashRemoved')));
    } catch (error) {
      res.redirect(editorPath(theme?.id, uiAdminFlashMessage(error)));
    }
  });

  const uiResetSpec = (section) => ({
    sliders: { fn: resetUiThemeSliders, log: 'ui theme sliders reset', flash: 'admin.ui.flashResetSliders' },
    colors: { fn: resetUiThemeColors, log: 'ui theme colors reset', flash: 'admin.ui.flashResetColors' },
    shape: { fn: resetUiThemeShape, log: 'ui theme shape reset', flash: 'admin.ui.flashResetShape' },
    typography: { fn: resetUiThemeTypography, log: 'ui theme typography reset', flash: 'admin.ui.flashResetTypography' },
    cover: { fn: resetCoverFallbackSettings, log: 'ui cover fallback reset', flash: 'admin.ui.flashResetCover' },
    manuscript: { fn: resetManuscriptSettings, log: 'ui manuscript reset', flash: 'admin.ui.flashResetManuscript' },
  }[section]);

  for (const section of ['sliders', 'colors', 'shape', 'typography']) {
    app.post(`/admin/settings/ui/reset/${section}`, requireAdminWeb, (req, res) => {
      const spec = uiResetSpec(section);
      try {
        spec.fn();
        afterAppearanceChange();
        logSystemEvent('info', 'settings', spec.log, { actor: req.user.username });
        res.redirect(editorPath('', t(spec.flash)));
      } catch (error) {
        res.redirect(editorPath('', uiAdminFlashMessage(error)));
      }
    });
  }

  app.post('/admin/settings/ui/refresh-bg-palette', requireAdminWeb, asyncHandler(async (req, res) => {
    const themeId = String(lastFormFieldValue(req.body.theme) || '').trim();
    const theme = getThemeSet(themeId);
    try {
      if (themeId && !theme) throw new Error('admin.ui.sets.errorNotFound');
      if (theme) {
        await runWithThemeEdit(theme, async () => {
          await refreshBgThemePaletteForAdmin();
          commitThemeDraft(theme);
        });
      } else {
        await refreshBgThemePaletteForAdmin();
      }
      clearPageDataCache();
      afterAppearanceChange();
      logSystemEvent('info', 'settings', 'ui background palette refreshed', {
        actor: req.user.username, theme: theme?.id || '',
      });
      res.redirect(editorPath(theme?.id, t('admin.ui.flashBgPaletteRefreshed')));
    } catch (error) {
      res.redirect(editorPath(theme?.id, uiAdminFlashMessage(error)));
    }
  }));

  app.post('/api/admin/ui/upload', requireAdminApi, parseUiUploadBody, asyncHandler(async (req, res) => {
    const asset = String(req.query.asset || req.headers['x-ui-asset'] || '').trim();
    const themeId = String(req.query.theme || '').trim();
    const theme = getThemeSet(themeId);
    try {
      if (themeId && !theme) throw new Error('admin.ui.sets.errorNotFound');
      const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || []);
      const originalName = readUiAssetOriginalName(req.headers['x-ui-asset-name'] || req.query.name);
      if (theme) {
        await runWithThemeEdit(theme, async () => {
          await saveUiAsset(asset, buffer, { originalName });
          syncThemeSetFiles(theme.id, themeDraftChanges(theme));
        });
      } else {
        await saveUiAsset(asset, buffer, { originalName });
        if (asset === 'logo') {
          void syncTelegramBotProfilePhoto({ force: true }).catch((err) => {
            logSystemEvent('warn', 'telegram-bot', 'аватар бота не обновлён после загрузки логотипа', { error: err.message });
          });
        }
      }
      afterAppearanceChange();
      logSystemEvent('info', 'settings', theme ? 'ui theme asset uploaded' : 'ui asset uploaded', {
        actor: req.user.username, asset, theme: theme?.id || '', size: buffer.length,
      });
      res.json({ ok: true, theme: theme?.id || '', ...appearanceState(theme) });
    } catch (error) {
      return apiFail(res, 400, ApiErrorCode.VALIDATION, uiAdminFlashMessage(error));
    }
  }));

  app.post('/api/admin/ui/remove', requireAdminApi, (req, res) => {
    const asset = String(lastFormFieldValue(req.body?.asset) || '').trim();
    const themeId = String(lastFormFieldValue(req.body?.theme) || '').trim();
    const theme = getThemeSet(themeId);
    try {
      if (themeId && !theme) throw new Error('admin.ui.sets.errorNotFound');
      if (theme) {
        runWithThemeEdit(theme, () => {
          removeUiAsset(asset);
          syncThemeSetFiles(theme.id, themeDraftChanges(theme));
        });
      } else {
        removeUiAsset(asset);
        if (asset === 'logo') {
          void syncTelegramBotProfilePhoto({ force: true }).catch((err) => {
            logSystemEvent('warn', 'telegram-bot', 'аватар бота не сброшен после удаления логотипа', { error: err.message });
          });
        }
      }
      afterAppearanceChange();
      logSystemEvent('info', 'settings', theme ? 'ui theme asset removed' : 'ui asset removed', {
        actor: req.user.username, asset, theme: theme?.id || '',
      });
      res.json({ ok: true, theme: theme?.id || '', ...appearanceState(theme) });
    } catch (error) {
      return apiFail(res, 400, ApiErrorCode.VALIDATION, uiAdminFlashMessage(error));
    }
  });

  app.post('/api/admin/ui/refresh-bg-palette', requireAdminApi, asyncHandler(async (req, res) => {
    const themeId = String(lastFormFieldValue(req.body?.theme) || '').trim();
    const theme = getThemeSet(themeId);
    try {
      if (themeId && !theme) throw new Error('admin.ui.sets.errorNotFound');
      if (theme) {
        await runWithThemeEdit(theme, async () => {
          await refreshBgThemePaletteForAdmin();
          commitThemeDraft(theme);
        });
      } else {
        await refreshBgThemePaletteForAdmin();
      }
      clearPageDataCache();
      afterAppearanceChange();
      logSystemEvent('info', 'settings', 'ui background palette refreshed', {
        actor: req.user.username, theme: theme?.id || '',
      });
      const freshTheme = theme ? (getThemeSet(theme.id) || theme) : null;
      res.json({ ok: true, state: runWithThemeEdit(freshTheme, () => getUiAppearanceFormState()) });
    } catch (error) {
      return apiFail(res, 400, ApiErrorCode.VALIDATION, uiAdminFlashMessage(error));
    }
  }));

  app.post('/api/admin/ui/preview', requireAdminApi, (req, res) => {
    const themeId = String(lastFormFieldValue(req.body?.theme) || '').trim();
    const theme = getThemeSet(themeId);
    try {
      if (themeId && !theme) throw new Error('admin.ui.sets.errorNotFound');
      const preview = runWithThemeEdit(theme, () => getThemePreviewFromDraft(req.body || {}));
      res.json({ ok: true, ...preview });
    } catch (error) {
      return apiFail(res, 400, ApiErrorCode.VALIDATION, uiAdminFlashMessage(error));
    }
  });

  app.post('/api/admin/ui/reset/:section', requireAdminApi, (req, res) => {
    const spec = uiResetSpec(String(req.params.section || ''));
    if (!spec) return apiFail(res, 404, ApiErrorCode.NOT_FOUND, 'Not found');
    const themeId = String(lastFormFieldValue(req.body?.theme) || '').trim();
    const theme = getThemeSet(themeId);
    try {
      if (themeId && !theme) throw new Error('admin.ui.sets.errorNotFound');
      if (theme) {
        runWithThemeEdit(theme, () => {
          spec.fn();
          syncThemeSetFiles(theme.id, themeDraftChanges(theme));
        });
      } else {
        spec.fn();
      }
      clearPageDataCache();
      afterAppearanceChange();
      logSystemEvent('info', 'settings', spec.log, { actor: req.user.username, theme: theme?.id || '' });
      const freshTheme = theme ? (getThemeSet(theme.id) || theme) : null;
      res.json({ ok: true, theme: freshTheme?.id || '', state: runWithThemeEdit(freshTheme, () => getUiAppearanceFormState()) });
    } catch (error) {
      return apiFail(res, 400, ApiErrorCode.VALIDATION, uiAdminFlashMessage(error));
    }
  });
}
