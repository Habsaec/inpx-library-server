/**
 * Admin sources, scan schedule, and folder watch templates.
 */
import {
  escapeHtml, csrfHiddenField, pageShell, renderEmptyState,
  renderAlert, t, tp, formatLocaleInt, formatLocaleDateTimeShort
} from '../shared.js';
import { config } from '../../config.js';
import { cspNonceAttr } from '../../middleware/security-headers.js';

/* ── Форма расписания сканирования (Off / Каждые N часов / Ежедневно / По дням недели) ── */
function renderScanScheduleForm({ csrfToken, scanSchedule, scanScheduleNextRunAt, scanScheduleLog = [], scanIntervalHours = 0 }) {
  const cfg = scanSchedule || { mode: scanIntervalHours > 0 ? 'interval' : 'off', hours: scanIntervalHours, time: '03:00', dow: [], full: false };
  const mode = cfg.mode || 'off';
  const hours = Number(cfg.hours) || (scanIntervalHours || 24);
  const time = cfg.time || '03:00';
  const dowSet = new Set((cfg.dow || []).map(Number));
  const full = Boolean(cfg.full);

  const dowLabels = [
    t('admin.schedule.dow.sun'), t('admin.schedule.dow.mon'), t('admin.schedule.dow.tue'),
    t('admin.schedule.dow.wed'), t('admin.schedule.dow.thu'), t('admin.schedule.dow.fri'),
    t('admin.schedule.dow.sat')
  ];

  const dowCheckboxes = [1, 2, 3, 4, 5, 6, 0].map((d) => `
    <label class="admin-dow-chip">
      <input type="checkbox" name="dow" value="${d}" ${dowSet.has(d) ? 'checked' : ''}>
      <span>${escapeHtml(dowLabels[d])}</span>
    </label>
  `).join('');

  const renderLogRows = (log) => {
    if (!log || !log.length) {
      return `<tr><td colspan="3" class="muted" style="text-align:center;padding:8px">${escapeHtml(t('admin.schedule.logEmpty'))}</td></tr>`;
    }
    return log.map((row) => {
      const when = formatLocaleDateTimeShort(row.ranAt);
      const kind = row.full ? t('admin.schedule.kindFull') : t('admin.schedule.kindIncremental');
      const statusText = row.status === 'error'
        ? `${t('admin.schedule.statusError')}: ${escapeHtml(row.message || '')}`
        : (row.status === 'ok' ? t('admin.schedule.statusOk') : t('admin.schedule.statusStarted'));
      return `<tr>
        <td>${escapeHtml(when)}</td>
        <td><span class="admin-chip" style="font-size:.85em">${escapeHtml(kind)}</span></td>
        <td>${statusText}</td>
      </tr>`;
    }).join('');
  };

  return `
    <form action="/admin/settings/scan-schedule" method="post" data-track-dirty data-scan-schedule-form>
      ${csrfHiddenField(csrfToken)}
      <div class="admin-action-item admin-action-item--stack">
        <div class="admin-action-item-info">
          <strong>${escapeHtml(t('admin.schedule.title'))}</strong>
          <span class="muted">${escapeHtml(t('admin.schedule.hint'))}</span>

          <div class="scan-schedule-fields">
            <div class="admin-field-group">
              <label for="scan-schedule-mode">${escapeHtml(t('admin.schedule.modeLabel'))}</label>
              <select id="scan-schedule-mode" name="mode" data-scan-schedule-mode>
                <option value="off"      ${mode === 'off'      ? 'selected' : ''}>${escapeHtml(t('admin.schedule.modeOff'))}</option>
                <option value="interval" ${mode === 'interval' ? 'selected' : ''}>${escapeHtml(t('admin.schedule.modeInterval'))}</option>
                <option value="daily"    ${mode === 'daily'    ? 'selected' : ''}>${escapeHtml(t('admin.schedule.modeDaily'))}</option>
                <option value="weekly"   ${mode === 'weekly'   ? 'selected' : ''}>${escapeHtml(t('admin.schedule.modeWeekly'))}</option>
              </select>
            </div>

            <div class="admin-field-group" data-scan-schedule-when="interval" ${mode === 'interval' ? '' : 'hidden'}>
              <label for="scan-schedule-hours">${escapeHtml(t('admin.schedule.hoursLabel'))}</label>
              <div class="admin-inline-row">
                <input id="scan-schedule-hours" type="number" name="hours" value="${hours}" min="1" max="8760" class="admin-input-sm">
                <span class="muted">${escapeHtml(t('admin.settings.scanHours'))}</span>
              </div>
            </div>

            <div class="admin-field-group" data-scan-schedule-when="daily" ${mode === 'daily' ? '' : 'hidden'}>
              <label for="scan-schedule-time-daily">${escapeHtml(t('admin.schedule.timeLabel'))}</label>
              <input id="scan-schedule-time-daily" type="time" name="time_daily" value="${escapeHtml(time)}" class="admin-input-sm" data-scan-schedule-time>
            </div>

            <div class="admin-field-group" data-scan-schedule-when="weekly" ${mode === 'weekly' ? '' : 'hidden'}>
              <label for="scan-schedule-time-weekly">${escapeHtml(t('admin.schedule.timeLabel'))}</label>
              <input id="scan-schedule-time-weekly" type="time" name="time_weekly" value="${escapeHtml(time)}" class="admin-input-sm" data-scan-schedule-time>
              <div class="admin-dow-row" style="margin-top:6px">${dowCheckboxes}</div>
              <span class="admin-field-hint">${escapeHtml(t('admin.schedule.weeklyHint'))}</span>
            </div>

            <div class="admin-field-group">
              <label for="scan-schedule-full">${escapeHtml(t('admin.schedule.kindLabel'))}</label>
              <select id="scan-schedule-full" name="full">
                <option value="0" ${full ? '' : 'selected'}>${escapeHtml(t('admin.schedule.kindIncremental'))}</option>
                <option value="1" ${full ? 'selected' : ''}>${escapeHtml(t('admin.schedule.kindFull'))}</option>
              </select>
              <span class="admin-field-hint">${escapeHtml(t('admin.schedule.kindHint'))}</span>
            </div>
          </div>

          <div class="scan-schedule-next" data-scan-schedule-next data-next-run-at="${escapeHtml(scanScheduleNextRunAt || '')}">
            ${escapeHtml(formatNextRunLine(mode, scanScheduleNextRunAt))}
          </div>

          <details class="scan-schedule-log-wrap">
            <summary class="muted">${escapeHtml(t('admin.schedule.logTitle'))}</summary>
            <div class="admin-table-scroll"><table class="admin-table">
              <thead><tr>
                <th>${escapeHtml(t('admin.schedule.logWhen'))}</th>
                <th>${escapeHtml(t('admin.schedule.logKind'))}</th>
                <th>${escapeHtml(t('admin.schedule.logStatus'))}</th>
              </tr></thead>
              <tbody data-scan-schedule-log>${renderLogRows(scanScheduleLog)}</tbody>
            </table></div>
          </details>
        </div>
        <div class="admin-actions-row">
          <button type="submit" class="button button-primary">${escapeHtml(t('admin.save'))}</button>
        </div>
      </div>
    </form>
  `;
}

