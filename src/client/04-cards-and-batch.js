function pageReadLabel(book, key) {
  const data = typeof document === 'undefined' ? null : document.body?.dataset;
  if (data && data.readAllowed !== '1') return '';
  const ext = String(book?.ext || 'fb2');
  if (data?.samplesOnly === '1') {
    return /^\.?(fb2|fbz|epub|txt)(\.zip)?$/i.test(ext) ? uiT('book.readSample') : '';
  }
  return /^\.?(fb2|fbz|epub|mobi|azw3|kf8|cbz|pdf)(\.zip)?$/i.test(ext) ? uiT(key) : '';
}

function isPageDownloadAllowed() {
  if (typeof document === 'undefined') return true;
  return document.body?.dataset?.downloadAllowed === '1';
}

function isPageEmailSendAllowed() {
  if (typeof document === 'undefined') return false;
  // SSR rows / batch email toolbar prove the current user may send by email.
  return Boolean(document.querySelector('[data-send-to-ereader], [data-batch-email-format]'));
}

function isPageTelegramSendAllowed() {
  if (typeof document === 'undefined') return false;
  return Boolean(document.querySelector('[data-send-to-telegram], [data-batch-send-telegram]'));
}

const READ_BADGE_SVG = '<svg viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"/></svg>';
const READ_BOOK_ICON_SVG = '<svg class="button-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>';
let _readBookIdSet = null;
function getReadBookIdSet() {
  if (_readBookIdSet) return _readBookIdSet;
  try {
    const el = document.getElementById('ui-read-ids');
    if (el) _readBookIdSet = new Set(JSON.parse(el.textContent));
  } catch (_) { /* ignore */ }
  if (!_readBookIdSet) _readBookIdSet = new Set();
  return _readBookIdSet;
}

/* Started books → percent (pageShell `ui-read-progress`): bar on cover cards, «N%» on list rows.
   Cards come from a shared HTML cache, so the per-user progress is added here. */
function applyReadProgressMarks() {
  let map = null;
  try {
    const el = document.getElementById('ui-read-progress');
    if (el) map = JSON.parse(el.textContent);
  } catch (_) { /* ignore */ }
  if (!map) return;
  const idOf = (el) => (typeof resolveBookIdFromElement === 'function' ? resolveBookIdFromElement(el) : el.dataset.bookId);
  for (const card of document.querySelectorAll('.card[data-book-id], .card[data-book-id-ref]')) {
    const pct = Math.round(Number(map[idOf(card)]) || 0);
    const meta = card.querySelector('.meta');
    if (!pct || !meta || card.querySelector('.card-read-progress')) continue;
    const box = document.createElement('div');
    box.className = 'card-read-progress';
    box.innerHTML = `<div class="read-progress-bar" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100"><div class="read-progress-fill" style="width:${pct}%"></div></div><span class="read-progress-label">${pct}%</span>`;
    const actions = meta.querySelector('.card-actions');
    meta.insertBefore(box, actions || null);
  }
  for (const row of document.querySelectorAll('.author-flibusta-book')) {
    const pct = Math.round(Number(map[idOf(row)]) || 0);
    if (!pct || row.querySelector('.author-flibusta-progress')) continue;
    const label = document.createElement('span');
    label.className = 'read-progress-label author-flibusta-progress';
    label.textContent = `${pct}%`;
    label.title = uiTp('book.progressLabel', { n: pct });
    row.insertBefore(label, row.querySelector('.author-flibusta-actions'));
  }
}

function uiNormalizeAuthorToken(value = '') {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .replace(/^,+|,+$/g, '')
    .replace(/^\?+$/, '')
    .trim();
}

function uiSplitAuthorValues(value) {
  return String(value || '')
    .replace(/\s*;\s*/g, ':')
    .replace(/\s*:\s*/g, ':')
    .split(':')
    .map((item) => uiNormalizeAuthorToken(item))
    .filter(Boolean);
}

function uiCoverAlt(book) {
  const author = book.authorsList?.[0] || uiSplitAuthorValues(book.authors)[0];
  return [author && uiFormatSingleAuthorName(author), book.title].filter(Boolean).join(' - ');
}

function uiFormatSingleAuthorName(value = '') {
  const raw = uiNormalizeAuthorToken(value);
  if (!raw) return '';
  const parts = raw.split(',').map((item) => uiNormalizeAuthorToken(item)).filter(Boolean);
  const src = parts.length ? parts : [raw];
  return src.map((part) => part
    .split(/([\s-])/g)
    .map((seg) => {
      if (!seg || /^[\s-]$/.test(seg)) return seg;
      return seg.charAt(0).toLocaleUpperCase('ru-RU') + seg.slice(1).toLocaleLowerCase('ru-RU');
    })
    .join('')
  ).join(' ');
}

/* Читаемая подпись авторов для fallback-обложек: «Насута Екатерина», а не сырое «Насута,Екатерина,:». */
function uiFormatAuthorsLabel(authorsList, bookAuthors, limit = 2) {
  const list = (authorsList?.length) ? authorsList : uiSplitAuthorValues(bookAuthors);
  if (!list.length) return '';
  const names = list.slice(0, limit).map((author) => uiFormatSingleAuthorName(author) || author);
  return names.join(', ') + (list.length > limit ? '…' : '');
}

function uiRenderAuthorLinks(authorsList, bookAuthors, popoverId) {
  const list = (authorsList?.length) ? authorsList : uiSplitAuthorValues(bookAuthors);
  if (!list.length) return '';
  const visible = list.slice(0, 1);
  const rest = list.slice(1);
  const visibleHtml = visible.map((author) => {
    const name = uiFormatSingleAuthorName(author) || author;
    return `<a href="/facet/authors/${encodeURIComponent(author)}">${escapeHtml(name)}</a>`;
  }).join(', ');
  if (!rest.length) {
    return `<span class="author-visible">${visibleHtml}</span>`;
  }
  const restHtml = rest.map((author) => {
    const name = uiFormatSingleAuthorName(author) || author;
    return `<a href="/facet/authors/${encodeURIComponent(author)}">${escapeHtml(name)}</a>`;
  }).join(', ');
  const id = escapeHtml(safeDomIdPart(popoverId));
  const anchorName = `--${id}`;
  return `<span class="author-visible">${visibleHtml}</span><button type="button" class="author-popover-trigger" popovertarget="${id}" style="anchor-name:${anchorName}">+${rest.length}</button><div id="${id}" popover="auto" class="author-popover" style="position-anchor:${anchorName}"><div class="author-popover-inner">${restHtml}</div></div>`;
}

