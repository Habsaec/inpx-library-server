/**
 * Book detail and favorites templates.
 */
import { GENRE_LABELS } from '../../genre-map.js';
import { seriesCatalogKey } from '../../catalog-normalize.js';
import {
  escapeHtml, coverAlt, sanitizeHtml, csrfHiddenField, pageShell,
  renderBookGrid, renderFavoriteBookGrid,
  renderPagination, renderSortControl, renderEmptyState,
  renderDownloadMenu, renderBatchDownloadToolbar,
  renderAlert, renderFavoritesNav, renderListRemoveBtn,
  bookIdDataAttr, firstAuthorValue, canSendToEmailInUi, renderAuthorLinks,
  READ_CHECK_SVG, readActionLabel, guestSamplesOnly,
  bookPagePath, readPagePath, apiBookPath, renderCoverFallbackImage, renderCoverRatingBadge,
  t, tp, plural, countLabel, formatLocaleInt,
  formatAuthorLabel, authorInitials, formatLanguageLabel, formatGenreLabel, parseGenreCodes
} from '../shared.js';

/** «Ваша оценка» under the book title: 5 stars, clicking the current one clears it (→ «Мои оценки»). */
function renderMyRating(bookId, rating = 0) {
  const value = Math.max(0, Math.min(5, Math.floor(Number(rating) || 0)));
  const stars = [1, 2, 3, 4, 5].map((n) => `<button type="button" class="my-rating-star${n <= value ? ' is-on' : ''}" data-my-rating-value="${n}" aria-pressed="${n <= value ? 'true' : 'false'}" aria-label="${escapeHtml(tp('book.rateStars', { n }))}" title="${escapeHtml(tp('book.rateStars', { n }))}">★</button>`).join('');
  return `<div class="book-my-rating" ${bookIdDataAttr(bookId)} data-my-rating="${value}" role="group" aria-label="${escapeHtml(t('book.myRating'))}">
            <span class="book-my-rating-label">${escapeHtml(t('book.myRating'))}</span>${stars}
          </div>`;
}

function renderWorkTitles(titles = []) {
  if (!titles.length) return '';
  const names = titles.map(escapeHtml);
  const first = `<strong>${escapeHtml(t('book.works'))}</strong> ${names.slice(0, 3).join(' · ')}`;
  if (names.length <= 3) return `<div class="book-works">${first}</div>`;
  return `<details class="book-works"><summary>${first} <span class="muted">${escapeHtml(tp('book.moreItems', { n: names.length - 3 }))}<span class="author-inline-arrow"></span></span></summary>
    ${names.slice(3).join(' · ')}</details>`;
}

function editorList(field, values, labelKey, addKey, removeKey) {
  const label = escapeHtml(t(labelKey));
  const placeholder = field === 'workTitles' ? escapeHtml(t('book.workTitle')) : label;
  const number = escapeHtml(t('book.edit.labelSeriesNo'));
  const row = (value) => {
    const name = field === 'series' ? value.name : value;
    return `<div class="book-edit-row${field === 'series' ? ' book-series-row' : ''}">
      <input type="text" name="${field}" aria-label="${placeholder}" placeholder="${placeholder}" value="${escapeHtml(field === 'authors' ? formatAuthorLabel(name) : name)}">
      ${field === 'authors' ? `<input type="hidden" name="originalAuthor" value="${escapeHtml(name)}">` : ''}
      ${field === 'series' ? `<input type="text" name="seriesNo" aria-label="${number}" placeholder="${number}" value="${escapeHtml(value.seriesNo ?? '')}">` : ''}
      <button class="button" type="button" data-edit-remove aria-label="${escapeHtml(t(removeKey))}">×</button>
    </div>`;
  };
  return `<div class="book-edit-field book-list-editor" role="group" aria-labelledby="${field}-label">
    <label id="${field}-label">${label}</label>
    ${field === 'workTitles' ? '<input type="hidden" name="workTitles" value="">' : ''}
    <div data-edit-rows>${values.map(row).join('')}</div>
    <template>${row(field === 'series' ? { name: '' } : '', 0)}</template>
    <button type="button" class="button" data-edit-add="${field}">+ ${escapeHtml(t(addKey))}</button>
    ${field === 'workTitles' ? `<span class="book-edit-hint">${escapeHtml(t('book.workHint'))}</span>` : ''}
  </div>`;
}

