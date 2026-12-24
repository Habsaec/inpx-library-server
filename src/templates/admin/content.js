/**
 * Admin content, duplicates, and collections templates.
 */
import {
  escapeHtml, csrfHiddenField, pageShell, renderAlert,
  t, tp, getLocale, formatLocaleInt, formatLanguageLabel, formatGenreLabel
} from '../shared.js';
import { cspNonceAttr } from '../../middleware/security-headers.js';
import { getGenreGroups, localizeGenreGroupLabel } from '../../genre-map.js';
import { collectionGuide } from '../../help/collection-guide.js';
import { renderAdminHelpLink, renderAdminTabs, renderAdminTabPanel, renderCollapsibleAdminCard } from './helpers.js';

export function renderAdminContent({
  user,
  filtersOnly = false,
  stats,
  indexStatus,
  languages = [],
  excludedLangSet = new Set(),
  genres = [],
  excludedGenreSet = new Set(),
  showDeletedBooks = false,
  fantlabEnabled = false,
  litresEnabled = false,
  defaultLocale = 'auto',
  collectionsCardHtml = '',
  flash = '',
  csrfToken = ''
}) {
  const langExcludedCount = languages.filter(l => excludedLangSet.has(l.code)).length;
  const genreExcludedCount = genres.filter(g => excludedGenreSet.has(g.code)).length;
  const langRows = languages.map(lang => {
    const checked = !excludedLangSet.has(lang.code);
    const label = formatLanguageLabel(lang.code);
    return `
      <tr class="${checked ? '' : 'lang-row-disabled'}">
        <td data-label="" style="text-align:center">
          <input type="checkbox" name="enabled_lang" value="${escapeHtml(lang.code)}" aria-label="${escapeHtml(label)}" ${checked ? 'checked' : ''}>
        </td>
        <td data-label="${escapeHtml(t('admin.content.thName'))}">${escapeHtml(label)}</td>
        <td data-label="${escapeHtml(t('admin.content.thCode'))}" class="muted">${escapeHtml(lang.code)}</td>
        <td data-label="${escapeHtml(t('admin.content.thBooks'))}" style="text-align:right">${formatLocaleInt(lang.bookCount)}</td>
      </tr>`;
  }).join('');

  // Группировка жанров с сортировкой по алфавиту внутри каждой группы
  const genreMap = new Map(genres.map(g => [g.code, g]));
  const groupsDef = getGenreGroups();
  const genreGroupsHtml = [];
  const allGroupedCodes = new Set(Object.values(groupsDef).flat());
  let groupIdx = 0;
  const sortByLabel = (a, b) => {
    const la = formatGenreLabel(a.code);
    const lb = formatGenreLabel(b.code);
    return la.localeCompare(lb, getLocale() === 'en' ? 'en' : 'ru');
  };
  for (const [groupName, codes] of Object.entries(groupsDef)) {
    const items = codes.map(c => genreMap.get(c)).filter(Boolean).sort(sortByLabel);
    if (!items.length) continue;
    const gid = `gg-${groupIdx++}`;
    const allChecked = items.every(g => !excludedGenreSet.has(g.code));
    const noneChecked = items.every(g => excludedGenreSet.has(g.code));
    const excludedInGroup = items.filter(g => excludedGenreSet.has(g.code)).length;
    const rows = items.map(genre => {
      const checked = !excludedGenreSet.has(genre.code);
      const label = formatGenreLabel(genre.code);
      return `
        <tr class="${checked ? '' : 'lang-row-disabled'}">
          <td data-label="" style="text-align:center">
            <input type="checkbox" name="enabled_genre" value="${escapeHtml(genre.code)}" aria-label="${escapeHtml(label)}" ${checked ? 'checked' : ''}>
          </td>
          <td data-label="${escapeHtml(t('admin.content.thName'))}">${escapeHtml(label)}</td>
          <td data-label="${escapeHtml(t('admin.content.thCode'))}" class="muted">${escapeHtml(genre.code)}</td>
          <td data-label="${escapeHtml(t('admin.content.thBooks'))}" style="text-align:right">${formatLocaleInt(genre.bookCount)}</td>
        </tr>`;
    }).join('');
    genreGroupsHtml.push(`
      <div class="acg" style="border:1px solid var(--border);border-radius:var(--radius);overflow:hidden;margin-bottom:6px">
        <div style="display:flex;align-items:center;gap:10px;padding:10px 14px;cursor:pointer;background:var(--surface)" data-toggle-parent-open="1">
          <input type="checkbox" style="flex:none;width:auto" class="genre-group-toggle" data-group="${gid}" aria-label="${escapeHtml(t('admin.content.toggleAll'))}" ${allChecked ? 'checked' : ''} ${!allChecked && !noneChecked ? 'data-indeterminate="1"' : ''}>
          <span style="flex:1 1 auto;font-weight:600;font-size:15px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis">${escapeHtml(localizeGenreGroupLabel(groupName))}</span>
          <span style="flex:none;font-size:13px;color:var(--muted)">${items.length}${excludedInGroup > 0 ? ' / -' + excludedInGroup : ''}</span>
          <span class="acg-arrow" style="flex:none;font-size:11px;color:var(--muted);transition:transform .15s">&#9654;</span>
        </div>
        <div class="acg-body" style="border-top:1px solid var(--border)">
          <table class="admin-table acg-table">
            <colgroup><col style="width:40px"><col><col style="width:30%"><col style="width:80px"></colgroup>
            <thead>
              <tr>
                <th style="width:50px;text-align:center"></th>
                <th>${escapeHtml(t('admin.content.thName'))}</th>
                <th>${escapeHtml(t('admin.content.thCode'))}</th>
                <th style="text-align:right">${escapeHtml(t('admin.content.thBooks'))}</th>
              </tr>
            </thead>
            <tbody data-group="${gid}">${rows}</tbody>
          </table>
        </div>
      </div>`);
  }
  // Uncategorized genres — тоже сортируем по алфавиту
  const uncategorized = genres.filter(g => !allGroupedCodes.has(g.code)).sort(sortByLabel);
  if (uncategorized.length) {
    const gid = `gg-${groupIdx++}`;
    const allChecked = uncategorized.every(g => !excludedGenreSet.has(g.code));
    const noneChecked = uncategorized.every(g => excludedGenreSet.has(g.code));
    const excludedInGroup = uncategorized.filter(g => excludedGenreSet.has(g.code)).length;
    const rows = uncategorized.map(genre => {
      const checked = !excludedGenreSet.has(genre.code);
      const label = formatGenreLabel(genre.code);
      return `
        <tr class="${checked ? '' : 'lang-row-disabled'}">
          <td data-label="" style="text-align:center">
            <input type="checkbox" name="enabled_genre" value="${escapeHtml(genre.code)}" aria-label="${escapeHtml(label)}" ${checked ? 'checked' : ''}>
          </td>
          <td data-label="${escapeHtml(t('admin.content.thName'))}">${escapeHtml(label)}</td>
          <td data-label="${escapeHtml(t('admin.content.thCode'))}" class="muted">${escapeHtml(genre.code)}</td>
          <td data-label="${escapeHtml(t('admin.content.thBooks'))}" style="text-align:right">${formatLocaleInt(genre.bookCount)}</td>
        </tr>`;
    }).join('');
    genreGroupsHtml.push(`
      <div class="acg" style="border:1px solid var(--border);border-radius:var(--radius);overflow:hidden;margin-bottom:6px">
        <div style="display:flex;align-items:center;gap:10px;padding:10px 14px;cursor:pointer;background:var(--surface)" data-toggle-parent-open="1">
          <input type="checkbox" style="flex:none;width:auto" class="genre-group-toggle" data-group="${gid}" aria-label="${escapeHtml(t('admin.content.toggleAll'))}" ${allChecked ? 'checked' : ''} ${!allChecked && !noneChecked ? 'data-indeterminate="1"' : ''}>
          <span style="flex:1 1 auto;font-weight:600;font-size:15px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis">${escapeHtml(t('genre.other'))}</span>
          <span style="flex:none;font-size:13px;color:var(--muted)">${uncategorized.length}${excludedInGroup > 0 ? ' / -' + excludedInGroup : ''}</span>
          <span class="acg-arrow" style="flex:none;font-size:11px;color:var(--muted);transition:transform .15s">&#9654;</span>
        </div>
        <div class="acg-body" style="border-top:1px solid var(--border)">
          <table class="admin-table acg-table">
            <colgroup><col style="width:40px"><col><col style="width:30%"><col style="width:80px"></colgroup>
            <thead>
              <tr>
                <th style="width:50px;text-align:center"></th>
                <th>${escapeHtml(t('admin.content.thName'))}</th>
                <th>${escapeHtml(t('admin.content.thCode'))}</th>
                <th style="text-align:right">${escapeHtml(t('admin.content.thBooks'))}</th>
              </tr>
            </thead>
            <tbody data-group="${gid}">${rows}</tbody>
          </table>
        </div>
      </div>`);
  }

  const langTitle = `${t('admin.content.langSection')} · ${languages.length}${langExcludedCount > 0 ? ` (−${langExcludedCount})` : ''}`;
  const langBody = `
    <div class="admin-card-toolbar">
      <label class="admin-checkbox-label">
        <input type="checkbox" id="lang-toggle-all" title="${escapeHtml(t('admin.content.toggleAll'))}">
        <span class="muted">${escapeHtml(t('admin.content.toggleAll'))}</span>
      </label>
      <input type="search" class="admin-list-filter" data-admin-filter="#admin-lang-list" placeholder="${escapeHtml(t('admin.content.filterPlaceholder'))}" aria-label="${escapeHtml(t('admin.content.filterPlaceholder'))}" autocomplete="off">
    </div>
    <div id="admin-lang-list">
      <table class="admin-table acg-table">
        <thead>
          <tr>
            <th style="width:50px;text-align:center"></th>
            <th>${escapeHtml(t('admin.content.thName'))}</th>
            <th>${escapeHtml(t('admin.content.thCode'))}</th>
            <th style="text-align:right">${escapeHtml(t('admin.content.thBooks'))}</th>
          </tr>
        </thead>
        <tbody>${langRows}</tbody>
      </table>
    </div>
  `;

  const genreTitle = `${t('admin.content.genreSection')} · ${genres.length}${genreExcludedCount > 0 ? ` (−${genreExcludedCount})` : ''}`;
  const genreBody = `
    <div class="admin-card-toolbar">
      <label class="admin-checkbox-label">
        <input type="checkbox" id="genre-toggle-all" title="${escapeHtml(t('admin.content.toggleAll'))}">
        <span class="muted">${escapeHtml(t('admin.content.toggleAll'))}</span>
      </label>
      <input type="search" class="admin-list-filter" data-admin-filter="#admin-genre-list" placeholder="${escapeHtml(t('admin.content.filterPlaceholder'))}" aria-label="${escapeHtml(t('admin.content.filterPlaceholder'))}" autocomplete="off">
    </div>
    <div id="admin-genre-list">
      ${genreGroupsHtml.join('')}
    </div>
  `;

  const filters = `
      ${renderCollapsibleAdminCard({
        id: 'content-languages',
        helpId: 'excluded-languages',
        title: langTitle,
        subtitle: t('admin.content.langHint'),
        body: langBody
      })}

      ${renderCollapsibleAdminCard({
        id: 'content-genres',
        helpId: 'excluded-genres',
        title: genreTitle,
        subtitle: t('admin.content.genreHint'),
        body: genreBody
      })}

      <div class="admin-appearance-save">
        <button type="submit" class="button button-primary admin-appearance-save-btn">${escapeHtml(t('admin.content.save'))}</button>
        <span class="muted admin-compact-btn" style="align-self:center">${escapeHtml(t(filtersOnly ? 'admin.content.filtersHint' : 'admin.content.saveHint'))}</span>
      </div>`;
  const controls = `
    <script${cspNonceAttr()}>
      document.getElementById('lang-toggle-all')?.addEventListener('change', function() {
        document.querySelectorAll('input[name="enabled_lang"]').forEach(cb => { cb.checked = this.checked; });
      });
      document.querySelectorAll('input[name="enabled_lang"]').forEach(cb => {
        cb.addEventListener('change', updateGlobalLangToggle);
      });
      function updateGlobalLangToggle() {
        const all = document.querySelectorAll('input[name="enabled_lang"]');
        const checked = [...all].filter(c => c.checked).length;
        const globalToggle = document.getElementById('lang-toggle-all');
        if (globalToggle) {
          globalToggle.checked = checked === all.length;
          globalToggle.indeterminate = checked > 0 && checked < all.length;
        }
      }
      updateGlobalLangToggle();
      // Global genre toggle
      document.getElementById('genre-toggle-all')?.addEventListener('change', function() {
        const checked = this.checked;
        document.querySelectorAll('input[name="enabled_genre"]').forEach(cb => { cb.checked = checked; });
        document.querySelectorAll('.genre-group-toggle').forEach(cb => { cb.checked = checked; cb.indeterminate = false; });
      });
      // Per-group toggles
      document.querySelectorAll('.genre-group-toggle').forEach(toggle => {
        toggle.addEventListener('click', function(e) { e.stopPropagation(); });
        toggle.addEventListener('change', function() {
          const gid = this.dataset.group;
          const tbody = document.querySelector('tbody[data-group="' + gid + '"]');
          if (!tbody) return;
          tbody.querySelectorAll('input[name="enabled_genre"]').forEach(cb => { cb.checked = this.checked; });
          updateGlobalGenreToggle();
        });
      });
      // Update group toggle state when individual checkboxes change
      document.querySelectorAll('input[name="enabled_genre"]').forEach(cb => {
        cb.addEventListener('change', function() {
          const tbody = this.closest('tbody[data-group]');
          if (!tbody) return;
          const gid = tbody.dataset.group;
          const groupToggle = document.querySelector('.genre-group-toggle[data-group="' + gid + '"]');
          if (!groupToggle) return;
          const boxes = tbody.querySelectorAll('input[name="enabled_genre"]');
          const checked = [...boxes].filter(c => c.checked).length;
          groupToggle.checked = checked === boxes.length;
          groupToggle.indeterminate = checked > 0 && checked < boxes.length;
          updateGlobalGenreToggle();
        });
      });
      // Set initial indeterminate state
      document.querySelectorAll('.genre-group-toggle[data-indeterminate]').forEach(cb => { cb.indeterminate = true; });
      function updateGlobalGenreToggle() {
        const all = document.querySelectorAll('input[name="enabled_genre"]');
        const checked = [...all].filter(c => c.checked).length;
        const globalToggle = document.getElementById('genre-toggle-all');
        if (globalToggle) {
          globalToggle.checked = checked === all.length;
          globalToggle.indeterminate = checked > 0 && checked < all.length;
        }
      }
      updateGlobalGenreToggle();
    </script>`;
  if (filtersOnly) {
    return `<form method="post" action="/admin/content" class="admin-form-stack">
      ${csrfHiddenField(csrfToken)}
      <input type="hidden" name="filtersOnly" value="1">
      <input type="hidden" name="listedLanguages" value="${escapeHtml(languages.map(l => l.code).sort().join(','))}">
      <input type="hidden" name="listedGenres" value="${escapeHtml(genres.map(g => g.code).sort().join(','))}">
      ${filters}
    </form>${controls}`;
  }

  const catalogTabHtml = `
    <div class="admin-card admin-card--form">
      <div class="admin-card-title">${escapeHtml(t('admin.defaultLocale'))}${renderAdminHelpLink('default-ui-lang')}</div>
      <div class="admin-card-subtitle">${escapeHtml(t('admin.defaultLocaleHint'))}</div>
      <form action="/admin/settings/site-name" method="post" data-track-dirty>
        ${csrfHiddenField(csrfToken)}
        <input type="hidden" name="redirectTo" value="/admin/content">
        <div class="admin-toolbar">
          <div class="admin-toolbar-group">
            <label for="admin-default-locale" class="visually-hidden">${escapeHtml(t('admin.defaultLocale'))}</label>
            <select id="admin-default-locale" name="defaultLocale" style="max-width:280px">
              <option value="auto" ${defaultLocale === 'auto' || (defaultLocale !== 'ru' && defaultLocale !== 'en') ? 'selected' : ''}>${escapeHtml(t('admin.defaultLocaleAuto'))}</option>
              <option value="ru" ${defaultLocale === 'ru' ? 'selected' : ''}>${escapeHtml(t('admin.defaultLocaleRu'))}</option>
              <option value="en" ${defaultLocale === 'en' ? 'selected' : ''}>${escapeHtml(t('admin.defaultLocaleEn'))}</option>
            </select>
            <button type="submit" class="button button-primary">${escapeHtml(t('admin.save'))}</button>
          </div>
        </div>
      </form>
    </div>

    <form method="POST" action="/admin/content" class="admin-form-stack">
      ${csrfHiddenField(csrfToken)}
      <div class="admin-card">
        <div class="admin-card-title">${escapeHtml(t('admin.content.visibilityTitle'))}${renderAdminHelpLink('catalog')}</div>
        <div class="admin-card-subtitle">${escapeHtml(tp('admin.content.statsDesc', { langTotal: languages.length, langExcluded: langExcludedCount, genreTotal: genres.length, genreExcluded: genreExcludedCount }))}</div>
        <div class="admin-form-grid admin-form-grid--align-start">
          <div class="admin-field-group">
            <div class="admin-subsection-title">${escapeHtml(t('admin.content.deletedSection'))}${renderAdminHelpLink('show-deleted-books')}</div>
            <span class="admin-field-hint">${escapeHtml(t('admin.content.deletedHint'))}</span>
            <label class="admin-checkbox-label" style="align-items:flex-start;">
              <input type="checkbox" name="show_deleted_books" value="1" ${showDeletedBooks ? 'checked' : ''}>
              <span>
                <strong>${escapeHtml(t('admin.content.deletedToggle'))}</strong>
                <span class="admin-field-hint" style="display:block;">${escapeHtml(t('admin.content.deletedToggleHint'))}</span>
              </span>
            </label>
          </div>
          <div class="admin-field-group">
            <div class="admin-subsection-title">${escapeHtml(t('admin.content.fantlabSection'))}${renderAdminHelpLink('external-services')}</div>
            <span class="admin-field-hint">${escapeHtml(t('admin.content.fantlabHint'))}</span>
            <label class="admin-checkbox-label" style="align-items:flex-start;">
              <input type="checkbox" name="fantlab_enabled" value="1" ${fantlabEnabled ? 'checked' : ''}>
              <span>
                <strong>${escapeHtml(t('admin.content.fantlabToggle'))}</strong>
                <span class="admin-field-hint" style="display:block;">${escapeHtml(t('admin.content.fantlabToggleHint'))}</span>
              </span>
            </label>
            <label class="admin-checkbox-label" style="align-items:flex-start;">
              <input type="checkbox" name="litres_enabled" value="1" ${litresEnabled ? 'checked' : ''}>
              <span>
                <strong>${escapeHtml(t('admin.content.litresToggle'))}</strong>
                <span class="admin-field-hint" style="display:block;">${escapeHtml(t('admin.content.litresToggleHint'))}</span>
              </span>
            </label>
          </div>
        </div>
      </div>

      ${filters}
    </form>
  `;

  const content = `
    ${flash ? renderAlert('success', flash) : ''}
    <p class="admin-page-intro">${escapeHtml(t('admin.content.intro'))} <a href="/admin/conversion">${escapeHtml(t('admin.content.conversionLink'))}</a></p>
    ${renderAdminTabs('content', [
    { id: 'catalog', label: t('admin.content.tabCatalog') },
    { id: 'collections', label: t('admin.content.tabCollections') }
  ])}
    ${renderAdminTabPanel('content', 'catalog', catalogTabHtml)}
    ${renderAdminTabPanel('content', 'collections', collectionsCardHtml)}
    ${controls}`;

  return pageShell({
    title: t('admin.content.pageTitle'),
    content,
    user,
    stats,
    indexStatus,
    breadcrumbs: [{ label: t('admin.badge'), href: '/admin' }, { label: t('admin.content.pageTitle') }],
    mode: 'admin',
    currentPath: '/admin/content',
    csrfToken
  });
}

