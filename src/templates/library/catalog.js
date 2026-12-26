/**
 * Catalog, search overview, and library view templates.
 */
import {
  escapeHtml, csrfHiddenField, pageShell,
  renderBookGrid, renderEntityGrid,
  renderPagination, renderSortControl, renderEmptyState,
  renderBatchDownloadToolbar, renderSkeletonGrid, renderBookFlibustaList,
  canDownloadInUi, READ_CHECK_SVG,
  t, tp, getLocale, plural, countLabel, formatLocaleInt,
  formatGenreLabel, localizeGenreLabel
} from '../shared.js';
import { renderReadGroups } from './read-groups.js';
import { getUserHideRead } from '../../db.js';
import { cspNonceAttr } from '../../middleware/security-headers.js';

/** «Скрыть прочитанное»: account switch (also the Android filter sheet), toggled via POST /api/preferences. */
export function renderHideReadToggle(user) {
  if (!user?.username) return '';
  const on = getUserHideRead(user.username);
  const label = on ? t('browse.showRead') : t('browse.hideRead');
  const icon = on
    ? '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8s-2.4 4.5-6.5 4.5S1.5 8 1.5 8z"/><path d="M2.5 2.5l11 11"/></svg>'
    : '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8s-2.4 4.5-6.5 4.5S1.5 8 1.5 8z"/><circle cx="8" cy="8" r="2"/></svg>';
  return `<button type="button" class="button view-toggle hide-read-toggle${on ? ' is-active' : ''}" data-hide-read-toggle="${on ? '1' : '0'}" aria-pressed="${on ? 'true' : 'false'}" title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}">${icon}</button>`;
}

function buildCatalogQueryParams({
  query = '', field = '', sort = 'title', order = '', genres = [], letter = '',
  lang = '', format = '', year = 0, minRate = 0, hasSeries = null, genreMode = 'or', view = ''
} = {}) {
  const p = new URLSearchParams();
  if (field) p.set('field', field);
  if (sort) p.set('sort', sort);
  if (order) p.set('order', order);
  if (query) p.set('q', query);
  if (letter) p.set('letter', letter);
  if (lang) p.set('lang', lang);
  if (format) p.set('format', format);
  if (year) p.set('year', String(year));
  if (minRate >= 1) p.set('minRate', String(minRate));
  if (hasSeries === 0 || hasSeries === 1) p.set('hasSeries', String(hasSeries));
  if (genreMode === 'and') p.set('genreMode', 'and');
  if (view === 'list' || view === 'grid') p.set('view', view);
  for (const g of genres) {
    if (g) p.append('genre', g);
  }
  return p;
}

function catalogChipHref(baseParams, removeKey, removeValue = null, action = '/catalog') {
  const p = new URLSearchParams(baseParams.toString());
  if (removeKey === 'genre' && removeValue != null) {
    const kept = p.getAll('genre').filter((g) => g !== removeValue);
    p.delete('genre');
    for (const g of kept) p.append('genre', g);
  } else {
    p.delete(removeKey);
  }
  p.delete('page');
  const qs = p.toString();
  return qs ? `${action}?${qs}` : action;
}

export function renderViewToggle({ href, isListView, formAction = '', csrfToken = '', returnTo = '' }) {
  const gridIcon = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="2" y="2" width="5" height="5" rx="1"/><rect x="9" y="2" width="5" height="5" rx="1"/><rect x="2" y="9" width="5" height="5" rx="1"/><rect x="9" y="9" width="5" height="5" rx="1"/></svg>';
  const listIcon = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M2.5 4h11M2.5 8h11M2.5 12h11"/></svg>';
  const label = isListView ? t('browse.viewGrid') : t('browse.viewList');
  const icon = isListView ? gridIcon : listIcon;
  if (formAction) {
    const next = isListView ? 'grid' : 'list';
    const back = returnTo ? `<input type="hidden" name="next" value="${escapeHtml(returnTo)}">` : '';
    return `<form class="home-view-toggle" method="post" action="${escapeHtml(formAction)}">${csrfHiddenField(csrfToken)}${back}<input type="hidden" name="view" value="${next}"><button type="submit" class="button view-toggle" title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}">${icon}</button></form>`;
  }
  return `<a class="button view-toggle" href="${escapeHtml(href)}" title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}">${icon}</a>`;
}

