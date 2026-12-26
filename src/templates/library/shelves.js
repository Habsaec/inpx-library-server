/**
 * Shelves and collections templates.
 */
import {
  escapeHtml, csrfHiddenField, pageShell,
  renderBookGrid, renderCardCover, renderEmptyState, renderPagination,
  renderDownloadMenu, renderBatchDownloadToolbar, renderBookFlibustaList,
  renderListRemoveBtn, bookCardDataAttrs, batchBookIdDataAttr,
  uniqueBooksById, batchSelectInputAttrs,
  canDownloadInUi, renderAuthorLinks, renderSeriesLinks,
  bookPagePath, apiBookPath,
  t, tp, countLabel, formatLocaleInt, formatGenreLabel
} from '../shared.js';
import { orderShelves } from '../../home-layout.js';
import { getUserDownloadFormat } from '../../db.js';
import { renderViewToggle } from './catalog.js';
import { renderSortHandle } from './profile.js';

function summarizeSmartShelfQuery(query) {
  const p = new URLSearchParams(String(query || ''));
  const parts = [];
  if (p.get('q')) parts.push(tp('smartShelves.filter.q', { value: p.get('q') }));
  for (const g of p.getAll('genre')) parts.push(tp('catalog.filter.genre', { value: formatGenreLabel(g) }));
  if (p.get('lang')) parts.push(tp('catalog.filter.lang', { value: p.get('lang').toUpperCase() }));
  if (p.get('format')) parts.push(tp('catalog.filter.format', { value: p.get('format').toUpperCase() }));
  if (p.get('year')) parts.push(tp('catalog.filter.year', { value: p.get('year') }));
  if (p.get('minRate')) parts.push(tp('catalog.filter.minRate', { value: p.get('minRate') }));
  if (p.get('hasSeries') === '1') parts.push(t('catalog.filter.hasSeries'));
  if (p.get('hasSeries') === '0') parts.push(t('catalog.filter.noSeries'));
  return parts.join(' · ');
}

/** «На главной» as a house icon (lit when pinned), like the app's `ShelfHomeToggle`. */
function renderShelfHomeForm(action, onHome, csrfToken, next = '') {
  const label = t(onHome ? 'shelves.home.remove' : 'shelves.home.add');
  return `
    <form method="post" action="${escapeHtml(action)}" class="admin-inline-form">
      ${csrfHiddenField(csrfToken)}
      ${next ? `<input type="hidden" name="next" value="${escapeHtml(next)}">` : ''}
      <input type="hidden" name="on" value="${onHome ? '0' : '1'}">
      <button type="submit" class="shelf-home-toggle${onHome ? ' is-active' : ''}" aria-pressed="${onHome ? 'true' : 'false'}" title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="${onHome ? '2.4' : '1.75'}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 21v-8a1 1 0 0 0-1-1h-2a1 1 0 0 0-1 1v8"/><path d="M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg></button>
    </form>`;
}

/** «Общая полка» as a users icon (lit when shared with all server users). */
function renderShelfSharedForm(action, isShared, csrfToken, next = '') {
  const active = Boolean(isShared);
  const label = t(active ? 'shelves.shared.disable' : 'shelves.shared.enable');
  return `
    <form method="post" action="${escapeHtml(action)}" class="admin-inline-form">
      ${csrfHiddenField(csrfToken)}
      ${next ? `<input type="hidden" name="next" value="${escapeHtml(next)}">` : ''}
      <input type="hidden" name="on" value="${active ? '0' : '1'}">
      <button type="submit" class="shelf-home-toggle${active ? ' is-active' : ''}" aria-pressed="${active ? 'true' : 'false'}" title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="${active ? '2.4' : '1.75'}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg></button>
    </form>`;
}

const SMART_SHELF_ICON = '<svg class="shelf-smart-icon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>';

