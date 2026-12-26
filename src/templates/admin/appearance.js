/**
 * Admin appearance, themes, and schedule templates.
 */
import {
  escapeHtml, csrfHiddenField, pageShell, renderAlert,
  t, tp, getLocale, renderCoverFallbackImage
} from '../shared.js';
import { buildGlassPanelBackground, adjustLightTextForGlassOpacity, GLASS_WARNING_OPACITY, DEFAULT_GLASS_LIGHT, DEFAULT_GLASS_DARK, MIN_FONT_SIZE_PX, MAX_FONT_SIZE_PX, MIN_HEADING_SCALE, MAX_HEADING_SCALE, MIN_RADIUS_SCALE, MAX_RADIUS_SCALE, THEME_PRESETS } from '../../services/theme-engine.js';
import { COVER_TITLE_FONTS, MIN_COVER_TITLE_SIZE, MAX_COVER_TITLE_SIZE, MIN_COVER_TITLE_OFFSET, MAX_COVER_TITLE_OFFSET, MIN_COVER_TITLE_SHADOW, MAX_COVER_TITLE_SHADOW, DEFAULT_COVER_TITLE_SHADOW, MIN_HEADER_HEIGHT, MAX_HEADER_HEIGHT, MIN_MANUSCRIPT_INK, MAX_MANUSCRIPT_INK, DEFAULT_MANUSCRIPT_INK, MIN_MANUSCRIPT_SIZE, MAX_MANUSCRIPT_SIZE, DEFAULT_MANUSCRIPT_SIZE, MAX_MANUSCRIPT_TEXT, DEFAULT_MANUSCRIPT_FONT } from '../../services/ui-customization.js';
import { renderAdminHelpLink, renderAdminTabs, renderAdminTabPanel, renderCollapsibleAdminCard } from './helpers.js';

/** Style vars for a theme card preview: its own colours, background and header. */
function themeCardStyle({ dark, light, accentDark, accentLight, backgroundUrl = '', headerUrl = '' }) {
  const vars = [
    `--card-dark:${dark || '#1a1612'}`,
    `--card-light:${light || '#fff9f0'}`,
    `--card-accent:${accentDark || '#c4a35a'}`,
    `--card-accent-light:${accentLight || '#8a6230'}`,
  ];
  if (backgroundUrl) vars.push(`--card-bg:url("${backgroundUrl}")`);
  if (headerUrl) vars.push(`--card-header:url("${headerUrl}")`);
  return escapeHtml(vars.join(';'));
}

/** Editor header: back to the list, the theme name, what the site shows now and the set properties. */
function renderAppearanceEditorHead(editedTheme = null, themeSets = {}, csrfToken = '') {
  const active = themeSets.active || null;
  const isActive = (active?.id || '') === (editedTheme?.id || '');
  const md = (value) => {
    const m = /^(\d{2})-(\d{2})$/.exec(String(value || ''));
    return m ? `${m[2]}.${m[1]}` : '';
  };
  const title = editedTheme
    ? tp('admin.ui.sets.editorTitle', { name: editedTheme.name })
    : t('admin.ui.sets.editorTitleMain');
  const status = isActive
    ? `<span class="ui-theme-set-badge">${escapeHtml(t('admin.ui.sets.editorStatusOn'))}</span>`
    : active
      ? `<span class="ui-theme-editor-status">${escapeHtml(tp('admin.ui.sets.editorStatusOther', { name: active.name }))}</span>`
      : `<span class="ui-theme-editor-status">${escapeHtml(t('admin.ui.sets.onSiteMain'))}</span>`;
  const props = editedTheme ? `
        <details class="ui-theme-editor-props">
          <summary>${escapeHtml(t('admin.ui.sets.datesTitle'))}</summary>
          <form class="ui-theme-editor-meta" method="post" action="/admin/settings/ui/sets/${escapeHtml(editedTheme.id)}/update">
            ${csrfHiddenField(csrfToken)}
            <label>${escapeHtml(t('admin.ui.sets.name'))}
              <input type="text" name="name" value="${escapeHtml(editedTheme.name)}" maxlength="60" required>
            </label>
            <label>${escapeHtml(t('admin.ui.sets.from'))}
              <input type="text" name="from" value="${escapeHtml(md(editedTheme.from))}" placeholder="20.12" maxlength="5" size="5">
            </label>
            <label>${escapeHtml(t('admin.ui.sets.to'))}
              <input type="text" name="to" value="${escapeHtml(md(editedTheme.to))}" placeholder="10.01" maxlength="5" size="5">
            </label>
            <button type="submit" class="button">${escapeHtml(t('admin.ui.sets.saveMeta'))}</button>
            <span class="admin-field-hint">${escapeHtml(t('admin.ui.sets.datesHint'))}</span>
          </form>
          <div class="ui-theme-editor-actions">
            <form method="post" action="/admin/settings/ui/sets/${escapeHtml(editedTheme.id)}/duplicate">
              ${csrfHiddenField(csrfToken)}
              <button type="submit" class="button">${escapeHtml(t('admin.ui.sets.duplicate'))}</button>
            </form>
            <form method="post" action="/admin/settings/ui/sets/${escapeHtml(editedTheme.id)}/reset-base" data-confirm="${escapeHtml(t('admin.ui.sets.confirmResetToBase'))}">
              ${csrfHiddenField(csrfToken)}
              <button type="submit" class="button-danger">${escapeHtml(t('admin.ui.sets.resetToBase'))}</button>
            </form>
            <form method="post" action="/admin/settings/ui/sets/${escapeHtml(editedTheme.id)}/delete" data-confirm="${escapeHtml(tp('admin.ui.sets.confirmDelete', { name: editedTheme.name }))}">
              ${csrfHiddenField(csrfToken)}
              <button type="submit" class="button-danger">${escapeHtml(t('admin.ui.sets.delete'))}</button>
            </form>
          </div>
        </details>` : `<p class="admin-field-hint">${escapeHtml(t('admin.ui.sets.mainEditorHint'))}</p>`;
  return `
      <div class="admin-card ui-theme-editor" id="theme">
        <a class="admin-back-link" href="/admin/appearance#themes">← ${escapeHtml(t('admin.ui.sets.editorBack'))}</a>
        <div class="ui-theme-editor-top">
          <div class="ui-theme-editor-heading">${escapeHtml(title)} ${status}</div>
        </div>
        <p class="ui-theme-editor-scope">${escapeHtml(t('admin.ui.sets.scopeHint'))}</p>
        ${props}
      </div>`;
}

/** The site-wide content card: its own form, never part of a theme. */
function renderSiteSettingsCard({ siteName = '', homeSubtitle = '', homeNewestCount = '', homeNewestCountDefault = 12, showAppDownload = true, showProjectLogo = false, csrfToken = '' }) {
  return `
      <form class="admin-card admin-card--form ui-site-settings-form" method="post" action="/admin/settings/site">
        ${csrfHiddenField(csrfToken)}
        <div class="admin-card-title">${escapeHtml(t('admin.ui.siteDetailsTitle'))} <span class="ui-scope-badge">${escapeHtml(t('admin.ui.siteDetailsBadge'))}</span>${renderAdminHelpLink('site')}</div>
        <p class="admin-card-subtitle">${escapeHtml(t('admin.ui.siteDetailsHint'))}</p>
        <div class="admin-field-group">
          <label for="admin-site-name">${escapeHtml(t('admin.siteName'))}</label>
          <input id="admin-site-name" name="siteName" value="${escapeHtml(siteName)}" placeholder="${escapeHtml(t('nav.library'))}" autocomplete="off">
          <span class="admin-field-hint">${escapeHtml(t('admin.siteNameHint'))}</span>
        </div>
        <div class="admin-field-group">
          <label for="admin-home-subtitle">${escapeHtml(t('admin.homeSubtitle'))}</label>
          <input id="admin-home-subtitle" name="homeSubtitle" value="${escapeHtml(homeSubtitle)}" placeholder="${escapeHtml(t('home.subtitle'))}" autocomplete="off">
          <span class="admin-field-hint">${escapeHtml(t('admin.homeSubtitleHint'))}</span>
        </div>
        <div class="admin-field-group">
          <label for="admin-home-newest-count">${escapeHtml(t('admin.homeNewestCount'))}</label>
          <input id="admin-home-newest-count" name="homeNewestCount" type="number" min="1" max="200" step="1" value="${escapeHtml(homeNewestCount)}" placeholder="${escapeHtml(String(homeNewestCountDefault))}" class="admin-input-sm" autocomplete="off">
          <span class="admin-field-hint">${escapeHtml(tp('admin.homeNewestCountHint', { default: homeNewestCountDefault }))}</span>
        </div>
        <div class="admin-field-group">
          <div class="admin-checkbox-row">
            <label class="admin-checkbox-label" for="admin-show-app-download">
              <input id="admin-show-app-download" type="checkbox" name="showAppDownload" value="1" ${showAppDownload !== false ? 'checked' : ''}>
              <span>${escapeHtml(t('admin.ui.showAppDownload'))}</span>
            </label>
            <label class="admin-checkbox-label" for="admin-show-project-logo">
              <input id="admin-show-project-logo" type="checkbox" name="showProjectLogo" value="1" ${showProjectLogo ? 'checked' : ''}>
              <span>${escapeHtml(t('admin.ui.showProjectLogo'))}</span>
            </label>
          </div>
        </div>
        <div class="admin-actions-row">
          <button type="submit" class="button button-primary">${escapeHtml(t('admin.save'))}</button>
        </div>
      </form>`;
}

