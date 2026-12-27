import { formatAuthorLabel, localizeGenreLabel, formatLanguageLabel, parseGenreCodes, getGenreGroup } from '../../genre-map.js';
import { config } from '../../config.js';
import { bookPagePath, readPagePath, apiBookPath } from '../../utils/book-ref.js';
import { attachCoverTones } from '../../services/cover-tones.js';
import { cacheRegistry, resolveClusterCacheBudget } from '../../services/cache-registry.js';
import { t, tp, getLocale, countLabel, formatLocaleInt, formatLocaleDateShort } from '../../i18n.js';
import { formatSingleAuthorName } from '../../inpx.js';
import { getUserDownloadFormat } from '../../db.js';
import { escapeHtml, formatGenreLabel, bookIdDataAttr, bookCardDataAttrs, batchBookIdDataAttr, batchSelectInputAttrs, safeDomIdPart, renderCover, coverToneStyle, firstAuthorValue, renderAuthorLinks, renderSeriesLinks, canDownloadInUi, readActionLabel, canSendToEmailInUi, canSendToTelegramInUi, uniqueBooksById, READ_CHECK_SVG } from './helpers.js';
import { renderDownloadMenu, renderEmptyState, renderBatchDownloadToolbar } from './controls.js';

function renderCardCoverActions(book, downloadHtml = '', sendHtml = '') {
  const more = sendHtml || `<a class="button card-cover-action" href="${bookPagePath(book.id)}">${escapeHtml(t('card.more'))}</a>`;
  return `<div class="card-cover-actions">${downloadHtml || ''}${more}</div>`;
}

export function renderCardCover(book, { readBookIds = null, downloadHtml = '', user = null, eager = false, fetchPriority = '' } = {}) {
  const sendHtml = user ? renderCardSendMenu(book, user) : '';
  return `<div class="card-cover-hit"><div class="card-cover">${renderCover(book, { readBookIds, eager, fetchPriority })}</div>${renderCardCoverActions(book, downloadHtml, sendHtml)}</div>`;
}

/* ── Card HTML fragment cache (M7) ── */
const _cardHtmlCache = new Map();
const CARD_CACHE_MAX = resolveClusterCacheBudget('CARD_CACHE_MAX', 3000, { envMin: 1, scaledMin: 300 });
const CARD_CACHE_TTL = 600_000; // 10 minutes

function _cardCacheKey(book, flags) {
  return `${book.id}|${flags}`;
}

function getCachedCardHtml(key) {
  const cached = _cardHtmlCache.get(key);
  if (cached && Date.now() - cached.ts < CARD_CACHE_TTL) return cached.html;
  if (cached) _cardHtmlCache.delete(key);
  return null;
}

function setCachedCardHtml(key, html) {
  if (_cardHtmlCache.size >= CARD_CACHE_MAX) {
    const firstKey = _cardHtmlCache.keys().next().value;
    if (firstKey !== undefined) _cardHtmlCache.delete(firstKey);
  }
  _cardHtmlCache.set(key, { html, ts: Date.now() });
}

/** Clear all cached card HTML fragments. Call when book metadata is edited. */
export function clearCardHtmlCache() { _cardHtmlCache.clear(); }

cacheRegistry.register('cardHtmlCache', {
  tags: ['catalog', 'covers', 'settings'],
  clear: clearCardHtmlCache,
  stats: () => ({ entries: _cardHtmlCache.size, maxEntries: CARD_CACHE_MAX })
});

/** «Убрать» из «Читаю» (/library/continue): дата и счётчик открытий нужны для «Отменить». */
function renderReadingRemoveButton(book, className) {
  const label = escapeHtml(t('library.removeFromReading'));
  const openCount = Math.max(1, Number(book.openCount) || 1);
  return `<button class="button ${className}" type="button" ${bookIdDataAttr(book.id)} data-reading-remove="1" data-reading-last-opened="${escapeHtml(book.lastOpenedAt || '')}" data-reading-open-count="${openCount}" title="${label}" aria-label="${label}">${escapeHtml(t('book.remove'))}</button>`;
}

/** «Убрать» on /library/want cards and rows (handled by attachWantActions, which toggles the entry off). */
function renderWantRemoveButton(book, className) {
  const label = escapeHtml(t('library.removeFromWant'));
  return `<button class="button ${className}" type="button" ${bookIdDataAttr(book.id)} data-want-button="1" title="${label}" aria-label="${label}">${escapeHtml(t('book.remove'))}</button>`;
}

