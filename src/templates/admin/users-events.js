/**
 * Admin users and audit events templates.
 */
import {
  escapeHtml, csrfHiddenField, pageShell, renderEmptyState,
  renderEventDetailsHtml, renderAlert, t, tp, countLabel,
  formatLocaleDateShort, formatLocaleDateTimeShort, formatLocaleInt,
  formatAuthorLabel, bookPagePath
} from '../shared.js';
import { sqliteUtcDate } from '../../utils/sqlite-date.js';
import { renderAdminTabs, renderAdminTabPanel, renderCollapsibleAdminCard } from './helpers.js';

export function renderAdminUsers({ user, stats, indexStatus, users = [], flash = '', fieldError = '', errorField = '', adminCount = 0, registrationEnabled = false, registrationInviteToken = '', registrationInviteUrl = '', recaptchaSiteKey = '', recaptchaSecretKey = '', allowAnonymousBrowse = false, allowAnonymousDownload = false, allowAnonymousOpds = false, passwordResetEnabled = false, publicBaseUrl = '', oidc = null, csrfToken = '' }) {
  const admins = users.filter((account) => account.role === 'admin');
  const regularUsers = users.filter((account) => account.role !== 'admin');
  const localTime = (value, mode = 'datetime') => {
    const date = sqliteUtcDate(value);
    if (!date) return escapeHtml(t('common.dash'));
    const fallback = mode === 'date' ? formatLocaleDateShort(date) : formatLocaleDateTimeShort(date);
    return `<time data-admin-local="${mode}" datetime="${date.toISOString()}">${escapeHtml(fallback)}</time>`;
  };
  const isSelf = (account) => account.username === user?.username;
  const accountFlagOn = (value) => Number(value ?? 1) !== 0;
  const accountAutocompleteSection = (account) => `section-admin-${String(account.username).replace(/[^a-zA-Z0-9_-]/g, '_')}`;
  const userField = (base, account) => `${base}__${String(account.username).replace(/[^\w.-]/g, '_')}`;
  const userInputId = (base, account) => `user-${String(account.username).replace(/[^a-zA-Z0-9_-]/g, '_')}-${base}`;
  /** Inline error under the input whose exact form name is given. */
  const fieldErrorFor = (name) => (errorField === name && fieldError
    ? `<span class="admin-field-error" role="alert">${escapeHtml(fieldError)}</span>`
    : '');
  const invalidAttr = (name) => (errorField === name ? ' aria-invalid="true"' : '');
  const renderUserRows = (items = []) => items.map((account) => `
    <details class="admin-user-row ${account.blocked ? 'admin-user-row-blocked' : ''}">
      <summary class="admin-user-row-summary">
        <strong>${escapeHtml(account.username)}</strong>
        <span class="role-badge role-badge-${escapeHtml(account.role)}">${escapeHtml(account.role)}</span>
        ${account.blocked ? `<span class="badge-blocked">${escapeHtml(t('admin.users.blocked'))}</span>` : ''}
        ${account.telegramId ? `<span class="muted">TG ${escapeHtml(account.telegramId)}</span>` : ''}
        ${account.email ? `<span class="muted">${escapeHtml(account.email)}</span>` : ''}
        ${account.ereaderEmail ? `<span class="muted">${escapeHtml(account.ereaderEmail)}</span>` : ''}
        ${!accountFlagOn(account.telegramBotAllowed) ? `<span class="badge-blocked">${escapeHtml(t('admin.users.telegramDenied'))}</span>` : ''}
        ${!accountFlagOn(account.ereaderEmailAllowed) ? `<span class="badge-blocked">${escapeHtml(t('admin.users.emailDenied'))}</span>` : ''}
        ${isSelf(account) ? `<span class="badge-self">${escapeHtml(t('admin.users.self'))}</span>` : ''}
        <span class="muted admin-user-row-date">${escapeHtml(t('admin.users.created'))} ${localTime(account.createdAt, 'date')}</span>
      </summary>
      <div class="admin-user-row-body">
        <form class="user-admin-form" action="/admin/users/update" method="post" autocomplete="off">
          ${csrfHiddenField(csrfToken)}
          <input type="hidden" name="accountUsername" value="${escapeHtml(account.username)}" autocomplete="${escapeHtml(accountAutocompleteSection(account))} username">
          <input type="hidden" name="${escapeHtml(userField('accountFieldsReady', account))}" value="0" data-admin-fields-ready>
          <div class="admin-form-grid">
            <div class="admin-field-group">
              <label for="${escapeHtml(userInputId('role', account))}">${escapeHtml(t('admin.users.role'))}</label>
              <select id="${escapeHtml(userInputId('role', account))}" name="role">
                <option value="user" ${account.role === 'user' ? 'selected' : ''}>user</option>
                <option value="admin" ${account.role === 'admin' ? 'selected' : ''}>admin</option>
              </select>
            </div>
            <div class="admin-field-group">
              <label for="${escapeHtml(userInputId('newPassword', account))}">${escapeHtml(t('admin.users.newPassword'))}</label>
              <input id="${escapeHtml(userInputId('newPassword', account))}" type="password" name="${escapeHtml(userField('newPassword', account))}" placeholder="${escapeHtml(t('admin.users.noChangePassword'))}" autocomplete="${escapeHtml(accountAutocompleteSection(account))} new-password" data-admin-no-autofill${invalidAttr(userField('newPassword', account))}>
              ${fieldErrorFor(userField('newPassword', account))}
            </div>
            <div class="admin-field-group">
              <label for="${escapeHtml(userInputId('accountTelegramId', account))}">${escapeHtml(t('admin.users.telegramId'))}</label>
              <input id="${escapeHtml(userInputId('accountTelegramId', account))}" type="text" name="${escapeHtml(userField('accountTelegramId', account))}" value="" placeholder="123456789" inputmode="numeric" pattern="\\d*" autocomplete="${escapeHtml(accountAutocompleteSection(account))} off" data-lpignore="true" data-1p-ignore="true" data-admin-no-autofill data-initial-telegram-id="${escapeHtml(account.telegramId || '')}"${invalidAttr(userField('accountTelegramId', account))}>
              <span class="admin-field-hint">${escapeHtml(t('admin.users.telegramIdHint'))}</span>
              ${fieldErrorFor(userField('accountTelegramId', account))}
            </div>
            <div class="admin-field-group">
              <label for="${escapeHtml(userInputId('accountEmail', account))}">${escapeHtml(t('admin.users.accountEmail'))}</label>
              <input id="${escapeHtml(userInputId('accountEmail', account))}" type="email" name="${escapeHtml(userField('accountEmail', account))}" value="" placeholder="name@example.com" autocomplete="${escapeHtml(accountAutocompleteSection(account))} off" data-lpignore="true" data-1p-ignore="true" data-admin-no-autofill data-initial-account-email="${escapeHtml(account.email || '')}"${invalidAttr(userField('accountEmail', account))}>
              <span class="admin-field-hint">${escapeHtml(t('admin.users.accountEmailHint'))}</span>
              ${fieldErrorFor(userField('accountEmail', account))}
            </div>
            <div class="admin-field-group">
              <label for="${escapeHtml(userInputId('accountEreaderEmail', account))}">${escapeHtml(t('admin.users.ereaderEmail'))}</label>
              <input id="${escapeHtml(userInputId('accountEreaderEmail', account))}" type="email" name="${escapeHtml(userField('accountEreaderEmail', account))}" value="" placeholder="kindle@kindle.com" autocomplete="${escapeHtml(accountAutocompleteSection(account))} off" data-lpignore="true" data-1p-ignore="true" data-admin-no-autofill data-initial-ereader-email="${escapeHtml(account.ereaderEmail || '')}"${invalidAttr(userField('accountEreaderEmail', account))}>
              <span class="admin-field-hint">${escapeHtml(t('admin.users.ereaderEmailHint'))}</span>
              ${fieldErrorFor(userField('accountEreaderEmail', account))}
            </div>
            <div class="admin-field-group" style="flex-direction:row;align-items:center;gap:10px;">
              <label class="admin-checkbox-label" style="text-transform:none;letter-spacing:0;">
                <input type="checkbox" name="telegramBotAllowed" value="1" ${accountFlagOn(account.telegramBotAllowed) ? 'checked' : ''} autocomplete="off" style="accent-color:var(--accent);width:16px;height:16px;">
                ${escapeHtml(t('admin.users.telegramBotAllowed'))}
              </label>
            </div>
            <div class="admin-field-group" style="flex-direction:row;align-items:center;gap:10px;">
              <label class="admin-checkbox-label" style="text-transform:none;letter-spacing:0;">
                <input type="checkbox" name="ereaderEmailAllowed" value="1" ${accountFlagOn(account.ereaderEmailAllowed) ? 'checked' : ''} autocomplete="off" style="accent-color:var(--accent);width:16px;height:16px;">
                ${escapeHtml(t('admin.users.ereaderEmailAllowed'))}
              </label>
            </div>
          </div>
          <div class="admin-actions-row">
            <button type="submit" class="button button-primary">${escapeHtml(t('admin.save'))}</button>
          </div>
        </form>
        ${!isSelf(account) ? `
          <hr class="admin-divider">
          <div class="admin-inline-row">
            <form action="/admin/users/block" method="post" class="admin-inline-form">
              ${csrfHiddenField(csrfToken)}
              <input type="hidden" name="accountUsername" value="${escapeHtml(account.username)}" autocomplete="off">
              <input type="hidden" name="action" value="${account.blocked ? 'unblock' : 'block'}">
              <button type="submit" class="${account.blocked ? '' : 'button-danger'}">${account.blocked ? escapeHtml(t('admin.users.unblock')) : escapeHtml(t('admin.users.block'))}</button>
            </form>
            <form action="/admin/users/delete" method="post" class="admin-inline-form" data-confirm="${escapeHtml(tp('admin.users.deleteConfirm', { name: account.username }))}" data-confirm-danger>
              ${csrfHiddenField(csrfToken)}
              <input type="hidden" name="accountUsername" value="${escapeHtml(account.username)}" autocomplete="off">
              <button type="submit" class="button-danger">${escapeHtml(t('admin.users.deleteUser'))}</button>
            </form>
          </div>
        ` : ''}
      </div>
    </details>
  `).join('');
  const activitySlug = (username) => String(username || '').replace(/[^a-zA-Z0-9_-]/g, '_') || 'user';
  const activityLogHref = (username, logPage = 1) => `/admin/users?statsLogUser=${encodeURIComponent(username)}${logPage > 1 ? `&statsLogPage=${logPage}` : ''}#stats`;
  const activityCount = (value) => Number(value) || 0;
  const activityLoginMethods = new Set(['web', 'admin', 'lite', 'register', 'oidc', 'device', 'pairing', 'basic']);
  const activityEventView = (event) => {
    const details = event.details && typeof event.details === 'object' ? event.details : {};
    switch (event.action) {
      case 'login': {
        const method = String(details.method || '');
        return {
          badge: t('admin.users.stats.badge.login'), tone: 'info',
          message: t('admin.users.stats.action.login'),
          extra: activityLoginMethods.has(method)
            ? tp('admin.users.stats.action.via', { method: t(`admin.users.stats.method.${method}`) })
            : '',
          showBook: false
        };
      }
      case 'open_book':
        return { badge: t('admin.users.stats.badge.reading'), tone: 'info', message: t('admin.users.stats.action.openBook'), extra: '', showBook: true };
      case 'read_book':
        return { badge: t('admin.users.stats.badge.read'), tone: 'info', message: t('admin.users.stats.action.readBook'), extra: '', showBook: true };
      case 'unread_book':
        return { badge: t('admin.users.stats.badge.unread'), tone: 'warn', message: t('admin.users.stats.action.unreadBook'), extra: '', showBook: true };
      case 'unread_series':
        return {
          badge: t('admin.users.stats.badge.unread'), tone: 'warn',
          message: tp('admin.users.stats.action.unreadSeries', {
            series: details.series || '',
            count: formatLocaleInt(activityCount(details.count))
          }),
          extra: '', showBook: false
        };
      case 'download_book':
        return {
          badge: t('admin.users.stats.badge.download'), tone: 'info',
          message: t('admin.users.stats.action.downloadBook'),
          extra: details.format ? String(details.format).toUpperCase() : '',
          showBook: true
        };
      case 'send_book':
        return {
          badge: t('admin.users.stats.badge.send'), tone: 'info',
          message: t('admin.users.stats.action.sendBook'),
          extra: details.format ? String(details.format).toUpperCase() : '',
          showBook: true
        };
      default:
        return { badge: t('admin.users.stats.badge.other'), tone: 'info', message: String(event.action || ''), extra: '', showBook: Boolean(event.bookId) };
    }
  };
  const renderActivityEvent = (event) => {
    const view = activityEventView(event);
    const meta = [`<span class="muted">${localTime(event.createdAt)}</span>`];
    if (view.showBook && event.bookId) {
      meta.push(`<a href="${bookPagePath(event.bookId)}" target="_blank" rel="noopener noreferrer">${escapeHtml(event.bookTitle || event.bookId)}</a>`);
    }
    if (view.extra) meta.push(`<span class="muted">${escapeHtml(view.extra)}</span>`);
    return `
      <div class="admin-events-row table-row">
        <div>
          <span class="event-level-badge event-level-${view.tone}">${escapeHtml(view.badge)}</span>
          <span class="admin-events-message">${escapeHtml(view.message)}</span>
          <div class="admin-event-meta">${meta.join('')}</div>
        </div>
      </div>`;
  };
  const renderActivityLog = (log, username) => {
    const total = activityCount(log?.total);
    const pages = activityCount(log?.pages);
    const page = Math.max(1, activityCount(log?.page) || 1);
    const items = Array.isArray(log?.items) ? log.items : [];
    const pageHref = (n) => escapeHtml(activityLogHref(username, n));
    const pager = pages > 1 ? `
      <nav class="admin-actions-row" aria-label="${escapeHtml(t('pagination.label'))}">
        ${page > 1 ? `<a class="button admin-compact-btn" href="${pageHref(page - 1)}">${escapeHtml(t('pagination.prev'))}</a>` : ''}
        <span class="muted">${escapeHtml(tp('admin.users.stats.log.pageOf', { page, pages }))}</span>
        ${page < pages ? `<a class="button admin-compact-btn" href="${pageHref(page + 1)}">${escapeHtml(t('pagination.next'))}</a>` : ''}
      </nav>` : '';
    return `
      <div class="admin-card" id="admin-user-activity-log-${activitySlug(username)}">
        <div class="admin-card-title">${escapeHtml(t('admin.users.stats.log.title'))} <span class="muted">· ${escapeHtml(countLabel('record', total))}</span></div>
        <div class="admin-card-subtitle">${escapeHtml(t('admin.users.stats.log.subtitle'))}</div>
        ${items.length
          ? `<div class="admin-events-scroll" data-user-activity-log>${items.map(renderActivityEvent).join('')}</div>${pager}`
          : renderEmptyState({ title: t('admin.users.stats.log.empty'), text: t('admin.users.stats.log.emptyHint'), compact: true })}
      </div>`;
  };
  const renderActivityBookList = (items = [], { emptyKey, count = items.length, dateField, dateLabel, meta = () => [] } = {}) => {
    if (!items.length) return renderEmptyState({ title: t(emptyKey), compact: true });
    const rows = items.map((book) => {
      const timestamp = (dateLabel ? escapeHtml(t(dateLabel)) + ': ' : '') + localTime(book[dateField]);
      const metaHtml = [escapeHtml(formatAuthorLabel(book.authors)), timestamp, ...meta(book).map(value => escapeHtml(value))].filter(Boolean).join(' · ');
      return `
        <div class="table-row table-row-stack">
          <div>
            <strong><a href="${bookPagePath(book.id)}" target="_blank" rel="noopener noreferrer">${escapeHtml(book.title || book.id)}</a></strong>
            <div class="admin-activity-meta muted">${metaHtml}</div>
          </div>
        </div>`;
    }).join('');
    return `
      <div class="table-list admin-users-list">${rows}</div>
      ${count > items.length ? `<p class="admin-activity-more muted">${escapeHtml(tp('admin.users.stats.showingLatest', { shown: items.length, total: count }))}</p>` : ''}`;
  };
  const renderAdminUserActivityDetail = (detail, log) => {
    const account = detail.user || {};
    const accountStats = detail.stats || {};
    const readingCount = activityCount(accountStats.readingCount);
    const readCount = activityCount(accountStats.readBooksCount);
    const downloadedCount = activityCount(accountStats.downloadedCount);
    const username = account.username || '';
    const slug = activitySlug(username);
    return `
      ${renderActivityLog(log, username)}
      ${renderCollapsibleAdminCard({
        id: `user-activity-reading-${slug}`,
        title: `${t('admin.users.stats.readingNow')} · ${countLabel('book', readingCount)}`,
        open: readingCount > 0 && readingCount <= 10,
        body: renderActivityBookList(detail.reading, {
          emptyKey: 'admin.users.stats.readingEmpty',
          count: readingCount,
          dateField: 'lastOpenedAt',
          dateLabel: 'admin.users.stats.lastOpened',
          meta: (book) => [
            tp('admin.users.stats.progress', { pct: Math.round(Number(book.readProgress) || 0) }),
            book.openCount ? tp('admin.users.stats.opens', { n: Number(book.openCount) || 0 }) : ''
          ]
        })
      })}
      ${renderCollapsibleAdminCard({
        id: `user-activity-read-${slug}`,
        title: `${t('admin.users.stats.read')} · ${countLabel('book', readCount)}`,
        open: readCount > 0 && readCount <= 10,
        body: renderActivityBookList(detail.read, {
          emptyKey: 'admin.users.stats.readEmpty',
          count: readCount,
          dateField: 'readAt',
          dateLabel: 'admin.users.stats.readAt',
          meta: (book) => [
            book.series ? `${book.series}${book.seriesNo ? ' #' + book.seriesNo : ''}` : ''
          ]
        })
      })}
      ${renderCollapsibleAdminCard({
        id: `user-activity-downloaded-${slug}`,
        title: `${t('admin.users.stats.downloaded')} · ${countLabel('book', downloadedCount)}`,
        open: downloadedCount > 0 && downloadedCount <= 10,
        body: renderActivityBookList(detail.downloaded, {
          emptyKey: 'admin.users.stats.downloadEmpty',
          count: downloadedCount,
          dateField: 'downloadedAt',
          meta: (book) => [
            String(book.format || '').toUpperCase(),
            book.series ? `${book.series}${book.seriesNo ? ' #' + book.seriesNo : ''}` : ''
          ]
        })
      })}`;
  };
  const statsUserRows = users.map((account) => {
    const lastLogin = account.lastLoginAt
      ? localTime(account.lastLoginAt)
      : `<span class="muted">${escapeHtml(t('admin.users.stats.never'))}</span>`;
    const isOpen = account.activityLogOpen === true;
    return `
      <details class="admin-user-row" data-admin-user-activity="${escapeHtml(account.username)}"${isOpen ? ' open' : ''}>
        <summary class="admin-user-row-summary">
          <strong>${escapeHtml(account.username)}</strong>
          <span class="role-badge role-badge-${account.role === 'admin' ? 'admin' : 'user'}">${escapeHtml(account.role)}</span>
          ${account.blocked ? `<span class="badge-blocked">${escapeHtml(t('admin.users.blocked'))}</span>` : ''}
          <span class="muted">${escapeHtml(t('admin.users.stats.colLastLogin'))}: ${lastLogin}</span>
          <span class="muted">${escapeHtml(t('admin.users.stats.colReading'))}: ${escapeHtml(formatLocaleInt(activityCount(account.readingNowCount)))}</span>
          <span class="muted">${escapeHtml(t('admin.users.stats.colRead'))}: ${escapeHtml(formatLocaleInt(activityCount(account.readBooksCount)))}</span>
          <span class="muted">${escapeHtml(t('admin.users.stats.colDownloaded'))}: ${escapeHtml(formatLocaleInt(activityCount(account.downloadedCount)))}</span>
          <span class="muted admin-user-row-date">${escapeHtml(t('admin.users.stats.created'))}: ${localTime(account.createdAt, 'date')}</span>
        </summary>
        <div class="admin-user-row-body">
          ${account.activityDetail
            ? renderAdminUserActivityDetail(account.activityDetail, account.activityLog)
            : renderEmptyState({ title: t('admin.users.stats.log.empty'), compact: true })}
        </div>
      </details>`;
  }).join('');
  const content = `
    ${flash ? renderAlert('success', flash) : ''}
    <p class="admin-page-intro">${escapeHtml(t('admin.users.intro'))}</p>

    ${renderAdminTabs('users', [
      { id: 'users', label: t('admin.users.tabUsers') },
      { id: 'stats', label: t('admin.users.tabStats') },
      { id: 'access', label: t('admin.users.tabAccess') },
      { id: 'sso', label: t('admin.users.tabSso') }
    ])}

    ${renderAdminTabPanel('users', 'users', `
    <div class="admin-card">
      <div class="admin-inline-row" style="align-items:baseline;margin-bottom:10px;">
        <span class="admin-section-label" style="font-size:14px;margin-bottom:0;text-transform:none;letter-spacing:0;">${escapeHtml(t('admin.users.usersTitle'))}</span>
        <span class="muted" style="font-size:12px;">${escapeHtml(tp('admin.users.total', { users: countLabel('user', users.length), admins: countLabel('admin', adminCount) }))}</span>
      </div>
      ${admins.length ? `
        <div class="admin-section-label">${escapeHtml(tp('admin.users.adminsGroup', { n: admins.length }))}</div>
        <div class="table-list admin-users-list" style="margin-bottom:16px;">
          ${renderUserRows(admins)}
        </div>
      ` : ''}
      ${regularUsers.length ? `
        <div class="admin-section-label">${escapeHtml(tp('admin.users.usersGroup', { n: regularUsers.length }))}</div>
        <div class="table-list admin-users-list">
          ${renderUserRows(regularUsers)}
        </div>
      ` : renderEmptyState({ title: t('admin.users.emptyTitle'), text: t('admin.users.emptyText') })}
    </div>

    <div class="admin-card">
      <div class="admin-card-title">${escapeHtml(t('admin.users.newUser'))}</div>
      <form action="/admin/users/create" method="post">
        ${csrfHiddenField(csrfToken)}
        <div class="admin-form-grid admin-form-grid--3">
          <div class="admin-field-group">
            <label for="new-username">${escapeHtml(t('login.username'))}</label>
            <input id="new-username" name="username" autocomplete="off"${invalidAttr('username')}>
            ${fieldErrorFor('username')}
          </div>
          <div class="admin-field-group">
            <label for="new-password">${escapeHtml(t('login.password'))}</label>
            <input id="new-password" type="password" name="password" autocomplete="new-password"${invalidAttr('password')}>
            ${fieldErrorFor('password')}
          </div>
          <div class="admin-field-group">
            <label for="new-role">${escapeHtml(t('admin.users.role'))}</label>
            <select id="new-role" name="role">
              <option value="user">user</option>
              <option value="admin">admin</option>
            </select>
          </div>
        </div>
        <div class="admin-actions-row">
          <button type="submit" class="button button-primary">${escapeHtml(t('admin.users.create'))}</button>
        </div>
      </form>
    </div>
    `)}

    ${renderAdminTabPanel('users', 'stats', `
    <div class="admin-card">
      <div class="admin-card-title">${escapeHtml(t('admin.users.stats.title'))}</div>
      <div class="admin-card-subtitle">${escapeHtml(t('admin.users.stats.subtitle'))}</div>
      ${users.length
        ? `<div class="table-list admin-users-list">${statsUserRows}</div>`
        : renderEmptyState({ title: t('admin.users.emptyTitle'), compact: true })}
    </div>
    `)}

    ${renderAdminTabPanel('users', 'sso', `
    <div class="admin-card admin-card--form">
      <div class="admin-card-title">${escapeHtml(t('admin.oidc.title'))}</div>
      <div class="admin-card-subtitle">${escapeHtml(t('admin.oidc.subtitle'))}</div>
      <form method="POST" action="/admin/settings/oidc" data-track-dirty>
        ${csrfHiddenField(csrfToken)}
        <div class="admin-field-group" style="flex-direction:row;align-items:center;gap:10px;">
          <label class="admin-checkbox-label" style="text-transform:none;letter-spacing:0;">
            <input type="hidden" name="enabled" value="0">
            <input type="checkbox" name="enabled" value="1" ${oidc?.enabled ? 'checked' : ''} style="accent-color:var(--accent);width:16px;height:16px;">
            ${escapeHtml(t('admin.oidc.enabled'))}
          </label>
        </div>
        <div class="admin-form-grid admin-form-grid--align-start">
          <div class="admin-field-group">
            <label for="admin-issuer">${escapeHtml(t('admin.oidc.issuer'))}</label>
            <input id="admin-issuer" type="url" name="issuer" value="${escapeHtml(oidc?.issuer || '')}" placeholder="https://auth.example.com/application/o/inpx/" autocomplete="off">
            <span class="admin-field-hint">${escapeHtml(t('admin.oidc.issuerHint'))}</span>
          </div>
          <div class="admin-field-group">
            <label for="admin-clientId">${escapeHtml(t('admin.oidc.clientId'))}</label>
            <input id="admin-clientId" type="text" name="clientId" value="${escapeHtml(oidc?.clientId || '')}" autocomplete="off">
          </div>
          <div class="admin-field-group">
            <label for="admin-clientSecret">${escapeHtml(t('admin.oidc.clientSecret'))}</label>
            <input id="admin-clientSecret" type="password" name="clientSecret" value="" placeholder="${oidc?.clientSecret ? '••••••••' : ''}" autocomplete="new-password">
            <span class="admin-field-hint">${escapeHtml(t('admin.oidc.clientSecretHint'))}</span>
          </div>
          <div class="admin-field-group">
            <label for="admin-redirectUri">${escapeHtml(t('admin.oidc.redirectUri'))}</label>
            <input id="admin-redirectUri" type="url" name="redirectUri" value="${escapeHtml(oidc?.redirectUri || '')}" placeholder="${escapeHtml((publicBaseUrl || 'https://books.example.com').replace(/\/+$/, '') + '/auth/oidc/callback')}" autocomplete="off">
            <span class="admin-field-hint">${escapeHtml(t('admin.oidc.redirectUriHint'))}</span>
          </div>
          <div class="admin-field-group">
            <label for="admin-scopes">${escapeHtml(t('admin.oidc.scopes'))}</label>
            <input id="admin-scopes" type="text" name="scopes" value="${escapeHtml(oidc?.scopes || 'openid profile email')}" autocomplete="off">
          </div>
          <div class="admin-field-group">
            <label for="admin-usernameClaim">${escapeHtml(t('admin.oidc.usernameClaim'))}</label>
            <input id="admin-usernameClaim" type="text" name="usernameClaim" value="${escapeHtml(oidc?.usernameClaim || '')}" placeholder="preferred_username" autocomplete="off">
            <span class="admin-field-hint">${escapeHtml(t('admin.oidc.usernameClaimHint'))}</span>
          </div>
          <div class="admin-field-group">
            <label for="admin-adminClaim">${escapeHtml(t('admin.oidc.adminClaim'))}</label>
            <input id="admin-adminClaim" type="text" name="adminClaim" value="${escapeHtml(oidc?.adminClaim || '')}" placeholder="groups" autocomplete="off">
            <span class="admin-field-hint">${escapeHtml(t('admin.oidc.adminClaimHint'))}</span>
          </div>
          <div class="admin-field-group">
            <label for="admin-adminValue">${escapeHtml(t('admin.oidc.adminValue'))}</label>
            <input id="admin-adminValue" type="text" name="adminValue" value="${escapeHtml(oidc?.adminValue || '')}" placeholder="inpx-admins" autocomplete="off">
          </div>
        </div>
        <div class="admin-field-group" style="flex-direction:row;align-items:center;gap:10px;margin-top:8px;">
          <label class="admin-checkbox-label" style="text-transform:none;letter-spacing:0;">
            <input type="hidden" name="blockLocalRegister" value="0">
            <input type="checkbox" name="blockLocalRegister" value="1" ${oidc?.blockLocalRegister ? 'checked' : ''} style="accent-color:var(--accent);width:16px;height:16px;">
            ${escapeHtml(t('admin.oidc.blockLocalRegister'))}
          </label>
        </div>
        <div class="admin-field-group" style="flex-direction:row;align-items:center;gap:10px;">
          <label class="admin-checkbox-label" style="text-transform:none;letter-spacing:0;">
            <input type="hidden" name="requireEmailVerified" value="0">
            <input type="checkbox" name="requireEmailVerified" value="1" ${oidc?.requireEmailVerified !== false ? 'checked' : ''} style="accent-color:var(--accent);width:16px;height:16px;">
            ${escapeHtml(t('admin.oidc.requireEmailVerified'))}
          </label>
        </div>
        <div class="admin-actions-row">
          <button type="submit" class="button button-primary">${escapeHtml(t('admin.save'))}</button>
        </div>
      </form>
    </div>
    `)}

    ${renderAdminTabPanel('users', 'access', `
    <div class="admin-card">
      <form method="post" action="/admin/settings/anonymous-access" class="admin-action-item admin-action-item--stack" data-track-dirty>
        ${csrfHiddenField(csrfToken)}
        <div class="admin-action-item-info">
          <strong>${escapeHtml(t('admin.users.anonymous'))}</strong>
          <span class="muted">${escapeHtml(t('admin.users.anonymousHint'))}</span>
          <div class="admin-inline-row" style="gap:12px;margin-top:8px;">
            <label class="admin-checkbox-label">
              <input type="hidden" name="allow_anonymous_browse" value="0">
              <input type="checkbox" name="allow_anonymous_browse" value="1" ${allowAnonymousBrowse ? 'checked' : ''}>
              ${escapeHtml(t('admin.users.catalog'))}
            </label>
            <label class="admin-checkbox-label">
              <input type="hidden" name="allow_anonymous_download" value="0">
              <input type="checkbox" name="allow_anonymous_download" value="1" ${allowAnonymousDownload ? 'checked' : ''}>
              ${escapeHtml(t('admin.users.download'))}
            </label>
            <label class="admin-checkbox-label">
              <input type="hidden" name="allow_anonymous_opds" value="0">
              <input type="checkbox" name="allow_anonymous_opds" value="1" ${allowAnonymousOpds ? 'checked' : ''}>
              ${escapeHtml(t('admin.users.opds'))}
            </label>
          </div>
        </div>
        <div class="admin-actions-row">
          <button type="submit" class="button button-primary">${escapeHtml(t('admin.save'))}</button>
        </div>
      </form>
      <div class="admin-action-item">
        <div class="admin-action-item-info">
          <strong>${escapeHtml(t('admin.users.registration'))}</strong>
          <span class="muted">${escapeHtml(t('admin.users.registrationHint'))}</span>
        </div>
        <div class="admin-actions-row">
          <form method="post" action="/admin/settings/registration" class="admin-inline-form">
            ${csrfHiddenField(csrfToken)}
            <input type="hidden" name="enabled" value="${registrationEnabled ? '0' : '1'}">
            <button type="submit" class="${registrationEnabled ? 'button-danger' : ''}">${registrationEnabled ? escapeHtml(t('admin.users.disable')) : escapeHtml(t('admin.users.enable'))}</button>
          </form>
        </div>
      </div>
      <form id="registration-invite-form" method="post" action="/admin/settings/registration-invite" class="admin-action-item" style="flex-wrap:wrap;align-items:flex-end;" data-ajax>
        ${csrfHiddenField(csrfToken)}
        <div class="admin-action-item-info" style="flex:1 1 100%;">
          <strong>${escapeHtml(t('admin.users.inviteToken'))}</strong>
          <span class="muted">${escapeHtml(t('admin.users.inviteTokenHint'))}</span>
        </div>
        <div class="admin-field-group" style="flex:1;min-width:220px;margin:0;">
          <input id="registration-invite-token" name="token" value="${escapeHtml(registrationInviteToken)}" autocomplete="off" spellcheck="false" maxlength="128">
        </div>
        <div class="admin-actions-row">
          <button type="submit" name="inviteAction" value="generate">${escapeHtml(t('admin.users.inviteGenerate'))}</button>
          <button type="submit" class="button button-primary" name="inviteAction" value="save">${escapeHtml(t('admin.save'))}</button>
        </div>
        <div id="registration-invite-link-wrap" class="admin-field-group" style="flex:1 1 100%;margin:8px 0 0;${registrationInviteUrl ? '' : 'display:none;'}">
          <label for="registration-invite-url">${escapeHtml(t('admin.users.inviteLink'))}</label>
          <div class="admin-inline-row" style="gap:8px;width:100%;">
            <input id="registration-invite-url" type="url" readonly value="${escapeHtml(registrationInviteUrl)}" autocomplete="off" style="flex:1;min-width:0;">
            <button type="button" data-copy-invite data-copy-text="${escapeHtml(registrationInviteUrl)}" data-copy-done="${escapeHtml(t('admin.users.inviteCopied'))}">${escapeHtml(t('admin.users.inviteCopy'))}</button>
          </div>
        </div>
      </form>
      <div class="admin-action-item">
        <div class="admin-action-item-info">
          <strong>${escapeHtml(t('admin.users.recaptcha'))}</strong>
          <span class="muted">${escapeHtml(t('admin.users.recaptchaHint'))} <a href="https://www.google.com/recaptcha/admin" target="_blank" rel="noopener noreferrer" style="color:var(--accent)">google.com/recaptcha/admin</a></span>
        </div>
      </div>
      <details class="admin-recaptcha-disclosure">
        <summary class="admin-recaptcha-disclosure-summary">${escapeHtml(t('admin.users.keys'))}</summary>
        <div class="admin-recaptcha-disclosure-body">
          <form method="post" action="/admin/settings/recaptcha" data-track-dirty>
            ${csrfHiddenField(csrfToken)}
            <div class="admin-form-grid admin-form-grid--align-start">
              <div class="admin-field-group">
                <label for="admin-siteKey">Site Key</label>
                <input id="admin-siteKey" name="siteKey" value="${escapeHtml(recaptchaSiteKey)}" placeholder="6Le..." autocomplete="off">
              </div>
              <div class="admin-field-group">
                <label for="admin-secretKey">Secret Key</label>
                <input id="admin-secretKey" name="secretKey" value="" placeholder="${recaptchaSecretKey ? '••••••••' + escapeHtml(recaptchaSecretKey.slice(-4)) : '6Le...'}" autocomplete="off">
              </div>
            </div>
            <div class="admin-actions-row">
              <button type="submit" class="button button-primary">${escapeHtml(t('admin.save'))}</button>
            </div>
          </form>
        </div>
      </details>
    </div>
    `)}
  `;
  return pageShell({ title: t('admin.nav.users'), content, user, stats, indexStatus, breadcrumbs: [{ label: t('admin.nav.users') }], mode: 'admin', currentPath: '/admin/users', csrfToken });
}


