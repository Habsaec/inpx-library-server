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
import { renderAdminHelpLink, renderAdminTabs, renderAdminTabPanel, renderCollapsibleAdminCard } from './helpers.js';

function renderAdminLocalTime(value, mode = 'datetime') {
  const date = sqliteUtcDate(value);
  if (!date) return escapeHtml(t('common.dash'));
  const fallback = mode === 'date' ? formatLocaleDateShort(date) : formatLocaleDateTimeShort(date);
  return `<time data-admin-local="${mode}" datetime="${date.toISOString()}">${escapeHtml(fallback)}</time>`;
}

const MOBILE_BACK_ARROW_SVG = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3L5 8l5 5"/></svg>';

export function renderCreateUserForm(csrfToken, invalidAttr = () => '', fieldErrorFor = () => '') {
  return `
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
  `;
}

export function renderAdminUsers({
  user, stats, indexStatus, users = [], totalUsersCount = null, filters = {},
  selectedUser = null, selectedUsername = '', explicitSelected = false, selectedSection = 'account', selectedBookTab = 'reading',
  selectedActivityDetail = null, selectedActivityLog = null,
  flash = '', fieldError = '', errorField = '', adminCount = 0,
  registrationEnabled = false, relaxedUserPasswords = false, registrationInviteToken = '', registrationInviteUrl = '',
  recaptchaSiteKey = '', recaptchaSecretKey = '',
  allowAnonymousBrowse = false, allowAnonymousRead = false, anonymousSamplesOnly = false, allowAnonymousDownload = false, allowAnonymousOpds = false,
  publicBaseUrl = '', oidc = null, csrfToken = ''
}) {
  const filterQ = String(filters?.q || '').trim();
  const filterRole = String(filters?.role || '').trim();
  const filterStatus = String(filters?.status || '').trim();
  const hasFilters = Boolean(filterQ || filterRole || filterStatus);
  const effectiveTotalUsers = Number.isFinite(totalUsersCount) ? totalUsersCount : users.length;
  const isSelf = (account) => account.username === user?.username;
  const accountFlagOn = (value) => Number(value ?? 1) !== 0;
  const accountAutocompleteSection = (account) => `section-admin-${String(account.username).replace(/[^a-zA-Z0-9_-]/g, '_')}`;
  const userField = (base, account) => `${base}__${String(account.username).replace(/[^\w.-]/g, '_')}`;
  const userInputId = (base, account) => `user-${String(account.username).replace(/[^a-zA-Z0-9_-]/g, '_')}-${base}`;
  const activitySlug = (username) => String(username || '').replace(/[^a-zA-Z0-9_-]/g, '_') || 'user';
  const activityCount = (value) => Number(value) || 0;
  const fieldErrorFor = (name) => (errorField === name && fieldError
    ? `<span class="admin-field-error" role="alert">${escapeHtml(fieldError)}</span>`
    : '');
  const invalidAttr = (name) => (errorField === name ? ' aria-invalid="true"' : '');

  const resolvedUsername = String(
    selectedUsername
    || selectedUser?.username
    || users.find((account) => account.activityLogOpen)?.username
    || users[0]?.username
    || ''
  );
  const selectedAccount = selectedUser
    || users.find((account) => account.username === resolvedUsername)
    || null;
  const activeSection = ['account', 'activity', 'books'].includes(selectedSection) ? selectedSection : 'account';
  const activeBookTab = ['reading', 'read', 'downloaded'].includes(selectedBookTab) ? selectedBookTab : 'reading';
  const isCreateError = errorField === 'username' || errorField === 'password';

  const userHref = (username, { section = '', bookTab = '', statsLogPage = 1 } = {}) => {
    const params = new URLSearchParams();
    if (filterQ) params.set('q', filterQ);
    if (filterRole) params.set('role', filterRole);
    if (filterStatus) params.set('status', filterStatus);
    if (username) params.set('selected', username);
    if (section && section !== 'account') params.set('section', section);
    if (section === 'books' && bookTab && bookTab !== 'reading') params.set('bookTab', bookTab);
    if (section === 'activity' && statsLogPage > 1) params.set('statsLogPage', String(statsLogPage));
    const qs = params.toString();
    return qs ? `/admin/users?${qs}` : '/admin/users';
  };
  const backParams = new URLSearchParams();
  if (filterQ) backParams.set('q', filterQ);
  if (filterRole) backParams.set('role', filterRole);
  if (filterStatus) backParams.set('status', filterStatus);
  const backToListHref = backParams.toString() ? `/admin/users?${backParams.toString()}` : '/admin/users';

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
    const extras = [];
    if (view.showBook && event.bookId) {
      extras.push(`<a href="${bookPagePath(event.bookId)}" target="_blank" rel="noopener noreferrer">${escapeHtml(event.bookTitle || event.bookId)}</a>`);
    }
    if (view.extra) extras.push(`<span class="muted">${escapeHtml(view.extra)}</span>`);
    return `
      <div class="admin-user-activity-row admin-events-row">
        <span class="muted">${renderAdminLocalTime(event.createdAt)}</span>
        <span><span class="event-level-badge event-level-${view.tone}">${escapeHtml(view.badge)}</span></span>
        <div>
          <span class="admin-events-message">${escapeHtml(view.message)}</span>
          ${extras.length ? `<div class="admin-event-meta">${extras.join('')}</div>` : ''}
        </div>
      </div>`;
  };

  const renderActivitySection = (account, log) => {
    const total = activityCount(log?.total);
    const pages = activityCount(log?.pages);
    const page = Math.max(1, activityCount(log?.page) || 1);
    const items = Array.isArray(log?.items) ? log.items : [];
    const username = account.username || '';
    const pageHref = (n) => escapeHtml(userHref(username, { section: 'activity', statsLogPage: n }));
    const pager = pages > 1 ? `
      <nav class="admin-actions-row" aria-label="${escapeHtml(t('pagination.label'))}">
        ${page > 1 ? `<a class="button admin-compact-btn" href="${pageHref(page - 1)}">${escapeHtml(t('pagination.prev'))}</a>` : ''}
        <span class="muted">${escapeHtml(tp('admin.users.stats.log.pageOf', { page, pages }))}</span>
        ${page < pages ? `<a class="button admin-compact-btn" href="${pageHref(page + 1)}">${escapeHtml(t('pagination.next'))}</a>` : ''}
      </nav>` : '';
    return `
      <div id="admin-user-activity-log-${activitySlug(username)}">
        <div class="admin-card-subtitle">${escapeHtml(t('admin.users.stats.log.subtitle'))} · ${escapeHtml(countLabel('record', total))}</div>
        ${items.length
          ? `<div class="admin-events-scroll" data-user-activity-log>${items.map(renderActivityEvent).join('')}</div>${pager}`
          : renderEmptyState({ title: t('admin.users.stats.log.empty'), text: t('admin.users.stats.log.emptyHint'), compact: true })}
      </div>`;
  };

  const renderBooksList = (items = [], { emptyKey, count = items.length, dateField, dateLabel, meta = () => [] } = {}) => {
    if (!items.length) return renderEmptyState({ title: t(emptyKey), compact: true });
    const rows = items.map((book) => {
      const authorLine = formatAuthorLabel(book.authors);
      const seriesPart = book.series ? `${book.series}${book.seriesNo ? ' #' + book.seriesNo : ''}` : '';
      const subParts = [authorLine, seriesPart].filter(Boolean).map((value) => escapeHtml(value)).join(' · ');
      const rightParts = [
        ...meta(book).filter(Boolean).map((value) => escapeHtml(value)),
        (dateLabel ? escapeHtml(t(dateLabel)) + ': ' : '') + renderAdminLocalTime(book[dateField])
      ].filter(Boolean).join(' · ');
      return `
        <div class="admin-book-row">
          <div>
            <strong><a href="${bookPagePath(book.id)}" target="_blank" rel="noopener noreferrer">${escapeHtml(book.title || book.id)}</a></strong>
            ${subParts ? `<div class="muted">${subParts}</div>` : ''}
          </div>
          <div class="admin-book-row-meta admin-activity-meta muted">${rightParts}</div>
        </div>`;
    }).join('');
    return `
      <div class="admin-book-list">${rows}</div>
      ${count > items.length ? `<p class="admin-activity-more muted">${escapeHtml(tp('admin.users.stats.showingLatest', { shown: items.length, total: count }))}</p>` : ''}`;
  };

  const renderBooksSection = (account, detail) => {
    const accountStats = detail?.stats || {};
    const readingCount = activityCount(accountStats.readingCount ?? account.readingNowCount);
    const readCount = activityCount(accountStats.readBooksCount ?? account.readBooksCount);
    const downloadedCount = activityCount(accountStats.downloadedCount ?? account.downloadedCount);
    const username = account.username || '';
    const bookTabs = [
      { id: 'reading', label: `${t('admin.users.stats.readingNow')} (${formatLocaleInt(readingCount)})` },
      { id: 'read', label: `${t('admin.users.stats.read')} (${formatLocaleInt(readCount)})` },
      { id: 'downloaded', label: `${t('admin.users.stats.downloaded')} (${formatLocaleInt(downloadedCount)})` }
    ];
    let listHtml = '';
    if (activeBookTab === 'read') {
      listHtml = renderBooksList(detail?.read || [], {
        emptyKey: 'admin.users.stats.readEmpty',
        count: readCount,
        dateField: 'readAt',
        dateLabel: 'admin.users.stats.readAt'
      });
    } else if (activeBookTab === 'downloaded') {
      listHtml = renderBooksList(detail?.downloaded || [], {
        emptyKey: 'admin.users.stats.downloadEmpty',
        count: downloadedCount,
        dateField: 'downloadedAt',
        meta: (book) => [String(book.format || '').toUpperCase()]
      });
    } else {
      listHtml = renderBooksList(detail?.reading || [], {
        emptyKey: 'admin.users.stats.readingEmpty',
        count: readingCount,
        dateField: 'lastOpenedAt',
        dateLabel: 'admin.users.stats.lastOpened',
        meta: (book) => [
          tp('admin.users.stats.progress', { pct: Math.round(Number(book.readProgress) || 0) }),
          book.openCount ? tp('admin.users.stats.opens', { n: Number(book.openCount) || 0 }) : ''
        ]
      });
    }
    return `
      <nav class="admin-segmented" aria-label="${escapeHtml(t('admin.users.sectionBooks'))}">
        ${bookTabs.map((tab) => `<a class="admin-segmented-btn${activeBookTab === tab.id ? ' is-active' : ''}" href="${escapeHtml(userHref(username, { section: 'books', bookTab: tab.id }))}"${activeBookTab === tab.id ? ' aria-current="page"' : ''}>${escapeHtml(tab.label)}</a>`).join('')}
      </nav>
      ${listHtml}`;
  };

  const renderAccountSection = (account) => `
    <form class="user-admin-form" action="/admin/users/update" method="post" autocomplete="off">
      ${csrfHiddenField(csrfToken)}
      <input type="hidden" name="accountUsername" value="${escapeHtml(account.username)}" autocomplete="${escapeHtml(accountAutocompleteSection(account))} username">
      <input type="hidden" name="${escapeHtml(userField('accountFieldsReady', account))}" value="0" data-admin-fields-ready>

      <div class="admin-subsection">
        <div class="admin-subsection-title">${escapeHtml(t('admin.users.groupCredentials'))}</div>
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
        </div>
      </div>

      <div class="admin-subsection">
        <div class="admin-subsection-title">${escapeHtml(t('admin.users.groupContacts'))}</div>
        <div class="admin-form-grid">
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
          <div class="admin-field-group">
            <label for="${escapeHtml(userInputId('accountTelegramId', account))}">${escapeHtml(t('admin.users.telegramId'))}</label>
            <input id="${escapeHtml(userInputId('accountTelegramId', account))}" type="text" name="${escapeHtml(userField('accountTelegramId', account))}" value="" placeholder="123456789" inputmode="numeric" pattern="\\d*" autocomplete="${escapeHtml(accountAutocompleteSection(account))} off" data-lpignore="true" data-1p-ignore="true" data-admin-no-autofill data-initial-telegram-id="${escapeHtml(account.telegramId || '')}"${invalidAttr(userField('accountTelegramId', account))}>
            <span class="admin-field-hint">${escapeHtml(t('admin.users.telegramIdHint'))}</span>
            ${fieldErrorFor(userField('accountTelegramId', account))}
          </div>
        </div>
      </div>

      <div class="admin-subsection">
        <div class="admin-subsection-title">${escapeHtml(t('admin.users.groupPermissions'))}${renderAdminHelpLink('user-account-perms')}</div>
        <div class="admin-checkbox-row">
          <label class="admin-checkbox-label">
            <input type="checkbox" name="telegramBotAllowed" value="1" ${accountFlagOn(account.telegramBotAllowed) ? 'checked' : ''} autocomplete="off">
            <span>${escapeHtml(t('admin.users.telegramBotAllowed'))}</span>
          </label>
          <label class="admin-checkbox-label">
            <input type="checkbox" name="ereaderEmailAllowed" value="1" ${accountFlagOn(account.ereaderEmailAllowed) ? 'checked' : ''} autocomplete="off">
            <span>${escapeHtml(t('admin.users.ereaderEmailAllowed'))}</span>
          </label>
        </div>
      </div>

      <div class="admin-actions-row">
        <button type="submit" class="button button-primary">${escapeHtml(t('admin.save'))}</button>
      </div>
    </form>
    ${!isSelf(account) ? `
      <div class="admin-danger-zone">
        <div class="admin-subsection-title">${escapeHtml(t('admin.users.dangerZone'))}${renderAdminHelpLink('user-danger-zone')}</div>
        <div class="admin-inline-row">
          <form action="/admin/users/block" method="post" class="admin-inline-form">
            ${csrfHiddenField(csrfToken)}
            <input type="hidden" name="accountUsername" value="${escapeHtml(account.username)}" autocomplete="off">
            <input type="hidden" name="action" value="${account.blocked ? 'unblock' : 'block'}">
            <button type="submit" class="${account.blocked ? 'button' : 'button button-danger'}">${account.blocked ? escapeHtml(t('admin.users.unblock')) : escapeHtml(t('admin.users.block'))}</button>
          </form>
          <form action="/admin/users/delete" method="post" class="admin-inline-form" data-confirm="${escapeHtml(tp('admin.users.deleteConfirm', { name: account.username }))}" data-confirm-danger>
            ${csrfHiddenField(csrfToken)}
            <input type="hidden" name="accountUsername" value="${escapeHtml(account.username)}" autocomplete="off">
            <button type="submit" class="button button-danger">${escapeHtml(t('admin.users.deleteUser'))}</button>
          </form>
        </div>
      </div>
    ` : ''}`;

  const renderUserListItem = (account) => {
    const active = selectedAccount && selectedAccount.username === account.username;
    const lastLoginHtml = account.lastLoginAt
      ? renderAdminLocalTime(account.lastLoginAt, 'date')
      : escapeHtml(t('admin.users.stats.never'));
    const filterText = `${account.username} ${account.email || ''} ${account.ereaderEmail || ''} ${account.telegramId || ''}`.toLowerCase();
    return `
      <a class="admin-user-list-item${active ? ' is-active' : ''}${account.blocked ? ' is-blocked' : ''}" href="${escapeHtml(userHref(account.username, { section: activeSection }))}"${active ? ' aria-current="true"' : ''} data-user-filter-text="${escapeHtml(filterText)}" data-user-role="${escapeHtml(account.role)}" data-user-status="${account.blocked ? 'blocked' : 'active'}">
        <div class="admin-user-list-top">
          <strong>${escapeHtml(account.username)}</strong>
          <span class="role-badge role-badge-${account.role === 'admin' ? 'admin' : 'user'}">${escapeHtml(account.role)}</span>
          ${isSelf(account) ? `<span class="badge-self">${escapeHtml(t('admin.users.self'))}</span>` : ''}
          ${account.blocked ? `<span class="badge-blocked">${escapeHtml(t('admin.users.blocked'))}</span>` : ''}
        </div>
        <div class="admin-user-list-meta muted">
          <span>${lastLoginHtml}</span>
          <span>${escapeHtml(t('admin.users.stats.colReading'))}: ${escapeHtml(formatLocaleInt(activityCount(account.readingNowCount)))} · ${escapeHtml(t('admin.users.stats.colRead'))}: ${escapeHtml(formatLocaleInt(activityCount(account.readBooksCount)))} · ${escapeHtml(t('admin.users.stats.colDownloaded'))}: ${escapeHtml(formatLocaleInt(activityCount(account.downloadedCount)))}</span>
        </div>
      </a>`;
  };

  const renderSelectedInspector = () => {
    if (!selectedAccount) {
      return `
        <section class="admin-card admin-split-main">
          ${renderEmptyState({ title: t('admin.users.noSelection'), compact: true })}
        </section>`;
    }
    const detail = selectedActivityDetail ?? selectedAccount.activityDetail ?? null;
    const log = selectedActivityLog ?? selectedAccount.activityLog ?? null;
    const bookTotal = activityCount(detail?.stats?.readingCount ?? selectedAccount.readingNowCount)
      + activityCount(detail?.stats?.readBooksCount ?? selectedAccount.readBooksCount)
      + activityCount(detail?.stats?.downloadedCount ?? selectedAccount.downloadedCount);
    const logTotal = activityCount(log?.total);
    const subtabs = [
      { id: 'account', helpId: 'users', label: t('admin.users.sectionAccount') },
      { id: 'activity', helpId: 'users-activity', label: `${t('admin.users.sectionActivity')}${log ? ` (${formatLocaleInt(logTotal)})` : ''}` },
      { id: 'books', helpId: `user-books-${activeBookTab}`, label: `${t('admin.users.sectionBooks')} (${formatLocaleInt(bookTotal)})` }
    ];
    let sectionBody = '';
    if (activeSection === 'activity') {
      sectionBody = renderActivitySection(selectedAccount, log);
    } else if (activeSection === 'books') {
      sectionBody = renderBooksSection(selectedAccount, detail);
    } else {
      sectionBody = renderAccountSection(selectedAccount);
    }
    const switcherUsers = !users.some((u) => u.username === selectedAccount.username)
      ? [selectedAccount, ...users]
      : users;
    const mobileJumpSelect = switcherUsers.length > 1
      ? `<select class="admin-mobile-user-select" aria-label="${escapeHtml(t('admin.users.switchUserLabel'))}" data-admin-user-jump>
          ${switcherUsers.map((account) => `<option value="${escapeHtml(userHref(account.username, { section: activeSection, bookTab: activeBookTab }))}"${account.username === selectedAccount.username ? ' selected' : ''}>${escapeHtml(account.username)}</option>`).join('')}
        </select>`
      : '';
    return `
      <div class="admin-split-main">
        <div class="admin-mobile-back-bar">
          <a class="button button-sm admin-mobile-back-btn" href="${escapeHtml(backToListHref)}">${MOBILE_BACK_ARROW_SVG}<span>${escapeHtml(t('admin.users.backToList'))} (${escapeHtml(formatLocaleInt(users.length))})</span></a>
          ${mobileJumpSelect}
        </div>
        <section class="admin-card" data-admin-user-activity="${escapeHtml(selectedAccount.username)}">
          <div class="admin-inspector-header">
            <div class="admin-user-list-top">
              <strong>${escapeHtml(selectedAccount.username)}</strong>
              ${renderAdminHelpLink(subtabs.find(tab => tab.id === activeSection).helpId)}
              <span class="role-badge role-badge-${selectedAccount.role === 'admin' ? 'admin' : 'user'}">${escapeHtml(selectedAccount.role)}</span>
              ${isSelf(selectedAccount) ? `<span class="badge-self">${escapeHtml(t('admin.users.self'))}</span>` : ''}
              ${selectedAccount.blocked ? `<span class="badge-blocked">${escapeHtml(t('admin.users.blocked'))}</span>` : ''}
              ${!accountFlagOn(selectedAccount.telegramBotAllowed) ? `<span class="badge-blocked">${escapeHtml(t('admin.users.telegramDenied'))}</span>` : ''}
              ${!accountFlagOn(selectedAccount.ereaderEmailAllowed) ? `<span class="badge-blocked">${escapeHtml(t('admin.users.emailDenied'))}</span>` : ''}
            </div>
            <div class="admin-activity-meta muted">
              ${escapeHtml(t('admin.users.stats.created'))}: ${renderAdminLocalTime(selectedAccount.createdAt, 'date')} · ${escapeHtml(t('admin.users.stats.colLastLogin'))}: ${selectedAccount.lastLoginAt ? renderAdminLocalTime(selectedAccount.lastLoginAt) : escapeHtml(t('admin.users.stats.never'))}
            </div>
          </div>
          <nav class="admin-subtabs" aria-label="${escapeHtml(selectedAccount.username)}">
            ${subtabs.map((tab) => `<a class="admin-subtab${activeSection === tab.id ? ' is-active' : ''}" href="${escapeHtml(userHref(selectedAccount.username, { section: tab.id }))}"${activeSection === tab.id ? ' aria-current="page"' : ''}>${escapeHtml(tab.label)}</a>`).join('')}
          </nav>
          ${sectionBody}
        </section>
      </div>`;
  };

  const content = `
    ${flash ? renderAlert('success', flash) : ''}
    <p class="admin-page-intro">${escapeHtml(t('admin.users.intro'))}</p>

    ${renderAdminTabs('users', [
      { id: 'users', label: t('admin.users.tabUsers') },
      { id: 'access', label: t('admin.users.tabAccess') },
      { id: 'sso', label: t('admin.users.tabSso') }
    ])}

    ${renderAdminTabPanel('users', 'users', `
      <div class="admin-users-pane${explicitSelected ? ' is-user-selected' : ''}" data-admin-users-pane data-server-filtered="${hasFilters ? '1' : '0'}">
        <div class="admin-card admin-users-toolbar">
          <div class="admin-toolbar">
            <form action="/admin/users" method="get" class="admin-toolbar-group">
              <input type="search" name="q" value="${escapeHtml(filterQ)}" placeholder="${escapeHtml(t('admin.users.searchPlaceholder'))}" aria-label="${escapeHtml(t('admin.users.searchPlaceholder'))}">
              <select name="role"${hasFilters ? ' data-auto-submit="1"' : ''} aria-label="${escapeHtml(t('admin.users.role'))}">
                <option value="">${escapeHtml(t('admin.users.filterAllRoles'))}</option>
                <option value="admin" ${filterRole === 'admin' ? 'selected' : ''}>admin</option>
                <option value="user" ${filterRole === 'user' ? 'selected' : ''}>user</option>
              </select>
              <select name="status"${hasFilters ? ' data-auto-submit="1"' : ''} aria-label="${escapeHtml(t('admin.users.filterAllStatuses'))}">
                <option value="">${escapeHtml(t('admin.users.filterAllStatuses'))}</option>
                <option value="active" ${filterStatus === 'active' ? 'selected' : ''}>${escapeHtml(t('admin.users.filterActive'))}</option>
                <option value="blocked" ${filterStatus === 'blocked' ? 'selected' : ''}>${escapeHtml(t('admin.users.filterBlocked'))}</option>
              </select>
              <button type="submit" class="button">${escapeHtml(t('search.submit'))}</button>
              ${hasFilters ? `<a class="button" href="/admin/users">${escapeHtml(t('admin.events.reset'))}</a>` : ''}
            </form>
            <div class="admin-toolbar-group">
              <span class="muted">${escapeHtml(tp('admin.users.total', { users: countLabel('user', effectiveTotalUsers), admins: countLabel('admin', adminCount) }))}</span>
            </div>
          </div>
        </div>

        <details class="admin-card admin-card-collapsible" id="admin-new-user-card"${isCreateError ? ' open' : ''}>
          <summary>
            <div class="admin-card-title">${escapeHtml(t('admin.users.addUserBtn'))}${renderAdminHelpLink('users-search-add')}</div>
          </summary>
          <div class="admin-card-collapsible-body">
            ${renderCreateUserForm(csrfToken, invalidAttr, fieldErrorFor)}
          </div>
        </details>

        <div class="admin-split-workspace">
          <aside class="admin-card admin-split-sidebar" aria-label="${escapeHtml(t('admin.users.usersTitle'))}">
            ${users.length
              ? `<div class="admin-user-list">${users.map(renderUserListItem).join('')}<div class="admin-user-list-empty" data-admin-user-list-empty hidden>${renderEmptyState({ title: t('admin.users.noMatches'), compact: true })}</div></div>`
              : renderEmptyState({ title: hasFilters ? t('admin.users.noMatches') : t('admin.users.emptyTitle'), compact: true })}
          </aside>
          ${renderSelectedInspector()}
        </div>
      </div>
    `)}

    ${renderAdminTabPanel('users', 'access', `
      <div class="admin-card--form">
        <div class="admin-card">
          <div class="admin-card-title">${escapeHtml(t('admin.users.anonymous'))}${renderAdminHelpLink('anonymous-access')}</div>
          <div class="admin-card-subtitle">${escapeHtml(t('admin.users.anonymousHint'))}</div>
          <form method="post" action="/admin/settings/anonymous-access" data-track-dirty>
            ${csrfHiddenField(csrfToken)}
            <div class="admin-checkbox-row admin-checkbox-row--flush">
              <label class="admin-checkbox-label">
                <input type="hidden" name="allow_anonymous_browse" value="0">
                <input type="checkbox" name="allow_anonymous_browse" value="1" ${allowAnonymousBrowse ? 'checked' : ''}>
                <span>${escapeHtml(t('admin.users.catalog'))}</span>
              </label>
              <label class="admin-checkbox-label">
                <input type="hidden" name="allow_anonymous_read" value="0">
                <input type="checkbox" name="allow_anonymous_read" value="1" ${allowAnonymousRead ? 'checked' : ''}>
                <span>${escapeHtml(t('admin.users.read'))}</span>
              </label>
              <label class="admin-checkbox-label">
                <input type="hidden" name="allow_anonymous_download" value="0">
                <input type="checkbox" name="allow_anonymous_download" value="1" ${allowAnonymousDownload ? 'checked' : ''}>
                <span>${escapeHtml(t('admin.users.download'))}</span>
              </label>
              <label class="admin-checkbox-label">
                <input type="hidden" name="allow_anonymous_opds" value="0">
                <input type="checkbox" name="allow_anonymous_opds" value="1" ${allowAnonymousOpds ? 'checked' : ''}>
                <span>${escapeHtml(t('admin.users.opds'))}</span>
              </label>
            </div>
            <div class="admin-checkbox-subpanel">
              <label class="admin-checkbox-label">
                <input type="hidden" name="anonymous_samples_only" value="0">
                <input type="checkbox" name="anonymous_samples_only" value="1" aria-describedby="guest-samples-hint" ${anonymousSamplesOnly ? 'checked' : ''}>
                <span>${escapeHtml(t('admin.users.samplesOnly'))}</span>
              </label>
              <span class="admin-field-hint" id="guest-samples-hint">${escapeHtml(t('admin.users.samplesHint'))}</span>
            </div>
            <div class="admin-actions-row">
              <button type="submit" class="button button-primary">${escapeHtml(t('admin.save'))}</button>
            </div>
          </form>
        </div>

        <div class="admin-card">
          <div class="admin-action-item">
            <div class="admin-action-item-info">
              <strong>${escapeHtml(t('admin.users.registration'))}${renderAdminHelpLink('self-register-invites')}</strong>
              <span class="muted">${escapeHtml(t('admin.users.registrationHint'))}</span>
            </div>
            <div class="admin-actions-row">
              <form method="post" action="/admin/settings/registration" class="admin-inline-form">
                ${csrfHiddenField(csrfToken)}
                <input type="hidden" name="enabled" value="${registrationEnabled ? '0' : '1'}">
                <button type="submit" class="${registrationEnabled ? 'button button-danger' : 'button'}">${registrationEnabled ? escapeHtml(t('admin.users.disable')) : escapeHtml(t('admin.users.enable'))}</button>
              </form>
            </div>
          </div>
          <div class="admin-subsection">
            <form id="registration-invite-form" method="post" action="/admin/settings/registration-invite" data-ajax>
              ${csrfHiddenField(csrfToken)}
              <div class="admin-field-group">
                <label for="registration-invite-token">${escapeHtml(t('admin.users.inviteTokenLabel'))}</label>
                <input id="registration-invite-token" name="token" value="${escapeHtml(registrationInviteToken)}" autocomplete="off" spellcheck="false" maxlength="128">
                <span class="admin-field-hint">${escapeHtml(t('admin.users.inviteTokenHint'))}</span>
              </div>
              <div class="admin-actions-row">
                <button type="submit" class="button" name="inviteAction" value="generate">${escapeHtml(t('admin.users.inviteGenerate'))}</button>
                <button type="submit" class="button button-primary" name="inviteAction" value="save">${escapeHtml(t('admin.save'))}</button>
              </div>
              <div id="registration-invite-link-wrap" class="admin-field-group"${registrationInviteUrl ? '' : ' style="display:none;"'}>
                <label for="registration-invite-url">${escapeHtml(t('admin.users.inviteLink'))}</label>
                <div class="admin-inline-row">
                  <input id="registration-invite-url" type="url" readonly value="${escapeHtml(registrationInviteUrl)}" autocomplete="off">
                  <button type="button" class="button" data-copy-invite data-copy-text="${escapeHtml(registrationInviteUrl)}" data-copy-done="${escapeHtml(t('admin.users.inviteCopied'))}">${escapeHtml(t('admin.users.inviteCopy'))}</button>
                </div>
              </div>
            </form>
          </div>
          <div class="admin-subsection">
            <div class="admin-action-item">
              <div class="admin-action-item-info">
                <strong>${escapeHtml(t('admin.users.relaxedPasswords'))}</strong>
                <span class="muted">${escapeHtml(t('admin.users.relaxedPasswordsHint'))}</span>
              </div>
              <div class="admin-actions-row">
                <form method="post" action="/admin/settings/password-policy" class="admin-inline-form">
                  ${csrfHiddenField(csrfToken)}
                  <input type="hidden" name="enabled" value="${relaxedUserPasswords ? '0' : '1'}">
                  <button type="submit" class="${relaxedUserPasswords ? 'button button-danger' : 'button'}">${relaxedUserPasswords ? escapeHtml(t('admin.users.disable')) : escapeHtml(t('admin.users.enable'))}</button>
                </form>
              </div>
            </div>
          </div>
        </div>

        ${renderCollapsibleAdminCard({
          id: 'admin-recaptcha',
          helpId: 'recaptcha',
          title: `${t('admin.users.recaptcha')} · ${t('admin.users.keys')}`,
          body: `
            <p class="admin-field-hint">${escapeHtml(t('admin.users.recaptchaHint'))} <a href="https://www.google.com/recaptcha/admin" target="_blank" rel="noopener noreferrer">google.com/recaptcha/admin</a></p>
            <form method="post" action="/admin/settings/recaptcha" data-track-dirty>
              ${csrfHiddenField(csrfToken)}
              <div class="admin-form-grid">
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
            </form>`
        })}
      </div>
    `)}

    ${renderAdminTabPanel('users', 'sso', `
      <div class="admin-card admin-card--form">
        <div class="admin-card-title">${escapeHtml(t('admin.oidc.title'))}${renderAdminHelpLink('users-sso')}</div>
        <div class="admin-card-subtitle">${escapeHtml(t('admin.oidc.subtitle'))}</div>
        <form method="POST" action="/admin/settings/oidc" data-track-dirty>
          ${csrfHiddenField(csrfToken)}

          <div class="admin-subsection">
            <div class="admin-subsection-title">${escapeHtml(t('admin.users.oidcGroupProvider'))}${renderAdminHelpLink('oidc-provider')}</div>
            <div class="admin-checkbox-row">
              <label class="admin-checkbox-label">
                <input type="hidden" name="enabled" value="0">
                <input type="checkbox" name="enabled" value="1" ${oidc?.enabled ? 'checked' : ''}>
                <span>${escapeHtml(t('admin.oidc.enabled'))}</span>
              </label>
            </div>
            <div class="admin-form-grid">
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
            </div>
          </div>

          <div class="admin-subsection">
            <div class="admin-subsection-title">${escapeHtml(t('admin.users.oidcGroupMapping'))}${renderAdminHelpLink('oidc-mapping')}</div>
            <div class="admin-form-grid">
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
          </div>

          <div class="admin-subsection">
            <div class="admin-subsection-title">${escapeHtml(t('admin.users.oidcGroupPolicy'))}${renderAdminHelpLink('oidc-policy')}</div>
            <div class="admin-checkbox-row">
              <label class="admin-checkbox-label">
                <input type="hidden" name="blockLocalRegister" value="0">
                <input type="checkbox" name="blockLocalRegister" value="1" ${oidc?.blockLocalRegister ? 'checked' : ''}>
                <span>${escapeHtml(t('admin.oidc.blockLocalRegister'))}</span>
              </label>
              <label class="admin-checkbox-label">
                <input type="hidden" name="requireEmailVerified" value="0">
                <input type="checkbox" name="requireEmailVerified" value="1" ${oidc?.requireEmailVerified !== false ? 'checked' : ''}>
                <span>${escapeHtml(t('admin.oidc.requireEmailVerified'))}</span>
              </label>
            </div>
          </div>

          <div class="admin-actions-row">
            <button type="submit" class="button button-primary">${escapeHtml(t('admin.save'))}</button>
          </div>
        </form>
      </div>
    `)}
  `;
  return pageShell({ title: t('admin.nav.users'), content, user, stats, indexStatus, breadcrumbs: [{ label: t('admin.nav.users') }], mode: 'admin', currentPath: '/admin/users', csrfToken });
}