function editSeries(book) {
  const rows = new Map();
  if (book.series) rows.set(seriesCatalogKey(book.series), { name: book.series, seriesNo: book.seriesNo });
  for (const item of book.seriesList || []) {
    const name = item.displayName || item.name;
    const key = seriesCatalogKey(name);
    if (!rows.has(key)) rows.set(key, { name, seriesNo: item.seriesNo });
  }
  return [...rows.values()];
}

function genreEditor(genres) {
  const remove = escapeHtml(t('book.edit.removeGenre'));
  const chip = (code) => `<button class="button" type="button" data-genre-chip title="${remove}">
    <input type="hidden" name="genres" value="${escapeHtml(code)}"><span>${escapeHtml(formatGenreLabel(code))}</span> ×</button>`;
  return `<div class="book-edit-field book-genre-editor">
    <label for="edit-genres">${escapeHtml(t('book.edit.labelGenres'))}</label>
    <div data-genre-chips>${genres.map(chip).join('')}</div>
    <template>${chip('')}</template>
    <div class="book-edit-row">
      <input id="edit-genres" type="search" autocomplete="off" placeholder="${escapeHtml(t('book.edit.genreSearch'))}">
      <button class="button" type="button" data-add-genre aria-label="${escapeHtml(t('book.edit.addGenre'))}">+</button>
    </div>
    <div data-genre-options="${escapeHtml(JSON.stringify(Object.keys(GENRE_LABELS).map(code => [code, formatGenreLabel(code)])))}" hidden></div>
  </div>`;
}

function renderEditions(book, editions) {
  if (editions.length < 2) return '';
  const label = (item, index) => [
    '#' + (index + 1), String(item.ext || '').toUpperCase(), item.lang?.toUpperCase(),
    item.date, item.size ? formatLocaleInt(Math.ceil(item.size / 1024)) + ' KB' : '',
    item.series, item.seriesNo
  ].filter(Boolean).join(' · ');
  const current = editions.findIndex(item => item.id === book.id);
  if (current < 0) return '';
  return `<details class="book-editions">
    <summary><strong>${escapeHtml(t('book.editions'))} · ${editions.length}</strong> — ${escapeHtml(label(book, current))}</summary>
    ${editions.map((item, index) => `<a href="${bookPagePath(item.id)}"${item.id === book.id ? ' aria-current="page"' : ''}>${escapeHtml(label(item, index))}</a>`).join('')}
  </details>`;
}

function renderEditHelp(book) {
  const hint = action => `<p><strong>${escapeHtml(t('book.edit.' + action))}</strong> — ${escapeHtml(t('book.edit.' + action + 'Hint'))}</p>`;
  return `<div class="book-edit-help">
    ${hint('save')}
    ${['fb2', 'epub'].includes(book.ext) ? `
      ${hint('copy')}
      ${book.canWriteSource ? hint('file') : `<p>${escapeHtml(t('book.edit.readOnlyHint'))}</p>`}
      <p>${escapeHtml(t('book.edit.deliveryHint'))}</p>
      <p>${escapeHtml(t('book.edit.limitsHint'))}</p>` : ''}
  </div>`;
}