function formatNextRunLine(mode, nextRunAtIso) {
  if (mode === 'off' || !nextRunAtIso) return t('admin.schedule.nextRunNone');
  return tp('admin.schedule.nextRun', { when: formatLocaleDateTimeShort(nextRunAtIso) });
}

function renderFolderWatchLine(source, folderWatch) {
  if ((source.type !== 'folder' && source.type !== 'calibre') || !folderWatch) return '';
  const entry = folderWatch.status?.sources?.[source.id];
  let text;
  if (!folderWatch.config.enabled || folderWatch.status?.enabled === false) text = t('admin.sources.watch.statusOff');
  else if (!source.enabled) text = t('admin.sources.watch.statusSourceOff');
  else if (!entry) text = t('admin.sources.watch.statusPending');
  else if (entry.status === 'watching') text = t('admin.sources.watch.statusWatching');
  else if (entry.status === 'starting') text = t('admin.sources.watch.statusStarting');
  else if (entry.status === 'polling') text = t('admin.sources.watch.statusPolling');
  else if (entry.status === 'retry') text = tp('admin.sources.watch.statusRetry', { when: formatLocaleDateTimeShort(new Date(entry.retryAt).toISOString()) });
  else if (entry.status === 'failed') text = t('admin.sources.watch.statusFailed');
  else text = t('admin.sources.watch.statusPending');
  const title = entry?.error ? ` title="${escapeHtml(entry.error)}"` : '';
  return `<div class="muted admin-compact-btn" data-watch-status="${source.id}"${title}>${escapeHtml(t('admin.sources.watch.label'))}: ${escapeHtml(text)}</div>`;
}

