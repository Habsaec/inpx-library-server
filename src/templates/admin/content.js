/**
 * Admin content, duplicates, and collections templates.
 */
import {
  escapeHtml, csrfHiddenField, pageShell, renderAlert,
  t, tp, getLocale, formatLocaleInt, formatLanguageLabel, formatGenreLabel
} from '../shared.js';
import { cspNonceAttr } from '../../middleware/security-headers.js';
import { getGenreGroups, localizeGenreGroupLabel } from '../../genre-map.js';
import { renderAdminTabs } from './helpers.js';

export function renderAdminContent({
  user,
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

  const content = `
    ${flash ? renderAlert('success', flash) : ''}
    <p class="admin-page-intro">${escapeHtml(t('admin.content.intro'))}</p>
    ${renderAdminTabs('content', [
    { id: 'catalog', label: t('admin.content.tabCatalog') },
    { id: 'collections', label: t('admin.content.tabCollections') }
  ])}
    <div class="admin-tab-panel" data-admin-tab-group="content" data-admin-tab-panel="catalog" role="tabpanel">
    <div class="admin-card admin-card--form" style="margin-bottom:16px">
      <form action="/admin/settings/site-name" method="post" data-track-dirty>
        ${csrfHiddenField(csrfToken)}
        <input type="hidden" name="redirectTo" value="/admin/content">
        <div class="admin-field-group">
          <label for="admin-default-locale">${escapeHtml(t('admin.defaultLocale'))}</label>
          <select id="admin-default-locale" name="defaultLocale" style="max-width:280px">
            <option value="auto" ${defaultLocale === 'auto' || (defaultLocale !== 'ru' && defaultLocale !== 'en') ? 'selected' : ''}>${escapeHtml(t('admin.defaultLocaleAuto'))}</option>
            <option value="ru" ${defaultLocale === 'ru' ? 'selected' : ''}>${escapeHtml(t('admin.defaultLocaleRu'))}</option>
            <option value="en" ${defaultLocale === 'en' ? 'selected' : ''}>${escapeHtml(t('admin.defaultLocaleEn'))}</option>
          </select>
          <span class="admin-field-hint">${escapeHtml(t('admin.defaultLocaleHint'))}</span>
        </div>
        <div class="admin-actions-row">
          <button type="submit" class="button button-primary">${escapeHtml(t('admin.save'))}</button>
        </div>
      </form>
    </div>
    <p class="admin-compact-btn" style="margin:0 0 14px"><a href="/admin/conversion">${escapeHtml(t('admin.content.conversionLink'))}</a></p>
    <p class="muted" style="margin:0 0 14px">${escapeHtml(tp('admin.content.statsDesc', { langTotal: languages.length, langExcluded: langExcludedCount, genreTotal: genres.length, genreExcluded: genreExcludedCount }))}</p>
    <form method="POST" action="/admin/content">
      ${csrfHiddenField(csrfToken)}
      <div class="admin-card" style="margin-bottom:16px">
        <div class="admin-card-title">${escapeHtml(t('admin.content.visibilityTitle'))}</div>
        <div class="admin-subsection">
          <div class="admin-subsection-title">${escapeHtml(t('admin.content.deletedSection'))}</div>
          <p class="muted admin-compact-btn" style="margin:4px 0 12px;">${escapeHtml(t('admin.content.deletedHint'))}</p>
          <label class="admin-check-row" style="display:flex;align-items:flex-start;gap:10px;cursor:pointer">
            <input type="checkbox" name="show_deleted_books" value="1" ${showDeletedBooks ? 'checked' : ''} style="margin-top:3px">
            <span>
              <strong>${escapeHtml(t('admin.content.deletedToggle'))}</strong>
              <span class="muted" style="display:block;margin-top:4px;font-size:13px">${escapeHtml(t('admin.content.deletedToggleHint'))}</span>
            </span>
          </label>
        </div>
        <div class="admin-subsection" style="margin-top:16px;padding-top:16px;border-top:1px solid var(--border)">
          <div class="admin-subsection-title">${escapeHtml(t('admin.content.fantlabSection'))}</div>
          <p class="muted admin-compact-btn" style="margin:4px 0 12px;">${escapeHtml(t('admin.content.fantlabHint'))}</p>
          <label class="admin-check-row" style="display:flex;align-items:flex-start;gap:10px;cursor:pointer">
            <input type="checkbox" name="fantlab_enabled" value="1" ${fantlabEnabled ? 'checked' : ''} style="margin-top:3px">
            <span>
              <strong>${escapeHtml(t('admin.content.fantlabToggle'))}</strong>
              <span class="muted" style="display:block;margin-top:4px;font-size:13px">${escapeHtml(t('admin.content.fantlabToggleHint'))}</span>
            </span>
          </label>
          <label class="admin-check-row" style="display:flex;align-items:flex-start;gap:10px;cursor:pointer;margin-top:12px">
            <input type="checkbox" name="litres_enabled" value="1" ${litresEnabled ? 'checked' : ''} style="margin-top:3px">
            <span>
              <strong>${escapeHtml(t('admin.content.litresToggle'))}</strong>
              <span class="muted" style="display:block;margin-top:4px;font-size:13px">${escapeHtml(t('admin.content.litresToggleHint'))}</span>
            </span>
          </label>
        </div>
      </div>
      <div class="admin-card" style="margin-bottom:16px">
        <div class="admin-card-title" style="display:flex;align-items:center;gap:12px">
          ${escapeHtml(t('admin.content.langSection'))}
          <label style="font-size:13px;font-weight:400;display:flex;align-items:center;gap:4px">
            <input type="checkbox" id="lang-toggle-all" title="${escapeHtml(t('admin.content.toggleAll'))}">
            <span class="muted">${escapeHtml(t('admin.content.toggleAll'))}</span>
          </label>
          <input type="search" class="admin-list-filter" data-admin-filter="#admin-lang-list" placeholder="${escapeHtml(t('admin.content.filterPlaceholder'))}" aria-label="${escapeHtml(t('admin.content.filterPlaceholder'))}" autocomplete="off">
        </div>
        <p class="muted admin-compact-btn" style="margin:4px 0 12px;">${escapeHtml(t('admin.content.langHint'))}</p>
        <div id="admin-lang-list">
        <div class="acg" style="border:1px solid var(--border);border-radius:var(--radius);overflow:hidden">
          <div style="display:flex;align-items:center;gap:10px;padding:10px 14px;cursor:pointer;background:var(--surface)" data-toggle-parent-open="1">
            <span style="flex:1 1 auto;font-weight:600;font-size:15px">${escapeHtml(tp('admin.content.langListTitle', { total: languages.length }))}</span>
            <span style="flex:none;font-size:13px;color:var(--muted)">${langExcludedCount > 0 ? '−' + langExcludedCount + ' ' + escapeHtml(t('admin.content.hidden')) : ''}</span>
            <span class="acg-arrow" style="flex:none;font-size:11px;color:var(--muted);transition:transform .15s">&#9654;</span>
          </div>
          <div class="acg-body" style="border-top:1px solid var(--border)">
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
        </div>
        </div>
      </div>
      <div class="admin-card" style="margin-bottom:16px">
        <div class="admin-card-title" style="display:flex;align-items:center;gap:12px">
          ${escapeHtml(t('admin.content.genreSection'))}
          <label style="font-size:13px;font-weight:400;display:flex;align-items:center;gap:4px">
            <input type="checkbox" id="genre-toggle-all" title="${escapeHtml(t('admin.content.toggleAll'))}">
            <span class="muted">${escapeHtml(t('admin.content.toggleAll'))}</span>
          </label>
          <input type="search" class="admin-list-filter" data-admin-filter="#admin-genre-list" placeholder="${escapeHtml(t('admin.content.filterPlaceholder'))}" aria-label="${escapeHtml(t('admin.content.filterPlaceholder'))}" autocomplete="off">
        </div>
        <p class="muted admin-compact-btn" style="margin:4px 0 12px;">${escapeHtml(t('admin.content.genreHint'))}</p>
        <div id="admin-genre-list">
        <div class="acg" style="border:1px solid var(--border);border-radius:var(--radius);overflow:hidden">
          <div style="display:flex;align-items:center;gap:10px;padding:10px 14px;cursor:pointer;background:var(--surface)" data-toggle-parent-open="1">
            <span style="flex:1 1 auto;font-weight:600;font-size:15px">${escapeHtml(tp('admin.content.genreListTitle', { total: genres.length }))}</span>
            <span style="flex:none;font-size:13px;color:var(--muted)">${genreExcludedCount > 0 ? '−' + genreExcludedCount + ' ' + escapeHtml(t('admin.content.hidden')) : ''}</span>
            <span class="acg-arrow" style="flex:none;font-size:11px;color:var(--muted);transition:transform .15s">&#9654;</span>
          </div>
          <div class="acg-body acg-list" style="border-top:1px solid var(--border);padding:8px">
            ${genreGroupsHtml.join('')}
          </div>
        </div>
        </div>
      </div>
      <div class="admin-appearance-save">
        <button type="submit" class="button button-primary admin-appearance-save-btn">${escapeHtml(t('admin.content.save'))}</button>
        <span class="muted admin-compact-btn" style="align-self:center">${escapeHtml(t('admin.content.saveHint'))}</span>
      </div>
    </form>
    </div>
    <div class="admin-tab-panel" data-admin-tab-group="content" data-admin-tab-panel="collections" role="tabpanel">
    ${collectionsCardHtml}
    </div>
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
  /* Поиск дубликатов запускается автоматически при заходе на страницу —
     отдельной кнопки нет. Прогресс-полоска и список рисуются клиентским JS
     (см. initDuplicatesPage в public/app.js). */
  const content = `
    ${flash ? renderAlert('success', flash) : ''}
    <p class="admin-page-intro">${escapeHtml(t('admin.duplicates.intro'))}</p>
    <div data-duplicates-page data-page="1">
      <div id="dup-filter-wrap"></div>
      <div id="dup-results"></div>
      <div id="supp-wrap"></div>
    </div>
  `;
  return pageShell({ title: t('admin.nav.duplicates'), content, user, stats, indexStatus, breadcrumbs: [{ label: t('admin.nav.duplicates') }], mode: 'admin', currentPath: '/admin/duplicates', csrfToken });
}

/** Admin → Content: on/off, delete uploaded ones, re-match, upload JSON. Rendered outside the content form. */
export function renderAdminCollectionsCard({ collections = [], matching = false, csrfToken = '', error = '' }) {
  const rows = collections.map((c) => `
    <tr class="${c.enabled ? '' : 'lang-row-disabled'}">
      <td data-label="${escapeHtml(t('admin.collections.thTitle'))}">
        <a href="/collections/${encodeURIComponent(c.slug)}">${escapeHtml(c.title)}</a>
        <div class="muted" style="font-size:12px">${escapeHtml(c.slug)}${c.builtin ? ` · ${escapeHtml(t('admin.collections.builtin'))}` : ''}</div>
      </td>
      <td data-label="${escapeHtml(t('admin.collections.thFound'))}" style="text-align:right;white-space:nowrap">${c.matching ? '…' : `${formatLocaleInt(c.found)} / ${formatLocaleInt(c.total)}`}</td>
      <td data-label="" style="text-align:right;white-space:nowrap">
        <form method="post" action="/admin/collections/${c.id}/toggle" style="display:inline">
          ${csrfHiddenField(csrfToken)}
          <input type="hidden" name="enabled" value="${c.enabled ? '0' : '1'}">
          <button type="submit" class="button admin-compact-btn">${escapeHtml(c.enabled ? t('admin.collections.disable') : t('admin.collections.enable'))}</button>
        </form>
        ${c.builtin ? '' : `<form method="post" action="/admin/collections/${c.id}/delete" style="display:inline" data-confirm="${escapeHtml(tp('admin.collections.deleteConfirm', { title: c.title }))}">
          ${csrfHiddenField(csrfToken)}
          <button type="submit" class="button button-danger admin-compact-btn">${escapeHtml(t('admin.collections.delete'))}</button>
        </form>`}
      </td>
    </tr>`).join('');
  return `
    <div class="admin-card" id="collections">
      <div class="admin-card-title">${escapeHtml(t('admin.collections.title'))}</div>
      <p class="muted admin-compact-btn" style="margin:4px 0 12px">${escapeHtml(t('admin.collections.hint'))}</p>
      ${error ? renderAlert('error', error) : ''}
      <div class="acg" ${error ? 'data-open="1"' : ''} style="border:1px solid var(--border);border-radius:var(--radius);overflow:hidden">
        <div style="display:flex;align-items:center;gap:10px;padding:10px 14px;cursor:pointer;background:var(--surface)" data-toggle-parent-open="1">
            <span style="flex:1 1 auto;font-weight:600;font-size:15px">${escapeHtml(tp('admin.collections.listTitle', { total: collections.length }))}</span>
            <span style="flex:none;font-size:13px;color:var(--muted)">${matching ? escapeHtml(t('admin.collections.matching')) : escapeHtml(tp('admin.collections.enabledCount', { count: collections.filter((c) => c.enabled).length }))}</span>
            <span class="acg-arrow" style="flex:none;font-size:11px;color:var(--muted);transition:transform .15s">&#9654;</span>
          </div>
        <div class="acg-body" style="border-top:1px solid var(--border);padding:12px 14px">
      ${collections.length ? `<table class="admin-table admin-collections-table">
        <thead><tr>
          <th>${escapeHtml(t('admin.collections.thTitle'))}</th>
          <th style="text-align:right">${escapeHtml(t('admin.collections.thFound'))}</th>
          <th></th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>` : ''}
      <div class="admin-actions-row">
        <form method="post" action="/admin/collections/rematch">
          ${csrfHiddenField(csrfToken)}
          <button type="submit" class="button" ${matching ? 'disabled' : ''}>${escapeHtml(matching ? t('admin.collections.matching') : t('admin.collections.rematch'))}</button>
        </form>
      </div>
      <form method="post" action="/admin/collections/import" style="margin-top:14px">
        ${csrfHiddenField(csrfToken)}
        <div class="admin-field-group">
          <label for="admin-collection-file">${escapeHtml(t('admin.collections.importLabel'))}</label>
          <input id="admin-collection-file" type="file" accept=".json,application/json"
            data-file-to-textarea="json">
          <textarea name="json" rows="4" placeholder='{"slug":"my-list","title":"…","items":[{"author":"…","title":"…"}]}' aria-label="${escapeHtml(t('admin.collections.importPaste'))}"></textarea>
          <span class="admin-field-hint">${escapeHtml(t('admin.collections.importHint'))}</span>
        </div>
        <div class="admin-actions-row">
          <button type="submit" class="button button-primary">${escapeHtml(t('admin.collections.import'))}</button>
        </div>
      </form>
        </div>
      </div>
    </div>`;
}