export function renderBook({
  book, editions = [],
  details,
  bookmarked,
  isRead = false,
  wantToRead = false,
  myRating = 0,
  readProgress = 0,
  user,
  stats,
  indexStatus,
  similarBooks = null,
  csrfToken = '',
  authorBioHtml = '',
  authorPortraitUrl = '',
  illustrationUrls = [],
  flash = '',
  readBookIds = null,
  telegramSendAvailable = false,
  fantlabEnabled = false,
  litresEnabled = false
}) {
  const similar = similarBooks || { title: t('book.similar'), items: [] };
  const isAuthenticated = Boolean(user?.username);
  /* A stored cover tone means the server has already seen a real cover (the details may not know yet). */
  const hasRealCover = Boolean(book.hasCustomCover || details?.cover?.data?.length || details?.cover?.hasData || book.coverLqip);
  const primaryAuthor = book.authorsList?.[0] || firstAuthorValue(book.authors);
  const genreCodesSummary = book.genres ? parseGenreCodes(book.genres).slice(0, 3) : [];
  const genreSummaryHtml = genreCodesSummary.length
    ? genreCodesSummary.map((code) => `<a href="/facet/genres/${encodeURIComponent(code)}">${escapeHtml(formatGenreLabel(code))}</a>`).join(', ')
    : '';
  const seriesList = book.seriesList || [];
  const seriesAuthorParam = primaryAuthor ? `?author=${encodeURIComponent(primaryAuthor)}` : '';
  const seriesSummaryHtml = seriesList.length
    ? seriesList.map((s) => `<a href="/facet/series/${encodeURIComponent(s.name)}${seriesAuthorParam}">${escapeHtml(s.displayName || s.name)}${s.seriesNo ? ` #${escapeHtml(s.seriesNo)}` : ''}</a>`).join(', ')
    : '';
  const primarySeries = seriesList[0] || null;
  const summaryBits = [
    seriesSummaryHtml,
    /* `book.lang || 'unknown'` is never empty, so this link is always rendered — the old ternary
       kept a dead `: ''` branch that only looked like a conditional. */
    `<a href="/facet/languages/${encodeURIComponent(book.lang || 'unknown')}">${escapeHtml(formatLanguageLabel(book.lang || 'unknown'))}</a>`,
    // Source format only: INPX SIZE matches neither the archive entry nor the delivered
    // file (Flibusta sidecar images are merged back into FB2/EPUB on download).
    book.ext ? escapeHtml(String(book.ext).toUpperCase()) : '',
    details?.publishYear ? `<span data-publish-year title="${escapeHtml(t('book.publishYearHint'))}">${escapeHtml(String(details.publishYear))}</span>` : '',
    details?.isbn ? `<span data-publish-isbn>ISBN&nbsp;${escapeHtml(details.isbn)}</span>` : '',
    genreSummaryHtml
  ].filter(Boolean);
  // Flibusta SSR does not open the archive and old cache rows lack it: app.js asks /publish-info.
  const publishInfoLazy = !details?.metaResolved && String(book.ext || '').toLowerCase() === 'fb2';
  const parentLibraryHref = primarySeries ? `/facet/series/${encodeURIComponent(primarySeries.name)}${seriesAuthorParam}` : primaryAuthor ? `/facet/authors/${encodeURIComponent(primaryAuthor)}` : '/library/recent';
  const parentLibraryLabel = primarySeries
    ? tp('book.seriesPrefix', { name: primarySeries.displayName || primarySeries.name })
    : primaryAuthor
      ? tp('book.authorPrefix', { name: formatAuthorLabel(book.authors) })
      : t('nav.recent');
  /* The reader opens in a new tab; announce it in the accessible name (WCAG 3.2.5 / G201). */
  const readLabel = readActionLabel(user, book, readProgress > 0 && !isRead ? 'home.shelfContinue' : 'home.heroReadBook');
  const readBookLabel = `${readLabel} ${t('common.newTab')}`;
  const sampleLoginCta = !readLabel && guestSamplesOnly(user);
  const content = `
    <section class="book-detail-shell${/^#[0-9a-f]{6}$/.test(String(book.coverColor || '')) ? ' has-cover-tone' : ''}" style="--detail-cover:url('${escapeHtml(apiBookPath(book.id, 'cover-thumb'))}')${/^#[0-9a-f]{6}$/.test(String(book.coverColor || '')) ? `;--cover-tone:${book.coverColor}` : ''}">
      <div class="book-detail-main card-detail-panel">
        <div class="book-detail-cover book-3d" ${bookIdDataAttr(book.id)}><div class="book-3d-body">
          <div class="cover ${hasRealCover ? '' : 'cover-fallback-active'}">
            <img class="cover-image" loading="eager" decoding="async" fetchpriority="high" data-img-loaded-class="is-loaded" src="${apiBookPath(book.id, 'cover-thumb')}" data-cover-src="${apiBookPath(book.id, 'cover-thumb')}" data-full-cover-src="${apiBookPath(book.id, 'cover')}" alt="${escapeHtml(coverAlt(book))}">
            <span class="cover-fallback" aria-hidden="${hasRealCover ? 'true' : 'false'}">
              ${renderCoverFallbackImage()}
              <span class="cover-fallback-overlay"></span>
              <span class="cover-fallback-copy">
                <span class="cover-fallback-title">${escapeHtml(book.title)}</span>
                <span class="cover-fallback-author">${escapeHtml(formatAuthorLabel(book.authors) || t('book.authorUnknown'))}</span>
              </span>
            </span>
            ${renderCoverRatingBadge(book.libRate)}
            ${isRead ? `<span class="read-badge" role="img" aria-label="${escapeHtml(t('book.markedRead'))}"></span>` : ''}
          </div>
        </div></div>
        <div class="book-detail-content">
          ${isAuthenticated ? `<div class="book-detail-corner-actions">
            ${isRead ? '' : `<button class="book-detail-icon-action book-detail-want-action ${wantToRead ? 'is-active' : ''}" type="button" ${bookIdDataAttr(book.id)} data-want-button="1" aria-pressed="${wantToRead ? 'true' : 'false'}" aria-label="${escapeHtml(wantToRead ? t('book.inWant') : t('book.addWant'))}" title="${escapeHtml(wantToRead ? t('book.inWant') : t('book.addWant'))}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3.8h10a.8.8 0 0 1 .8.8v15.6L12 16.4l-5.8 3.8V4.6a.8.8 0 0 1 .8-.8z"/></svg></button>`}
            <button class="book-detail-icon-action book-detail-read-action ${isRead ? 'is-active' : ''}" type="button" ${bookIdDataAttr(book.id)} data-read-button="1" aria-pressed="${isRead ? 'true' : 'false'}" aria-label="${escapeHtml(isRead ? t('book.markedRead') : t('book.markRead'))}" title="${escapeHtml(isRead ? t('book.markedRead') : t('book.markRead'))}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5 9.2 16.7 19 7"/></svg></button>
            <button class="book-detail-icon-action book-detail-bookmark-action ${bookmarked ? 'is-active' : ''}" type="button" ${bookIdDataAttr(book.id)} data-bookmark-button="1" aria-pressed="${bookmarked ? 'true' : 'false'}" aria-label="${escapeHtml(bookmarked ? t('book.inFavorite') : t('book.addFavorite'))}" title="${escapeHtml(bookmarked ? t('book.inFavorite') : t('book.addFavorite'))}" ${bookmarked ? 'data-active-favorite="true"' : ''}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20.4s-6.8-4.2-6.8-8.8A3.8 3.8 0 0 1 12 8.1a3.8 3.8 0 0 1 6.8 3.5c0 4.6-6.8 8.8-6.8 8.8z"/></svg></button>
            <button class="book-detail-icon-action book-detail-shelf-action" type="button" ${bookIdDataAttr(book.id)} data-add-to-shelf="1" aria-label="${escapeHtml(t('book.toShelf'))}" title="${escapeHtml(t('book.toShelf'))}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 19h16"/><path d="M6.5 19V8.2c0-.7.6-1.2 1.3-1.2H10V19"/><path d="M10 19V6.2c0-.7.6-1.2 1.3-1.2H14V19"/><path d="M14 19V9.2c0-.7.6-1.2 1.3-1.2H18V19"/></svg></button>
          </div>` : ''}
          <h1 class="book-detail-title">${escapeHtml(book.title)}${Number(book.deleted) ? ` <span class="deleted-badge deleted-badge--inline" title="${escapeHtml(t('book.deletedHint'))}">${escapeHtml(t('book.deletedBadge'))}</span>` : ''}</h1>
          ${book.writeStatus && (!book.writeStatus.done || book.writeStatus.failed) ? `<div class="book-write-status" role="status" data-write-id="${escapeHtml(book.writeStatus.id)}" data-state="${book.writeStatus.failed ? 'error' : 'pending'}">
            <span class="btn-spinner" aria-hidden="true"></span><span>${escapeHtml(book.writeStatus.message)}</span>
          </div>` : ''}
          ${Number(book.deleted) ? `<p class="muted book-deleted-note">${escapeHtml(t('book.deletedHint'))}</p>` : ''}
          <div class="author">${book.authors ? renderAuthorLinks(book.authorsList, { limit: 3, bookAuthors: book.authors, inlineExpand: true }) : escapeHtml(t('book.authorUnknown'))}</div>
          ${renderWorkTitles(book.workTitles)}
          ${summaryBits.length || publishInfoLazy ? `<div class="book-detail-summary"${publishInfoLazy ? ` data-publish-info-for="${encodeURIComponent(String(book.id))}" data-publish-year-hint="${escapeHtml(t('book.publishYearHint'))}"` : ''}>${summaryBits.join('<span class="book-detail-sep">·</span>')}</div>` : ''}
          ${renderEditions(book, editions)}
          ${isAuthenticated ? renderMyRating(book.id, myRating) : ''}
          ${readProgress > 0 && !isRead ? `<div class="book-detail-progress"><div class="read-progress-bar" role="progressbar" aria-valuenow="${Math.round(readProgress)}" aria-valuemin="0" aria-valuemax="100"><div class="read-progress-fill" style="width:${Math.round(readProgress)}%"></div></div><span class="read-progress-label">${escapeHtml(tp('book.progressLabel', { n: Math.round(readProgress) }))}</span></div>` : ''}
          ${
            details.annotationIsHtml && String(details.annotation || '').trim()
              ? `<div class="book-detail-annotation book-detail-annotation--html">${sanitizeHtml(details.annotation)}</div>`
              : String(details.annotation || '').trim()
                ? `<p class="book-detail-annotation">${escapeHtml(details.annotation)}</p>`
                : ''
          }
          <div class="actions actions-primary">
            ${readLabel ? `<a href="${readPagePath(book.id)}" class="button button-primary" target="_blank" rel="noopener noreferrer" title="${escapeHtml(readBookLabel)}" aria-label="${escapeHtml(readBookLabel)}"><svg class="button-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>${escapeHtml(readLabel)}</a>` : ''}
            ${sampleLoginCta ? `<a href="/login" class="button button-primary">${escapeHtml(t('nav.login'))}</a>` : ''}
            ${renderDownloadMenu(book, { accent: true, user })}
            ${(() => {
              const sendItems = [
                isAuthenticated && canSendToEmailInUi(user) ? `<button type="button" class="download-format-link" ${bookIdDataAttr(book.id)} data-send-to-ereader="1">${escapeHtml(t('book.toEmail'))}</button>` : '',
                isAuthenticated && telegramSendAvailable ? `<button type="button" class="download-format-link" ${bookIdDataAttr(book.id)} data-send-to-telegram="1">${escapeHtml(t('telegram.sendToTelegram'))}</button>` : ''
              ].filter(Boolean);
              return sendItems.length
                ? `<details class="download-menu book-detail-send-menu"><summary class="button download-menu-trigger">${escapeHtml(t('book.send'))}</summary><div class="download-menu-popover">${sendItems.join('')}</div></details>`
                : '';
            })()}
          </div>
          ${sampleLoginCta ? `<p class="muted">${escapeHtml(t('book.sampleUnavailable'))}</p>` : ''}
          <div class="book-detail-review-mount" data-book-review-mount data-book-review-for="${encodeURIComponent(String(book.id))}" data-review-heading="${escapeHtml(t('book.review'))}" hidden aria-hidden="true"></div>
          ${
            isAuthenticated && (fantlabEnabled || litresEnabled)
              ? `<section class="book-detail-side-block book-fantlab" data-fantlab-root data-fantlab-for="${encodeURIComponent(String(book.id))}" data-fantlab-enabled="${fantlabEnabled ? '1' : '0'}" data-litres-enabled="${litresEnabled ? '1' : '0'}" data-fantlab-can-link="1"><div class="book-fantlab-topbar"><div class="book-fantlab-tabs" role="tablist"><button type="button" role="tab" aria-selected="false" aria-expanded="false" class="book-fantlab-tab" data-fantlab-tab="local" hidden>${escapeHtml(t('book.review'))}</button>${fantlabEnabled ? `<button type="button" role="tab" aria-selected="false" aria-expanded="false" class="book-fantlab-tab" data-fantlab-tab="fantlab">${escapeHtml(t('book.fantlab.tabFantlab'))}</button>` : ''}${litresEnabled ? `<button type="button" role="tab" aria-selected="false" aria-expanded="false" class="book-fantlab-tab" data-fantlab-tab="litres">${escapeHtml(t('book.fantlab.tabLitres'))}</button>` : ''}</div><div class="book-fantlab-top-rating" data-fantlab-top-rating></div></div><div class="book-fantlab-body" data-fantlab-body hidden></div></section>`
              : ''
          }
          ${
            illustrationUrls.length
              ? `<section class="book-detail-side-block book-detail-illustrations"><details class="book-detail-disclosure book-detail-illustrations-disclosure"><summary><span class="book-detail-disclosure-title">${escapeHtml(t('book.illustrations'))}</span><span class="book-detail-disclosure-note">${formatLocaleInt(illustrationUrls.length)}</span></summary><div class="book-detail-illustrations-strip">${illustrationUrls.map((it, idx) => `<a href="${escapeHtml(it.url)}" data-illustration-link data-illustration-index="${idx}"><img src="${escapeHtml(it.url)}" alt="" loading="lazy"></a>`).join('')}</div></details></section>`
              : ''
          }
        </div>
        ${user?.role === 'admin' ? `<details class="book-edit-disclosure book-edit-disclosure--inline">
          <summary class="book-edit-summary book-edit-summary--inline book-detail-icon-action" title="${escapeHtml(t('book.edit.title'))}" aria-label="${escapeHtml(t('book.edit.title'))}">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
        </summary>
        <form class="book-edit-form" data-ajax action="${bookPagePath(book.id, '/edit')}" method="post">
          ${csrfHiddenField(csrfToken)}
          <div class="book-edit-cover" data-disconnected="${escapeHtml(t('book.edit.disconnected'))}" data-invalid="${escapeHtml(t('book.edit.coverInvalid'))}" data-failed="${escapeHtml(t('book.edit.coverFailed'))}">
            <img hidden alt="${escapeHtml(t('book.edit.coverPreview'))}">
            <div>
              <input type="file" hidden accept="image/jpeg,image/png,image/webp">
              <input type="hidden" name="resetCover" value="1" disabled>
              <button type="button" class="button" data-cover-pick>${escapeHtml(t(hasRealCover ? 'book.edit.coverReplace' : 'book.edit.coverSet'))}</button>
              ${book.hasCustomCover ? `<button type="button" class="button" data-cover-restore>${escapeHtml(t('book.edit.coverRestore'))}</button>` : ''}
              <button type="button" class="button" data-cover-undo hidden>${escapeHtml(t('book.edit.coverUndo'))}</button>
              <div class="book-edit-hint">${escapeHtml(t('book.edit.coverHint'))}</div>
              <div role="status" hidden>${escapeHtml(t('book.edit.coverPending'))}</div>
              <div role="alert"></div>
            </div>
          </div>
          <div class="book-edit-grid">
            <div class="book-edit-field book-edit-wide">
              <label for="edit-title">${escapeHtml(t('book.edit.labelTitle'))}</label>
              <input type="text" id="edit-title" name="title" value="${escapeHtml(book.title)}" required>
            </div>
            ${editorList('workTitles', book.workTitles || [], 'book.works', 'book.addWork', 'book.removeWork')}
            ${editorList('authors', book.authorsList || [], 'book.edit.labelAuthors', 'book.edit.addAuthor', 'book.edit.removeAuthor')}
            ${editorList('series', editSeries(book), 'book.edit.labelSeries', 'book.edit.addSeries', 'book.edit.removeSeries')}
            ${genreEditor(parseGenreCodes(book.genres))}
            <div class="book-edit-field">
              <label for="edit-lang">${escapeHtml(t('book.edit.labelLang'))}</label>
              <input type="text" id="edit-lang" list="book-language-codes" name="lang" value="${escapeHtml(book.lang || '')}" class="book-edit-short">
              <datalist id="book-language-codes">${['ru','en','uk','be','de','fr','es','it','pl','pt','zh','ja'].map(code => `<option value="${code}"></option>`).join('')}</datalist>
            </div>
            <div class="book-edit-field">
              <label for="edit-date">${escapeHtml(t('book.edit.labelDate'))}</label>
              <input type="text" id="edit-date" name="date" value="${escapeHtml(book.date || '')}" class="book-edit-short">
            </div>
            <div class="book-edit-field">
              <label for="edit-keywords">${escapeHtml(t('book.edit.labelKeywords'))}</label>
              <input type="text" id="edit-keywords" name="keywords" value="${escapeHtml(book.keywords || '')}">
            </div>
            <div class="book-edit-field">
              <label for="edit-lib-rate">${escapeHtml(t('book.edit.labelLibRate'))}</label>
              <input type="number" id="edit-lib-rate" name="libRate" value="${escapeHtml(String(book.libRate || ''))}" min="0" max="5" step="1" class="book-edit-short">
            </div>
          </div>
          ${renderEditHelp(book)}
          <div class="book-edit-actions">
            <button type="submit" class="button-primary">${escapeHtml(t('book.edit.save'))}</button>
            ${['fb2','epub'].includes(book.ext) ? `<button type="submit" class="button" name="editMode" value="copy">${escapeHtml(t('book.edit.copy'))}</button>` : ''}
            ${book.canWriteSource ? `<button type="submit" class="button" name="editMode" value="file" data-confirm-danger data-confirm="${escapeHtml(t('book.edit.confirm'))}">${escapeHtml(t('book.edit.file'))}</button>` : ''}
            <button type="button" class="button" data-book-edit-cancel>${escapeHtml(t('common.cancel'))}</button>
          </div>
        </form>
        </details>` : ''}
      </div>
    </section>
    ${user?.role === 'admin' && flash ? `<section class="book-edit-flash">${renderAlert('success', flash)}</section>` : ''}
    <section class="library-shelf library-shelf-secondary book-detail-related-shelf">
      <div class="section-title">
        <h2>${escapeHtml(similar.title || t('book.similar'))}</h2>
      </div>
      ${similar.items?.length ? renderBookGrid(similar.items, { isAuthenticated, batchSelect: false, user, readBookIds }) : renderEmptyState({ title: similar.emptyTitle || t('book.similarEmptyTitle'), text: similar.emptyText || t('book.similarEmptyText') })}
    </section>`;
  return pageShell({ title: book.title, content, user, stats, indexStatus, breadcrumbs: [{ label: t('nav.home'), href: '/' }, { label: parentLibraryLabel, href: parentLibraryHref }, { label: book.title }], currentPath: '', csrfToken, readBookIds });
}


function favoritesPaginationBase(view, sort, order) {
  const params = new URLSearchParams({ view, sort });
  if (order) params.set('order', order);
  return `/favorites?${params.toString()}`;
}

export function renderFavorites({
  books = [], readBooks = [], authors = [], series = [],
  view = 'books', sort = 'title', order = '', page = 1, pageSize = 24, total = 0,
  user, stats, indexStatus, csrfToken = '', readBookIds = null, readSeriesNames = null, userStats = null
}) {
  const navCounts = userStats ? {
    books: userStats.bookmarkCount,
    authors: userStats.favoriteAuthorsCount,
    series: userStats.favoriteSeriesCount,
    shelves: (Number(userStats.shelvesCount) || 0) + (Number(userStats.smartShelvesCount) || 0),
    read: userStats.readBooksCount
  } : null;
  const currentView = ['books', 'read', 'authors', 'series'].includes(view) ? view : 'books';
  const totalN = Math.max(0, Math.floor(Number(total) || 0));
  const pageHint = totalN > 0 && (currentView === 'books' || currentView === 'read')
    ? `<div class="list-context-hint list-context-hint-spacious">${escapeHtml(t('library.countInSection'))}: <strong>${formatLocaleInt(totalN)}</strong> ${plural('book', totalN)}${page > 1 ? ` ${escapeHtml(t('library.pageSep'))} <strong>${formatLocaleInt(page)}</strong>` : ''}</div>`
    : '';
  const booksPagination = totalN > pageSize
    ? renderPagination(favoritesPaginationBase('books', sort, order), page, pageSize, totalN)
    : '';
  const readPagination = totalN > pageSize
    ? renderPagination(favoritesPaginationBase('read', sort, order), page, pageSize, totalN)
    : '';
  const bookSortOptions = [
    { value: 'date', label: t('sort.byDateAdded') },
    { value: 'title', label: t('sort.byTitle') },
    { value: 'author', label: t('sort.byAuthor') },
    { value: 'rating', label: t('sort.byRating') }
  ];
  const entitySortOptions = [
    { value: 'date', label: t('sort.byDateAdded') },
    { value: 'name', label: t('sort.byName') },
    { value: 'count', label: t('sort.byBookCountAlt') }
  ];
  const booksSection = `
    <section class="library-shelf library-shelf-secondary favorites-section favorites-section-books">
      <div class="section-title">
        <h2>${escapeHtml(t('favorites.books'))}</h2>
        ${books.length ? `<div class="actions">${renderSortControl({ action: '/favorites', sort, order, options: bookSortOptions, extraHidden: { view: 'books' } })}</div>` : ''}
      </div>
      ${pageHint}
      ${books.length ? `<div class="batch-select-scope">${renderBatchDownloadToolbar({ adhoc: true }, { user })}${renderFavoriteBookGrid(books, { batchSelect: true, user, readBookIds, eagerCount: 6 })}</div>${booksPagination}` : renderEmptyState({ kind: 'heart', title: t('favorites.emptyBooksTitle'), text: t('favorites.emptyBooksText'), actionHref: '/catalog', actionLabel: t('favorites.toCatalog'), secondaryHref: '/library/recent', secondaryLabel: t('library.openRecent') })}
    </section>`;
  const readSection = `
    <section class="library-shelf library-shelf-secondary favorites-section favorites-section-books">
      <div class="section-title">
        <h2>${escapeHtml(t('favorites.read'))}</h2>
        ${readBooks.length ? `<div class="actions">${renderSortControl({ action: '/favorites', sort, order, options: bookSortOptions, extraHidden: { view: 'read' } })}</div>` : ''}
      </div>
      ${pageHint}
      ${readBooks.length ? `<div class="batch-select-scope">${renderBatchDownloadToolbar({ adhoc: true }, { user })}${renderFavoriteBookGrid(readBooks, { batchSelect: true, user, readBookIds, eagerCount: 6 })}</div>${readPagination}` : renderEmptyState({ title: t('favorites.emptyReadTitle'), text: t('favorites.emptyReadText'), actionHref: '/library/continue', actionLabel: t('favorites.emptyReadAction'), secondaryHref: '/catalog', secondaryLabel: t('favorites.toCatalog') })}
    </section>`;
  const authorsSection = `
    <section class="library-shelf library-shelf-secondary favorites-section">
      <div class="section-title">
        <h2>${escapeHtml(t('favorites.authors'))}</h2>
        ${authors.length ? `<div class="actions">${renderSortControl({ action: '/favorites', sort, order, options: entitySortOptions, extraHidden: { view: 'authors' } })}</div>` : ''}
      </div>
      <div class="table-list entity-list favorites-list">
        ${authors.map((item) => {
          const label = formatAuthorLabel(item.displayName || item.name) || item.displayName || item.name;
          const initial = authorInitials(item.name || item.displayName || label);
          const portraitSrc = `/api/authors/portrait?name=${encodeURIComponent(item.name)}`;
          return `
          <div class="table-row account-list-row favorites-row">
            <a class="account-list-row-main favorites-entity-link" href="/facet/authors/${encodeURIComponent(item.name)}">
              <span class="favorites-author-avatar" aria-hidden="true">
                <img class="favorites-author-portrait" src="${escapeHtml(portraitSrc)}" alt="" loading="lazy" data-img-error="remove-parent-fallback">
                <span class="favorites-author-initial">${escapeHtml(initial)}</span>
              </span>
              <span class="favorites-entity-text">
                <strong>${escapeHtml(label)}</strong>
                ${item.bookCount != null ? `<span class="muted">${countLabel('book', item.bookCount)}</span>` : ''}
              </span>
            </a>
            ${renderListRemoveBtn({ extraAttrs: `data-favorite-author="${escapeHtml(item.name)}"` })}
          </div>`;
        }).join('') || renderEmptyState({ kind: 'heart', title: t('favorites.emptyAuthorsTitle'), text: t('favorites.emptyAuthorsText'), actionHref: '/authors', actionLabel: t('favorites.openAuthors') })}
      </div>
    </section>`;
  const seriesSection = `
    <section class="library-shelf library-shelf-secondary favorites-section">
      <div class="section-title">
        <h2>${escapeHtml(t('favorites.series'))}</h2>
        ${series.length ? `<div class="actions">${renderSortControl({ action: '/favorites', sort, order, options: entitySortOptions, extraHidden: { view: 'series' } })}</div>` : ''}
      </div>
      <div class="table-list entity-list favorites-list">
        ${series.map((item) => {
          const previews = Array.isArray(item.previewBookIds) ? item.previewBookIds.slice(0, 6) : [];
          return `
          <div class="table-row account-list-row favorites-row">
            <a class="account-list-row-main shelf-row-info" href="/facet/series/${encodeURIComponent(item.name)}">
              <span class="account-list-row-title">
                <strong>${escapeHtml(item.displayName || item.name)}</strong>
                ${readSeriesNames && readSeriesNames.has(item.name) ? `<span class="read-series-badge">${READ_CHECK_SVG}</span>` : ''}
              </span>
              ${item.bookCount != null ? `<br><span class="muted">${countLabel('book', item.bookCount)}</span>` : ''}
              ${previews.length ? `
                <div class="shelf-covers-preview">
                  ${previews.map((bookId) => `<img class="shelf-cover-thumb" src="${apiBookPath(bookId, 'cover-thumb')}" alt="" loading="lazy" data-img-error="hide">`).join('')}
                </div>
              ` : ''}
            </a>
            ${renderListRemoveBtn({ extraAttrs: `data-favorite-series="${escapeHtml(item.name)}"` })}
          </div>`;
        }).join('') || renderEmptyState({ kind: 'heart', title: t('favorites.emptySeriesTitle'), text: t('favorites.emptySeriesText'), actionHref: '/series', actionLabel: t('favorites.openSeries') })}
      </div>
    </section>`;
  const sectionContent = currentView === 'authors'
    ? authorsSection
    : currentView === 'series'
      ? seriesSection
      : currentView === 'read'
        ? readSection
        : booksSection;
  const content = `
    <div data-favorites-view="${escapeHtml(currentView)}">
    <section class="page-intro page-intro-slim">
      <div class="page-intro-copy">
        <h1>${escapeHtml(t('favorites.title'))}</h1>
        <p>${escapeHtml(t('favorites.subtitle'))}</p>
      </div>
    </section>
    ${renderFavoritesNav(currentView, navCounts)}
    ${sectionContent}
    </div>`;
  return pageShell({ title: t('favorites.title'), content, user, stats, indexStatus, breadcrumbs: [{ label: t('nav.home'), href: '/' }, { label: t('favorites.title') }], currentPath: '/favorites', csrfToken, readBookIds });
}
