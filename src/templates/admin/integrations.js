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
import { renderAdminTabs } from './helpers.js';

export function renderAdminSmtp({ user, stats, indexStatus, smtp = {}, passwordResetEnabled = false, publicBaseUrl = '', flash = '', csrfToken = '' }) {
  const hasSavedPassword = Boolean(smtp.hasPassword || smtp.pass);
  const content = `
    ${flash ? renderAlert('success', flash) : ''}
    <p class="admin-page-intro">${escapeHtml(t('admin.smtp.intro'))}</p>
    <div class="admin-card admin-card--form">
      <div class="admin-card-title">${escapeHtml(t('admin.smtp.cardTitle'))}</div>
      <div class="admin-card-subtitle">${escapeHtml(t('admin.smtp.cardSubtitle'))}</div>
      <form method="POST" action="/admin/smtp" data-track-dirty>
        ${csrfHiddenField(csrfToken)}
        <div class="admin-field-group">
          <label for="admin-host">${escapeHtml(t('admin.smtp.host'))}</label>
          <input id="admin-host" type="text" name="host" value="${escapeHtml(smtp.host || '')}" placeholder="smtp.gmail.com">
        </div>
        <div class="admin-form-grid admin-form-grid--gap-12">
          <div class="admin-field-group">
            <label for="admin-port">${escapeHtml(t('admin.smtp.port'))}</label>
            <input id="admin-port" type="number" name="port" value="${smtp.port || 587}" placeholder="587">
          </div>
          <div class="admin-field-group" style="justify-content:flex-end;">
            <label class="admin-checkbox-label" style="text-transform:none;letter-spacing:0;">
              <input type="checkbox" name="secure" value="1" ${smtp.secure ? 'checked' : ''} style="accent-color:var(--accent);width:16px;height:16px;">
              ${escapeHtml(t('admin.smtp.ssl'))}
            </label>
          </div>
        </div>
        <div class="admin-field-group">
          <label for="admin-user">${escapeHtml(t('admin.smtp.user'))}</label>
          <input id="admin-user" type="text" name="user" value="${escapeHtml(smtp.user || '')}" placeholder="your@gmail.com" autocomplete="off">
        </div>
        <div class="admin-field-group">
          <label for="admin-pass">${escapeHtml(t('admin.smtp.pass'))}</label>
          <input id="admin-pass" type="password" name="pass" value="" placeholder="${escapeHtml(hasSavedPassword ? t('admin.smtp.passSavedPlaceholder') : 'App Password')}" autocomplete="off">
          ${hasSavedPassword ? `<label class="admin-checkbox-label" style="text-transform:none;letter-spacing:0;margin-top:6px;"><input type="checkbox" name="clearPass" value="1" style="accent-color:var(--accent);width:16px;height:16px;"> ${escapeHtml(t('admin.smtp.clearPass'))}</label>` : ''}
          <span class="admin-field-hint">${escapeHtml(t('admin.smtp.passHint'))} <a href="https://myaccount.google.com/apppasswords" target="_blank" style="color:var(--accent);">App Password</a></span>
        </div>
        <div class="admin-field-group">
          <label for="admin-from">${escapeHtml(t('admin.smtp.from'))}</label>
          <input id="admin-from" type="email" name="from" value="${escapeHtml(smtp.from || '')}" placeholder="your@gmail.com">
        </div>
        <div class="admin-actions-row">
          <button type="submit" class="button button-primary">${escapeHtml(t('admin.save'))}</button>
          <button type="submit" name="test" value="1">${escapeHtml(t('admin.smtp.test'))}</button>
        </div>
      </form>
    </div>

    <div class="admin-card admin-card--form">
      <div class="admin-card-title">${escapeHtml(t('admin.smtp.passwordResetTitle'))}</div>
      <div class="admin-card-subtitle">${escapeHtml(t('admin.smtp.passwordResetHint'))}</div>
      <form method="POST" action="/admin/settings/password-reset" data-track-dirty>
        ${csrfHiddenField(csrfToken)}
        <div class="admin-field-group" style="flex-direction:row;align-items:center;gap:10px;">
          <label class="admin-checkbox-label" style="text-transform:none;letter-spacing:0;">
            <input type="hidden" name="enabled" value="0">
            <input type="checkbox" name="enabled" value="1" ${passwordResetEnabled ? 'checked' : ''} style="accent-color:var(--accent);width:16px;height:16px;">
            ${escapeHtml(t('admin.smtp.passwordResetEnabled'))}
          </label>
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
    </div>`;
  return pageShell({ title: t('admin.smtp.title'), content, user, stats, indexStatus, breadcrumbs: [{ label: t('admin.smtp.title') }], mode: 'admin', currentPath: '/admin/smtp', csrfToken });
}