function renderFolderWatchForm({ csrfToken, folderWatch }) {
  if (!folderWatch) return '';
  const { enabled, quietSec } = folderWatch.config;
  return `
    <form action="/admin/settings/folder-watch" method="post" data-track-dirty data-folder-watch-form>
      ${csrfHiddenField(csrfToken)}
      <div class="admin-action-item admin-action-item--stack">
        <div class="admin-action-item-info">
          <strong>${escapeHtml(t('admin.sources.watch.title'))}</strong>
          <span class="muted">${escapeHtml(t('admin.sources.watch.hint'))}</span>
          <div class="admin-field-group">
            <label class="admin-checkbox-label" style="text-transform:none;letter-spacing:0;">
              <input type="hidden" name="enabled" value="0">
              <input type="checkbox" name="enabled" value="1" ${enabled ? 'checked' : ''} style="accent-color:var(--accent);width:16px;height:16px;">
              ${escapeHtml(t('admin.sources.watch.enabled'))}
            </label>
          </div>
          <div class="admin-field-group">
            <label for="folder-watch-quiet">${escapeHtml(t('admin.sources.watch.quietLabel'))}</label>
            <div class="admin-inline-row">
              <input id="folder-watch-quiet" type="number" name="quietSec" value="${quietSec}" min="10" max="3600" class="admin-input-sm">
              <span class="muted">${escapeHtml(t('admin.sources.watch.quietUnit'))}</span>
            </div>
            <span class="admin-field-hint">${escapeHtml(t('admin.sources.watch.quietHint'))}</span>
          </div>
        </div>
        <div class="admin-actions-row">
          <button type="submit" class="button button-primary">${escapeHtml(t('admin.save'))}</button>
        </div>
      </div>
    </form>
  `;
}

