import { getAvailableDownloadFormats, getConfiguredDownloadFormats, FORMAT_LABELS, isDownloadFormatEnabled } from '../../conversion.js';
import { getUserDownloadFormat } from '../../db.js';
import { BATCH_ZIP_MAX, TELEGRAM_BATCH_MAX } from '../../constants.js';
import { downloadBookPath } from '../../utils/book-ref.js';
import { getFollowingNewCount } from '../../inpx.js';
import { effectiveContentLangs } from '../../user-content-langs.js';
import { t, tp, getLocale, countLabel, formatLocaleInt } from '../../i18n.js';
import { escapeHtml, csrfHiddenField, canDownloadInUi, canSendToEmailInUi, canSendToTelegramInUi, safeDomIdPart, bookIdDataAttr } from './helpers.js';

export function renderPagination(basePath, page, pageSize, total, query = '') {
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  if (totalPages <= 1) {
    return '';
  }
  const separator = basePath.includes('?') ? '&' : '?';
  const pageHref = (p) => `${basePath}${separator}page=${p}${query ? `&q=${encodeURIComponent(query)}` : ''}`;
  const qMark = basePath.indexOf('?');
  const jumpPath = qMark >= 0 ? basePath.slice(0, qMark) : basePath;
  const jumpParams = new URLSearchParams(qMark >= 0 ? basePath.slice(qMark + 1) : '');
  jumpParams.delete('page');
  if (query && !jumpParams.has('q')) jumpParams.set('q', query);
  const jumpHidden = [...jumpParams.entries()].map(([key, value]) =>
    `<input type="hidden" name="${escapeHtml(key)}" value="${escapeHtml(value)}">`
  ).join('');
  const first = Math.max(1, Math.min(page - 2, totalPages - 5));
  const links = [];
  for (let p = first; p <= Math.min(totalPages, first + 5); p++) {
    links.push(p === page
      ? `<span class="page-link page-link-active" aria-current="page">${p}</span>`
      : `<a class="page-link page-number${Math.abs(p - page) > 1 ? ' page-distant' : ''}" href="${escapeHtml(pageHref(p))}">${p}</a>`);
  }
  const arrow = (p, key, symbol, rel = '') => {
    const attrs = `class="page-link page-arrow${rel ? '' : ' page-edge'}" aria-label="${escapeHtml(t('pagination.' + key))}"`;
    return p === page || p < 1 || p > totalPages
      ? `<span ${attrs} aria-disabled="true">${symbol}</span>`
      : `<a ${attrs}${rel ? ' rel="' + rel + '"' : ''} href="${escapeHtml(pageHref(p))}">${symbol}</a>`;
  };
  return `
    <nav class="pagination page-nav" aria-label="${escapeHtml(t('pagination.label'))}">
      <details class="page-picker">
        <summary class="page-link" title="${escapeHtml(t('pagination.jump'))}">${escapeHtml(countLabel('page', totalPages))}</summary>
        <form class="page-jump" method="get" action="${escapeHtml(jumpPath || '/')}">
          ${jumpHidden}
          <label>${escapeHtml(t('pagination.jump'))}
            <input class="page-jump-input" type="text" name="page" value="${page}" inputmode="numeric"
              pattern="[0-9]*" autocomplete="off" enterkeyhint="go" data-page="${page}" data-max="${totalPages}"
              title="${escapeHtml(tp('pagination.jumpHint', { max: totalPages }))}" aria-label="${escapeHtml(t('pagination.page'))}">
          </label>
          <button type="submit" class="page-link">OK</button>
        </form>
      </details>
      ${arrow(1, 'first', '«')}
      ${arrow(page - 1, 'prev', '‹', 'prev')}
      ${links.join('')}
      ${arrow(page + 1, 'next', '›', 'next')}
      ${arrow(totalPages, 'last', '»')}
    </nav>`;
}

export function renderBreadcrumbs(items = []) {
  if (!items.length || items.length === 1) {
    return '';
  }

  return `
    <nav class="breadcrumbs" aria-label="${escapeHtml(t('aria.breadcrumbs'))}">
      ${items.map((item, index) => item.href ? `<a href="${item.href}">${escapeHtml(item.label)}</a>` : `<span>${escapeHtml(item.label)}</span>`).join('<span class="muted">/</span>')}
    </nav>`;
}

