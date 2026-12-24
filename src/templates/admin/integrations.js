/**
 * Admin SMTP, Telegram, conversion, and delivery templates.
 */
import {
  escapeHtml, csrfHiddenField, pageShell, renderAlert, t, tp
} from '../shared.js';
import { cspNonceAttr } from '../../middleware/security-headers.js';
import { config } from '../../config.js';
import {
  FORMAT_LABELS,
  getConfiguredDownloadFormats
} from '../../download-formats.js';
import { DOWNLOAD_FILENAME_STYLES } from '../../download-filename.js';
import { FB2_WEBP_MODES } from '../../fb2-webp-images.js';
import { FB2CNG_OPTION_DEFS, isFb2cngOptionSupported, fb2cngOptionValues } from '../../fb2cng-options.js';
import {
  TELEGRAM_DEFAULT_PROFILE_DESCRIPTION,
  TELEGRAM_DEFAULT_PROFILE_SHORT,
  TELEGRAM_DEFAULT_WELCOME,
  TELEGRAM_DEFAULT_NEW_BOOKS_ANNOUNCE,
  TELEGRAM_DEFAULT_WELCOME_BUTTONS,
  TELEGRAM_DEFAULT_ANNOUNCE_BUTTONS,
} from '../../telegram-bot-defaults.js';
import { renderAdminHelpLink, renderAdminTabs, renderAdminTabPanel, renderCollapsibleAdminCard } from './helpers.js';

export function renderSmtpForm(smtp, csrfToken) {
  const hasSavedPassword = Boolean(smtp.hasPassword || smtp.pass);
  return `
      <div class="admin-card">
        <div class="admin-card-title">${escapeHtml(t('admin.smtp.cardTitle'))}${renderAdminHelpLink('smtp-server')}</div>
        <div class="admin-card-subtitle">${escapeHtml(t('admin.smtp.cardSubtitle'))}</div>
        <form method="POST" action="/admin/smtp" data-track-dirty>
          ${csrfHiddenField(csrfToken)}
          <div class="admin-field-group">
            <label for="admin-host">${escapeHtml(t('admin.smtp.host'))}</label>
            <input id="admin-host" type="text" name="host" value="${escapeHtml(smtp.host || '')}" placeholder="smtp.gmail.com">
          </div>
          <div class="admin-form-grid admin-form-grid--port">
            <div class="admin-field-group">
              <label for="admin-port">${escapeHtml(t('admin.smtp.port'))}</label>
              <input id="admin-port" type="number" name="port" value="${smtp.port || 587}" placeholder="587">
            </div>
            <div class="admin-field-group">
              <div class="admin-checkbox-row">
                <label class="admin-checkbox-label" for="admin-secure">
                  <input id="admin-secure" type="checkbox" name="secure" value="1" ${smtp.secure ? 'checked' : ''}>
                  <span>${escapeHtml(t('admin.smtp.ssl'))}</span>
                </label>
              </div>
            </div>
          </div>
          <div class="admin-field-group">
            <label for="admin-user">${escapeHtml(t('admin.smtp.user'))}</label>
            <input id="admin-user" type="text" name="user" value="${escapeHtml(smtp.user || '')}" placeholder="your@gmail.com" autocomplete="off">
          </div>
          <div class="admin-field-group">
            <label for="admin-pass">${escapeHtml(t('admin.smtp.pass'))}</label>
            <input id="admin-pass" type="password" name="pass" value="" placeholder="${escapeHtml(hasSavedPassword ? t('admin.smtp.passSavedPlaceholder') : 'App Password')}" autocomplete="off">
            ${hasSavedPassword ? `
              <div class="admin-checkbox-row">
                <label class="admin-checkbox-label" for="admin-clear-pass">
                  <input id="admin-clear-pass" type="checkbox" name="clearPass" value="1">
                  <span>${escapeHtml(t('admin.smtp.clearPass'))}</span>
                </label>
              </div>` : ''}
            <span class="admin-field-hint">${escapeHtml(t('admin.smtp.passHint'))} <a href="https://myaccount.google.com/apppasswords" target="_blank" rel="noopener">App Password</a></span>
          </div>
          <div class="admin-field-group">
            <label for="admin-from">${escapeHtml(t('admin.smtp.from'))}</label>
            <input id="admin-from" type="email" name="from" value="${escapeHtml(smtp.from || '')}" placeholder="your@gmail.com">
          </div>
          <div class="admin-actions-row">
            <button type="submit" class="button button-primary">${escapeHtml(t('admin.save'))}</button>
            <button type="submit" name="test" value="1" class="button">${escapeHtml(t('admin.smtp.test'))}</button>
          </div>
        </form>
      </div>
  `;
}