function renderCatalogSearchHints(searchHints, query = '') {
  const hints = searchHints && typeof searchHints === 'object' ? searchHints : null;
  if (!hints) return '';
  const modes = Array.isArray(hints.alternateModes) ? hints.alternateModes : [];
  const typos = Array.isArray(hints.didYouMean) ? hints.didYouMean : [];
  const tipKey = hints.tip === 'try_authors'
    ? 'catalog.searchTipTryAuthors'
    : hints.tip === 'try_series'
      ? 'catalog.searchTipTrySeries'
      : hints.tip === 'try_books'
        ? 'catalog.searchTipTryBooks'
        : '';
  if (!modes.length && !typos.length && !tipKey) return '';

  const fieldLabels = {
    books: t('search.books'),
    authors: t('search.authors'),
    series: t('search.series')
  };

  const modeBlocks = modes.map((mode) => {
    const field = mode.field === 'authors' || mode.field === 'series' ? mode.field : 'books';
    const href = `/catalog?${new URLSearchParams({ q: query, field }).toString()}`;
    const label = fieldLabels[field] || field;
    const total = Math.max(0, Math.floor(Number(mode.total) || 0));
    const samples = (Array.isArray(mode.samples) ? mode.samples : [])
      .slice(0, 3)
      .map((s) => escapeHtml(s.displayName || s.title || s.name || ''))
      .filter(Boolean)
      .join(', ');
    const samplePart = samples ? ` — ${samples}` : '';
    return `<li><a href="${escapeHtml(href)}">${escapeHtml(label)}</a> <span class="muted">(${formatLocaleInt(total)})${samplePart}</span></li>`;
  }).join('');

  const typoLinks = typos.map((row) => {
    const field = row.type === 'series' ? 'series' : row.type === 'author' ? 'authors' : 'books';
    const q = String(row.query || row.label || '').trim();
    if (!q) return '';
    const href = `/catalog?${new URLSearchParams({ q, field }).toString()}`;
    return `<a href="${escapeHtml(href)}">${escapeHtml(row.label || q)}</a>`;
  }).filter(Boolean).join(', ');

  return `
    <div class="catalog-search-hints" data-catalog-search-hints>
      ${tipKey ? `
        <div class="catalog-search-hints-block">
          <strong>${escapeHtml(t(tipKey))}</strong>
        </div>` : ''}
      ${modeBlocks ? `
        <div class="catalog-search-hints-block">
          <strong>${escapeHtml(t('catalog.searchHintsTitle'))}</strong>
          <ul class="catalog-search-hints-list">${modeBlocks}</ul>
        </div>` : ''}
      ${typoLinks ? `
        <div class="catalog-search-hints-block">
          <strong>${escapeHtml(t('catalog.didYouMean'))}</strong>
          <div class="catalog-search-hints-typos">${typoLinks}</div>
        </div>` : ''}
    </div>`;
}

/* One collator instead of localeCompare(…, options) per comparison (same order, far cheaper). */
const GENRE_COLLATOR = new Intl.Collator('ru', { sensitivity: 'base' });
const GENRE_COLLATOR_EN = new Intl.Collator('en', { sensitivity: 'base' });

function sortGenreOptionsAlpha(options = []) {
  const collator = getLocale() === 'en' ? GENRE_COLLATOR_EN : GENRE_COLLATOR;
  return [...(Array.isArray(options) ? options : [])].sort((a, b) => {
    const la = localizeGenreLabel(a?.name, a?.displayName).trim();
    const lb = localizeGenreLabel(b?.name, b?.displayName).trim();
    return collator.compare(la, lb);
  });
}

/*
 * The genre option list (hundreds of labels) is identical for every catalog page that
 * reuses the same cached genreOptions array, so its HTML is memoized per array
 * (WeakMap: dropped with the cached array) and per locale / form / selected genres.
 */
const _genreChecksHtmlMemo = new WeakMap();
const GENRE_CHECKS_MEMO_MAX = 32;

function memoGenreChecksHtml(genreOptions, key, build) {
  if (!Array.isArray(genreOptions) || !genreOptions.length) return build();
  let perArray = _genreChecksHtmlMemo.get(genreOptions);
  if (!perArray) {
    perArray = new Map();
    _genreChecksHtmlMemo.set(genreOptions, perArray);
  }
  let html = perArray.get(key);
  if (html === undefined) {
    html = build();
    if (perArray.size >= GENRE_CHECKS_MEMO_MAX) perArray.delete(perArray.keys().next().value);
    perArray.set(key, html);
  }
  return html;
}