const SORT_NATURAL_DIR = {
  recent: 'DESC', title: 'ASC', author: 'ASC', series: 'ASC',
  rating: 'DESC', date: 'DESC', count: 'DESC', name: 'ASC'
};

export function renderSortControl({ action, sort, order = '', options, query = '', field = '', genre = '', extraHidden = {} }) {
  const extraFields = Object.entries(extraHidden).map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`).join('');
  const natural = SORT_NATURAL_DIR[sort] || 'ASC';
  const effective = order === 'asc' ? 'ASC' : order === 'desc' ? 'DESC' : natural;
  const nextOrder = effective === 'ASC' ? 'desc' : 'asc';
  const toggleLabel = nextOrder === 'asc' ? t('sort.toggleAsc') : t('sort.toggleDesc');
  const icon = effective === 'ASC'
    ? '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 13V3M4 7l4-4 4 4"/></svg>'
    : '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3v10M4 9l4 4 4-4"/></svg>';
  return `
    <form class="search-form sort-control" action="${action}" method="get">
      ${query ? `<input type="hidden" name="q" value="${escapeHtml(query)}">` : ''}
      ${field ? `<input type="hidden" name="field" value="${escapeHtml(field)}">` : ''}
      ${genre ? `<input type="hidden" name="genre" value="${escapeHtml(genre)}">` : ''}
      ${extraFields}
      <select name="sort" data-auto-submit="1" aria-label="${escapeHtml(t('sort.label'))}">
        ${options.map((option) => `<option value="${escapeHtml(option.value)}" ${option.value === sort ? 'selected' : ''}>${escapeHtml(option.label)}</option>`).join('')}
      </select>
      <button type="submit" name="order" value="${nextOrder}" class="button sort-control-order" title="${escapeHtml(toggleLabel)}" aria-label="${escapeHtml(toggleLabel)}">${icon}</button>
    </form>`;
}

/** Book language picker for author / series / genre pages. Hidden when there is nothing to choose. */
export function renderLangFilterControl({ action, lang = '', langs = [], extraHidden = {} }) {
  if (langs.length < 2 && !lang) return '';
  const extraFields = Object.entries(extraHidden)
    .filter(([, v]) => v !== '' && v != null)
    .map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`).join('');
  const options = langs.includes(lang) || !lang ? langs : [lang, ...langs];
  return `
    <form class="search-form sort-control lang-filter-control" action="${action}" method="get">
      ${extraFields}
      <select name="lang" data-auto-submit="1" aria-label="${escapeHtml(t('catalog.allLanguages'))}">
        <option value="">${escapeHtml(t('catalog.allLanguages'))}</option>
        ${options.map((code) => `<option value="${escapeHtml(code)}"${code === lang ? ' selected' : ''}>${escapeHtml(code.toUpperCase())}</option>`).join('')}
      </select>
    </form>`;
}


/**
 * Контейнер для AJAX-секций (рекомендации, "продолжить читать" и т.п.).
 * Намеренно пустой — никаких скелетонов. Карточки рендерятся при подгрузке
 * данных и сразу показывают текстовый fallback, поверх которого затем
 * появляется настоящая картинка. Это уменьшает количество промежуточных
 * визуальных состояний с 4 (skeleton → пустота → fallback → image) до 2
 * (fallback → image).
 */
export function renderSkeletonGrid(_count = 8) {
  return `<div class="grid skeleton-grid" data-skeleton-grid></div>`;
}

/* Badge icons of the empty-state illustration (24×24 paths, drawn inside the badge circle). */
const EMPTY_STATE_BADGES = {
  books: '<path d="M4 6.5c2.5-1 5-1 8 1 3-2 5.5-2 8-1V18c-2.5-1-5-1-8 1-3-2-5.5-2-8-1z"/><path d="M12 7.5V19"/>',
  search: '<circle cx="10.5" cy="10.5" r="5.5"/><path d="m15 15 4.5 4.5"/>',
  heart: '<path d="M12 19.5s-7-4.3-7-9a3.9 3.9 0 0 1 7-2.4 3.9 3.9 0 0 1 7 2.4c0 4.7-7 9-7 9z"/>',
  shelf: '<path d="M7 4h10a1 1 0 0 1 1 1v15l-6-3.8L6 20V5a1 1 0 0 1 1-1z"/>',
};