function uiRenderSeriesLinks(seriesList, popoverId, firstAuthor) {
  const list = seriesList || [];
  if (!list.length) return '';
  const visible = list.slice(0, 1);
  const rest = list.slice(1);
  const sParam = firstAuthor ? `?author=${encodeURIComponent(firstAuthor)}` : '';
  const visibleHtml = visible.map((s) => {
    return `<a href="/facet/series/${encodeURIComponent(s.name)}${sParam}">${escapeHtml(s.displayName || s.name)}${s.seriesNo ? ` #${escapeHtml(String(s.seriesNo))}` : ''}</a>`;
  }).join(', ');
  if (!rest.length) {
    return `<span class="series-visible">${visibleHtml}</span>`;
  }
  const restHtml = rest.map((s) => {
    return `<a href="/facet/series/${encodeURIComponent(s.name)}${sParam}">${escapeHtml(s.displayName || s.name)}${s.seriesNo ? ` #${escapeHtml(String(s.seriesNo))}` : ''}</a>`;
  }).join(', ');
  const id = escapeHtml(safeDomIdPart(popoverId));
  const anchorName = `--${id}`;
  return `<span class="series-visible">${visibleHtml}</span><button type="button" class="series-popover-trigger" popovertarget="${id}" style="anchor-name:${anchorName}">+${rest.length}</button><div id="${id}" popover="auto" class="series-popover" style="position-anchor:${anchorName}"><div class="series-popover-inner">${restHtml}</div></div>`;
}

function bookLangBadgeHtml(book) {
  const code = String(book?.lang || '').trim();
  if (!code || code.toLowerCase() === 'unknown') return '';
  const label = code.toUpperCase();
  return `<span class="book-lang-badge" title="${escapeHtml(uiT('meta.language'))}">${escapeHtml(label)}</span>`;
}

function uiSendTargets() {
  return [
    isPageEmailSendAllowed() ? ['data-send-to-ereader="1"', uiT('book.toEmail')] : null,
    isPageTelegramSendAllowed() ? ['data-send-to-telegram="1"', uiT('telegram.sendToTelegram')] : null
  ].filter(Boolean);
}

/** «Отправить» на обложке вместо «Подробнее» (как renderCardSendMenu на сервере). */
function renderCardCoverSecondaryAction(book, bookRefAttr) {
  const items = uiSendTargets();
  if (!items.length) {
    return `<a class="button card-cover-action" href="${bookPagePath(book.id)}">${escapeHtml(uiT('card.more'))}</a>`;
  }
  if (items.length === 1) {
    return `<button class="button card-cover-action" type="button" ${bookRefAttr} ${items[0][0]}>${escapeHtml(items[0][1])}</button>`;
  }
  return `<details class="download-menu download-menu-compact card-send-menu">
      <summary class="button card-cover-action">${escapeHtml(uiT('book.send'))}</summary>
      <div class="download-menu-popover">${items.map(([attr, label]) => `<button type="button" class="download-format-link" ${bookRefAttr} ${attr}>${escapeHtml(label)}</button>`).join('')}</div>
    </details>`;
}