/** One row of the shelves list: a regular shelf, or a smart one (saved catalog filter, search icon). */
function renderShelfListRow(shelf, { sortable, csrfToken }) {
  const smart = shelf.kind === 'smart';
  const covers = shelf.previewBookIds && shelf.previewBookIds.length ? `
                  <div class="shelf-covers-preview">
                    ${shelf.previewBookIds.map((bookId) => `<img class="shelf-cover-thumb" src="${apiBookPath(bookId, 'cover-thumb')}" alt="" loading="lazy" data-img-error="hide">`).join('')}
                  </div>` : '';
  const actions = smart
    ? `${renderShelfHomeForm(`/shelves/smart/${shelf.id}/home`, shelf.onHome, csrfToken)}
                <form method="post" action="/shelves/smart/${shelf.id}/delete" class="admin-inline-form" data-confirm="${escapeHtml(tp('smartShelves.deleteConfirm', { name: shelf.name }))}">
                  ${csrfHiddenField(csrfToken)}
                  <button type="submit" class="profile-remove-btn account-list-remove" title="${escapeHtml(t('smartShelves.delete'))}" aria-label="${escapeHtml(t('smartShelves.delete'))}">&times;</button>
                </form>`
    : `${renderShelfSharedForm(`/shelves/${shelf.id}/shared`, shelf.isShared, csrfToken)}
                ${renderShelfHomeForm(`/shelves/${shelf.id}/home`, shelf.onHome, csrfToken)}
                ${typeof shelf.id === 'number' ? `<a class="button shelf-export-inpx" href="/api/shelves/${shelf.id}/export-inpx" title="${escapeHtml(t('shelves.exportInpx'))}" aria-label="${escapeHtml(t('shelves.exportInpx'))}">${escapeHtml(t('shelves.exportInpx'))}</a>` : ''}
                ${renderListRemoveBtn({
                  titleKey: 'shelves.delete',
                  extraAttrs: `data-shelf-delete="${shelf.id}" data-shelf-name="${escapeHtml(shelf.name)}" data-shelf-description="${escapeHtml(shelf.description || '')}"`
                })}`;
  return `
            <div class="table-row table-row-clickable account-list-row shelf-list-row${smart ? ' is-smart' : ''}"${smart ? '' : ` data-shelf-row="${shelf.id}"`} data-href="${escapeHtml(smart ? shelf.catalogUrl : `/shelves/${shelf.id}`)}" data-sort-key="${smart ? 'smart' : 'shelf'}:${shelf.id}">
              ${sortable ? renderSortHandle(shelf.name) : ''}
              <div class="account-list-row-main shelf-row-info">
                <strong><a class="shelf-row-link" href="${escapeHtml(smart ? shelf.catalogUrl : `/shelves/${shelf.id}`)}">${smart ? `<span class="shelf-smart-mark" title="${escapeHtml(t('smartShelves.badge'))}">${SMART_SHELF_ICON}<span class="visually-hidden">${escapeHtml(t('smartShelves.badge'))}: </span></span>` : ''}${escapeHtml(shelf.name)}</a></strong>
                ${smart
                  ? `<br><span class="muted">${escapeHtml(summarizeSmartShelfQuery(shelf.query))}</span>`
                  : (shelf.description ? `<br><span class="muted">${escapeHtml(shelf.description)}</span>` : '')}
                ${shelf.bookCount != null ? `<br><span class="muted">${countLabel('book', shelf.bookCount)}</span>` : ''}
                ${covers}
              </div>
              <div class="shelf-row-actions">
                ${actions}
              </div>
            </div>`;
}

/**
 * /shelves: one list of regular and smart shelves (smart ones marked by a search icon) in the
 * user's order (`homeLayout.shelfOrder`), drag-sortable as a whole — the home page follows it.
 */