export function renderBookGrid(items = [], { isAuthenticated = false, lazyDetails = false, batchSelect = false, user = null, hideDownloads = false, readBookIds = null, seriesContext = null, removeReading = false, removeWant = false, eagerCount = 0 } = {}) {
  const uniqueItems = uniqueBooksById(items);
  attachCoverTones(uniqueItems.filter((b) => b && !b.coverColor));
  const effectiveBatch = batchSelect && !hideDownloads;
  const canDl = canDownloadInUi(user);
  const preferredFormat = !hideDownloads && canDl && user?.username ? getUserDownloadFormat(user.username) : '';
  // Flags string encodes rendering-affecting state for cache key
  /* a3: per-card download stays visible alongside batch checkboxes (series / outside-series). */
  const coverUser = hideDownloads ? null : user;
  const sendKey = `${canSendToEmailInUi(coverUser) ? 'e' : ''}${canSendToTelegramInUi(coverUser) ? 't' : ''}`;
  const flags = `${getLocale()}|${effectiveBatch ? '1' : '0'}${hideDownloads ? '1' : '0'}${canDl ? '1' : '0'}${seriesContext ? 's' : ''}|${sendKey}|pf:${preferredFormat}|a5`;
  const batchCb = (book) =>
    effectiveBatch
      ? `<label class="batch-select-hit" title="${escapeHtml(t('batch.selectTitle'))}"><input type="checkbox" class="batch-select-cb" ${batchSelectInputAttrs(book.id)} ${batchBookIdDataAttr(book.id)} aria-label="${escapeHtml(t('batch.selectAria'))}"></label>`
      : '';
  return `
    <div class="grid">
      ${uniqueItems.map((book, idx) => {
    const isRead = readBookIds && readBookIds.has(book.id);
    const eager = idx < eagerCount;
    const fetchPriority = eager && idx < 2 ? 'high' : '';
    const loadTier = fetchPriority ? '2' : (eager ? '1' : '0');
    /* readProgress входит в ключ кеша: иначе HTML карточки, отрендеренный
       без прогресса (на каталоге), переиспользуется на /library/continue,
       где прогресс реально присутствует — и полоска не появляется. */
    const progressKey = Math.round(Number(book.readProgress) || 0);
    const cacheKey = _cardCacheKey(book, `s${book.sentToEreader ? 1 : 0}|e${book.editionCount || 0}|l${loadTier}|${flags}${isRead ? '1' : '0'}${book.libRate || 0}|p${progressKey}|d${Number(book.deleted) ? 1 : 0}|t${book.coverColor ? 1 : 0}`);
    // The reading page card embeds per-user open history, so it is never shared through the cache.
    const cached = removeReading || removeWant ? null : getCachedCardHtml(cacheKey);
    if (cached) return cached;
    const cardDl = hideDownloads ? '' : renderDownloadMenu(book, { compact: true, user, preferredFormat });
    const seriesInfo = seriesContext
      ? (book.seriesList?.find((s) => s.name === seriesContext) || null)
      : null;
    const titlePrefix = seriesInfo?.seriesNo ? `${escapeHtml(String(seriesInfo.seriesNo))}. ` : '';
    const showSeries = !seriesContext && book.seriesList?.length;
    const langBadgeHtml = renderBookLangBadge(book);
    const metaBadges = [
      book.editionCount > 1 ? `<a class="edition-count" href="${bookPagePath(book.id)}">${escapeHtml(t('book.editions'))} · ${book.editionCount}</a>` : '',
      book.sentToEreader ? `<span class="ereader-sent">✓ ${escapeHtml(t('yearReview.sent'))}</span>` : '',
      langBadgeHtml ? `<span class="card-lang">${langBadgeHtml}</span>` : ''
    ].filter(Boolean).join('');
    const html = `
        <article class="card" ${bookCardDataAttrs(book.id)}>
          ${batchCb(book)}
          ${renderCardCover(book, { readBookIds, downloadHtml: cardDl, user: coverUser, eager, fetchPriority })}
          <div class="meta">
            <h3><a href="${bookPagePath(book.id)}">${titlePrefix}${escapeHtml(book.title)}</a></h3>
            <div class="author">${book.authors ? renderAuthorLinks(book.authorsList, { limit: 1, bookAuthors: book.authors, popoverId: `card-a-${book.id}` }) : escapeHtml(t('book.authorUnknown'))}</div>
            ${showSeries ? `<div class="card-series">${renderSeriesLinks(book.seriesList, { limit: 1, popoverId: `card-s-${book.id}`, firstAuthor: book.authorsList?.[0] || firstAuthorValue(book.authors) })}</div>` : ''}
            ${metaBadges ? `<div class="card-meta-badges">${metaBadges}</div>` : ''}
            ${book.readProgress > 0 ? `<div class="card-read-progress"><div class="read-progress-bar" role="progressbar" aria-valuenow="${Math.round(book.readProgress)}" aria-valuemin="0" aria-valuemax="100"><div class="read-progress-fill" style="width:${Math.round(book.readProgress)}%"></div></div><span class="read-progress-label">${Math.round(book.readProgress)}%</span></div>` : ''}
            ${removeReading ? `<div class="card-actions card-actions-favorites">${renderReadingRemoveButton(book, 'card-remove-reading-action')}</div>` : ''}
            ${removeWant ? `<div class="card-actions card-actions-favorites">${renderWantRemoveButton(book, 'card-remove-reading-action')}</div>` : ''}
          </div>
        </article>`;
    if (!removeReading && !removeWant) setCachedCardHtml(cacheKey, html);
    return html;
  }).join('')}
    </div>`;
}