/** The theme cards: the main look, every saved theme, what is on the site and how to switch it. */
function renderThemeCardsSection({ sets = [], schedule = {}, active = null, mainLook = {}, csrfToken = '' } = {}) {
  const mainActive = !active;
  const mainHeader = mainLook.headerVariants?.dark || mainLook.headerVariants?.light || mainLook.headerUrl || '';
  const mainStyle = themeCardStyle({
    dark: mainLook.glassColorDark,
    light: mainLook.glassColorLight,
    accentDark: mainLook.glassAccentDark,
    accentLight: mainLook.glassAccentLight,
    backgroundUrl: mainLook.backgroundUrl || '',
    headerUrl: mainHeader,
  });
  const mainCard = `
    <li class="ui-theme-card is-main${mainActive ? ' is-active' : ''}">
      <div class="ui-theme-card-preview" style="${mainStyle}" aria-hidden="true">
        <span class="ui-theme-card-preview-head"></span>
        <span class="ui-theme-card-preview-panel"></span>
        <span class="ui-theme-card-preview-cover"></span>
      </div>
      <div class="ui-theme-card-body">
        <div class="ui-theme-card-title">
          <strong>${escapeHtml(t('admin.ui.sets.mainCardTitle'))}</strong>
          ${mainActive ? `<span class="ui-theme-set-badge">${escapeHtml(t('admin.ui.sets.activeBadge'))}</span>` : ''}
        </div>
        <div class="ui-theme-card-meta">${escapeHtml(t('admin.ui.sets.mainCardHint'))}</div>
        <div class="ui-theme-card-actions">
          <a class="button button-primary" href="/admin/appearance/theme#theme">${escapeHtml(t('admin.ui.sets.editMain'))}</a>
          ${mainActive ? '' : `<form method="post" action="/admin/settings/ui/sets/main" data-confirm="${escapeHtml(t('admin.ui.sets.confirmShowMain'))}">
            ${csrfHiddenField(csrfToken)}
            <button type="submit" class="button">${escapeHtml(t('admin.ui.sets.showMain'))}</button>
          </form>`}
        </div>
      </div>
    </li>`;
  const pictureUrl = (set, file, asset) => (set.files.includes(file)
    ? `/custom/ui/${asset}?s=${set.id}&v=${encodeURIComponent(set.updatedAt || set.createdAt)}`
    : '');
  const md = (value) => {
    const m = /^(\d{2})-(\d{2})$/.exec(String(value || ''));
    return m ? `${m[2]}.${m[1]}` : '';
  };
  const post = (set, action, label, cls = 'button', confirm = '', title = '') => `
    <form method="post" action="/admin/settings/ui/sets/${escapeHtml(set.id)}/${action}"${confirm ? ` data-confirm="${escapeHtml(confirm)}"` : ''}>
      ${csrfHiddenField(csrfToken)}
      <button type="submit" class="${cls}"${title ? ` title="${escapeHtml(title)}"` : ''}>${escapeHtml(label)}</button>
    </form>`;
  const rows = sets.map((set, index) => {
    const isActive = active?.id === set.id;
    const dates = set.from && set.to ? `${md(set.from)}–${md(set.to)}` : '';
    const header = pictureUrl(set, 'header-dark.webp', 'header-dark')
      || pictureUrl(set, 'header-light.webp', 'header-light')
      || pictureUrl(set, 'header.webp', 'header');
    const style = themeCardStyle({
      dark: set.settings.ui_glass_color_dark,
      light: set.settings.ui_glass_color_light,
      accentDark: set.settings.ui_accent_dark,
      accentLight: set.settings.ui_accent_light,
      backgroundUrl: pictureUrl(set, 'background.webp', 'background'),
      headerUrl: header,
    });
    return `
    <li class="ui-theme-card${isActive ? ' is-active' : ''}">
      <div class="ui-theme-card-preview" style="${style}" aria-hidden="true">
        <span class="ui-theme-card-preview-head"></span>
        <span class="ui-theme-card-preview-panel"></span>
        <span class="ui-theme-card-preview-cover"></span>
      </div>
      <div class="ui-theme-card-body">
        <div class="ui-theme-card-title">
          <strong>${escapeHtml(set.name)}</strong>
          ${isActive ? `<span class="ui-theme-set-badge">${escapeHtml(t('admin.ui.sets.activeBadge'))}</span>` : ''}
        </div>
        ${dates ? `<div class="ui-theme-card-meta">${escapeHtml(t('admin.ui.sets.calendarDates'))}: ${escapeHtml(dates)}</div>` : ''}
        <div class="ui-theme-card-actions">
          <a class="button" href="/admin/appearance/theme?theme=${escapeHtml(set.id)}#theme">${escapeHtml(t('admin.ui.sets.edit'))}</a>
          ${isActive
    ? ''
    : post(set, 'activate', t('admin.ui.sets.activate'), 'button button-primary', t('admin.ui.sets.confirmActivate'), t('admin.ui.sets.activateHint'))}
          <a class="button" href="/admin/settings/ui/sets/${escapeHtml(set.id)}/preview" title="${escapeHtml(t('admin.ui.sets.previewHint'))}">${escapeHtml(t('admin.ui.sets.preview'))}</a>
        </div>
        <div class="ui-theme-card-actions ui-theme-card-actions--muted">
          ${index > 0 ? post(set, 'up', '↑') : ''}
          ${index < sets.length - 1 ? post(set, 'down', '↓') : ''}
          ${post(set, 'duplicate', t('admin.ui.sets.duplicate'))}
          ${post(set, 'delete', t('admin.ui.sets.delete'), 'button-danger', tp('admin.ui.sets.confirmDelete', { name: set.name }))}
        </div>
      </div>
    </li>`;
  }).join('');
  const activeName = active ? `«${active.name}»` : t('admin.ui.sets.mainCardTitle');
  const activeReason = schedule.manual
    ? t('admin.ui.sets.onSiteManual')
    : schedule.mode !== 'off' ? t('admin.ui.sets.onSiteSchedule') : '';
  return `
      <div class="admin-card" id="themes">
        <div class="admin-card-toolbar">
          <div class="admin-card-title">${escapeHtml(tp('admin.ui.sets.listTitle', { n: sets.length + 1 }))}${renderAdminHelpLink('theme-sets')}</div>
          <form class="admin-inline-form" method="post" action="/admin/settings/ui/sets/create" title="${escapeHtml(t('admin.ui.sets.createHint'))}">
            ${csrfHiddenField(csrfToken)}
            <button type="submit" class="button button-primary">${escapeHtml(t('admin.ui.sets.create'))}</button>
          </form>
        </div>
        <p class="admin-card-subtitle">${escapeHtml(t('admin.ui.sets.listHint'))}</p>
        <p class="admin-field-hint">${escapeHtml(t('admin.ui.sets.actionsHint'))}</p>
        <p><strong>${escapeHtml(t('admin.ui.sets.nowShown'))}</strong> ${escapeHtml(activeName)}${activeReason ? ` <span class="muted">— ${escapeHtml(activeReason)}</span>` : ''}</p>
        ${schedule.manual && schedule.mode !== 'off' ? `<p class="admin-field-hint">${escapeHtml(t('admin.ui.sets.manualHint'))}</p>
        <div class="ui-theme-card-actions">
          <form method="post" action="/admin/settings/ui/sets/resume">
            ${csrfHiddenField(csrfToken)}
            <button type="submit" class="button">${escapeHtml(t('admin.ui.sets.resume'))}</button>
          </form>
        </div>` : ''}
        <ul class="ui-theme-cards">${mainCard}${rows}</ul>
      </div>`;
}