export function renderAdminTelegram({ user, stats, indexStatus, tg = {}, botRunning = false, flash = '', csrfToken = '' }) {
  const statusColor = botRunning ? 'var(--green,#3fb95e)' : 'var(--muted,#888)';
  const statusLabel = botRunning ? escapeHtml(t('admin.telegram.statusRunning')) : escapeHtml(t('admin.telegram.statusStopped'));
  const tokenSaved = Boolean(tg.token);
  const profileDescription = tg.profileDescription || TELEGRAM_DEFAULT_PROFILE_DESCRIPTION;
  const profileShortDescription = tg.profileShortDescription || TELEGRAM_DEFAULT_PROFILE_SHORT;
  const welcomeMessage = tg.welcomeMessage || TELEGRAM_DEFAULT_WELCOME;
  const newBooksAnnounceTemplate = tg.newBooksAnnounceTemplate || TELEGRAM_DEFAULT_NEW_BOOKS_ANNOUNCE;
  const announceChatCount = Number(tg.announceChatCount) || 0;
  const content = `
    ${flash ? renderAlert('success', flash) : ''}
    <p class="admin-page-intro">${escapeHtml(t('admin.telegram.intro'))}</p>
    <form method="POST" action="/admin/telegram" data-track-dirty>
      ${csrfHiddenField(csrfToken)}
      <div class="admin-card admin-card--form">
        <div class="admin-card-title">${escapeHtml(t('admin.telegram.connectionTitle'))}</div>
        <div class="admin-card-subtitle">${escapeHtml(t('admin.telegram.cardSubtitle'))}</div>
        <p class="admin-field-hint" style="margin:0 0 14px;">${escapeHtml(t('admin.telegram.botAvatarHint'))}</p>
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:14px;">
          <span style="width:10px;height:10px;border-radius:50%;background:${statusColor};display:inline-block;flex-shrink:0;"></span>
          <span class="muted" style="font-size:13px;">${statusLabel}</span>
        </div>
        <div class="admin-field-group" style="flex-direction:row;align-items:center;gap:10px;">
          <label class="admin-checkbox-label" style="text-transform:none;letter-spacing:0;">
            <input type="checkbox" name="enabled" value="1" ${tg.enabled !== false ? 'checked' : ''} style="accent-color:var(--accent);width:16px;height:16px;">
            ${escapeHtml(t('admin.telegram.enabled'))}
          </label>
        </div>
        <div class="admin-field-group">
          <label for="admin-token">${escapeHtml(t('admin.telegram.token'))}</label>
          <input id="admin-token" type="password" name="token" value="" placeholder="${tokenSaved ? escapeHtml(t('admin.telegram.tokenSavedPlaceholder')) : '123456789:AAxxxxxx...'}" autocomplete="new-password">
          <span class="admin-field-hint">${escapeHtml(t('admin.telegram.tokenHint'))} <a href="https://t.me/BotFather" target="_blank" rel="noopener" style="color:var(--accent);">@BotFather</a>${tokenSaved ? ` · ${escapeHtml(t('admin.telegram.tokenSavedHint'))}` : ''}</span>
        </div>
        <div class="admin-field-group">
          <label for="admin-telegramApiUrl">${escapeHtml(t('admin.telegram.apiUrl'))}</label>
          <input id="admin-telegramApiUrl" type="url" name="telegramApiUrl" value="${escapeHtml(tg.apiUrl || '')}" placeholder="${escapeHtml(tg.apiUrlDefault || 'https://api.telegram.org')}" autocomplete="off" spellcheck="false">
          <span class="admin-field-hint">${escapeHtml(t('admin.telegram.apiUrlHint'))}</span>
        </div>
      </div>
      <div class="admin-card admin-card--form">
        <div class="admin-card-title">${escapeHtml(t('admin.telegram.accessTitle'))}</div>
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
      <div class="admin-card admin-card--form">
        <div class="admin-card-title">${escapeHtml(t('admin.telegram.textsTitle'))}</div>
        <div class="admin-field-group">
          <label for="admin-profileDescription">${escapeHtml(t('admin.telegram.profileDescription'))}</label>
          <textarea id="admin-profileDescription" name="profileDescription" rows="6">${escapeHtml(profileDescription)}</textarea>
          <span class="admin-field-hint">${escapeHtml(t('admin.telegram.profileDescriptionHint'))}</span>
        </div>
        <div class="admin-field-group">
          <label for="admin-profileShortDescription">${escapeHtml(t('admin.telegram.profileShortDescription'))}</label>
          <input id="admin-profileShortDescription" type="text" name="profileShortDescription" value="${escapeHtml(profileShortDescription)}" maxlength="120">
          <span class="admin-field-hint">${escapeHtml(t('admin.telegram.profileShortDescriptionHint'))}</span>
        </div>
        <div class="admin-field-group">
          <label for="admin-welcomeMessage">${escapeHtml(t('admin.telegram.welcomeMessage'))}</label>
          <textarea id="admin-welcomeMessage" name="welcomeMessage" rows="8">${escapeHtml(welcomeMessage)}</textarea>
          <span class="admin-field-hint">${escapeHtml(t('admin.telegram.welcomeMessageHint'))}</span>
        </div>
        <div class="admin-field-group">
          <label for="admin-welcomeButtons">${escapeHtml(t('admin.telegram.welcomeButtons'))}</label>
          <textarea id="admin-welcomeButtons" name="welcomeButtons" rows="5" placeholder="${escapeHtml(t('admin.telegram.buttonsPlaceholder'))}">${escapeHtml(tg.welcomeButtons || TELEGRAM_DEFAULT_WELCOME_BUTTONS)}</textarea>
          <span class="admin-field-hint">${escapeHtml(t('admin.telegram.buttonsHint'))}</span>
        </div>
      </div>
      <div class="admin-card admin-card--form">
        <div class="admin-card-title">${escapeHtml(t('admin.telegram.newBooksAnnounce'))}</div>
        <div class="admin-field-group">
          <span class="admin-field-hint" style="margin-bottom:8px;">${escapeHtml(tp('admin.telegram.newBooksAnnounceHint', { count: announceChatCount }))}</span>
          <label class="admin-checkbox-label" style="text-transform:none;letter-spacing:0;margin-bottom:10px;">
            <input type="checkbox" name="newBooksAnnounceEnabled" value="1" ${tg.newBooksAnnounceEnabled ? 'checked' : ''} style="accent-color:var(--accent);width:16px;height:16px;">
            ${escapeHtml(t('admin.telegram.newBooksAnnounceEnabled'))}
          </label>
          <textarea name="newBooksAnnounceTemplate" rows="6">${escapeHtml(newBooksAnnounceTemplate)}</textarea>
          <span class="admin-field-hint">${escapeHtml(t('admin.telegram.newBooksAnnounceTemplateHint'))}</span>
          <label style="margin-top:10px;">${escapeHtml(t('admin.telegram.announceButtons'))}</label>
          <textarea name="announceButtons" rows="4" placeholder="${escapeHtml(t('admin.telegram.buttonsPlaceholder'))}">${escapeHtml(tg.announceButtons || TELEGRAM_DEFAULT_ANNOUNCE_BUTTONS)}</textarea>
          <span class="admin-field-hint">${escapeHtml(t('admin.telegram.buttonsHint'))}</span>
          <div style="display:flex;align-items:center;gap:10px;margin-top:10px;flex-wrap:wrap;">
            <label style="font-size:13px;color:var(--muted);">${escapeHtml(t('admin.telegram.newBooksAnnounceTestCount'))}</label>
            <input type="number" name="newBooksAnnounceTestCount" value="3" min="1" max="99999" style="width:90px;">
            <button type="submit" formaction="/admin/telegram/test-announce" formmethod="post">${escapeHtml(t('admin.telegram.testAnnounce'))}</button>
          </div>
          <span class="admin-field-hint">${escapeHtml(t('admin.telegram.testAnnounceHint'))}</span>
        </div>
      </div>
      <div class="admin-appearance-save">
        <button type="submit" class="button button-primary admin-appearance-save-btn">${escapeHtml(t('admin.save'))}</button>
        <button type="submit" name="test" value="1" style="align-self:center">${escapeHtml(t('admin.telegram.test'))}</button>
      </div>
    </form>`;
  return pageShell({ title: t('admin.telegram.title'), content, user, stats, indexStatus, breadcrumbs: [{ label: t('admin.telegram.title') }], mode: 'admin', currentPath: '/admin/telegram', csrfToken });
}