export function renderShelves({ shelves = [], sharedShelves = [], smartShelves = [], shelfOrder = [], user, stats, indexStatus, csrfToken = '' }) {
  const all = orderShelves([
    ...shelves.map((shelf) => ({ ...shelf, kind: 'shelf' })),
    ...smartShelves.map((shelf) => ({ ...shelf, kind: 'smart' }))
  ], shelfOrder);
  const sortable = all.length > 1;
  const sharedSection = sharedShelves.length ? `
    <section class="library-shelf">
      <div class="section-title">
        <h2>${escapeHtml(t('shelves.sharedTitle'))}</h2>
      </div>
      <p class="muted shelf-sort-hint">${escapeHtml(t('shelves.sharedSubtitle'))}</p>
      <div class="table-list entity-list">
        ${sharedShelves.map((shelf) => {
          const covers = shelf.previewBookIds && shelf.previewBookIds.length ? `
            <div class="shelf-covers-preview">
              ${shelf.previewBookIds.map((bookId) => `<img class="shelf-cover-thumb" src="${apiBookPath(bookId, 'cover-thumb')}" alt="" loading="lazy" data-img-error="hide">`).join('')}
            </div>` : '';
          return `
            <div class="table-row table-row-clickable account-list-row shelf-list-row" data-href="/shelves/${shelf.id}">
              <div class="account-list-row-main shelf-row-info">
                <strong><a class="shelf-row-link" href="/shelves/${shelf.id}">${escapeHtml(shelf.name)}</a></strong>
                <br><span class="muted">${escapeHtml(tp('shelves.sharedBy', { owner: shelf.owner || '' }))}${shelf.bookCount != null ? ` · ${countLabel('book', shelf.bookCount)}` : ''}</span>
                ${shelf.description ? `<br><span class="muted">${escapeHtml(shelf.description)}</span>` : ''}
                ${covers}
              </div>
            </div>`;
        }).join('')}
      </div>
    </section>` : '';
  const content = `
    <section class="page-intro page-intro-slim">
      <div class="page-intro-copy">
        <h1>${escapeHtml(t('shelves.title'))}</h1>
        <p>${escapeHtml(t('shelves.subtitle'))}</p>
      </div>
    </section>
    <section class="library-shelf">
      <div class="section-title">
        <h2>${escapeHtml(t('shelves.listTitle'))}</h2>
      </div>
      <form data-shelf-create>
        <button type="button" class="shelf-create-toggle" data-shelf-create-toggle aria-expanded="false" aria-label="${escapeHtml(t('shelves.create'))}" title="${escapeHtml(t('shelves.create'))}"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg></button>
        <input type="text" name="name" placeholder="${escapeHtml(t('shelves.newPlaceholder'))}" aria-label="${escapeHtml(t('shelves.newPlaceholder'))}" maxlength="80" autocomplete="off" tabindex="-1" aria-hidden="true">
      </form>
      ${sortable ? `<p class="muted shelf-sort-hint">${escapeHtml(t('shelves.sortHint'))}</p>` : ''}
      ${smartShelves.length ? `<p class="muted shelf-sort-hint shelf-smart-hint">${SMART_SHELF_ICON} ${escapeHtml(t('smartShelves.hint'))}</p>` : ''}
      ${all.length ? `
        <div class="table-list entity-list"${sortable ? ' data-sortable data-sort-url="/shelves/order"' : ''}>
          ${all.map((shelf) => renderShelfListRow(shelf, { sortable, csrfToken })).join('')}
        </div>
      ` : renderEmptyState({ kind: 'shelf', title: t('shelves.emptyTitle'), text: t('shelves.emptyText') })}
    </section>
    ${sharedSection}`;
  return pageShell({ title: t('shelves.title'), content, user, stats, indexStatus, breadcrumbs: [{ label: t('nav.home'), href: '/' }, { label: t('shelves.title') }], currentPath: '/shelves', csrfToken });
}

function collectionFoundLine(collection) {
  return collection.matching
    ? t('collections.matching')
    : tp('collections.foundOf', { found: formatLocaleInt(collection.found), total: formatLocaleInt(collection.total) });
}

/** «Подборки» (src/collections.js): the same rows as «Мои полки», read-only. */
export function renderCollections({ collections = [], user, stats, indexStatus, csrfToken = '' }) {
  const sortable = Boolean(user) && collections.length > 1;
  const rows = collections.map((c) => `
            <div class="table-row table-row-clickable account-list-row shelf-list-row" data-href="/collections/${encodeURIComponent(c.slug)}" data-sort-key="${escapeHtml(c.slug)}">
              ${sortable ? renderSortHandle(c.title) : ''}
              <div class="account-list-row-main shelf-row-info">
                <strong><a href="/collections/${encodeURIComponent(c.slug)}">${escapeHtml(c.title)}</a></strong>
                ${c.description ? `<br><span class="muted">${escapeHtml(c.description)}</span>` : ''}
                <br><span class="muted">${escapeHtml(collectionFoundLine(c))}</span>
                ${c.previewBookIds.length ? `
                  <div class="shelf-covers-preview">
                    ${c.previewBookIds.map((bookId) => `<img class="shelf-cover-thumb" src="${apiBookPath(bookId, 'cover-thumb')}" alt="" loading="lazy" data-img-error="hide">`).join('')}
                  </div>` : ''}
              </div>
              ${user ? `<div class="shelf-row-actions">${renderShelfHomeForm(`/collections/${encodeURIComponent(c.slug)}/home`, c.onHome, csrfToken, '/collections')}</div>` : ''}
            </div>`).join('');
  const content = `
    <section class="page-intro page-intro-slim">
      <div class="page-intro-copy">
        <h1>${escapeHtml(t('collections.title'))}</h1>
        <p>${escapeHtml(t('collections.intro'))}</p>
      </div>
    </section>
    <section class="library-shelf">
      ${sortable ? `<p class="muted shelf-sort-hint">${escapeHtml(t('collections.sortHint'))}</p>` : ''}
      ${collections.length
        ? `<div class="table-list entity-list"${sortable ? ' data-sortable data-sort-url="/collections/order"' : ''}>${rows}</div>`
        : renderEmptyState({ kind: 'shelf', title: t('collections.emptyTitle'), text: t('collections.emptyText'), actionHref: '/catalog', actionLabel: t('favorites.toCatalog') })}
    </section>`;
  return pageShell({ title: t('collections.title'), content, user, stats, indexStatus, breadcrumbs: [{ label: t('nav.home'), href: '/' }, { label: t('collections.title') }], currentPath: '/collections', csrfToken });
}