/** The automatic schedule: its current mode in the summary, the form and the next switches. */
function renderScheduleSection({ schedule = {}, upcoming = [] } = {}, csrfToken = '') {
  const loc = getLocale() === 'en' ? 'en-GB' : 'ru-RU';
  const thisYear = new Date().getFullYear();
  const fmtAt = (date, withTime) => date.toLocaleString(loc, {
    day: 'numeric',
    month: 'long',
    ...(date.getFullYear() !== thisYear ? { year: 'numeric' } : {}),
    ...(withTime ? { hour: '2-digit', minute: '2-digit' } : {}),
  });
  const setName = (set) => (set ? `«${set.name}»` : t('admin.ui.sets.mainCardTitle'));
  const withTime = schedule.mode === 'rotate' && schedule.unit === 'hours';
  const modeRadio = (mode) => `
    <label class="admin-checkbox-label">
      <input type="radio" name="mode" value="${mode}" ${schedule.mode === mode ? 'checked' : ''}>
      ${escapeHtml(t(`admin.ui.sets.mode_${mode}`))}
    </label>`;
  const scheduleLabel = schedule.mode === 'calendar'
    ? t('admin.ui.sets.modeShortCalendar')
    : schedule.mode === 'rotate'
      ? tp('admin.ui.sets.modeShortRotate', {
        every: schedule.every,
        unit: schedule.unit === 'hours' ? t('admin.ui.sets.unitHours') : t('admin.ui.sets.unitDays'),
      })
      : t('admin.ui.sets.modeShortOff');
  const upcomingHtml = upcoming.length
    ? `<ul class="ui-theme-set-upcoming">${upcoming.map((c) => `<li><strong>${escapeHtml(fmtAt(c.at, withTime))}</strong> → ${escapeHtml(setName(c.set))}</li>`).join('')}</ul>`
    : '';
  const body = `
        ${upcomingHtml}
        <form method="post" action="/admin/settings/ui/sets/schedule" class="ui-theme-set-schedule">
          ${csrfHiddenField(csrfToken)}
          <div class="ui-theme-set-modes">
            ${modeRadio('off')}
            ${modeRadio('rotate')}
            ${modeRadio('calendar')}
          </div>
          <div class="ui-theme-set-rotate-only">
            <div class="ui-theme-set-every">
              <label for="ui-sets-every">${escapeHtml(t('admin.ui.sets.every'))}</label>
              <input type="number" id="ui-sets-every" name="every" min="1" max="365" value="${escapeHtml(String(schedule.every || 3))}">
              <select name="unit" aria-label="${escapeHtml(t('admin.ui.sets.every'))}">
                <option value="hours"${schedule.unit === 'hours' ? ' selected' : ''}>${escapeHtml(t('admin.ui.sets.unitHours'))}</option>
                <option value="days"${schedule.unit !== 'hours' ? ' selected' : ''}>${escapeHtml(t('admin.ui.sets.unitDays'))}</option>
              </select>
            </div>
            <input type="hidden" name="includeBase" value="0">
            <label class="admin-checkbox-label">
              <input type="checkbox" name="includeBase" value="1" ${schedule.includeBase !== false ? 'checked' : ''}>
              ${escapeHtml(t('admin.ui.sets.includeBase'))}
            </label>
            <span class="admin-field-hint">${escapeHtml(t('admin.ui.sets.rotateHint'))}</span>
          </div>
          <span class="admin-field-hint ui-theme-set-calendar-only">${escapeHtml(t('admin.ui.sets.calendarHint'))}</span>
          <div class="admin-actions-row">
            <button type="submit" class="button button-primary">${escapeHtml(t('admin.save'))}</button>
          </div>
        </form>`;
  return renderCollapsibleAdminCard({
    id: 'appearance-schedule',
    helpId: 'theme-schedule',
    title: t('admin.ui.sets.scheduleTitle'),
    subtitle: scheduleLabel,
    body,
  });
}

/** Page 1 of Admin → Appearance: what the site shows, site-wide content, every theme and the schedule. */
export function renderAdminAppearance({
  user, stats, indexStatus, siteName = '', homeSubtitle = '', homeNewestCount = '',
  homeNewestCountDefault = 12, showAppDownload = true, showProjectLogo = false, mainLook = {}, flash = '', csrfToken = '',
  themeSets = { sets: [], schedule: { mode: 'off' }, active: null, upcoming: [] },
}) {
  const flashType = flash === t('admin.ui.sets.errorNotFound') ? 'error' : 'success';
  const themesPanel = `
      ${renderThemeCardsSection({ sets: themeSets.sets || [], schedule: themeSets.schedule || {}, active: themeSets.active || null, mainLook, csrfToken })}
      ${renderScheduleSection({ schedule: themeSets.schedule || {}, upcoming: themeSets.upcoming || [] }, csrfToken)}`;
  const sitePanel = renderSiteSettingsCard({ siteName, homeSubtitle, homeNewestCount, homeNewestCountDefault, showAppDownload, showProjectLogo, csrfToken });
  const content = `
    ${flash ? renderAlert(flashType, flash) : ''}
    <div class="admin-appearance-layout">
      <p class="admin-page-intro">${escapeHtml(t('admin.ui.sets.listIntro'))}</p>
      ${renderAdminTabs('appearance', [
        { id: 'themes', label: t('admin.appearance.tabThemes') },
        { id: 'site', label: t('admin.appearance.tabSite') }
      ])}
      ${renderAdminTabPanel('appearance', 'themes', themesPanel)}
      ${renderAdminTabPanel('appearance', 'site', sitePanel)}
    </div>`;
  return pageShell({
    title: t('admin.ui.title'),
    content,
    user,
    stats,
    indexStatus,
    breadcrumbs: [{ label: t('admin.ui.title') }],
    mode: 'admin',
    currentPath: '/admin/appearance',
    csrfToken,
  });
}