function renderCatalogFilterPanel({
  query, field, sort, order, genres = [], letter, lang, format, year, minRate = 0,
  hasSeries = null, genreMode = 'or', langs = [], formats = [], genreOptions = [], genreOptionsLazy = false,
  view = '',
  action = '/catalog',
  formId = 'catalog-filters',
  showLang = true,
  showGenreMode = true,
  smartShelfCsrf = null
}) {
  const selected = new Set(genres);
  const baseParams = buildCatalogQueryParams({
    query, field, sort, order, genres, letter, lang, format, year, minRate, hasSeries, genreMode, view
  });
  const chipHref = (key, value) => catalogChipHref(baseParams, key, value, action);
  const chips = [];
  for (const g of genres) {
    chips.push(`<a class="catalog-filter-chip" href="${escapeHtml(chipHref('genre', g))}"><span>${escapeHtml(tp('catalog.filter.genre', { value: formatGenreLabel(g) }))}</span><span aria-hidden="true">×</span></a>`);
  }
  if (showLang && lang) chips.push(`<a class="catalog-filter-chip" href="${escapeHtml(chipHref('lang'))}"><span>${escapeHtml(tp('catalog.filter.lang', { value: lang.toUpperCase() }))}</span><span aria-hidden="true">×</span></a>`);
  if (format) chips.push(`<a class="catalog-filter-chip" href="${escapeHtml(chipHref('format'))}"><span>${escapeHtml(tp('catalog.filter.format', { value: format.toUpperCase() }))}</span><span aria-hidden="true">×</span></a>`);
  if (year) chips.push(`<a class="catalog-filter-chip" href="${escapeHtml(chipHref('year'))}"><span>${escapeHtml(tp('catalog.filter.year', { value: String(year) }))}</span><span aria-hidden="true">×</span></a>`);
  if (minRate >= 1) chips.push(`<a class="catalog-filter-chip" href="${escapeHtml(chipHref('minRate'))}"><span>${escapeHtml(tp('catalog.filter.minRate', { value: String(minRate) }))}</span><span aria-hidden="true">×</span></a>`);
  if (hasSeries === 1) chips.push(`<a class="catalog-filter-chip" href="${escapeHtml(chipHref('hasSeries'))}"><span>${escapeHtml(t('catalog.filter.hasSeries'))}</span><span aria-hidden="true">×</span></a>`);
  if (hasSeries === 0) chips.push(`<a class="catalog-filter-chip" href="${escapeHtml(chipHref('hasSeries'))}"><span>${escapeHtml(t('catalog.filter.noSeries'))}</span><span aria-hidden="true">×</span></a>`);

  const selectedGenreChecks = genres.map((name) => {
    const label = formatGenreLabel(name);
    const search = `${name} ${label}`.toLowerCase();
    return `<label class="catalog-genre-option" data-genre-search="${escapeHtml(search)}"><input type="checkbox" name="genre" value="${escapeHtml(name)}" form="${escapeHtml(formId)}" checked><span class="catalog-genre-label">${escapeHtml(label)}</span></label>`;
  }).join('');
  const genreChecksKey = `${getLocale()}|${formId}|${[...selected].sort().join(',')}`;
  const genreChecks = memoGenreChecksHtml(genreOptions, genreChecksKey, () => sortGenreOptionsAlpha(genreOptions).map((g) => {
    const name = g.name || '';
    if (selected.has(name)) return '';
    const label = localizeGenreLabel(name, g.displayName);
    const count = Number.isFinite(Number(g.bookCount)) ? Math.max(0, Math.floor(Number(g.bookCount))) : null;
    const search = `${name} ${label}`.toLowerCase();
    const countHtml = count != null
      ? `<span class="catalog-genre-count muted">${escapeHtml(String(count))}</span>`
      : '';
    return `<label class="catalog-genre-option" data-genre-search="${escapeHtml(search)}"><input type="checkbox" name="genre" value="${escapeHtml(name)}" form="${escapeHtml(formId)}"><span class="catalog-genre-label">${escapeHtml(label)}</span>${countHtml}</label>`;
  }).join(''));
  const lazyAttrs = genreOptionsLazy
    ? ` data-catalog-genres-lazy="1" data-genres-q="${escapeHtml(query || '')}" data-genres-lang="${escapeHtml(lang || '')}" data-genres-format="${escapeHtml(format || '')}" data-genres-year="${escapeHtml(year ? String(year) : '')}" data-genres-min-rate="${escapeHtml(minRate >= 1 ? String(minRate) : '')}" data-genres-has-series="${escapeHtml(hasSeries === 0 || hasSeries === 1 ? String(hasSeries) : '')}"`
    : '';
  const genreListHtml = genreOptionsLazy
    ? `${selectedGenreChecks}<span class="muted catalog-genres-loading" data-catalog-genres-loading>${escapeHtml(t('catalog.filtersGenresLoading'))}</span>`
    : (selectedGenreChecks + genreChecks) || `<span class="muted">${escapeHtml(t('browse.empty'))}</span>`;

  const hasActive = chips.length > 0;
  const resetParams = buildCatalogQueryParams({ query, field, sort, order, letter, view });
  const resetQs = resetParams.toString();
  const resetHref = resetQs ? `${action}?${resetQs}` : action;
  const summaryCount = hasActive ? ` (${chips.length})` : '';
  const filterFormId = formId;
  const smartSaveHtml = smartShelfCsrf !== null && (hasActive || String(query || '').trim())
    ? `<details class="catalog-smart-save">
      <summary class="button">${escapeHtml(t('smartShelves.save'))}</summary>
      <form method="post" action="/shelves/smart" class="shelf-create-form">
        ${csrfHiddenField(smartShelfCsrf)}
        <input type="hidden" name="query" value="${escapeHtml(buildCatalogQueryParams({ query, sort, order, genres, lang, format, year, minRate, hasSeries, genreMode }).toString())}">
        <input type="text" name="name" maxlength="100" placeholder="${escapeHtml(t('smartShelves.namePlaceholder'))}" required>
        <button type="submit" class="button-primary">${escapeHtml(t('smartShelves.saveBtn'))}</button>
      </form>
    </details>`
    : '';
  return `
    <form id="${filterFormId}" class="catalog-filter-panel" method="get" action="${escapeHtml(action)}" data-catalog-filters${lazyAttrs}>
      ${query ? `<input type="hidden" name="q" value="${escapeHtml(query)}">` : ''}
      ${field ? `<input type="hidden" name="field" value="${escapeHtml(field)}">` : ''}
      <input type="hidden" name="sort" value="${escapeHtml(sort || 'title')}">
      ${order ? `<input type="hidden" name="order" value="${escapeHtml(order)}">` : ''}
      ${letter ? `<input type="hidden" name="letter" value="${escapeHtml(letter)}">` : ''}
      ${(view === 'list' || view === 'grid') ? `<input type="hidden" name="view" value="${escapeHtml(view)}">` : ''}
      <div class="catalog-filter-bar">
        <details class="catalog-filter-shell">
          <summary class="button catalog-filter-summary" title="${escapeHtml(t('catalog.filtersTitle'))}">
            <svg class="catalog-filter-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M3 4h18l-7 9v7l-4-2v-5z"/></svg>
            <span class="catalog-filter-summary-label">${escapeHtml(t('catalog.filtersTitle'))}${escapeHtml(summaryCount)}</span>
          </summary>
        </details>
        ${hasActive ? `<div class="catalog-filter-active"><div class="catalog-filter-chips" aria-label="${escapeHtml(t('catalog.filtersActive'))}">${chips.join('')}</div><a class="catalog-filter-reset" href="${escapeHtml(resetHref)}">${escapeHtml(t('catalog.filtersReset'))}</a></div>` : ''}
      </div>
    </form>
    <div class="catalog-filter-body">
      <details class="catalog-filter-details"${genres.length ? ' open' : ''}>
        <summary>${escapeHtml(t('catalog.filtersGenres'))}${genres.length ? ` (${genres.length})` : ''}</summary>
        <div class="catalog-genre-panel">
          <div class="catalog-genre-search-row">
            <input type="search" class="catalog-genre-search" data-catalog-genre-search placeholder="${escapeHtml(t('catalog.filtersGenreSearch'))}" aria-label="${escapeHtml(t('catalog.filtersGenreSearchAria'))}" autocomplete="off">
            ${showGenreMode ? `<select class="catalog-genre-mode" name="genreMode" form="${filterFormId}" aria-label="${escapeHtml(t('catalog.filtersGenreMode'))}" title="${escapeHtml(t('catalog.filtersGenreMode'))}" data-auto-submit="1">
              <option value=""${genreMode === 'and' ? '' : ' selected'}>${escapeHtml(t('catalog.filtersGenreModeAny'))}</option>
              <option value="and"${genreMode === 'and' ? ' selected' : ''}>${escapeHtml(t('catalog.filtersGenreModeAll'))}</option>
            </select>` : ''}
          </div>
          <div class="catalog-genre-list" role="group" aria-label="${escapeHtml(t('catalog.filtersGenres'))}">${genreListHtml}</div>
        </div>
      </details>
      <div class="catalog-filter-row catalog-filter-row-inline">
        ${showLang ? `<label class="catalog-filter-field">
          <span class="muted">${escapeHtml(t('catalog.filtersLang'))}</span>
          <select name="lang" form="${filterFormId}" data-auto-submit="1">
            <option value="">${escapeHtml(t('catalog.allLanguages'))}</option>
            ${langs.map((l) => `<option value="${escapeHtml(l)}"${l === lang ? ' selected' : ''}>${escapeHtml(l.toUpperCase())}</option>`).join('')}
          </select>
        </label>` : ''}
        <label class="catalog-filter-field">
          <span class="muted">${escapeHtml(t('catalog.filtersFormat'))}</span>
          <select name="format" form="${filterFormId}" data-auto-submit="1">
            <option value="">${escapeHtml(t('catalog.allFormats'))}</option>
            ${formats.map((f) => `<option value="${escapeHtml(f)}"${f === format ? ' selected' : ''}>${escapeHtml(f.toUpperCase())}</option>`).join('')}
          </select>
        </label>
        <label class="catalog-filter-field catalog-filter-field-narrow">
          <span class="muted">${escapeHtml(t('catalog.year'))}</span>
          <input type="number" name="year" form="${filterFormId}" min="1800" max="2100" placeholder="${escapeHtml(t('catalog.year'))}" value="${year || ''}" data-auto-submit="1">
        </label>
        <label class="catalog-filter-field catalog-filter-field-narrow">
          <span class="muted">${escapeHtml(t('catalog.filtersMinRate'))}</span>
          <select name="minRate" form="${filterFormId}" data-auto-submit="1">
            <option value="">${escapeHtml(t('catalog.filtersAnyRate'))}</option>
            ${[1, 2, 3, 4, 5].map((n) => `<option value="${n}"${minRate === n ? ' selected' : ''}>${n}+</option>`).join('')}
          </select>
        </label>
        <label class="catalog-filter-field catalog-filter-field-narrow">
          <span class="muted">${escapeHtml(t('catalog.filtersSeries'))}</span>
          <select name="hasSeries" form="${filterFormId}" data-auto-submit="1">
            <option value="">${escapeHtml(t('catalog.filtersSeriesAny'))}</option>
            <option value="1"${hasSeries === 1 ? ' selected' : ''}>${escapeHtml(t('catalog.filtersSeriesYes'))}</option>
            <option value="0"${hasSeries === 0 ? ' selected' : ''}>${escapeHtml(t('catalog.filtersSeriesNo'))}</option>
          </select>
        </label>
        <div class="catalog-filter-actions">
          <button type="submit" class="button button-primary" form="${filterFormId}">${escapeHtml(t('catalog.filtersApply'))}</button>
        </div>
      </div>
      ${smartSaveHtml}
    </div>`;
}