/**
 * A small library scene — a shelf with three books, one leaning — and a round badge with the meaning of
 * the screen (`kind`: books | search | heart | shelf). Colors come from the theme (`currentColor` = muted,
 * books tinted by the accent); the Android app draws the same scene in `ui/EmptyState.tsx`.
 */
export function renderEmptyStateIllustration(kind = 'books') {
  const badge = EMPTY_STATE_BADGES[kind] || EMPTY_STATE_BADGES.books;
  return `<svg class="empty-state-art" viewBox="0 0 120 96" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <ellipse class="ei-shadow" cx="58" cy="84" rx="44" ry="5" stroke="none"/>
    <path d="M14 80h88"/>
    <rect class="ei-book ei-b1" x="24" y="36" width="14" height="44" rx="2"/>
    <rect class="ei-book ei-b2" x="40" y="27" width="16" height="53" rx="2"/>
    <rect class="ei-book ei-b3" x="60" y="41" width="12" height="39" rx="2" transform="rotate(14 66 80)"/>
    <path d="M28 46h6M28 70h6M44 37h8M44 71h8"/>
    <circle class="ei-badge" cx="90" cy="36" r="17"/>
    <g class="ei-badge-icon" transform="translate(78 24)">${badge}</g>
  </svg>`;
}

export function renderEmptyState({
  title, text, actionHref = '', actionLabel = '',
  secondaryHref = '', secondaryLabel = '', kind = 'books', compact = false
} = {}) {
  const textLine = String(text || '').trim()
    ? `<span class="muted">${escapeHtml(text)}</span>`
    : '';
  const primary = actionHref && actionLabel
    ? `<a class="button" href="${escapeHtml(actionHref)}">${escapeHtml(actionLabel)}</a>`
    : '';
  const secondary = secondaryHref && secondaryLabel
    ? `<a class="button" href="${escapeHtml(secondaryHref)}">${escapeHtml(secondaryLabel)}</a>`
    : '';
  const actions = (primary || secondary)
    ? `<div class="actions empty-state-actions">${primary}${secondary}</div>`
    : '';
  return `
    <div class="empty-state${compact ? ' empty-state--compact' : ''}">
      <span class="empty-state-icon">${renderEmptyStateIllustration(kind)}</span>
      <strong>${escapeHtml(title)}</strong>
      ${textLine}
      ${actions}
    </div>`;
}

export function renderDownloadMenu(book, { compact = false, accent = false, user = null, preferredFormat = null } = {}) {
  if (!canDownloadInUi(user)) return '';
  const formats = getAvailableDownloadFormats(book).map((f) => [f, FORMAT_LABELS[f] || f.toUpperCase()]);
  if (!formats.length) return '';
  const triggerClass = [
    'button',
    'download-menu-trigger',
    compact ? 'download-menu-trigger-compact' : ''
  ].filter(Boolean).join(' ');
  const preferred = preferredFormat !== null
    ? String(preferredFormat || '')
    : (user?.username ? getUserDownloadFormat(user.username) : '');
  const preferredPair = formats.length > 1 ? formats.find(([f]) => f === preferred) : null;
  /* Short hints for the two formats new users actually pick; other formats stay unannotated. */
  const formatHint = (format) => (format === 'fb2'
    ? t('download.formatHintFb2')
    : (format === 'epub2' || format === 'epub3')
      ? t('download.formatHintEpub')
      : '');
  const formatTitleAttr = (format) => {
    const hint = formatHint(format);
    return hint ? ` title="${escapeHtml(hint)}"` : '';
  };
  if (preferredPair) {
    /* Profile → «Формат скачивания»: the button downloads that format, the caret opens the others. */
    const [format, label] = preferredPair;
    const text = compact ? t('download.label') : `${t('download.label')} ${label}`;
    const others = formats.map(([f, l]) => `<a class="download-format-link${f === format ? ' is-preferred' : ''}" href="${downloadBookPath(book.id, `format=${encodeURIComponent(f)}`)}"${formatTitleAttr(f)}>${escapeHtml(l)}</a>`).join('');
    return `<span class="download-split${compact ? ' download-split-compact' : ''}">
      <a class="${triggerClass} download-direct-link download-split-main" href="${downloadBookPath(book.id, `format=${encodeURIComponent(format)}`)}" title="${escapeHtml(`${t('download.label')} ${label}`)}">${escapeHtml(text)}</a>
      <details class="download-menu download-split-more">
        <summary class="${triggerClass} download-split-caret" aria-label="${escapeHtml(t('download.otherFormats'))}" title="${escapeHtml(t('download.otherFormats'))}">▾</summary>
        <div class="download-menu-popover">${others}</div>
      </details>
    </span>`;
  }
  if (formats.length === 1) {
    const [format, label] = formats[0];
    // Single format: name it, so the button says what file arrives (cards stay short).
    const text = compact ? t('download.label') : `${t('download.label')} ${label}`;
    return `<a class="${triggerClass} download-direct-link" href="${downloadBookPath(book.id, `format=${encodeURIComponent(format)}`)}" title="${escapeHtml(`${t('download.label')} ${label}`)}">${escapeHtml(text)}</a>`;
  }
  return `
    <details class="download-menu ${compact ? 'download-menu-compact' : ''}">
      <summary class="${triggerClass}">${escapeHtml(t('download.label'))}</summary>
      <div class="download-menu-popover">
        ${formats.map(([format, label]) => `<a class="download-format-link" href="${downloadBookPath(book.id, `format=${encodeURIComponent(format)}`)}"${formatTitleAttr(format)}>${escapeHtml(label)}</a>`).join('')}
      </div>
    </details>`;
}