export function renderAdminAppearanceTheme({
  user, stats, indexStatus, ui = {}, flash = '', csrfToken = '',
  editedTheme = null,
  themeSets = { sets: [], schedule: { mode: 'off' }, active: null, upcoming: [] },
}) {
  const logoPreview = ui.logoUrl
    ? `<img src="${escapeHtml(ui.logoUrl)}" alt="" class="ui-asset-preview">`
    : `<span class="muted">${escapeHtml(t('admin.ui.defaultAsset'))}</span>`;
  const faviconPreview = ui.faviconUrl
    ? `<img src="${escapeHtml(ui.faviconUrl)}" alt="" class="ui-asset-preview ui-asset-preview--favicon">`
    : `<span class="muted">${escapeHtml(t('admin.ui.defaultAsset'))}</span>`;
  const bgPreview = ui.backgroundUrl
    ? `<img src="${escapeHtml(ui.backgroundUrl)}" alt="" class="ui-asset-preview ui-asset-preview--bg">`
    : `<span class="muted">${escapeHtml(t('admin.ui.noBackground'))}</span>`;
  const headerPreview = (url, emptyKey = 'admin.ui.noHeader') => url
    ? `<img src="${escapeHtml(url)}" alt="" class="ui-asset-preview ui-asset-preview--bg">`
    : `<span class="muted">${escapeHtml(t(emptyKey))}</span>`;
  const fontPreview = ui.hasCustomFont
    ? `<div class="ui-font-preview">${escapeHtml(t('admin.ui.fontPreviewSample'))}</div>`
    : `<span class="muted">${escapeHtml(t('admin.ui.fontCustomEmpty'))}</span>`;

  /* `min` per role: text / muted / link 4.5 (AA), the accent as a fill 3 (WCAG 1.4.11). */
  const contrastBadge = (ratio, min = 4.5, fill = false) => {
    if (!Number.isFinite(Number(ratio))) return '<span class="ui-contrast-badge" data-ui-contrast hidden></span>';
    const low = Number(ratio) < min;
    const key = `admin.ui.${low ? 'contrastLow' : 'contrastOk'}${fill ? 'Fill' : ''}`;
    const title = t(key).split('{{min}}').join(String(min));
    return `<span class="ui-contrast-badge${low ? ' is-low' : ''}" data-ui-contrast title="${escapeHtml(title)}">${escapeHtml(String(ratio))}:1</span>`;
  };

  /* One color role of a theme mode: picker + hex + contrast with the surface + «Авто». */
  const colorRow = ({ theme, role, label, name, autoName = '', value, auto = false, contrast, locked = false, lockedTitle = '' }) => {
    const id = `ui-color-${role}-${theme}`;
    const disabled = auto || locked;
    return `
      <div class="ui-color-row" data-ui-color-row="${role}" data-ui-color-theme="${theme}">
        <label class="ui-color-row-label" for="${id}">${escapeHtml(label)}</label>
        <div class="ui-color-row-value">
          <input type="color" id="${id}" name="${name}" form="ui-main-form" value="${escapeHtml(value)}" data-ui-color-input${role === 'surface' ? ` data-ui-glass-color="${theme}"` : ''}${disabled ? ' disabled' : ''}${locked && lockedTitle ? ` title="${escapeHtml(lockedTitle)}"` : ''}>
          <code data-ui-color-hex>${escapeHtml(value)}</code>
          ${role === 'surface' ? '' : contrastBadge(contrast, role === 'accent' ? 3 : 4.5, role === 'accent')}
        </div>
        ${autoName ? `<label class="admin-checkbox-label ui-color-row-auto">
          <input type="checkbox" data-ui-color-auto ${auto ? 'checked' : ''}>
          ${escapeHtml(t('admin.ui.accentAuto'))}
        </label>
        <input type="hidden" name="${autoName}" value="${auto ? '1' : '0'}" form="ui-main-form" data-ui-color-auto-value>` : '<span></span>'}
      </div>`;
  };

  const glassThemeCard = (theme, palette, themeTitle, surfaceOpacity, ui) => {
    const opacity = Number(surfaceOpacity);
    const panelOpacity = Number.isFinite(opacity) ? opacity : 88;
    const isLight = theme === 'light';
    const suffix = isLight ? 'Light' : 'Dark';
    const previewPalette = isLight
      ? adjustLightTextForGlassOpacity(palette, panelOpacity)
      : palette;
    /* The glass fill sits on that mode's own page background, not on the admin page behind the card. */
    const glassFill = buildGlassPanelBackground(palette.surface, panelOpacity, isLight ? DEFAULT_GLASS_LIGHT : DEFAULT_GLASS_DARK);
    const panelBg = `linear-gradient(${glassFill}, ${glassFill}), ${palette.bg || palette.shellBg || palette.surface}`;
    const contrast =(isLight ? ui.contrastLight : ui.contrastDark) || {};
    return `
    <div class="ui-glass-theme-card" data-ui-glass-card="${theme}">
      <div class="ui-glass-theme-card-title">${escapeHtml(themeTitle)}</div>
      <div class="ui-glass-preview" data-ui-glass-preview-panel="${theme}" data-ui-glass-preview-light="${isLight ? '1' : '0'}" style="background:${escapeHtml(panelBg)};color:${escapeHtml(previewPalette.text)};">
        <div class="ui-glass-preview-main" data-ui-preview-role="text">${escapeHtml(t('admin.ui.glassPreviewSample'))}</div>
        <div class="ui-glass-preview-meta">
          <span data-ui-preview-role="muted" style="color:${escapeHtml(previewPalette.muted)}">${escapeHtml(t('admin.ui.glassPreviewMuted'))}</span>
          <span class="ui-glass-preview-link" data-ui-preview-role="link" style="color:${escapeHtml(palette.link)}">${escapeHtml(t('admin.ui.glassPreviewLink'))}</span>
        </div>
        <span class="ui-glass-preview-accent" data-ui-preview-role="accent" style="--preview-accent:${escapeHtml(palette.accent)}">${escapeHtml(t('admin.ui.glassPreviewAccent'))}</span>
      </div>
      <div class="ui-color-rows">
        ${colorRow({
          theme, role: 'surface', label: t('admin.ui.glassBaseColor'), name: `glassColor${suffix}`,
          value: palette.surface, locked: ui.dynamicThemeFromBg, lockedTitle: t('admin.ui.glassBaseColorLocked'),
        })}
        ${colorRow({
          theme, role: 'text', label: t('admin.ui.colorRoleText'), name: `glassText${suffix}`, autoName: `glassTextAuto${suffix}`,
          value: previewPalette.text, auto: isLight ? ui.glassTextAutoLight : ui.glassTextAutoDark, contrast: contrast.text,
        })}
        ${colorRow({
          theme, role: 'muted', label: t('admin.ui.colorRoleMuted'), name: `glassMuted${suffix}`, autoName: `glassMutedAuto${suffix}`,
          value: previewPalette.muted, auto: isLight ? ui.glassMutedAutoLight : ui.glassMutedAutoDark, contrast: contrast.muted,
        })}
        ${colorRow({
          theme, role: 'link', label: t('admin.ui.colorRoleLink'), name: `glassLink${suffix}`, autoName: `glassLinkAuto${suffix}`,
          value: palette.link, auto: isLight ? ui.glassLinkAutoLight : ui.glassLinkAutoDark, contrast: contrast.link,
        })}
        ${colorRow({
          theme, role: 'accent', label: t('admin.ui.accentColor'), name: `accent${suffix}`, autoName: `accentAuto${suffix}`,
          value: isLight ? ui.glassAccentLight : ui.glassAccentDark, auto: isLight ? ui.glassAccentAutoLight : ui.glassAccentAutoDark, contrast: contrast.accent,
        })}
      </div>
      <span class="admin-field-hint">${escapeHtml(ui.dynamicThemeFromBg ? t('admin.ui.glassBaseColorLockedHint') : t('admin.ui.colorRolesHint'))}</span>
      <span class="admin-field-hint ui-glass-contrast-warning" data-ui-glass-warning${ui.hasBackground && panelOpacity < GLASS_WARNING_OPACITY ? '' : ' hidden'}>${escapeHtml(t('admin.ui.glassContrastWarning').split('{{n}}').join(String(panelOpacity)))}</span>
    </div>`;
  };

  const assetBlock = (asset, title, hint, previewHtml, hasCustom, extraControls = '', accept = 'image/png,image/jpeg,image/webp,image/gif') => `
    <div class="ui-asset-block">
      <div class="ui-asset-block-meta">
        <strong>${escapeHtml(title)}${asset === 'background' ? renderAdminHelpLink('te-site-background') : ''}</strong>
        <span class="muted">${escapeHtml(hint)}</span>
      </div>
      <div class="ui-asset-block-row">
        <div class="ui-asset-block-preview">${previewHtml}</div>
        <div class="ui-asset-block-controls">
          <div class="ui-asset-block-buttons">
            <label for="ui-${asset}-input" class="button ui-asset-pick-btn">${escapeHtml(t('admin.ui.pickFile'))}</label>
            <input type="file" id="ui-${asset}-input" data-ui-asset="${asset}" accept="${accept}" hidden>
            <form method="post" action="/admin/settings/ui/remove" class="ui-asset-remove-form"${hasCustom ? '' : ' hidden'}>
              ${csrfHiddenField(csrfToken)}
              <input type="hidden" name="asset" value="${asset}">
              <input type="hidden" name="theme" value="${escapeHtml(editedTheme?.id || '')}">
              <button type="submit" class="button-danger">${escapeHtml(t('admin.ui.remove'))}</button>
            </form>
          </div>
          <p class="ui-asset-block-status muted" data-ui-upload-status="${asset}">${escapeHtml(t('admin.ui.uploadAutoHint'))}</p>
          ${extraControls ? `<div class="ui-asset-block-extra">${extraControls}</div>` : ''}
        </div>
      </div>
    </div>`;

  const selectPreset = (name, value, options, labels) => {
    let html = `<select id="ui-${name}" name="${name}" form="ui-main-form" class="admin-preset-select">`;
    for (const [optVal, optLabel] of Object.entries(labels)) {
      html += `<option value="${optVal}"${value === optVal ? ' selected' : ''}>${escapeHtml(optLabel)}</option>`;
    }
    html += '</select>';
    return html;
  };

  const selectFontSize = (value) => {
    const current = Number(value);
    let html = `<select id="ui-font-size" name="fontSize" form="ui-main-form" class="admin-preset-select">`;
    for (let px = MIN_FONT_SIZE_PX; px <= MAX_FONT_SIZE_PX; px += 1) {
      html += `<option value="${px}"${current === px ? ' selected' : ''}>${px} px</option>`;
    }
    html += '</select>';
    return html;
  };

  const fontUploadField = `
    <div class="admin-field-group">
      <label for="ui-font-input">${escapeHtml(t('admin.ui.fontCustomTitle'))}</label>
      <div class="ui-font-upload-toolbar">
        <label for="ui-font-input" class="button ui-font-upload-btn ui-asset-pick-btn">${escapeHtml(t('admin.ui.fontUploadBtn'))}</label>
        <input type="file" id="ui-font-input" data-ui-asset="font" accept=".woff2,.woff,.ttf,.otf,font/woff2,font/woff,application/font-woff,application/x-font-ttf,application/x-font-opentype" hidden>
        <form method="post" action="/admin/settings/ui/remove" class="ui-asset-remove-form"${ui.hasCustomFont ? '' : ' hidden'}>
          ${csrfHiddenField(csrfToken)}
          <input type="hidden" name="asset" value="font">
          <input type="hidden" name="theme" value="${escapeHtml(editedTheme?.id || '')}">
          <button type="submit" class="button-danger">${escapeHtml(t('admin.ui.remove'))}</button>
        </form>
      </div>
      <div class="ui-font-upload-preview">${fontPreview}</div>
      <p class="ui-asset-block-status muted" data-ui-upload-status="font">${escapeHtml(t('admin.ui.uploadAutoHint'))}</p>
      <span class="admin-field-hint">${escapeHtml(t('admin.ui.fontCustomHint'))}</span>
    </div>`;

  const activePreset = ui.activePreset || '';
  const presetButtons = `
    <div class="ui-preset-row" data-ui-presets>
      ${THEME_PRESETS.map((p) => `
        <button type="button" class="ui-preset-btn${activePreset === p.id ? ' is-active' : ''}" data-ui-preset="${p.id}" aria-pressed="${activePreset === p.id ? 'true' : 'false'}"
          data-preset-dark="${escapeHtml(p.dark.surface)}" data-preset-light="${escapeHtml(p.light.surface)}"
          data-preset-accent-dark="${escapeHtml(p.dark.accent || '')}" data-preset-accent-light="${escapeHtml(p.light.accent || '')}"
          title="${escapeHtml(t('admin.ui.preset.' + p.id))}">
          <span class="ui-preset-swatch" style="--preset-dark:${escapeHtml(p.dark.surface)};--preset-light:${escapeHtml(p.light.surface)};--preset-accent-dark:${escapeHtml(p.dark.accent || '#c4a35a')};--preset-accent-light:${escapeHtml(p.light.accent || '#8a6230')}"></span>
          <span class="ui-preset-name">${escapeHtml(t('admin.ui.preset.' + p.id))}</span>
        </button>`).join('')}
      <span class="ui-preset-custom" data-ui-preset-custom${activePreset === 'custom' ? '' : ' hidden'}>${escapeHtml(t('admin.ui.presetCustom'))}</span>
    </div>`;

  const content = `
    ${flash ? renderAlert('success', flash) : ''}
    <div class="admin-appearance-layout" data-ui-appearance-page data-ui-theme="${escapeHtml(editedTheme?.id || '')}">
      ${renderAppearanceEditorHead(editedTheme, themeSets, csrfToken)}
      <div class="admin-appearance-preview-bar" data-ui-preview-bar hidden>
        <span class="admin-appearance-preview-dot"></span>
        <span>${escapeHtml(t('admin.ui.livePreviewActive'))}</span>
      </div>

      ${renderAdminTabs('appearance', [
        { id: 'theme', label: t('admin.ui.tabTheme'), title: t('admin.ui.tabThemeHint') },
        { id: 'background', label: t('admin.ui.tabBackground') },
        { id: 'brand', label: t('admin.ui.tabBrand') },
        { id: 'effects', label: t('admin.ui.tabEffects') }
      ])}

      ${renderAdminTabPanel('appearance', 'theme', `
      <!-- Цвета, панели, форма и шрифт набора -->
      <div class="admin-card">
        <div class="admin-card-title">${escapeHtml(t('admin.ui.sectionColors'))}${renderAdminHelpLink('te-color-palettes')}</div>
        <div class="admin-card-subtitle">${escapeHtml(t('admin.ui.glassSectionHint'))}</div>
        <div class="admin-section-label">${escapeHtml(t('admin.ui.presetsTitle'))}</div>
        ${presetButtons}
        <span class="admin-field-hint">${escapeHtml(t('admin.ui.presetsHint'))}</span>
        <hr class="admin-divider">
        <div class="admin-field-group admin-field-group--compact">
          <label class="admin-checkbox-label ui-asset-checkbox">
            <input type="checkbox" name="dynamicThemeFromBg" value="1" form="ui-main-form" ${ui.dynamicThemeFromBg ? 'checked' : ''} ${ui.hasBackground ? '' : 'disabled'}>
            ${escapeHtml(t('admin.ui.dynamicThemeFromBg'))}
          </label>
          <span class="admin-field-hint">${escapeHtml(t('admin.ui.dynamicThemeFromBgHint'))}</span>
          <div class="admin-card-reset admin-card-reset--inline" data-ui-bg-palette-wrap${ui.hasBackground ? '' : ' hidden'}>
            <button type="button" class="button button-secondary" data-ui-refresh-bg-palette>${escapeHtml(t('admin.ui.refreshBgPalette'))}</button>
          </div>
        </div>
        <hr class="admin-divider">
        <div class="ui-glass-theme-grid">
          ${glassThemeCard('dark', ui.themePair.dark, t('admin.ui.glassThemeDark'), ui.surfaceOpacity, ui)}
          ${glassThemeCard('light', ui.themePair.light, t('admin.ui.glassThemeLight'), ui.surfaceOpacity, ui)}
        </div>
        ${`<div class="admin-card-reset" data-ui-reset-wrap="colors"${ui.hasCustomThemeColors ? '' : ' hidden'}><button type="button" class="button-danger" data-ui-reset="colors">${escapeHtml(t('admin.ui.resetColors'))}</button></div>`}
      </div>

      <div class="admin-card">
        <div class="admin-card-title">${escapeHtml(t('admin.ui.sectionPanels'))}${renderAdminHelpLink('te-glass-panels')}</div>
        <div class="admin-card-subtitle">${escapeHtml(t('admin.ui.sectionPanelsHint'))}</div>

        <div class="admin-form-grid admin-form-grid--gap-12">
          <div class="admin-field-group">
            <label for="ui-surface-opacity">${escapeHtml(t('admin.ui.surfaceOpacity'))}</label>
            <input type="range" id="ui-surface-opacity" name="surfaceOpacity" form="ui-main-form" min="0" max="100" step="1" value="${ui.surfaceOpacity}">
            <span class="admin-field-hint">${escapeHtml(t('admin.ui.surfaceOpacityHint'))} <strong data-ui-range-value="surfaceOpacity">${ui.surfaceOpacity}</strong></span>
          </div>
          <div class="admin-field-group">
            <label for="ui-surface-blur">${escapeHtml(t('admin.ui.surfaceBlur'))}</label>
            <input type="range" id="ui-surface-blur" name="surfaceBlur" form="ui-main-form" min="0" max="24" step="1" value="${ui.surfaceBlur}">
            <span class="admin-field-hint">${escapeHtml(t('admin.ui.surfaceBlurHint'))} <strong data-ui-range-value="surfaceBlur">${ui.surfaceBlur}</strong></span>
          </div>
        </div>
      </div>

      <!-- Форма и тени -->
      <div class="admin-card">
        <div class="admin-card-title">${escapeHtml(t('admin.ui.sectionShape'))}${renderAdminHelpLink('te-shape-shadows')}</div>
        <div class="admin-card-subtitle">${escapeHtml(t('admin.ui.sectionShapeHint'))}</div>
        <div class="admin-form-grid admin-form-grid--gap-12">
          <div class="admin-field-group">
            <label for="ui-radius-preset">${escapeHtml(t('admin.ui.radiusPreset'))}</label>
            ${selectPreset('radiusPreset', ui.radiusPreset, ['sharp', 'rounded', 'pill', 'custom'], {
              sharp: t('admin.ui.radiusSharp'),
              rounded: t('admin.ui.radiusRounded'),
              pill: t('admin.ui.radiusPill'),
              custom: t('admin.ui.radiusCustom'),
            })}
            <span class="admin-field-hint">${escapeHtml(t('admin.ui.radiusPresetHint'))}</span>
          </div>
          <div class="admin-field-group" data-ui-radius-scale-field${ui.radiusPreset === 'custom' ? '' : ' hidden'}>
            <label for="ui-radius-scale">${escapeHtml(t('admin.ui.radiusScale'))}</label>
            <input type="range" id="ui-radius-scale" name="radiusScale" form="ui-main-form" min="${MIN_RADIUS_SCALE}" max="${MAX_RADIUS_SCALE}" step="1" value="${ui.radiusScale}">
            <span class="admin-field-hint">${escapeHtml(t('admin.ui.radiusScaleHint'))} <strong data-ui-range-value="radiusScale">${ui.radiusScale}</strong></span>
          </div>
          <div class="admin-field-group">
            <label for="ui-shadow-preset">${escapeHtml(t('admin.ui.shadowPreset'))}</label>
            ${selectPreset('shadowPreset', ui.shadowPreset, ['none', 'subtle', 'normal', 'pronounced'], {
              none: t('admin.ui.shadowNone'),
              subtle: t('admin.ui.shadowSubtle'),
              normal: t('admin.ui.shadowNormal'),
              pronounced: t('admin.ui.shadowPronounced'),
            })}
            <span class="admin-field-hint">${escapeHtml(t('admin.ui.shadowPresetHint'))}</span>
          </div>
        </div>
        <div class="ui-shape-preview" data-ui-shape-preview aria-hidden="true">
          <span class="ui-shape-preview-label">${escapeHtml(t('admin.ui.shapePreviewTitle'))}</span>
          <div class="ui-shape-preview-chip"></div>
          <div class="ui-shape-preview-chip ui-shape-preview-chip--soft"></div>
        </div>
        ${`<div class="admin-card-reset" data-ui-reset-wrap="shape"${ui.hasCustomThemeShape ? '' : ' hidden'}><button type="button" class="button-danger" data-ui-reset="shape">${escapeHtml(t('admin.ui.resetShape'))}</button></div>`}
      </div>

      <!-- Типографика и плотность -->
      <div class="admin-card">
        <div class="admin-card-title">${escapeHtml(t('admin.ui.sectionTypography'))}${renderAdminHelpLink('te-typography-density')}</div>
        <div class="admin-card-subtitle">${escapeHtml(t('admin.ui.sectionTypographyHint'))}</div>
        <div class="admin-typography-fields">
          <div class="admin-form-grid admin-form-grid--gap-12 admin-form-grid--align-start">
            <div class="admin-field-group">
              <label for="ui-fontFamily">${escapeHtml(t('admin.ui.fontFamily'))}</label>
              ${selectPreset('fontFamily', ui.fontFamily, ['inter', 'system', 'serif', 'georgia', 'merriweather', 'rounded', 'mono', 'custom'], {
                inter: t('admin.ui.fontFamilyInter'),
                system: t('admin.ui.fontFamilySystem'),
                serif: t('admin.ui.fontFamilySerif'),
                georgia: t('admin.ui.fontFamilyGeorgia'),
                merriweather: t('admin.ui.fontFamilyMerriweather'),
                rounded: t('admin.ui.fontFamilyRounded'),
                mono: t('admin.ui.fontFamilyMono'),
                custom: t('admin.ui.fontFamilyCustom'),
              })}
              <span class="admin-field-hint">${escapeHtml(t('admin.ui.fontFamilyHint'))}</span>
            </div>
            ${fontUploadField}
          </div>
          <div class="admin-form-grid admin-form-grid--3 admin-form-grid--gap-12">
            <div class="admin-field-group">
              <label for="ui-font-size">${escapeHtml(t('admin.ui.fontScale'))}</label>
              ${selectFontSize(ui.fontSize)}
              <span class="admin-field-hint">${escapeHtml(t('admin.ui.fontScaleHint'))}</span>
            </div>
            <div class="admin-field-group">
              <label for="ui-heading-scale">${escapeHtml(t('admin.ui.headingScale'))}</label>
              <input type="range" id="ui-heading-scale" name="headingScale" form="ui-main-form" min="${MIN_HEADING_SCALE}" max="${MAX_HEADING_SCALE}" step="5" value="${ui.headingScale}">
              <span class="admin-field-hint">${escapeHtml(t('admin.ui.headingScaleHint'))} <strong data-ui-range-value="headingScale">${ui.headingScale}</strong>%</span>
            </div>
            <div class="admin-field-group">
              <label for="ui-density">${escapeHtml(t('admin.ui.density'))}</label>
              ${selectPreset('density', ui.density, ['compact', 'normal', 'comfortable'], {
                compact: t('admin.ui.densityCompact'),
                normal: t('admin.ui.densityNormal'),
                comfortable: t('admin.ui.densityComfortable'),
              })}
              <span class="admin-field-hint">${escapeHtml(t('admin.ui.densityHint'))}</span>
            </div>
          </div>
        </div>
        ${`<div class="admin-card-reset" data-ui-reset-wrap="typography"${ui.hasCustomThemeTypography ? '' : ' hidden'}><button type="button" class="button-danger" data-ui-reset="typography">${escapeHtml(t('admin.ui.resetTypography'))}</button></div>`}
      </div>`)}

      ${renderAdminTabPanel('appearance', 'background', `
      <div class="admin-card">
        ${assetBlock('background', t('admin.ui.backgroundTitle'), t('admin.ui.backgroundHint'), bgPreview, ui.hasBackground)}
        ${`<div data-ui-bg-section${ui.hasBackground ? '' : ' hidden'}>`}
        <hr class="admin-divider">
        <div class="admin-form-grid admin-form-grid--gap-12">
          <div class="admin-field-group">
            <label for="ui-bg-blur">${escapeHtml(t('admin.ui.bgBlur'))}</label>
            <input type="range" id="ui-bg-blur" name="bgBlur" form="ui-main-form" min="0" max="24" step="1" value="${ui.blur}">
            <span class="admin-field-hint">${escapeHtml(t('admin.ui.bgBlurHint'))} <strong data-ui-range-value="bgBlur">${ui.blur}</strong></span>
          </div>
          <div class="admin-field-group">
            <label for="ui-bg-overlay">${escapeHtml(t('admin.ui.bgOverlay'))}</label>
            <input type="range" id="ui-bg-overlay" name="bgOverlay" form="ui-main-form" min="0" max="80" step="1" value="${ui.bgContrast}">
            <span class="admin-field-hint">${escapeHtml(t('admin.ui.bgOverlayHint'))} <strong data-ui-range-value="bgOverlay">${ui.bgContrast}</strong></span>
          </div>
        </div>
        <div class="admin-form-grid admin-form-grid--gap-12">
          <div class="admin-field-group">
            <label for="ui-bg-size">${escapeHtml(t('admin.ui.bgSize'))}</label>
            ${selectPreset('bgSize', ui.bgSize, ['cover', 'contain', 'tile'], {
              cover: t('admin.ui.bgSizeCover'),
              contain: t('admin.ui.bgSizeContain'),
              tile: t('admin.ui.bgSizeTile'),
            })}
            <span class="admin-field-hint">${escapeHtml(t('admin.ui.bgSizeHint'))}</span>
          </div>
          <div class="admin-field-group">
            <label for="ui-bg-position">${escapeHtml(t('admin.ui.bgPosition'))}</label>
            ${selectPreset('bgPosition', ui.bgPosition, ['center', 'top', 'bottom', 'left', 'right'], {
              center: t('admin.ui.bgPositionCenter'),
              top: t('admin.ui.bgPositionTop'),
              bottom: t('admin.ui.bgPositionBottom'),
              left: t('admin.ui.bgPositionLeft'),
              right: t('admin.ui.bgPositionRight'),
            })}
            <span class="admin-field-hint">${escapeHtml(t('admin.ui.bgPositionHint'))}</span>
          </div>
        </div>
        <div class="admin-form-grid admin-form-grid--gap-12">
          <div class="ui-color-field">
            <div class="ui-color-field-head">
              <label for="ui-overlay-dark">${escapeHtml(t('admin.ui.overlayColorDark'))}</label>
              <label class="admin-checkbox-label ui-accent-auto-label">
                <input type="checkbox" data-ui-overlay-auto="dark" ${ui.overlayColorAutoDark ? 'checked' : ''}>
                ${escapeHtml(t('admin.ui.accentAuto'))}
              </label>
            </div>
            <div class="ui-color-field-row">
              <input type="color" id="ui-overlay-dark" name="overlayColorDark" form="ui-main-form" value="${escapeHtml(ui.overlayColorDark)}" data-ui-overlay="dark"${ui.overlayColorAutoDark ? ' disabled' : ''}>
              <code data-ui-overlay-hex="dark">${escapeHtml(ui.overlayColorDark)}</code>
            </div>
            <input type="hidden" name="overlayColorAutoDark" id="ui-overlay-auto-dark" value="${ui.overlayColorAutoDark ? '1' : '0'}" form="ui-main-form">
          </div>
          <div class="ui-color-field">
            <div class="ui-color-field-head">
              <label for="ui-overlay-light">${escapeHtml(t('admin.ui.overlayColorLight'))}</label>
              <label class="admin-checkbox-label ui-accent-auto-label">
                <input type="checkbox" data-ui-overlay-auto="light" ${ui.overlayColorAutoLight ? 'checked' : ''}>
                ${escapeHtml(t('admin.ui.accentAuto'))}
              </label>
            </div>
            <div class="ui-color-field-row">
              <input type="color" id="ui-overlay-light" name="overlayColorLight" form="ui-main-form" value="${escapeHtml(ui.overlayColorLight)}" data-ui-overlay="light"${ui.overlayColorAutoLight ? ' disabled' : ''}>
              <code data-ui-overlay-hex="light">${escapeHtml(ui.overlayColorLight)}</code>
            </div>
            <input type="hidden" name="overlayColorAutoLight" id="ui-overlay-auto-light" value="${ui.overlayColorAutoLight ? '1' : '0'}" form="ui-main-form">
          </div>
        </div>
        </div>
        ${`<div class="admin-card-reset" data-ui-reset-wrap="sliders"${ui.hasCustomThemeSliders ? '' : ' hidden'}><button type="button" class="button-danger" data-ui-reset="sliders">${escapeHtml(t('admin.ui.resetSliders'))}</button></div>`}
      </div>

      <div class="admin-card">
        <div class="admin-card-title">${escapeHtml(t('admin.ui.sectionCover'))}${renderAdminHelpLink('te-fallback-cover')}</div>
        <div class="admin-card-subtitle">${escapeHtml(t('admin.ui.sectionCoverHint'))}</div>
        <div class="cover-fallback-layout">
          <div class="card cover-fallback-sample" aria-hidden="true">
            <div class="cover cover-fallback-active">
              <span class="cover-fallback">
                ${renderCoverFallbackImage()}
                <span class="cover-fallback-overlay"></span>
                <span class="cover-fallback-copy">
                  <span class="cover-fallback-title">${escapeHtml(t('admin.ui.coverPreviewTitle'))}</span>
                  <span class="cover-fallback-author">${escapeHtml(t('admin.ui.coverPreviewAuthor'))}</span>
                </span>
              </span>
            </div>
          </div>
          <div class="cover-fallback-controls">
            ${assetBlock('cover', t('admin.ui.coverImage'), t('admin.ui.coverImageHint'), ui.coverFallbackUrl ? `<img src="${escapeHtml(ui.coverFallbackUrl)}" alt="" class="ui-asset-preview">` : `<span class="muted">${escapeHtml(t('admin.ui.defaultAsset'))}</span>`, ui.hasCustomCover)}
            <hr class="admin-divider">
            <div class="admin-form-grid admin-form-grid--gap-12">
              <div class="admin-field-group">
                <label for="ui-cover-title-font">${escapeHtml(t('admin.ui.coverTitleFont'))}</label>
                <select id="ui-cover-title-font" name="coverTitleFont" form="ui-main-form" class="admin-preset-select">
                  ${Object.keys(COVER_TITLE_FONTS).map((id) => `<option value="${id}"${ui.coverTitleFont === id ? ' selected' : ''}>${escapeHtml(t('admin.ui.coverFont.' + id))}</option>`).join('')}
                </select>
              </div>
              <div class="admin-field-group">
                <label for="ui-cover-title-color">${escapeHtml(t('admin.ui.coverTitleColor'))}</label>
                <input type="color" id="ui-cover-title-color" name="coverTitleColor" form="ui-main-form" value="${escapeHtml(ui.coverTitleColor || '#f6f1e6')}">
                <span class="admin-field-hint">${escapeHtml(t('admin.ui.coverTitleColorHint'))}</span>
              </div>
              <div class="admin-field-group">
                <label for="ui-cover-title-shadow">${escapeHtml(t('admin.ui.coverTitleShadow'))}</label>
                <input type="range" id="ui-cover-title-shadow" name="coverTitleShadow" form="ui-main-form" min="${MIN_COVER_TITLE_SHADOW}" max="${MAX_COVER_TITLE_SHADOW}" step="1" value="${ui.coverTitleShadow ?? DEFAULT_COVER_TITLE_SHADOW}">
                <span class="admin-field-hint">${escapeHtml(t('admin.ui.coverTitleShadowHint'))} <strong data-ui-range-value="coverTitleShadow">${ui.coverTitleShadow ?? DEFAULT_COVER_TITLE_SHADOW}</strong></span>
              </div>
              <div class="admin-field-group">
                <label for="ui-cover-title-size">${escapeHtml(t('admin.ui.coverTitleSize'))}</label>
                <input type="range" id="ui-cover-title-size" name="coverTitleSize" form="ui-main-form" min="${MIN_COVER_TITLE_SIZE}" max="${MAX_COVER_TITLE_SIZE}" step="5" value="${ui.coverTitleSize ?? 100}">
                <span class="admin-field-hint">${escapeHtml(t('admin.ui.coverTitleSizeHint'))} <strong data-ui-range-value="coverTitleSize">${ui.coverTitleSize ?? 100}</strong></span>
              </div>
              <div class="admin-field-group">
                <label for="ui-cover-title-x">${escapeHtml(t('admin.ui.coverTitleX'))}</label>
                <input type="range" id="ui-cover-title-x" name="coverTitleX" form="ui-main-form" min="${MIN_COVER_TITLE_OFFSET}" max="${MAX_COVER_TITLE_OFFSET}" step="1" value="${ui.coverTitleX ?? 0}">
                <span class="admin-field-hint">${escapeHtml(t('admin.ui.coverTitleXHint'))} <strong data-ui-range-value="coverTitleX">${ui.coverTitleX ?? 0}</strong></span>
              </div>
              <div class="admin-field-group">
                <label for="ui-cover-title-y">${escapeHtml(t('admin.ui.coverTitleY'))}</label>
                <input type="range" id="ui-cover-title-y" name="coverTitleY" form="ui-main-form" min="${MIN_COVER_TITLE_OFFSET}" max="${MAX_COVER_TITLE_OFFSET}" step="1" value="${ui.coverTitleY ?? 0}">
                <span class="admin-field-hint">${escapeHtml(t('admin.ui.coverTitleYHint'))} <strong data-ui-range-value="coverTitleY">${ui.coverTitleY ?? 0}</strong></span>
              </div>
            </div>
          </div>
        </div>
        ${`<div class="admin-card-reset" data-ui-reset-wrap="cover"${ui.hasCustomCoverFallback ? '' : ' hidden'}><button type="button" class="button-danger" data-ui-reset="cover">${escapeHtml(t('admin.ui.resetCover'))}</button></div>`}
      </div>`)}

      ${renderAdminTabPanel('appearance', 'brand', `
      <!-- Логотип и шапка набора -->
      <div class="admin-card">
        <div class="admin-card-title">${escapeHtml(t('admin.ui.sectionAssets'))}${renderAdminHelpLink('te-logo-favicon')}</div>
        <div class="admin-card-subtitle">${escapeHtml(t('admin.ui.sectionAssetsHint'))}</div>
        ${assetBlock('logo', t('admin.ui.logoTitle'), t('admin.ui.logoHint'), logoPreview, ui.hasLogo, `
          <label class="admin-checkbox-label ui-asset-checkbox">
            <input type="checkbox" form="ui-main-form" name="showLogo" value="1" ${ui.showLogo !== false ? 'checked' : ''}>
            ${escapeHtml(t('admin.ui.showLogo'))}
          </label>
          <label class="admin-checkbox-label ui-asset-checkbox">
            <input type="checkbox" form="ui-main-form" name="showLogoOnLogin" value="1" ${ui.showLogoOnLogin !== false ? 'checked' : ''}>
            ${escapeHtml(t('admin.ui.showLogoOnLogin'))}
          </label>`)}
        <hr class="admin-divider">
        ${assetBlock('favicon', t('admin.ui.faviconTitle'), t('admin.ui.faviconHint'), faviconPreview, Boolean(ui.faviconUrl))}
      </div>

      <div class="admin-card">
        <div class="admin-card-title">${escapeHtml(t('admin.ui.headerTitle'))}${renderAdminHelpLink('te-header-banner')}</div>
        <div class="admin-card-subtitle">${escapeHtml(t('admin.ui.headerHint'))}</div>
        <label class="admin-checkbox-label">
          <input type="checkbox" form="ui-main-form" name="showHeader" value="1" ${ui.showHeader !== false ? 'checked' : ''}>
          ${escapeHtml(t('admin.ui.showHeader'))}
        </label>
        ${['light', 'dark'].map((mode) => {
    const url = ui.headerVariants?.[mode];
    return `<hr class="admin-divider">${assetBlock(`header-${mode}`, t(`admin.ui.header${mode === 'light' ? 'Light' : 'Dark'}Title`), '',
      headerPreview(url || ui.headerUrl), Boolean(url))}`;
  }).join('')}
        ${`<div data-ui-header-section>`}
        <hr class="admin-divider">
        <div class="admin-form-grid admin-form-grid--3 admin-form-grid--gap-12">
          <div class="admin-field-group">
            <label for="ui-header-height">${escapeHtml(t('admin.ui.headerHeight'))}</label>
            <input type="range" id="ui-header-height" name="headerHeight" form="ui-main-form" min="${MIN_HEADER_HEIGHT}" max="${MAX_HEADER_HEIGHT}" step="10" value="${ui.headerHeight}">
            <span class="admin-field-hint">${escapeHtml(t('admin.ui.headerHeightHint'))} <strong data-ui-range-value="headerHeight">${ui.headerHeight}</strong></span>
          </div>
          <div class="admin-field-group">
            <label for="ui-headerPosition">${escapeHtml(t('admin.ui.headerPosition'))}</label>
            ${selectPreset('headerPosition', ui.headerPosition, ['center', 'top', 'bottom'], {
              center: t('admin.ui.bgPositionCenter'),
              top: t('admin.ui.bgPositionTop'),
              bottom: t('admin.ui.bgPositionBottom'),
            })}
            <span class="admin-field-hint">${escapeHtml(t('admin.ui.headerPositionHint'))}</span>
          </div>
          <div class="admin-field-group">
            <label for="ui-headerSize">${escapeHtml(t('admin.ui.headerSize'))}</label>
            ${selectPreset('headerSize', ui.headerSize, ['contain', 'cover'], {
              contain: t('admin.ui.bgSizeContain'),
              cover: t('admin.ui.bgSizeCover'),
            })}
            <span class="admin-field-hint">${escapeHtml(t('admin.ui.headerSizeHint'))}</span>
          </div>
        </div>
        </div>
      </div>`)}

      ${renderAdminTabPanel('appearance', 'effects', `
      <!-- Эффекты и рукопись набора -->
      <div class="admin-card">
        <div class="admin-card-title">${escapeHtml(t('admin.ui.sectionEffects'))}${renderAdminHelpLink('theme-editor-effects')}</div>
        <div class="admin-card-subtitle">${escapeHtml(t('admin.ui.sectionEffectsHint'))}</div>
        <div class="admin-field-group admin-field-group--compact">
          <label class="admin-checkbox-label ui-asset-checkbox">
            <input type="checkbox" form="ui-main-form" name="book3d" value="1" ${ui.book3d !== false ? 'checked' : ''}>
            ${escapeHtml(t('admin.ui.book3d'))}
          </label>
          <span class="admin-field-hint">${escapeHtml(t('admin.ui.book3dHint'))}</span>
        </div>
        <div class="admin-field-group admin-field-group--compact">
          <label class="admin-checkbox-label ui-asset-checkbox">
            <input type="checkbox" form="ui-main-form" name="pageTransitions" value="1" ${ui.pageTransitions !== false ? 'checked' : ''}>
            ${escapeHtml(t('admin.ui.pageTransitions'))}
          </label>
          <span class="admin-field-hint">${escapeHtml(t('admin.ui.pageTransitionsHint'))}</span>
        </div>
        <div class="admin-field-group admin-field-group--compact">
          <label class="admin-checkbox-label ui-asset-checkbox">
            <input type="checkbox" form="ui-main-form" name="coverDim" value="1" ${ui.coverDim !== false ? 'checked' : ''}>
            ${escapeHtml(t('admin.ui.coverDim'))}
          </label>
          <span class="admin-field-hint">${escapeHtml(t('admin.ui.coverDimHint'))}</span>
        </div>
        <div class="admin-field-group admin-field-group--compact">
          <span class="admin-field-label">${escapeHtml(t('admin.ui.decor'))}</span>
          <div class="ui-decor-options">
            ${['snow', 'leaves', 'garland'].map((v) => {
    const name = `decor${v[0].toUpperCase()}${v.slice(1)}`;
    const on = String(ui.decor || '').split(',').includes(v);
    return `<label class="admin-checkbox-label">
              <input type="checkbox" form="ui-main-form" name="${name}" value="1" ${on ? 'checked' : ''}>
              ${escapeHtml(t(`admin.ui.decor${v[0].toUpperCase()}${v.slice(1)}`))}
            </label>`;
  }).join('')}
          </div>
          <span class="admin-field-hint">${escapeHtml(t('admin.ui.decorHint'))}</span>
        </div>
        <hr class="admin-divider">
        <label class="admin-checkbox-label">
          <input type="checkbox" form="ui-main-form" name="manuscriptWash" value="1" ${ui.manuscriptWash !== false ? 'checked' : ''}>
          ${escapeHtml(t('admin.ui.manuscriptWash'))}
        </label>
        <div data-ui-manuscript-fields${ui.manuscriptWash === false ? ' hidden' : ''}>
          <div class="admin-form-grid admin-form-grid--3 admin-form-grid--gap-12">
            <div class="admin-field-group">
              <label for="ui-manuscript-font">${escapeHtml(t('admin.ui.manuscriptFont'))}</label>
              <select id="ui-manuscript-font" name="manuscriptFont" form="ui-main-form" class="admin-preset-select">
                ${Object.keys(COVER_TITLE_FONTS).map((id) => `<option value="${id}"${(ui.manuscriptFont || DEFAULT_MANUSCRIPT_FONT) === id ? ' selected' : ''}>${escapeHtml(t('admin.ui.coverFont.' + id))}</option>`).join('')}
              </select>
            </div>
            <div class="admin-field-group">
              <label for="ui-manuscript-ink">${escapeHtml(t('admin.ui.manuscriptInk'))}</label>
              <input type="range" id="ui-manuscript-ink" name="manuscriptInk" form="ui-main-form" min="${MIN_MANUSCRIPT_INK}" max="${MAX_MANUSCRIPT_INK}" step="1" value="${ui.manuscriptInk ?? DEFAULT_MANUSCRIPT_INK}">
              <span class="admin-field-hint">${escapeHtml(t('admin.ui.manuscriptInkHint'))} <strong data-ui-range-value="manuscriptInk">${ui.manuscriptInk ?? DEFAULT_MANUSCRIPT_INK}</strong></span>
            </div>
            <div class="admin-field-group">
              <label for="ui-manuscript-size">${escapeHtml(t('admin.ui.manuscriptSize'))}</label>
              <input type="range" id="ui-manuscript-size" name="manuscriptSize" form="ui-main-form" min="${MIN_MANUSCRIPT_SIZE}" max="${MAX_MANUSCRIPT_SIZE}" step="5" value="${ui.manuscriptSize ?? DEFAULT_MANUSCRIPT_SIZE}">
              <span class="admin-field-hint">${escapeHtml(t('admin.ui.manuscriptSizeHint'))} <strong data-ui-range-value="manuscriptSize">${ui.manuscriptSize ?? DEFAULT_MANUSCRIPT_SIZE}</strong></span>
            </div>
          </div>
          <div class="admin-field-group">
            <label for="ui-manuscript-text">${escapeHtml(t('admin.ui.manuscriptText'))}</label>
            <textarea id="ui-manuscript-text" name="manuscriptText" form="ui-main-form" rows="5" maxlength="${MAX_MANUSCRIPT_TEXT}" placeholder="${escapeHtml(t('admin.ui.manuscriptTextPlaceholder'))}">${escapeHtml(ui.manuscriptText || '')}</textarea>
            <span class="admin-field-hint">${escapeHtml(t('admin.ui.manuscriptTextHint'))}</span>
          </div>
          ${`<div class="admin-card-reset" data-ui-reset-wrap="manuscript"${ui.hasCustomManuscript ? '' : ' hidden'}><button type="button" class="button-danger" data-ui-reset="manuscript">${escapeHtml(t('admin.ui.resetManuscript'))}</button></div>`}
        </div>
      </div>`)}

      <!-- Основная форма сохранения: пишет в набор, который открыт, или в основной -->
      <form id="ui-main-form" method="post" action="/admin/settings/ui" data-track-dirty>
        ${csrfHiddenField(csrfToken)}
        <input type="hidden" name="theme" value="${escapeHtml(editedTheme?.id || '')}">
      </form>

      <!-- Кнопка сохранения: подпись говорит, сохранено ли уже и куда уйдёт -->
      <div class="admin-appearance-save">
        <span class="admin-appearance-save-target" data-ui-save-label
          data-clean="${escapeHtml(t('admin.ui.sets.saveClean'))}"
          data-dirty="${escapeHtml(editedTheme ? tp('admin.ui.sets.saveTarget', { name: editedTheme.name }) : t('admin.ui.sets.saveTargetMain'))}">${escapeHtml(t('admin.ui.sets.saveClean'))}</span>
        <button type="submit" form="ui-main-form" class="button button-primary admin-appearance-save-btn" data-ui-save-button>${escapeHtml(t('admin.save'))}</button>
      </div>
    </div>`;
  return pageShell({
    title: editedTheme
      ? tp('admin.ui.sets.editorPageTitle', { name: editedTheme.name })
      : t('admin.ui.sets.editorPageTitleMain'),
    content,
    user,
    stats,
    indexStatus,
    breadcrumbs: [{ label: t('admin.ui.title') }],
    mode: 'admin',
    currentPath: '/admin/appearance/theme',
    csrfToken
  });
}
