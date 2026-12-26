/**
 * Browse, facet books, and author facet templates.
 */
import {
  escapeHtml, coverAlt, sanitizeHtml, pageShell, csrfHiddenField,
  renderBookGrid, renderEntityGrid,
  renderPagination, renderSortControl, renderLangFilterControl, renderEmptyState,
  renderBatchDownloadToolbar, renderScopeDownloadMenu,
  renderAuthorFacetSeriesList, renderAuthorFlibustaList, renderBookFlibustaList,
  renderFacetSummaryBlock,
  browseTotalLine, canDownloadInUi,
  bookPagePath, readPagePath, apiBookPath, renderCoverFallbackImage,
  t, tp, getLocale, plural, formatLocaleInt,
  formatAuthorLabel, formatLanguageLabel, localizeGenreLabel, facetItemLabel
} from '../shared.js';
import { formatSingleAuthorName } from '../../inpx.js';
import { attachCoverTones } from '../../services/cover-tones.js';
import { renderHideReadToggle, renderViewToggle } from './catalog.js';

/** «А · Б · В …» index (getAlphaIndex): letters, then the next-letter groups with counts, then the names in columns. */
function renderAlphaIndex({ path, facetBasePath, root, current }) {
  if (!root?.groups?.length) return '';
  const cap = (s) => String(s || '').replace(/^./u, (c) => c.toUpperCase()).replace(/ $/, '\u00a0…');
  const href = (prefix) => `${path}?idx=${encodeURIComponent(prefix)}`;
  const active = current?.prefix || '';
  // Two rows: Russian and Latin letters (rare letters — Á, Ә, CJK … — are left to the search), the page language first.
  const letterLink = (g) => `<a href="${escapeHtml(href(g.prefix))}"${active[0] === g.prefix ? ' class="is-active" aria-current="true"' : ''} title="${escapeHtml(formatLocaleInt(g.count))}">${escapeHtml(g.prefix.toUpperCase())}</a>`;
  const cyr = root.groups.filter((g) => /^[а-яё]$/.test(g.prefix));
  const lat = root.groups.filter((g) => /^[a-z]$/.test(g.prefix));
  const rows = (getLocale() === 'en' ? [lat, cyr] : [cyr, lat]).filter((row) => row.length);
  const letterNav = `<nav class="alpha-index-letters" aria-label="${escapeHtml(t('browse.alphaIndex'))}">${rows.map((row) =>
    `<div class="alpha-index-letter-row">${row.map(letterLink).join('')}</div>`
  ).join('')}</nav>`;
  if (!current) return `<section class="alpha-index">${letterNav}</section>`;
  // A letter is open: the two letter rows fold into one «А–Я» button (on a phone they took most of the screen).
  const letterRow = `<div class="alpha-index-bar"><details class="alpha-index-fold"><summary>${escapeHtml(t('browse.alphaIndexLetters'))}</summary>${letterNav}</details>
    <a class="alpha-index-reset" href="${escapeHtml(path)}">${escapeHtml(t('browse.reset'))}</a></div>`;
  const crumbs = [];
  for (let i = 1; i <= active.length; i += 1) {
    const p = active.slice(0, i);
    if (p.endsWith(' ') && i < active.length) continue;
    crumbs.push(i === active.length
      ? `<strong>${escapeHtml(cap(p))}</strong>`
      : `<a href="${escapeHtml(href(p))}">${escapeHtml(cap(p))}</a>`);
  }
  const groups = current.groups?.length
    ? `<div class="alpha-index-groups">${current.groups.map((g) =>
      `<a class="alpha-index-chip" href="${escapeHtml(href(g.prefix))}">${escapeHtml(cap(g.prefix))} <span>${escapeHtml(formatLocaleInt(g.count))}</span></a>`
    ).join('')}</div>`
    : '';
  const isAuthors = facetBasePath === '/facet/authors';
  const names = current.items?.length
    ? `<ul class="alpha-index-names">${current.items.map((item) => {
      const label = isAuthors ? (formatSingleAuthorName(item.displayName || item.name) || item.displayName || item.name) : (item.displayName || item.name);
      return `<li><a href="${escapeHtml(`${facetBasePath}/${encodeURIComponent(item.name)}`)}">${escapeHtml(label)}</a> <span class="muted">${escapeHtml(formatLocaleInt(item.bookCount))}</span></li>`;
    }).join('')}</ul>`
    : (current.groups?.length ? '' : `<p class="muted">${escapeHtml(t('browse.emptyFiltered'))}</p>`);
  return `<section class="alpha-index">${letterRow}
    <div class="alpha-index-path">${crumbs.join(' › ')} <span class="muted">· ${escapeHtml(formatLocaleInt(current.total))}</span></div>
    ${groups}${names}</section>`;
}

