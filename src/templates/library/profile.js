/**
 * Profile, reading lists, bookmarks, notes, year review, and profile settings templates.
 */
import {
  escapeHtml, coverAlt, csrfHiddenField, pageShell,
  renderPagination, renderEmptyState, renderAlert,
  renderProfileNav, renderAppPairWidget, renderListRemoveBtn,
  canSendToEmailInUi, bookPagePath, readPagePath, apiBookPath,
  t, tp, getLocale, plural, countLabel, formatLocaleInt,
  formatLocaleDateLong, formatLocaleDateShort, formatAuthorLabel, localizeGenreLabel
} from '../shared.js';
import { renderReadGroups } from './read-groups.js';
import { groupReadBooks } from '../../read-groups.js';
import { encodeBookRef } from '../../utils/book-ref.js';
import { sqliteUtcToIso } from '../../utils/sqlite-date.js';
import { normalizeHomeLayout, isHomeSectionVisible, WEB_HOME_SECTION_IDS } from '../../home-layout.js';

const LOCAL_READER_BOOK_ID_RE = /^local:[a-f0-9]{64}$/;
const isLocalReaderBook = (bookId) => LOCAL_READER_BOOK_ID_RE.test(String(bookId || ''));

function profileCoverThumb({ bookId, bookTitle, authors }) {
  if (isLocalReaderBook(bookId)) return '<span class="profile-cover profile-cover-local" aria-hidden="true"></span>';
  return `<span class="profile-cover"><img class="profile-cover-img" src="${apiBookPath(bookId, 'cover-thumb')}" alt="${escapeHtml(coverAlt({ title: bookTitle, authors }))}" loading="lazy" data-img-error="remove"></span>`;
}

function renderReaderBookmarkRows(readerBookmarks = []) {
  return readerBookmarks.length
    ? readerBookmarks.map((bm) => {
        const local = isLocalReaderBook(bm.bookId);
        const open = local
          ? '<a class="profile-litem-link">'
          : `<a class="profile-litem-link" href="${readPagePath(bm.bookId)}?pos=${encodeURIComponent(bm.position)}" title="${escapeHtml(bm.bookTitle)}" target="_blank" rel="noopener noreferrer">`;
        const close = '</a>';
        return `
        <div class="profile-list-item profile-litem" data-profile-bookmark="${escapeHtml(String(bm.id))}" data-reader-bm-book-id="${escapeHtml(String(bm.bookId))}" data-reader-bm-position="${escapeHtml(String(bm.position ?? ''))}" data-reader-bm-title="${escapeHtml(String(bm.label || ''))}">
          ${open}
            ${profileCoverThumb(bm)}
            <span class="profile-litem-text">
              <span class="profile-litem-title">${escapeHtml(bm.label || bm.bookTitle)}</span>
              <span class="profile-litem-sub">${escapeHtml(bm.bookTitle !== bm.label && bm.label ? bm.bookTitle : '')}</span>
            </span>
          ${close}
          ${renderListRemoveBtn({ extraAttrs: `data-remove-bookmark="${escapeHtml(String(bm.id))}"` })}
        </div>`;
      }).join('')
    : `<div class="profile-empty">${escapeHtml(t('profile.noBookmarks'))}</div>`;
}

const NOTE_COLORS = ['yellow', 'green', 'blue', 'pink', 'underline'];

const NOTE_ICONS = {
  copy: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/></svg>',
  edit: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>',
  trash: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/></svg>'
};

function noteColorLabel(color) {
  return NOTE_COLORS.includes(color) ? t(`notes.color.${color}`) : String(color || '');
}

function noteSwatch(color) {
  return `<span class="notes-swatch notes-swatch-${escapeHtml(color)}" aria-hidden="true"></span>`;
}

function renderNoteActionBtn(attr, icon, labelKey, extraClass = '') {
  const label = escapeHtml(t(labelKey));
  return `<button type="button" class="note-action ${extraClass}" ${attr} title="${label}" aria-label="${label}">${icon}</button>`;
}

function renderNoteCard(an, group) {
  const color = NOTE_COLORS.includes(an.color) ? an.color : 'yellow';
  const quote = String(an.text || '').trim();
  const note = String(an.note || '').trim();
  const local = isLocalReaderBook(an.bookId);
  const bookLink = group === 'color'
    ? (local
      ? `<span class="note-meta-book">${escapeHtml(an.bookTitle || '')}</span>`
      : `<a class="note-meta-book" href="${bookPagePath(an.bookId)}">${escapeHtml(an.bookTitle || '')}</a>`)
    : '';
  const colorPicks = NOTE_COLORS.map((c) => `
        <label class="note-color-pick" title="${escapeHtml(noteColorLabel(c))}">
          <input type="radio" name="note-color-${escapeHtml(String(an.id))}" value="${c}"${c === color ? ' checked' : ''}>
          ${noteSwatch(c)}
        </label>`).join('');
  return `
    <article class="note-card note-card-${color}" data-note-id="${escapeHtml(String(an.id))}" data-note-color="${color}" data-note-url="${escapeHtml(apiBookPath(an.bookId, `annotations/${an.id}`))}" data-note-book="${escapeHtml(an.bookTitle || '')}">
      <label class="note-check"><input type="checkbox" data-note-select aria-label="${escapeHtml(t('notes.select.one'))}"></label>
      <div class="note-main">
        ${quote ? (local
          ? `<span class="note-quote">${escapeHtml(quote)}</span>`
          : `<a class="note-quote" href="${readPagePath(an.bookId)}?pos=${encodeURIComponent(an.cfi)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(t('notes.openInReader'))}">${escapeHtml(quote)}</a>`) : ''}
        <p class="note-comment"${note ? '' : ' hidden'}>${escapeHtml(note)}</p>
        <div class="note-meta">
          ${bookLink}
          <span class="note-meta-color">${noteSwatch(color)}<span data-note-color-label>${escapeHtml(noteColorLabel(color))}</span></span>
        <time>${escapeHtml(an.createdAt ? formatLocaleDateShort(an.createdAt) : '')}</time>
        </div>
      </div>
      <div class="note-actions">
        ${renderNoteActionBtn('data-note-copy', NOTE_ICONS.copy, 'notes.action.copy')}
        ${renderNoteActionBtn('data-note-edit', NOTE_ICONS.edit, 'notes.action.edit')}
        ${renderNoteActionBtn('data-note-delete', NOTE_ICONS.trash, 'notes.action.delete', 'note-action-danger')}
      </div>
      <form class="note-edit" hidden>
        <textarea name="note" rows="3" maxlength="8000" placeholder="${escapeHtml(t('notes.edit.placeholder'))}">${escapeHtml(note)}</textarea>
        <div class="note-edit-colors" role="radiogroup" aria-label="${escapeHtml(t('notes.action.color'))}">${colorPicks}
        </div>
        <div class="note-edit-buttons">
          <button type="submit" class="button">${escapeHtml(t('notes.action.save'))}</button>
          <button type="button" class="button" data-note-edit-cancel>${escapeHtml(t('notes.action.cancel'))}</button>
        </div>
      </form>
    </article>`;
}