export function renderSearchOverview({
  overview,
  query = '',
  user = null,
  stats = null,
  indexStatus = null,
  csrfToken = '',
  readBookIds = null
} = {}) {
  const q = String(query || overview?.query || '').trim();
  const preferred = ['books', 'authors', 'series'].includes(overview?.preferredField)
    ? overview.preferredField
    : null;
  let rows = [
    { field: 'books', label: t('search.books'), total: overview?.books?.total || 0, capped: Boolean(overview?.books?.capped) },
    { field: 'authors', label: t('search.authors'), total: overview?.authors?.total || 0, capped: false },
    { field: 'series', label: t('search.series'), total: overview?.series?.total || 0, capped: false }
  ];
  if (preferred) {
    rows = [...rows.filter((r) => r.field === preferred), ...rows.filter((r) => r.field !== preferred)];
  }
  const anyHits = rows.some((row) => row.total > 0);
  const list = rows.map((row) => {
    const href = `/catalog?${new URLSearchParams({ q, field: row.field }).toString()}`;
    const count = formatLocaleInt(row.total);
    const countLabel = row.capped ? `${count}+` : count;
    const preferredClass = preferred && row.field === preferred ? ' is-preferred' : '';
    const preferredBadge = preferred && row.field === preferred
      ? `<span class="search-overview-preferred muted">${escapeHtml(t('search.overviewPreferred'))}</span>`
      : '';
    return `<li class="search-overview-item${preferredClass}">
      <a class="search-overview-link" href="${escapeHtml(href)}">
        <span class="search-overview-label">${escapeHtml(row.label)}${preferredBadge}</span>
        <span class="search-overview-count muted">${countLabel}</span>
      </a>
    </li>`;
  }).join('');
  const content = `
    <section class="hero">
      <div class="section-title">
        <h1>${escapeHtml(t('search.overviewTitle'))}</h1>
      </div>
      <div class="list-context-hint list-context-hint-spacious">
        ${escapeHtml(tp('search.overviewQuery', { q }))}
      </div>
      ${anyHits
        ? `<ul class="search-overview-list">${list}</ul>
           <p class="list-context-hint">${escapeHtml(t('search.overviewHint'))}</p>`
        : renderEmptyState({
            kind: 'search',
            title: t('search.overviewEmptyTitle'),
            text: t('search.overviewEmptyText'),
            actionHref: '/catalog',
            actionLabel: t('catalog.resetSearch')
          })}
    </section>`;
  return pageShell({
    title: t('catalog.title'),
    content,
    user,
    query: q,
    field: 'all',
    stats,
    indexStatus,
    breadcrumbs: [{ label: t('nav.home'), href: '/' }, { label: t('catalog.title') }],
    currentPath: '/catalog',
    csrfToken,
    readBookIds
  });
}

