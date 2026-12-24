/**
 * Shared helper functions for admin templates.
 */
import { escapeHtml, getLocale, t } from '../shared.js';
import { getAdminHelpModel } from '../../help/admin-help-schema.js';

const helpLinks = new Map();

export function renderAdminHelpLink(id) {
  const locale = getLocale();
  if (!helpLinks.has(locale)) {
    const links = new Map();
    const title = t('admin.help.openGuide');
    const newTab = t('common.newTab');
    for (const section of getAdminHelpModel(locale).sections) {
      function add(key, type, name) {
        const href = `/admin/help?section=${encodeURIComponent(section.id)}#help-${type}-${encodeURIComponent(key)}`;
        links.set(key, `<a class="admin-context-help" href="${href}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(title + ' ' + newTab)}" aria-label="${escapeHtml(title + ' — ' + name + ' ' + newTab)}"><span aria-hidden="true">?</span></a>`);
      }
      for (const sub of section.subsections) {
        add(sub.id, 'sub', sub.title);
        for (const option of sub.options) add(option.id, 'opt', option.name);
      }
    }
    helpLinks.set(locale, links);
  }
  return helpLinks.get(locale).get(id) || '';
}

export function renderCollapsibleAdminCard({ id, title, helpId, subtitle = '', body, open = false }) {
  const openAttr = open ? ' open' : '';
  return `
    <details class="admin-card admin-card-collapsible" data-admin-collapse="${escapeHtml(id)}"${openAttr}>
      <summary>
        <div class="admin-card-title">${escapeHtml(title)}${renderAdminHelpLink(helpId)}</div>
        ${subtitle ? `<div class="admin-card-subtitle">${escapeHtml(subtitle)}</div>` : ''}
      </summary>
      <div class="admin-card-collapsible-body">
        ${body}
      </div>
    </details>`;
}
/** Вкладки внутри страницы админки (клиентские; без JS показываются все панели). */
export function renderAdminTabs(group, tabs, ariaLabel = '') {
  return `
    <nav class="admin-tabs" data-admin-tabs="${escapeHtml(group)}" role="tablist"${ariaLabel ? ` aria-label="${escapeHtml(ariaLabel)}"` : ''}>
      ${tabs.map((tab, index) => `<button type="button" role="tab" class="button admin-tab${index === 0 ? ' is-active' : ''}" data-admin-tab="${escapeHtml(tab.id)}" aria-selected="${index === 0 ? 'true' : 'false'}"${tab.title ? ` title="${escapeHtml(tab.title)}"` : ''}>${escapeHtml(tab.label)}</button>`).join('')}
    </nav>`;
}

export function renderAdminTabPanel(group, id, body) {
  return `<div class="admin-tab-panel" data-admin-tab-group="${escapeHtml(group)}" data-admin-tab-panel="${escapeHtml(id)}" role="tabpanel">${body}</div>`;
}