export function renderFavoriteBookGrid(items = [], { batchSelect = false, user = null, readBookIds = null, seriesContext = null, eagerCount = 0 } = {}) {
  const uniqueItems = uniqueBooksById(items);
  const preferredFormat = canDownloadInUi(user) && user?.username ? getUserDownloadFormat(user.username) : '';
  const batchCb = (book) =>
    batchSelect
      ? `<label class="batch-select-hit" title="${escapeHtml(t('batch.selectTitle'))}"><input type="checkbox" class="batch-select-cb" ${batchSelectInputAttrs(book.id)} ${batchBookIdDataAttr(book.id)} aria-label="${escapeHtml(t('batch.selectAria'))}"></label>`
      : '';
  return `
    <div class="grid">
      ${uniqueItems.map((book, idx) => {
    const eager = idx < eagerCount;
    const fetchPriority = eager && idx < 2 ? 'high' : '';
    const seriesInfo = seriesContext
      ? (book.seriesList?.find((s) => s.name === seriesContext) || null)
      : null;
    const titlePrefix = seriesInfo?.seriesNo ? `${escapeHtml(String(seriesInfo.seriesNo))}. ` : '';
    const showSeries = !seriesContext && book.seriesList?.length;
    return `
        <article class="card" ${bookCardDataAttrs(book.id)}>
          ${batchCb(book)}
          ${renderCardCover(book, { readBookIds, downloadHtml: renderDownloadMenu(book, { compact: true, user, preferredFormat }), user, eager, fetchPriority })}
          <div class="meta">
            <h3><a href="${bookPagePath(book.id)}">${titlePrefix}${escapeHtml(book.title)}</a></h3>
            <div class="author">${book.authors ? renderAuthorLinks(book.authorsList, { limit: 1, bookAuthors: book.authors, popoverId: `fav-a-${book.id}` }) : escapeHtml(t('book.authorUnknown'))}</div>
            ${renderBookLangBadge(book) ? `<div class="card-lang">${renderBookLangBadge(book)}</div>` : ''}
            ${showSeries ? `<div class="card-series">${renderSeriesLinks(book.seriesList, { limit: 1, popoverId: `card-s-${book.id}`, firstAuthor: book.authorsList?.[0] || firstAuthorValue(book.authors) })}</div>` : ''}
            <div class="card-actions card-actions-favorites">
              <button class="button card-remove-favorite-action" type="button" ${bookIdDataAttr(book.id)} data-bookmark-button="1">${escapeHtml(t('book.remove'))}</button>
            </div>
          </div>
        </article>`;
  }).join('')}
    </div>`;
}

/** Stable djb2-xor hash over code points; the Android app's `genrePatternHash` is the same function. */
export function genreSwatchHash(name) {
  let h = 5381;
  for (const ch of String(name || '')) h = ((h * 33) ^ ch.codePointAt(0)) >>> 0;
  return h;
}

/**
 * Patterned tile of a genre row: motif (8 kinds, `.genre-swatch.gm-N` in styles.css) and hue from the
 * genre's group, so the genres of one group share a look. Android draws the same tiles on its groups.
 */
export function renderGenreSwatch(genreCode) {
  const h = genreSwatchHash(getGenreGroup(genreCode) || genreCode);
  return `<span class="genre-swatch gm-${h % 8}" style="--gh:${h % 360}" aria-hidden="true"></span>`;
}