/** Группы идут подряд: запрос уже отсортирован по книге или по цвету. */
function renderNoteGroups(items, group) {
  const parts = [];
  let currentKey = null;
  for (const an of items) {
    const key = group === 'color' ? `c:${an.color}` : `b:${an.bookId}`;
    if (key !== currentKey) {
      if (currentKey !== null) parts.push('</div></section>');
      currentKey = key;
      let head;
      if (group === 'color') {
        head = `<div class="notes-group-head">${noteSwatch(an.color)}<strong>${escapeHtml(noteColorLabel(an.color))}</strong></div>`;
      } else if (isLocalReaderBook(an.bookId)) {
        head = `<div class="notes-group-head notes-group-book">
            ${profileCoverThumb(an)}
            <span class="notes-group-text"><strong>${escapeHtml(an.bookTitle || '')}</strong><span class="muted">${escapeHtml(formatAuthorLabel(an.authors))}</span></span>
          </div>`;
      } else {
        head = `<a class="notes-group-head notes-group-book" href="${bookPagePath(an.bookId)}">
            ${profileCoverThumb(an)}
            <span class="notes-group-text"><strong>${escapeHtml(an.bookTitle || '')}</strong><span class="muted">${escapeHtml(formatAuthorLabel(an.authors))}</span></span>
          </a>`;
      }
      parts.push(`<section class="notes-group">${head}<div class="notes-group-list">`);
    }
    parts.push(renderNoteCard(an, group));
  }
  if (currentKey !== null) parts.push('</div></section>');
  return parts.join('');
}

function renderReaderListPage({ title, subtitle, total, rows, basePath, page, pageSize, user, stats, indexStatus, csrfToken }) {
  const content = `
    <section class="page-intro page-intro-slim" data-profile-page-stats data-reader-bm-total="${total}">
      <div class="page-intro-copy">
        <h1>${escapeHtml(title)} <span class="profile-section-count">(<span data-profile-reader-bm-count>${formatLocaleInt(total)}</span>)</span></h1>
        <p>${escapeHtml(subtitle)}</p>
      </div>
    </section>
    <section class="profile-section">
      <div class="profile-list">${rows}</div>
    </section>
    ${renderPagination(basePath, page, pageSize, total)}`;
  return pageShell({ title, content, user, stats, indexStatus, breadcrumbs: [{ label: t('nav.home'), href: '/' }, { label: title }], currentPath: basePath, csrfToken });
}

export function renderReaderBookmarksPage({ items = [], total = 0, page = 1, pageSize = 30, user, stats, indexStatus, csrfToken = '' }) {
  return renderReaderListPage({
    title: t('profile.readerBookmarks'),
    subtitle: t('bookmarks.subtitle'),
    total,
    rows: renderReaderBookmarkRows(items),
    basePath: '/library/bookmarks',
    page, pageSize, user, stats, indexStatus, csrfToken
  });
}

const YEAR_TONE_RE = /^#[0-9a-f]{6}$/;

/** SQLite CURRENT_TIMESTAMP is UTC with a space; parse it explicitly before local date formatting. */
function formatSqliteUtcDate(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const date = new Date(sqliteUtcToIso(raw));
  return Number.isFinite(date.getTime()) ? date.toLocaleDateString(getLocale()) : '';
}

/** One cover of the year mosaic: thumb over its tone, a link to the book. */
function yearCoverTile(book, extraClass = '') {
  const tone = YEAR_TONE_RE.test(String(book.coverColor || '')) ? `background-color:${book.coverColor};` : '';
  return `<a class="year-cover${extraClass}" href="${bookPagePath(book.id)}" title="${escapeHtml(book.title)}"${tone ? ` style="${tone}"` : ''}><img src="${escapeHtml(apiBookPath(book.id, 'cover-thumb'))}" alt="${escapeHtml(coverAlt(book))}" loading="lazy" draggable="false" data-img-error="remove"></a>`;
}