export function renderTelegramConnection(tg, botRunning) {
  const statusLabel = botRunning ? escapeHtml(t('admin.telegram.statusRunning')) : escapeHtml(t('admin.telegram.statusStopped'));
  const tokenSaved = Boolean(tg.token);
  return `
    <div class="admin-layout-2col">
      <div class="admin-card">
        <div class="admin-card-title">${escapeHtml(t('admin.telegram.connectionTitle'))}${renderAdminHelpLink('tg-token-enable')}</div>
        <div class="admin-card-subtitle">${escapeHtml(t('admin.telegram.cardSubtitle'))}</div>
        <div class="admin-tg-status">
          <span class="admin-tg-status-dot${botRunning ? ' is-running' : ''}" aria-hidden="true"></span>
          <span>${statusLabel}</span>
        </div>
        <div class="admin-field-group">
          <div class="admin-checkbox-row">
            <label class="admin-checkbox-label" for="admin-tg-enabled">
              <input id="admin-tg-enabled" type="checkbox" name="enabled" value="1" ${tg.enabled !== false ? 'checked' : ''}>
              <span>${escapeHtml(t('admin.telegram.enabled'))}</span>
            </label>
          </div>
        </div>
        <div class="admin-field-group">
          <label for="admin-token">${escapeHtml(t('admin.telegram.token'))}</label>
          <input id="admin-token" type="password" name="token" value="" placeholder="${tokenSaved ? escapeHtml(t('admin.telegram.tokenSavedPlaceholder')) : '123456789:AAxxxxxx...'}" autocomplete="new-password">
          <span class="admin-field-hint">${escapeHtml(t('admin.telegram.tokenHint'))} <a href="https://t.me/BotFather" target="_blank" rel="noopener">@BotFather</a>${tokenSaved ? ` · ${escapeHtml(t('admin.telegram.tokenSavedHint'))}` : ''}</span>
        </div>
        <div class="admin-field-group">
          <label for="admin-telegramApiUrl">${escapeHtml(t('admin.telegram.apiUrl'))}</label>
          <input id="admin-telegramApiUrl" type="url" name="telegramApiUrl" value="${escapeHtml(tg.apiUrl || '')}" placeholder="${escapeHtml(tg.apiUrlDefault || 'https://api.telegram.org')}" autocomplete="off" spellcheck="false">
          <span class="admin-field-hint">${escapeHtml(t('admin.telegram.apiUrlHint'))}</span>
        </div>
        <p class="admin-field-hint">${escapeHtml(t('admin.telegram.botAvatarHint'))}</p>
      </div>
      <div class="admin-card">
        <div class="admin-card-title">${escapeHtml(t('admin.telegram.accessTitle'))}${renderAdminHelpLink('tg-access-mode')}</div>
        <div class="admin-field-group">
          <label for="admin-allowedUsers">${escapeHtml(t('admin.telegram.allowedUsers'))}</label>
          <input id="admin-allowedUsers" type="text" name="allowedUsers" value="${escapeHtml(tg.allowedUsers || '')}" placeholder="123456789, 987654321">
          <span class="admin-field-hint">${escapeHtml(t('admin.telegram.allowedUsersHint'))}</span>
        </div>
        <div class="admin-field-group">
          <label for="admin-accessMode">${escapeHtml(t('admin.telegram.accessMode'))}</label>
          <select id="admin-accessMode" name="accessMode">
            <option value="whitelist_or_linked" ${(tg.accessMode || 'whitelist_or_linked') === 'whitelist_or_linked' ? 'selected' : ''}>${escapeHtml(t('admin.telegram.accessModeWhitelistOrLinked'))}</option>
            <option value="linked_only" ${tg.accessMode === 'linked_only' ? 'selected' : ''}>${escapeHtml(t('admin.telegram.accessModeLinkedOnly'))}</option>
            <option value="open" ${tg.accessMode === 'open' ? 'selected' : ''}>${escapeHtml(t('admin.telegram.accessModeOpen'))}</option>
          </select>
          <span class="admin-field-hint">${escapeHtml(t('admin.telegram.accessModeHint'))}</span>
        </div>
      </div>
    </div>`;
}

export function renderAdminSmtp({ user, stats, indexStatus, smtp = {}, passwordResetEnabled = false, publicBaseUrl = '', flash = '', csrfToken = '' }) {
  const content = `
    ${flash ? renderAlert('success', flash) : ''}
    <p class="admin-page-intro">${escapeHtml(t('admin.smtp.intro'))}</p>
    <div class="admin-layout-2col">
      ${renderSmtpForm(smtp, csrfToken)}

      <div class="admin-card">
        <div class="admin-card-title">${escapeHtml(t('admin.smtp.passwordResetTitle'))}${renderAdminHelpLink('password-reset')}</div>
        <div class="admin-card-subtitle">${escapeHtml(t('admin.smtp.passwordResetHint'))}</div>
        <form method="POST" action="/admin/settings/password-reset" data-track-dirty>
          ${csrfHiddenField(csrfToken)}
          <div class="admin-field-group">
            <div class="admin-checkbox-row">
              <label class="admin-checkbox-label" for="admin-password-reset-enabled">
                <input type="hidden" name="enabled" value="0">
                <input id="admin-password-reset-enabled" type="checkbox" name="enabled" value="1" ${passwordResetEnabled ? 'checked' : ''}>
                <span>${escapeHtml(t('admin.smtp.passwordResetEnabled'))}</span>
              </label>
            </div>
          </div>
          <div class="admin-field-group">
            <label for="admin-publicBaseUrl">${escapeHtml(t('admin.smtp.publicBaseUrl'))}</label>
            <input id="admin-publicBaseUrl" type="url" name="publicBaseUrl" value="${escapeHtml(publicBaseUrl || '')}" placeholder="https://books.example.com" autocomplete="off">
            <span class="admin-field-hint">${escapeHtml(t('admin.smtp.publicBaseUrlHint'))}</span>
          </div>
          <div class="admin-actions-row">
            <button type="submit" class="button button-primary">${escapeHtml(t('admin.save'))}</button>
          </div>
        </form>
      </div>
    </div>`;
  return pageShell({ title: t('admin.smtp.title'), content, user, stats, indexStatus, breadcrumbs: [{ label: t('admin.smtp.title') }], mode: 'admin', currentPath: '/admin/smtp', csrfToken });
}