export function renderEntityGrid(items = [], facetBasePath = '/facet/authors', emptyText = null, readSeriesNames = null) {
  const empty = emptyText ?? t('browse.empty');
  if (!items.length) {
    return renderEmptyState({
      title: empty,
      text: t('facet.emptyText')
    });
  }
  const isSeries = facetBasePath.includes('series');
  const seriesBadge = (name) => isSeries && readSeriesNames && readSeriesNames.has(name) ? `<span class="read-series-badge">${READ_CHECK_SVG}</span>` : '';
  const isAuthors = facetBasePath.includes('/authors');
  const isGenres = facetBasePath.includes('/genres');
  return `
    <div class="table-list entity-list">
      ${items.map((item) => {
        const rawLabel = facetItemLabel(item, facetBasePath);
        const label = isAuthors ? (formatSingleAuthorName(rawLabel) || rawLabel) : rawLabel;
        return `
        <a class="table-row table-row-link" href="${facetBasePath}/${encodeURIComponent(item.name)}">
          <div style="display:flex;align-items:center">
            ${isGenres ? renderGenreSwatch(item.name) : ''}
            <span><strong>${escapeHtml(label)}</strong><br>
            <span class="muted">${countLabel('book', item.bookCount)} ${escapeHtml(t('entity.inLibrary'))}</span></span>
            ${seriesBadge(item.name)}
          </div>
        </a>`;
      }).join('')}
    </div>`;
}

/** Список серий на странице автора (как в разделе «Серии», счётчик — книги этого автора в серии). */
export function renderAuthorFacetSeriesList(series = [], outsideSeries = null, readSeriesNames = null, authorName = '', seriesReadCounts = null) {
  if (!series.length && !outsideSeries) {
    return '';
  }
  const authorParam = authorName ? `?author=${encodeURIComponent(authorName)}` : '';
  const seriesBadge = (seriesName) =>
    readSeriesNames && readSeriesNames.has(seriesName)
      ? `<span class="read-series-badge">${READ_CHECK_SVG}</span>`
      : '';
  const outsideRow = outsideSeries
    ? `
        <a class="table-row table-row-link" href="${escapeHtml(outsideSeries.href)}">
          <div>
            <strong>${escapeHtml(outsideSeries.label || t('authorPage.outsideSeries'))}</strong><br>
            <span class="muted">${countLabel('book', outsideSeries.bookCount || 0)}</span>
          </div>
        </a>`
    : '';
  const seriesRow = (s) => `
        <a class="table-row table-row-link" href="/facet/series/${encodeURIComponent(s.name)}${authorParam}">
          <div style="display:flex;align-items:center">
            <span><strong>${escapeHtml(s.displayName || s.name)}</strong><br>
            <span class="muted">${countLabel('book', s.bookCount)}${(() => {
              /* «· прочитано N» while a series is started but not finished (finished ones get the badge). */
              const n = seriesReadCounts?.get(s.name) || 0;
              return n > 0 && !(readSeriesNames && readSeriesNames.has(s.name))
                ? ` · ${escapeHtml(tp('series.readCountShort', { n: formatLocaleInt(n) }))}`
                : '';
            })()}</span></span>
            ${seriesBadge(s.name)}
          </div>
        </a>`;
  const { own, shared } = splitAuthorSeries(series);
  const ownRows = own.map(seriesRow).join('');
  const sharedBlock = shared.length
    ? `
    <h3 class="author-facet-shared-heading">${escapeHtml(t('authorPage.sharedSeries'))}</h3>
    <div class="table-list entity-list author-facet-series-entity-list">
      ${shared.map(seriesRow).join('')}
    </div>`
    : '';
  const ownBlock = ownRows || outsideRow
    ? `
    <div class="table-list entity-list author-facet-series-entity-list">
      ${ownRows}
      ${outsideRow}
    </div>`
    : '';
  return `${ownBlock}${sharedBlock}`;
}

/** Авторские серии (все книги серии — этого автора) отдельно от межавторских/издательских. */
function splitAuthorSeries(series = []) {
  const own = [];
  const shared = [];
  for (const s of series || []) (s.authorSeries === false ? shared : own).push(s);
  return { own, shared };
}