/** Админка → Контент → «Конвертация» (fb2cng): настройки (`FB2CNG_OPTION_DEFS`) + управление самим fbc. */
export function renderAdminConversionCard({ values = {}, templateDefaults = {}, fbc = {}, previewFormats = ['epub2', 'epub3'], fontLabel = (v) => String(v).slice(5), customBase = false, csrfToken = '', error = '' }) {
  const groups = ['text', 'templates', 'fix', 'images', 'fonts', 'css', 'vignettes', 'kindle', 'pdf', 'md'];
  const defs = FB2CNG_OPTION_DEFS.filter((def) => isFb2cngOptionSupported(def));
  const valueLabel = (def, o) => t(`admin.conv.val.${def.key}.${o}`);
  const field = (def) => {
    const id = `fb2cng-${def.key}`;
    const name = `fb2cng_${def.key}`;
    const label = escapeHtml(t(`admin.conv.opt.${def.key}`));
    const v = values[def.key];
    if (def.type === 'bool') {
      return `<label class="admin-checkbox-row" style="display:flex;align-items:center;gap:8px;margin:6px 0">
        <input type="checkbox" id="${id}" name="${name}" value="1" ${v ? 'checked' : ''}> <span>${label}</span></label>`;
    }
    if (def.type === 'font') {
      return `<div class="admin-field-group"><label for="${id}">${label}</label>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <select id="${id}" name="${name}" style="max-width:320px">
            <option value="" ${v ? '' : 'selected'}>${escapeHtml(t('admin.conv.font.none'))}</option>
            ${v ? `<option value="${escapeHtml(v)}" selected>${escapeHtml(fontLabel(v))}</option>` : ''}
          </select>
          <input type="file" accept=".ttf,.otf,font/ttf,font/otf" data-font-upload="${id}" style="max-width:260px">
        </div></div>`;
    }
    if (def.type === 'vignette') {
      const opts = ['off', 'builtin', ...(String(v).startsWith('file:') ? [v] : [])];
      return `<div class="admin-field-group"><label for="${id}">${label}</label>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <select id="${id}" name="${name}" style="max-width:320px">${opts.map((o) =>
            `<option value="${escapeHtml(o)}" ${v === o ? 'selected' : ''}>${escapeHtml(o.startsWith('file:') ? tp('admin.conv.vg.file', { name: o.slice(5) }) : t(`admin.conv.val.vignette.${o}`))}</option>`).join('')}</select>
          <input type="file" accept="image/png,image/jpeg,image/gif,image/webp" data-vg-upload="${id}" style="max-width:260px">
        </div></div>`;
    }
    if (def.type === 'enum') {
      const choices = fb2cngOptionValues(def);
      // a value this fbc does not know (saved under a newer one) is not written — show the effective default
      const sel = choices.includes(v) ? v : def.def;
      return `<div class="admin-field-group"><label for="${id}">${label}</label>
        <select id="${id}" name="${name}" style="max-width:420px">${choices.map((o) =>
          `<option value="${escapeHtml(o)}" ${sel === o ? 'selected' : ''}>${escapeHtml(valueLabel(def, o))}</option>`).join('')}</select></div>`;
    }
    if (def.type === 'text' || def.type === 'css') {
      const shown = v || templateDefaults[def.key] || '';
      const rows = def.type === 'css' ? 16 : 7;
      const hint = def.type === 'css' ? `<div class="muted" style="font-size:12px">${escapeHtml(t('admin.conv.cssHint'))}</div>` : '';
      return `<div class="admin-field-group"><label for="${id}">${label}</label>
        <textarea id="${id}" name="${name}" rows="${rows}" spellcheck="false" autocomplete="off" style="width:100%;max-width:760px;font-family:var(--font-mono, monospace);font-size:13px">${escapeHtml(shown)}</textarea>${hint}</div>`;
    }
    const step = def.type === 'float' ? '0.05' : '1';
    return `<div class="admin-field-group"><label for="${id}">${label}</label>
      <input type="number" id="${id}" name="${name}" value="${escapeHtml(String(v))}" min="${def.min}" max="${def.max}" step="${step}" style="max-width:160px"></div>`;
  };
  const sourceLabel = { env: 'admin.conv.fbc.srcEnv', admin: 'admin.conv.fbc.srcAdmin', bundled: 'admin.conv.fbc.srcBundled' }[fbc.source] || 'admin.conv.fbc.srcBundled';
  const latest = fbc.latest || null;
  const hasUpdate = Boolean(latest && fbc.version && fbc.compare > 0);
  const form = (action, label, extra = '') => `
    <form method="post" action="${action}" style="display:inline" ${extra}>
      ${csrfHiddenField(csrfToken)}
      <button type="submit" class="button admin-compact-btn">${escapeHtml(label)}</button>
    </form>`;
  const fbcBox = `
    <div class="admin-card" id="fbc">
      <div class="admin-card-title">${escapeHtml(t('admin.conv.fbc.title'))}</div>
      <p class="admin-compact-btn" style="margin:4px 0">
        ${escapeHtml(fbc.version ? tp('admin.conv.fbc.installed', { version: fbc.version }) : t('admin.conv.fbc.unknown'))}
        <span class="muted"> · ${escapeHtml(t(sourceLabel))}</span>
      </p>
      ${latest ? `<p class="admin-compact-btn" style="margin:4px 0">${escapeHtml(tp(hasUpdate || !fbc.version ? 'admin.conv.fbc.available' : 'admin.conv.fbc.upToDate', { version: latest.version, date: String(latest.publishedAt || '').slice(0, 10) || '—' }))}</p>` : ''}
      ${fbc.source === 'env' ? `<p class="muted admin-compact-btn">${escapeHtml(t('admin.conv.fbc.envLocked'))}</p>` : ''}
      ${fbc.updateSupported === false ? `<p class="muted admin-compact-btn">${escapeHtml(t('admin.conv.fbc.unsupported'))}</p>` : ''}
      <div class="admin-actions-row" style="gap:8px;flex-wrap:wrap;margin-top:8px">
        ${fbc.updateSupported === false ? '' : form('/admin/conversion/fbc-check', t('admin.conv.fbc.check'))}
        ${fbc.source !== 'env' && fbc.updateSupported !== false && latest && (hasUpdate || !fbc.version)
          ? form('/admin/conversion/fbc-update', tp('admin.conv.fbc.update', { version: latest.version }), `data-confirm="${escapeHtml(tp('admin.conv.fbc.updateConfirm', { version: latest.version }))}"`)
          : ''}
        ${fbc.source === 'admin' ? form('/admin/conversion/fbc-reset', t('admin.conv.fbc.reset'), `data-confirm="${escapeHtml(t('admin.conv.fbc.resetConfirm'))}"`) : ''}
      </div>
      <p class="muted admin-compact-btn" style="margin:8px 0 0">${escapeHtml(t('admin.conv.fbc.hint'))}</p>
    </div>`;
  return `
    ${error ? renderAlert('error', error) : ''}
    ${fbcBox}
    <div class="admin-card" id="conversion">
      <div class="admin-card-title">${escapeHtml(t('admin.conv.settingsTitle'))}</div>
      <p class="muted admin-compact-btn" style="margin:4px 0 12px">${escapeHtml(t('admin.conv.hint'))}</p>
      ${customBase ? `<p class="muted admin-compact-btn">${escapeHtml(t('admin.conv.customBase'))}</p>` : ''}
      <form method="post" action="/admin/conversion">
        ${csrfHiddenField(csrfToken)}
        ${groups.filter((g) => defs.some((d) => d.group === g)).map((g) => `
          <div class="admin-subsection">
            <div class="admin-subsection-title">${escapeHtml(t(`admin.conv.group.${g}`))}</div>
            ${g === 'templates' ? `<p class="muted admin-compact-btn" style="margin:4px 0 8px">${escapeHtml(t('admin.conv.templatesHint'))}</p>` : ''}
            ${g === 'fonts' ? `<p class="muted admin-compact-btn" style="margin:4px 0 8px">${escapeHtml(t('admin.conv.fontsHint'))}</p>
              ${['text', 'head', 'drop'].map((role) => `
                <div class="admin-font-role" data-font-role="${role}" style="margin:10px 0 14px">
                  <div style="font-weight:600;margin-bottom:4px">${escapeHtml(t(`admin.conv.fonts.role.${role}`))}</div>
                  ${defs.filter((d) => d.group === 'fonts' && d.role === role && d.type !== 'font').map(field).join('')}
                  <div class="admin-font-files" data-font-files="${role}" ${values[`font_${role}_family`] === 'custom' ? '' : 'hidden'} style="padding-left:12px;border-left:2px solid var(--border)">
                    ${defs.filter((d) => d.group === 'fonts' && d.role === role && d.type === 'font').map(field).join('')}
                  </div>
                </div>`).join('')}` : defs.filter((d) => d.group === g).map(field).join('')}
          </div>`).join('')}
        <div class="admin-actions-row">
          <button type="submit" class="button">${escapeHtml(t('admin.conv.save'))}</button>
          <button type="submit" name="reset" value="1" class="button">${escapeHtml(t('admin.conv.reset'))}</button>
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
      </form>
    </div>
    <div class="admin-card" id="conv-preview">
        <div class="admin-card-title">${escapeHtml(t('admin.conv.pv.title'))}</div>
        <p class="muted admin-compact-btn" style="margin:4px 0 8px">${escapeHtml(t('admin.conv.pv.hint'))}</p>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <input type="text" id="conv-pv-book" placeholder="${escapeHtml(t('admin.conv.pv.bookPlaceholder'))}" style="min-width:260px;flex:1 1 260px;max-width:480px" autocomplete="off">
          <select id="conv-pv-format">${previewFormats.map((f) => `<option value="${escapeHtml(f)}">${escapeHtml(FORMAT_LABELS[f] || f.toUpperCase())}</option>`).join('')}</select>
          <button type="button" class="button" id="conv-pv-run">${escapeHtml(t('admin.conv.pv.run'))}</button>
          <span class="muted" id="conv-pv-status" aria-live="polite"></span>
        </div>
        <div id="conv-pv-out" hidden style="margin-top:12px">
          <div id="conv-pv-meta" class="admin-compact-btn" style="display:flex;gap:12px;align-items:flex-start;flex-wrap:wrap"></div>
          <div id="conv-pv-note" class="admin-compact-btn" style="margin:8px 0" hidden data-kindle="${escapeHtml(t('admin.conv.pv.kindleNote'))}" data-download="${escapeHtml(t('admin.conv.pv.download'))}"></div>
          <div style="margin:8px 0"><select id="conv-pv-page" style="max-width:100%"></select></div>
          <iframe id="conv-pv-frame" sandbox="allow-same-origin" title="${escapeHtml(t('admin.conv.pv.title'))}" style="width:100%;max-width:760px;height:560px;border:1px solid var(--border);border-radius:var(--radius);background:#fff"></iframe>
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
    </div>`;
}