function renderCardHtml(book, { batchSelect = false, seriesContext = null, readActions = false } = {}) {
  const readLabel = readActions ? pageReadLabel(book, 'home.heroReadBook') : '';
  const id = escapeHtml(book.id);
  const authorKey = book.authorsList?.[0] || book.authors?.split(',')[0]?.trim() || '';
  const seriesInfo = seriesContext
    ? (book.seriesList?.find((s) => s.name === seriesContext) || null)
    : null;
  const titlePrefix = seriesInfo?.seriesNo ? `${escapeHtml(String(seriesInfo.seriesNo))}. ` : '';
  const title = titlePrefix + escapeHtml(book.title || '');
  const showSeries = !seriesContext && (book.seriesList || []).length > 0;
  const seriesList = book.seriesList || [];
  const seriesAuthorParam = authorKey ? `?author=${encodeURIComponent(authorKey)}` : '';
  const seriesHtml = showSeries
    ? seriesList.map((s) => {
        const dn = escapeHtml(s.displayName || s.name);
        const no = s.seriesNo ? ` #${escapeHtml(String(s.seriesNo))}` : '';
        return `<a href="/facet/series/${encodeURIComponent(s.name)}${seriesAuthorParam}">${dn}${no}</a>`;
      }).join(', ')
    : '';
  const sourceFormat = String(book.ext || 'fb2').toLowerCase();
  const formats =
    Array.isArray(book.downloadFormats) && book.downloadFormats.length
      ? book.downloadFormats.map((x) => [x.format, x.label])
      : sourceFormat === 'fb2'
        ? [['fb2', 'FB2'], ['epub2', 'EPUB']]
        : [[sourceFormat, sourceFormat.toUpperCase()]];
  const downloadMenu =
    isPageDownloadAllowed() && formats.length
      ? formats.length === 1
        ? `<a class="button download-menu-trigger download-menu-trigger-compact download-direct-link" href="${downloadBookPath(book.id, `format=${encodeURIComponent(formats[0][0])}`)}">${escapeHtml(uiT('download.label'))}</a>`
        : `<details class="download-menu download-menu-compact">
      <summary class="button download-menu-trigger download-menu-trigger-compact">${escapeHtml(uiT('download.label'))}</summary>
      <div class="download-menu-popover">${formats.map(([f, l]) => `<a class="download-format-link" href="${downloadBookPath(book.id, `format=${encodeURIComponent(f)}`)}">${escapeHtml(l)}</a>`).join('')}</div>
    </details>`
      : '';
  const batchCb = batchSelect
    ? `<label class="batch-select-hit" title="${escapeHtml(uiT('batch.selectTitle'))}"><input type="checkbox" class="batch-select-cb" id="batch-select-${safeDomIdPart(book.id)}" name="batch-select-${safeDomIdPart(book.id)}" ${bookIdNeedsSafeUrl(book.id) ? `data-batch-book-id-ref="${escapeHtml(encodeBookRef(book.id))}"` : `data-batch-book-id="${id}"`} aria-label="${escapeHtml(uiT('batch.selectAria'))}"></label>`
    : '';
  const cardRef = encodeBookRef(book.id);
  const cardAttrs = bookIdNeedsSafeUrl(book.id)
    ? `data-book-id-ref="${escapeHtml(cardRef)}"`
    : `data-book-id-ref="${escapeHtml(cardRef)}" data-book-id="${id}"`;
  const _libRateClamped = Math.max(0, Math.min(5, Math.floor(Number(book.libRate) || 0)));
  const coverRating = _libRateClamped ? `<span class="cover-rating-wrapper"><span class="cover-rating-badge cover-rating-${_libRateClamped}">${Array.from({ length: _libRateClamped }, () => '<span>★</span>').join('')}</span></span>` : '';
  return `<article class="card" ${cardAttrs}>
    ${batchCb}
    <div class="card-cover-hit"><div class="card-cover">
    <a class="cover" href="${bookPagePath(book.id)}" data-role="cover">
      <img class="cover-image" loading="lazy" decoding="async" draggable="false" src="${apiBookPath(book.id, 'cover-thumb')}" data-cover-src="${apiBookPath(book.id, 'cover-thumb')}" alt="${escapeHtml(uiCoverAlt(book))}">
      <span class="cover-fallback" hidden>
        ${coverFallbackImageHtml()}
        <span class="cover-fallback-overlay"></span>
        <span class="cover-fallback-copy"><span class="cover-fallback-title">${title}</span><span class="cover-fallback-author">${escapeHtml(uiFormatAuthorsLabel(book.authorsList, book.authors) || uiT('book.authorUnknown'))}</span></span>
      </span>
      ${getReadBookIdSet().has(book.id) ? `<span class="read-badge" role="img" aria-label="${escapeHtml(uiT('book.markedRead'))}"></span>` : ''}
      ${coverRating}
    </a>
    </div>
    <div class="card-cover-actions">${downloadMenu}${renderCardCoverSecondaryAction(book, cardAttrs)}</div>
    </div>
    <div class="meta">
      <h3><a href="${bookPagePath(book.id)}">${title}</a></h3>
      ${book.editionCount > 1 ? `<a class="edition-count" href="${bookPagePath(book.id)}">${escapeHtml(uiT('book.editions'))} · ${Number(book.editionCount)}</a>` : ''}
      ${book.sentToEreader ? `<span class="ereader-sent">✓ ${escapeHtml(uiT('yearReview.sent'))}</span>` : ''}
      <div class="author">${book.authors ? uiRenderAuthorLinks(book.authorsList, book.authors, `ajax-a-${book.id}`) : escapeHtml(uiT('book.authorUnknown'))}</div>
      ${bookLangBadgeHtml(book) ? `<div class="card-lang">${bookLangBadgeHtml(book)}</div>` : ''}
      ${showSeries ? `<div class="card-series">${uiRenderSeriesLinks(book.seriesList, `ajax-s-${book.id}`, authorKey)}</div>` : ''}
      ${book.readProgress > 0 ? `<div class="card-read-progress"><div class="read-progress-bar" role="progressbar" aria-valuenow="${Math.round(book.readProgress)}" aria-valuemin="0" aria-valuemax="100"><div class="read-progress-fill" style="width:${Math.round(book.readProgress)}%"></div></div><span class="read-progress-label">${Math.round(book.readProgress)}%</span></div>` : ''}
      ${readLabel
        ? `<div class="card-actions card-actions-read"><a class="button button-primary download-menu-trigger-compact" href="${readPagePath(book.id)}">${READ_BOOK_ICON_SVG}${escapeHtml(readLabel)}</a></div>`
        : ''}
    </div>
  </article>`;
}

function renderListRowHtml(book, { batchSelect = false } = {}) {
  const readLabel = pageReadLabel(book, 'book.read');
  const id = escapeHtml(book.id);
  const title = escapeHtml(book.title || '');
  const ext = escapeHtml(String(book.ext || 'fb2').toUpperCase());
  const langBadge = bookLangBadgeHtml(book);
  const rate = Math.max(0, Math.min(5, Math.floor(Number(book.libRate) || 0)));
  const rating = rate ? `<span class="author-flibusta-rating" title="${rate}">${'★'.repeat(rate)}</span>` : '';
  const authorHtml = book.authors
    ? `<span class="author-flibusta-author muted">${uiRenderAuthorLinks(book.authorsList, book.authors, `ajax-list-a-${book.id}`)}</span>`
    : `<span class="author-flibusta-author muted">${escapeHtml(uiT('book.authorUnknown'))}</span>`;
  const batchCb = batchSelect
    ? `<label class="author-flibusta-batch" title="${escapeHtml(uiT('batch.selectTitle'))}"><input type="checkbox" class="batch-select-cb" id="batch-select-${safeDomIdPart(book.id)}" name="batch-select-${safeDomIdPart(book.id)}" ${bookIdNeedsSafeUrl(book.id) ? `data-batch-book-id-ref="${escapeHtml(encodeBookRef(book.id))}"` : `data-batch-book-id="${id}"`} aria-label="${escapeHtml(uiT('batch.selectAria'))}"></label>`
    : '';
  const sourceFormat = String(book.ext || 'fb2').toLowerCase();
  const formats =
    Array.isArray(book.downloadFormats) && book.downloadFormats.length
      ? book.downloadFormats.map((x) => [x.format, x.label])
      : sourceFormat === 'fb2'
        ? [['fb2', 'FB2'], ['epub2', 'EPUB']]
        : [[sourceFormat, sourceFormat.toUpperCase()]];
  const downloadMenu =
    isPageDownloadAllowed() && formats.length
      ? formats.length === 1
        ? `<a class="button download-menu-trigger download-menu-trigger-compact download-direct-link" href="${downloadBookPath(book.id, `format=${encodeURIComponent(formats[0][0])}`)}">${escapeHtml(uiT('download.label'))}</a>`
        : `<details class="download-menu download-menu-compact">
      <summary class="button download-menu-trigger download-menu-trigger-compact">${escapeHtml(uiT('download.label'))}</summary>
      <div class="download-menu-popover">${formats.map(([f, l]) => `<a class="download-format-link" href="${downloadBookPath(book.id, `format=${encodeURIComponent(f)}`)}">${escapeHtml(l)}</a>`).join('')}</div>
    </details>`
      : '';
  const dl = downloadMenu ? `<span class="author-flibusta-dl">${downloadMenu}</span>` : '';
  const cardRef = encodeBookRef(book.id);
  const bookRefAttr = bookIdNeedsSafeUrl(book.id)
    ? `data-book-id-ref="${escapeHtml(cardRef)}"`
    : `data-book-id-ref="${escapeHtml(cardRef)}" data-book-id="${id}"`;
  const readBtn = !readLabel ? '' : `<a class="button author-flibusta-read" href="${readPagePath(book.id)}" target="_blank" rel="noopener noreferrer">${escapeHtml(readLabel)}</a>`;
  const sendItems = uiSendTargets();
  const emailBtn = sendItems.length === 1
    ? `<button class="button author-flibusta-email" type="button" ${bookRefAttr} ${sendItems[0][0]}>${escapeHtml(sendItems[0][1])}</button>`
    : sendItems.length
      ? `<span class="author-flibusta-dl author-flibusta-send"><details class="download-menu download-menu-compact">
      <summary class="button download-menu-trigger download-menu-trigger-compact">${escapeHtml(uiT('book.send'))}</summary>
      <div class="download-menu-popover">${sendItems.map(([attr, label]) => `<button type="button" class="download-format-link" ${bookRefAttr} ${attr}>${escapeHtml(label)}</button>`).join('')}</div>
    </details></span>`
      : '';
  const actions = `<span class="author-flibusta-actions">${readBtn}${dl}${emailBtn}</span>`;
  const cardAttrs = bookRefAttr;
  return `<li class="author-flibusta-book" ${cardAttrs}>
    ${batchCb}<a class="author-flibusta-title" href="${bookPagePath(book.id)}">${title}</a>
    ${book.sentToEreader ? `<span class="ereader-sent">✓ ${escapeHtml(uiT('yearReview.sent'))}</span>` : ''}
    ${authorHtml}${rating}<span class="muted author-flibusta-meta">${langBadge}${langBadge ? '<span class="author-flibusta-meta-sep">·</span>' : ''}${ext}</span>${actions}
  </li>`;
}