function renderCoverToolsSection({ csrfToken, coverToolsStatus }) {
  if (!coverToolsStatus) return '';
  const pdf = coverToolsStatus.pdf || { available: false, tool: null };
  const djvu = coverToolsStatus.djvu || { available: false, tool: null };
  const allAvailable = Boolean(coverToolsStatus.allAvailable);
  const canInstall = Boolean(coverToolsStatus.canInstall);
  const installing = Boolean(coverToolsStatus.installing);
  const installHint = String(coverToolsStatus.installHint || '');

  const renderBadge = (entry, key) => entry.available
    ? `<span class="admin-chip admin-compact-btn" data-cover-tools-badge="${key}">${escapeHtml(tp('admin.sources.coverTools.available', { tool: entry.tool || '' }))}</span>`
    : `<span class="admin-chip admin-compact-btn" data-cover-tools-badge="${key}">${escapeHtml(t('admin.sources.coverTools.missing'))}</span>`;

  return `
    <div class="admin-action-item admin-action-item--stack" data-cover-tools-section>
      <div class="admin-action-item-info">
        <strong>${escapeHtml(t('admin.sources.coverTools.title'))}</strong>
        <span class="muted">${escapeHtml(t('admin.sources.coverTools.hint'))}</span>
        <div class="admin-inline-row" style="gap:12px;flex-wrap:wrap;margin-top:8px">
          <span>${escapeHtml(t('admin.sources.coverTools.pdfLabel'))}: ${renderBadge(pdf, 'pdf')}</span>
          <span>${escapeHtml(t('admin.sources.coverTools.djvuLabel'))}: ${renderBadge(djvu, 'djvu')}</span>
        </div>
        <div class="muted" data-cover-tools-progress style="margin-top:6px;${installing ? '' : 'display:none'}"></div>
        ${!allAvailable && !canInstall && installHint ? `
          <div class="admin-field-group" style="margin-top:8px">
            <span class="admin-field-hint">${escapeHtml(t('admin.sources.coverTools.manualHint'))}</span>
            <code style="display:inline-block;margin-top:4px;word-break:break-all">${escapeHtml(installHint)}</code>
          </div>
        ` : ''}
      </div>
      ${!allAvailable && canInstall ? `
        <form action="/admin/sources/install-cover-tools" method="post" class="admin-actions-row" data-cover-tools-form>
          ${csrfHiddenField(csrfToken)}
          <input type="hidden" name="target" value="all">
          <button type="submit" class="button button-primary"${installing ? ' disabled' : ''}>${escapeHtml(t(installing ? 'admin.sources.coverTools.installing' : 'admin.sources.coverTools.installBtn'))}</button>
        </form>
      ` : ''}
    </div>
    <script${cspNonceAttr()}>
    (function () {
      var section = document.querySelector('[data-cover-tools-section]');
      if (!section) return;
      var form = section.querySelector('[data-cover-tools-form]');
      var btn = form ? form.querySelector('button[type="submit"]') : null;
      var progressEl = section.querySelector('[data-cover-tools-progress]');
      var timer = null;
      var labelInstall = ${JSON.stringify(t('admin.sources.coverTools.installBtn'))};
      var labelInstalling = ${JSON.stringify(t('admin.sources.coverTools.installing'))};
      var labelAvailable = ${JSON.stringify(t('admin.sources.coverTools.available'))};
      var labelMissing = ${JSON.stringify(t('admin.sources.coverTools.missing'))};

      function applyCoverStatus(s) {
        if (!s) return;
        ['pdf', 'djvu'].forEach(function (key) {
          var badge = section.querySelector('[data-cover-tools-badge="' + key + '"]');
          if (!badge) return;
          var entry = s[key] || {};
          badge.textContent = entry.available
            ? labelAvailable.replace('{{tool}}', entry.tool || '')
            : labelMissing;
        });
        if (s.allAvailable && form) form.style.display = 'none';
      }

      function renderProgress(p) {
        if (!progressEl || !p) return;
        if (p.running) {
          var step = p.total > 0 ? ' (' + p.doneCount + '/' + p.total + ')' : '';
          var tool = p.currentTool ? ': ' + p.currentTool : '';
          progressEl.textContent = labelInstalling + step + tool;
          progressEl.style.display = '';
          if (btn) { btn.disabled = true; btn.textContent = labelInstalling; }
        } else if (p.phase === 'error' && p.message) {
          progressEl.textContent = p.message;
          progressEl.style.display = '';
          if (btn) { btn.disabled = false; btn.textContent = labelInstall; }
        } else {
          if (p.phase === 'done' && p.message) {
            progressEl.textContent = p.message;
            progressEl.style.display = '';
          } else {
            progressEl.style.display = 'none';
          }
          if (btn) { btn.disabled = false; btn.textContent = labelInstall; }
        }
      }

      function poll() {
        fetch('/admin/sources/cover-tools-status', { headers: { Accept: 'application/json' } })
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (data) {
            if (!data) {
              timer = setTimeout(poll, 2000);
              return;
            }
            applyCoverStatus(data);
            renderProgress(data.progress);
            if (data.installing) {
              timer = setTimeout(poll, 1500);
            } else if (data.progress && data.progress.phase === 'done' && data.progress.ok !== false) {
              window.location.reload();
            }
          })
          .catch(function () { timer = setTimeout(poll, 2000); });
      }

      if (form) {
        form.addEventListener('submit', function (e) {
          e.preventDefault();
          if (btn) { btn.disabled = true; btn.textContent = labelInstalling; }
          if (progressEl) { progressEl.textContent = labelInstalling; progressEl.style.display = ''; }
          fetch(form.action, {
            method: 'POST',
            headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams(new FormData(form)).toString()
          })
            .then(function (r) { return r.ok ? r.json() : null; })
            .then(function (data) {
              if (data && data.status) {
                applyCoverStatus(data.status);
                renderProgress(data.status.progress);
              }
              if (timer) clearTimeout(timer);
              timer = setTimeout(poll, 1000);
            })
            .catch(function () { form.submit(); });
        });
      }

      if (${installing ? 'true' : 'false'}) {
        poll();
      }
    })();
    </script>
  `;
}