export function renderBrowsePage({ title, items, total, page, pageSize, user, stats, query, letter = '', path, facetBasePath, indexStatus, sort, order = '', csrfToken = '', readSeriesNames = null, alphaRoot = null, alphaIndex = null }) {
  const letterParam = letter ? `&letter=${encodeURIComponent(letter)}` : '';
  const orderParam = order ? `&order=${encodeURIComponent(order)}` : '';
  const paginationBase = `${path}?sort=${encodeURIComponent(sort || 'count')}${orderParam}${letterParam}`;
  const browseLabels = { '/authors': t('nav.authors'), '/series': t('nav.series'), '/genres': t('nav.genres'), '/languages': t('nav.languages') };
  const letterHint = letter && !query
    ? `<div class="list-context-hint list-context-hint-spacious">${escapeHtml(tp('catalog.letterResults', { letter: letter.toUpperCase() }))}</div>`
    : '';
  const resetHref = `${path}?sort=${encodeURIComponent(sort || 'count')}`;
  const content = `
    <section class="page-intro catalog-page-intro">
      <div class="page-intro-copy">
        <h1>${escapeHtml(title)}</h1>
        <p>${escapeHtml(t('browse.intro'))}</p>
      </div>
      <form class="search-form browse-filter" action="${path}" method="get">
        <input name="q" value="${escapeHtml(query || '')}" placeholder="${escapeHtml(t('browse.placeholder'))}">
        <input type="hidden" name="sort" value="${escapeHtml(sort || 'count')}">
        ${order ? `<input type="hidden" name="order" value="${escapeHtml(order)}">` : ''}
        ${letter ? `<input type="hidden" name="letter" value="${escapeHtml(letter)}">` : ''}
        <button type="submit" class="button">${escapeHtml(t('browse.submit'))}</button>
        ${query || letter ? `<a class="button" href="${escapeHtml(resetHref)}">${escapeHtml(t('browse.reset'))}</a>` : ''}
      </form>
      <div class="actions">
        ${renderSortControl({
          action: path,
          sort,
          order,
          query,
          extraHidden: letter ? { letter } : {},
          options: [
            { value: 'count', label: t('sort.byBookCount') },
            { value: 'name', label: t('sort.byName') }
          ]
        })}
      </div>
    </section>
    ${renderAlphaIndex({ path, facetBasePath, root: alphaRoot, current: alphaIndex })}
    ${alphaIndex ? '' : `${letterHint}
    <div class="list-context-hint list-context-hint-spacious">${browseTotalLine(path, total, query)}</div>
    ${renderEntityGrid(items, facetBasePath, query || letter ? t('browse.emptyFiltered') : t('browse.empty'), readSeriesNames)}
    ${renderPagination(paginationBase, page, pageSize, total, query)}`}
  `;
  const alphabet = { path, sort: 'name', label: browseLabels[path] || title, activeLetter: letter };
  return pageShell({ title, content, user, stats, query, indexStatus, breadcrumbs: [{ label: t('nav.home'), href: '/' }, { label: title }], alphabet, currentPath: path, csrfToken });
}

/** «Не рекомендовать» автора (author pages, signed-in): `POST /api/recommendations/excluded-authors`, app.js. */
function renderNotRecommendAuthorButton(name, active) {
  return `<button class="button ${active ? 'is-active' : ''}" type="button" data-not-recommend-author="${escapeHtml(name)}" aria-pressed="${active ? 'true' : 'false'}" title="${escapeHtml(t('facet.notRecommendHint'))}" data-label-on="${escapeHtml(t('facet.notRecommended'))}" data-label-off="${escapeHtml(t('facet.notRecommend'))}">${escapeHtml(active ? t('facet.notRecommended') : t('facet.notRecommend'))}</button>`;
}

/** Series page icon buttons, same look and order as the book page corner (want → read → favorite → shelf). */
function renderSeriesIconActions({ name, hasBooks, favorite, seriesRead, want }) {
  const attr = escapeHtml(name);
  const btn = (cls, active, label, data, svg) => `<button class="book-detail-icon-action ${cls}${active ? ' is-active' : ''}" type="button" ${data} aria-pressed="${active ? 'true' : 'false'}" aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}">${svg}</button>`;
  return `<div class="book-detail-corner-actions series-icon-actions">
          ${hasBooks && !seriesRead ? btn('book-detail-want-action', want, want ? t('series.inWant') : t('series.addWant'), `data-series-want="${attr}"`, '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3.8h10a.8.8 0 0 1 .8.8v15.6L12 16.4l-5.8 3.8V4.6a.8.8 0 0 1 .8-.8z"/></svg>') : ''}
          ${hasBooks ? btn('book-detail-read-action', seriesRead, seriesRead ? t('facet.seriesMarkedRead') : t('facet.markSeriesRead'), `data-mark-series-read="${attr}"`, '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5 9.2 16.7 19 7"/></svg>') : ''}
          ${btn('book-detail-bookmark-action', favorite, favorite ? t('facet.inFavorite') : t('facet.addFavorite'), `data-favorite-series="${attr}"${favorite ? ' data-active-favorite="true"' : ''}`, '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20.4s-6.8-4.2-6.8-8.8A3.8 3.8 0 0 1 12 8.1a3.8 3.8 0 0 1 6.8 3.5c0 4.6-6.8 8.8-6.8 8.8z"/></svg>')}
          ${hasBooks ? `<button class="book-detail-icon-action book-detail-shelf-action" type="button" data-add-series-to-shelf="${attr}" aria-label="${escapeHtml(t('series.toShelf'))}" title="${escapeHtml(t('series.toShelf'))}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 19h16"/><path d="M6.5 19V8.2c0-.7.6-1.2 1.3-1.2H10V19"/><path d="M10 19V6.2c0-.7.6-1.2 1.3-1.2H14V19"/><path d="M14 19V9.2c0-.7.6-1.2 1.3-1.2H18V19"/></svg></button>` : ''}
        </div>`;
}