function attachLoadMore() {
  const trigger = document.querySelector('[data-load-more-trigger]');
  const container = document.querySelector('[data-load-more-grid]');
  if (!trigger || !container) return;
  if (trigger.dataset.loadMoreBound === '1') return;
  trigger.dataset.loadMoreBound = '1';

  trigger.disabled = false;
  trigger.textContent = uiT('catalog.loadMore');

  const api = container.dataset.loadMoreApi;
  let page = Number(container.dataset.loadMorePage) || 1;
  const total = Number(container.dataset.loadMoreTotal) || 0;
  const pageSize = Number(container.dataset.loadMorePageSize) || 24;
  const batchSelect = Boolean(container.dataset.batchContext);
  const listMode = container.dataset.loadMoreMode === 'list';
  // Определяем контекст серии из URL API для корректного рендеринга карточек
  let seriesContext = null;
  try {
    const apiUrl = new URL(api, window.location.href);
    if (apiUrl.searchParams.get('facet') === 'series') {
      seriesContext = apiUrl.searchParams.get('value') || null;
    }
  } catch (_) { /* ignore */ }

    const activeFetches = new Set();
  window.addEventListener('pagehide', () => {
    for (const ctrl of activeFetches) { try { ctrl.abort(); } catch {} }
    activeFetches.clear();
  }, { once: true });

  const skeletonHtml = Array.from({ length: 6 }, () => '<div class="skeleton-card"><div class="skeleton-cover"></div><div class="skeleton-line"></div><div class="skeleton-line skeleton-line-short"></div></div>').join('');

  trigger.addEventListener('click', async () => {
    for (const ctrl of activeFetches) { try { ctrl.abort(); } catch {} }
    activeFetches.clear();
    const activeFetch = new AbortController();
    activeFetches.add(activeFetch);
    const { signal } = activeFetch;
    page++;
    trigger.disabled = true;
    trigger.textContent = `${uiT('catalog.loadMore')}...`;
    const grid = listMode ? null : container.querySelector('.grid');
    const list = listMode ? container.querySelector('.author-flibusta-books') : null;
    const skeletons = [];
    if (grid) {
      const tmp = document.createElement('div');
      tmp.innerHTML = skeletonHtml;
      skeletons.push(...tmp.children);
      for (const s of skeletons) grid.appendChild(s);
    }
    try {
      const sep = api.includes('?') ? '&' : '?';
      const r = await fetch(`${api}${sep}page=${page}`, { credentials: 'same-origin', signal });
      if (!r.ok) throw new Error('fetch failed');
      const data = await r.json();
      for (const s of skeletons) s.remove();
      if (listMode && list && data.items?.length) {
        const existingIds = new Set(
          [...list.querySelectorAll('.author-flibusta-book[data-book-id-ref], .author-flibusta-book[data-book-id]')]
            .map((row) => (typeof resolveBookIdFromElement === 'function' ? resolveBookIdFromElement(row) : row.getAttribute('data-book-id')))
            .filter(Boolean)
        );
        const nextItems = [];
        for (const item of data.items) {
          const id = String(item?.id || '');
          if (!id || existingIds.has(id)) continue;
          existingIds.add(id);
          nextItems.push(item);
        }
        const tmp = document.createElement('div');
        tmp.innerHTML = nextItems.map((b) => renderListRowHtml(b, { batchSelect })).join('');
        const newRows = [...tmp.children];
        for (const row of newRows) list.appendChild(row);
        for (const row of newRows) attachDownloadMenus(row);
        if (batchSelect) {
          const scope = container.closest('.batch-select-scope');
          updateBatchCountForScope(scope);
        }
      } else if (grid && data.items?.length) {
        const existingIds = new Set(
          [...grid.querySelectorAll('.card[data-book-id-ref], .card[data-book-id]')]
            .map((card) => (typeof resolveBookIdFromElement === 'function' ? resolveBookIdFromElement(card) : card.getAttribute('data-book-id')))
            .filter(Boolean)
        );
        const nextItems = [];
        for (const item of data.items) {
          const id = String(item?.id || '');
          if (!id || existingIds.has(id)) continue;
          existingIds.add(id);
          nextItems.push(item);
        }
        const tmp = document.createElement('div');
        tmp.innerHTML = nextItems.map((b) => renderCardHtml(b, { batchSelect, seriesContext })).join('');
        const newCards = [...tmp.children];
        for (const card of newCards) grid.appendChild(card);

        const MAX_VISIBLE_CARDS = 500;
        const allCards = grid.querySelectorAll('.card');
        if (allCards.length > MAX_VISIBLE_CARDS) {
          const excess = allCards.length - MAX_VISIBLE_CARDS;
          const toRemove = [...allCards].slice(0, excess);
          for (const el of toRemove) el.remove();
        }

        for (const card of newCards) attachCoverErrorFallback(card);
        for (const card of newCards) attachDownloadMenus(card);
        loadCardDetails(newCards);
        if (batchSelect) {
          const scope = container.closest('.batch-select-scope');
          updateBatchCountForScope(scope);
        }
      }
      if (page * pageSize >= total || !data.items?.length) {
        trigger.remove();
      } else {
        trigger.disabled = false;
        trigger.textContent = uiT('catalog.loadMore');
      }
    } catch (err) {
      page = Math.max(1, page - 1);
      for (const s of skeletons) s.remove();
      if (signal.aborted || (err && err.name === 'AbortError')) {
        trigger.disabled = false;
        trigger.textContent = uiT('catalog.loadMore');
        return;
      }
      trigger.disabled = false;
      trigger.textContent = uiT('catalog.loadMore');
      showToast(uiT('app.loadFailed'), 'error');
    } finally {
      activeFetches.delete(activeFetch);
    }
  });
}