export function renderAdminTelegram({ user, stats, indexStatus, tg = {}, botRunning = false, flash = '', csrfToken = '' }) {
  const profileDescription = tg.profileDescription || TELEGRAM_DEFAULT_PROFILE_DESCRIPTION;
  const profileShortDescription = tg.profileShortDescription || TELEGRAM_DEFAULT_PROFILE_SHORT;
  const welcomeMessage = tg.welcomeMessage || TELEGRAM_DEFAULT_WELCOME;
  const newBooksAnnounceTemplate = tg.newBooksAnnounceTemplate || TELEGRAM_DEFAULT_NEW_BOOKS_ANNOUNCE;
  const announceChatCount = Number(tg.announceChatCount) || 0;

  const connectionPanel = renderTelegramConnection(tg, botRunning);
  const templatesPanel = `
    <div class="admin-layout-2col">
      <div class="admin-card">
        <div class="admin-card-title">${escapeHtml(t('admin.telegram.textsTitle'))}${renderAdminHelpLink('templates')}</div>
        <div class="admin-field-group">
          <label for="admin-profileDescription">${escapeHtml(t('admin.telegram.profileDescription'))}</label>
          <textarea id="admin-profileDescription" name="profileDescription" rows="5">${escapeHtml(profileDescription)}</textarea>
          <span class="admin-field-hint">${escapeHtml(t('admin.telegram.profileDescriptionHint'))}</span>
        </div>
        <div class="admin-field-group">
          <label for="admin-profileShortDescription">${escapeHtml(t('admin.telegram.profileShortDescription'))}</label>
          <input id="admin-profileShortDescription" type="text" name="profileShortDescription" value="${escapeHtml(profileShortDescription)}" maxlength="120">
          <span class="admin-field-hint">${escapeHtml(t('admin.telegram.profileShortDescriptionHint'))}</span>
        </div>
        <div class="admin-field-group">
          <label for="admin-welcomeMessage">${escapeHtml(t('admin.telegram.welcomeMessage'))}</label>
          <textarea id="admin-welcomeMessage" name="welcomeMessage" rows="7">${escapeHtml(welcomeMessage)}</textarea>
          <span class="admin-field-hint">${escapeHtml(t('admin.telegram.welcomeMessageHint'))}</span>
        </div>
        <div class="admin-field-group">
          <label for="admin-welcomeButtons">${escapeHtml(t('admin.telegram.welcomeButtons'))}</label>
          <textarea id="admin-welcomeButtons" name="welcomeButtons" rows="4" placeholder="${escapeHtml(t('admin.telegram.buttonsPlaceholder'))}">${escapeHtml(tg.welcomeButtons || TELEGRAM_DEFAULT_WELCOME_BUTTONS)}</textarea>
          <span class="admin-field-hint">${escapeHtml(t('admin.telegram.buttonsHint'))}</span>
        </div>
      </div>
      <div class="admin-card">
        <div class="admin-card-title">${escapeHtml(t('admin.telegram.newBooksAnnounce'))}${renderAdminHelpLink('tg-announcements')}</div>
        <div class="admin-card-subtitle">${escapeHtml(tp('admin.telegram.newBooksAnnounceHint', { count: announceChatCount }))}</div>
        <div class="admin-field-group">
          <div class="admin-checkbox-row">
            <label class="admin-checkbox-label" for="admin-newBooksAnnounceEnabled">
              <input id="admin-newBooksAnnounceEnabled" type="checkbox" name="newBooksAnnounceEnabled" value="1" ${tg.newBooksAnnounceEnabled ? 'checked' : ''}>
              <span>${escapeHtml(t('admin.telegram.newBooksAnnounceEnabled'))}</span>
            </label>
          </div>
        </div>
        <div class="admin-field-group">
          <label for="admin-newBooksAnnounceTemplate">${escapeHtml(t('admin.telegram.newBooksAnnounce'))}</label>
          <textarea id="admin-newBooksAnnounceTemplate" name="newBooksAnnounceTemplate" rows="6">${escapeHtml(newBooksAnnounceTemplate)}</textarea>
          <span class="admin-field-hint">${escapeHtml(t('admin.telegram.newBooksAnnounceTemplateHint'))}</span>
        </div>
        <div class="admin-field-group">
          <label for="admin-announceButtons">${escapeHtml(t('admin.telegram.announceButtons'))}</label>
          <textarea id="admin-announceButtons" name="announceButtons" rows="4" placeholder="${escapeHtml(t('admin.telegram.buttonsPlaceholder'))}">${escapeHtml(tg.announceButtons || TELEGRAM_DEFAULT_ANNOUNCE_BUTTONS)}</textarea>
          <span class="admin-field-hint">${escapeHtml(t('admin.telegram.buttonsHint'))}</span>
        </div>
        <div class="admin-subsection">
          <div class="admin-field-group">
            <label for="admin-newBooksAnnounceTestCount">${escapeHtml(t('admin.telegram.newBooksAnnounceTestCount'))}</label>
            <div class="admin-actions-row">
              <input id="admin-newBooksAnnounceTestCount" type="number" name="newBooksAnnounceTestCount" value="3" min="1" max="99999" class="admin-input-sm">
              <button type="submit" class="button" formaction="/admin/telegram/test-announce" formmethod="post">${escapeHtml(t('admin.telegram.testAnnounce'))}</button>
            </div>
            <span class="admin-field-hint">${escapeHtml(t('admin.telegram.testAnnounceHint'))}</span>
          </div>
        </div>
      </div>
    </div>`;

  const content = `
    ${flash ? renderAlert('success', flash) : ''}
    <p class="admin-page-intro">${escapeHtml(t('admin.telegram.intro'))}</p>
    <form method="POST" action="/admin/telegram" data-track-dirty>
      ${csrfHiddenField(csrfToken)}
      ${renderAdminTabs('telegram', [
        { id: 'connection', label: t('admin.telegram.tabConnection') },
        { id: 'templates', label: t('admin.telegram.tabTemplates') }
      ])}
      ${renderAdminTabPanel('telegram', 'connection', connectionPanel)}
      ${renderAdminTabPanel('telegram', 'templates', templatesPanel)}
      <div class="admin-appearance-save">
        <button type="submit" class="button button-primary admin-appearance-save-btn">${escapeHtml(t('admin.save'))}</button>
        <button type="submit" name="test" value="1" class="button">${escapeHtml(t('admin.telegram.test'))}</button>
      </div>
    </form>`;
  return pageShell({ title: t('admin.telegram.title'), content, user, stats, indexStatus, breadcrumbs: [{ label: t('admin.telegram.title') }], mode: 'admin', currentPath: '/admin/telegram', csrfToken });
}