/** «Отправить» для выбранных книг: форматы email + «В Telegram»; тот же batchContext, что и для скачивания (в т.ч. { adhoc: true }) */
function renderBatchSendMenu(params, { email = false, telegram = false } = {}) {
  if (!email && !telegram) return '';
  const paramsJson = escapeHtml(JSON.stringify(params));
  const links = email
    ? batchZipFormatPairs()
      .map(
        ([format, label]) =>
          `<button type="button" class="download-format-link batch-email-format-btn" data-batch-email-format="${escapeHtml(format)}">${escapeHtml(label)}</button>`
      )
      .join('')
    : '';
  const emailHtml = links
    ? `<div class="batch-send-group-label">${escapeHtml(t('book.toEmail'))}</div>${links}`
    : '';
  const telegramHtml = telegram
    ? `<button type="button" class="download-format-link batch-send-telegram-btn" data-batch-send-telegram="${TELEGRAM_BATCH_MAX}">${escapeHtml(t('telegram.sendToTelegram'))}</button>`
    : '';
  return `
    <details class="download-menu batch-email-menu" data-batch-ereader-params="${paramsJson}">
      <summary class="button download-menu-trigger batch-fab-btn">${escapeHtml(t('book.send'))}</summary>
      <div class="download-menu-popover">${emailHtml}${telegramHtml}</div>
    </details>`;
}

function batchZipFormatPairs() {
  return getConfiguredDownloadFormats()
    .filter((format) => isDownloadFormatEnabled(format))
    .map((format) => [format, FORMAT_LABELS[format] || format.toUpperCase()]);
}