/** «Прочитано N из M» + one «Продолжить» / «Читать следующую» button on a series page (signed-in users, 2+ volumes). */
function renderSeriesProgress(progress) {
  if (!progress || progress.total < 2) return '';
  const pct = Math.round((progress.read / progress.total) * 100);
  const label = tp('series.progress', { read: formatLocaleInt(progress.read), total: formatLocaleInt(progress.total) });
  const next = progress.next;
  const current = progress.current;
  // One button: «Продолжить» for a started volume, otherwise «Читать следующую» right after a read volume.
  const showNext = Boolean(!current && next?.prevRead);
  const nextTitle = next ? `${next.seriesNo ? `${next.seriesNo}. ` : ''}${next.title}` : '';
  const currentTitle = current ? `${current.seriesNo ? `${current.seriesNo}. ` : ''}${current.title}` : '';
  return `<div class="series-progress">
      <div class="series-progress-head">
        <span class="series-progress-label">${escapeHtml(label)}</span>
        ${next ? '' : `<span class="series-progress-done">${escapeHtml(t('series.allRead'))}</span>`}
      </div>
      <div class="series-progress-bar" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100" aria-label="${escapeHtml(label)}"><span style="width:${pct}%"></span></div>
      ${current ? `<div class="series-progress-next">
        <a class="button button-primary" href="${readPagePath(current.id)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(t('series.continue') + ' ' + t('common.newTab'))}" aria-label="${escapeHtml(t('series.continue') + ' ' + t('common.newTab'))}">${escapeHtml(t('series.continue'))}</a>
        <a class="series-progress-next-title" href="${bookPagePath(current.id)}">${escapeHtml(currentTitle)}</a>
        <span class="read-progress-label">${escapeHtml(`${Math.round(current.progress)}%`)}</span>
      </div>` : ''}
      ${showNext ? `<div class="series-progress-next">
        <a class="button button-primary" href="${readPagePath(next.id)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(t('series.readNext') + ' ' + t('common.newTab'))}" aria-label="${escapeHtml(t('series.readNext') + ' ' + t('common.newTab'))}">${escapeHtml(t('series.readNext'))}</a>
        <a class="series-progress-next-title" href="${bookPagePath(next.id)}">${escapeHtml(nextTitle)}</a>
      </div>` : ''}
    </div>`;
}

/** Series hero facts (`getSeriesInfo`): authors (links), genres (chips), languages, INPX year range. */
function renderSeriesInfo(info) {
  if (!info || !info.bookCount) return '';
  const rows = [];
  if (info.authors?.length) {
    const links = info.authors.map((a) => `<a href="/facet/authors/${encodeURIComponent(a.name)}">${escapeHtml(formatAuthorLabel(a.displayName || a.name) || a.name)}</a>`);
    const more = info.authorCount > info.authors.length
      ? ` <span class="muted">${escapeHtml(tp('facet.seriesInfoMoreAuthors', { n: formatLocaleInt(info.authorCount - info.authors.length) }))}</span>`
      : '';
    rows.push(`<div class="series-facet-info-row"><span class="series-facet-info-label">${escapeHtml(t('facet.seriesInfoAuthors'))}</span> <span class="series-facet-info-authors">${links.join(', ')}${more}</span></div>`);
  }
  if (info.genres?.length) {
    rows.push(`<div class="series-facet-info-row"><span class="series-facet-info-label">${escapeHtml(t('facet.seriesInfoGenres'))}</span> <span class="author-facet-genres">${
      info.genres.map((g) => `<a class="author-facet-genre-chip" href="/facet/genres/${encodeURIComponent(g.name)}">${escapeHtml(localizeGenreLabel(g.name, g.displayName) || g.name)}</a>`).join('')
    }</span></div>`);
  }
  if (info.languages?.length) {
    const langs = info.languages.map((l) => `<a href="/facet/languages/${encodeURIComponent(l.code)}">${escapeHtml(formatLanguageLabel(l.code))}</a>`);
    rows.push(`<div class="series-facet-info-row"><span class="series-facet-info-label">${escapeHtml(t('facet.seriesInfoLanguages'))}</span> <span>${langs.join(', ')}</span></div>`);
  }
  if (info.yearFrom != null) {
    const years = info.yearTo != null && info.yearTo !== info.yearFrom ? `${info.yearFrom}–${info.yearTo}` : String(info.yearFrom);
    rows.push(`<div class="series-facet-info-row"><span class="series-facet-info-label">${escapeHtml(t('facet.seriesInfoYears'))}</span> <span>${escapeHtml(years)}</span></div>`);
  }
  return rows.length ? `<div class="series-facet-info">${rows.join('')}</div>` : '';
}