/** Админка → Контент → «Конвертация» (fb2cng): настройки (`FB2CNG_OPTION_DEFS`) + управление самим fbc. */
export function renderAdminConversionCard({ values = {}, templateDefaults = {}, fbc = {}, previewFormats = ['epub2', 'epub3'], fontLabel = (v) => String(v).slice(5), customBase = false, csrfToken = '', error = '' }) {
  const groups = ['text', 'templates', 'fix', 'images', 'fonts', 'css', 'vignettes', 'kindle', 'pdf', 'md'];
  const defs = FB2CNG_OPTION_DEFS.filter((def) => isFb2cngOptionSupported(def));
  const valueLabel = (def, o) => t(`admin.conv.val.${def.key}.${o}`);
  const field = (def, extraGroupClass = '') => {
    const id = `fb2cng-${def.key}`;
    const name = `fb2cng_${def.key}`;
    const label = escapeHtml(t(`admin.conv.opt.${def.key}`));
    const v = values[def.key];
    const groupClass = extraGroupClass ? `admin-field-group ${extraGroupClass}` : 'admin-field-group';
    if (def.type === 'bool') {
      return `<label class="admin-checkbox-label" for="${id}">
        <input type="checkbox" id="${id}" name="${name}" value="1" ${v ? 'checked' : ''}>
        <span>${label}</span>
      </label>`;
    }
    if (def.type === 'font') {
      return `<div class="${groupClass}"><label for="${id}">${label}</label>
        <select id="${id}" name="${name}">
          <option value="" ${v ? '' : 'selected'}>${escapeHtml(t('admin.conv.font.none'))}</option>
          ${v ? `<option value="${escapeHtml(v)}" selected>${escapeHtml(fontLabel(v))}</option>` : ''}
        </select>
        <input type="file" accept=".ttf,.otf,font/ttf,font/otf" data-font-upload="${id}" aria-label="${label}">
      </div>`;
    }
    if (def.type === 'vignette') {
      const opts = ['off', 'builtin', ...(String(v).startsWith('file:') ? [v] : [])];
      return `<div class="${groupClass}"><label for="${id}">${label}</label>
        <select id="${id}" name="${name}">${opts.map((o) =>
          `<option value="${escapeHtml(o)}" ${v === o ? 'selected' : ''}>${escapeHtml(o.startsWith('file:') ? tp('admin.conv.vg.file', { name: o.slice(5) }) : t(`admin.conv.val.vignette.${o}`))}</option>`).join('')}</select>
        <input type="file" accept="image/png,image/jpeg,image/gif,image/webp" data-vg-upload="${id}" aria-label="${label}">
      </div>`;
    }
    if (def.type === 'enum') {
      const choices = fb2cngOptionValues(def);
      // a value this fbc does not know (saved under a newer one) is not written — show the effective default
      const sel = choices.includes(v) ? v : def.def;
      return `<div class="${groupClass}"><label for="${id}">${label}</label>
        <select id="${id}" name="${name}">${choices.map((o) =>
          `<option value="${escapeHtml(o)}" ${sel === o ? 'selected' : ''}>${escapeHtml(valueLabel(def, o))}</option>`).join('')}</select></div>`;
    }
    if (def.type === 'text' || def.type === 'css') {
      const shown = v || templateDefaults[def.key] || '';
      const rows = def.type === 'css' ? 16 : 7;
      const hint = def.type === 'css' ? `<span class="admin-field-hint">${escapeHtml(t('admin.conv.cssHint'))}</span>` : '';
      return `<div class="${groupClass}"><label for="${id}">${label}</label>
        <textarea id="${id}" name="${name}" rows="${rows}" spellcheck="false" autocomplete="off" class="admin-code-textarea">${escapeHtml(shown)}</textarea>${hint}</div>`;
    }
    const step = def.type === 'float' ? '0.05' : '1';
    return `<div class="${groupClass}"><label for="${id}">${label}</label>
      <input type="number" id="${id}" name="${name}" value="${escapeHtml(String(v))}" min="${def.min}" max="${def.max}" step="${step}" class="admin-input-sm"></div>`;
  };

  const renderGroupBody = (g) => {
    const groupDefs = defs.filter((d) => d.group === g);
    if (g === 'fonts') {
      return ['text', 'head', 'drop'].map((role) => `
        <div class="admin-subsection" data-font-role="${role}">
          <div class="admin-subsection-title">${escapeHtml(t(`admin.conv.fonts.role.${role}`))}</div>
          <div class="admin-form-grid">
            ${groupDefs.filter((d) => d.role === role && d.type !== 'font').map((d) => field(d)).join('')}
          </div>
          <div class="admin-font-files" data-font-files="${role}" ${values[`font_${role}_family`] === 'custom' ? '' : 'hidden'}>
            <div class="admin-form-grid">
              ${groupDefs.filter((d) => d.role === role && d.type === 'font').map((d) => field(d)).join('')}
            </div>
          </div>
        </div>`).join('');
    }
    if (g === 'templates' || g === 'css') {
      return groupDefs.map((d) => field(d)).join('');
    }
    if (g === 'vignettes') {
      return `<div class="admin-form-grid">
        ${groupDefs.map((d) => field(d, d.key === 'vg_width' ? 'admin-field-group--full' : '')).join('')}
      </div>`;
    }
    const scalarDefs = groupDefs.filter((d) => d.type !== 'bool');
    const boolDefs = groupDefs.filter((d) => d.type === 'bool');
    const parts = [];
    if (scalarDefs.length) {
      parts.push(`<div class="admin-form-grid">${scalarDefs.map((d) => field(d)).join('')}</div>`);
    }
    if (boolDefs.length) {
      const checks = `<div class="admin-form-grid">${boolDefs.map((d) => field(d)).join('')}</div>`;
      parts.push(scalarDefs.length ? `<div class="admin-subsection">${checks}</div>` : checks);
    }
    return parts.join('');
  };

  const sourceLabel = { env: 'admin.conv.fbc.srcEnv', admin: 'admin.conv.fbc.srcAdmin', bundled: 'admin.conv.fbc.srcBundled' }[fbc.source] || 'admin.conv.fbc.srcBundled';
  const latest = fbc.latest || null;
  const hasUpdate = Boolean(latest && fbc.version && fbc.compare > 0);
  const fbcActionForm = (action, label, extra = '') => `
    <form method="post" action="${action}" ${extra}>
      ${csrfHiddenField(csrfToken)}
      <button type="submit" class="button admin-compact-btn">${escapeHtml(label)}</button>
    </form>`;
  const fbcBox = `
    <div class="admin-card admin-utility-strip" id="fbc">
      <div>
        <div class="admin-toolbar-group">
          <strong>${escapeHtml(t('admin.conv.fbc.title'))}${renderAdminHelpLink('fbc-binary')}</strong>
          <span>
            ${escapeHtml(fbc.version ? tp('admin.conv.fbc.installed', { version: fbc.version }) : t('admin.conv.fbc.unknown'))}
            <span class="muted"> · ${escapeHtml(t(sourceLabel))}</span>
          </span>
          ${latest ? `<span class="muted">${escapeHtml(tp(hasUpdate || !fbc.version ? 'admin.conv.fbc.available' : 'admin.conv.fbc.upToDate', { version: latest.version, date: String(latest.publishedAt || '').slice(0, 10) || '—' }))}</span>` : ''}
          ${fbc.source === 'env' ? `<span class="muted">${escapeHtml(t('admin.conv.fbc.envLocked'))}</span>` : ''}
          ${fbc.updateSupported === false ? `<span class="muted">${escapeHtml(t('admin.conv.fbc.unsupported'))}</span>` : ''}
        </div>
        <div class="admin-field-hint">${escapeHtml(t('admin.conv.fbc.hint'))}</div>
      </div>
      <div class="admin-toolbar-group">
        ${fbc.updateSupported === false ? '' : fbcActionForm('/admin/conversion/fbc-check', t('admin.conv.fbc.check'))}
        ${fbc.source !== 'env' && fbc.updateSupported !== false && latest && (hasUpdate || !fbc.version)
          ? fbcActionForm('/admin/conversion/fbc-update', tp('admin.conv.fbc.update', { version: latest.version }), `data-confirm="${escapeHtml(tp('admin.conv.fbc.updateConfirm', { version: latest.version }))}"`)
          : ''}
        ${fbc.source === 'admin' ? fbcActionForm('/admin/conversion/fbc-reset', t('admin.conv.fbc.reset'), `data-confirm="${escapeHtml(t('admin.conv.fbc.resetConfirm'))}"`) : ''}
      </div>
    </div>`;

  const activeGroups = groups.filter((g) => defs.some((d) => d.group === g));
  const groupCards = activeGroups.map((g) => {
    const subtitle = g === 'templates'
      ? t('admin.conv.templatesHint')
      : g === 'fonts'
        ? t('admin.conv.fontsHint')
        : '';
    return renderCollapsibleAdminCard({
      id: `conv-group-${g}`,
      helpId: `fbc-${g}`,
      title: t(`admin.conv.group.${g}`),
      subtitle,
      body: renderGroupBody(g),
      open: g === 'text' || g === 'templates',
    });
  }).join('');

  return `
    ${error ? renderAlert('error', error) : ''}
    ${fbcBox}
    <div class="admin-split-preview">
      <div id="conversion">
        <form method="post" action="/admin/conversion" data-track-dirty>
          ${csrfHiddenField(csrfToken)}
          <div class="admin-card">
            <div class="admin-card-title">${escapeHtml(t('admin.conv.settingsTitle'))}${renderAdminHelpLink('converter')}</div>
            <div class="admin-card-subtitle">${escapeHtml(t('admin.conv.hint'))}</div>
            ${customBase ? `<p class="admin-field-hint">${escapeHtml(t('admin.conv.customBase'))}</p>` : ''}
          </div>
          ${groupCards}
          <div class="admin-appearance-save">
            <button type="submit" class="button button-primary admin-appearance-save-btn">${escapeHtml(t('admin.conv.save'))}</button>
            <button type="submit" name="reset" value="1" class="button">${escapeHtml(t('admin.conv.reset'))}</button>
          </div>
        </form>
        <script${cspNonceAttr()}>
        (function () {
          var m = document.querySelector('meta[name="csrf-token"]');
          ['text', 'head', 'drop'].forEach(function (role) {
            var fam = document.getElementById('fb2cng-font_' + role + '_family');
            var files = document.querySelector('[data-font-files="' + role + '"]');
            if (!fam || !files) return;
            fam.addEventListener('change', function () { files.hidden = fam.value !== 'custom'; });
          });
          document.querySelectorAll('[data-font-upload]').forEach(function (inp) {
            inp.addEventListener('change', function () {
              var f = inp.files && inp.files[0];
              if (!f) return;
              var sel = document.getElementById(inp.dataset.fontUpload);
              f.arrayBuffer().then(function (buf) {
                return fetch('/admin/conversion/font', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/octet-stream', 'x-csrf-token': m ? m.content : '', 'x-file-name': encodeURIComponent(f.name) },
                  body: buf
                });
              }).then(function (x) { return x.json(); }).then(function (j) {
                if (!j.ok) { alert(j.error || 'error'); inp.value = ''; return; }
                var o = document.createElement('option');
                o.value = j.token; o.textContent = j.label;
                sel.appendChild(o); sel.value = j.token;
              }).catch(function (e) { alert(e.message); });
            });
          });
          document.querySelectorAll('[data-vg-upload]').forEach(function (inp) {
            inp.addEventListener('change', function () {
              var f = inp.files && inp.files[0];
              if (!f) return;
              var sel = document.getElementById(inp.dataset.vgUpload);
              var r = new FileReader();
              r.onload = function () {
                fetch('/admin/conversion/vignette', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', 'x-csrf-token': m ? m.content : '' },
                  body: JSON.stringify({ data: String(r.result).split(',')[1] || '' })
                }).then(function (x) { return x.json(); }).then(function (j) {
                  if (!j.ok) { alert(j.error || 'error'); inp.value = ''; return; }
                  var o = document.createElement('option');
                  o.value = j.token; o.textContent = j.label;
                  sel.appendChild(o); sel.value = j.token;
                }).catch(function (e) { alert(e.message); });
              };
              r.readAsDataURL(f);
            });
          });
        })();
        </script>
      </div>
      <div class="admin-card admin-split-preview-pane" id="conv-preview">
        <div class="admin-card-title">${escapeHtml(t('admin.conv.pv.title'))}${renderAdminHelpLink('fbc-live-preview')}</div>
        <div class="admin-card-subtitle">${escapeHtml(t('admin.conv.pv.hint'))}</div>
        <div class="admin-field-group">
          <input type="text" id="conv-pv-book" placeholder="${escapeHtml(t('admin.conv.pv.bookPlaceholder'))}" aria-label="${escapeHtml(t('admin.conv.pv.bookPlaceholder'))}" autocomplete="off">
        </div>
        <div class="admin-actions-row">
          <select id="conv-pv-format" aria-label="${escapeHtml(t('admin.conv.pv.title'))}">${previewFormats.map((f) => `<option value="${escapeHtml(f)}">${escapeHtml(FORMAT_LABELS[f] || f.toUpperCase())}</option>`).join('')}</select>
          <button type="button" class="button" id="conv-pv-run">${escapeHtml(t('admin.conv.pv.run'))}</button>
          <span class="muted" id="conv-pv-status" aria-live="polite"></span>
        </div>
        <div id="conv-pv-out" hidden>
          <div id="conv-pv-meta"></div>
          <div id="conv-pv-note" hidden data-kindle="${escapeHtml(t('admin.conv.pv.kindleNote'))}" data-download="${escapeHtml(t('admin.conv.pv.download'))}"></div>
          <div class="admin-field-group">
            <select id="conv-pv-page" aria-label="${escapeHtml(t('admin.conv.pv.title'))}"></select>
          </div>
          <iframe id="conv-pv-frame" class="admin-conv-frame" sandbox="allow-same-origin" title="${escapeHtml(t('admin.conv.pv.title'))}"></iframe>
        </div>
        <script${cspNonceAttr()}>
        (function () {
          var run = document.getElementById('conv-pv-run');
          if (!run) return;
          var st = document.getElementById('conv-pv-status');
          var out = document.getElementById('conv-pv-out');
          var meta = document.getElementById('conv-pv-meta');
          var pageSel = document.getElementById('conv-pv-page');
          var frame = document.getElementById('conv-pv-frame');
          var form = document.querySelector('#conversion form[action="/admin/conversion"]');
          var csrf = document.querySelector('meta[name="csrf-token"]');
          pageSel.addEventListener('change', function () { frame.src = pageSel.value; });
          function esc(s) { var d = document.createElement('div'); d.textContent = s == null ? '' : String(s); return d.innerHTML; }
          run.addEventListener('click', function () {
            var fields = {};
            new FormData(form).forEach(function (v, k) { if (typeof v === 'string') fields[k] = v; });
            run.disabled = true; st.textContent = '…';
            fetch('/admin/conversion/preview', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'x-csrf-token': csrf ? csrf.content : '' },
              body: JSON.stringify({ fields: fields, book: document.getElementById('conv-pv-book').value, format: document.getElementById('conv-pv-format').value })
            }).then(function (r) { return r.json(); }).then(function (j) {
              run.disabled = false;
              if (!j.ok) { st.textContent = j.error || 'error'; out.hidden = true; return; }
              st.textContent = '';
              var h = '';
              if (j.meta.cover) h += '<img src="' + esc(j.meta.cover) + '" alt="" style="height:120px;border-radius:4px">';
              h += '<div><strong>' + esc(j.meta.title) + '</strong>';
              if ((j.meta.authors || []).length) h += '<br>' + esc(j.meta.authors.join(', '));
              if (j.meta.series) h += '<br>' + esc(j.meta.series) + (j.meta.seriesIndex ? ' #' + esc(j.meta.seriesIndex) : '');
              h += '<br><span class="muted">' + esc(j.source) + ' · ' + Math.round(j.meta.size / 1024) + ' KB';
              if (j.kind === 'epub') h += ' · ' + j.pages.length;
              h += '</span></div>';
              meta.innerHTML = h;
              var note = document.getElementById('conv-pv-note');
              if (j.kind === 'kindle' && j.download) {
                note.hidden = false;
                note.innerHTML = esc(note.dataset.kindle) + ' <a href="' + esc(j.download.href) + '" download>' + esc(note.dataset.download) + ' (' + esc(j.download.ext.toUpperCase()) + ', ' + Math.round(j.download.size / 1024) + ' KB)</a>';
              } else { note.hidden = true; note.textContent = ''; }
              pageSel.innerHTML = '';
              j.pages.forEach(function (p, i) {
                var o = document.createElement('option'); o.value = p.href; o.textContent = (i + 1) + '. ' + p.title; pageSel.appendChild(o);
              });
              pageSel.hidden = j.pages.length < 2;
              if (j.kind === 'pdf') frame.removeAttribute('sandbox'); else frame.setAttribute('sandbox', 'allow-same-origin');
              out.hidden = false;
              var first = (j.kind === 'epub' || j.kind === 'kindle') && j.pages.length > 1 ? 1 : 0;
              pageSel.selectedIndex = first; frame.src = j.pages[first].href;
            }).catch(function (e) { run.disabled = false; st.textContent = e.message; });
          });
        })();
        </script>
      </div>
    </div>`;
}