export function renderAdminEvents({ user, stats, indexStatus, events = [], total = 0, categories = [], filters = {}, retainCount = 200, debugLogging = false, flash = '', csrfToken = '' }) {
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
          <div class="admin-events-grid-row admin-events-row ${event.level === 'error' ? 'event-error' : ''} ${event.id === events[0]?.id ? 'event-fresh' : ''}">
            <span class="muted">${renderAdminLocalTime(event.createdAt)}</span>
            <span>${levelBadge(event.level)}</span>
            <span class="admin-event-category">${escapeHtml(event.category)}</span>
            <div>
              <span class="admin-events-message">${escapeHtml(event.message)}</span>
              ${event.details ? `<div class="admin-event-meta"><span class="muted">${renderEventDetailsHtml(event.details)}</span></div>` : ''}
            </div>
          </div>`).join('')
    : `${renderEmptyState({ title: t('admin.events.empty'), compact: true })}`;

  const content = `
    ${flash ? renderAlert('success', flash) : ''}
    <p class="admin-page-intro">${escapeHtml(t('admin.events.intro'))}</p>

    <div class="admin-card admin-utility-strip" data-admin-diagnostics-card>
      ${renderAdminHelpLink('diagnostics')}
      <form action="/admin/diagnostics/debug-logging" method="post" class="admin-inline-form">
        ${csrfHiddenField(csrfToken)}
        <input type="hidden" name="debug_logging" value="0">
        <label class="admin-checkbox-label">
          <input type="checkbox" name="debug_logging" value="1" ${debugLogging ? 'checked' : ''} data-auto-submit="1">
          <span>${escapeHtml(t('admin.diagnostics.debugLabel'))}</span>
        </label>
        <noscript><button type="submit" class="button">${escapeHtml(t('admin.save'))}</button></noscript>
      </form>
      <div class="admin-toolbar-group">
        <a class="button" href="/admin/diagnostics/download">${escapeHtml(t('admin.diagnostics.downloadBtn'))}</a>
        <a class="button" href="/admin/live-logs" target="_blank" rel="noopener noreferrer" title="${escapeHtml(t('admin.nav.liveLogs') + ' ' + t('common.newTab'))}" aria-label="${escapeHtml(t('admin.nav.liveLogs') + ' ' + t('common.newTab'))}">${escapeHtml(t('admin.nav.liveLogs'))}</a>
      </div>
    </div>

    <section class="admin-card admin-perf" data-admin-perf data-error="${escapeHtml(t('admin.perf.error'))}">
      <h2>${escapeHtml(t('admin.perf.title'))}</h2>
      <p class="muted" data-perf-note>${escapeHtml(t('admin.perf.note'))}</p>
      <div class="admin-perf-grid">
        ${['lag', 'sql', 'wait', 'ram'].map(key => `
          <div class="admin-perf-chart" data-chart="${key}">
            <span>${escapeHtml(t('admin.perf.' + key))}</span>
            <strong><span data-value>—</span> ${escapeHtml(t(key === 'ram' ? 'admin.perf.mb' : 'admin.perf.ms'))}</strong>
            <svg viewBox="0 0 300 48" preserveAspectRatio="none" aria-hidden="true"><polyline /></svg>
          </div>`).join('')}
      </div>
      <div class="admin-perf-totals">${['pending', 'retries', 'entries'].map(key =>
        `<span>${escapeHtml(t('admin.perf.' + key))} <b data-total="${key}">—</b></span>`).join('')}</div>
    </section>

    <div class="admin-card" data-admin-events-page>
      <div class="admin-toolbar admin-events-bar">
        ${renderAdminHelpLink('events-filters')}
        <div class="admin-toolbar-group">
          <div class="admin-events-presets">
            <a class="button ${!currentPreset && !currentLevel && !currentCategory ? 'is-active' : ''}" href="/admin/events">${escapeHtml(t('admin.events.all'))}</a>
            ${presetItems.map((preset) => `<a class="button ${currentPreset === preset.value ? 'is-active' : ''}" href="/admin/events?preset=${encodeURIComponent(preset.value)}">${escapeHtml(preset.label)}</a>`).join('')}
          </div>
          <form action="/admin/events" method="get" class="admin-inline-row">
            ${currentPreset ? `<input type="hidden" name="preset" value="${escapeHtml(currentPreset)}">` : ''}
            <select name="level" data-auto-submit="1" aria-label="${escapeHtml(t('admin.events.levelAll'))}">
              <option value="">${escapeHtml(t('admin.events.levelAll'))}</option>
              <option value="info" ${currentLevel === 'info' ? 'selected' : ''}>INFO</option>
              <option value="warn" ${currentLevel === 'warn' ? 'selected' : ''}>WARN</option>
              <option value="error" ${currentLevel === 'error' ? 'selected' : ''}>ERROR</option>
            </select>
            <select name="category" data-auto-submit="1" aria-label="${escapeHtml(t('admin.events.categoryAll'))}">
              <option value="">${escapeHtml(t('admin.events.categoryAll'))}</option>
              ${categories.map((category) => `<option value="${escapeHtml(category)}" ${currentCategory === category ? 'selected' : ''}>${escapeHtml(category)}</option>`).join('')}
            </select>
            ${(currentLevel || currentCategory || currentPreset) ? `<a class="button" href="/admin/events">${escapeHtml(t('admin.events.reset'))}</a>` : ''}
          </form>
        </div>
        <div class="admin-toolbar-group admin-events-actions">
          <span class="muted" data-admin-events-total>${countLabel('record', total)}</span>
          <button type="button" class="button" data-operation-action="events-retain" data-retain-count="${retainCount}" data-operation-label="${escapeHtml(tp('admin.events.retain', { n: retainCount }))}">${escapeHtml(tp('admin.events.retain', { n: retainCount }))}</button>
          <form action="/admin/events/clear" method="post" class="admin-events-clear-form" data-confirm="${escapeHtml(t('admin.events.clearConfirm'))}" data-confirm-danger>
            ${csrfHiddenField(csrfToken)}
            <button type="submit" class="button button-danger">${escapeHtml(t('admin.events.clear'))}</button>
          </form>
        </div>
      </div>

      <div class="admin-events-scroll" data-events-list>${eventsRows}</div>
    </div>
  `;
  return pageShell({ title: t('admin.events.title'), content, user, stats, indexStatus, breadcrumbs: [{ label: t('admin.events.title') }], mode: 'admin', currentPath: '/admin/events', csrfToken });
}