export function renderFacetBooks({ title, items, total, page, pageSize, user, stats, facetPath, indexStatus, sort, order = '', breadcrumbs, summary = {}, facet = '', facetValue = '', favorite = false, seriesRead = false, seriesProgress = null, seriesInfo = null, seriesAnnotation = null, seriesCoverBook = null, csrfToken = '', readBookIds = null, view = 'books', entityItems = null, authorFilter = '', listView = false, layout = '', lang = '', langs = [] }) {
  const isGenre = facet === 'genres';
  const isLang = facet === 'languages';
  const isEntityView = (isGenre || isLang) && (view === 'authors' || view === 'series');
  const facetAction = user && facet === 'authors'
    ? `<button class="button ${favorite ? 'is-active' : ''}" type="button" data-favorite-author="${escapeHtml(facetValue)}" ${favorite ? 'data-active-favorite="true"' : ''}>${favorite ? escapeHtml(t('facet.inFavorite')) : escapeHtml(t('facet.addFavorite'))}</button>`
    : '';
  // Series: the book page icon set in the same order (хочу → прочитано → избранное → полка).
  const seriesActions = user && facet === 'series' ? renderSeriesIconActions({
    name: facetValue, hasBooks: items.length > 0, favorite, seriesRead, want: Boolean(seriesProgress?.want)
  }) : '';
  const batchCtx = facet === 'series' && facetValue !== '' ? { facet: 'series', value: facetValue } : null;
  const showBatch = !isEntityView && Boolean(batchCtx && items.length && canDownloadInUi(user));
  const scopeDownload = !isEntityView && Boolean(batchCtx && total > 0)
    ? renderScopeDownloadMenu(batchCtx, { user })
    : '';

  // View switcher tabs for genre/language pages: Books | By authors | By series
  const viewTabs = (isGenre || isLang) ? (() => {
    const buildHref = (v) => {
      const params = new URLSearchParams();
      if (v !== 'books') params.set('view', v);
      if (layout === 'list' || layout === 'grid') params.set('layout', layout);
      if (lang) params.set('lang', lang);
      // Reset sort because allowed sort values differ between views
      const qs = params.toString();
      return `${facetPath}${qs ? `?${qs}` : ''}`;
    };
    const tab = (v, label) => `<a class="button${view === v ? ' is-active' : ''}" href="${escapeHtml(buildHref(v))}">${escapeHtml(label)}</a>`;
    return `<div class="facet-view-tabs">${tab('books', t('facet.viewBooks'))}${tab('authors', t('facet.viewByAuthors'))}${tab('series', t('facet.viewBySeries'))}</div>`;
  })() : '';

  // Sort options + paging base differ between book view and entity view
  const sortOptions = isEntityView
    ? [
        { value: 'count', label: t('sort.byBookCount') },
        { value: 'name', label: t('sort.byName') }
      ]
    : [
        { value: 'recent', label: t('sort.recentFirst') },
        { value: 'title', label: t('sort.byTitle') },
        { value: 'author', label: t('sort.byAuthor') },
        { value: 'series', label: t('sort.bySeries') },
        { value: 'rating', label: t('sort.byRating') }
      ];
  const bookLayout = layout === 'list' || layout === 'grid' ? layout : (listView ? 'list' : 'grid');
  const sortExtraHidden = {
    ...(isEntityView ? { view } : {}),
    ...(authorFilter ? { author: authorFilter } : {}),
    ...(!isEntityView ? { layout: bookLayout } : {}),
    ...(lang ? { lang } : {})
  };
  const paginationBaseParams = new URLSearchParams();
  if (isEntityView) {
    paginationBaseParams.set('view', view);
    paginationBaseParams.set('sort', sort || 'count');
  } else {
    paginationBaseParams.set('sort', sort || 'recent');
    if (authorFilter) paginationBaseParams.set('author', authorFilter);
    paginationBaseParams.set('layout', bookLayout);
  }
  if (order) paginationBaseParams.set('order', order);
  if (lang) paginationBaseParams.set('lang', lang);
  const paginationBase = `${facetPath}?${paginationBaseParams.toString()}`;

  // Body block: either entity grid or book grid
  const entityBasePath = view === 'authors' ? '/facet/authors' : '/facet/series';
  const bodyBlock = isEntityView
    ? (entityItems && entityItems.length
        ? renderEntityGrid(entityItems, entityBasePath, t('browse.empty'))
        : renderEmptyState({ kind: 'search', title: t('facet.emptyTitle'), text: t('facet.emptyText'), actionHref: facetPath, actionLabel: t('facet.viewBooks') }))
    : !items.length
      ? renderEmptyState({ kind: 'search', title: t('facet.emptyTitle'), text: t('facet.emptyText'), actionHref: '/', actionLabel: t('facet.toCatalog') })
      : (listView
        ? renderBookFlibustaList(items, { user, batchSelect: showBatch })
        : renderBookGrid(items, { isAuthenticated: Boolean(user), batchSelect: showBatch, user, readBookIds, seriesContext: facet === 'series' ? facetValue : null, eagerCount: facet === 'series' ? 4 : 6 }));

  const countLabelKey = isEntityView ? (view === 'authors' ? 'author' : 'series') : 'book';
  const layoutToggle = isEntityView
    ? ''
    : (() => {
      const params = new URLSearchParams();
      if (view && view !== 'books') params.set('view', view);
      if (sort) params.set('sort', sort);
      if (order) params.set('order', order);
      if (authorFilter) params.set('author', authorFilter);
      if (lang) params.set('lang', lang);
      params.set('layout', listView ? 'grid' : 'list');
      return renderViewToggle({ href: `${facetPath}?${params.toString()}`, isListView: listView });
    })();
  const langControl = isLang
    ? ''
    : renderLangFilterControl({
      action: facetPath,
      lang,
      langs,
      extraHidden: { ...sortExtraHidden, lang: '', sort, order }
    });

  // Series: a hero like the book page (first volume cover, corner icons, progress); controls go in a row below.
  const seriesHeroBookId = facet === 'series' && !isEntityView ? (seriesCoverBook?.id || items[0]?.id || '') : '';
  const seriesHero = seriesHeroBookId ? `
    <section class="book-detail-shell series-facet-hero" style="--detail-cover:url('${escapeHtml(apiBookPath(seriesHeroBookId, 'cover-thumb'))}')">
      <div class="book-detail-main card-detail-panel">
        <div class="book-detail-cover">
          <div class="cover">
            <img class="cover-image" loading="eager" decoding="async" fetchpriority="high" data-img-loaded-class="is-loaded" src="${apiBookPath(seriesHeroBookId, 'cover-thumb')}" data-cover-src="${apiBookPath(seriesHeroBookId, 'cover-thumb')}" data-full-cover-src="${apiBookPath(seriesHeroBookId, 'cover')}" alt="${escapeHtml(coverAlt(seriesCoverBook || items[0]))}">
          </div>
        </div>
        <div class="book-detail-content">
          ${seriesActions}
          <h1 class="book-detail-title">${escapeHtml(title)}</h1>
          <div class="muted author-facet-count-line">${escapeHtml(t('facet.inSectionCount'))} <strong>${formatLocaleInt(Math.max(0, Math.floor(Number(total) || 0)))}</strong> ${plural('book', total)}${
            seriesInfo && seriesInfo.volumeCount > 0 && seriesInfo.volumeCount !== seriesInfo.bookCount
              ? ` · ${escapeHtml(t('facet.seriesInfoVolumes'))}: <strong>${formatLocaleInt(seriesInfo.volumeCount)}</strong>`
              : ''
          }${authorFilter ? ` · <a class="series-facet-full-link" href="${escapeHtml(lang ? `${facetPath}?lang=${encodeURIComponent(lang)}` : facetPath)}">${escapeHtml(t('facet.seriesFullLink'))}</a>` : ''}</div>
          ${
            seriesAnnotation?.annotationIsHtml && String(seriesAnnotation.annotation || '').trim()
              ? `<div class="book-detail-annotation book-detail-annotation--html">${sanitizeHtml(seriesAnnotation.annotation)}</div>`
              : String(seriesAnnotation?.annotation || '').trim()
                ? `<p class="book-detail-annotation">${escapeHtml(seriesAnnotation.annotation)}</p>`
                : ''
          }
          ${user?.role === 'admin' ? `
            <details class="series-description-edit">
              <summary>${escapeHtml(t('facet.editDescription'))}</summary>
              <form class="vertical-form" method="post" action="${escapeHtml(facetPath + '/description?' + paginationBaseParams.toString())}">
                ${csrfHiddenField(csrfToken)}
                <label for="series-description">${escapeHtml(t('facet.descriptionHint'))}</label>
                <textarea id="series-description" name="description" rows="6" maxlength="10000">${escapeHtml(seriesInfo?.description || '')}</textarea>
                <div><button type="submit" class="button button-primary">${escapeHtml(t('admin.save'))}</button></div>
              </form>
            </details>` : ''}
          ${renderSeriesInfo(seriesInfo)}
          ${user ? renderSeriesProgress(seriesProgress) : ''}
        </div>
      </div>
    </section>` : '';
  const facetBatchInner = `
    ${seriesHero}
    <section class="page-intro page-intro-slim${seriesHero ? ' author-facet-controls' : ''}">
      ${seriesHero ? '' : `<div class="page-intro-copy">
        <h1>${escapeHtml(title)}</h1>
      </div>`}
      <div class="page-intro-actions">
        ${facetAction}
        ${scopeDownload}
        ${isEntityView ? '' : renderHideReadToggle(user)}
        ${layoutToggle}
        ${langControl}
        ${renderSortControl({
          action: facetPath,
          sort,
          order,
          options: sortOptions,
          extraHidden: sortExtraHidden
        })}
      </div>
    </section>
    ${viewTabs}
    ${!seriesHero && facet === 'series' && user ? renderSeriesProgress(seriesProgress) : ''}
    ${showBatch ? renderBatchDownloadToolbar(batchCtx, { user }) : ''}
    <div class="list-context-hint list-context-hint-spacious">${escapeHtml(t('facet.inSectionCount'))} <strong>${formatLocaleInt(Math.max(0, Math.floor(Number(total) || 0)))}</strong> ${plural(countLabelKey, total)}${page > 1 ? ` ${escapeHtml(t('library.pageSep'))} <strong>${formatLocaleInt(page)}</strong>` : ''}</div>
    ${bodyBlock}
    ${renderPagination(paginationBase, page, pageSize, total)}
  `;
  const content = `
    ${showBatch ? `<div class="batch-select-scope">${facetBatchInner}</div>` : facetBatchInner}
    ${(summary.relatedItems?.length || summary.secondaryItems?.length) ? `
      <div class="facet-summary-group">
        ${renderFacetSummaryBlock(summary.relatedTitle, summary.relatedItems, summary.relatedPath)}
        ${renderFacetSummaryBlock(summary.secondaryTitle, summary.secondaryItems, summary.secondaryPath)}
      </div>
    ` : ''}
  `;
  const sectionPath = breadcrumbs[1]?.href || '/catalog';
  return pageShell({ title, content, user, stats, indexStatus, breadcrumbs, currentPath: sectionPath, csrfToken, readBookIds });
}

