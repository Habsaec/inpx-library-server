/**
 * Admin operations, DB memory, and update/backup templates.
 */
import {
  escapeHtml, csrfHiddenField, pageShell, renderEmptyState,
  renderAlert, t, tp, getLocale, countLabel, formatLocaleDateShort
} from '../shared.js';
import { renderAdminHelpLink, renderCollapsibleAdminCard, renderAdminTabs, renderAdminTabPanel } from './helpers.js';

export function renderOperations({ user, stats = {}, indexStatus = {}, operations = {}, defaultLocale = 'auto', flash = '', dbMemory = null, csrfToken = '' }) {
  /* Сплошной цвет по тому же градиенту (для одиночных элементов — donut, иконки и т.п.).
     0-70% → зелёный → жёлтый; 70-100% → жёлтый → красный. */
  const monitorSeverityColor = (value) => {
    const pct = Math.max(0, Math.min(100, Number(value) || 0));
    const c0 = { r: 63, g: 185, b: 94 };
    const c1 = { r: 226, g: 187, b: 79 };
    const c2 = { r: 217, g: 80, b: 80 };
    const lerp = (a, b, t) => Math.round(a + (b - a) * t);
    let out;
    if (pct <= 70) {
      const t = pct / 70;
      out = { r: lerp(c0.r, c1.r, t), g: lerp(c0.g, c1.g, t), b: lerp(c0.b, c1.b, t) };
    } else {
      const t = (pct - 70) / 30;
      out = { r: lerp(c1.r, c2.r, t), g: lerp(c1.g, c2.g, t), b: lerp(c1.b, c2.b, t) };
    }
    return `rgb(${out.r}, ${out.g}, ${out.b})`;
  };
  const monitorBarGradient = (value) => {
    const pct = Math.max(0, Math.min(100, Number(value) || 0));
    const c0 = { r: 63, g: 185, b: 94 };   // green
    const c1 = { r: 226, g: 187, b: 79 };  // yellow
    const c2 = { r: 217, g: 80, b: 80 };   // red
    const lerp = (a, b, t) => Math.round(a + (b - a) * t);
    let out;
    if (pct <= 70) {
      const t = pct / 70;
      out = {
        r: lerp(c0.r, c1.r, t),
        g: lerp(c0.g, c1.g, t),
        b: lerp(c0.b, c1.b, t)
      };
    } else {
      const t = (pct - 70) / 30;
      out = {
        r: lerp(c1.r, c2.r, t),
        g: lerp(c1.g, c2.g, t),
        b: lerp(c1.b, c2.b, t)
      };
    }
    return `linear-gradient(90deg, rgb(${c0.r}, ${c0.g}, ${c0.b}) 0%, rgb(${out.r}, ${out.g}, ${out.b}) 100%)`;
  };
  const uptimeSec = operations.uptimeSeconds || 0;
  const days = Math.floor(uptimeSec / 86400);
  const hrs = Math.floor((uptimeSec % 86400) / 3600);
  const mins = Math.floor((uptimeSec % 3600) / 60);
  const dU = t('time.dayShort');
  const hU = t('time.hourShort');
  const mU = t('time.minShort');
  const uptimeStr = days ? `${days}${dU} ${hrs}${hU} ${mins}${mU}` : hrs ? `${hrs}${hU} ${mins}${mU}` : `${mins}${mU}`;
  const dbSizeMB = operations.dbSizeBytes ? (operations.dbSizeBytes / 1024 / 1024).toFixed(1) : t('common.dash');
  const loc = getLocale() === 'en' ? 'en-US' : 'ru-RU';
  /* CPU: % от общей мощности (нормирован на количество ядер). */
  const cpuAllPct = Number(operations.cpuAll ?? operations.cpuPercent);
  const fmtPct = (n) => Number.isFinite(n) ? n.toLocaleString(loc, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : t('common.dash');
  const cpuStr = fmtPct(cpuAllPct) + '%';
  const rssMemMb = Number(operations.memoryMB);
  const systemMemMb = Number(operations.systemMemoryMB);
  const memPct = Number.isFinite(rssMemMb) && Number.isFinite(systemMemMb) && systemMemMb > 0
    ? Math.max(0, Math.min(100, (rssMemMb / systemMemMb) * 100))
    : 0;
  /* Тот же auto-unit как в БД: МБ при <1 ГБ, иначе ГБ. */
  const fmtMemMb = (mb, totalMb) => {
    if (!Number.isFinite(mb)) return t('common.dash');
    const cur = mb >= 1024
      ? `${(mb / 1024).toLocaleString(loc, { maximumFractionDigits: 2, minimumFractionDigits: 2 })} ${t('common.unitGB')}`
      : `${mb.toLocaleString(loc, { maximumFractionDigits: 0 })} ${t('common.unitMB')}`;
    if (!Number.isFinite(totalMb) || totalMb <= 0) return cur;
    const totalStr = totalMb >= 1024
      ? `${(totalMb / 1024).toLocaleString(loc, { maximumFractionDigits: 1, minimumFractionDigits: 1 })} ${t('common.unitGB')}`
      : `${totalMb.toLocaleString(loc, { maximumFractionDigits: 0 })} ${t('common.unitMB')}`;
    return `${cur} ${escapeHtml(tp('admin.monitor.memOfTotal', { total: totalStr }))}`;
  };
  const memStr = fmtMemMb(rssMemMb, systemMemMb);
  /* Event-loop lag — главный индикатор «висит/не висит» сервер.
     Полоска нормализована к 200мс (всё что выше 200мс — это уже плохо). */
  const loopP50 = Number(operations.loopLagP50Ms);
  const loopP99 = Number(operations.loopLagP99Ms);
  const loopPct = Number.isFinite(loopP99)
    ? Math.max(0, Math.min(100, (loopP99 / 200) * 100))
    : 0;
  const loopStr = Number.isFinite(loopP50) && Number.isFinite(loopP99)
    ? `p50 ${loopP50.toLocaleString(loc, { maximumFractionDigits: 1 })} · p99 ${loopP99.toLocaleString(loc, { maximumFractionDigits: 1 })} ${escapeHtml(t('common.unitMs'))}`
    : t('common.dash');

  const diskTotal = Number(operations.diskTotalMB);
  const diskFree = Number(operations.diskFreeMB);
  const diskUsed = Number.isFinite(diskTotal) && Number.isFinite(diskFree)
    ? Math.max(0, diskTotal - diskFree)
    : NaN;
  const diskTotalGb = Number.isFinite(diskTotal) ? (diskTotal / 1024) : NaN;
  const diskFreeGb = Number.isFinite(diskFree) ? (diskFree / 1024) : NaN;
  const diskPct = Number.isFinite(diskUsed) && Number.isFinite(diskTotal) && diskTotal > 0
    ? Math.max(0, Math.min(100, (diskUsed / diskTotal) * 100))
    : 0;
  const diskStr = Number.isFinite(diskFreeGb) && Number.isFinite(diskTotalGb)
    ? escapeHtml(tp('admin.monitor.diskFreeOf', {
      free: diskFreeGb.toLocaleString(loc, { maximumFractionDigits: 1, minimumFractionDigits: 1 }),
      total: diskTotalGb.toLocaleString(loc, { maximumFractionDigits: 1, minimumFractionDigits: 1 }),
      unit: t('common.unitGB')
    }))
    : t('common.dash');
  /* Раздельные значения для статистики под полосой (used / free / total).
     Авто-единица: при ≥1 ГБ — ГБ, иначе МБ. */
  const fmtDiskMb = (mb) => {
    if (!Number.isFinite(mb)) return t('common.dash');
    if (mb >= 1024) return `${(mb / 1024).toLocaleString(loc, { maximumFractionDigits: 1, minimumFractionDigits: 1 })} ${t('common.unitGB')}`;
    return `${mb.toLocaleString(loc, { maximumFractionDigits: 0 })} ${t('common.unitMB')}`;
  };
  const diskUsedStr = fmtDiskMb(diskUsed);
  const diskFreeStr = fmtDiskMb(diskFree);
  const diskTotalStr = fmtDiskMb(diskTotal);
  /* «База данных»: цветной сегментированный бар по категориям содержимого
     (Книги / Каталоги / Кеш обложек / Сайдкары / Активность / Прочее).
     dbSize/diskTotal-полоска всегда болталась у нуля — не информативно.
     Здесь сразу видно «что весит больше всего» — обычно либо книги+FTS,
     либо кеш обложек, а каталоги и активность остаются тонкой полоской. */
  const dbMbNum = Number(dbSizeMB);
  const dbStr = Number.isFinite(dbMbNum)
    ? (dbMbNum >= 1024
      ? `${(dbMbNum / 1024).toLocaleString(loc, { maximumFractionDigits: 2, minimumFractionDigits: 2 })} ${escapeHtml(t('common.unitGB'))}`
      : `${dbMbNum.toLocaleString(loc, { maximumFractionDigits: 1, minimumFractionDigits: 1 })} ${escapeHtml(t('common.unitMB'))}`)
    : t('common.dash');
  const dbBreakdown = operations.dbBreakdown || { supported: false, segments: [], total: 0 };
  /* Подготовка читаемого формата размера сегмента для tooltip и легенды. */
  const fmtBytes = (bytes) => {
    const n = Number(bytes) || 0;
    if (n >= 1024 * 1024 * 1024) return `${(n / (1024*1024*1024)).toLocaleString(loc, { maximumFractionDigits: 2, minimumFractionDigits: 2 })} ${t('common.unitGB')}`;
    if (n >= 1024 * 1024) return `${(n / (1024*1024)).toLocaleString(loc, { maximumFractionDigits: 1, minimumFractionDigits: 1 })} ${t('common.unitMB')}`;
    if (n >= 1024) return `${(n / 1024).toLocaleString(loc, { maximumFractionDigits: 1, minimumFractionDigits: 1 })} ${t('common.unitKB') || 'KB'}`;
    return `${n} B`;
  };
  const dbSegmentsHtml = dbBreakdown.segments && dbBreakdown.segments.length
    ? dbBreakdown.segments.map((s) => `<span class="db-seg db-seg-${escapeHtml(s.key)}" style="width:${s.pct.toFixed(2)}%" title="${escapeHtml(t('admin.monitor.dbSeg.' + s.key) || s.key)}: ${escapeHtml(fmtBytes(s.bytes))}"></span>`).join('')
    : '';
  const dbLegendHtml = dbBreakdown.segments && dbBreakdown.segments.length
    ? dbBreakdown.segments.map((s) => `<span class="db-legend-item"><i class="db-seg-dot db-seg-${escapeHtml(s.key)}"></i><span class="db-legend-label">${escapeHtml(t('admin.monitor.dbSeg.' + s.key) || s.key)}</span><span class="db-legend-size muted">${escapeHtml(fmtBytes(s.bytes))}</span></span>`).join('')
    : '';
  const cacheMB =
    operations.cacheApproxBytes != null
      ? (operations.cacheApproxBytes / 1024 / 1024).toLocaleString(loc, {
          maximumFractionDigits: 1,
          minimumFractionDigits: 1
        })
      : t('common.dash');
  const srcCount = (operations.sources || []).length;
  const sourcesLine = srcCount ? countLabel('source', srcCount) : t('admin.sourcesNone');
  /* Сводка по последней (или текущей) индексации для чипа в верхней панели:
     итоги live-сессии → дата последнего успешного сканирования источника (как на
     /admin/sources: scanReport.lastSuccessAt, иначе sources.lastIndexedAt) → meta
     indexed_at (operations.lastIndexedAt). Иначе «нет данных». */
  const lastImported = Number(operations.lastIndexImported) || 0;
  const lastUnique = Number(operations.lastIndexUnique) || 0;
  const parseTs = (value) => {
    const ts = Date.parse(String(value || ''));
    return Number.isFinite(ts) ? ts : 0;
  };
  const sourceScanTs = (operations.sources || []).reduce((max, source) => {
    const ts = parseTs(source?.scanReport?.lastSuccessAt || source?.lastIndexedAt || '');
    return ts > max ? ts : max;
  }, 0);
  const lastIndexedTs = Math.max(parseTs(operations.lastIndexedAt), sourceScanTs);
  const lastIndexedDate = lastIndexedTs ? formatLocaleDateShort(new Date(lastIndexedTs).toISOString()) : '';
  const lastIndexSummary = (lastImported > 0 || lastUnique > 0)
    ? tp('admin.statsLastIndex', {
        imported: lastImported.toLocaleString(loc),
        unique: lastUnique.toLocaleString(loc)
      })
    : lastIndexedDate
      ? tp('admin.statsLastIndexAt', { date: lastIndexedDate })
      : t('admin.statsLastIndexEmpty');
  const content = `
    <div data-operations-dashboard>
      ${flash ? renderAlert('success', flash) : ''}
    <p class="admin-page-intro">${escapeHtml(t('admin.operations.intro'))}</p>

      <div class="admin-status-bar">
        <span class="admin-chip"><strong data-operations-field="statsBooks">${escapeHtml(countLabel('book', Number(operations.totalBooks ?? stats.totalBooks) || 0))}</strong></span>
        <span class="admin-chip"><strong data-operations-field="statsAuthors">${escapeHtml(countLabel('author', Number(operations.totalAuthors ?? stats.totalAuthors) || 0))}</strong></span>
        <span class="admin-chip"><strong data-operations-field="statsSeries">${escapeHtml(countLabel('series', Number(operations.totalSeries ?? stats.totalSeries) || 0))}</strong></span>
        <span class="admin-chip" title="${escapeHtml(t('admin.duplicates.suppressedTitle'))}"><strong data-operations-field="statsSuppressed">${escapeHtml(tp('admin.statsSuppressed', { n: (Number(operations.suppressedCount) || 0).toLocaleString(loc) }))}</strong></span>
        <span class="admin-chip" title="${escapeHtml(t('admin.statsDeletedTitle'))}"><strong data-operations-field="statsDeleted">${escapeHtml(tp('admin.statsDeleted', { n: (Number(operations.deletedCount) || 0).toLocaleString(loc) }))}</strong></span>
        <span class="admin-sep"></span>
        <span class="admin-chip" data-index-field="active">${indexStatus.active ? escapeHtml(t('admin.indexUpdating')) : escapeHtml(t('admin.indexReady'))}</span>
        ${(() => {
          const fts = indexStatus?.ftsStatus || operations?.ftsStatus || {};
          const st = fts.status || '';
          const warn = st === 'dirty' || st === 'desynced' || st === 'rebuilding' || operations?.ftsRebuildRunning;
          const label = st === 'ok' ? t('admin.ftsStatusOk')
            : st === 'dirty' ? t('admin.ftsStatusDirty')
              : st === 'rebuilding' || operations?.ftsRebuildRunning ? t('admin.ftsStatusRebuilding')
                : st === 'desynced' ? t('admin.ftsStatusDesynced')
                  : st === 'empty' ? t('admin.ftsStatusEmpty')
                    : t('admin.ftsStatusUnknown');
          const tip = tp('admin.ftsStatusTip', {
            books: Number(fts.booksCount) || 0,
            fts: Number(fts.ftsDocCount) || 0
          });
          return `<span class="admin-chip${warn ? ' admin-chip--warn' : ''}" title="${escapeHtml(tip)}" data-operations-field="ftsStatus" data-fts-status="${escapeHtml(st)}">${escapeHtml(label)}</span>`;
        })()}
        <span class="admin-chip" title="${escapeHtml(t('admin.statsLastIndexTitle'))}"><span data-operations-field="statsLastIndex">${escapeHtml(lastIndexSummary)}</span></span>
        <span class="admin-sep"></span>
        <span class="admin-chip" data-operations-field="uptime">${escapeHtml(tp('admin.uptime', { s: uptimeStr }))}</span>
      </div>

      <div class="admin-card">
        <div class="admin-card-head">
          <div>
            <div class="admin-card-title">${escapeHtml(t('admin.monitor.title'))}${renderAdminHelpLink('system-monitor')}</div>
            <div class="admin-card-subtitle">${escapeHtml(t('admin.monitor.hint'))}</div>
          </div>
          <div class="admin-toolbar-group">
            <span class="muted admin-compact-btn">${escapeHtml(sourcesLine)}</span>
            <a href="/admin/sources" class="button admin-compact-btn">${escapeHtml(t('admin.manage'))}</a>
          </div>
        </div>
        <div class="monitor-grid">
          <div class="monitor-item monitor-item--graph" data-monitor-key="cpu" title="${escapeHtml(t('admin.monitor.cpuHint'))}">
            <div class="monitor-item-top">
              <span class="monitor-label">${escapeHtml(t('admin.monitor.cpu'))}</span>
              <span class="monitor-value" data-operations-field="monitorCpu">${cpuStr}</span>
            </div>
            <div class="monitor-meter"><span data-operations-field="monitorCpuBar" style="width:${Number.isFinite(cpuAllPct) ? cpuAllPct : 0}%;background:${monitorBarGradient(Number.isFinite(cpuAllPct) ? cpuAllPct : 0)}"></span></div>
            <div class="spark-stats" data-operations-field="monitorCpuStats"></div>
            <svg class="monitor-spark monitor-spark--lg" data-operations-field="monitorCpuSpark" aria-hidden="true"></svg>
          </div>
          <div class="monitor-item monitor-item--graph" data-monitor-key="mem" title="${escapeHtml(t('admin.monitor.memHint'))}">
            <div class="monitor-item-top">
              <span class="monitor-label">${escapeHtml(t('admin.monitor.mem'))}</span>
              <span class="monitor-value" data-operations-field="monitorMem">${memStr}</span>
            </div>
            <div class="monitor-meter"><span data-operations-field="monitorMemBar" style="width:${memPct.toFixed(1)}%;background:${monitorBarGradient(memPct)}"></span></div>
            <div class="spark-stats" data-operations-field="monitorMemStats"></div>
            <svg class="monitor-spark monitor-spark--lg" data-operations-field="monitorMemSpark" aria-hidden="true"></svg>
            <div data-monitor-breakdown="mem" hidden>
              <div class="db-stacked-bar" aria-hidden="true">
                <span class="db-seg db-seg-books"></span>
                <span class="db-seg db-seg-catalogs"></span>
              </div>
              <div class="db-legend">
                <span class="db-legend-item">
                  <i class="db-seg-dot db-seg-books"></i>
                  <span class="db-legend-label">${escapeHtml(t('admin.monitor.memServer'))}</span>
                  <span class="db-legend-size" data-operations-field="memServer"></span>
                </span>
                <span class="db-legend-item">
                  <i class="db-seg-dot db-seg-catalogs"></i>
                  <span class="db-legend-label">${escapeHtml(t('admin.monitor.memDb'))}</span>
                  <span class="db-legend-size" data-operations-field="memDb"></span>
                </span>
              </div>
            </div>
          </div>
          <div class="monitor-item" data-monitor-key="db" title="${escapeHtml(t('admin.monitor.dbHint'))}">
            <div class="monitor-item-top">
              <span class="monitor-label">${escapeHtml(t('admin.monitor.dbTile'))}</span>
              <span class="monitor-value" data-operations-field="monitorDb">${dbStr}</span>
            </div>
            <div class="db-stacked-bar" data-operations-field="monitorDbStack">${dbSegmentsHtml}</div>
            <div class="db-legend" data-operations-field="monitorDbLegend">${dbLegendHtml || escapeHtml(t(dbBreakdown.pending ? 'admin.monitor.dbPending' : 'admin.monitor.dbUnavailable'))}</div>
            <small class="monitor-hint">${escapeHtml(t('admin.monitor.dbHint'))}</small>
          </div>
          <div class="monitor-item monitor-item--disk" data-monitor-key="disk" title="${escapeHtml(t('admin.monitor.diskHint'))}">
            <div class="monitor-item-top">
              <span class="monitor-label">${escapeHtml(t('admin.monitor.disk'))}</span>
              <span class="monitor-value" data-operations-field="monitorDiskPct">${diskPct.toFixed(0)}%</span>
            </div>
            <div class="disk-bar-track" data-disk-thresholds aria-hidden="true">
              <span class="disk-bar-fill"
                    data-operations-field="monitorDiskBar"
                    style="width:${diskPct.toFixed(1)}%;background:${monitorBarGradient(diskPct)}"></span>
              <span class="disk-bar-tick disk-bar-tick--warn" style="left:75%"></span>
              <span class="disk-bar-tick disk-bar-tick--alert" style="left:90%"></span>
            </div>
            <div class="disk-bar-stats">
              <span class="disk-bar-stat" data-operations-field="monitorDiskUsed">
                <span class="muted">${escapeHtml(t('admin.monitor.diskUsedLabel'))}</span>
                <strong>${escapeHtml(diskUsedStr)}</strong>
              </span>
              <span class="disk-bar-stat" data-operations-field="monitorDiskFree">
                <span class="muted">${escapeHtml(t('admin.monitor.diskFreeLabel'))}</span>
                <strong>${escapeHtml(diskFreeStr)}</strong>
              </span>
              <span class="disk-bar-stat" data-operations-field="monitorDiskTotal">
                <span class="muted">${escapeHtml(t('admin.monitor.diskTotalLabel'))}</span>
                <strong>${escapeHtml(diskTotalStr)}</strong>
              </span>
            </div>
          </div>
        </div>
        <div class="monitor-foot">
          <span class="muted" data-operations-field="monitorUsers">${escapeHtml(t('admin.monitor.users'))}: ${escapeHtml(tp('admin.monitor.usersFmt', { total: (Number(operations.totalUsers) || 0).toLocaleString(loc), online: (Number(operations.onlineUsers) || 0).toLocaleString(loc) }))}</span>
        </div>
      </div>

      <section class="admin-card admin-perf" data-admin-perf data-error="${escapeHtml(t('admin.perf.error'))}" data-unit-ms="${escapeHtml(t('admin.perf.ms'))}" data-unit-mb="${escapeHtml(t('admin.perf.mb'))}" data-no-data="${escapeHtml(t('admin.perf.noData'))}">
        <div class="admin-card-head">
          <div>
            <h2 class="admin-card-title">${escapeHtml(t('admin.perf.title'))}${renderAdminHelpLink('performance')}</h2>
            <div class="admin-card-subtitle" data-perf-note>${escapeHtml(t('admin.perf.note'))}</div>
          </div>
        </div>
        <div class="admin-status-bar" data-perf-reasons hidden aria-label="${escapeHtml(t('admin.perf.slowdowns'))}" style="margin-bottom:12px;"></div>
        <div class="admin-perf-grid">
          ${['lag', 'sql', 'wait', 'ram'].map(key => `
            <div class="admin-perf-chart" data-chart="${key}">
              <span>${escapeHtml(t('admin.perf.' + key))}</span>
              <strong><span data-value>—</span> ${escapeHtml(t(key === 'ram' ? 'admin.perf.mb' : 'admin.perf.ms'))}</strong>
              <svg viewBox="0 0 300 48" preserveAspectRatio="none" aria-hidden="true"><polyline /></svg>
            </div>`).join('')}
        </div>
        <div class="admin-perf-totals">${['pending', 'retries', 'entries', 'wal', 'stalls'].map(key =>
          `<span>${escapeHtml(t('admin.perf.' + key))} <b data-total="${key}">—</b></span>`).join('')}</div>
        <div class="admin-perf-totals" data-perf-lanes hidden style="margin-top:8px;"></div>
        <details style="margin-top:14px;" data-perf-details>
          <summary style="cursor:pointer;font-weight:600;">${escapeHtml(t('admin.perf.detailsToggle'))}</summary>
          <div class="admin-layout-2col" style="margin-top:12px;">
            <div>
              <div class="muted" style="font-weight:600;margin-bottom:6px;">${escapeHtml(t('admin.perf.routesTitle'))}</div>
              <div class="admin-table-scroll">
                <table class="admin-table" style="width:100%;">
                  <thead>
                    <tr>
                      <th>${escapeHtml(t('admin.perf.routeCol'))}</th>
                      <th>${escapeHtml(t('admin.perf.countCol'))}</th>
                      <th>${escapeHtml(t('admin.perf.p95Col'))}</th>
                      <th>${escapeHtml(t('admin.perf.p99Col'))}</th>
                      <th>${escapeHtml(t('admin.perf.busy503Col'))}</th>
                      <th>${escapeHtml(t('admin.perf.errorsCol'))}</th>
                    </tr>
                  </thead>
                  <tbody data-perf-routes>
                    <tr><td colspan="6" class="muted">${escapeHtml(t('admin.perf.noData'))}</td></tr>
                  </tbody>
                </table>
              </div>
            </div>
            <div>
              <div class="muted" style="font-weight:600;margin-bottom:6px;">${escapeHtml(t('admin.perf.cachesTitle'))}</div>
              <div class="admin-table-scroll">
                <table class="admin-table" style="width:100%;">
                  <thead>
                    <tr>
                      <th>${escapeHtml(t('admin.perf.cacheNameCol'))}</th>
                      <th>${escapeHtml(t('admin.perf.cacheEntriesCol'))}</th>
                      <th>${escapeHtml(t('admin.perf.cacheSizeCol'))}</th>
                      <th>${escapeHtml(t('admin.perf.cacheHitRateCol'))}</th>
                    </tr>
                  </thead>
                  <tbody data-perf-caches>
                    <tr><td colspan="4" class="muted">${escapeHtml(t('admin.perf.noData'))}</td></tr>
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </details>
      </section>

      <div class="admin-layout-2col">
        ${renderDbMemoryForm({ dbMemory, csrfToken })}
        <div class="admin-card${dbMemory ? '' : ' admin-span-full'}">
          <div class="admin-card-title">${escapeHtml(t('admin.maintenance.title'))}${renderAdminHelpLink('maintenance')}</div>
          <div class="admin-action-item">
            <div class="admin-action-item-info">
              <strong>${escapeHtml(t('admin.ftsRebuild'))}</strong>
              <span class="muted">${escapeHtml(t('admin.ftsRebuildHint'))}</span>
            </div>
            <div class="admin-actions-row">
              <button type="button" class="button" data-operation-action="fts-rebuild" data-operation-label="${escapeHtml(t('admin.ftsRebuildBtn'))}" ${operations.ftsRebuildRunning || indexStatus.active ? 'disabled' : ''}>${escapeHtml(t('admin.ftsRebuildBtn'))}</button>
            </div>
          </div>
          <div class="admin-action-item">
            <div class="admin-action-item-info">
              <strong>${escapeHtml(t('admin.cache'))}</strong>
              <span class="muted">${escapeHtml(t('admin.cacheHint'))}</span>
              <span class="muted" data-operations-field="cacheCountInline">${countLabel('record', operations.cacheCount)} · ${cacheMB} ${escapeHtml(t('common.unitMB'))}</span>
            </div>
            <div class="admin-actions-row">
              <button type="button" class="button" data-operation-action="cache-clear" data-operation-label="${escapeHtml(t('admin.cacheClear'))}">${escapeHtml(t('admin.cacheClear'))}</button>
            </div>
          </div>
          <div class="admin-action-item">
            <div class="admin-action-item-info">
              <strong>${escapeHtml(t('admin.restart'))}</strong>
              <span class="muted">${escapeHtml(t('admin.restartHint'))}</span>
            </div>
            <div class="admin-actions-row">
              <button type="button" data-operation-action="restart" data-operation-label="${escapeHtml(t('admin.restartBtn'))}" class="button button-danger">${escapeHtml(t('admin.restartBtn'))}</button>
            </div>
          </div>
        </div>
      </div>

      <div style="display:none;">
        <span data-index-field="error" ${indexStatus.error ? '' : 'style="display:none"'}>${indexStatus.error ? escapeHtml(t('admin.errorPrefix')) + ' ' + escapeHtml(indexStatus.error) : ''}</span>
      </div>
    </div>
  `;
  return pageShell({ title: t('admin.ops.title'), content, user, stats, indexStatus, breadcrumbs: [{ label: t('admin.ops.title') }], mode: 'admin', currentPath: '/admin', csrfToken });
}

/** «Память базы данных»: table «сейчас / рекомендуется / новое значение» for SQLite page cache + mmap. */
function renderDbMemoryForm({ dbMemory, csrfToken }) {
  if (!dbMemory) return '';
  const mb = (v) => {
    const n = Math.max(0, Number(v) || 0);
    return n >= 1024
      ? `${(n / 1024).toLocaleString(getLocale() === 'en' ? 'en-US' : 'ru-RU', { maximumFractionDigits: 1 })} ${t('common.unitGB')}`
      : `${n} ${t('common.unitMB')}`;
  };
  const { totalMemMb, dbSizeMb, cacheMb, mmapMb, recommended, custom, limits, readers } = dbMemory;
  const readerCache = readers && (readers.laneCacheMb.interactive + (readers.lanes === 2 ? readers.laneCacheMb.heavy : 0));
  const isRecommended = cacheMb === recommended.cacheMb && mmapMb === recommended.mmapMb;
  const source = custom ? t('admin.dbMemory.sourceCustom') : t('admin.dbMemory.sourceAuto');
  const row = ({ id, name, label, hint, now, rec, min, max, step }) => `
                <tr>
                  <th scope="row"><label for="${id}">${escapeHtml(label)}</label><span class="db-memory-hint">${escapeHtml(hint)}</span></th>
                  <td class="db-memory-now" data-label="${escapeHtml(t('admin.dbMemory.colNow'))}">${escapeHtml(mb(now))}</td>
                  <td class="db-memory-rec${now === rec ? ' is-match' : ''}" data-label="${escapeHtml(t('admin.dbMemory.colRecommended'))}">${escapeHtml(mb(rec))}</td>
                  <td data-label="${escapeHtml(t('admin.dbMemory.colNew'))}"><span class="db-memory-input"><input id="${id}" type="number" required name="${name}" value="${now}" min="${min}" max="${max}" step="${step}"><span class="muted">${escapeHtml(t('common.unitMB'))}</span></span></td>
                </tr>`;
  return `
        <div class="admin-card">
          <div class="admin-card-title">${escapeHtml(t('admin.dbMemory.title'))}${renderAdminHelpLink('db-memory')}</div>
          <div class="admin-card-subtitle">${escapeHtml(t('admin.dbMemory.hint'))} · ${escapeHtml(tp('admin.dbMemory.context', { ram: mb(totalMemMb), db: mb(dbSizeMb) }))}</div>
          <form action="/admin/settings/db-memory" method="post" data-track-dirty>
            ${csrfHiddenField(csrfToken)}
            ${readers ? `<p class="admin-field-hint">${escapeHtml(tp('admin.dbMemory.readers', {
              count: readers.lanes, cache: mb(readerCache), mmap: mb(readers.mmapMb), total: mb(cacheMb + readerCache)
            }))}</p>` : ''}
            <table class="db-memory-table">
              <thead><tr>
                <th scope="col"></th>
                <th scope="col">${escapeHtml(t('admin.dbMemory.colNow'))}<span class="db-memory-hint">${escapeHtml(source)}</span></th>
                <th scope="col">${escapeHtml(t('admin.dbMemory.colRecommended'))}</th>
                <th scope="col">${escapeHtml(t('admin.dbMemory.colNew'))}</th>
              </tr></thead>
              <tbody>${row({ id: 'db-cache-mb', name: 'cacheMb', label: t('admin.dbMemory.cacheLabel'), hint: t('admin.dbMemory.cacheHint'), now: cacheMb, rec: recommended.cacheMb, min: limits.cacheMinMb, max: limits.cacheMaxMb, step: 1 })}${row({ id: 'db-mmap-mb', name: 'mmapMb', label: t('admin.dbMemory.mmapLabel'), hint: tp('admin.dbMemory.mmapHint', { max: mb(limits.mmapMaxMb) }), now: mmapMb, rec: recommended.mmapMb, min: limits.mmapMinMb, max: limits.mmapMaxMb, step: 1 })}
              </tbody>
            </table>
            <div class="admin-field-hint">${escapeHtml(isRecommended ? t('admin.dbMemory.isRecommended') : (custom ? t('admin.dbMemory.notRecommended') : ''))} ${escapeHtml(t('admin.dbMemory.applyNote'))}</div>
            <div class="admin-actions-row">
              ${isRecommended ? '' : `<button type="submit" name="action" value="recommended" formnovalidate class="button button-primary">${escapeHtml(t('admin.dbMemory.applyRecommended'))}</button>`}
              <button type="submit" name="action" value="save" class="button${isRecommended ? ' button-primary' : ''}">${escapeHtml(t('admin.dbMemory.saveCustom'))}</button>
              ${custom ? `<button type="submit" name="action" value="reset" formnovalidate class="button">${escapeHtml(t('admin.dbMemory.reset'))}</button>` : ''}
            </div>
          </form>
        </div>`;
}

export function renderBackupPanel(portable, csrfToken, setup = '') {
  const fmtSize = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} ${t('common.unitMB')}` : `${Math.max(1, Math.round(n / 1024))} KB`);
  const thFile = t('admin.duplicates.thFile');
  const thSize = t('admin.duplicates.thSize');
  const thActions = t('admin.sources.thActions');
  const portableRows = (portable.backups || []).map((b) => `
        <tr data-portable-row="${escapeHtml(b.name)}">
          <td data-label="${escapeHtml(thFile)}">${escapeHtml(b.name.replace(/^inpx-portable-/, '').replace(/\.jsonl\.gz(\.enc)?$/, ''))}${b.encrypted ? ` <span class="muted">· ${escapeHtml(t('admin.portable.encryptedTag'))}</span>` : ''}</td>
          <td data-label="${escapeHtml(thSize)}" class="muted">${escapeHtml(fmtSize(b.size))}</td>
          <td data-label="${escapeHtml(thActions)}" style="text-align:right;white-space:nowrap;">
            <div class="admin-inline-row" style="justify-content:flex-end;">
              <a class="button admin-compact-btn" href="/api/operations/portable-backups/${encodeURIComponent(b.name)}">${escapeHtml(t('admin.portable.downloadShort'))}</a>
              ${setup ? '' : `<button type="button" class="button admin-compact-btn" data-portable-restore-file="${escapeHtml(b.name)}">${escapeHtml(t('admin.portable.restore'))}</button>`}
              <button type="button" class="button button-danger admin-compact-btn" data-portable-delete="${escapeHtml(b.name)}">${escapeHtml(t('admin.portable.delete'))}</button>
            </div>
          </td>
        </tr>`).join('');

  const legacyBody = `
      <div class="admin-actions-row">
        <a class="button" href="/api/operations/users-export">${escapeHtml(t('admin.update.exportUsers'))}</a>
        <a class="button" href="/api/operations/settings-export?download=1">${escapeHtml(t('admin.update.exportJson'))}</a>
      </div>
      <hr class="admin-divider">
      <form class="admin-field-group" method="post" action="/api/operations/users-import" enctype="multipart/form-data" data-users-import>
        ${csrfHiddenField(csrfToken)}
        <span class="admin-field-hint">${escapeHtml(t('admin.update.importUsersHint'))}</span>
        <div class="admin-actions-row">
          <label for="users-import-input" class="button" style="cursor:pointer;">${escapeHtml(t('admin.update.importUsersPick'))}</label>
          <input type="file" id="users-import-input" name="usersJson" accept="application/json,.json" style="display:none;">
          <span id="users-import-name" class="muted"></span>
          <button type="submit" id="users-import-btn" class="button" disabled>${escapeHtml(t('admin.update.importUsers'))}</button>
        </div>
      </form>
  `;

  return `
    <div class="admin-layout-2col">
      ${setup === 'restore' ? '' : `
      <div class="admin-card">
        <div class="admin-card-title">${escapeHtml(t('admin.portable.title'))}${renderAdminHelpLink('portable-backup')}</div>
        <div class="admin-card-subtitle">${escapeHtml(t('admin.portable.subtitle'))}</div>
        <div class="admin-field-group" data-portable-password>
          <label for="portable-pw">${escapeHtml(t('admin.portable.pwPlaceholder'))}</label>
          <input type="password" id="portable-pw" autocomplete="new-password" placeholder="${escapeHtml(t('admin.portable.pwPlaceholder'))}">
          <span class="admin-field-hint">${escapeHtml(t(portable.hasPassword ? 'admin.portable.pwSet' : 'admin.portable.pwNone'))}</span>
          <div class="admin-actions-row">
            <button type="button" id="portable-pw-save" class="button">${escapeHtml(t(portable.hasPassword ? 'admin.portable.pwChange' : 'admin.portable.pwSave'))}</button>
            ${portable.hasPassword ? `<button type="button" id="portable-pw-clear" class="button">${escapeHtml(t('admin.portable.pwClear'))}</button>` : ''}
          </div>
        </div>
        <hr class="admin-divider">
        <div class="admin-actions-row">
          <a class="button button-primary" href="/api/operations/portable-backup">${escapeHtml(t('admin.portable.download'))}</a>
        </div>
      </div>

      `}
      ${setup === 'backup' ? '' : `<div class="admin-card">
        <div class="admin-card-title">${escapeHtml(t('admin.portable.restoreTitle'))}${renderAdminHelpLink('portable-restore')}</div>
        <div class="admin-card-subtitle">${escapeHtml(t('admin.portable.restoreHint'))}</div>
        <form data-portable-restore>
          ${csrfHiddenField(csrfToken)}
          <div class="admin-field-group">
            <label class="admin-checkbox-label" style="align-items:flex-start;">
              <input type="checkbox" name="replaceUsers" value="1">
              <span>${escapeHtml(t('admin.portable.replaceUsers'))}<br><span class="muted">${escapeHtml(t('admin.portable.replaceUsersHint'))}</span></span>
            </label>
          </div>
          <div class="admin-field-group">
            <label class="admin-checkbox-label">
              <input type="checkbox" name="includeSettings" value="1" checked>
              <span>${escapeHtml(t('admin.portable.includeSettings'))}</span>
            </label>
          </div>
          <div class="admin-field-group">
            <label class="admin-checkbox-label">
              <input type="checkbox" name="includeSources" value="1" checked>
              <span>${escapeHtml(t('admin.portable.includeSources'))}</span>
            </label>
          </div>
          <div class="admin-field-group">
            <label for="portable-restore-pw">${escapeHtml(t('admin.portable.restorePwPlaceholder'))}</label>
            <input type="password" id="portable-restore-pw" autocomplete="off" placeholder="${escapeHtml(t('admin.portable.restorePwPlaceholder'))}">
          </div>
          <div class="admin-actions-row">
            <label for="portable-restore-input" class="button" style="cursor:pointer;">${escapeHtml(t('admin.portable.pick'))}</label>
            <input type="file" id="portable-restore-input" accept=".gz,.enc,application/gzip" style="display:none;">
            <span id="portable-restore-name" class="muted"></span>
            <button type="button" id="portable-restore-check" class="button" disabled>${escapeHtml(t('admin.portable.check'))}</button>
            <button type="button" id="portable-restore-apply" class="button button-primary" disabled>${escapeHtml(t('admin.portable.restore'))}</button>
          </div>
          <div id="portable-restore-result" class="muted" style="margin-top:10px;white-space:pre-line;"></div>
        </form>
      </div>

      `}
      ${setup === 'restore' ? '' : `<div class="admin-card admin-span-full" data-portable-store>
        <div class="admin-card-title">${escapeHtml(t('admin.portable.storedTitle'))}${renderAdminHelpLink('stored-backups')}</div>
        <div class="admin-card-subtitle">${escapeHtml(t('admin.portable.storedHint'))}</div>
        <div class="admin-toolbar">
          <div class="admin-toolbar-group">
            <label class="admin-checkbox-label">
              <input type="checkbox" id="portable-schedule-enabled" ${portable.schedule?.enabled ? 'checked' : ''}>
              <span>${escapeHtml(t('admin.portable.scheduleDaily'))}</span>
            </label>
            <label class="admin-checkbox-label">
              <span>${escapeHtml(t('admin.portable.keep'))}</span>
              <input type="number" id="portable-schedule-keep" class="admin-input-xs" min="1" max="60" value="${Number(portable.schedule?.keep) || 7}">
            </label>
            <button type="button" id="portable-schedule-save" class="button">${escapeHtml(t('admin.save'))}</button>
          </div>
          <div class="admin-toolbar-group">
            <button type="button" id="portable-make-now" class="button button-primary">${escapeHtml(t('admin.portable.makeNow'))}</button>
          </div>
        </div>
        ${portableRows ? `<div class="admin-table-scroll"><table class="admin-table admin-backups-table" style="width:100%;"><thead><tr><th>${escapeHtml(thFile)}</th><th>${escapeHtml(thSize)}</th><th style="text-align:right;">${escapeHtml(thActions)}</th></tr></thead><tbody>${portableRows}</tbody></table></div>` : `${renderEmptyState({ title: t('admin.portable.none'), compact: true })}`}
      </div>

      `}
      ${setup ? '' : `<div class="admin-span-full">
        ${renderCollapsibleAdminCard({
          id: 'legacy-backup',
          helpId: 'legacy-json',
          title: t('admin.update.legacyTitle'),
          subtitle: t('admin.update.legacyHint'),
          body: legacyBody
        })}
      </div>`}
    </div>
  `;
}

export function renderAdminUpdate({ user, stats = {}, indexStatus = {}, operations = {}, csrfToken = '', inDocker = false, portable = { backups: [], schedule: { enabled: true, keep: 7 }, hasPassword: false } }) {
  const backupTabHtml = renderBackupPanel(portable, csrfToken);
  const updatesTabHtml = `
    <div class="admin-layout-2col">
      ${inDocker ? `<div class="admin-card admin-span-full" data-docker-update-notice>${renderAlert('info', t('admin.update.dockerNotice'))}</div>` : ''}
      <div class="admin-card">
        <div class="admin-card-title">${escapeHtml(t('admin.update.checkTitle'))}${renderAdminHelpLink('updates')}</div>
        <div class="admin-card-subtitle">${escapeHtml(t('admin.update.checkSubtitle'))}</div>
        <div class="admin-actions-row">
          <button type="button" id="update-check-btn" class="button button-primary">${escapeHtml(t('admin.update.checkBtn'))}</button>
          <button type="button" id="update-apply-btn" class="button" style="display:none;"></button>
          <span class="muted">${escapeHtml(t('admin.update.currentVersion'))}: v${escapeHtml(String(operations.appVersion || '?'))}</span>
        </div>
        <div id="update-check-status" class="muted" style="margin-top:10px;"></div>
      </div>
      <div class="admin-card">
        <div class="admin-card-title">${escapeHtml(t('admin.update.uploadTitle'))}${renderAdminHelpLink('manual-zip')}</div>
        <div class="admin-card-subtitle">${escapeHtml(t('admin.update.uploadSubtitle'))}</div>
        <div class="admin-actions-row">
          <label for="update-zip-input" class="button" style="cursor:pointer;">${escapeHtml(t('admin.update.pickZip'))}</label>
          <input type="file" id="update-zip-input" accept=".zip" style="display:none;">
          <span id="update-zip-name" class="muted"></span>
          <button type="button" id="update-start-btn" class="button button-primary" disabled>${escapeHtml(t('admin.update.start'))}</button>
        </div>
        <div id="update-progress" style="display:none;margin-top:14px;">
          <div style="background:var(--field-bg);border:1px solid var(--border);border-radius:6px;overflow:hidden;height:6px;margin-bottom:8px;">
            <div id="update-progress-bar" style="height:100%;background:var(--accent);width:0%;transition:width .3s;"></div>
          </div>
          <pre id="update-log" style="max-height:260px;overflow-y:auto;font-size:.82em;line-height:1.5;white-space:pre-wrap;word-break:break-word;padding:10px;background:var(--field-bg);border:1px solid var(--border);border-radius:6px;margin:0;color:var(--text);"></pre>
        </div>
      </div>
    </div>
  `;

  const content = `
    <p class="admin-page-intro">${escapeHtml(t('admin.update.intro'))}</p>
    ${renderAdminTabs('update', [
      { id: 'backup', label: t('admin.update.tabBackup') },
      { id: 'updates', label: t('admin.update.tabUpdates') }
    ])}
    ${renderAdminTabPanel('update', 'backup', backupTabHtml)}
    ${renderAdminTabPanel('update', 'updates', updatesTabHtml)}
  `;
  return pageShell({ title: t('admin.nav.backup'), content, user, stats, indexStatus, breadcrumbs: [{ label: t('admin.nav.backup') }], mode: 'admin', currentPath: '/admin/update', csrfToken });
}