function getBatchZipMax() {
  const n = Number(document.body?.dataset?.batchZipMax);
  return Number.isFinite(n) && n > 0 ? n : 2000;
}

function collectCheckedBatchBookIds(scope) {
  if (!scope) return [];
  return [
    ...new Set(
      [...scope.querySelectorAll('input.batch-select-cb')]
        .filter((c) => c.checked)
        .map((c) => (typeof resolveBatchBookIdFromElement === 'function' ? resolveBatchBookIdFromElement(c) : (c.getAttribute('data-batch-book-id') || c.closest('.card')?.dataset.bookId)))
        .filter(Boolean)
    )
  ];
}

function findBatchFabForScope(scopeEl) {
  if (!scopeEl) return null;
  const scopeId = scopeEl.dataset.batchScopeId;
  if (scopeId) {
    const moved = document.querySelector(`[data-batch-fab][data-batch-scope-id="${scopeId}"]`);
    if (moved) return moved;
  }
  return scopeEl.querySelector('[data-batch-fab]');
}

function ensureBatchFabOnBody(scopeEl) {
  if (!scopeEl) return null;
  let fab = scopeEl.querySelector('[data-batch-fab]');
  if (!fab) return findBatchFabForScope(scopeEl);
  if (!scopeEl.dataset.batchScopeId) {
    scopeEl.dataset.batchScopeId = `bs${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  }
  const scopeId = scopeEl.dataset.batchScopeId;
  fab.dataset.batchScopeId = scopeId;
  if (fab.parentElement !== document.body) {
    document.body.appendChild(fab);
  }
  return fab;
}

function updateBatchCountForScope(scopeEl) {
  if (!scopeEl) return;
  const fab = ensureBatchFabOnBody(scopeEl) || findBatchFabForScope(scopeEl);
  const countEl = (fab || scopeEl).querySelector('[data-batch-selected-count]');
  const cbs = [...scopeEl.querySelectorAll('input.batch-select-cb')];
  const n = cbs.filter((c) => c.checked).length;
  if (countEl) {
    if (n === 0) {
      countEl.textContent = '';
      countEl.hidden = true;
    } else {
      countEl.hidden = false;
      countEl.textContent = uiTp('app.batchSelected', { n });
    }
  }
  if (fab) {
    const show = n > 0;
    if (show) {
      fab.hidden = false;
      fab.classList.add('is-visible');
    } else {
      fab.classList.remove('is-visible');
      fab.hidden = true;
      for (const details of fab.querySelectorAll('details[open]')) details.removeAttribute('open');
    }
    fab.setAttribute('aria-hidden', show ? 'false' : 'true');
  }
  const toggleBtn = scopeEl.querySelector('[data-batch-toggle-select]');
  if (toggleBtn) {
    if (n > 0) {
      toggleBtn.textContent = uiT('app.batchDeselectAll');
      toggleBtn.setAttribute('aria-pressed', 'true');
    } else {
      toggleBtn.textContent = uiT('app.batchSelectAll');
      toggleBtn.setAttribute('aria-pressed', 'false');
    }
  }
}

function getVisibleBatchCheckboxesInScope(scopeEl) {
  const cbs = scopeEl ? [...scopeEl.querySelectorAll('input.batch-select-cb')] : [];
  return cbs.filter((cb) => {
    const row = cb.closest('.card, .author-flibusta-book, .author-facet-standalone-row');
    const host = row || cb;
    return host.offsetParent !== null && host.style.display !== 'none';
  });
}

function syncAuthorFlibustaSeriesCheckboxes(scopeEl) {
  if (!scopeEl) return;
  for (const group of scopeEl.querySelectorAll('.author-flibusta-group')) {
    const seriesCb = group.querySelector('input.author-flibusta-series-cb');
    if (!seriesCb) continue;
    const bookCbs = [...group.querySelectorAll('input.batch-select-cb')];
    if (!bookCbs.length) {
      seriesCb.checked = false;
      seriesCb.indeterminate = false;
      continue;
    }
    const checked = bookCbs.filter((c) => c.checked).length;
    seriesCb.checked = checked > 0 && checked === bookCbs.length;
    seriesCb.indeterminate = checked > 0 && checked < bookCbs.length;
  }
}

function startNativeBatchZipDownload(body) {
  const params = new URLSearchParams();
  if (body.format) params.set('format', String(body.format));
  if (Array.isArray(body.ids) && body.ids.length) params.set('ids', body.ids.join(','));
  if (body.shelf != null) params.set('shelf', String(body.shelf));
  if (body.facet) params.set('facet', String(body.facet));
  if (body.value != null) params.set('value', String(body.value));
  if (body.perBookZip) params.set('perBookZip', '1');
  const qs = params.toString();
  if (qs.length <= 1800) {
    const a = document.createElement('a');
    a.href = `/download/batch?${qs}`;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
    return;
  }
  const form = document.createElement('form');
  form.method = 'POST';
  form.action = '/download/batch';
  form.style.display = 'none';
  const add = (name, value) => {
    const input = document.createElement('input');
    input.type = 'hidden';
    input.name = name;
    input.value = String(value);
    form.appendChild(input);
  };
  if (body.format) add('format', body.format);
  if (Array.isArray(body.ids) && body.ids.length) add('ids', body.ids.join(','));
  if (body.shelf != null) add('shelf', body.shelf);
  if (body.facet) add('facet', body.facet);
  if (body.value != null) add('value', body.value);
  if (body.perBookZip) add('perBookZip', '1');
  const csrf = document.querySelector('meta[name="csrf-token"]')?.getAttribute('content');
  if (csrf) add('_csrf', csrf);
  document.body.appendChild(form);
  form.submit();
  form.remove();
}

function attachBatchDownloadSelection() {
  document.querySelectorAll('[data-batch-download-toolbar]').forEach((toolbar) => {
    if (!toolbar.dataset.batchContext) return;

    let ctx;
    try {
      ctx = JSON.parse(toolbar.dataset.batchContext);
    } catch {
      return;
    }

    const scope = toolbar.closest('.batch-select-scope')
      || (toolbar.closest('[data-batch-fab]') && document.querySelector(
        `.batch-select-scope[data-batch-scope-id="${toolbar.closest('[data-batch-fab]').dataset.batchScopeId || ''}"]`
      ));
    if (scope) ensureBatchFabOnBody(scope);

    toolbar.querySelector('[data-batch-select-all]')?.addEventListener('click', () => {
      if (!scope) return;
      const visible = getVisibleBatchCheckboxesInScope(scope);
      const zipMax = getBatchZipMax();
      let k = 0;
      for (const cb of visible) {
        if (k >= zipMax) break;
        cb.checked = true;
        k++;
      }
      if (visible.length > zipMax) {
        showToast(uiTp('app.batchMarkMax', { n: zipMax }), 'info');
      }
      syncAuthorFlibustaSeriesCheckboxes(scope);
      updateBatchCountForScope(scope);
    });

    toolbar.querySelector('[data-batch-toggle-select]')?.addEventListener('click', () => {
      if (!scope) return;
      const checkedNow = [...scope.querySelectorAll('input.batch-select-cb')].filter((c) => c.checked).length;
      if (checkedNow > 0) {
        for (const cb of scope.querySelectorAll('input.batch-select-cb')) cb.checked = false;
      } else {
        for (const cb of scope.querySelectorAll('input.batch-select-cb')) cb.checked = false;
        const visible = getVisibleBatchCheckboxesInScope(scope);
        const zipMax = getBatchZipMax();
        let k = 0;
        for (const cb of visible) {
          if (k >= zipMax) break;
          cb.checked = true;
          k++;
        }
        if (visible.length > zipMax) {
          showToast(uiTp('app.batchMarkMax', { n: zipMax }), 'info');
        }
      }
      syncAuthorFlibustaSeriesCheckboxes(scope);
      updateBatchCountForScope(scope);
    });

    toolbar.querySelector('[data-batch-clear-select]')?.addEventListener('click', () => {
      if (!scope) return;
      for (const cb of scope.querySelectorAll('input.batch-select-cb')) cb.checked = false;
      syncAuthorFlibustaSeriesCheckboxes(scope);
      updateBatchCountForScope(scope);
    });

    toolbar.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-batch-download-selected-format]');
      if (!btn) return;
      e.preventDefault();
      if (!scope) return;
      const format = btn.getAttribute('data-batch-download-selected-format') || '';
      const ids = collectCheckedBatchBookIds(scope);
      if (!ids.length) {
        showToast(uiT('app.batchSelectAtLeastOne'), 'error');
        return;
      }
      const zipMax = getBatchZipMax();
      if (ids.length > zipMax) {
        showToast(uiTp('app.batchDownloadMax', { n: zipMax }), 'error');
        return;
      }
      const body = { format, ids };
      if (ctx.shelf != null && Number(ctx.shelf) > 0) {
        body.shelf = Number(ctx.shelf);
      } else if (ctx.adhoc !== true) {
        body.facet = ctx.facet;
        body.value = ctx.value;
      }
      if (toolbar.querySelector('[data-batch-per-book-zip]')?.checked) {
        body.perBookZip = true;
      }
      startNativeBatchZipDownload(body);
      showToast(uiT('app.batchDownloadStarted'), 'info');
      const details = btn.closest('details');
      if (details) details.removeAttribute('open');
    });

    if (scope) updateBatchCountForScope(scope);
  });

  document.addEventListener('change', (e) => {
    if (!e.target || !e.target.classList) return;
    const scope = e.target.closest('.batch-select-scope');

    if (e.target.classList.contains('author-flibusta-series-cb')) {
      const group = e.target.closest('.author-flibusta-group');
      if (!group || !scope) return;
      const bookCbs = [...group.querySelectorAll('input.batch-select-cb')];
      const selectedInGroup = bookCbs.filter((c) => c.checked).length;
      /*
       * Partial select (e.g. series over the ZIP cap) leaves the series box indeterminate.
       * A click then becomes checked=true, which used to try selecting again and
       * made it impossible to clear. Any selection in the group → clear; none → select.
       */
      const clearGroup = selectedInGroup > 0;
      e.target.indeterminate = false;
      if (clearGroup) {
        for (const cb of bookCbs) cb.checked = false;
      } else {
        let checkedInScope = [...scope.querySelectorAll('input.batch-select-cb')]
          .filter((c) => c.checked).length;
        const zipMax = getBatchZipMax();
        let marked = 0;
        for (const cb of bookCbs) {
          if (cb.checked) continue;
          if (checkedInScope >= zipMax) {
            if (marked === 0) {
              showToast(uiTp('app.batchDownloadMaxShort', { n: zipMax }), 'error');
            } else {
              showToast(uiTp('app.batchMarkMax', { n: zipMax }), 'info');
            }
            break;
          }
          cb.checked = true;
          checkedInScope += 1;
          marked += 1;
        }
      }
      syncAuthorFlibustaSeriesCheckboxes(scope);
      updateBatchCountForScope(scope);
      return;
    }

    if (!e.target.classList.contains('batch-select-cb')) return;
    if (e.target.checked && scope) {
      const checked = [...scope.querySelectorAll('input.batch-select-cb')].filter((c) => c.checked).length;
      const zipMax = getBatchZipMax();
      if (checked > zipMax) {
        e.target.checked = false;
        showToast(uiTp('app.batchDownloadMaxShort', { n: zipMax }), 'error');
      }
    }
    syncAuthorFlibustaSeriesCheckboxes(scope);
    updateBatchCountForScope(scope);
  });
}

/**
 * Страницы /facet/* часто попадают в bfcache при «назад» из книги/серии.
 * Вместо полной перезагрузки сбрасываем состояние кнопки «ещё» и переподписываем
 * обработчики — bfcache восстанавливает DOM мгновенно, а fetch-переменные
 * остаются прерванными (abort при pagehide).
 */
function attachBfCacheFacetReload() {
  window.addEventListener('pageshow', (ev) => {
    if (!ev.persisted) return;
    const p = window.location.pathname || '';
    if (p.startsWith('/facet/')) {
      const trigger = document.querySelector('[data-load-more-trigger]');
      if (trigger) {
        trigger.disabled = false;
        trigger.dataset.loadMoreBound = '';
      }
      attachLoadMore();
      loadCardDetails();
    }
  });
}

function attachScrollToTop() {
  const button = document.querySelector('[data-scroll-top]');
  if (!button) {
    return;
  }

  const toggle = () => {
    button.classList.toggle('scroll-to-top-visible', window.scrollY > 400);
  };

  window.addEventListener('scroll', toggle, { passive: true });
  toggle();

  button.addEventListener('click', () => {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });
}

function attachShelfActions() {
  const createForm = document.querySelector('[data-shelf-create]');
  if (createForm) {
    const input = createForm.querySelector('input[name="name"]');
    const toggle = createForm.querySelector('[data-shelf-create-toggle]');
    const setOpen = (open) => {
      createForm.classList.toggle('is-open', open);
      toggle?.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (input) {
        input.tabIndex = open ? 0 : -1;
        input.setAttribute('aria-hidden', open ? 'false' : 'true');
      }
      if (open) requestAnimationFrame(() => input?.focus());
    };
    toggle?.addEventListener('click', () => {
      if (!createForm.classList.contains('is-open')) {
        setOpen(true);
        return;
      }
      if (!(input?.value || '').trim()) {
        setOpen(false);
        return;
      }
      if (typeof createForm.requestSubmit === 'function') createForm.requestSubmit();
      else createForm.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    });
    document.addEventListener('pointerdown', (event) => {
      if (!createForm.classList.contains('is-open')) return;
      if (event.target instanceof Node && createForm.contains(event.target)) return;
      setOpen(false);
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && createForm.classList.contains('is-open')) {
        setOpen(false);
        toggle?.focus();
      }
    });
    createForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!createForm.classList.contains('is-open')) {
        setOpen(true);
        return;
      }
      const name = (input?.value || '').trim();
      if (!name) {
        input?.focus();
        return;
      }
      try {
        const res = await fetch('/api/shelves', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ name })
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          showToast(data.error || uiT('app.shelfCreateError'), 'error');
          return;
        }
        showToast(uiT('app.shelfCreated'), 'success');
        window.location.reload();
      } catch {
        showToast(uiT('app.networkError'), 'error');
      }
    });
  }

  for (const row of document.querySelectorAll('.table-row-clickable[data-href]')) {
    row.addEventListener('click', (e) => {
      if (e.target.closest('button, a, input, [data-sort-handle]')) return;
      window.location.href = row.dataset.href;
    });
  }

  for (const btn of document.querySelectorAll('[data-shelf-delete]')) {
    btn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const id = btn.dataset.shelfDelete;
      const name = btn.dataset.shelfName || '';
      const description = btn.dataset.shelfDescription || '';
      if (!await confirmAction(uiTp('app.shelfDeleteConfirm', { name }), { danger: true })) return;
      let bookIds = [];
      try {
        const booksRes = await fetch(`/api/shelves/${encodeURIComponent(id)}/books`, { credentials: 'same-origin' });
        if (await handleAuthRequired(booksRes)) return;
        if (booksRes.ok) {
          const books = await booksRes.json();
          bookIds = Array.isArray(books) ? books.map((b) => b.id) : [];
        }
      } catch { /* без списка книг отмена создаст пустую полку */ }
      try {
        const delRes = await fetch(`/api/shelves/${encodeURIComponent(id)}`, { method: 'DELETE', credentials: 'same-origin' });
        if (await handleAuthRequired(delRes)) return;
        if (!delRes.ok) {
          showToast(uiT('app.shelfDeleteFail'), 'error');
          return;
        }
        const row = btn.closest('[data-shelf-row]');
        if (!row) {
          showToast(uiT('app.shelfDeleted'), 'success');
          return;
        }
        const wasShared = row.querySelector('form[action$="/shared"] [aria-pressed="true"]') !== null;
        const wasOnHome = row.querySelector('form[action$="/home"] [aria-pressed="true"]') !== null;
        row.style.display = 'none';
        const removeTimer = window.setTimeout(() => {
          if (row.style.display === 'none') row.remove();
        }, 5500);
        showToast(uiT('app.shelfDeleted'), 'success', {
          actionLabel: uiT('app.undo'),
          duration: 5000,
          onAction: () => {
            window.clearTimeout(removeTimer);
            row.style.display = '';
            void (async () => {
              try {
                const createRes = await fetch('/api/shelves', {
                  method: 'POST',
                  credentials: 'same-origin',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ name, description })
                });
                if (await handleAuthRequired(createRes)) return;
                if (!createRes.ok) {
                  const data = await createRes.json().catch(() => ({}));
                  row.style.display = 'none';
                  showToast(data.error || uiT('app.shelfRestoreFail'), 'error');
                  return;
                }
                const data = await createRes.json();
                const newId = data.id;
                for (const bookId of bookIds) {
                  await fetch(`/api/shelves/${newId}/books`, {
                    method: 'POST',
                    credentials: 'same-origin',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ bookId })
                  });
                }
                if (wasShared) {
                  await fetch(`/api/shelves/${newId}/shared`, {
                    method: 'POST',
                    credentials: 'same-origin',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ on: true })
                  });
                }
                if (wasOnHome) {
                  await fetch(`/api/shelves/${newId}/home`, {
                    method: 'POST',
                    credentials: 'same-origin',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ on: true })
                  });
                }
                row.setAttribute('data-shelf-row', String(newId));
                row.setAttribute('data-sort-key', `shelf:${newId}`);
                row.dataset.href = `/shelves/${newId}`;
                row.querySelector('.shelf-row-link')?.setAttribute('href', `/shelves/${newId}`);
                row.querySelector('form[action$="/shared"]')?.setAttribute('action', `/shelves/${newId}/shared`);
                row.querySelector('form[action$="/home"]')?.setAttribute('action', `/shelves/${newId}/home`);
                btn.dataset.shelfDelete = String(newId);
              } catch {
                row.style.display = 'none';
                showToast(uiT('app.networkError'), 'error');
              }
            })();
          }
        });
      } catch {
        showToast(uiT('app.networkError'), 'error');
      }
    });
  }

  for (const btn of document.querySelectorAll('[data-shelf-remove-book]')) {
    btn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const bookId = btn.dataset.shelfRemoveBook;
      const shelfId = btn.dataset.shelfId;
      if (!bookId || !shelfId) return;

      const card = btn.closest('.card');
      const title = (card?.querySelector('h3 a')?.textContent || '').trim();
      const msg = title ? uiTp('app.removeFromShelfConfirm', { title }) : uiT('app.removeFromShelfConfirmShort');
      if (!await confirmAction(msg, { danger: true })) return;

      try {
        const res = await fetch(`/api/shelves/${encodeURIComponent(shelfId)}/books/${encodeURIComponent(bookId)}`, { method: 'DELETE', credentials: 'same-origin' });
        if (await handleAuthRequired(res)) return;
        if (!res.ok) {
          showToast(uiT('app.removeFromShelfFail'), 'error');
          return;
        }
        if (card) {
          card.dataset.pendingShelfRemove = '1';
          card.style.display = 'none';
          const removeTimer = window.setTimeout(() => {
            if (card.dataset.pendingShelfRemove === '1' && card.style.display === 'none') {
              const grid = card.parentElement;
              card.remove();
              if (grid && !grid.querySelector('.card') && document.querySelector('.pagination')) {
                window.location.reload();
              }
            }
          }, 5500);
          showToast(uiT('app.removedFromShelf'), 'success', {
            actionLabel: uiT('app.undo'),
            duration: 5000,
            onAction: () => {
              window.clearTimeout(removeTimer);
              delete card.dataset.pendingShelfRemove;
              void (async () => {
                try {
                  const r = await fetch(`/api/shelves/${encodeURIComponent(shelfId)}/books`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    credentials: 'same-origin',
                    body: JSON.stringify({ bookId })
                  });
                  if (await handleAuthRequired(r)) return;
                  if (!r.ok) {
                    card.dataset.pendingShelfRemove = '1';
                    card.style.display = 'none';
                    showToast(uiT('app.restoreToShelfFail'), 'error');
                    return;
                  }
                  card.style.display = '';
                } catch {
                  card.dataset.pendingShelfRemove = '1';
                  card.style.display = 'none';
                  showToast(uiT('app.networkError'), 'error');
                }
              })();
            }
          });
          return;
        }
        showToast(uiT('app.removedFromShelf'), 'success');
      } catch {
        showToast(uiT('app.networkError'), 'error');
      }
    });
  }
}

function attachBookIllustrationLightbox() {
  const links = [...document.querySelectorAll('[data-illustration-link]')];
  if (!links.length) return;

  const urls = links.map((a) => a.getAttribute('href') || '').filter(Boolean);
  if (!urls.length) return;

  const openAt = (startIndex) => {
    const total = urls.length;
    let index = Math.min(Math.max(0, startIndex), total - 1);
    const html = `
      <div class="modal-header">
        <span>${escapeHtml(uiT('book.illustrations'))}</span>
        <button type="button" class="modal-close" aria-label="${escapeHtml(uiT('reader.close'))}">&times;</button>
      </div>
      <div class="illustration-lightbox-body">
        <button type="button" class="button illustration-lightbox-nav illustration-lightbox-nav-prev" data-illustration-prev aria-label="${escapeHtml(uiT('book.lightboxPrev'))}">‹</button>
        <div class="illustration-lightbox-stage">
          <img class="illustration-lightbox-image" data-illustration-image alt="">
        </div>
        <button type="button" class="button illustration-lightbox-nav illustration-lightbox-nav-next" data-illustration-next aria-label="${escapeHtml(uiT('book.lightboxNext'))}">›</button>
      </div>
      <div class="illustration-lightbox-meta">
        <span class="muted" data-illustration-counter></span>
      </div>
    `;
    const modal = openModal(html, { title: uiT('book.illustrations') });
    const panel = modal.overlay.querySelector('.modal-panel');
    if (!panel) return;
    panel.classList.add('illustration-lightbox-panel');
    const image = panel.querySelector('[data-illustration-image]');
    const counter = panel.querySelector('[data-illustration-counter]');
    const prevBtn = panel.querySelector('[data-illustration-prev]');
    const nextBtn = panel.querySelector('[data-illustration-next]');
    if (!image || !counter || !prevBtn || !nextBtn) return;

    const render = () => {
      image.setAttribute('src', urls[index]);
      counter.textContent = uiTp('book.lightboxCounter', { current: index + 1, total });
      prevBtn.disabled = total <= 1;
      nextBtn.disabled = total <= 1;
    };

    prevBtn.addEventListener('click', () => {
      index = (index - 1 + total) % total;
      render();
    });
    nextBtn.addEventListener('click', () => {
      index = (index + 1) % total;
      render();
    });

    const keyHandler = (event) => {
      if (!document.body.contains(modal.overlay)) {
        document.removeEventListener('keydown', keyHandler, true);
        return;
      }
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        index = (index - 1 + total) % total;
        render();
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        index = (index + 1) % total;
        render();
      }
    };
    document.addEventListener('keydown', keyHandler, true);
    render();
  };

  links.forEach((a, idx) => {
    a.addEventListener('click', (event) => {
      event.preventDefault();
      openAt(idx);
    });
  });
}