/** Админка → «Конвертация»: отдельная страница с карточкой fbc / настроек / предпросмотра. */
export function renderAdminConversion({ user, stats, indexStatus, deliveryHtml = '', cardHtml = '', flash = '', csrfToken = '' }) {
  const content = `
    ${flash ? renderAlert('success', flash) : ''}
    <p class="admin-page-intro">${escapeHtml(t('admin.conv.pageIntro'))}</p>
    ${renderAdminTabs('conversion', [
      { id: 'delivery', label: t('admin.conv.tabDelivery') },
      { id: 'converter', label: t('admin.conv.tabConverter') }
    ])}
    ${renderAdminTabPanel('conversion', 'delivery', deliveryHtml)}
    ${renderAdminTabPanel('conversion', 'converter', cardHtml)}`;
  return pageShell({
    title: t('admin.conv.pageTitle'),
    content,
    user,
    stats,
    indexStatus,
    breadcrumbs: [{ label: t('admin.badge'), href: '/admin' }, { label: t('admin.conv.pageTitle') }],
    mode: 'admin',
    currentPath: '/admin/conversion',
    csrfToken
  });
}

/** «Конвертация» → «Скачивание»: какие форматы предлагать, как называть файлы, что делать с WebP в FB2. */
export function renderAdminDeliveryCard({ disabledDownloadFormatSet = new Set(), downloadFilenameStyle = 'translit-full', downloadFilenameTemplate = '', fb2WebpMode = 'keep', overwriteFb2Info = false, csrfToken = '' }) {
  const downloadFormatChips = getConfiguredDownloadFormats().map((code) => {
    const checked = !disabledDownloadFormatSet.has(code);
    const label = FORMAT_LABELS[code] || code.toUpperCase();
    return `
      <label class="admin-chip-toggle" title="${escapeHtml(code)}">
        <input type="checkbox" name="enabled_download_format" value="${escapeHtml(code)}" ${checked ? 'checked' : ''}>
        <span>${escapeHtml(label)}</span>
      </label>`;
  }).join('');

  return `
    <form method="POST" action="/admin/conversion/delivery" data-track-dirty>
      ${csrfHiddenField(csrfToken)}
      <div class="admin-layout-2col" id="delivery">
        <div class="admin-card">
          <div class="admin-card-title">${escapeHtml(t('admin.conv.deliveryTitle'))}${renderAdminHelpLink('delivery')}</div>
          <div class="admin-card-subtitle">${escapeHtml(t('admin.conv.deliveryHint'))}</div>
          <div class="admin-subsection">
            <div class="admin-card-toolbar">
              <div class="admin-subsection-title">${escapeHtml(t('admin.content.downloadSection'))}</div>
              <label class="admin-checkbox-label" for="download-format-toggle-all">
                <input type="checkbox" id="download-format-toggle-all" title="${escapeHtml(t('admin.content.toggleAll'))}">
                <span class="muted">${escapeHtml(t('admin.content.toggleAll'))}</span>
              </label>
            </div>
            <p class="admin-field-hint">${escapeHtml(t('admin.content.downloadHint'))}</p>
            ${config.fb2cngPath ? '' : `<p class="admin-field-hint">${escapeHtml(t('admin.content.downloadFb2cngHint'))}</p>`}
            <div class="admin-chip-group">${downloadFormatChips}</div>
          </div>
          <div class="admin-subsection">
            <div class="admin-subsection-title">${escapeHtml(t('admin.content.filenameSection'))}${renderAdminHelpLink('filename-template')}</div>
            <p class="admin-field-hint">${escapeHtml(t('admin.content.filenameHint'))}</p>
            <div class="admin-field-group">
              <label for="download-filename-style">${escapeHtml(t('admin.content.filenameLabel'))}</label>
              <select id="download-filename-style" name="download_filename_style">
                ${DOWNLOAD_FILENAME_STYLES.map((style) => `
                  <option value="${escapeHtml(style)}" ${downloadFilenameStyle === style ? 'selected' : ''}>${escapeHtml(t(`admin.content.filename.${style}`))}</option>
                `).join('')}
              </select>
            </div>
            <div class="admin-field-group">
              <label for="download-filename-template">${escapeHtml(t('admin.content.filenameTemplateLabel'))}</label>
              <input type="text" id="download-filename-template" name="download_filename_template" value="${escapeHtml(downloadFilenameTemplate)}" maxlength="500" autocomplete="off" placeholder="[%Series%/][%SeriesNo% - ]%Author% - %Title% (%Year%)">
              <span class="admin-field-hint">${escapeHtml(t('admin.content.filenameTemplateHint'))}</span>
              <span class="admin-field-hint" id="download-filename-template-preview" aria-live="polite"></span>
            </div>
          </div>
        </div>
        <div class="admin-card">
          <div class="admin-card-title">${escapeHtml(t('admin.content.webpSection'))}${renderAdminHelpLink('fb2-webp-images')}</div>
          <div class="admin-card-subtitle">${escapeHtml(t('admin.content.webpHint'))}</div>
          <div class="admin-field-group">
            <label for="fb2-webp-images">${escapeHtml(t('admin.content.webpLabel'))}</label>
            <select id="fb2-webp-images" name="fb2_webp_images">
              ${FB2_WEBP_MODES.map((mode) => `
                <option value="${escapeHtml(mode)}" ${fb2WebpMode === mode ? 'selected' : ''}>${escapeHtml(t(`admin.content.webp.${mode}`))}</option>
              `).join('')}
            </select>
          </div>
          <div class="admin-subsection">
            <div class="admin-subsection-title">${escapeHtml(t('admin.content.fb2InfoSection'))}${renderAdminHelpLink('overwrite-fb2-info')}</div>
            <p class="admin-field-hint">${escapeHtml(t('admin.content.fb2InfoHint'))}</p>
            <div class="admin-field-group">
              <div class="admin-checkbox-row">
                <label class="admin-checkbox-label" for="overwrite-fb2-info">
                  <input type="checkbox" id="overwrite-fb2-info" name="overwrite_fb2_info" value="1"${overwriteFb2Info ? ' checked' : ''}>
                  <span>${escapeHtml(t('admin.content.fb2InfoLabel'))}</span>
                </label>
              </div>
            </div>
          </div>
        </div>
      </div>
      <div class="admin-actions-row">
        <button type="submit" class="button button-primary">${escapeHtml(t('admin.save'))}</button>
      </div>
    </form>
    <script${cspNonceAttr()}>
      document.getElementById('download-format-toggle-all')?.addEventListener('change', function() {
        document.querySelectorAll('input[name="enabled_download_format"]').forEach(cb => { cb.checked = this.checked; });
      });
      document.querySelectorAll('input[name="enabled_download_format"]').forEach(cb => {
        cb.addEventListener('change', updateGlobalDownloadFormatToggle);
      });
      function updateGlobalDownloadFormatToggle() {
        const all = document.querySelectorAll('input[name="enabled_download_format"]');
        const checked = [...all].filter(c => c.checked).length;
        const globalToggle = document.getElementById('download-format-toggle-all');
        if (globalToggle) {
          globalToggle.checked = checked === all.length;
          globalToggle.indeterminate = checked > 0 && checked < all.length;
        }
      }
      updateGlobalDownloadFormatToggle();
      (function initFilenameTemplatePreview() {
        const input = document.getElementById('download-filename-template');
        const out = document.getElementById('download-filename-template-preview');
        if (!input || !out) return;
        const sample = { Author: 'Asimov Isaac', Title: 'Foundation', Series: 'Foundation', SeriesNo: '2', Year: '1951', Lang: 'en', Id: '42', Ext: 'fb2' };
        function valueOf(name, width) {
          const key = String(name || '').toLowerCase();
          const map = { author: 'Author', title: 'Title', series: 'Series', seriesno: 'SeriesNo', year: 'Year', lang: 'Lang', id: 'Id', ext: 'Ext' };
          if (!map[key]) return null;
          let value = sample[map[key]];
          if (key === 'seriesno' && width && value) value = value.padStart(Number(width) || 0, '0');
          return String(value).replace(/[\\\\/]+/g, '_');
        }
        function renderTemplate(tpl) {
          let text = String(tpl || '');
          for (let pass = 0; pass < 16; pass += 1) {
            const next = text.replace(/\\[([^\\[\\]]*)\\]/g, function(_whole, inner) {
              let hasKnown = false;
              let hasEmpty = false;
              inner.replace(/%([A-Za-z]+)(\\d+)?%/g, function(_m, name, width) {
                const value = valueOf(name, width);
                if (value === null) return _m;
                hasKnown = true;
                if (value === '') hasEmpty = true;
                return _m;
              });
              return hasEmpty ? '' : inner;
            });
            if (next === text) break;
            text = next;
          }
          text = text.replace(/%([A-Za-z]+)(\\d+)?%/g, function(whole, name, width) {
            const value = valueOf(name, width);
            return value === null ? whole : value;
          });
          const parts = text.split(/[\\\\/]/).map(function(part) {
            return part.replace(/[<>:\"|?*\\x00-\\x1F]/g, '_').replace(/\\s+/g, ' ').trim().replace(/[. ]+$/g, '').replace(/\\.{2,}/g, '.');
          }).filter(function(part) { return part && part !== '.' && part !== '..'; });
          return parts.length ? parts.join('/') : 'book';
        }
        function updatePreview() {
          const tpl = input.value.trim();
          out.textContent = tpl ? '${escapeHtml(t('admin.content.filenameTemplatePreview'))} ' + renderTemplate(tpl) : '';
        }
        input.addEventListener('input', updatePreview);
        updatePreview();
      })();
    </script>`;
}
