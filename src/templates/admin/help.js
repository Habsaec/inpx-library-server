/**
 * Admin template: built-in plain-language setup guide (/admin/help).
 * Progressive enhancement: every chapter renders in HTML for no-JS / anchor navigation;
 * client JS (initAdminHelp in src/client/) adds focused single-chapter view, live search,
 * level filtering, inline chapter jumps, and mobile section switcher without inline scripts.
 */
import { t, tp } from '../../i18n.js';
import { escapeHtml, pageShell, renderEmptyState, STATIC_ASSET_VERSION } from '../shared.js';

const ZOOM_ICON_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="11" y1="8" x2="11" y2="14"/><line x1="8" y1="11" x2="14" y2="11"/></svg>';
const CLOSE_ICON_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';

const CALLOUT_ICONS = {
  tip: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 18h6"/><path d="M10 22h4"/><path d="M12 2a7 7 0 0 0-4 12.7c.6.5 1 1.3 1 2.1V17h6v-.2c0-.8.4-1.6 1-2.1A7 7 0 0 0 12 2z"/></svg>',
  warning: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.3 3.9 1.8 18.5A2 2 0 0 0 3.5 21.5h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><line x1="12" y1="9" x2="12" y2="13.5"/><circle cx="12" cy="17" r="0.8" fill="currentColor" stroke="none"/></svg>',
  info: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><line x1="12" y1="10.5" x2="12" y2="16"/><circle cx="12" cy="7.5" r="0.8" fill="currentColor" stroke="none"/></svg>'
};