export function renderReaderNotesPage({
  items = [], total = 0, page = 1, pageSize = 50, filter = {}, facets = null, user, stats, indexStatus, csrfToken = ''
}) {
  const f = { color: '', bookId: '', q: '', sort: 'new', group: 'book', ...filter };
  const colorCounts = facets?.colorCounts || { all: total };
  const books = facets?.books || [];
  const hasFilter = Boolean(f.color || f.bookId || f.q);
  const queryString = (over = {}) => {
    const v = { ...f, ...over };
    const p = new URLSearchParams();
    if (v.q) p.set('q', v.q);
    if (v.bookId) p.set('book', encodeBookRef(v.bookId));
    if (v.color) p.set('color', v.color);
    if (v.sort !== 'new') p.set('sort', v.sort);
    if (v.group !== 'book') p.set('group', v.group);
    return p.toString();
  };
  const pathWith = (over) => {
    const qs = queryString(over);
    return qs ? `/library/notes?${qs}` : '/library/notes';
  };
  const option = (value, label, selected) => `<option value="${escapeHtml(value)}"${selected ? ' selected' : ''}>${escapeHtml(label)}</option>`;

  const chips = [
    { color: '', label: t('notes.filter.all'), count: colorCounts.all || 0 },
    ...NOTE_COLORS.map((c) => ({ color: c, label: noteColorLabel(c), count: colorCounts[c] || 0 }))
  ].filter((c) => !c.color || c.count > 0 || c.color === f.color).map((c) => `
        <a class="notes-chip${c.color === f.color ? ' is-active' : ''}" href="${escapeHtml(pathWith({ color: c.color }))}"${c.color === f.color ? ' aria-current="true"' : ''}>
          ${c.color ? noteSwatch(c.color) : ''}${escapeHtml(c.label)} <span class="notes-chip-count">${formatLocaleInt(c.count)}</span>
        </a>`).join('');

  const formatButtons = (attr) => ['md', 'html'].map((fmt) =>
    `<button type="button" class="download-format-link" ${attr}="${fmt}">${escapeHtml(t(`notes.format.${fmt}`))}</button>`
  ).join('');

  const toolbar = `
    <div class="notes-toolbar" data-notes-toolbar data-notes-filter-qs="${escapeHtml(queryString())}" data-notes-group="${escapeHtml(f.group)}">
      <label class="notes-select-all"><input type="checkbox" data-notes-select-all> ${escapeHtml(t('notes.select.all'))}</label>
      <span class="notes-selected" data-notes-selected hidden></span>
      <div class="notes-toolbar-actions">
        <details class="download-menu download-menu-compact notes-bulk" data-notes-bulk hidden>
          <summary class="button download-menu-trigger">${escapeHtml(t('notes.action.color'))}</summary>
          <div class="download-menu-popover">${NOTE_COLORS.map((c) => `<button type="button" class="download-format-link notes-color-option" data-notes-bulk-color="${c}">${noteSwatch(c)}${escapeHtml(noteColorLabel(c))}</button>`).join('')}</div>
        </details>
        <button type="button" class="button notes-bulk-delete" data-notes-bulk-delete hidden>${escapeHtml(t('notes.action.delete'))}</button>
        <details class="download-menu download-menu-compact">
          <summary class="button download-menu-trigger" title="${escapeHtml(t('notes.scopeHint'))}">${escapeHtml(t('notes.action.export'))}</summary>
          <div class="download-menu-popover">${formatButtons('data-notes-export')}</div>
        </details>
        ${canSendToEmailInUi(user) ? `
        <details class="download-menu download-menu-compact">
          <summary class="button download-menu-trigger" title="${escapeHtml(t('notes.scopeHint'))}">${escapeHtml(t('notes.action.send'))}</summary>
          <div class="download-menu-popover">${formatButtons('data-notes-send')}</div>
        </details>` : ''}
      </div>
    </div>`;

  const filterForm = `
    <form class="notes-filter" method="get" action="/library/notes" role="search">
      ${f.color ? `<input type="hidden" name="color" value="${escapeHtml(f.color)}">` : ''}
      <input type="search" name="q" value="${escapeHtml(f.q)}" placeholder="${escapeHtml(t('notes.filter.search'))}" aria-label="${escapeHtml(t('notes.filter.search'))}" maxlength="200">
      <select name="book" aria-label="${escapeHtml(t('notes.filter.book'))}" data-notes-autosubmit>
        ${option('', t('notes.filter.allBooks'), !f.bookId)}
        ${books.map((b) => option(encodeBookRef(b.bookId), `${b.title} (${b.n})`, b.bookId === f.bookId)).join('')}
      </select>
      <select name="sort" aria-label="${escapeHtml(t('notes.sort.label'))}" data-notes-autosubmit>
        ${['new', 'old', 'title'].map((s) => option(s, t(`notes.sort.${s}`), f.sort === s)).join('')}
      </select>
      <select name="group" aria-label="${escapeHtml(t('notes.group.label'))}" data-notes-autosubmit>
        ${['book', 'color'].map((g) => option(g, t(`notes.group.${g}`), f.group === g)).join('')}
      </select>
      <button type="submit" class="button">${escapeHtml(t('notes.filter.apply'))}</button>
      ${hasFilter ? `<a class="button" href="${escapeHtml(pathWith({ color: '', bookId: '', q: '' }))}">${escapeHtml(t('notes.filter.reset'))}</a>` : ''}
    </form>`;

  const body = items.length
    ? `${toolbar}<div class="notes-list" data-notes-list>${renderNoteGroups(items, f.group)}</div>`
    : renderEmptyState({
      title: hasFilter ? t('notes.emptyFiltered') : t('notes.empty'),
      text: hasFilter ? '' : t('notes.emptyText')
    });

  const title = t('profile.readerNotes');
  const content = `
    <section class="page-intro page-intro-slim">
      <div class="page-intro-copy">
        <h1>${escapeHtml(title)} <span class="profile-section-count">(${formatLocaleInt(total)})</span></h1>
        <p>${escapeHtml(t('notes.subtitle'))}</p>
      </div>
    </section>
    <section class="profile-section notes-page" data-notes-page>
      ${filterForm}
      <nav class="notes-chips" aria-label="${escapeHtml(t('notes.filter.colorAria'))}">${chips}</nav>
      ${body}
    </section>
    ${renderPagination(pathWith({}), page, pageSize, total)}`;
  return pageShell({ title, content, user, stats, indexStatus, breadcrumbs: [{ label: t('nav.home'), href: '/' }, { label: title }], currentPath: '/library/notes', csrfToken });
}

/** Хаб «Моя библиотека» — главная вкладка личных разделов на телефоне (нижняя навигация). */
export function renderMyLibrary({ user, stats, indexStatus, userStats, csrfToken = '' }) {
  const favoritesTotal = (Number(userStats.bookmarkCount) || 0)
    + (Number(userStats.favoriteAuthorsCount) || 0)
    + (Number(userStats.favoriteSeriesCount) || 0);
  const sections = [
    { href: '/library/continue', title: t('nav.reading'), count: userStats.readingCount },
    { href: '/library/want', title: t('nav.want'), count: userStats.wantCount },
    { href: '/library/following', title: t('nav.following'), count: userStats.followingNewCount || 0 },
    { href: '/favorites', title: t('nav.favorites'), count: favoritesTotal },
    { href: '/shelves', title: t('nav.shelves'), count: (Number(userStats.shelvesCount) || 0) + (Number(userStats.smartShelvesCount) || 0) },
    { href: '/library/read', title: t('library.title.read'), count: userStats.readBooksCount },
    { href: '/library/rated', title: t('library.title.rated'), count: userStats.ratedCount },
    { href: '/library/bookmarks', title: t('nav.bookmarks'), count: userStats.readerBookmarksCount },
    { href: '/library/notes', title: t('nav.notes'), count: userStats.readerAnnotationsCount }
  ];
  const content = `
    <section class="page-intro page-intro-slim">
      <div class="page-intro-copy">
        <h1>${escapeHtml(t('nav.myLibrary'))}</h1>
        <p>${escapeHtml(t('my.subtitle'))}</p>
      </div>
    </section>
    <div class="table-list entity-list my-library-list">
      ${sections.map((s) => `
        <a class="table-row table-row-link" href="${s.href}">
          <div class="my-library-row">
            <strong>${escapeHtml(s.title)}</strong>
            <span class="view-switcher-count">${formatLocaleInt(Math.max(0, Math.floor(Number(s.count) || 0)))}</span>
          </div>
        </a>`).join('')}
    </div>`;
  return pageShell({ title: t('nav.myLibrary'), content, user, stats, indexStatus, breadcrumbs: [{ label: t('nav.home'), href: '/' }, { label: t('nav.myLibrary') }], currentPath: '/library/my', csrfToken });
}

/**
 * Body of «Итоги года» — the profile statistics tab (`renderProfile`): the big number, year chips
 * («Всё время» + every year with reads), a cover mosaic, a bar per month (a bar per year for 'all'),
 * facts and top lists. Data: getUserYearReview (same as GET /api/reading-stats/year).
 * `yearHref(y)` builds the chip links (`y` = a year or 'all').
 */