export function renderAdminDuplicates({ user, stats, indexStatus, flash = '', csrfToken = '' }) {
  /* Поиск дубликатов и список подавленных книг разнесены по вкладкам;
     прогресс-полоска, тулбар и списки рисуются клиентским JS
     (см. initDuplicatesPage в public/app.js). */
  const content = `
    ${flash ? renderAlert('success', flash) : ''}
    <p class="admin-page-intro">${escapeHtml(t('admin.duplicates.intro'))}</p>
    <div data-duplicates-page data-page="1">
      ${['dup-scan', 'dup-auto-clean', 'dup-manual-suppress', 'suppressed'].map(id =>
        `<template data-dup-help="${id}">${renderAdminHelpLink(id)}</template>`).join('')}
      ${renderAdminTabs('duplicates', [
        { id: 'duplicates', label: t('admin.duplicates.tabDuplicates') },
        { id: 'suppressed', label: t('admin.duplicates.tabSuppressed') }
      ])}
      ${renderAdminTabPanel('duplicates', 'duplicates', '<div id="dup-filter-wrap"></div><div id="dup-results"></div>')}
      ${renderAdminTabPanel('duplicates', 'suppressed', '<div id="supp-wrap"></div>')}
    </div>
  `;
  return pageShell({ title: t('admin.nav.duplicates'), content, user, stats, indexStatus, breadcrumbs: [{ label: t('admin.nav.duplicates') }], mode: 'admin', currentPath: '/admin/duplicates', csrfToken });
}