const AUTHOR_FAN_MAX = 5;

/**
 * Up to five covers of an author's books fanned out (author page without a portrait). Books whose cover
 * tone is known come first — the server has seen a real cover — and the tone is the backdrop while the
 * thumb loads; a thumb that fails removes itself. Empty string when the author has no books here.
 */
export function renderAuthorCoverFan(books = []) {
  const seen = new Set();
  const pool = [];
  for (const book of books) {
    if (!book?.id || seen.has(book.id)) continue;
    seen.add(book.id);
    pool.push(book);
    if (pool.length >= 60) break;
  }
  if (!pool.length) return '';
  attachCoverTones(pool.filter((b) => !b.coverColor));
  const picked = [...pool.filter((b) => b.coverColor), ...pool.filter((b) => !b.coverColor)].slice(0, AUTHOR_FAN_MAX);
  const n = picked.length;
  return `<span class="author-cover-fan" style="--n:${n}" aria-hidden="true">${picked.map((book, i) => {
    const tone = /^#[0-9a-f]{6}$/.test(String(book.coverColor || '')) ? `;background-color:${book.coverColor}` : '';
    return `<img class="author-cover-fan-item" style="--i:${i}${tone}" src="${escapeHtml(apiBookPath(book.id, 'cover-thumb'))}" alt="" loading="lazy" draggable="false" data-img-error="remove">`;
  }).join('')}</span>`;
}