export function renderAuthorFacetStandaloneBookRows(books = [], batchSelect = false) {
  if (!books.length) {
    return '';
  }
  return `
    <div class="table-list compact-list author-facet-standalone-books">
      ${books
      .map((book) => {
        const id = escapeHtml(String(book.id));
        const title = escapeHtml(book.title || '');
        const meta = `${escapeHtml(formatLanguageLabel(book.lang || 'unknown'))} · ${escapeHtml(String(book.ext || 'fb2').toUpperCase())}`;
        const batchCb = batchSelect
          ? `<label class="batch-select-hit" title="${escapeHtml(t('batch.selectTitle'))}"><input type="checkbox" class="batch-select-cb" ${batchSelectInputAttrs(book.id)} ${batchBookIdDataAttr(book.id)} aria-label="${escapeHtml(t('batch.selectAria'))}"></label>`
          : '';
        return `
        <div class="author-facet-standalone-row" ${bookCardDataAttrs(book.id)}>
          ${batchCb}
          <a class="table-row-stack table-row-link compact-row author-facet-standalone-link" href="${bookPagePath(book.id)}">
            <div>
              <strong>${title}</strong><br>
              <span class="muted">${meta}</span>
              ${book.sentToEreader ? `<span class="ereader-sent">✓ ${escapeHtml(t('yearReview.sent'))}</span>` : ''}
            </div>
          </a>
        </div>`;
      })
      .join('')}
    </div>`;
}

function formatAuthorListSeriesNo(book) {
  const raw = book?.seriesNo ?? book?.seriesIndex ?? '';
  const s = String(raw || '').trim();
  if (!s || s === '0') return '';
  const num = parseFloat(s.replace(/[^\d.]/g, ''));
  if (Number.isFinite(num) && num > 0) return `${Number.isInteger(num) ? String(num) : String(num)}.`;
  return `${s}.`;
}

function renderBookLangBadge(book) {
  const code = String(book?.lang || '').trim();
  if (!code || code.toLowerCase() === 'unknown') return '';
  const label = formatLanguageLabel(code);
  return `<span class="book-lang-badge" title="${escapeHtml(t('meta.language'))}">${escapeHtml(label)}</span>`;
}

function renderAuthorListRating(book) {
  const r = Math.max(0, Math.min(5, Math.floor(Number(book?.libRate) || 0)));
  if (!r) return '';
  const label = tp('meta.ratingValue', { n: r });
  return `<span class="author-flibusta-rating" role="img" aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}"><span aria-hidden="true">${'★'.repeat(r)}</span></span>`;
}

/** «Отправить» в строке списка (как на странице книги); при одном доступном способе — сразу кнопка. */
function sendTargetsInUi(user) {
  return [
    canSendToEmailInUi(user) ? ['data-send-to-ereader="1"', t('book.toEmail')] : null,
    canSendToTelegramInUi(user) ? ['data-send-to-telegram="1"', t('telegram.sendToTelegram')] : null
  ].filter(Boolean);
}

/** «Отправить» на обложке карточки (вместо «Подробнее»); '' — если отправлять некуда. */
function renderCardSendMenu(book, user) {
  const items = sendTargetsInUi(user);
  if (!items.length) return '';
  const idAttr = bookIdDataAttr(book.id);
  if (items.length === 1) {
    const [attr, label] = items[0];
    return `<button class="button card-cover-action" type="button" ${idAttr} ${attr}>${escapeHtml(label)}</button>`;
  }
  const links = items
    .map(([attr, label]) => `<button type="button" class="download-format-link" ${idAttr} ${attr}>${escapeHtml(label)}</button>`)
    .join('');
  return `<details class="download-menu download-menu-compact card-send-menu">
    <summary class="button card-cover-action">${escapeHtml(t('book.send'))}</summary>
    <div class="download-menu-popover">${links}</div>
  </details>`;
}

function renderListSendMenu(book, user) {
  const items = sendTargetsInUi(user);
  if (!items.length) return '';
  const idAttr = bookIdDataAttr(book.id);
  if (items.length === 1) {
    const [attr, label] = items[0];
    return `<button class="button author-flibusta-email" type="button" ${idAttr} ${attr}>${escapeHtml(label)}</button>`;
  }
  const links = items
    .map(([attr, label]) => `<button type="button" class="download-format-link" ${idAttr} ${attr}>${escapeHtml(label)}</button>`)
    .join('');
  return `<span class="author-flibusta-dl author-flibusta-send"><details class="download-menu download-menu-compact">
    <summary class="button download-menu-trigger download-menu-trigger-compact">${escapeHtml(t('book.send'))}</summary>
    <div class="download-menu-popover">${links}</div>
  </details></span>`;
}

