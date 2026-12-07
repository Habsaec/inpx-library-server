/**
 * Shared helper functions for admin templates.
 */
import { escapeHtml } from '../shared.js';

export function renderCollapsibleAdminCard({ id, title, subtitle = '', body, open = false }) {
  const openAttr = open ? ' open' : '';
  return `
    <details class="admin-card admin-card-collapsible" data-admin-collapse="${escapeHtml(id)}"${openAttr}>
      <summary>
        <div class="admin-card-title">${escapeHtml(title)}</div>
        ${subtitle ? `<div class="admin-card-subtitle" style="margin-bottom:0;">${escapeHtml(subtitle)}</div>` : ''}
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