function renderSearchNav(searchNav, { query = '', field = 'books' } = {}) {
  const q = String(query || '').trim();
  if (!q || !searchNav) return '';
  const rows = [
    { field: 'books', label: t('search.books'), total: searchNav?.books?.total || 0, capped: Boolean(searchNav?.books?.capped) },
    { field: 'authors', label: t('search.authors'), total: searchNav?.authors?.total || 0, capped: false },
    { field: 'series', label: t('search.series'), total: searchNav?.series?.total || 0, capped: false }
  ];
  const links = rows.map((row) => {
    const href = `/catalog?${new URLSearchParams({ q, field: row.field }).toString()}`;
    const count = formatLocaleInt(row.total);
    const countLabel = row.capped ? `${count}+` : count;
    const active = field === row.field ? ' is-active' : '';
    const ariaCurrent = field === row.field ? ' aria-current="page"' : '';
    return `<a class="search-nav-link${active}" href="${escapeHtml(href)}"${ariaCurrent}>${escapeHtml(row.label)} <span class="search-nav-count muted">${countLabel}</span></a>`;
  }).join('');
  const notesTotal = Number(searchNav?.notes?.total || 0);
  const notesLink = notesTotal > 0
    ? `<a class="search-nav-link" href="${escapeHtml(`/library/notes?${new URLSearchParams({ q }).toString()}`)}">${escapeHtml(t('search.notes'))} <span class="search-nav-count muted">${formatLocaleInt(notesTotal)}</span></a>`
    : '';
  return `<nav class="search-nav" aria-label="${escapeHtml(t('search.navLabel'))}">${links}${notesLink}</nav>`;
}