/**
 * One collection: found books as any library section (covers or list, batch select), in the list's
 * order; the entries the library does not have follow as plain rows with a catalog search link.
 */
export function renderCollection({ collection, listView = false, user, stats, indexStatus, csrfToken = '', readBookIds = null }) {
  const base = `/collections/${encodeURIComponent(collection.slug)}`;
  const books = uniqueBooksById(collection.items.map((i) => i.book).filter(Boolean));
  const missing = collection.items.filter((i) => !i.book);
  const showBatch = Boolean(canDownloadInUi(user) && books.length);
  const booksList = listView
    ? renderBookFlibustaList(books, { user, batchSelect: showBatch })
    : renderBookGrid(books, { isAuthenticated: Boolean(user), batchSelect: showBatch, user, readBookIds, eagerCount: 6 });
  const source = collection.source
    ? `<p class="muted">${escapeHtml(t('collections.source'))}: ${collection.sourceUrl
      ? `<a href="${escapeHtml(collection.sourceUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(collection.source)}</a>`
      : escapeHtml(collection.source)}</p>`
    : '';
  const summary = [
    collectionFoundLine(collection),
    user && collection.found ? tp('collections.readOf', { n: formatLocaleInt(collection.read) }) : ''
  ].filter(Boolean).join(' · ');
  const missingRows = missing.map((item) => {
    const q = [item.title, item.author].filter(Boolean).join(' ');
    const meta = [item.author, item.year ? String(item.year) : '', item.note].filter(Boolean).join(' · ');
    return `
          <div class="table-row">
            <span><strong>${escapeHtml(item.title)}</strong>${meta ? `<br><span class="muted">${escapeHtml(meta)}</span>` : ''}</span>
            <a class="button" href="/catalog?q=${encodeURIComponent(q)}">${escapeHtml(t('collections.searchMissing'))}</a>
          </div>`;
  }).join('');
  const content = `
    <section class="page-intro catalog-page-intro">
      <div class="page-intro-copy">
        <h1>${escapeHtml(collection.title)}</h1>
        ${collection.description ? `<p>${escapeHtml(collection.description)}</p>` : ''}
        ${source}
      </div>
      ${books.length || user ? `<div class="actions">${user ? renderShelfHomeForm(`${base}/home`, collection.onHome, csrfToken, base) : ''}${books.length ? renderViewToggle({ href: `${base}?view=${listView ? 'grid' : 'list'}`, isListView: listView }) : ''}</div>` : ''}
    </section>
    <div class="list-context-hint list-context-hint-spacious">${escapeHtml(summary)}</div>
    ${books.length ? `
    <section class="library-shelf library-shelf-primary">
      <h2 class="visually-hidden">${escapeHtml(t('catalog.booksHeading'))}</h2>
      ${showBatch ? `<div class="batch-select-scope">${renderBatchDownloadToolbar({ adhoc: true }, { user })}${booksList}</div>` : booksList}
    </section>` : ''}
    ${missing.length ? `
    <section class="library-shelf">
      <div class="section-title"><h2>${escapeHtml(t('collections.missing'))}</h2></div>
      <div class="table-list entity-list">${missingRows}</div>
    </section>` : ''}`;
  return pageShell({
    title: collection.title,
    content,
    user,
    stats,
    indexStatus,
    breadcrumbs: [{ label: t('nav.home'), href: '/' }, { label: t('collections.title'), href: '/collections' }, { label: collection.title }],
    currentPath: '/collections',
    csrfToken,
    readBookIds
  });
}

export function renderShelfDetail({ shelf, books = [], page = 1, pageSize = 24, total = books.length, user, stats, indexStatus, csrfToken = '', readBookIds = null }) {
  const uniqueBooks = uniqueBooksById(books);
  const isOwner = shelf.isOwner !== false;
  const shelfBatch = Boolean(uniqueBooks.length && canDownloadInUi(user));
  const preferredFormat = canDownloadInUi(user) && user?.username ? getUserDownloadFormat(user.username) : '';
  const ownerLine = !isOwner && (shelf.owner || shelf.username)
    ? `<p class="muted">${escapeHtml(tp('shelves.sharedBy', { owner: shelf.owner || shelf.username }))}</p>`
    : '';
  const exportInpxAction = `<a class="button batch-fab-btn shelf-export-inpx" href="/api/shelves/${shelf.id}/export-inpx">${escapeHtml(t('shelves.exportInpx'))}</a>`;
  const content = `
    ${shelfBatch ? '<div class="batch-select-scope">' : ''}
    <section class="page-intro page-intro-slim">
      <div class="page-intro-copy">
        <h1>${escapeHtml(shelf.name)}</h1>
        ${ownerLine}
        ${shelf.description ? `<p>${escapeHtml(shelf.description)}</p>` : `<p class="muted">${countLabel('book', total)} ${escapeHtml(t('shelves.onShelf'))}</p>`}
      </div>
      ${isOwner ? `<div class="page-intro-actions">${renderShelfSharedForm(`/shelves/${shelf.id}/shared`, shelf.isShared, csrfToken, `/shelves/${shelf.id}${page > 1 ? `?page=${page}` : ''}`)}</div>` : ''}
    </section>
    ${shelfBatch ? renderBatchDownloadToolbar({ shelf: shelf.id }, { user, extraActions: exportInpxAction }) : ''}
    ${uniqueBooks.length ? `
      <h2 class="visually-hidden">${escapeHtml(t('catalog.booksHeading'))}</h2>
      <div class="grid">
        ${uniqueBooks.map((book, idx) => `
          <article class="card" ${bookCardDataAttrs(book.id)}>
            ${shelfBatch ? `<label class="batch-select-hit" title="${escapeHtml(t('batch.selectTitle'))}"><input type="checkbox" class="batch-select-cb" ${batchSelectInputAttrs(book.id)} ${batchBookIdDataAttr(book.id)} aria-label="${escapeHtml(t('batch.selectAria'))}"></label>` : ''}
            ${renderCardCover(book, { readBookIds, downloadHtml: renderDownloadMenu(book, { compact: true, user, preferredFormat }), user, eager: idx < 6, fetchPriority: idx < 2 ? 'high' : '' })}
            <div class="meta">
              <h3><a href="${bookPagePath(book.id)}">${escapeHtml(book.title)}</a></h3>
              <div class="author">${book.authors ? renderAuthorLinks(book.authorsList, { limit: 1, bookAuthors: book.authors, popoverId: `shelf-a-${book.id}` }) : escapeHtml(t('book.authorUnknown'))}</div>
              ${book.seriesList?.length ? `<div class="card-series">${renderSeriesLinks(book.seriesList, { limit: 1, popoverId: `shelf-s-${book.id}` })}</div>` : ''}
              ${isOwner ? `<div class="card-actions card-actions-favorites">
                <button class="button card-remove-favorite-action" type="button" data-shelf-remove-book="${escapeHtml(book.id)}" data-shelf-id="${shelf.id}">${escapeHtml(t('book.remove'))}</button>
              </div>` : ''}
            </div>
          </article>
        `).join('')}
      </div>
    ` : renderEmptyState({ kind: 'shelf', title: t('shelfDetail.emptyTitle'), text: t('shelfDetail.emptyText'), actionHref: '/catalog', actionLabel: t('favorites.toCatalog'), secondaryHref: '/shelves', secondaryLabel: t('shelves.listTitle') })}
    ${shelfBatch ? '</div>' : ''}
    ${renderPagination(`/shelves/${shelf.id}`, page, pageSize, total)}`;
  return pageShell({ title: shelf.name, content, user, stats, indexStatus, breadcrumbs: [{ label: t('nav.home'), href: '/' }, { label: t('shelves.title'), href: '/shelves' }, { label: shelf.name }], currentPath: '/shelves', csrfToken, readBookIds });
}