function renderAuthorFlibustaBookRow(book, {
  user = null, showSeriesNo = true, batchSelect = false, showAuthor = false, removeReading = false, removeWant = false, preferredFormat = null
} = {}) {
  const no = showSeriesNo ? formatAuthorListSeriesNo(book) : '';
  const noHtml = no ? `<span class="author-flibusta-no">${escapeHtml(no)}</span>` : '';
  const ext = String(book.ext || 'fb2').toUpperCase();
  const langBadge = renderBookLangBadge(book);
  const meta = `<span class="muted author-flibusta-meta">${langBadge}${langBadge ? '<span class="author-flibusta-meta-sep">·</span>' : ''}${escapeHtml(ext)}</span>`;
  const rating = renderAuthorListRating(book);
  const authorHtml = showAuthor
    ? `<span class="author-flibusta-author muted">${book.authors
      ? renderAuthorLinks(book.authorsList, { limit: 1, bookAuthors: book.authors, popoverId: `list-a-${book.id}` })
      : escapeHtml(t('book.authorUnknown'))}</span>`
    : '';
  const batchCb = batchSelect
    ? `<label class="author-flibusta-batch" title="${escapeHtml(t('batch.selectTitle'))}"><input type="checkbox" class="batch-select-cb" ${batchSelectInputAttrs(book.id)} ${batchBookIdDataAttr(book.id)} aria-label="${escapeHtml(t('batch.selectAria'))}"></label>`
    : '';
  // DJVU, CBR, TXT, RTF, DOCX: no reader — the row keeps download / send.
  const readLabel = readActionLabel(user, book);
  const readBtnLabel = `${readLabel} ${t('common.newTab')}`;
  const readBtn = !readLabel ? '' : `<a class="button author-flibusta-read" href="${readPagePath(book.id)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(readBtnLabel)}" aria-label="${escapeHtml(readBtnLabel)}">${escapeHtml(readLabel)}</a>`;
  const dl = canDownloadInUi(user)
    ? `<span class="author-flibusta-dl">${renderDownloadMenu(book, { compact: true, user, preferredFormat })}</span>`
    : '';
  const emailBtn = renderListSendMenu(book, user);
  const removeBtn = removeReading
    ? renderReadingRemoveButton(book, 'author-flibusta-remove-reading')
    : removeWant ? renderWantRemoveButton(book, 'author-flibusta-remove-reading') : '';
  const actions = `<span class="author-flibusta-actions">${readBtn}${dl}${emailBtn}${removeBtn}</span>`;
  const deletedHtml = Number(book.deleted)
    ? `<span class="deleted-badge deleted-badge--inline" title="${escapeHtml(t('book.deletedHint'))}">${escapeHtml(t('book.deletedBadge'))}</span>`
    : '';
  return `<li class="author-flibusta-book" ${bookCardDataAttrs(book.id)}>
    ${batchCb}${noHtml}<a class="author-flibusta-title" href="${bookPagePath(book.id)}">${escapeHtml(book.title || '')}</a>
    ${book.sentToEreader ? `<span class="ereader-sent">✓ ${escapeHtml(t('yearReview.sent'))}</span>` : ''}
    ${deletedHtml}${authorHtml}${rating}${meta}${actions}
  </li>`;
}

function seriesNoSortKey(book) {
  const raw = String(book?.seriesNo ?? book?.seriesIndex ?? '').trim();
  const num = parseFloat(raw.replace(/[^\d.]/g, ''));
  return Number.isFinite(num) ? num : Number.POSITIVE_INFINITY;
}

/**
 * Flibusta-style author bibliography: series headings + numbered book rows.
 */