function normalizeSearchBlob(parts) {
  return parts
    .flat()
    .filter((v) => v != null && v !== '')
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * Quiet editorial badge rendered only for `core` or `advanced` items.
 * `optional` items intentionally omit the badge to avoid visual noise.
 */
function renderItemBadge(levelId, levelsMap) {
  if (levelId !== 'core' && levelId !== 'advanced') return '';
  const meta = levelsMap?.[levelId] || {};
  const label = meta.label || levelId;
  const hint = meta.hint || '';
  return `<span class="admin-help-badge admin-help-badge--${levelId}"${hint ? ` title="${escapeHtml(hint)}"` : ''}>${escapeHtml(label)}</span>`;
}

function renderCallout(callout) {
  const type = callout?.type === 'warning' || callout?.type === 'tip' ? callout.type : 'info';
  const icon = CALLOUT_ICONS[type] || CALLOUT_ICONS.info;
  return `<div class="admin-help-callout admin-help-callout--${type}">${icon}<p>${escapeHtml(callout?.text || '')}</p></div>`;
}

function renderOptionItem(option, levelsMap) {
  const levelId = option?.level === 'core' || option?.level === 'advanced' ? option.level : 'optional';
  const advice = String(option?.advice ?? option?.whenToUse ?? '').trim();
  const targetSection = String(option?.targetSection || '').trim();
  const searchBlob = normalizeSearchBlob([
    option?.name,
    option?.description,
    advice,
    option?.keywords
  ]);
  const badgeHtml = renderItemBadge(levelId, levelsMap);
  const adviceHtml = advice
    ? `<p class="admin-help-item-advice">${escapeHtml(advice)}</p>`
    : '';
  const jumpLinkHtml = targetSection
    ? `<a class="admin-help-jump-link" href="/admin/help?section=${encodeURIComponent(targetSection)}" data-help-section-link="${escapeHtml(targetSection)}">${escapeHtml(t('admin.help.goToChapter'))}</a>`
    : '';

  return `
    <div class="admin-help-item" id="help-opt-${escapeHtml(option.id)}" tabindex="-1" data-help-option="${escapeHtml(option.id)}" data-help-level="${levelId}" data-help-search-text="${escapeHtml(searchBlob)}">
      <div class="admin-help-item-head">
        <strong class="admin-help-item-name">${escapeHtml(option?.name || '')}</strong>
        ${badgeHtml}
      </div>
      <p class="admin-help-item-desc">${escapeHtml(option?.description || '')}</p>
      ${adviceHtml}
      ${jumpLinkHtml}
    </div>`;
}

function renderHelpFigure(illustration, labelTitle, zoomLabel, assetVersion, extraClass = '') {
  if (!illustration?.darkSrc || !illustration?.lightSrc) return '';
  const figureClass = extraClass ? `admin-help-figure ${extraClass}` : 'admin-help-figure';
  const altText = illustration.alt || illustration.caption || labelTitle || '';
  const width = Number(illustration.width) || 1200;
  const height = Number(illustration.height) || 720;
  return `<figure class="${figureClass}">
        <button type="button" class="admin-help-shot-btn" data-help-zoom-btn data-help-caption="${escapeHtml(illustration.caption || '')}" aria-label="${escapeHtml(zoomLabel)}: ${escapeHtml(labelTitle || '')}">
          <img class="admin-help-shot admin-help-shot--dark" src="${escapeHtml(illustration.darkSrc)}?v=${assetVersion}" alt="${escapeHtml(altText)}" width="${width}" height="${height}" loading="lazy" decoding="async">
          <img class="admin-help-shot admin-help-shot--light" src="${escapeHtml(illustration.lightSrc)}?v=${assetVersion}" alt="${escapeHtml(altText)}" width="${width}" height="${height}" loading="lazy" decoding="async">
          <span class="admin-help-shot-zoom" aria-hidden="true">${ZOOM_ICON_SVG}<span>${escapeHtml(zoomLabel)}</span></span>
        </button>
        ${illustration.caption ? `<figcaption class="admin-help-figure-caption">${escapeHtml(illustration.caption)}</figcaption>` : ''}
      </figure>`;
}

function renderSubsection(sub, levelsMap, zoomLabel, assetVersion) {
  const options = Array.isArray(sub?.options) ? sub.options : [];
  const callouts = Array.isArray(sub?.callouts) ? sub.callouts : [];
  const ill = sub?.illustration;
  const subSearchBlob = normalizeSearchBlob([
    sub?.title,
    sub?.tabLabel,
    sub?.intro,
    ill?.caption,
    callouts.map((c) => c?.text)
  ]);
  const tabBadge = sub?.tabLabel
    ? `<span class="admin-help-tab-badge">${escapeHtml(tp('admin.help.tabBadge', { name: sub.tabLabel }))}</span>`
    : '';
  const illustrationHtml = renderHelpFigure(ill, sub?.title || sub?.tabLabel || '', zoomLabel, assetVersion, 'admin-help-figure--sub');
  const itemsBlock = options.length
    ? `<div class="admin-help-items" data-help-options-list>
        ${options.map((opt) => renderOptionItem(opt, levelsMap)).join('')}
      </div>`
    : '';
  const calloutsBlock = callouts.length
    ? `<div class="admin-help-callouts">${callouts.map(renderCallout).join('')}</div>`
    : '';

  return `
    <section class="admin-help-subsection" id="help-sub-${escapeHtml(sub?.id || '')}" tabindex="-1" data-help-subsection="${escapeHtml(sub?.id || '')}" data-help-search-text="${escapeHtml(subSearchBlob)}">
      <div class="admin-help-sub-head">
        <div class="admin-help-sub-title-wrap">
          <h3 class="admin-help-sub-title">${escapeHtml(sub?.title || '')}</h3>
          ${tabBadge}
        </div>
        ${sub?.intro ? `<p class="admin-help-sub-intro">${escapeHtml(sub.intro)}</p>` : ''}
      </div>
      ${illustrationHtml}
      ${itemsBlock}
      ${calloutsBlock}
    </section>`;
}

function renderChapter(section, groupsById, levelsMap) {
  const groupLabel = groupsById.get(section.group) || section.group || '';
  const subsections = Array.isArray(section.subsections) ? section.subsections : [];
  const leadNote = String(section.leadNote ?? section.whenNeeded ?? '').trim();
  const ill = section.illustration;
  const chapterSearchBlob = normalizeSearchBlob([
    section.title,
    section.navTitle,
    section.summary,
    leadNote,
    section.route,
    groupLabel,
    ill?.caption
  ]);
  const openSectionBtn = section.route
    ? `<a class="button button-sm admin-help-open-link" href="${escapeHtml(section.route)}">${escapeHtml(t('admin.help.openSection'))}</a>`
    : '';
  const assetVersion = encodeURIComponent(STATIC_ASSET_VERSION);
  const zoomLabel = t('admin.help.zoomScreenshot');
  const illustrationHtml = renderHelpFigure(ill, section.title, zoomLabel, assetVersion);

  return `
    <article class="admin-card admin-help-chapter" id="help-sec-${escapeHtml(section.id)}" data-help-section="${escapeHtml(section.id)}" data-help-group="${escapeHtml(section.group || '')}" data-help-level="${escapeHtml(section.defaultLevel || 'optional')}" data-help-search-text="${escapeHtml(chapterSearchBlob)}">
      <header class="admin-help-chapter-head">
        <div class="admin-help-chapter-title-block">
          ${groupLabel ? `<span class="admin-help-group-label">${escapeHtml(groupLabel)}</span>` : ''}
          <h2 class="admin-help-chapter-title">${escapeHtml(section.title)}</h2>
        </div>
        ${openSectionBtn}
      </header>
      ${section.summary ? `<p class="admin-help-summary">${escapeHtml(section.summary)}</p>` : ''}
      ${leadNote ? `<p class="admin-help-lead-note">${escapeHtml(leadNote)}</p>` : ''}
      ${illustrationHtml}
      <div class="admin-help-subsections">
        ${subsections.map((sub) => renderSubsection(sub, levelsMap, zoomLabel, assetVersion)).join('')}
      </div>
    </article>`;
}

export function renderAdminHelp({
  user,
  stats,
  indexStatus,
  helpModel,
  activeSection = 'overview',
  activeLevel = 'all',
  searchQuery = '',
  flash = '',
  csrfToken = ''
}) {
  const groups = Array.isArray(helpModel?.groups) ? helpModel.groups : [];
  const sections = Array.isArray(helpModel?.sections) ? helpModel.sections : [];
  const levelsMap = helpModel?.levels || {};
  const groupsById = new Map(groups.map((g) => [g.id, g.label]));

  let totalOptions = 0;
  for (const sec of sections) {
    for (const sub of sec.subsections || []) {
      totalOptions += (sub.options || []).length;
    }
  }

  const filterChips = [
    { id: 'all', label: t('admin.help.filterAll'), hint: '' },
    ...['core', 'optional', 'advanced'].map((id) => ({
      id,
      label: levelsMap[id]?.label || id,
      hint: levelsMap[id]?.hint || ''
    }))
  ];

  const filterBarHtml = filterChips.map((chip) => {
    const isActive = activeLevel === chip.id;
    return `<button type="button" class="admin-help-filter-pill admin-help-filter-pill--${chip.id}${isActive ? ' is-active' : ''}" data-help-level-filter="${chip.id}" aria-pressed="${isActive ? 'true' : 'false'}"${chip.hint ? ` title="${escapeHtml(chip.hint)}"` : ''}>${escapeHtml(chip.label)}</button>`;
  }).join('');

  const groupedSections = groups.map((group) => ({
    ...group,
    items: sections.filter((s) => s.group === group.id)
  })).filter((g) => g.items.length > 0);

  const mobileJumpOptions = [
    `<option value="all"${activeSection === 'all' ? ' selected' : ''}>${escapeHtml(t('admin.help.showAllSections'))}</option>`,
    ...groupedSections.map((group) => `<optgroup label="${escapeHtml(group.label)}">${group.items.map((sec) =>
      `<option value="${escapeHtml(sec.id)}"${activeSection === sec.id ? ' selected' : ''}>${escapeHtml(sec.navTitle || sec.title)}</option>`
    ).join('')}</optgroup>`)
  ].join('');

  const tocGroupsHtml = groupedSections.map((group) => `
    <div class="admin-help-toc-group" data-help-toc-group="${escapeHtml(group.id)}">
      <div class="admin-help-toc-group-label">${escapeHtml(group.label)}</div>
      <ul class="admin-help-toc-list">
        ${group.items.map((sec) => {
          const isActive = activeSection === sec.id;
          const subLinks = (sec.subsections || []).length
            ? `<ul class="admin-help-toc-subs" data-help-toc-subs="${escapeHtml(sec.id)}">
                ${(sec.subsections || []).map((sub) => `
                  <li>
                    <a class="admin-help-toc-sublink" href="/admin/help?section=${encodeURIComponent(sec.id)}#help-sub-${encodeURIComponent(sub.id)}" data-help-sub-link="${escapeHtml(sec.id)}" data-help-sub-target="help-sub-${escapeHtml(sub.id)}">${escapeHtml(sub.title)}</a>
                  </li>`).join('')}
              </ul>`
            : '';
          return `
            <li class="admin-help-toc-item${isActive ? ' is-active' : ''}" data-help-toc-item="${escapeHtml(sec.id)}">
              <a class="admin-help-toc-link${isActive ? ' is-active' : ''}" href="/admin/help?section=${encodeURIComponent(sec.id)}" data-help-section-link="${escapeHtml(sec.id)}"${isActive ? ' aria-current="page"' : ''}>
                <span class="admin-help-toc-title">${escapeHtml(sec.navTitle || sec.title)}</span>
              </a>
              ${subLinks}
            </li>`;
        }).join('')}
      </ul>
    </div>`).join('');

  const hasInitialFilter = Boolean(searchQuery) || activeLevel !== 'all';
  const showResultsBar = hasInitialFilter || activeSection === 'all';
  const initialCountLabel = tp('admin.help.resultsCount', {
    sections: sections.length,
    options: totalOptions
  });

  const content = `
    <p class="admin-page-intro">${escapeHtml(t('admin.help.intro'))}</p>
    <div class="admin-help-workspace" data-admin-help-root data-active-section="${escapeHtml(activeSection)}" data-active-level="${escapeHtml(activeLevel)}">
      <div class="admin-split-workspace admin-help-split">
        <aside class="admin-card admin-split-sidebar admin-help-sidebar" aria-label="${escapeHtml(t('admin.help.tocHeading'))}">
          <div class="admin-help-search-box">
            <label for="admin-help-search">${escapeHtml(t('admin.help.searchLabel'))}</label>
            <div class="admin-help-search-field">
              <input id="admin-help-search" type="search" value="${escapeHtml(searchQuery)}" placeholder="${escapeHtml(t('admin.help.searchPlaceholder'))}" autocomplete="off" spellcheck="false" data-help-search>
              <button type="button" class="admin-help-search-clear" data-help-search-clear aria-label="${escapeHtml(t('admin.help.searchClear'))}" title="${escapeHtml(t('admin.help.searchClear'))}"${searchQuery ? '' : ' hidden'}>×</button>
            </div>
          </div>

          <div class="admin-help-filter-box">
            <span class="admin-help-sidebar-label">${escapeHtml(t('admin.help.filterLabel'))}</span>
            <div class="admin-help-filter-pills" role="group" aria-label="${escapeHtml(t('admin.help.filterLabel'))}">
              ${filterBarHtml}
            </div>
          </div>

          <div class="admin-help-mobile-jump-wrap">
            <label for="admin-help-mobile-jump">${escapeHtml(t('admin.help.mobileJumpLabel'))}</label>
            <select id="admin-help-mobile-jump" class="admin-help-mobile-jump" data-help-mobile-jump>
              ${mobileJumpOptions}
            </select>
          </div>

          <nav class="admin-help-toc" aria-label="${escapeHtml(t('admin.help.tocHeading'))}">
            <div class="admin-help-toc-header">
              <span class="admin-help-sidebar-label">${escapeHtml(t('admin.help.tocHeading'))}</span>
              <a class="admin-help-toc-all${activeSection === 'all' ? ' is-active' : ''}" href="/admin/help?section=all" data-help-section-link="all"${activeSection === 'all' ? ' aria-current="page"' : ''}>${escapeHtml(t('admin.help.showAllSections'))}</a>
            </div>
            ${tocGroupsHtml}
          </nav>
        </aside>

        <div class="admin-split-main admin-help-main">
          <div class="admin-help-results-bar" data-help-results-bar${showResultsBar ? '' : ' hidden'}>
            <div class="admin-help-results-count" data-help-results-count aria-live="polite">${escapeHtml(initialCountLabel)}</div>
            <div class="admin-help-results-actions">
              <button type="button" class="button button-sm" data-help-reset${hasInitialFilter ? '' : ' hidden'}>${escapeHtml(t('admin.help.resetFilters'))}</button>
            </div>
          </div>

          <div class="admin-help-chapters" data-help-chapters>
            ${sections.map((sec) => renderChapter(sec, groupsById, levelsMap)).join('')}
          </div>

          <div class="admin-card admin-help-empty" data-help-empty hidden>
            ${renderEmptyState({
              title: t('admin.help.emptyTitle'),
              text: t('admin.help.emptyDescription'),
              kind: 'search',
              compact: true
            })}
            <div class="admin-actions-row admin-help-empty-actions">
              <button type="button" class="button" data-help-reset>${escapeHtml(t('admin.help.resetFilters'))}</button>
            </div>
          </div>
        </div>
      </div>

      <dialog class="admin-help-lightbox" id="admin-help-lightbox" aria-modal="true" aria-label="${escapeHtml(t('admin.help.zoomScreenshot'))}">
        <div class="admin-help-lightbox-body">
          <button type="button" class="admin-help-lightbox-close" data-help-lightbox-close aria-label="${escapeHtml(t('admin.help.closeLightbox'))}" title="${escapeHtml(t('admin.help.closeLightbox'))}">${CLOSE_ICON_SVG}</button>
          <img class="admin-help-lightbox-img" data-help-lightbox-img alt="">
          <p class="admin-help-lightbox-caption" data-help-lightbox-caption></p>
        </div>
      </dialog>
    </div>`;

  return pageShell({
    title: t('admin.nav.helpPageTitle'),
    content,
    user,
    stats,
    indexStatus,
    flash,
    mode: 'admin',
    currentPath: '/admin/help',
    csrfToken
  });
}