export function renderCatalog({
  items, total, page, pageSize, query, field, sort, order = '',
  genre = '', genres = null, letter = '', lang = '', format = '', year = 0,
  minRate = 0, hasSeries = null, genreMode = 'or',
  langs = [], formats = [], genreOptions = [],
  genreOptionsLazy = false,
  searchNav = null,
  searchHints = null,
  view = '',
  user, stats, indexStatus, csrfToken = '', readBookIds = null
}) {
  const genreList = Array.isArray(genres) && genres.length
    ? genres
    : String(genre || '').split(',').map((s) => s.trim()).filter(Boolean);
  const fieldLabels = {
    books: t('catalog.inBooks'),
    authors: t('catalog.inAuthors'),
    series: t('catalog.inSeries')
  };
  const hasFilterDims = Boolean(genreList.length || lang || format || year || minRate >= 1 || hasSeries === 0 || hasSeries === 1);
  const isBookField = ['books', 'title', 'book-authors', 'book-series', 'genres', 'keywords'].includes(field);
  const isListView = isBookField && view === 'list';
  const sortOptions = isBookField
    ? [
        { value: 'recent', label: t('sort.recentFirst') },
        { value: 'title', label: t('sort.byTitle') },
        { value: 'author', label: t('sort.byAuthor') },
        { value: 'series', label: t('sort.bySeries') },
        { value: 'rating', label: t('sort.byRating') }
      ]
    : [
        { value: 'count', label: t('sort.byBookCount') },
        { value: 'name', label: t('sort.byName') }
      ];
  const browseView = isListView ? 'list' : 'grid';
  const catalogParams = buildCatalogQueryParams({
    query, field, sort, order, genres: genreList, letter, lang, format, year, minRate, hasSeries, genreMode,
    view: browseView
  });
  const catalogPageBase = `/catalog?${catalogParams.toString()}`;
  const genreCsv = genreList.join(',');
  const filterSummary = [
    ...genreList.map((g) => formatGenreLabel(g)),
    lang ? lang.toUpperCase() : '',
    format ? format.toUpperCase() : '',
    year ? tp('catalog.filter.year', { value: String(year) }) : '',
    minRate >= 1 ? tp('catalog.filter.minRate', { value: String(minRate) }) : '',
    hasSeries === 1 ? t('catalog.filtersSeriesYes') : '',
    hasSeries === 0 ? t('catalog.filtersSeriesNo') : ''
  ].filter(Boolean).join(' · ');
  const catalogHintBlock = (() => {
    const n = Math.max(0, Math.floor(Number(total) || 0));
    const num = formatLocaleInt(n);
    let foundCore;
    if (isBookField) {
      foundCore = `<strong>${num}</strong> ${plural('book', n)}`;
    } else if (field === 'authors') {
      foundCore = `<strong>${num}</strong> ${plural('author', n)}`;
    } else if (field === 'series') {
      foundCore = `<strong>${num}</strong> ${plural('series', n)}`;
    } else {
      foundCore = `<strong>${num}</strong>`;
    }
    const queryPart = query
      ? tp('catalog.queryPhrase', { q: escapeHtml(query), scope: escapeHtml(fieldLabels[field] || t('catalog.inLibrary')) })
      : '';
    const genrePart = filterSummary
      ? ` · ${escapeHtml(filterSummary)}`
      : '';
    const line = tp('catalog.found', { what: foundCore, queryPart, genrePart });
    return `<div class="list-context-hint list-context-hint-spacious">${line}</div>`;
  })();
  const catalogEmpty = renderEmptyState({
    kind: 'search',
    title: hasFilterDims ? t('catalog.emptyFiltersTitle') : t('catalog.emptyTitle'),
    text: hasFilterDims ? t('catalog.emptyFiltersText') : t('catalog.emptyText'),
    actionHref: '/catalog',
    actionLabel: hasFilterDims ? t('catalog.resetFilters') : t('catalog.resetSearch')
  });
  const recoveryHints = query && !hasFilterDims && searchHints
    ? renderCatalogSearchHints(searchHints, query)
    : '';
  const searchNavBlock = query ? renderSearchNav(searchNav, { query, field }) : '';
  const showBatch = Boolean(canDownloadInUi(user) && items.length);
  const booksList = isListView
    ? renderBookFlibustaList(items, { user, batchSelect: showBatch })
    : renderBookGrid(items, { isAuthenticated: Boolean(user), batchSelect: showBatch, user, readBookIds, eagerCount: 6 });
  const booksMarkup = showBatch
    ? `<div class="batch-select-scope">${renderBatchDownloadToolbar({ adhoc: true }, { user })}${booksList}</div>`
    : booksList;
  const resultsMarkup = items.length
    ? isBookField
      ? `${catalogHintBlock}${recoveryHints}<h2 class="visually-hidden">${escapeHtml(t('catalog.booksHeading'))}</h2>${booksMarkup}`
      : `${catalogHintBlock}${recoveryHints}${renderEntityGrid(items, field === 'authors' ? '/facet/authors' : '/facet/series', t('browse.empty'))}`
    : `${catalogHintBlock}${catalogEmpty}${recoveryHints}`;
  const pageHeading = query ? t('catalog.resultsTitle') : t('catalog.title');
  const viewToggle = isBookField
    ? (() => {
      const nextParams = buildCatalogQueryParams({
        query, field, sort, order, genres: genreList, letter, lang, format, year, minRate, hasSeries, genreMode,
        view: isListView ? 'grid' : 'list'
      });
      if (!user) return renderViewToggle({ href: `/catalog?${nextParams.toString()}`, isListView });
      const returnParams = buildCatalogQueryParams({
        query, field, sort, order, genres: genreList, letter, lang, format, year, minRate, hasSeries, genreMode
      });
      const returnTo = returnParams.toString() ? `/catalog?${returnParams.toString()}` : '/catalog';
      return renderViewToggle({
        isListView,
        formAction: '/profile/catalog-view',
        csrfToken,
        returnTo
      });
    })()
    : '';
  const filterPanel = isBookField ? renderCatalogFilterPanel({
    query, field, sort, order, genres: genreList, letter, lang, format, year, minRate, hasSeries, genreMode, langs, formats, genreOptions, genreOptionsLazy,
    view: browseView,
    smartShelfCsrf: user ? csrfToken : null
  }) : '';
  const content = `
    <section class="page-intro catalog-page-intro">
      <div class="page-intro-copy">
        <h1>${escapeHtml(pageHeading)}</h1>
      </div>
      ${filterPanel}
      <div class="actions">
        ${isBookField ? renderHideReadToggle(user) : ''}
        ${viewToggle}
        ${renderSortControl({
          action: '/catalog',
          sort,
          order,
          query,
          field,
          genre: genreCsv,
          options: sortOptions,
          extraHidden: {
            ...(lang ? { lang } : {}),
            ...(format ? { format } : {}),
            ...(year ? { year: String(year) } : {}),
            ...(minRate >= 1 ? { minRate: String(minRate) } : {}),
            ...((hasSeries === 0 || hasSeries === 1) ? { hasSeries: String(hasSeries) } : {}),
            ...(genreMode === 'and' ? { genreMode: 'and' } : {}),
            ...(letter ? { letter } : {}),
            view: browseView
          }
        })}
      </div>
    </section>
    ${searchNavBlock}
    ${letter && !query ? `<div class="list-context-hint list-context-hint-spacious">${escapeHtml(tp('catalog.letterResults', { letter: letter.toUpperCase() }))}</div>` : ''}
    ${resultsMarkup}
    ${renderPagination(catalogPageBase, page, pageSize, total)}`;
  return pageShell({ title: query ? t('catalog.resultsTitle') : t('catalog.title'), content, user, query, field, stats, indexStatus, breadcrumbs: [{ label: t('nav.home'), href: '/' }, { label: t('catalog.title') }], currentPath: '/catalog', csrfToken, readBookIds });
}