/** batchContext: { facet, value } | { shelf } | { adhoc: true } — для чекбоксов и POST выбранных книг */
export function renderBatchDownloadToolbar(batchContext, { extraActions = '', user = null } = {}) {
  if (!canDownloadInUi(user)) return '';
  const hasShelf = batchContext && Number(batchContext.shelf) > 0;
  const hasFacet =
    batchContext &&
    (batchContext.facet === 'authors' || batchContext.facet === 'series') &&
    String(batchContext.value ?? '').length > 0;
  const hasAdhoc = batchContext && batchContext.adhoc === true;
  if (!hasShelf && !hasFacet && !hasAdhoc) {
    return '';
  }
  const ctxJson = escapeHtml(JSON.stringify(batchContext));
  const formats = batchZipFormatPairs();
  if (!formats.length) {
    return '';
  }
  const selectedLinks = formats
    .map(
      ([format, label]) =>
        `<button type="button" class="download-format-link batch-selected-format-btn" data-batch-download-selected-format="${escapeHtml(format)}">${escapeHtml(label)}</button>`
    )
    .join('');
  const emailHtml = renderBatchSendMenu(batchContext, {
    email: canSendToEmailInUi(user),
    telegram: canSendToTelegramInUi(user)
  });
  /* Floating dock — shown via JS when at least one book is checked. */
  return `
    <div class="batch-fab" data-batch-fab hidden>
      <div class="batch-fab-inner batch-download-toolbar" data-batch-download-toolbar data-batch-context="${ctxJson}">
        <span class="batch-fab-count" data-batch-selected-count hidden></span>
        <button type="button" class="button batch-fab-btn batch-fab-select-all" data-batch-select-all>${escapeHtml(t('app.batchSelectAll'))}</button>
        <button type="button" class="button batch-fab-btn batch-fab-clear" data-batch-clear-select>${escapeHtml(t('app.batchDeselectAll'))}</button>
        <details class="download-menu batch-fab-menu">
          <summary class="button batch-fab-btn batch-fab-download download-menu-trigger">${escapeHtml(t('download.label'))}</summary>
          <div class="download-menu-popover download-menu-popover--batch">
            <label class="batch-per-book-zip-option">
              <input type="checkbox" name="perBookZip" value="1" data-batch-per-book-zip>
              <span>${escapeHtml(t('batch.perBookZip'))}</span>
            </label>
            <div class="batch-download-format-list" role="group" aria-label="${escapeHtml(t('batch.formatAria'))}">
              ${selectedLinks}
            </div>
          </div>
        </details>
        ${extraActions}${emailHtml}
      </div>
    </div>`;
}

export function batchScopeDownloadPath({ facet, value, format, perBookZip = false }) {
  const params = new URLSearchParams();
  params.set('facet', String(facet || ''));
  params.set('value', String(value ?? ''));
  if (format) params.set('format', String(format));
  if (perBookZip) params.set('perBookZip', '1');
  return `/download/batch?${params.toString()}`;
}

/** One-click ZIP of every book in an author or series (no checkbox selection). */
export function renderScopeDownloadMenu(batchContext, { user = null } = {}) {
  if (!canDownloadInUi(user)) return '';
  const facet = batchContext && String(batchContext.facet || '');
  const value = batchContext ? String(batchContext.value ?? '') : '';
  if ((facet !== 'authors' && facet !== 'series') || !value) return '';
  const formats = batchZipFormatPairs();
  if (!formats.length) return '';
  const label = t('download.all');
  const title = facet === 'authors' ? t('download.allAuthor') : t('download.allSeries');
  const links = formats
    .map(
      ([format, fmtLabel]) =>
        `<a class="download-format-link" data-scope-download-format href="${escapeHtml(batchScopeDownloadPath({ facet, value, format }))}" download>${escapeHtml(fmtLabel)}</a>`
    )
    .join('');
  return `
    <details class="download-menu download-menu-compact" data-scope-download>
      <summary class="button" title="${escapeHtml(title)}">${escapeHtml(label)}</summary>
      <div class="download-menu-popover download-menu-popover--batch">
        <label class="batch-per-book-zip-option">
          <input type="checkbox" name="perBookZip" value="1" data-scope-per-book-zip>
          <span>${escapeHtml(t('batch.perBookZip'))}</span>
        </label>
        <div class="batch-download-format-list" role="group" aria-label="${escapeHtml(t('batch.formatAria'))}">
          ${links}
        </div>
      </div>
    </details>`;
}

/* Алфавитный указатель убран — есть фильтрация */