export function renderAuthorFlibustaList({
  series = [],
  standaloneBooks = [],
  authorName = '',
  user = null,
  batchSelect = false
} = {}) {
  const authorParam = authorName ? `?author=${encodeURIComponent(authorName)}` : '';
  const preferredFormat = canDownloadInUi(user) && user?.username ? getUserDownloadFormat(user.username) : '';
  const rowOpts = { user, batchSelect, preferredFormat };
  const groupSelect = (ariaLabel) => (batchSelect
    ? `<label class="author-flibusta-series-batch" title="${escapeHtml(ariaLabel)}"><input type="checkbox" class="author-flibusta-series-cb" aria-label="${escapeHtml(ariaLabel)}"></label>`
    : '');
  const renderSeriesBlocks = (list) => list
    .filter((s) => Array.isArray(s.books) && s.books.length)
    .map((s) => {
      const href = `/facet/series/${encodeURIComponent(s.name)}${authorParam}`;
      const ordered = [...s.books].sort((a, b) =>
        seriesNoSortKey(a) - seriesNoSortKey(b)
        || String(a.title || '').localeCompare(String(b.title || ''), undefined, { numeric: true, sensitivity: 'base' })
      );
      const books = ordered.map((book) => renderAuthorFlibustaBookRow(book, { ...rowOpts, showSeriesNo: true })).join('');
      const selectLabel = tp('authorPage.selectSeries', { name: s.displayName || s.name });
      return `<section class="author-flibusta-group">
        <h3 class="author-flibusta-series-title">${groupSelect(selectLabel)}<a href="${escapeHtml(href)}">${escapeHtml(s.displayName || s.name)}</a></h3>
        <ul class="author-flibusta-books">${books}</ul>
      </section>`;
    })
    .join('');
  const { own, shared } = splitAuthorSeries(series);
  const seriesBlocks = renderSeriesBlocks(own);
  const sharedBlocks = renderSeriesBlocks(shared);
  const sharedSection = sharedBlocks
    ? `<h3 class="author-facet-shared-heading">${escapeHtml(t('authorPage.sharedSeries'))}</h3>${sharedBlocks}`
    : '';
  const standaloneBlock = standaloneBooks.length
    ? `<section class="author-flibusta-group">
        <h3 class="author-flibusta-series-title">${groupSelect(t('authorPage.selectOutsideSeries'))}<span>${escapeHtml(t('authorPage.outsideSeries'))}</span></h3>
        <ul class="author-flibusta-books">${standaloneBooks.map((book) => renderAuthorFlibustaBookRow(book, { ...rowOpts, showSeriesNo: false })).join('')}</ul>
      </section>`
    : '';
  if (!seriesBlocks && !standaloneBlock && !sharedBlocks) return '';
  return `<div class="author-flibusta-list">${seriesBlocks}${standaloneBlock}${sharedSection}</div>`;
}

/**
 * Flat Flibusta-style book list for catalog / search / novinki (title + author rows).
 */
export function renderBookFlibustaList(books = [], { user = null, batchSelect = false, removeReading = false, removeWant = false } = {}) {
  const uniqueItems = uniqueBooksById(books);
  if (!uniqueItems.length) return '';
  const preferredFormat = canDownloadInUi(user) && user?.username ? getUserDownloadFormat(user.username) : '';
  const rows = uniqueItems
    .map((book) => renderAuthorFlibustaBookRow(book, {
      user,
      showSeriesNo: false,
      batchSelect,
      removeReading,
      removeWant,
      showAuthor: true,
      preferredFormat
    }))
    .join('');
  return `<div class="author-flibusta-list catalog-book-list">
    <section class="author-flibusta-group catalog-book-list-group">
      <ul class="author-flibusta-books catalog-book-list-ul">${rows}</ul>
    </section>
  </div>`;
}

/** Label of a facet row ({ name, displayName }); genre rows follow the UI language. */
export function facetItemLabel(item, path = '') {
  if (String(path).endsWith('/genres')) return localizeGenreLabel(item?.name, item?.displayName);
  return item?.displayName || item?.name || '';
}

export function renderFacetSummaryBlock(title, items = [], path = '') {
  if (!title || !items.length || !path) {
    return '';
  }

  return `
    <section class="facet-summary-block">
      <span class="facet-summary-label">${escapeHtml(title)}:</span>
      ${items.map((item) => `<a class="facet-summary-link" href="${path}/${encodeURIComponent(item.name)}">${escapeHtml(facetItemLabel(item, path))}</a>`).join('<span class="facet-summary-sep">,</span>')}
    </section>`;
}

export function renderStatsRibbon(stats) {
  if (!stats) {
    return '';
  }

  return `
    <div class="stats-ribbon">
      <div class="stats-chip"><strong>${countLabel('book', stats.totalBooks)}</strong></div>
      <div class="stats-chip"><strong>${countLabel('author', stats.totalAuthors)}</strong></div>
      <div class="stats-chip"><strong>${countLabel('series', stats.totalSeries)}</strong></div>
      <div class="stats-chip"><strong>${countLabel('genre', stats.totalGenres)}</strong></div>
      <div class="stats-chip"><strong>${countLabel('language', stats.totalLanguages)}</strong></div>
    </div>`;
}

export function renderFacetHero({ title, total, summary = {}, description = '' }) {
  return `
    <section class="facet-hero">
      <div>
        <div class="muted">${escapeHtml(t('stats.librarySection'))}</div>
        <h2>${escapeHtml(title)}</h2>
        ${description ? `<p>${escapeHtml(description)}</p>` : ''}
      </div>
      <div class="facet-hero-stats">
        <div class="stats-chip"><strong>${countLabel('book', total)}</strong></div>
        ${summary.relatedItems?.length ? `<div class="stats-chip"><span class="muted">${escapeHtml(t('stats.related'))}</span><strong>${formatLocaleInt(Number(summary.relatedItems.length || 0))}</strong></div>` : ''}
        ${summary.secondaryItems?.length ? `<div class="stats-chip"><span class="muted">${escapeHtml(t('stats.more'))}</span><strong>${formatLocaleInt(Number(summary.secondaryItems.length || 0))}</strong></div>` : ''}
      </div>
    </section>`;
}