export function renderAuthorFacetPage({
  title,
  displayName,
  series = [],
  standaloneBooks = [],
  total = 0,
  user,
  stats,
  facetPath,
  indexStatus,
  sort,
  order = '',
  view = 'series',
  breadcrumbs,
  summary = {},
  facetValue = '',
  favorite = false,
  notRecommended = false,
  csrfToken = '',
  authorPortraitUrl = '',
  authorBioHtml = '',
  readSeriesNames = null,
  seriesReadCounts = null,
  lang = '',
  langs = []
}) {
  const facetAction = user
    ? `<button class="button ${favorite ? 'is-active' : ''}" type="button" data-favorite-author="${escapeHtml(facetValue)}" ${favorite ? 'data-active-favorite="true"' : ''}>${favorite ? escapeHtml(t('facet.inFavorite')) : escapeHtml(t('facet.addFavorite'))}</button>${renderNotRecommendAuthorButton(facetValue, notRecommended)}`
    : '';
  const isListView = view === 'list';

  const heroPortrait = authorPortraitUrl
    ? `<img class="cover-image is-loaded author-facet-portrait" src="${escapeHtml(authorPortraitUrl)}" alt="" loading="lazy">`
    : '';
  /* No portrait: a fan of the author's covers instead of the leather plate with the name. */
  const fanHtml = authorPortraitUrl ? '' : renderAuthorCoverFan([...standaloneBooks, ...series.flatMap((s) => s.books || [])]);
  const heroFallback = authorPortraitUrl || fanHtml
    ? fanHtml
    : `<span class="cover-fallback author-facet-fallback" aria-hidden="true">
              ${renderCoverFallbackImage()}
        <span class="cover-fallback-overlay"></span>
        <span class="cover-fallback-copy">
          <span class="cover-fallback-title">${escapeHtml(displayName || title)}</span>
        </span>
      </span>`;
  const bioBlock =
    authorBioHtml && String(authorBioHtml).trim()
      ? `<section class="book-detail-side-block author-facet-bio-block"><h3>${escapeHtml(t('book.aboutAuthor'))}</h3><div class="book-detail-author-bio book-detail-author-bio--facet">${sanitizeHtml(authorBioHtml)}</div></section>`
      : '';

  // Жанры автора — чипами в hero, а не сиротским блоком под списком книг.
  const genreChips =
    summary.secondaryItems?.length && summary.secondaryPath
      ? `<div class="author-facet-genres" aria-label="${escapeHtml(summary.secondaryTitle || '')}">${
          summary.secondaryItems.slice(0, 8).map((item) => `<a class="author-facet-genre-chip" href="${summary.secondaryPath}/${encodeURIComponent(item.name)}">${escapeHtml(facetItemLabel(item, summary.secondaryPath))}</a>`).join('')
        }</div>`
      : '';

  const hero = `
    <section class="book-detail-shell author-facet-hero">
      <div class="book-detail-main card-detail-panel">
        <div class="book-detail-cover${fanHtml ? ' has-cover-fan' : ''}">
          <div class="cover ${authorPortraitUrl || fanHtml ? '' : 'cover-fallback-active'}">
            ${heroPortrait}
            ${heroFallback}
          </div>
        </div>
        <div class="book-detail-content">
          <h1 class="book-detail-title">${escapeHtml(displayName || title)}</h1>
          <div class="muted author-facet-count-line">${escapeHtml(t('facet.inSectionCount'))} <strong>${formatLocaleInt(Math.max(0, Math.floor(Number(total) || 0)))}</strong> ${plural('book', total)}</div>
          ${genreChips}
          ${bioBlock}
        </div>
      </div>
    </section>`;

  const authorViewQuery = (nextView) => {
    const params = new URLSearchParams();
    if (sort) params.set('sort', sort);
    if (order) params.set('order', order);
    if (lang) params.set('lang', lang);
    params.set('view', nextView);
    return `${facetPath}?${params.toString()}`;
  };
  const authorViewValue = isListView ? 'list' : 'series';
  const controls = `
    <section class="page-intro page-intro-slim author-facet-controls">
      <div class="page-intro-actions author-facet-controls-actions">
        ${facetAction}
        ${total > 0 ? renderScopeDownloadMenu({ facet: 'authors', value: facetValue }, { user }) : ''}
        ${renderHideReadToggle(user)}
        ${renderViewToggle({ href: authorViewQuery(isListView ? 'series' : 'list'), isListView })}
        ${renderLangFilterControl({ action: facetPath, lang, langs, extraHidden: { view: authorViewValue, sort, order } })}
        ${renderSortControl({
          action: facetPath,
          sort,
          order,
          options: [
            { value: 'series', label: t('sort.bySeries') },
            { value: 'count', label: t('sort.byBookCountAlt') },
            { value: 'recent', label: t('sort.recentFirst') }
          ],
          extraHidden: { view: authorViewValue, ...(lang ? { lang } : {}) }
        })}
      </div>
    </section>`;

  const anyBooks = series.some((s) => (Number(s.bookCount) || 0) > 0 || (Array.isArray(s.books) && s.books.length)) || standaloneBooks.length > 0;
  const outsideSeriesSort = sort === 'recent' ? 'recent' : 'title';
  const outsideSeriesHref = facetValue
    ? `/facet/authors/${encodeURIComponent(facetValue)}/outside-series?sort=${encodeURIComponent(outsideSeriesSort)}${lang ? `&lang=${encodeURIComponent(lang)}` : ''}`
    : '';
  const seriesListHtml = (series.length || standaloneBooks.length)
    ? `<section class="library-shelf library-shelf-secondary author-facet-series-block">${renderAuthorFacetSeriesList(series, standaloneBooks.length ? { href: outsideSeriesHref, label: t('authorPage.outsideSeries'), bookCount: standaloneBooks.length } : null, readSeriesNames, facetValue, seriesReadCounts)}</section>`
    : '';
  const listBatch = Boolean(isListView && canDownloadInUi(user) && (
    series.some((s) => Array.isArray(s.books) && s.books.length) || standaloneBooks.length
  ));
  /* The flat list is the list-view body only: building it in the default series view rendered up to 1 500
     book rows (download menus, author links) just to throw them away — 380–890 ms per author page. */
  const flibustaListHtml = isListView
    ? renderAuthorFlibustaList({
      series,
      standaloneBooks,
      authorName: facetValue,
      user,
      batchSelect: listBatch
    })
    : '';
  const listsCombined = isListView
    ? (flibustaListHtml
      ? `<section class="library-shelf library-shelf-secondary author-facet-list-block">${
          listBatch
            ? `<div class="batch-select-scope">${renderBatchDownloadToolbar({ adhoc: true }, { user })}${flibustaListHtml}</div>`
            : flibustaListHtml
        }</section>`
      : '')
    : seriesListHtml;

  const booksInner = !anyBooks
    ? renderEmptyState({
        kind: 'search',
        title: t('facet.emptyTitle'),
        text: t('facet.emptyText'),
        actionHref: '/',
        actionLabel: t('facet.toCatalog')
      })
    : listsCombined;

  const content = `
    ${hero}
    ${controls}
    ${booksInner}
  `;
  const sectionPath = breadcrumbs[1]?.href || '/authors';
  return pageShell({
    title,
    content,
    user,
    stats,
    indexStatus,
    breadcrumbs,

    currentPath: sectionPath,
    csrfToken,
    readSeriesNames
  });
}