export function renderSidebarNavigation(user, currentPath = '/', stats = null) {
  const pathOnly = String(currentPath || '').split('?')[0];
  const link = (href, label, exact = false) => {
    if (!currentPath) {
      return `<a href="${href}">${label}</a>`;
    }
    const active = exact ? pathOnly === href : pathOnly === href || pathOnly.startsWith(`${href}/`);
    return `<a class="${active ? 'active' : ''}" href="${href}">${label}</a>`;
  };
  const showLanguages = (stats?.totalLanguages ?? 2) > 1;
  const groupLabel = (key) => `<div class="sidenav-group-label">${escapeHtml(t(key))}</div>`;

  return `
    <div class="sidenav-links">
      ${link('/', t('nav.home'), true)}
      ${link('/catalog', t('nav.catalog'), true)}
      ${link('/library/recent', t('nav.recent'), true)}
      ${user ? link('/library/recommended', t('nav.recommended'), true) : ''}
      ${groupLabel('nav.groupBrowse')}
      ${link('/authors', t('nav.authors'), true)}
      ${link('/series', t('nav.series'), true)}
      ${link('/genres', t('nav.genres'), true)}
      ${showLanguages ? link('/languages', t('nav.languages'), true) : ''}
      ${link('/collections', t('nav.collections'))}
      ${user ? `
      ${groupLabel('nav.groupMy')}
      ${link('/library/continue', t('nav.reading'), true)}
      ${link('/library/want', t('nav.want'), true)}
      ${(() => {
        /* «Новое у любимых» + unseen count (memoized per user in inpx.js, ~2 min). */
        let count = 0;
        try { count = getFollowingNewCount(user.username, { langs: effectiveContentLangs(user.username) }); } catch { count = 0; }
        const active = pathOnly === '/library/following' ? 'active' : '';
        const badge = count > 0 ? ` <span class="nav-badge" aria-label="${escapeHtml(tp('nav.followingBadge', { n: count }))}">${count > 99 ? '99+' : count}</span>` : '';
        return `<a class="${active}" href="/library/following">${escapeHtml(t('nav.following'))}${badge}</a>`;
      })()}
      ${link('/favorites', t('nav.favorites'))}
      ${link('/shelves', t('nav.shelves'))}
      ${link('/library/read', t('library.title.read'), true)}
      ${link('/library/bookmarks', t('nav.bookmarks'), true)}
      ${link('/library/notes', t('nav.notes'), true)}` : ''}
    </div>`;
}

// Вкладки внутри раздела (избранное, профиль). Каждый пункт — отдельная
// страница (дёшево по рендеру), но визуально это один раздел с вкладками.
// Переиспользуем стиль .view-switcher для единообразия.
function renderSectionTabs(items, active = '', counts = {}, ariaKey = 'profile.tablistAria') {
  counts = counts || {};
  const navLinks = items.map((it) => {
    const count = counts[it.key];
    const badge = count != null ? ` <span class="view-switcher-count">${formatLocaleInt(count)}</span>` : '';
    return `<a class="button view-switcher-link${it.key === active ? ' is-active' : ''}"${it.key === active ? ' aria-current="page"' : ''} href="${it.href}">${escapeHtml(it.label)}${badge}</a>`;
  }).join('');
  const selectOptions = items.map((it) => {
    const count = counts[it.key];
    const label = count != null ? `${it.label} (${formatLocaleInt(count)})` : it.label;
    const selected = it.key === active ? ' selected' : '';
    return `<option value="${escapeHtml(it.href)}"${selected}>${escapeHtml(label)}</option>`;
  }).join('');
  return `
    <div class="account-nav-shell">
      <select class="account-nav-select" data-account-nav-select aria-label="${escapeHtml(t(ariaKey))}">
        ${selectOptions}
      </select>
      <nav class="view-switcher account-nav account-nav-tabs" aria-label="${escapeHtml(t(ariaKey))}">
        ${navLinks}
      </nav>
    </div>`;
}

export function renderFavoritesNav(active = 'books', counts = {}) {
  return renderSectionTabs([
    { key: 'books', label: t('favorites.books'), href: '/favorites?view=books' },
    { key: 'series', label: t('favorites.series'), href: '/favorites?view=series' },
    { key: 'authors', label: t('favorites.authors'), href: '/favorites?view=authors' }
  ], active, counts, 'favorites.tablistAria');
}

export function renderProfileNav(active = 'stats') {
  return renderSectionTabs([
    { key: 'stats', label: t('profile.tabStats'), href: '/profile' },
    { key: 'settings', label: t('profile.tabSettings'), href: '/profile/settings' }
  ], active, {}, 'profile.tablistAria');
}