export function renderSectionIntro(title, text, actions = []) {
  return `
    <section class="section-intro">
      <div>
        <h3>${escapeHtml(title)}</h3>
        <p>${escapeHtml(text)}</p>
      </div>
      ${actions.length ? `<div class="actions">${actions.map((action) => `<a class="button" href="${action.href}">${escapeHtml(action.label)}</a>`).join('')}</div>` : ''}
    </section>`;
}

export function renderBookMetaList(book, details) {
  const genreCodes = book.genres ? parseGenreCodes(book.genres) : [];
  const genreLinks = genreCodes.length
    ? genreCodes.map((code) => `<a href="/facet/genres/${encodeURIComponent(code)}">${escapeHtml(formatGenreLabel(code))}</a>`).join(', ')
    : escapeHtml(t('meta.genresNone'));
  return `
    <div class="detail-meta-list">
      <div class="detail-meta-item"><span class="muted">${escapeHtml(t('meta.language'))}</span><strong>${escapeHtml(formatLanguageLabel(book.lang || 'unknown'))}</strong></div>
      <div class="detail-meta-item"><span class="muted">${escapeHtml(t('meta.format'))}</span><strong>${escapeHtml(book.ext || 'fb2')}</strong></div>
      <div class="detail-meta-item"><span class="muted">${escapeHtml(t('meta.genres'))}</span><strong class="detail-meta-genres">${genreLinks}</strong></div>
    </div>`;
}

export function renderDiscoveryTiles(items = []) {
  return `
    <div class="discovery-grid">
      ${items.map((item) => `
        <a class="discovery-tile" href="${item.href}">
          <span class="muted">${escapeHtml(item.kicker || '')}</span>
          <strong>${escapeHtml(item.title)}</strong>
          <span>${escapeHtml(item.text || '')}</span>
        </a>
      `).join('')}
    </div>`;
}

export function renderMiniBookList(title, items = [], emptyText = null) {
  const empty = emptyText ?? t('mini.empty');
  const body = items.length
    ? items.map((item) => `
          <a class="table-row table-row-stack table-row-link compact-row" href="${bookPagePath(item.id)}">
            <div>
              <strong>${escapeHtml(item.title)}</strong><br>
              <span class="muted">${escapeHtml(formatAuthorLabel(item.authors))}</span>
            </div>
          </a>
        `).join('')
    : `<div class="empty-state empty-state-inline"><p>${escapeHtml(empty)}</p></div>`;
  return `
    <section class="kpi">
      <div class="section-title"><h2 style="font-size:18px;">${escapeHtml(title)}</h2></div>
      <div class="table-list compact-list">
        ${body}
      </div>
    </section>`;
}

export function renderHomeShelf({ title, href, items, type = 'books', facetBasePath = '', isAuthenticated = false, showBatch = false, batchSelect = false, user = null, readBookIds = null, listView = false, extraActions = '', eagerCount = 0 } = {}) {
  const batchToolbar = showBatch && items.length && canDownloadInUi(user)
    ? renderBatchDownloadToolbar({ adhoc: true }, { user })
    : '';
  const withCheckboxes = Boolean(batchToolbar) || (batchSelect && canDownloadInUi(user));
  const body = type === 'books'
    ? (items.length
      ? (listView
        ? renderBookFlibustaList(items, { user, batchSelect: withCheckboxes })
        : renderBookGrid(items, { isAuthenticated, batchSelect: withCheckboxes, user, readBookIds, eagerCount }))
      : renderEmptyState({ title: t('home.shelfEmptyTitle'), text: t('home.shelfEmptyText') }))
    : renderEntityGrid(items, facetBasePath, t('home.entityEmpty'));
  const wrapped = batchToolbar ? `<div class="batch-select-scope">${batchToolbar}${body}</div>` : body;
  const viewAttr = type === 'books' && listView ? ' data-home-view="list"' : type === 'books' ? ' data-home-view="grid"' : '';
  return `
    <section class="library-shelf"${viewAttr}>
      <div class="section-title">
        <h2>${escapeHtml(title)}</h2>
        ${href || extraActions ? `<div class="actions">${extraActions}${href ? `<a class="shelf-link" href="${href}">${escapeHtml(t('home.showAll'))}</a>` : ''}</div>` : ''}
      </div>
      ${wrapped}
    </section>`;
}