export function renderYearReviewBody(review, { yearHref = (y) => `/profile?year=${y}` } = {}) {
  const allTime = review.allTime === true || review.year === 'all';
  const year = allTime ? 'all' : (Number(review.year) || new Date().getFullYear());
  const total = Math.max(0, Number(review.total) || 0);
  const count = (n) => countLabel('book', n);
  const monthName = (m) => new Date(2000, m - 1, 1).toLocaleString(getLocale(), { month: 'long' });
  const monthShort = Array.from({ length: 12 }, (_, i) => new Date(2000, i, 1).toLocaleString(getLocale(), { month: 'short' }));
  const title = allTime ? t('yearReview.titleAll') : tp('yearReview.title', { year });
  const years = [...new Set([...(allTime ? [] : [year]), ...(review.years || [])])].sort((a, b) => b - a);
  const chip = (y, label) => (y === year
    ? `<span class="year-switch-item is-active" aria-current="page">${escapeHtml(label)}</span>`
    : `<a class="year-switch-item" href="${escapeHtml(yearHref(y))}">${escapeHtml(label)}</a>`);
  const yearNav = years.length
    ? `<nav class="year-switch" aria-label="${escapeHtml(t('yearReview.years'))}">${chip('all', t('yearReview.allTime'))}${years.map((y) => chip(y, String(y))).join('')}</nav>`
    : '';

  const sent = review.sent;
  const sentLink = (page, label) => page >= 1 && page <= sent.pages
    ? `<a class="year-switch-item" href="${escapeHtml(yearHref(year))}&amp;sentPage=${page}#sent-books">${escapeHtml(t(label))}</a>` : '';
  const history = sent?.count ? `
    <details class="year-panel" id="sent-books" ${sent.pages > 1 ? 'open' : ''}>
      <summary><strong>${escapeHtml(t('yearReview.sent'))} · ${formatLocaleInt(sent.count)}</strong></summary>
      ${sent.items.map(b => `<p>${b.available === 0 || b.available === false ? `<span>${escapeHtml(b.title)}</span>` : `<a href="${bookPagePath(b.id)}">${escapeHtml(b.title)}</a>`}<br>
        <span class="muted">${escapeHtml([formatAuthorLabel(b.authors), b.series, b.format.toUpperCase(), new Date(b.sentAt).toLocaleDateString(getLocale())].filter(Boolean).join(' · '))}</span></p>`).join('')}
      ${sent.pages > 1 ? `<nav class="year-switch">${sentLink(sent.page - 1, 'pagination.prev')} ${sent.page} / ${sent.pages} ${sentLink(sent.page + 1, 'pagination.next')}</nav>` : ''}
    </details>` : '';

  const downloaded = review.downloaded;
  const downloadedLink = (page, label) => page >= 1 && page <= downloaded.pages
    ? `<a class="year-switch-item" href="${escapeHtml(yearHref(year))}&amp;downloadedPage=${page}#downloaded-books">${escapeHtml(t(label))}</a>` : '';
  const downloadHistory = downloaded?.count ? `
    <details class="year-panel" id="downloaded-books" ${downloaded.pages > 1 ? 'open' : ''}>
      <summary><strong>${escapeHtml(t('yearReview.downloaded'))} · ${formatLocaleInt(downloaded.count)}</strong></summary>
      ${downloaded.items.map(b => `<p><a href="${bookPagePath(b.id)}">${escapeHtml(b.title)}</a><br>
        <span class="muted">${escapeHtml([formatAuthorLabel(b.authors), b.series, String(b.format || '').toUpperCase(), formatSqliteUtcDate(b.downloadedAt)].filter(Boolean).join(' · '))}</span></p>`).join('')}
      ${downloaded.pages > 1 ? `<nav class="year-switch">${downloadedLink(downloaded.page - 1, 'pagination.prev')} ${downloaded.page} / ${downloaded.pages} ${downloadedLink(downloaded.page + 1, 'pagination.next')}</nav>` : ''}
    </details>` : '';

  if (!total) {
    return `
      <section class="year-hero">
        <p class="year-hero-kicker">${escapeHtml(title)}</p>
        ${yearNav}
      </section>
      ${history}
      ${downloadHistory}
      ${renderEmptyState({ kind: 'books', title: allTime ? t('profile.stats.empty') : tp('yearReview.emptyTitle', { year }), text: t('yearReview.emptyText'), actionHref: '/library/continue', actionLabel: t('yearReview.emptyAction') })}`;
  }

  const goal = Math.max(0, Number(review.goal) || 0);
  const goalLine = goal
    ? (total >= goal
      ? tp('yearReview.goalDone', { goal: count(goal) })
      : tp('yearReview.goalProgress', { pct: Math.round((total / goal) * 100), goal: count(goal) }))
    : '';
  const bars = allTime
    ? (review.byYear || []).map((r) => ({ label: String(r.year), n: Number(r.count) || 0, peak: r.year === review.busiestYear, href: yearHref(r.year) }))
    : (review.byMonth || []).map((n, i) => ({ label: monthShort[i], n: Number(n) || 0, peak: review.busiestMonth === i + 1 }));
  const maxBar = Math.max(1, ...bars.map((b) => b.n));
  const barsHtml = bars.length ? `
      <div class="profile-months year-months${allTime ? ' year-months--years' : ''}" style="--bars:${bars.length}" aria-label="${escapeHtml(allTime ? t('profile.stats.byYear') : tp('profile.goal.byMonth', { year }))}">
        ${bars.map((b) => {
    const inner = `<span class="profile-month-bar"><span style="height:${b.n ? Math.max(6, Math.round((b.n / maxBar) * 100)) : 0}%"></span></span>
          <span class="profile-month-label">${escapeHtml(b.label)}</span>`;
    return b.href
      ? `<a class="profile-month${b.peak ? ' is-peak' : ''}" href="${escapeHtml(b.href)}" title="${escapeHtml(`${b.label}: ${count(b.n)}`)}">${inner}</a>`
      : `<div class="profile-month${b.peak ? ' is-peak' : ''}" title="${escapeHtml(`${b.label}: ${count(b.n)}`)}">${inner}</div>`;
  }).join('')}
      </div>` : '';

  const bookLine = (book) => (book
    ? `<a href="${bookPagePath(book.id)}">${escapeHtml(book.title)}</a>${book.authors ? `<span class="muted"> · ${escapeHtml(formatAuthorLabel(book.authors))}</span>` : ''}`
    : '');
  const facts = [
    !allTime && review.busiestMonth ? `<div class="year-fact"><span class="year-fact-label">${escapeHtml(t('yearReview.busiestMonth'))}</span><strong>${escapeHtml(monthName(review.busiestMonth))}</strong><span class="muted">${escapeHtml(count((review.byMonth || [])[review.busiestMonth - 1] || 0))}</span></div>` : '',
    allTime && review.busiestYear ? `<div class="year-fact"><span class="year-fact-label">${escapeHtml(t('yearReview.busiestYear'))}</span><strong><a href="${escapeHtml(yearHref(review.busiestYear))}">${escapeHtml(String(review.busiestYear))}</a></strong><span class="muted">${escapeHtml(count((review.byYear || []).find((r) => r.year === review.busiestYear)?.count || 0))}</span></div>` : '',
    review.first ? `<div class="year-fact"><span class="year-fact-label">${escapeHtml(allTime ? t('yearReview.firstEver') : t('yearReview.firstBook'))}</span>${bookLine(review.first)}</div>` : '',
    review.last && review.last.id !== review.first?.id ? `<div class="year-fact"><span class="year-fact-label">${escapeHtml(t('yearReview.lastBook'))}</span>${bookLine(review.last)}</div>` : '',
    review.favorite ? `<div class="year-fact year-fact-favorite">${yearCoverTile(review.favorite, ' year-cover-favorite')}<div><span class="year-fact-label">${escapeHtml(t('yearReview.favorite'))}</span>${bookLine(review.favorite)}</div></div>` : '',
    review.averageRating ? `<div class="year-fact"><span class="year-fact-label">${escapeHtml(t('yearReview.averageRating'))}</span><strong>${escapeHtml(String(review.averageRating))} ★</strong><span class="muted">${escapeHtml(tp('yearReview.ratedCount', { n: review.ratedCount }))}</span></div>` : '',
  ].filter(Boolean).join('');

  const topList = (heading, items, hrefOf, labelOf) => (items?.length
    ? `<section class="year-top"><h2>${escapeHtml(heading)}</h2><ol>${items.map((it) => `<li><a href="${hrefOf(it)}">${escapeHtml(labelOf(it))}</a><span class="muted">${escapeHtml(count(it.count))}</span></li>`).join('')}</ol></section>`
    : '');
  const tops = [
    topList(allTime ? t('profile.stats.topAuthors') : t('yearReview.topAuthors'), review.topAuthors, (a) => `/facet/authors/${encodeURIComponent(a.name)}`, (a) => formatAuthorLabel(a.displayName || a.name)),
    topList(allTime ? t('profile.stats.topGenres') : t('yearReview.topGenres'), review.topGenres, (g) => `/facet/genres/${encodeURIComponent(g.name)}`, (g) => localizeGenreLabel(g.name, g.displayName)),
    topList(allTime ? t('yearReview.topSeriesAll') : t('yearReview.topSeries'), review.topSeries, (s) => `/facet/series/${encodeURIComponent(s.name)}`, (s) => s.displayName || s.name),
  ].filter(Boolean).join('');

  const covers = renderReadGroups(groupReadBooks(review.covers || []), 'series', books =>
    books.map(b => `<a class="read-year-book" href="${bookPagePath(b.id)}">
      <img alt="${escapeHtml(coverAlt(b))}" loading="lazy" src="${escapeHtml(apiBookPath(b.id, 'cover-thumb'))}">
      <span>${escapeHtml(b.title)}${!b.series ? `<small class="muted">${escapeHtml(formatAuthorLabel(b.authors))}</small>` : ''}</span>
      ${b.series && b.seriesNo ? `<small class="muted">#${escapeHtml(String(b.seriesNo))}</small>` : ''}
    </a>`).join(''));
  return `
    <section class="year-hero">
      <p class="year-hero-kicker">${escapeHtml(title)}</p>
      <p class="year-hero-number">${formatLocaleInt(total)}</p>
      <p class="year-hero-caption">${escapeHtml(tp(allTime ? 'yearReview.booksAll' : 'yearReview.booksRead', { books: plural('book', total) }))}</p>
      ${goalLine ? `<p class="year-hero-goal">${escapeHtml(goalLine)}</p>` : ''}
      ${yearNav}
    </section>
    ${history}
    ${downloadHistory}
    <section class="read-year" aria-label="${escapeHtml(t('yearReview.mosaic'))}">${covers}</section>
    ${total > (review.covers || []).length ? `<p class="muted year-mosaic-more"><a href="/library/read">${escapeHtml(tp('yearReview.allRead', { n: formatLocaleInt(total) }))}</a></p>` : ''}
    ${barsHtml ? `<section class="year-panel">${barsHtml}</section>` : ''}
    ${facts ? `<section class="year-facts">${facts}</section>` : ''}
    ${tops ? `<section class="year-tops">${tops}</section>` : ''}`;
}

/** Profile → «Статистика»: the year review, the yearly goal (current year) and the collection tiles. */
export function renderProfile({ user, stats, indexStatus, userStats, review = null, csrfToken = '' }) {
  const count = (v) => formatLocaleInt(Math.max(0, Math.floor(Number(v) || 0)));
  const tiles = [
    { href: '/library/continue', label: t('nav.reading'), value: userStats.readingCount },
    { href: '/library/read', label: t('library.title.read'), value: userStats.readBooksCount },
    { href: '/library/want', label: t('nav.want'), value: userStats.wantCount },
    { href: '/library/rated', label: t('library.title.rated'), value: userStats.ratedCount },
    { href: '/favorites?view=books', label: t('favorites.books'), value: userStats.bookmarkCount },
    { href: '/favorites?view=authors', label: t('favorites.authors'), value: userStats.favoriteAuthorsCount },
    { href: '/favorites?view=series', label: t('favorites.series'), value: userStats.favoriteSeriesCount },
    { href: '/shelves', label: t('nav.shelves'), value: (Number(userStats.shelvesCount) || 0) + (Number(userStats.smartShelvesCount) || 0) },
    { href: '/library/bookmarks', label: t('profile.readerBookmarks'), value: userStats.readerBookmarksCount },
    { href: '/library/notes', label: t('profile.readerNotes'), value: userStats.readerAnnotationsCount }
  ];
  const tilesHtml = tiles.map((tile) => `
        <a class="profile-stat-tile" href="${tile.href}">
          <span class="profile-stat-value">${count(tile.value)}</span>
          <span class="profile-stat-label">${escapeHtml(tile.label)}</span>
        </a>`).join('');

  const rt = userStats?.readingTime;
  const formatDuration = (sec) => {
    const mins = Math.max(1, Math.round(Number(sec || 0) / 60));
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    if (h > 0 && m > 0) return tp('profile.readingTime.hm', { h, m });
    if (h > 0) return tp('profile.readingTime.h', { h });
    return tp('profile.readingTime.m', { m });
  };
  const readingTimeSection = rt && rt.totalSeconds >= 60 ? `
      <section class="profile-section profile-section-wide">
        <div class="profile-section-head"><h2>${escapeHtml(t('profile.readingTime.title'))}</h2></div>
        <div class="profile-stat-grid">
          <div class="profile-stat-tile">
            <span class="profile-stat-value">${escapeHtml(formatDuration(rt.totalSeconds))}</span>
            <span class="profile-stat-label">${escapeHtml(t('profile.readingTime.total'))}</span>
          </div>
          ${rt.weekSeconds >= 60 ? `<div class="profile-stat-tile">
            <span class="profile-stat-value">${escapeHtml(formatDuration(rt.weekSeconds))}</span>
            <span class="profile-stat-label">${escapeHtml(t('profile.readingTime.week'))}</span>
          </div>` : ''}
          <div class="profile-stat-tile">
            <span class="profile-stat-value">${count(rt.currentStreakDays || 0)}</span>
            <span class="profile-stat-label">${escapeHtml(t('profile.readingTime.streak'))}</span>
          </div>
          ${rt.longestStreakDays > 0 ? `<div class="profile-stat-tile">
            <span class="profile-stat-value">${count(rt.longestStreakDays)}</span>
            <span class="profile-stat-label">${escapeHtml(t('profile.readingTime.longestStreak'))}</span>
          </div>` : ''}
        </div>
      </section>` : '';

  const r = review || { year: new Date().getFullYear(), total: 0, covers: [], years: [] };
  const thisYear = new Date().getFullYear();
  /* the goal belongs to the current year: its form shows only there (progress is in the hero) */
  const goalForm = r.year === thisYear ? `
      <section class="profile-section profile-section-wide profile-goal">
        <form method="post" action="/profile/reading-goal" class="profile-goal-form">
          ${csrfHiddenField(csrfToken)}
          <input type="hidden" name="year" value="${thisYear}">
          <label>${escapeHtml(tp('profile.goal.title', { year: thisYear }))}
            <input type="number" name="goal" min="0" max="1000" step="1" value="${Number(r.goal) || ''}" placeholder="${escapeHtml(t('profile.goal.placeholder'))}">
          </label>
          <button type="submit" class="button">${escapeHtml(t('profile.save'))}</button>
        </form>
      </section>` : '';

  const content = `
    <div class="profile-shell">
    ${renderProfileIdentityHeader(user, userStats)}
    ${renderProfileNav('stats')}
    <div class="profile-activity profile-year-review">
      ${renderYearReviewBody(r)}
      ${goalForm}
      ${readingTimeSection}
      <section class="profile-section profile-section-wide">
        <div class="profile-section-head"><h2>${escapeHtml(t('profile.stats.collection'))}</h2></div>
        <div class="profile-stat-grid">${tilesHtml}
        </div>
      </section>
    </div>
    </div>
  `;
  return pageShell({ title: t('profile.title'), content, user, stats, indexStatus, breadcrumbs: [{ label: t('profile.title') }], currentPath: '/profile', csrfToken });
}

function renderProfileIdentityHeader(user, userStats) {
  const fmtDate = (d) => formatLocaleDateLong(d);
  const initials = String(user.username || '?').replace(/[^\p{L}\p{N}]/gu, '').slice(0, 2).toUpperCase() || '?';
  const roleLabel = user.role === 'admin' ? t('profile.admin') : t('profile.user');
  const memberSince = tp('profile.memberSince', { date: fmtDate(userStats.createdAt) });
  return `
    <header class="profile-identity">
      <span class="profile-avatar" aria-hidden="true">${escapeHtml(initials)}</span>
      <div class="profile-identity-info">
        <h1 class="profile-identity-name">${escapeHtml(user.username)}</h1>
        <div class="profile-identity-meta">
          <span class="profile-role-badge${user.role === 'admin' ? ' is-admin' : ''}">${escapeHtml(roleLabel)}</span>
          <span class="muted">${escapeHtml(memberSince)}</span>
        </div>
      </div>
    </header>`;
}

function renderProfileSettingsSubnav(active = 'account') {
  const section = active === 'view' ? 'view' : 'account';
  const tab = (key, label) => {
    const href = key === 'view' ? '/profile/settings?section=view' : '/profile/settings';
    const isActive = section === key;
    return `<a class="button profile-settings-tab${isActive ? ' is-active' : ''}" href="${escapeHtml(href)}"${isActive ? ' aria-current="page"' : ''}>${escapeHtml(label)}</a>`;
  };
  return `
    <nav class="profile-settings-tabs" aria-label="${escapeHtml(t('profile.settingsTabsAria'))}">
      ${tab('account', t('profile.settingsTab.account'))}
      ${tab('view', t('profile.settingsTab.view'))}
    </nav>`;
}

/** Drag handle of a `[data-sortable]` list (app.js `initSortableLists`; ↑↓ keys move the row too). */
export function renderSortHandle(label) {
  const title = `${label}: ${t('sort.handle')}`;
  return `<span class="sort-handle" data-sort-handle role="button" tabindex="0" aria-label="${escapeHtml(title)}" title="${escapeHtml(t('sort.handle'))}"><svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><circle cx="9" cy="6" r="1.6"/><circle cx="15" cy="6" r="1.6"/><circle cx="9" cy="12" r="1.6"/><circle cx="15" cy="12" r="1.6"/><circle cx="9" cy="18" r="1.6"/><circle cx="15" cy="18" r="1.6"/></svg></span>`;
}

/** Profile → view «Главная страница»: show / hide and drag (▲▼ without JS) per web home block (app-only `recent` kept as is). */
function renderHomeLayoutForm(layout, csrfToken) {
  const ids = layout.order.filter((id) => WEB_HOME_SECTION_IDS.includes(id));
  const rows = ids.map((id, i) => `
    <li class="home-layout-row" data-sort-key="${escapeHtml(id)}">
      ${renderSortHandle(t(`profile.homeLayout.section.${id}`))}
      <label class="admin-checkbox-label">
        <input type="checkbox" name="show" value="${escapeHtml(id)}"${isHomeSectionVisible(layout, id) ? ' checked' : ''}>
        ${escapeHtml(t(`profile.homeLayout.section.${id}`))}
      </label>
      <span class="home-layout-move">
        <button type="submit" name="move" value="${escapeHtml(id)}:up" class="button-secondary" aria-label="${escapeHtml(`${t(`profile.homeLayout.section.${id}`)}: ${t('profile.homeLayout.up')}`)}"${i === 0 ? ' disabled' : ''}>▲</button>
        <button type="submit" name="move" value="${escapeHtml(id)}:down" class="button-secondary" aria-label="${escapeHtml(`${t(`profile.homeLayout.section.${id}`)}: ${t('profile.homeLayout.down')}`)}"${i === ids.length - 1 ? ' disabled' : ''}>▼</button>
      </span>
    </li>`).join('');
  return `
      <div class="table-row table-row-stack profile-form-row" id="home-layout">
        <div>
          <strong>${escapeHtml(t('profile.homeLayout'))}</strong>
          <p class="muted" style="margin:4px 0 8px;font-size:12px;">${escapeHtml(t('profile.homeLayout.hint'))}</p>
          <form method="post" action="/profile/home-layout" class="vertical-form">
            ${csrfHiddenField(csrfToken)}
            <ul class="home-layout-list" data-sortable data-sort-url="/profile/home-layout">${rows}</ul>
            <div class="actions">
              <button type="submit" class="button-primary">${escapeHtml(t('profile.save'))}</button>
              <button type="submit" name="reset" value="1" class="button-secondary">${escapeHtml(t('profile.homeLayout.reset'))}</button>
            </div>
          </form>
        </div>
      </div>`;
}

export function renderPasswordForm(hasLocalPassword, csrfToken, relaxedPasswordRules = false) {
  const hintKey = hasLocalPassword
    ? (relaxedPasswordRules ? 'profile.passwordRulesRelaxed' : 'profile.passwordRules')
    : 'profile.setPasswordHint';
  return `
  <div class="muted" style="margin:4px 0 8px;font-size:12px;">${escapeHtml(t(hintKey))}</div>
  <form method="post" action="/profile/password" class="vertical-form">
    ${csrfHiddenField(csrfToken)}
    ${hasLocalPassword
      ? `<div><input type="password" name="currentPassword" placeholder="${escapeHtml(t('profile.currentPassword'))}" autocomplete="current-password" required></div>`
      : ''}
    <div><input type="password" name="newPassword" placeholder="${escapeHtml(t('profile.newPassword'))}" autocomplete="new-password" required></div>
    <div><input type="password" name="confirmPassword" placeholder="${escapeHtml(t('profile.confirmPassword'))}" autocomplete="new-password" required></div>
    <div class="actions"><button type="submit" class="button-primary">${escapeHtml(hasLocalPassword ? t('profile.changeBtn') : t('profile.setPasswordBtn'))}</button></div>
  </form>
  `;
}

export function renderEreaderForm(ereaderEmailAllowed, ereaderEmail, csrfToken) {
  return `
  ${ereaderEmailAllowed
    ? `<form method="post" action="/profile/email" class="vertical-form" style="margin-top:8px;">
         ${csrfHiddenField(csrfToken)}
         <div><input type="email" name="ereaderEmail" value="${escapeHtml(ereaderEmail)}" placeholder="kindle@kindle.com"></div>
         <div class="actions"><button type="submit" class="button-primary">${escapeHtml(t('profile.save'))}</button></div>
       </form>`
    : `<p class="muted" style="margin:4px 0 0;font-size:12px;">${escapeHtml(t('profile.ereaderEmail.accessDenied'))}</p>`}
  `;
}

export function renderKosyncForm(user, kosyncUrl, kosyncHasPassword, csrfToken) {
  return `
  <p class="muted" style="margin:4px 0 8px;font-size:12px;">${escapeHtml(t('profile.kosync.hint'))}</p>
  <p style="margin:0 0 4px;">${escapeHtml(t('profile.kosync.url'))}: <code>${escapeHtml(kosyncUrl)}</code></p>
  <p style="margin:0 0 8px;">${escapeHtml(t('profile.kosync.username'))}: <code>${escapeHtml(user.username)}</code> · <span class="muted">${escapeHtml(t(kosyncHasPassword ? 'profile.kosync.status.on' : 'profile.kosync.status.off'))}</span></p>
  <div class="actions">
    <form method="post" action="/profile/kosync-password" class="admin-inline-form">
      ${csrfHiddenField(csrfToken)}
      <button type="submit" class="button-primary">${escapeHtml(t(kosyncHasPassword ? 'profile.kosync.reset' : 'profile.kosync.create'))}</button>
    </form>
    ${kosyncHasPassword
      ? `<form method="post" action="/profile/kosync-password/revoke" class="admin-inline-form" data-confirm="${escapeHtml(t('profile.kosync.revokeConfirm'))}">
           ${csrfHiddenField(csrfToken)}
           <button type="submit" class="button-danger">${escapeHtml(t('profile.kosync.revoke'))}</button>
         </form>`
      : ''}
  </div>
  `;
}

export function renderProfileSettings({
  user, stats, indexStatus, userStats,
  ereaderEmail = '', accountEmail = '', telegramId = '', telegramLinkedAt = '',
  telegramBotAvailable = false, telegramBotAllowed = true, ereaderEmailAllowed = true,
  flash = '', csrfToken = '', hasLocalPassword = true, relaxedPasswordRules = false,
  homeView = 'grid', catalogView = 'grid',
  contentLangOptions = [], contentLangs = [],
  kosyncUrl = '', kosyncHasPassword = false,
  hideRead = false, downloadFormat = '', downloadFormatOptions = [], telegramDigest = false,
  homeLayout = null,
  section = 'account'
} = {}) {
  const fmtDate = (d) => formatLocaleDateLong(d);
  const activeSection = section === 'view' ? 'view' : 'account';
  const currentPath = activeSection === 'view' ? '/profile/settings?section=view' : '/profile/settings';

  const accountPanel = `
    <div class="table-list profile-tab-panel">
      <div class="table-row table-row-stack profile-form-row">
        <div>
          ${renderAppPairWidget()}
        </div>
      </div>
      <div class="table-row table-row-stack profile-form-row">
        <div>
          <strong>${escapeHtml(t('profile.telegram.title'))}</strong>
          <p class="muted" style="margin:4px 0 8px;font-size:12px;">${escapeHtml(t('profile.telegram.hint'))}</p>
          ${telegramId
            ? `<p style="margin:0 0 8px;">${escapeHtml(t('profile.telegram.linked'))} · ID <code>${escapeHtml(telegramId)}</code>${telegramLinkedAt ? `<span class="muted"> · ${escapeHtml(fmtDate(telegramLinkedAt))}</span>` : ''}</p>
               ${telegramBotAllowed
                 ? `<form method="post" action="/profile/telegram/digest" class="vertical-form profile-digest-form">
                      ${csrfHiddenField(csrfToken)}
                      <input type="hidden" name="digest" value="0">
                      <label class="admin-checkbox-label"><input type="checkbox" name="digest" value="1"${telegramDigest ? ' checked' : ''}> ${escapeHtml(t('profile.telegram.digest'))}</label>
                      <p class="muted" style="margin:2px 0 8px;font-size:12px;">${escapeHtml(t('profile.telegram.digestHint'))}</p>
                      <div class="actions"><button type="submit" class="button">${escapeHtml(t('profile.save'))}</button></div>
                    </form>
                    <form method="post" action="/profile/telegram/unlink" class="admin-inline-form" data-confirm="${escapeHtml(t('profile.telegram.unlinkConfirm'))}">
                      ${csrfHiddenField(csrfToken)}
                      <button type="submit" class="button-danger">${escapeHtml(t('profile.telegram.unlink'))}</button>
                    </form>`
                 : `<p class="muted" style="margin:0;">${escapeHtml(t('profile.telegram.accessDenied'))}</p>`}`
            : !telegramBotAllowed
              ? `<p class="muted" style="margin:0;">${escapeHtml(t('profile.telegram.accessDenied'))}</p>`
              : telegramBotAvailable
                ? `<a class="button" href="/profile/telegram/link">${escapeHtml(t('profile.telegram.link'))}</a>`
                : `<p class="muted" style="margin:0;">${escapeHtml(t('profile.telegram.botUnavailable'))}</p>`}
        </div>
      </div>
      <div class="table-row table-row-stack profile-form-row">
        <div>
          <strong>${escapeHtml(t('import.reading.title'))}</strong>
          <p class="muted" style="margin:4px 0 8px;font-size:12px;">${escapeHtml(t('import.reading.hint'))}</p>
          <form class="vertical-form" data-reading-import>
            <div><input type="file" name="csv" accept=".csv,text/csv,text/plain" aria-label="${escapeHtml(t('import.reading.title'))}" required></div>
            <div class="actions"><button type="submit" class="button-primary">${escapeHtml(t('import.reading.button'))}</button></div>
            <div class="import-report muted" data-reading-import-report hidden></div>
          </form>
        </div>
      </div>
      <div class="table-row table-row-stack profile-form-row">
        <div>
          <strong>${escapeHtml(t('profile.accountEmail'))}</strong>
          <p class="muted" style="margin:4px 0 8px;font-size:12px;">${escapeHtml(t('profile.accountEmail.hint'))}</p>
          <form method="post" action="/profile/account-email" class="vertical-form">
            ${csrfHiddenField(csrfToken)}
            <div><input type="email" name="accountEmail" value="${escapeHtml(accountEmail)}" placeholder="name@example.com" autocomplete="email"></div>
            <div class="actions"><button type="submit" class="button-primary">${escapeHtml(t('profile.save'))}</button></div>
          </form>
        </div>
      </div>
      <div class="table-row table-row-stack profile-form-row">
        <div>
          <strong>${escapeHtml(t('profile.kosync.title'))}</strong>
          ${renderKosyncForm(user, kosyncUrl, kosyncHasPassword, csrfToken)}
        </div>
      </div>
      <div class="table-row table-row-stack profile-form-row">
        <div>
          <strong>${escapeHtml(t('profile.ereaderEmail'))}</strong>
          ${renderEreaderForm(ereaderEmailAllowed, ereaderEmail, csrfToken)}
        </div>
      </div>
      <div class="table-row table-row-stack profile-form-row">
        <div>
          <strong>${escapeHtml(hasLocalPassword ? t('profile.changePassword') : t('profile.setPassword'))}</strong>
          ${renderPasswordForm(hasLocalPassword, csrfToken, relaxedPasswordRules)}
        </div>
      </div>
    </div>`;

  const viewPanel = `
    <div class="table-list profile-tab-panel">
      <div class="table-row table-row-stack profile-form-row">
        <div>
          <strong>${escapeHtml(t('profile.viewPrefs'))}</strong>
          <p class="muted" style="margin:4px 0 8px;font-size:12px;">${escapeHtml(t('profile.viewPrefs.hint'))}</p>
          <form method="post" action="/profile/view" class="vertical-form">
            ${csrfHiddenField(csrfToken)}
            <div class="profile-view-prefs">
              <label class="profile-view-pref">
                <span>${escapeHtml(t('profile.viewPrefs.home'))}</span>
                <select name="homeView" aria-label="${escapeHtml(t('profile.viewPrefs.home'))}">
                  <option value="grid"${homeView !== 'list' ? ' selected' : ''}>${escapeHtml(t('browse.viewGrid'))}</option>
                  <option value="list"${homeView === 'list' ? ' selected' : ''}>${escapeHtml(t('browse.viewList'))}</option>
                </select>
              </label>
              <label class="profile-view-pref">
                <span>${escapeHtml(t('profile.viewPrefs.catalog'))}</span>
                <select name="catalogView" aria-label="${escapeHtml(t('profile.viewPrefs.catalog'))}">
                  <option value="grid"${catalogView !== 'list' ? ' selected' : ''}>${escapeHtml(t('browse.viewGrid'))}</option>
                  <option value="list"${catalogView === 'list' ? ' selected' : ''}>${escapeHtml(t('browse.viewList'))}</option>
                </select>
              </label>
              <label class="profile-view-pref">
                <span>${escapeHtml(t('profile.downloadFormat'))}</span>
                <select name="downloadFormat" aria-label="${escapeHtml(t('profile.downloadFormat'))}">
                  <option value=""${downloadFormat ? '' : ' selected'}>${escapeHtml(t('profile.downloadFormat.ask'))}</option>
                  ${downloadFormatOptions.map(([code, label]) => `<option value="${escapeHtml(code)}"${downloadFormat === code ? ' selected' : ''}>${escapeHtml(label)}</option>`).join('')}
                </select>
              </label>
            </div>
            <label class="admin-checkbox-label" style="margin-top:8px;">
              <input type="hidden" name="hideRead" value="0">
              <input type="checkbox" name="hideRead" value="1"${hideRead ? ' checked' : ''}> ${escapeHtml(t('browse.hideRead'))}
            </label>
            <p class="muted" style="margin:2px 0 0;font-size:12px;">${escapeHtml(t('profile.downloadFormat.hint'))} ${escapeHtml(t('profile.hideRead.hint'))}</p>
            <div class="actions"><button type="submit" class="button-primary">${escapeHtml(t('profile.save'))}</button></div>
          </form>
        </div>
      </div>
      ${renderHomeLayoutForm(homeLayout || normalizeHomeLayout(''), csrfToken)}
      <div class="table-row table-row-stack profile-form-row">
        <div>
          <strong>${escapeHtml(t('profile.contentLangs'))}</strong>
          <p class="muted" style="margin:4px 0 8px;font-size:12px;">${escapeHtml(t('profile.contentLangs.hint'))}</p>
          ${contentLangOptions.length
            ? `<form method="post" action="/profile/content-langs" class="vertical-form">
                ${csrfHiddenField(csrfToken)}
                <div class="profile-lang-prefs">
                  ${contentLangOptions.map((code) => `<label class="profile-lang-pref"><input type="checkbox" name="contentLangs" value="${escapeHtml(code)}"${contentLangs.includes(code) ? ' checked' : ''}> ${escapeHtml(code.toUpperCase())}</label>`).join('')}
                </div>
                <div class="actions"><button type="submit" class="button-primary">${escapeHtml(t('profile.save'))}</button></div>
              </form>`
            : `<p class="muted" style="margin:0;">${escapeHtml(t('profile.contentLangs.empty'))}</p>`}
        </div>
      </div>
    </div>`;

  const content = `
    ${flash ? renderAlert('success', flash) : ''}
    <div class="profile-shell">
    ${renderProfileIdentityHeader(user, userStats)}
    ${renderProfileNav('settings')}
    ${renderProfileSettingsSubnav(activeSection)}
    ${activeSection === 'view' ? viewPanel : accountPanel}
    </div>
  `;
  return pageShell({ title: t('profile.tabSettings'), content, user, stats, indexStatus, breadcrumbs: [{ label: t('profile.tabSettings') }], currentPath, csrfToken });
}