export function renderAdminSources({ user, stats, indexStatus, sources = [], flash = '', csrfToken = '', scanIntervalHours = 0, scanSchedule = null, scanScheduleNextRunAt = null, scanScheduleLog = [], folderWatch = null, coverToolsStatus = null, coverWidth = 220, coverHeight = 320, coverQuality = 86 }) {
  const typeBadge = (stype) => {
    if (stype === 'inpx') return '<span class="admin-chip admin-compact-btn">INPX</span>';
    const labelKey = stype === 'calibre' ? 'admin.sources.typeCalibre'
      : stype === 'metabib' ? 'admin.sources.typeMetabib' : 'admin.sources.typeFolder';
    return `<span class="admin-chip admin-compact-btn">${escapeHtml(t(labelKey))}</span>`;
  };
  const calibreTagOptions = (s) => ['genres', 'keywords', 'ignore'].map((mode) => `<option value="${mode}"${(s?.calibreTags || 'genres') === mode ? ' selected' : ''}>${escapeHtml(t(`admin.sources.calibreTags${mode[0].toUpperCase()}${mode.slice(1)}`))}</option>`).join('');
  const fmtDate = (d) => formatLocaleDateTimeShort(d);

  const renderScanReport = (report) => {
    if (!report) return '';
    const diagnostics = report.diagnostics || {};
    const lines = [
      tp('admin.sources.scanSuccess', { date: fmtDate(report.lastSuccessAt) || '—' }),
      tp('admin.sources.scanAttempt', { date: fmtDate(report.scannedAt) })
    ];
    if (report.error) {
      lines.push(report.error);
    } else {
      lines.push(report.skippedWholeSource ? t('admin.sources.scanUnchanged') : tp('admin.sources.scanCounts', {
        imported: formatLocaleInt(report.imported),
        unchanged: formatLocaleInt(report.unchanged)
      }));
      if (report.added != null) {
        lines.push(tp('admin.sources.scanNewBooks', { count: formatLocaleInt(report.added) }));
      }
      for (const [key, count] of Object.entries({
        unchangedArchives: report.unchangedArchives,
        directoryReadErrors: diagnostics.directoryReadErrors,
        archiveReadErrors: diagnostics.archiveReadErrors || diagnostics.readErrors,
        oversizedInpSkipped: diagnostics.oversizedInpSkipped,
        missingArchiveSamples: diagnostics.missingArchiveSamples,
        unsupportedBooks: diagnostics.unsupportedBooks,
        invalidRows: (diagnostics.parseSkipped || 0) + (diagnostics.longLineSkipped || 0)
      })) {
        if (count) lines.push(tp(`admin.sources.scanReason.${key}`, { count: formatLocaleInt(Number(count)) }));
      }
    }
    return `<div class="muted admin-compact-btn" data-source-scan-report>${lines.map((line) => `<div>${escapeHtml(line)}</div>`).join('')}</div>`;
  };

  const renderFolderAttention = (report) => {
    if (!report || !(report.total > 0)) return '';
    const items = Array.isArray(report.items) ? report.items : [];
    const listHtml = items.map((item) => {
      const reason = String(item?.reason || '');
      const reasonKey = `admin.sources.attention.reason.${reason}`;
      const translated = t(reasonKey);
      const label = translated !== reasonKey ? translated : reason;
      return `<li><code>${escapeHtml(item?.path || '')}</code> — <span class="muted">${escapeHtml(label)}</span></li>`;
    }).join('');
    const truncatedHtml = report.truncated
      ? `<div class="muted" style="margin-top:4px">${escapeHtml(tp('admin.sources.attention.truncated', { shown: formatLocaleInt(items.length), total: formatLocaleInt(report.total) }))}</div>`
      : '';
    return `<details class="admin-compact-btn" data-source-attention style="margin-top:6px"><summary class="muted" style="cursor:pointer">${escapeHtml(tp('admin.sources.attention.summary', { count: formatLocaleInt(report.total) }))}</summary>${listHtml ? `<ul style="margin:6px 0 0;padding-left:18px;list-style:disc">${listHtml}</ul>` : ''}${truncatedHtml}</details>`;
  };

  const sourceRows = sources.map((s) => `
    <tr data-source-id="${s.id}" data-source-path="${escapeHtml(s.path)}">
      <td data-label="${escapeHtml(t('admin.sources.thType'))}">${typeBadge(s.type)}${s.type === 'folder' && s.fastScan ? ` <span class="admin-chip admin-compact-btn" title="${escapeHtml(t('admin.sources.fastScanHint'))}">${escapeHtml(t('admin.sources.fastScanBadge'))}</span>` : ''}</td>
      <td data-label="${escapeHtml(t('admin.sources.thName'))}">
        <strong data-source-name="${s.id}">${escapeHtml(s.name)}</strong>
        <div style="margin-top:4px">
          <span class="muted admin-compact-btn source-path-text" style="word-break:break-all" data-path-status="${s.id}">${escapeHtml(s.path)}</span>
        </div>
        ${renderFolderWatchLine(s, folderWatch)}
        ${renderScanReport(s.scanReport)}
        ${renderFolderAttention(s.attentionReport)}
        ${s.type === 'calibre' ? `
          <form action="/admin/sources/${s.id}/update" method="post" class="admin-inline-form" style="margin-top:6px;gap:6px;align-items:center" title="${escapeHtml(t('admin.sources.calibreTagsHint'))}">
            ${csrfHiddenField(csrfToken)}
            <label class="muted admin-compact-btn" for="calibre-tags-${s.id}">${escapeHtml(t('admin.sources.calibreTagsLabel'))}</label>
            <select id="calibre-tags-${s.id}" name="calibre_tags" class="admin-input-sm">${calibreTagOptions(s)}</select>
            <button type="submit" class="admin-compact-btn">${escapeHtml(t('admin.save'))}</button>
          </form>` : ''}
        ${s.type === 'folder' ? `
          <form action="/admin/sources/${s.id}/update" method="post" class="admin-inline-form" style="margin-top:6px;gap:6px;align-items:center" title="${escapeHtml(t('admin.sources.folderSeriesHint'))}">
            ${csrfHiddenField(csrfToken)}
            <input type="hidden" name="folder_series_form" value="1">
            <label class="muted admin-compact-btn admin-checkbox-label" style="text-transform:none;letter-spacing:0;">
              <input type="checkbox" name="folder_series" value="1"${s.folderSeries ? ' checked' : ''} style="accent-color:var(--accent);width:14px;height:14px;">
              ${escapeHtml(t('admin.sources.folderSeriesLabel'))}
            </label>
            <button type="submit" class="admin-compact-btn">${escapeHtml(t('admin.save'))}</button>
          </form>` : ''}
      </td>
      <td data-label="${escapeHtml(t('admin.sources.thBooks'))}" style="text-align:center" data-source-books>${formatLocaleInt(Number(s.bookCount || 0))}</td>
      <td data-label="${escapeHtml(t('admin.sources.thEnabled'))}" style="text-align:center">${s.enabled ? escapeHtml(t('common.yes')) : escapeHtml(t('common.no'))}</td>
      <td data-label="${escapeHtml(t('admin.sources.thIndexed'))}" class="admin-compact-btn" data-source-indexed>${escapeHtml(fmtDate(s.lastIndexedAt))}</td>
      <td data-label="${escapeHtml(t('admin.sources.thActions'))}">
        <div class="admin-inline-row" style="gap:6px" data-source-actions="${s.id}">
          <button type="button" class="admin-compact-btn" data-reindex-btn data-source-id="${s.id}" data-mode="incremental">${escapeHtml(t('admin.sources.reindexInc'))}</button>
          <button type="button" class="admin-compact-btn button-danger" data-reindex-btn data-source-id="${s.id}" data-mode="full">${escapeHtml(t('admin.sources.reindexFull'))}</button>
          <form action="/admin/sources/${s.id}/update" method="post" class="admin-inline-form">
            ${csrfHiddenField(csrfToken)}
            <input type="hidden" name="enabled" value="${s.enabled ? '0' : '1'}">
            <button type="submit" class="admin-compact-btn">${escapeHtml(s.enabled ? t('admin.sources.off') : t('admin.sources.on'))}</button>
          </form>
          <button type="button" class="admin-compact-btn" data-edit-source="${s.id}">${escapeHtml(t('admin.sources.edit'))}</button>
          ${s.calibreConvertible ? `
          <form action="/admin/sources/${s.id}/convert-calibre" method="post" class="admin-inline-form" data-confirm="${escapeHtml(t('admin.sources.convertCalibreConfirm'))}" title="${escapeHtml(t('admin.sources.convertCalibreHint'))}">
            ${csrfHiddenField(csrfToken)}
            <button type="submit" class="admin-compact-btn">${escapeHtml(t('admin.sources.convertCalibre'))}</button>
          </form>` : ''}
        </div>
      </td>
      <td data-label="">
        <button type="button" class="admin-compact-btn button-danger" data-delete-source="${s.id}" data-source-name="${escapeHtml(s.name)}">${escapeHtml(t('admin.sources.delete'))}</button>
      </td>
    </tr>
    <tr class="source-edit-row" id="source-edit-${s.id}" style="display:none">
      <td colspan="7" style="padding:8px 16px;background:var(--admin-bg-alt);border-top:none">
        <div style="display:flex;gap:12px;align-items:flex-end;flex-wrap:wrap">
          <div>
            <label style="display:block;font-size:0.85em;margin-bottom:4px">${escapeHtml(t('admin.sources.name'))}</label>
            <input type="text" class="admin-input-sm" data-edit-name="${s.id}" value="${escapeHtml(s.name)}">
          </div>
          <div>
            <label style="display:block;font-size:0.85em;margin-bottom:4px">${escapeHtml(t('admin.sources.path'))}</label>
            <input type="text" class="admin-input-sm" data-edit-path="${s.id}" value="${escapeHtml(s.path)}" style="width:320px">
          </div>
          <button type="button" class="admin-compact-btn" data-check-edit="${s.id}">${escapeHtml(t('admin.sources.checkPath'))}</button>
          <button type="button" class="admin-compact-btn button-primary" data-save-edit="${s.id}">${escapeHtml(t('admin.save'))}</button>
          <button type="button" class="admin-compact-btn" data-cancel-edit="${s.id}">${escapeHtml(t('common.cancel'))}</button>
        </div>
        <span data-edit-hint="${s.id}" style="font-size:0.85em;margin-top:6px;display:block"></span>
      </td>
    </tr>
  `).join('');

  const content = `
    ${flash ? renderAlert('success', flash) : ''}
    <p class="admin-page-intro">${escapeHtml(t('admin.sources.intro'))}</p>

    <div class="admin-card" data-sources-card>
      <div class="admin-card-title">${escapeHtml(t('admin.sources.cardTitle'))}</div>
      <div class="admin-card-subtitle">${escapeHtml(t('admin.sources.cardSubtitle'))}</div>

      ${sources.length ? `
        <div style="overflow-x:auto;margin:16px 0">
          <table class="admin-table sources-table" style="width:100%">
            <thead>
              <tr>
                <th>${escapeHtml(t('admin.sources.thType'))}</th>
                <th>${escapeHtml(t('admin.sources.thName'))}</th>
                <th style="text-align:center">${escapeHtml(t('admin.sources.thBooks'))}</th>
                <th style="text-align:center">${escapeHtml(t('admin.sources.thEnabled'))}</th>
                <th>${escapeHtml(t('admin.sources.thIndexed'))}</th>
                <th>${escapeHtml(t('admin.sources.thActions'))}</th>
                <th></th>
              </tr>
            </thead>
            <tbody>${sourceRows}</tbody>
          </table>
        </div>
      ` : `${renderEmptyState({ title: t('admin.sources.empty'), compact: true })}`}

      <hr class="admin-divider">
      <div class="admin-card-title" style="font-size:1em">${escapeHtml(t('admin.sources.addTitle'))}</div>
      <form id="add-source-form">
        <div class="admin-form-grid admin-form-grid--align-start admin-form-grid--gap-12">
          <div class="admin-field-group">
            <label for="source-name">${escapeHtml(t('admin.sources.name'))}</label>
            <input id="source-name" name="name" placeholder="${escapeHtml(t('admin.sources.placeholderName'))}" autocomplete="off" required>
          </div>
          <div class="admin-field-group">
            <label for="source-type">${escapeHtml(t('admin.sources.typeLabel'))}</label>
            <select id="source-type" name="type">
              <option value="auto">${escapeHtml(t('admin.sources.typeAuto'))}</option>
              <option value="folder">${escapeHtml(t('admin.sources.typeFolder'))}</option>
              <option value="inpx">INPX</option>
              <option value="calibre">${escapeHtml(t('admin.sources.typeCalibre'))}</option>
              <option value="metabib">${escapeHtml(t('admin.sources.typeMetabib'))}</option>
            </select>
            <span class="admin-field-hint">${escapeHtml(t('admin.sources.typeHint'))}</span>
          </div>
          <div class="admin-field-group">
            <label for="source-path">${escapeHtml(t('admin.sources.path'))}</label>
            <input id="source-path" name="path" placeholder="${escapeHtml(t('admin.sources.placeholderPath'))}" autocomplete="off" required>
            <span class="admin-field-hint">${escapeHtml(t('admin.sources.pathHint'))}</span>
          </div>
        </div>
        <div class="admin-field-group">
          <label class="admin-checkbox-label" style="text-transform:none;letter-spacing:0;">
            <input type="checkbox" id="source-fast-scan" name="fast_scan" value="1" style="accent-color:var(--accent);width:16px;height:16px;">
            ${escapeHtml(t('admin.sources.fastScanLabel'))}
          </label>
          <span class="admin-field-hint">${escapeHtml(t('admin.sources.fastScanHint'))}</span>
        </div>
        <div class="admin-field-group" id="source-folder-series-group">
          <label class="admin-checkbox-label" style="text-transform:none;letter-spacing:0;">
            <input type="checkbox" id="source-folder-series" name="folder_series" value="1" style="accent-color:var(--accent);width:16px;height:16px;">
            ${escapeHtml(t('admin.sources.folderSeriesLabel'))}
          </label>
          <span class="admin-field-hint">${escapeHtml(t('admin.sources.folderSeriesHint'))}</span>
        </div>
        <div class="admin-field-group" id="source-calibre-options" hidden>
          <label for="source-calibre-tags">${escapeHtml(t('admin.sources.calibreTagsLabel'))}</label>
          <select id="source-calibre-tags" name="calibre_tags">${calibreTagOptions(null)}</select>
          <span class="admin-field-hint" id="source-calibre-detected"></span>
          <span class="admin-field-hint">${escapeHtml(t('admin.sources.calibreTagsHint'))}</span>
        </div>
        <div class="admin-actions-row">
          <button type="submit" id="add-source-btn" class="button button-primary">${escapeHtml(t('admin.sources.addBtn'))}</button>
        </div>
      </form>
      <hr class="admin-divider">
      ${renderFolderWatchForm({ csrfToken, folderWatch })}
      <hr class="admin-divider">
      ${renderScanScheduleForm({ csrfToken, scanSchedule, scanScheduleNextRunAt, scanScheduleLog, scanIntervalHours })}
      ${coverToolsStatus ? `<hr class="admin-divider">${renderCoverToolsSection({ csrfToken, coverToolsStatus })}` : ''}
    </div>
  `;
  /* Блок «Обложки» (ширина/высота/качество WebP-миниатюр) убран из UI:
     на практике значения по умолчанию (220×320, q=86) подходят 99% случаев,
     а сама панель источников выглядит чище. Маршрут /admin/settings/covers
     и переменные окружения COVER_MAX_WIDTH/HEIGHT/COVER_QUALITY оставлены
     рабочими — если кому-то понадобится тонкая настройка, она доступна
     через env или прямой POST. */
  return pageShell({ title: t('admin.sources.title'), content, user, stats, indexStatus, breadcrumbs: [{ label: t('admin.sources.title') }], mode: 'admin', currentPath: '/admin/sources', csrfToken });
}