export function renderLibraryView({
  group = '', readGroups = null, groupCount = 0,
  view, title, subtitle = '', items, total, page, pageSize, type = '', itemType = '',
  sort = 'title', order = '', listView = false, user, stats, indexStatus, csrfToken = '',
  readBookIds = null, readSeriesNames = null, computing = false,
  genres = [], lang = '', format = '', year = 0, minRate = 0, hasSeries = null, genreMode = 'or',
  langs = [], formats = [], genreOptions = []
}) {
  const emptyStates = {
    recent: {
      title: t('library.empty.recent.title'),
      text: t('library.empty.recent.text')
    },

    recommended: {
      title: t('library.empty.recommended.title'),
      text: t('library.empty.recommended.text'),
      actionHref: '/favorites',
      actionLabel: t('library.empty.recommended.action'),
      secondaryHref: '/catalog',
      secondaryLabel: t('favorites.toCatalog')
    },
    continue: {
      title: t('library.empty.continue.title'),
      text: t('library.empty.continue.text'),
      actionHref: '/library/recent',
      actionLabel: t('library.empty.continue.action'),
      secondaryHref: '/catalog',
      secondaryLabel: t('favorites.toCatalog')
    },
    following: {
      title: t('library.empty.following.title'),
      text: t('library.empty.following.text'),
      actionHref: '/authors',
      actionLabel: t('library.empty.following.action'),
      secondaryHref: '/series',
      secondaryLabel: t('library.empty.following.secondary')
    },
    rated: {
      title: t('library.empty.rated.title'),
      text: t('library.empty.rated.text'),
      actionHref: '/library/read',
      actionLabel: t('library.title.read'),
      secondaryHref: '/catalog',
      secondaryLabel: t('favorites.toCatalog')
    },
    want: {
      title: t('library.empty.want.title'),
      text: t('library.empty.want.text'),
      actionHref: '/catalog',
      actionLabel: t('favorites.toCatalog'),
      secondaryHref: '/library/recent',
      secondaryLabel: t('library.openRecent')
    },
    read: {
      title: t('library.empty.read.title'),
      text: t('library.empty.read.text'),
      actionHref: '/library/continue',
      actionLabel: t('favorites.emptyReadAction'),
      secondaryHref: '/catalog',
      secondaryLabel: t('favorites.toCatalog')
    }
  };

  const isSeries = itemType === 'series';
  const isListView = !isSeries && listView;
  const genreList = Array.isArray(genres) ? genres.filter(Boolean) : [];
  const showFilters = !isSeries && (view === 'recent' || view === 'recommended');
  const filterAction = `/library/${view}`;
  const countHintLabel = ['continue', 'recommended', 'read', 'want', 'following', 'rated'].includes(view) ? t('library.countInSection') : t('library.countInCatalog');
  const totalN = Math.max(0, Math.floor(Number(total) || 0));
  const totalNum = formatLocaleInt(totalN);
  const totalBookWord = isSeries ? plural('series', totalN) : plural('book', totalN);
  const sortOptions = isSeries ? [] : [
    { value: 'recent', label: t('sort.recentFirst') },
    { value: 'title', label: t('sort.byTitle') },
    { value: 'author', label: t('sort.byAuthor') },
    { value: 'series', label: t('sort.bySeries') },
    { value: 'rating', label: t('sort.byRating') }
  ];
  const browseView = isListView ? 'list' : 'grid';
  const viewParams = buildCatalogQueryParams({
    sort, order, genres: genreList, lang, format, year, minRate, hasSeries, genreMode,
    view: isSeries ? '' : browseView
  });
  if (type) viewParams.set('type', type);
  if (group) viewParams.set('group', group);
  const filterHidden = {
    ...(type ? { type } : {}),
    ...(group ? { group } : {}),
    ...(lang ? { lang } : {}),
    ...(format ? { format } : {}),
    ...(year ? { year: String(year) } : {}),
    ...(minRate >= 1 ? { minRate: String(minRate) } : {}),
    ...((hasSeries === 0 || hasSeries === 1) ? { hasSeries: String(hasSeries) } : {}),
    ...(genreMode === 'and' ? { genreMode: 'and' } : {}),
    ...(isSeries ? {} : { view: browseView })
  };
  // Empty personal section (no filters to blame): nothing to sort or re-layout.
  const hideListControls = totalN === 0 && !showFilters;
  const viewToggle = isSeries || hideListControls
    ? ''
    : (() => {
      const nextParams = buildCatalogQueryParams({
        sort, order, genres: genreList, lang, format, year, minRate, hasSeries, genreMode,
        view: isListView ? 'grid' : 'list'
      });
      if (type) nextParams.set('type', type);
      if (group) nextParams.set('group', group);
      const qs = nextParams.toString();
      return renderViewToggle({ href: qs ? `${filterAction}?${qs}` : filterAction, isListView });
    })();
  const filterPanel = showFilters
    ? renderCatalogFilterPanel({
      sort, order, genres: genreList, lang, format, year, minRate, hasSeries, genreMode,
      langs, formats, genreOptions,
      view: browseView,
      action: filterAction,
      formId: `library-filters-${view}`
    })
    : '';
  // «Новое у любимых» is always newest first.
  const sortControl = readGroups || isSeries || hideListControls || view === 'following'
    ? ''
    : renderSortControl({
      action: filterAction,
      sort,
      order,
      options: sortOptions,
      extraHidden: filterHidden
    });
  const showBatch = Boolean(canDownloadInUi(user) && items.length);
  const removeReading = Boolean(view === 'continue' && user);
  const removeWant = Boolean(view === 'want' && user);
  const renderBooks = (list, eagerCount = 0) => isListView
    ? renderBookFlibustaList(list, { user, batchSelect: showBatch, removeReading, removeWant })
    : renderBookGrid(list, { isAuthenticated: Boolean(user), batchSelect: showBatch, user, readBookIds, removeReading, removeWant, eagerCount });
  const booksList = readGroups ? renderReadGroups(readGroups, group, (list) => renderBooks(list, 0)) : renderBooks(items, 6);
  const grouping = group && total ? `<nav class="read-modes" aria-label="${escapeHtml(t('readGroup.label'))}">${['series','author','date','all'].map(mode => {
    const params = new URLSearchParams(viewParams);
    params.set('group', mode);
    return `<a class="button${mode === group ? ' is-active' : ''}" href="/library/read?${escapeHtml(params.toString())}"${mode === group ? ' aria-current="true"' : ''}>${escapeHtml(t('readGroup.' + mode))}</a>`;
  }).join('')}</nav>` : '';
  const booksMarkup = showBatch
    ? `<div class="batch-select-scope">${renderBatchDownloadToolbar({ adhoc: true }, { user })}${booksList}</div>`
    : booksList;
  const currentPathQs = viewParams.toString();
  const currentPath = currentPathQs ? `${filterAction}?${currentPathQs}` : filterAction;
  const pageIntro = `
    <section class="page-intro catalog-page-intro">
      <div class="page-intro-copy">
        <h1>${escapeHtml(title)}</h1>
        ${subtitle ? `<p>${escapeHtml(subtitle)}</p>` : ''}
      </div>
      ${filterPanel}
      ${isSeries ? '' : `<div class="actions">${view === 'recent' ? renderHideReadToggle(user) : ''}${viewToggle}${sortControl}</div>`}
    </section>`;
  if (computing) {
    const content = `
      ${pageIntro}
      <section class="library-shelf library-shelf-primary">
        ${renderSkeletonGrid(12)}
      </section>
      <script${cspNonceAttr()}>setTimeout(function(){location.reload()},2500)</script>`;
    return pageShell({ title, content, user, stats, indexStatus, breadcrumbs: [{ label: t('nav.home'), href: '/' }, { label: title }], currentPath, csrfToken, readBookIds });
  }
  const content = `
    ${pageIntro}
    ${grouping}
    ${items.length && !isSeries ? `<h2 class="visually-hidden">${escapeHtml(t('catalog.booksHeading'))}</h2>` : ''}
    ${items.length
      ? `<div class="list-context-hint list-context-hint-spacious">${escapeHtml(countHintLabel)}: <strong>${totalNum}</strong> ${totalBookWord}${page > 1 ? ` ${escapeHtml(t('library.pageSep'))} <strong>${formatLocaleInt(page)}</strong>` : ''}</div>
      <section class="library-shelf library-shelf-primary${group ? ' read-library' : ''}">
        ${isSeries
          ? `<div class="table-list entity-list">${items.map(item => `
              <a class="table-row table-row-link" href="/facet/series/${encodeURIComponent(item.name)}">
                <div style="display:flex;align-items:center"><span><strong>${escapeHtml(item.name)}</strong><br><span class="muted">${countLabel('book', item.bookCount)} ${escapeHtml(t('entity.inLibrary'))}</span></span>${readSeriesNames && readSeriesNames.has(item.name) ? `<span class="read-series-badge">${READ_CHECK_SVG}</span>` : ''}</div>
              </a>`).join('')}</div>`
          : booksMarkup}
      </section>`
      : `
    <div class="list-context-hint list-context-hint-spacious">${escapeHtml(countHintLabel)}: <strong>${totalNum}</strong> ${totalBookWord}${page > 1 ? ` ${escapeHtml(t('library.pageSep'))} <strong>${formatLocaleInt(page)}</strong>` : ''}</div>
    <section class="library-shelf library-shelf-primary">
      ${renderEmptyState({
        kind: view === 'bookmarks' || view === 'following' ? 'heart' : 'books',
        title: emptyStates[view]?.title || t('library.empty.genericTitle'),
        text: emptyStates[view]?.text || t('library.empty.genericText'),
        actionHref: emptyStates[view]?.actionHref || '/library/recent',
        actionLabel: emptyStates[view]?.actionLabel || t('library.openRecent'),
        secondaryHref: emptyStates[view]?.secondaryHref || '',
        secondaryLabel: emptyStates[view]?.secondaryLabel || ''
      })}
    </section>`}
    ${renderPagination(currentPath, page, pageSize, readGroups ? groupCount : total)}
  `;

  return pageShell({
    title,
    content,
    user,
    stats,
    indexStatus,
    breadcrumbs: [{ label: t('nav.home'), href: '/' }, { label: title }],

    currentPath,
    csrfToken,
    readBookIds
  });
}