/** Admin → Content: on/off, delete uploaded ones, re-match, upload JSON. Rendered outside the content form. */
export function renderAdminCollectionsCard({ collections = [], matching = false, csrfToken = '', error = '' }) {
  const guide = collectionGuide[getLocale()] || collectionGuide.ru;
  const rows = collections.map((c) => `
    <tr class="${c.enabled ? '' : 'lang-row-disabled'}">
      <td data-label="${escapeHtml(t('admin.collections.thTitle'))}">
        <a href="/collections/${encodeURIComponent(c.slug)}">${escapeHtml(c.title)}</a>
        <div class="muted" style="font-size:12px">${escapeHtml(c.slug)}${c.builtin ? ` · ${escapeHtml(t('admin.collections.builtin'))}` : ''}</div>
      </td>
      <td data-label="${escapeHtml(t('admin.collections.thFound'))}" style="text-align:right;white-space:nowrap">${c.matching ? '…' : `${formatLocaleInt(c.found)} / ${formatLocaleInt(c.total)}`}</td>
      <td data-label="" style="text-align:right;white-space:nowrap">
        <div class="admin-inline-row" style="justify-content:flex-end;">
          <form method="post" action="/admin/collections/${c.id}/toggle" class="admin-inline-form">
            ${csrfHiddenField(csrfToken)}
            <input type="hidden" name="enabled" value="${c.enabled ? '0' : '1'}">
            <button type="submit" class="button admin-compact-btn">${escapeHtml(c.enabled ? t('admin.collections.disable') : t('admin.collections.enable'))}</button>
          </form>
          ${c.builtin ? '' : `<form method="post" action="/admin/collections/${c.id}/delete" class="admin-inline-form" data-confirm="${escapeHtml(tp('admin.collections.deleteConfirm', { title: c.title }))}">
            ${csrfHiddenField(csrfToken)}
            <button type="submit" class="button button-danger admin-compact-btn">${escapeHtml(t('admin.collections.delete'))}</button>
          </form>`}
        </div>
      </td>
    </tr>`).join('');
  const statusBadge = matching
    ? t('admin.collections.matching')
    : tp('admin.collections.enabledCount', { count: collections.filter((c) => c.enabled).length });
  return `
    <div class="admin-layout-2col" id="collections">
      <div class="admin-card">
        <div class="admin-card-head">
          <div>
            <div class="admin-card-title">${escapeHtml(tp('admin.collections.listTitle', { total: collections.length }))}${renderAdminHelpLink('collections')}</div>
            <div class="admin-card-subtitle">${escapeHtml(t('admin.collections.hint'))}</div>
          </div>
          <span class="admin-chip admin-compact-btn">${escapeHtml(statusBadge)}</span>
        </div>
        ${error ? renderAlert('error', error) : ''}
        ${collections.length ? `<div class="admin-table-scroll"><table class="admin-table admin-collections-table" style="width:100%">
          <thead><tr>
            <th>${escapeHtml(t('admin.collections.thTitle'))}</th>
            <th style="text-align:right">${escapeHtml(t('admin.collections.thFound'))}</th>
            <th></th>
          </tr></thead>
          <tbody>${rows}</tbody>
        </table></div>` : ''}
        <div class="admin-actions-row">
          <form method="post" action="/admin/collections/rematch" class="admin-inline-form">
            ${csrfHiddenField(csrfToken)}
            <button type="submit" class="button" ${matching ? 'disabled' : ''}>${escapeHtml(matching ? t('admin.collections.matching') : t('admin.collections.rematch'))}</button>
          </form>
        </div>
      </div>

      <div class="admin-card">
        <div class="admin-card-title">${escapeHtml(t('admin.collections.importLabel'))}${renderAdminHelpLink('collections-import')}</div>
        <div class="admin-card-subtitle">${escapeHtml(t('admin.collections.importHint'))}</div>
        <details class="admin-field-group">
          <summary style="cursor:pointer;color:var(--accent)">${escapeHtml(guide.heading)}</summary>
          <p>${escapeHtml(guide.prepare)}</p>
          <div class="admin-field-group">
            <label for="collection-example">${escapeHtml(guide.exampleLabel)}</label>
            <textarea id="collection-example" readonly rows="16" spellcheck="false">${escapeHtml(JSON.stringify(guide.example, null, 2))}</textarea>
          </div>
          <ol>
            <li>${escapeHtml(guide.identity)}</li>
            <li>${escapeHtml(guide.books)}</li>
            <li>${escapeHtml(guide.optional)}</li>
            <li>${escapeHtml(guide.check)}</li>
          </ol>
          <p>${escapeHtml(guide.missing)}</p>
        </details>
        <form method="post" action="/admin/collections/import">
          ${csrfHiddenField(csrfToken)}
          <div class="admin-field-group">
            <label for="admin-collection-file">${escapeHtml(t('admin.collections.importLabel'))}</label>
            <input id="admin-collection-file" type="file" accept=".json,application/json"
              data-file-to-textarea="json">
          </div>
          <div class="admin-field-group">
            <label for="admin-collection-json">${escapeHtml(t('admin.collections.importPaste'))}</label>
            <textarea id="admin-collection-json" name="json" rows="6" placeholder='{"slug":"my-list","title":"…","items":[{"author":"…","title":"…"}]}'></textarea>
          </div>
          <div class="admin-actions-row">
            <button type="submit" class="button button-primary">${escapeHtml(t('admin.collections.import'))}</button>
          </div>
        </form>
      </div>
    </div>`;
}