export function renderAdminEvents({ user, stats, indexStatus, events = [], total = 0, categories = [], filters = {}, retainCount = 200, maxCount = 1000, debugLogging = false, flash = '', csrfToken = '' }) {
  const currentLevel = String(filters.level || '');
  const currentCategory = String(filters.category || '');
  const currentPreset = String(filters.preset || '');
  const presetItems = [
    { value: 'errors', label: t('admin.events.presetErrors') },
    { value: 'operations', label: t('admin.events.presetOps') },
    { value: 'auth', label: t('admin.events.presetAuth') }
  ];
  const levelBadge = (level) => {
    const cls = level === 'error' ? 'event-level-error' : level === 'warn' ? 'event-level-warn' : 'event-level-info';
    return `<span class="event-level-badge ${cls}">${escapeHtml(String(level || '').toUpperCase())}</span>`;
  };
  const eventsRows = events.length
    ? events.map((event) => `
          <div class="admin-events-row table-row ${event.level === 'error' ? 'event-error' : ''} ${event.id === events[0]?.id ? 'event-fresh' : ''}">
            <div>
              ${levelBadge(event.level)}
              <span class="admin-event-category">${escapeHtml(event.category)}</span>
              <span class="admin-events-message">${escapeHtml(event.message)}</span>
              <div class="admin-event-meta">
                <span class="muted">${escapeHtml(formatLocaleDateTimeShort(event.createdAt))}</span>
                ${event.details ? `<span class="muted">${renderEventDetailsHtml(event.details)}</span>` : ''}
              </div>
            </div>
          </div>`).join('')
    : `${renderEmptyState({ title: t('admin.events.empty'), compact: true })}`;
  const content = `
    ${flash ? renderAlert('success', flash) : ''}
    <p class="admin-page-intro">${escapeHtml(t('admin.events.intro'))}</p>

    <div class="admin-card" data-admin-diagnostics-card>
      <div class="admin-card-title">${escapeHtml(t('admin.diagnostics.title'))}</div>
      <div class="admin-card-subtitle">${escapeHtml(t('admin.diagnostics.subtitle'))}</div>
      <div class="admin-inline-row" style="flex-wrap:wrap;gap:12px;">
        <form action="/admin/diagnostics/debug-logging" method="post" class="admin-inline-row" style="gap:8px;margin:0;">
          ${csrfHiddenField(csrfToken)}
          <input type="hidden" name="debug_logging" value="0">
          <label class="admin-checkbox-label" style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;">
            <input type="checkbox" name="debug_logging" value="1" ${debugLogging ? 'checked' : ''} data-auto-submit="1">
            <span>${escapeHtml(t('admin.diagnostics.debugLabel'))}</span>
          </label>
          <noscript><button type="submit">${escapeHtml(t('common.save'))}</button></noscript>
        </form>
        <a class="button" href="/admin/diagnostics/download">${escapeHtml(t('admin.diagnostics.downloadBtn'))}</a>
      </div>
    </div>

    <div class="admin-card" data-admin-events-page>
      <div class="admin-events-bar">
        <div class="admin-events-presets">
          ${presetItems.map((preset) => `<a class="button ${currentPreset === preset.value ? 'is-active' : ''}" href="/admin/events?preset=${encodeURIComponent(preset.value)}">${preset.label}</a>`).join('')}
          ${currentPreset ? `<a class="button" href="/admin/events">${escapeHtml(t('admin.events.all'))}</a>` : ''}
        </div>
        <form action="/admin/events" method="get" style="display:contents;">
          ${currentPreset ? `<input type="hidden" name="preset" value="${escapeHtml(currentPreset)}">` : ''}
          <select name="level" data-auto-submit="1">
            <option value="">${escapeHtml(t('admin.events.levelAll'))}</option>
            <option value="info" ${currentLevel === 'info' ? 'selected' : ''}>INFO</option>
            <option value="warn" ${currentLevel === 'warn' ? 'selected' : ''}>WARN</option>
            <option value="error" ${currentLevel === 'error' ? 'selected' : ''}>ERROR</option>
          </select>
          <select name="category" data-auto-submit="1">
            <option value="">${escapeHtml(t('admin.events.categoryAll'))}</option>
            ${categories.map((category) => `<option value="${escapeHtml(category)}" ${currentCategory === category ? 'selected' : ''}>${escapeHtml(category)}</option>`).join('')}
          </select>
          ${(currentLevel || currentCategory || currentPreset) ? `<a class="button" href="/admin/events">${escapeHtml(t('admin.events.reset'))}</a>` : ''}
        </form>
        <span class="admin-events-bar-spacer"></span>
        <div class="admin-events-actions">
          <span class="muted admin-compact-btn" style="align-self:center;" data-admin-events-total>${countLabel('record', total)}</span>
          <a class="button" href="/admin/live-logs" target="_blank" rel="noopener noreferrer" title="${escapeHtml(t('admin.nav.liveLogs') + ' ' + t('common.newTab'))}" aria-label="${escapeHtml(t('admin.nav.liveLogs') + ' ' + t('common.newTab'))}">${escapeHtml(t('admin.nav.liveLogs'))}</a>
          <button type="button" data-operation-action="events-retain" data-retain-count="${retainCount}" data-operation-label="${escapeHtml(tp('admin.events.retain', { n: retainCount }))}">${escapeHtml(tp('admin.events.retain', { n: retainCount }))}</button>
          <form action="/admin/events/clear" method="post" class="admin-events-clear-form" data-confirm="${escapeHtml(t('admin.events.clearConfirm'))}" data-confirm-danger>
            ${csrfHiddenField(csrfToken)}
            <button type="submit" class="button-danger">${escapeHtml(t('admin.events.clear'))}</button>
          </form>
        </div>
      </div>

      <div class="admin-events-scroll" data-events-list>${eventsRows}</div>
    </div>
  `;
  return pageShell({ title: t('admin.events.title'), content, user, stats, indexStatus, breadcrumbs: [{ label: t('admin.events.title') }], mode: 'admin', currentPath: '/admin/events', csrfToken });
}