export function renderTopbarSearch(query = '', field = 'all') {
  const placeholderDefault = t('search.placeholder');
  const openClass = String(query || '').trim() ? ' is-open' : '';
  return `
    <form class="topbar-search${openClass}" data-smart-search data-gooey-search data-catalog-loading action="/catalog" method="get" autocomplete="off">
      <svg class="gooey-search-defs" width="0" height="0" aria-hidden="true" focusable="false">
        <filter id="topbar-search-goo" x="-20%" y="-60%" width="140%" height="220%" color-interpolation-filters="sRGB">
          <feGaussianBlur in="SourceAlpha" stdDeviation="3" result="blur"/>
          <feColorMatrix in="blur" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 20 -9" result="goo"/>
          <feMorphology in="goo" operator="dilate" radius="1" result="outer"/>
          <feComposite in="outer" in2="goo" operator="out" result="ring"/>
          <feFlood class="gooey-search-line" result="line"/>
          <feComposite in="line" in2="ring" operator="in" result="edge"/>
          <feFlood class="gooey-search-fill" result="fill"/>
          <feComposite in="fill" in2="goo" operator="in" result="body"/>
          <feMerge><feMergeNode in="edge"/><feMergeNode in="body"/></feMerge>
        </filter>
      </svg>
      <span class="gooey-search-blobs" aria-hidden="true"><span class="gooey-search-blob-orb"></span><span class="gooey-search-blob-bar"></span></span>
      <span class="gooey-search-sheen" aria-hidden="true"></span>
      <button type="button" class="gooey-search-orb" data-gooey-search-orb tabindex="-1" aria-label="${escapeHtml(t('search.submit'))}"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg></button>
      <span class="gooey-search-label" aria-hidden="true">${escapeHtml(t('topbar.searchToggle'))}</span>
      <div class="search-suggest-wrap">
        <input id="global-search-input" name="q" value="${escapeHtml(query)}" placeholder="${escapeHtml(placeholderDefault)}" aria-label="${escapeHtml(placeholderDefault)}" data-suggest-input autocomplete="off" aria-autocomplete="list" aria-haspopup="listbox" aria-expanded="false" aria-controls="global-search-suggest-list" role="combobox">
        <div class="search-suggest-dropdown" id="global-search-suggest-list" data-suggest-dropdown role="listbox" aria-label="${escapeHtml(t('search.recentTitle'))}" hidden></div>
      </div>
      <button type="submit">${escapeHtml(t('search.submit'))}</button>
    </form>`;
}

/** Однокнопочный переключатель RU ↔ EN (показывает активную локаль, переключает на другую). */
export function renderLangToggle() {
  const current = getLocale() === 'en' ? 'en' : 'ru';
  const next = current === 'ru' ? 'en' : 'ru';
  const curLabel = current === 'ru' ? t('nav.langRu') : t('nav.langEn');
  const nextLabel = next === 'ru' ? t('nav.langRu') : t('nav.langEn');
  const label = `${t('aria.langSwitch')}: ${curLabel} → ${nextLabel}`;
  return `<a href="/set-lang?lang=${next}" class="lang-toggle" hreflang="${next}" aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}">${escapeHtml(curLabel)}</a>`;
}

/** Язык / тема / аккаунт — в topbar (desktop) и в сайдбаре (mobile). */
export function renderChromeAccountTools({
  isAdmin = false,
  canAccessAdmin = false,
  isAuthenticated = false,
  userLabel = '',
  csrfToken = '',
  className = ''
} = {}) {
  return `
    <div class="${escapeHtml(className)}">
      ${renderLangToggle()}
      <button type="button" class="theme-toggle" data-theme-toggle aria-label="${escapeHtml(t('themeToggle'))}" title="${escapeHtml(t('themeToggle'))}"><span data-theme-toggle-label>☀</span></button>
      ${!isAdmin ? `${canAccessAdmin ? `<a class="button" href="/admin">${escapeHtml(t('nav.admin'))}</a>` : ''}` : `<a class="button" href="/">${escapeHtml(t('nav.library'))}</a>`}
      ${isAuthenticated
      ? `<a class="button" href="/profile">${escapeHtml(userLabel)}</a><form method="post" action="/logout" class="topbar-logout-form">${csrfHiddenField(csrfToken)}<button type="submit" class="button">${escapeHtml(t('nav.logout'))}</button></form>`
      : `<a class="button" href="/login">${escapeHtml(t('nav.login'))}</a>`}
    </div>`;
}