/** Админка → «Конвертация»: отдельная страница с карточкой fbc / настроек / предпросмотра. */
export function renderAdminConversion({ user, stats, indexStatus, deliveryHtml = '', cardHtml = '', flash = '', csrfToken = '' }) {
  const content = `
    ${flash ? renderAlert('success', flash) : ''}
    <p class="muted" style="margin:0 0 14px">${escapeHtml(t('admin.conv.pageIntro'))}</p>
    ${renderAdminTabs('conversion', [
    { id: 'delivery', label: t('admin.conv.tabDelivery') },
    { id: 'converter', label: t('admin.conv.tabConverter') }
  ])}
    <div class="admin-tab-panel" data-admin-tab-group="conversion" data-admin-tab-panel="delivery" role="tabpanel">
      ${deliveryHtml}
    </div>
    <div class="admin-tab-panel" data-admin-tab-group="conversion" data-admin-tab-panel="converter" role="tabpanel">
      ${cardHtml}
    </div>`;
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
      <div class="admin-card" id="delivery">
        <div class="admin-card-title">${escapeHtml(t('admin.conv.deliveryTitle'))}</div>
        <p class="muted admin-compact-btn" style="margin:4px 0 12px">${escapeHtml(t('admin.conv.deliveryHint'))}</p>
        <div class="admin-subsection">
          <div class="admin-subsection-title" style="display:flex;align-items:center;gap:12px">
            ${escapeHtml(t('admin.content.downloadSection'))}
            <label style="font-size:13px;font-weight:400;display:flex;align-items:center;gap:4px">
              <input type="checkbox" id="download-format-toggle-all" title="${escapeHtml(t('admin.content.toggleAll'))}">
              <span class="muted">${escapeHtml(t('admin.content.toggleAll'))}</span>
            </label>
          </div>
          <p class="muted admin-compact-btn" style="margin:4px 0 12px;">${escapeHtml(t('admin.content.downloadHint'))}</p>
          ${config.fb2cngPath ? '' : `<p class="muted admin-compact-btn" style="margin:0 0 12px;">${escapeHtml(t('admin.content.downloadFb2cngHint'))}</p>`}
          <div class="admin-chip-group">${downloadFormatChips}</div>
        </div>
        <div class="admin-subsection">
          <div class="admin-subsection-title">${escapeHtml(t('admin.content.filenameSection'))}</div>
          <p class="muted admin-compact-btn" style="margin:4px 0 12px;">${escapeHtml(t('admin.content.filenameHint'))}</p>
          <div class="admin-field-group">
            <label for="download-filename-style">${escapeHtml(t('admin.content.filenameLabel'))}</label>
            <select id="download-filename-style" name="download_filename_style" style="max-width:420px">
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
        <div class="admin-subsection">
          <div class="admin-subsection-title">${escapeHtml(t('admin.content.webpSection'))}</div>
          <p class="muted admin-compact-btn" style="margin:4px 0 12px;">${escapeHtml(t('admin.content.webpHint'))}</p>
          <div class="admin-field-group">
            <label for="fb2-webp-images">${escapeHtml(t('admin.content.webpLabel'))}</label>
            <select id="fb2-webp-images" name="fb2_webp_images" style="max-width:420px">
              ${FB2_WEBP_MODES.map((mode) => `
                <option value="${escapeHtml(mode)}" ${fb2WebpMode === mode ? 'selected' : ''}>${escapeHtml(t(`admin.content.webp.${mode}`))}</option>
              `).join('')}
            </select>
          </div>
        </div>
        <div class="admin-subsection">
          <div class="admin-subsection-title">${escapeHtml(t('admin.content.fb2InfoSection'))}</div>
          <p class="muted admin-compact-btn" style="margin:4px 0 12px;">${escapeHtml(t('admin.content.fb2InfoHint'))}</p>
          <div class="admin-field-group">
            <label class="admin-checkbox-label" style="text-transform:none;letter-spacing:0;">
              <input type="checkbox" id="overwrite-fb2-info" name="overwrite_fb2_info" value="1"${overwriteFb2Info ? ' checked' : ''} style="accent-color:var(--accent);width:16px;height:16px;">
              ${escapeHtml(t('admin.content.fb2InfoLabel'))}
            </label>
          </div>
        </div>
        <div class="admin-actions-row">
          <button type="submit" class="button button-primary">${escapeHtml(t('admin.save'))}</button>
        </div>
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