export function renderAuthorOutsideSeriesPage({
  title,
  displayName,
  books = [],
  total = 0,
  user,
  stats,
  indexStatus,
  sort,
  order = '',
  facetPath,
  breadcrumbs = [],
  favorite = false,
  notRecommended = false,
  facetValue = '',
  csrfToken = '',
  readBookIds = null,
  listView = false,
  layout = '',
  lang = '',
  langs = []
}) {
  const facetAction = user
    ? `<button class="button ${favorite ? 'is-active' : ''}" type="button" data-favorite-author="${escapeHtml(facetValue)}" ${favorite ? 'data-active-favorite="true"' : ''}>${favorite ? escapeHtml(t('facet.inFavorite')) : escapeHtml(t('facet.addFavorite'))}</button>${renderNotRecommendAuthorButton(facetValue, notRecommended)}`
    : '';
  const outsideBatch = Boolean(books.length && canDownloadInUi(user));
  const bookLayout = layout === 'list' || layout === 'grid' ? layout : (listView ? 'list' : 'grid');
  const layoutHref = (() => {
    const params = new URLSearchParams();
    if (sort) params.set('sort', sort);
    if (order) params.set('order', order);
    if (lang) params.set('lang', lang);
    params.set('layout', listView ? 'grid' : 'list');
    return `${facetPath}?${params.toString()}`;
  })();
  const controls = `
    <section class="page-intro page-intro-slim author-facet-controls">
      <div class="page-intro-copy">
        <h1>${escapeHtml(title)}</h1>
        <p>${escapeHtml(displayName)}</p>
      </div>
      <div class="page-intro-actions author-facet-controls-actions">
        ${facetAction}
        ${renderHideReadToggle(user)}
        ${renderViewToggle({ href: layoutHref, isListView: listView })}
        ${renderLangFilterControl({ action: facetPath, lang, langs, extraHidden: { layout: bookLayout, sort, order } })}
        ${renderSortControl({
          action: facetPath,
          sort,
          order,
          options: [
            { value: 'recent', label: t('sort.recentFirst') },
            { value: 'title', label: t('sort.byTitle') }
          ],
          extraHidden: { layout: bookLayout, ...(lang ? { lang } : {}) }
        })}
      </div>
    </section>`;
  const booksBlock = books.length
    ? (listView
      ? renderBookFlibustaList(books, { user, batchSelect: outsideBatch })
      : renderBookGrid(books, { isAuthenticated: Boolean(user), batchSelect: outsideBatch, user, readBookIds, eagerCount: 6 }))
    : renderEmptyState({ kind: 'search', title: t('facet.emptyTitle'), text: t('facet.emptyText'), actionHref: `/facet/authors/${encodeURIComponent(facetValue)}`, actionLabel: t('facet.toCatalog') });
  const outsideInner = `
    ${controls}
    ${outsideBatch ? renderBatchDownloadToolbar({ adhoc: true }, { user }) : ''}
    <div class="list-context-hint list-context-hint-spacious">${escapeHtml(t('facet.inSectionCount'))} <strong>${formatLocaleInt(Math.max(0, Math.floor(Number(total) || 0)))}</strong> ${plural('book', total)}</div>
    ${booksBlock}
  `;
  const content = outsideBatch ? `<div class="batch-select-scope">${outsideInner}</div>` : outsideInner;
  const sectionPath = breadcrumbs[1]?.href || '/authors';
  return pageShell({
    title,
    content,
    user,
    stats,
    indexStatus,
    breadcrumbs,

    currentPath: sectionPath,
    csrfToken,
    readBookIds
  });
}
