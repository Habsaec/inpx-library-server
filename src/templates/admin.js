/**
 * Admin template functions.
 */
import {
  escapeHtml, csrfHiddenField, pageShell, renderPagination, renderEmptyState,
  renderEventDetailsHtml, renderAlert,
  t, tp, getLocale, plural, countLabel, formatLocaleInt,
  formatLocaleDateShort, formatLocaleDateTimeShort, formatLanguageLabel,
  formatGenreLabel, renderCoverFallbackImage
} from './shared.js';

function renderCollapsibleAdminCard({ id, title, subtitle = '', body, open = false }) {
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
function renderAdminTabs(group, tabs, ariaLabel = '') {
  return `
    <nav class="admin-tabs" data-admin-tabs="${escapeHtml(group)}" role="tablist"${ariaLabel ? ` aria-label="${escapeHtml(ariaLabel)}"` : ''}>
      ${tabs.map((tab, index) => `<button type="button" role="tab" class="button admin-tab${index === 0 ? ' is-active' : ''}" data-admin-tab="${escapeHtml(tab.id)}" aria-selected="${index === 0 ? 'true' : 'false'}"${tab.title ? ` title="${escapeHtml(tab.title)}"` : ''}>${escapeHtml(tab.label)}</button>`).join('')}
    </nav>`;
}

function renderAdminTabPanel(group, id, body) {
  return `<div class="admin-tab-panel" data-admin-tab-group="${escapeHtml(group)}" data-admin-tab-panel="${escapeHtml(id)}" role="tabpanel">${body}</div>`;
}
import { getGenreGroups, localizeGenreGroupLabel } from '../genre-map.js';
import { config } from '../config.js';
import {
  FORMAT_LABELS,
  getConfiguredDownloadFormats,
  setDisabledDownloadFormats
} from '../download-formats.js';
import { DOWNLOAD_FILENAME_STYLES } from '../download-filename.js';
import { FB2_WEBP_MODES } from '../fb2-webp-images.js';
import { FB2CNG_OPTION_DEFS, isFb2cngOptionSupported, fb2cngOptionValues } from '../fb2cng-options.js';
import {
  TELEGRAM_DEFAULT_PROFILE_DESCRIPTION,
  TELEGRAM_DEFAULT_PROFILE_SHORT,
  TELEGRAM_DEFAULT_WELCOME,
  TELEGRAM_DEFAULT_NEW_BOOKS_ANNOUNCE,
  TELEGRAM_DEFAULT_WELCOME_BUTTONS,
  TELEGRAM_DEFAULT_ANNOUNCE_BUTTONS,
} from '../telegram-bot-defaults.js';
import { buildGlassPanelBackground, adjustLightTextForGlassOpacity, GLASS_WARNING_OPACITY, DEFAULT_GLASS_LIGHT, DEFAULT_GLASS_DARK, MIN_FONT_SIZE_PX, MAX_FONT_SIZE_PX, MIN_HEADING_SCALE, MAX_HEADING_SCALE, MIN_RADIUS_SCALE, MAX_RADIUS_SCALE, THEME_PRESETS } from '../services/theme-engine.js';
import { COVER_TITLE_FONTS, MIN_COVER_TITLE_SIZE, MAX_COVER_TITLE_SIZE, MIN_COVER_TITLE_OFFSET, MAX_COVER_TITLE_OFFSET, MIN_COVER_TITLE_SHADOW, MAX_COVER_TITLE_SHADOW, DEFAULT_COVER_TITLE_SHADOW, MIN_HEADER_HEIGHT, MAX_HEADER_HEIGHT, MIN_MANUSCRIPT_INK, MAX_MANUSCRIPT_INK, DEFAULT_MANUSCRIPT_INK, MIN_MANUSCRIPT_SIZE, MAX_MANUSCRIPT_SIZE, DEFAULT_MANUSCRIPT_SIZE, MAX_MANUSCRIPT_TEXT, DEFAULT_MANUSCRIPT_FONT } from '../services/ui-customization.js';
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
  const cpuSinglePct = Number(operations.cpuSingle);
  const fmtPct = (n) => Number.isFinite(n) ? n.toLocaleString(loc, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : t('common.dash');
  /* Same text as the client poll: «% всей машины · % на ядро» (bar and graph = one core). */
  const cpuStr = `${fmtPct(cpuAllPct)}% · ${fmtPct(cpuSinglePct)}% ${escapeHtml(t('admin.monitor.cpuSingleSuffix'))}`;
  /* «Память приложения»: RSS (Resident Set Size) — то, что показывает ОС в htop.
     Раньше я показывал V8 heap, но это лишь ~5% от реальной памяти процесса —
     SQLite page cache живёт в нативной C++-памяти и в heap не видна. Админу нужна
     цифра, совпадающая с тем, что он видит в системных мониторах. Полоска —
     доля памяти всего хоста: на 4 ГБ NAS 600 МБ даст осязаемые ~15%. */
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
        <span class="admin-chip">${escapeHtml(tp('admin.ram', { mb: operations.memoryMB || t('common.dash') }))}</span>
        <span class="admin-chip">${escapeHtml(tp('admin.db', { mb: dbSizeMB }))}</span>
      </div>

      <div class="admin-card">
        <div class="admin-action-item">
          <div class="admin-action-item-info">
            <strong>${escapeHtml(t('admin.sourcesBlock'))}</strong>
            <span class="muted">${escapeHtml(sourcesLine)}</span>
          </div>
          <div class="admin-actions-row">
            <a href="/admin/sources" class="button">${escapeHtml(t('admin.manage'))}</a>
          </div>
        </div>
        <hr class="admin-divider">
        <div class="admin-action-item">
          <div class="admin-action-item-info">
            <strong>${escapeHtml(t('admin.monitor.title'))}</strong>
            <span class="muted">${escapeHtml(t('admin.monitor.hint'))}</span>
            <div class="monitor-grid">
              <div class="monitor-item monitor-item--graph" data-monitor-key="cpu" title="${escapeHtml(t('admin.monitor.cpuHint'))}">
                <div class="monitor-item-top">
                  <span class="monitor-label">${escapeHtml(t('admin.monitor.cpu'))}</span>
                  <span class="monitor-value" data-operations-field="monitorCpu">${cpuStr}</span>
                </div>
                <div class="monitor-meter"><span data-operations-field="monitorCpuBar" style="width:${Number.isFinite(cpuSinglePct) ? cpuSinglePct : 0}%;background:${monitorBarGradient(Number.isFinite(cpuSinglePct) ? cpuSinglePct : 0)}"></span></div>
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
              </div>
              <div class="monitor-item" data-monitor-key="db" title="${escapeHtml(t('admin.monitor.dbHint'))}">
                <div class="monitor-item-top">
                  <span class="monitor-label">${escapeHtml(t('admin.monitor.dbTile'))}</span>
                  <span class="monitor-value" data-operations-field="monitorDb">${dbStr}</span>
                </div>
                <div class="db-stacked-bar" data-operations-field="monitorDbStack">${dbSegmentsHtml}</div>
                <div class="db-legend" data-operations-field="monitorDbLegend">${dbLegendHtml}</div>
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
        </div>
      </div>

      <div class="admin-card">
        <div class="admin-card-title">${escapeHtml(t('admin.maintenance.title'))}</div>
        ${renderDbMemoryForm({ dbMemory, csrfToken })}
        <div class="admin-action-item">
          <div class="admin-action-item-info">
            <strong>${escapeHtml(t('admin.ftsRebuild'))}</strong>
            <span class="muted">${escapeHtml(t('admin.ftsRebuildHint'))}</span>
          </div>
          <div class="admin-actions-row">
            <button type="button" data-operation-action="fts-rebuild" data-operation-label="${escapeHtml(t('admin.ftsRebuildBtn'))}" ${operations.ftsRebuildRunning || indexStatus.active ? 'disabled' : ''}>${escapeHtml(t('admin.ftsRebuildBtn'))}</button>
          </div>
        </div>
        <div class="admin-action-item">
          <div class="admin-action-item-info">
            <strong>${escapeHtml(t('admin.cache'))}</strong>
            <span class="muted">${escapeHtml(t('admin.cacheHint'))}</span>
            <span class="muted" data-operations-field="cacheCountInline">${countLabel('record', operations.cacheCount)} · ${cacheMB} ${escapeHtml(t('common.unitMB'))}</span>
          </div>
          <div class="admin-actions-row">
            <button type="button" data-operation-action="cache-clear" data-operation-label="${escapeHtml(t('admin.cacheClear'))}">${escapeHtml(t('admin.cacheClear'))}</button>
          </div>
        </div>
        <div class="admin-action-item">
          <div class="admin-action-item-info">
            <strong>${escapeHtml(t('admin.restart'))}</strong>
            <span class="muted">${escapeHtml(t('admin.restartHint'))}</span>
          </div>
          <div class="admin-actions-row">
            <button type="button" data-operation-action="restart" data-operation-label="${escapeHtml(t('admin.restartBtn'))}" class="button-danger">${escapeHtml(t('admin.restartBtn'))}</button>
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
  const { totalMemMb, dbSizeMb, cacheMb, mmapMb, recommended, custom, limits } = dbMemory;
  const isRecommended = cacheMb === recommended.cacheMb && mmapMb === recommended.mmapMb;
  const source = custom ? t('admin.dbMemory.sourceCustom') : t('admin.dbMemory.sourceAuto');
  const row = ({ id, name, label, hint, now, rec, min, max, step }) => `
                <tr>
                  <th scope="row"><label for="${id}">${escapeHtml(label)}</label><span class="db-memory-hint">${escapeHtml(hint)}</span></th>
                  <td class="db-memory-now" data-label="${escapeHtml(t('admin.dbMemory.colNow'))}">${escapeHtml(mb(now))}</td>
                  <td class="db-memory-rec${now === rec ? ' is-match' : ''}" data-label="${escapeHtml(t('admin.dbMemory.colRecommended'))}">${escapeHtml(mb(rec))}</td>
                  <td data-label="${escapeHtml(t('admin.dbMemory.colNew'))}"><span class="db-memory-input"><input id="${id}" type="number" name="${name}" value="${now}" min="${min}" max="${max}" step="${step}"><span class="muted">${escapeHtml(t('common.unitMB'))}</span></span></td>
                </tr>`;
  return `
        <form action="/admin/settings/db-memory" method="post" data-track-dirty>
          ${csrfHiddenField(csrfToken)}
          <div class="admin-action-item admin-action-item--stack">
            <div class="admin-action-item-info">
              <strong>${escapeHtml(t('admin.dbMemory.title'))}</strong>
              <div class="muted">${escapeHtml(t('admin.dbMemory.hint'))}</div>
              <div class="muted">${escapeHtml(tp('admin.dbMemory.context', { ram: mb(totalMemMb), db: mb(dbSizeMb) }))}</div>
              <table class="db-memory-table">
                <thead><tr>
                  <th scope="col"></th>
                  <th scope="col">${escapeHtml(t('admin.dbMemory.colNow'))}<span class="db-memory-hint">${escapeHtml(source)}</span></th>
                  <th scope="col">${escapeHtml(t('admin.dbMemory.colRecommended'))}</th>
                  <th scope="col">${escapeHtml(t('admin.dbMemory.colNew'))}</th>
                </tr></thead>
                <tbody>${row({ id: 'db-cache-mb', name: 'cacheMb', label: t('admin.dbMemory.cacheLabel'), hint: t('admin.dbMemory.cacheHint'), now: cacheMb, rec: recommended.cacheMb, min: limits.cacheMinMb, max: limits.cacheMaxMb, step: 8 })}${row({ id: 'db-mmap-mb', name: 'mmapMb', label: t('admin.dbMemory.mmapLabel'), hint: tp('admin.dbMemory.mmapHint', { max: mb(limits.mmapMaxMb) }), now: mmapMb, rec: recommended.mmapMb, min: limits.mmapMinMb, max: limits.mmapMaxMb, step: 64 })}
                </tbody>
              </table>
              <div class="muted">${escapeHtml(isRecommended ? t('admin.dbMemory.isRecommended') : (custom ? t('admin.dbMemory.notRecommended') : ''))} ${escapeHtml(t('admin.dbMemory.applyNote'))}</div>
            </div>
            <div class="admin-actions-row">
              ${isRecommended ? '' : `<button type="submit" name="action" value="recommended" class="button button-primary">${escapeHtml(t('admin.dbMemory.applyRecommended'))}</button>`}
              <button type="submit" name="action" value="save"${isRecommended ? ' class="button button-primary"' : ''}>${escapeHtml(t('admin.dbMemory.saveCustom'))}</button>
              ${custom ? `<button type="submit" name="action" value="reset">${escapeHtml(t('admin.dbMemory.reset'))}</button>` : ''}
            </div>
          </div>
        </form>
        <hr class="admin-divider">`;
}

export function renderAdminUpdate({ user, stats = {}, indexStatus = {}, operations = {}, csrfToken = '', portable = { backups: [], schedule: { enabled: true, keep: 7 }, hasPassword: false } }) {
  const fmtSize = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} ${t('common.unitMB')}` : `${Math.max(1, Math.round(n / 1024))} KB`);
  const portableRows = (portable.backups || []).map((b) => `
        <tr data-portable-row="${escapeHtml(b.name)}">
          <td>${escapeHtml(b.name.replace(/^inpx-portable-/, '').replace(/\.jsonl\.gz(\.enc)?$/, ''))}${b.encrypted ? ` <span class="muted">· ${escapeHtml(t('admin.portable.encryptedTag'))}</span>` : ''}</td>
          <td class="muted">${escapeHtml(fmtSize(b.size))}</td>
          <td style="text-align:right;white-space:nowrap;">
            <a class="button" href="/api/operations/portable-backups/${encodeURIComponent(b.name)}">${escapeHtml(t('admin.portable.downloadShort'))}</a>
            <button type="button" data-portable-restore-file="${escapeHtml(b.name)}">${escapeHtml(t('admin.portable.restore'))}</button>
            <button type="button" data-portable-delete="${escapeHtml(b.name)}">${escapeHtml(t('admin.portable.delete'))}</button>
          </td>
        </tr>`).join('');
  const content = `
    <p class="admin-page-intro">${escapeHtml(t('admin.update.intro'))}</p>
    <details class="admin-card admin-card-collapsible" data-admin-collapse="portable-backup">
      <summary>
        <div class="admin-card-title">${escapeHtml(t('admin.portable.title'))}</div>
      </summary>
      <div class="admin-card-collapsible-body">
      <div class="admin-card-subtitle">${escapeHtml(t('admin.portable.subtitle'))}</div>
      <div class="admin-field-group" data-portable-password>
        <span class="admin-field-hint">${escapeHtml(t(portable.hasPassword ? 'admin.portable.pwSet' : 'admin.portable.pwNone'))}</span>
        <div class="admin-actions-row">
          <input type="password" id="portable-pw" autocomplete="new-password" placeholder="${escapeHtml(t('admin.portable.pwPlaceholder'))}" style="max-width:280px">
          <button type="button" id="portable-pw-save">${escapeHtml(t(portable.hasPassword ? 'admin.portable.pwChange' : 'admin.portable.pwSave'))}</button>
          ${portable.hasPassword ? `<button type="button" id="portable-pw-clear">${escapeHtml(t('admin.portable.pwClear'))}</button>` : ''}
        </div>
      </div>
      <div class="admin-actions-row">
        <a class="button button-primary" href="/api/operations/portable-backup">${escapeHtml(t('admin.portable.download'))}</a>
      </div>
      <form class="admin-field-group" style="margin-top:16px;" data-portable-restore>
        ${csrfHiddenField(csrfToken)}
        <strong>${escapeHtml(t('admin.portable.restoreTitle'))}</strong>
        <span class="admin-field-hint">${escapeHtml(t('admin.portable.restoreHint'))}</span>
        <label class="admin-checkbox-label" style="text-transform:none;letter-spacing:0;font-weight:400;align-items:flex-start;margin-top:8px;"><input type="checkbox" name="replaceUsers" value="1" style="accent-color:var(--accent);width:16px;height:16px;flex:none;"> <span>${escapeHtml(t('admin.portable.replaceUsers'))}<br><span class="muted">${escapeHtml(t('admin.portable.replaceUsersHint'))}</span></span></label>
        <label class="admin-checkbox-label" style="text-transform:none;letter-spacing:0;font-weight:400;margin-top:6px;"><input type="checkbox" name="includeSettings" value="1" checked style="accent-color:var(--accent);width:16px;height:16px;flex:none;"> <span>${escapeHtml(t('admin.portable.includeSettings'))}</span></label>
        <label class="admin-checkbox-label" style="text-transform:none;letter-spacing:0;font-weight:400;margin-top:6px;"><input type="checkbox" name="includeSources" value="1" checked style="accent-color:var(--accent);width:16px;height:16px;flex:none;"> <span>${escapeHtml(t('admin.portable.includeSources'))}</span></label>
        <input type="password" id="portable-restore-pw" autocomplete="off" placeholder="${escapeHtml(t('admin.portable.restorePwPlaceholder'))}" style="max-width:320px;margin-top:8px;">
        <div class="admin-actions-row">
          <label for="portable-restore-input" class="button" style="cursor:pointer;">${escapeHtml(t('admin.portable.pick'))}</label>
          <input type="file" id="portable-restore-input" accept=".gz,application/gzip" style="display:none;">
          <span id="portable-restore-name" class="muted"></span>
          <button type="button" id="portable-restore-check" disabled>${escapeHtml(t('admin.portable.check'))}</button>
          <button type="button" id="portable-restore-apply" class="button button-primary" disabled>${escapeHtml(t('admin.portable.restore'))}</button>
        </div>
        <div id="portable-restore-result" class="muted" style="margin-top:10px;white-space:pre-line;"></div>
      </form>
      <div class="admin-field-group" style="margin-top:20px;" data-portable-store>
        <strong>${escapeHtml(t('admin.portable.storedTitle'))}</strong>
        <span class="admin-field-hint">${escapeHtml(t('admin.portable.storedHint'))}</span>
        <div class="admin-actions-row">
          <label class="admin-checkbox-label" style="text-transform:none;letter-spacing:0;font-weight:400;"><input type="checkbox" id="portable-schedule-enabled" style="accent-color:var(--accent);width:16px;height:16px;flex:none;" ${portable.schedule?.enabled ? 'checked' : ''}> <span>${escapeHtml(t('admin.portable.scheduleDaily'))}</span></label>
          <label class="admin-checkbox-label" style="text-transform:none;letter-spacing:0;font-weight:400;">${escapeHtml(t('admin.portable.keep'))} <input type="number" id="portable-schedule-keep" min="1" max="60" value="${Number(portable.schedule?.keep) || 7}" style="width:70px"></label>
          <button type="button" id="portable-schedule-save">${escapeHtml(t('admin.save'))}</button>
          <button type="button" id="portable-make-now" class="button button-primary">${escapeHtml(t('admin.portable.makeNow'))}</button>
        </div>
        ${portableRows ? `<div class="admin-table-scroll"><table class="admin-table" style="margin-top:10px;width:100%;"><tbody>${portableRows}</tbody></table></div>` : `${renderEmptyState({ title: t('admin.portable.none'), compact: true })}`}
      </div>
      </div>
    </details>
    <details class="admin-card">
      <summary class="admin-card-title" style="cursor:pointer;">${escapeHtml(t('admin.update.legacyTitle'))}</summary>
      <div class="admin-card-subtitle">${escapeHtml(t('admin.update.legacyHint'))}</div>
      <div class="admin-actions-row">
        <a class="button" href="/api/operations/users-export">${escapeHtml(t('admin.update.exportUsers'))}</a>
        <a class="button" href="/api/operations/settings-export?download=1">${escapeHtml(t('admin.update.exportJson'))}</a>
      </div>
      <form class="admin-field-group" style="margin-top:16px;" method="post" action="/api/operations/users-import" enctype="multipart/form-data" data-users-import>
        ${csrfHiddenField(csrfToken)}
        <span class="admin-field-hint">${escapeHtml(t('admin.update.importUsersHint'))}</span>
        <div class="admin-actions-row">
          <label for="users-import-input" class="button" style="cursor:pointer;">${escapeHtml(t('admin.update.importUsersPick'))}</label>
          <input type="file" id="users-import-input" name="usersJson" accept="application/json,.json" style="display:none;">
          <span id="users-import-name" class="muted"></span>
          <button type="submit" id="users-import-btn" disabled>${escapeHtml(t('admin.update.importUsers'))}</button>
        </div>
      </form>
    </details>
    <div class="admin-card">
      <div class="admin-card-title">${escapeHtml(t('admin.update.checkTitle'))}</div>
      <div class="admin-card-subtitle">${escapeHtml(t('admin.update.checkSubtitle'))}</div>
      <div class="admin-inline-row" style="flex-wrap:wrap;">
        <button type="button" id="update-check-btn">${escapeHtml(t('admin.update.checkBtn'))}</button>
        <button type="button" id="update-apply-btn" style="display:none;"></button>
        <span class="muted">${escapeHtml(t('admin.update.currentVersion'))}: v${escapeHtml(String(operations.appVersion || '?'))}</span>
      </div>
      <div id="update-check-status" class="muted" style="margin-top:10px;"></div>
    </div>
    <div class="admin-card">
      <div class="admin-card-title">${escapeHtml(t('admin.update.uploadTitle'))}</div>
      <div class="admin-card-subtitle">${escapeHtml(t('admin.update.uploadSubtitle'))}</div>
      <div class="admin-inline-row" style="flex-wrap:wrap;">
        <label for="update-zip-input" class="button" style="cursor:pointer;">${escapeHtml(t('admin.update.pickZip'))}</label>
        <input type="file" id="update-zip-input" accept=".zip" style="display:none;">
        <span id="update-zip-name" class="muted"></span>
        <button type="button" id="update-start-btn" disabled>${escapeHtml(t('admin.update.start'))}</button>
      </div>
      <div id="update-progress" style="display:none;margin-top:14px;">
        <div style="background:var(--field-bg);border:1px solid var(--border);border-radius:6px;overflow:hidden;height:6px;margin-bottom:8px;">
          <div id="update-progress-bar" style="height:100%;background:var(--accent);width:0%;transition:width .3s;"></div>
        </div>
        <pre id="update-log" style="max-height:260px;overflow-y:auto;font-size:.82em;line-height:1.5;white-space:pre-wrap;word-break:break-word;padding:10px;background:var(--field-bg);border:1px solid var(--border);border-radius:6px;margin:0;color:var(--text);"></pre>
      </div>
    </div>
  `;
  return pageShell({ title: t('admin.nav.backup'), content, user, stats, indexStatus, breadcrumbs: [{ label: t('admin.nav.backup') }], mode: 'admin', currentPath: '/admin/update', csrfToken });
}

export function renderAdminUsers({ user, stats, indexStatus, users = [], flash = '', fieldError = '', errorField = '', adminCount = 0, registrationEnabled = false, registrationInviteToken = '', registrationInviteUrl = '', recaptchaSiteKey = '', recaptchaSecretKey = '', allowAnonymousBrowse = false, allowAnonymousDownload = false, allowAnonymousOpds = false, passwordResetEnabled = false, publicBaseUrl = '', oidc = null, csrfToken = '' }) {
  const admins = users.filter((account) => account.role === 'admin');
  const regularUsers = users.filter((account) => account.role !== 'admin');
  const fmtDate = (d) => formatLocaleDateShort(d);
  const isSelf = (account) => account.username === user?.username;
  const accountFlagOn = (value) => Number(value ?? 1) !== 0;
  const accountAutocompleteSection = (account) => `section-admin-${String(account.username).replace(/[^a-zA-Z0-9_-]/g, '_')}`;
  const userField = (base, account) => `${base}__${String(account.username).replace(/[^\w.-]/g, '_')}`;
  const userInputId = (base, account) => `user-${String(account.username).replace(/[^a-zA-Z0-9_-]/g, '_')}-${base}`;
  /** Inline error under the input whose exact form name is given. */
  const fieldErrorFor = (name) => (errorField === name && fieldError
    ? `<span class="admin-field-error" role="alert">${escapeHtml(fieldError)}</span>`
    : '');
  const invalidAttr = (name) => (errorField === name ? ' aria-invalid="true"' : '');
  const renderUserRows = (items = []) => items.map((account) => `
    <details class="admin-user-row ${account.blocked ? 'admin-user-row-blocked' : ''}">
      <summary class="admin-user-row-summary">
        <strong>${escapeHtml(account.username)}</strong>
        <span class="role-badge role-badge-${escapeHtml(account.role)}">${escapeHtml(account.role)}</span>
        ${account.blocked ? `<span class="badge-blocked">${escapeHtml(t('admin.users.blocked'))}</span>` : ''}
        ${account.telegramId ? `<span class="muted">TG ${escapeHtml(account.telegramId)}</span>` : ''}
        ${account.email ? `<span class="muted">${escapeHtml(account.email)}</span>` : ''}
        ${account.ereaderEmail ? `<span class="muted">${escapeHtml(account.ereaderEmail)}</span>` : ''}
        ${!accountFlagOn(account.telegramBotAllowed) ? `<span class="badge-blocked">${escapeHtml(t('admin.users.telegramDenied'))}</span>` : ''}
        ${!accountFlagOn(account.ereaderEmailAllowed) ? `<span class="badge-blocked">${escapeHtml(t('admin.users.emailDenied'))}</span>` : ''}
        ${isSelf(account) ? `<span class="badge-self">${escapeHtml(t('admin.users.self'))}</span>` : ''}
        <span class="muted admin-user-row-date">${escapeHtml(t('admin.users.created'))} ${escapeHtml(fmtDate(account.createdAt))}</span>
      </summary>
      <div class="admin-user-row-body">
        <form class="user-admin-form" action="/admin/users/update" method="post" autocomplete="off">
          ${csrfHiddenField(csrfToken)}
          <input type="hidden" name="accountUsername" value="${escapeHtml(account.username)}" autocomplete="${escapeHtml(accountAutocompleteSection(account))} username">
          <input type="hidden" name="${escapeHtml(userField('accountFieldsReady', account))}" value="0" data-admin-fields-ready>
          <div class="admin-form-grid">
            <div class="admin-field-group">
              <label for="${escapeHtml(userInputId('role', account))}">${escapeHtml(t('admin.users.role'))}</label>
              <select id="${escapeHtml(userInputId('role', account))}" name="role">
                <option value="user" ${account.role === 'user' ? 'selected' : ''}>user</option>
                <option value="admin" ${account.role === 'admin' ? 'selected' : ''}>admin</option>
              </select>
            </div>
            <div class="admin-field-group">
              <label for="${escapeHtml(userInputId('newPassword', account))}">${escapeHtml(t('admin.users.newPassword'))}</label>
              <input id="${escapeHtml(userInputId('newPassword', account))}" type="password" name="${escapeHtml(userField('newPassword', account))}" placeholder="${escapeHtml(t('admin.users.noChangePassword'))}" autocomplete="${escapeHtml(accountAutocompleteSection(account))} new-password" data-admin-no-autofill${invalidAttr(userField('newPassword', account))}>
              ${fieldErrorFor(userField('newPassword', account))}
            </div>
            <div class="admin-field-group">
              <label for="${escapeHtml(userInputId('accountTelegramId', account))}">${escapeHtml(t('admin.users.telegramId'))}</label>
              <input id="${escapeHtml(userInputId('accountTelegramId', account))}" type="text" name="${escapeHtml(userField('accountTelegramId', account))}" value="" placeholder="123456789" inputmode="numeric" pattern="\\d*" autocomplete="${escapeHtml(accountAutocompleteSection(account))} off" data-lpignore="true" data-1p-ignore="true" data-admin-no-autofill data-initial-telegram-id="${escapeHtml(account.telegramId || '')}"${invalidAttr(userField('accountTelegramId', account))}>
              <span class="admin-field-hint">${escapeHtml(t('admin.users.telegramIdHint'))}</span>
              ${fieldErrorFor(userField('accountTelegramId', account))}
            </div>
            <div class="admin-field-group">
              <label for="${escapeHtml(userInputId('accountEmail', account))}">${escapeHtml(t('admin.users.accountEmail'))}</label>
              <input id="${escapeHtml(userInputId('accountEmail', account))}" type="email" name="${escapeHtml(userField('accountEmail', account))}" value="" placeholder="name@example.com" autocomplete="${escapeHtml(accountAutocompleteSection(account))} off" data-lpignore="true" data-1p-ignore="true" data-admin-no-autofill data-initial-account-email="${escapeHtml(account.email || '')}"${invalidAttr(userField('accountEmail', account))}>
              <span class="admin-field-hint">${escapeHtml(t('admin.users.accountEmailHint'))}</span>
              ${fieldErrorFor(userField('accountEmail', account))}
            </div>
            <div class="admin-field-group">
              <label for="${escapeHtml(userInputId('accountEreaderEmail', account))}">${escapeHtml(t('admin.users.ereaderEmail'))}</label>
              <input id="${escapeHtml(userInputId('accountEreaderEmail', account))}" type="email" name="${escapeHtml(userField('accountEreaderEmail', account))}" value="" placeholder="kindle@kindle.com" autocomplete="${escapeHtml(accountAutocompleteSection(account))} off" data-lpignore="true" data-1p-ignore="true" data-admin-no-autofill data-initial-ereader-email="${escapeHtml(account.ereaderEmail || '')}"${invalidAttr(userField('accountEreaderEmail', account))}>
              <span class="admin-field-hint">${escapeHtml(t('admin.users.ereaderEmailHint'))}</span>
              ${fieldErrorFor(userField('accountEreaderEmail', account))}
            </div>
            <div class="admin-field-group" style="flex-direction:row;align-items:center;gap:10px;">
              <label class="admin-checkbox-label" style="text-transform:none;letter-spacing:0;">
                <input type="checkbox" name="telegramBotAllowed" value="1" ${accountFlagOn(account.telegramBotAllowed) ? 'checked' : ''} autocomplete="off" style="accent-color:var(--accent);width:16px;height:16px;">
                ${escapeHtml(t('admin.users.telegramBotAllowed'))}
              </label>
            </div>
            <div class="admin-field-group" style="flex-direction:row;align-items:center;gap:10px;">
              <label class="admin-checkbox-label" style="text-transform:none;letter-spacing:0;">
                <input type="checkbox" name="ereaderEmailAllowed" value="1" ${accountFlagOn(account.ereaderEmailAllowed) ? 'checked' : ''} autocomplete="off" style="accent-color:var(--accent);width:16px;height:16px;">
                ${escapeHtml(t('admin.users.ereaderEmailAllowed'))}
              </label>
            </div>
          </div>
          <div class="admin-actions-row">
            <button type="submit" class="button button-primary">${escapeHtml(t('admin.save'))}</button>
          </div>
        </form>
        ${!isSelf(account) ? `
          <hr class="admin-divider">
          <div class="admin-inline-row">
            <form action="/admin/users/block" method="post" class="admin-inline-form">
              ${csrfHiddenField(csrfToken)}
              <input type="hidden" name="accountUsername" value="${escapeHtml(account.username)}" autocomplete="off">
              <input type="hidden" name="action" value="${account.blocked ? 'unblock' : 'block'}">
              <button type="submit" class="${account.blocked ? '' : 'button-danger'}">${account.blocked ? escapeHtml(t('admin.users.unblock')) : escapeHtml(t('admin.users.block'))}</button>
            </form>
            <form action="/admin/users/delete" method="post" class="admin-inline-form" data-confirm="${escapeHtml(tp('admin.users.deleteConfirm', { name: account.username }))}" data-confirm-danger>
              ${csrfHiddenField(csrfToken)}
              <input type="hidden" name="accountUsername" value="${escapeHtml(account.username)}" autocomplete="off">
              <button type="submit" class="button-danger">${escapeHtml(t('admin.users.deleteUser'))}</button>
            </form>
          </div>
        ` : ''}
      </div>
    </details>
  `).join('');
  const content = `
    ${flash ? renderAlert('success', flash) : ''}
    <p class="admin-page-intro">${escapeHtml(t('admin.users.intro'))}</p>

    ${renderAdminTabs('users', [
      { id: 'users', label: t('admin.users.tabUsers') },
      { id: 'access', label: t('admin.users.tabAccess') },
      { id: 'sso', label: t('admin.users.tabSso') }
    ])}

    ${renderAdminTabPanel('users', 'users', `
    <div class="admin-card">
      <div class="admin-inline-row" style="align-items:baseline;margin-bottom:10px;">
        <span class="admin-section-label" style="font-size:14px;margin-bottom:0;text-transform:none;letter-spacing:0;">${escapeHtml(t('admin.users.usersTitle'))}</span>
        <span class="muted" style="font-size:12px;">${escapeHtml(tp('admin.users.total', { users: countLabel('user', users.length), admins: countLabel('admin', adminCount) }))}</span>
      </div>
      ${admins.length ? `
        <div class="admin-section-label">${escapeHtml(tp('admin.users.adminsGroup', { n: admins.length }))}</div>
        <div class="table-list admin-users-list" style="margin-bottom:16px;">
          ${renderUserRows(admins)}
        </div>
      ` : ''}
      ${regularUsers.length ? `
        <div class="admin-section-label">${escapeHtml(tp('admin.users.usersGroup', { n: regularUsers.length }))}</div>
        <div class="table-list admin-users-list">
          ${renderUserRows(regularUsers)}
        </div>
      ` : renderEmptyState({ title: t('admin.users.emptyTitle'), text: t('admin.users.emptyText') })}
    </div>

    <div class="admin-card">
      <div class="admin-card-title">${escapeHtml(t('admin.users.newUser'))}</div>
      <form action="/admin/users/create" method="post">
        ${csrfHiddenField(csrfToken)}
        <div class="admin-form-grid admin-form-grid--3">
          <div class="admin-field-group">
            <label for="new-username">${escapeHtml(t('login.username'))}</label>
            <input id="new-username" name="username" autocomplete="off"${invalidAttr('username')}>
            ${fieldErrorFor('username')}
          </div>
          <div class="admin-field-group">
            <label for="new-password">${escapeHtml(t('login.password'))}</label>
            <input id="new-password" type="password" name="password" autocomplete="new-password"${invalidAttr('password')}>
            ${fieldErrorFor('password')}
          </div>
          <div class="admin-field-group">
            <label for="new-role">${escapeHtml(t('admin.users.role'))}</label>
            <select id="new-role" name="role">
              <option value="user">user</option>
              <option value="admin">admin</option>
            </select>
          </div>
        </div>
        <div class="admin-actions-row">
          <button type="submit" class="button button-primary">${escapeHtml(t('admin.users.create'))}</button>
        </div>
      </form>
    </div>
    `)}

    ${renderAdminTabPanel('users', 'sso', `
    <div class="admin-card admin-card--form">
      <div class="admin-card-title">${escapeHtml(t('admin.oidc.title'))}</div>
      <div class="admin-card-subtitle">${escapeHtml(t('admin.oidc.subtitle'))}</div>
      <form method="POST" action="/admin/settings/oidc" data-track-dirty>
        ${csrfHiddenField(csrfToken)}
        <div class="admin-field-group" style="flex-direction:row;align-items:center;gap:10px;">
          <label class="admin-checkbox-label" style="text-transform:none;letter-spacing:0;">
            <input type="hidden" name="enabled" value="0">
            <input type="checkbox" name="enabled" value="1" ${oidc?.enabled ? 'checked' : ''} style="accent-color:var(--accent);width:16px;height:16px;">
            ${escapeHtml(t('admin.oidc.enabled'))}
          </label>
        </div>
        <div class="admin-form-grid admin-form-grid--align-start">
          <div class="admin-field-group">
            <label for="admin-issuer">${escapeHtml(t('admin.oidc.issuer'))}</label>
            <input id="admin-issuer" type="url" name="issuer" value="${escapeHtml(oidc?.issuer || '')}" placeholder="https://auth.example.com/application/o/inpx/" autocomplete="off">
            <span class="admin-field-hint">${escapeHtml(t('admin.oidc.issuerHint'))}</span>
          </div>
          <div class="admin-field-group">
            <label for="admin-clientId">${escapeHtml(t('admin.oidc.clientId'))}</label>
            <input id="admin-clientId" type="text" name="clientId" value="${escapeHtml(oidc?.clientId || '')}" autocomplete="off">
          </div>
          <div class="admin-field-group">
            <label for="admin-clientSecret">${escapeHtml(t('admin.oidc.clientSecret'))}</label>
            <input id="admin-clientSecret" type="password" name="clientSecret" value="" placeholder="${oidc?.clientSecret ? '••••••••' : ''}" autocomplete="new-password">
            <span class="admin-field-hint">${escapeHtml(t('admin.oidc.clientSecretHint'))}</span>
          </div>
          <div class="admin-field-group">
            <label for="admin-redirectUri">${escapeHtml(t('admin.oidc.redirectUri'))}</label>
            <input id="admin-redirectUri" type="url" name="redirectUri" value="${escapeHtml(oidc?.redirectUri || '')}" placeholder="${escapeHtml((publicBaseUrl || 'https://books.example.com').replace(/\/+$/, '') + '/auth/oidc/callback')}" autocomplete="off">
            <span class="admin-field-hint">${escapeHtml(t('admin.oidc.redirectUriHint'))}</span>
          </div>
          <div class="admin-field-group">
            <label for="admin-scopes">${escapeHtml(t('admin.oidc.scopes'))}</label>
            <input id="admin-scopes" type="text" name="scopes" value="${escapeHtml(oidc?.scopes || 'openid profile email')}" autocomplete="off">
          </div>
          <div class="admin-field-group">
            <label for="admin-usernameClaim">${escapeHtml(t('admin.oidc.usernameClaim'))}</label>
            <input id="admin-usernameClaim" type="text" name="usernameClaim" value="${escapeHtml(oidc?.usernameClaim || '')}" placeholder="preferred_username" autocomplete="off">
            <span class="admin-field-hint">${escapeHtml(t('admin.oidc.usernameClaimHint'))}</span>
          </div>
          <div class="admin-field-group">
            <label for="admin-adminClaim">${escapeHtml(t('admin.oidc.adminClaim'))}</label>
            <input id="admin-adminClaim" type="text" name="adminClaim" value="${escapeHtml(oidc?.adminClaim || '')}" placeholder="groups" autocomplete="off">
            <span class="admin-field-hint">${escapeHtml(t('admin.oidc.adminClaimHint'))}</span>
          </div>
          <div class="admin-field-group">
            <label for="admin-adminValue">${escapeHtml(t('admin.oidc.adminValue'))}</label>
            <input id="admin-adminValue" type="text" name="adminValue" value="${escapeHtml(oidc?.adminValue || '')}" placeholder="inpx-admins" autocomplete="off">
          </div>
        </div>
        <div class="admin-field-group" style="flex-direction:row;align-items:center;gap:10px;margin-top:8px;">
          <label class="admin-checkbox-label" style="text-transform:none;letter-spacing:0;">
            <input type="hidden" name="blockLocalRegister" value="0">
            <input type="checkbox" name="blockLocalRegister" value="1" ${oidc?.blockLocalRegister ? 'checked' : ''} style="accent-color:var(--accent);width:16px;height:16px;">
            ${escapeHtml(t('admin.oidc.blockLocalRegister'))}
          </label>
        </div>
        <div class="admin-field-group" style="flex-direction:row;align-items:center;gap:10px;">
          <label class="admin-checkbox-label" style="text-transform:none;letter-spacing:0;">
            <input type="hidden" name="requireEmailVerified" value="0">
            <input type="checkbox" name="requireEmailVerified" value="1" ${oidc?.requireEmailVerified !== false ? 'checked' : ''} style="accent-color:var(--accent);width:16px;height:16px;">
            ${escapeHtml(t('admin.oidc.requireEmailVerified'))}
          </label>
        </div>
        <div class="admin-actions-row">
          <button type="submit" class="button button-primary">${escapeHtml(t('admin.save'))}</button>
        </div>
      </form>
    </div>
    `)}

    ${renderAdminTabPanel('users', 'access', `
    <div class="admin-card">
      <form method="post" action="/admin/settings/anonymous-access" class="admin-action-item admin-action-item--stack" data-track-dirty>
        ${csrfHiddenField(csrfToken)}
        <div class="admin-action-item-info">
          <strong>${escapeHtml(t('admin.users.anonymous'))}</strong>
          <span class="muted">${escapeHtml(t('admin.users.anonymousHint'))}</span>
          <div class="admin-inline-row" style="gap:12px;margin-top:8px;">
            <label class="admin-checkbox-label">
              <input type="hidden" name="allow_anonymous_browse" value="0">
              <input type="checkbox" name="allow_anonymous_browse" value="1" ${allowAnonymousBrowse ? 'checked' : ''}>
              ${escapeHtml(t('admin.users.catalog'))}
            </label>
            <label class="admin-checkbox-label">
              <input type="hidden" name="allow_anonymous_download" value="0">
              <input type="checkbox" name="allow_anonymous_download" value="1" ${allowAnonymousDownload ? 'checked' : ''}>
              ${escapeHtml(t('admin.users.download'))}
            </label>
            <label class="admin-checkbox-label">
              <input type="hidden" name="allow_anonymous_opds" value="0">
              <input type="checkbox" name="allow_anonymous_opds" value="1" ${allowAnonymousOpds ? 'checked' : ''}>
              ${escapeHtml(t('admin.users.opds'))}
            </label>
          </div>
        </div>
        <div class="admin-actions-row">
          <button type="submit" class="button button-primary">${escapeHtml(t('admin.save'))}</button>
        </div>
      </form>
      <div class="admin-action-item">
        <div class="admin-action-item-info">
          <strong>${escapeHtml(t('admin.users.registration'))}</strong>
          <span class="muted">${escapeHtml(t('admin.users.registrationHint'))}</span>
        </div>
        <div class="admin-actions-row">
          <form method="post" action="/admin/settings/registration" class="admin-inline-form">
            ${csrfHiddenField(csrfToken)}
            <input type="hidden" name="enabled" value="${registrationEnabled ? '0' : '1'}">
            <button type="submit" class="${registrationEnabled ? 'button-danger' : ''}">${registrationEnabled ? escapeHtml(t('admin.users.disable')) : escapeHtml(t('admin.users.enable'))}</button>
          </form>
        </div>
      </div>
      <form id="registration-invite-form" method="post" action="/admin/settings/registration-invite" class="admin-action-item" style="flex-wrap:wrap;align-items:flex-end;" data-ajax>
        ${csrfHiddenField(csrfToken)}
        <div class="admin-action-item-info" style="flex:1 1 100%;">
          <strong>${escapeHtml(t('admin.users.inviteToken'))}</strong>
          <span class="muted">${escapeHtml(t('admin.users.inviteTokenHint'))}</span>
        </div>
        <div class="admin-field-group" style="flex:1;min-width:220px;margin:0;">
          <input id="registration-invite-token" name="token" value="${escapeHtml(registrationInviteToken)}" autocomplete="off" spellcheck="false" maxlength="128">
        </div>
        <div class="admin-actions-row">
          <button type="submit" name="inviteAction" value="generate">${escapeHtml(t('admin.users.inviteGenerate'))}</button>
          <button type="submit" class="button button-primary" name="inviteAction" value="save">${escapeHtml(t('admin.save'))}</button>
        </div>
        <div id="registration-invite-link-wrap" class="admin-field-group" style="flex:1 1 100%;margin:8px 0 0;${registrationInviteUrl ? '' : 'display:none;'}">
          <label for="registration-invite-url">${escapeHtml(t('admin.users.inviteLink'))}</label>
          <div class="admin-inline-row" style="gap:8px;width:100%;">
            <input id="registration-invite-url" type="url" readonly value="${escapeHtml(registrationInviteUrl)}" autocomplete="off" style="flex:1;min-width:0;">
            <button type="button" data-copy-invite data-copy-text="${escapeHtml(registrationInviteUrl)}" data-copy-done="${escapeHtml(t('admin.users.inviteCopied'))}">${escapeHtml(t('admin.users.inviteCopy'))}</button>
          </div>
        </div>
      </form>
      <div class="admin-action-item">
        <div class="admin-action-item-info">
          <strong>${escapeHtml(t('admin.users.recaptcha'))}</strong>
          <span class="muted">${escapeHtml(t('admin.users.recaptchaHint'))} <a href="https://www.google.com/recaptcha/admin" target="_blank" rel="noopener noreferrer" style="color:var(--accent)">google.com/recaptcha/admin</a></span>
        </div>
      </div>
      <details class="admin-recaptcha-disclosure">
        <summary class="admin-recaptcha-disclosure-summary">${escapeHtml(t('admin.users.keys'))}</summary>
        <div class="admin-recaptcha-disclosure-body">
          <form method="post" action="/admin/settings/recaptcha" data-track-dirty>
            ${csrfHiddenField(csrfToken)}
            <div class="admin-form-grid admin-form-grid--align-start">
              <div class="admin-field-group">
                <label for="admin-siteKey">Site Key</label>
                <input id="admin-siteKey" name="siteKey" value="${escapeHtml(recaptchaSiteKey)}" placeholder="6Le..." autocomplete="off">
              </div>
              <div class="admin-field-group">
                <label for="admin-secretKey">Secret Key</label>
                <input id="admin-secretKey" name="secretKey" value="" placeholder="${recaptchaSecretKey ? '••••••••' + escapeHtml(recaptchaSecretKey.slice(-4)) : '6Le...'}" autocomplete="off">
              </div>
            </div>
            <div class="admin-actions-row">
              <button type="submit" class="button button-primary">${escapeHtml(t('admin.save'))}</button>
            </div>
          </form>
        </div>
      </details>
    </div>
    `)}
  `;
  return pageShell({ title: t('admin.nav.users'), content, user, stats, indexStatus, breadcrumbs: [{ label: t('admin.nav.users') }], mode: 'admin', currentPath: '/admin/users', csrfToken });
}


export function renderAdminEvents({ user, stats, indexStatus, events = [], total = 0, categories = [], filters = {}, retainCount = 200, maxCount = 1000, flash = '', csrfToken = '' }) {
  const currentLevel = String(filters.level || '');
  const currentCategory = String(filters.category || '');
  const currentPreset = String(filters.preset || '');
  const presetItems = [
    { value: 'errors', label: t('admin.events.presetErrors') },
    { value: 'operations', label: t('admin.events.presetOps') },
    { value: 'auth', label: t('admin.events.presetAuth') }
  ];
  const levelBadge = (level) => {
    const cls = level === 'error' ? 'event-level-error' : level === 'warn' ? 'event-level-warn' : 'event-level-info';
    return `<span class="event-level-badge ${cls}">${escapeHtml(String(level || '').toUpperCase())}</span>`;
  };
  const eventsRows = events.length
    ? events.map((event) => `
          <div class="admin-events-row table-row ${event.level === 'error' ? 'event-error' : ''} ${event.id === events[0]?.id ? 'event-fresh' : ''}">
            <div>
              ${levelBadge(event.level)}
              <span class="admin-event-category">${escapeHtml(event.category)}</span>
              <span class="admin-events-message">${escapeHtml(event.message)}</span>
              <div class="admin-event-meta">
                <span class="muted">${escapeHtml(formatLocaleDateTimeShort(event.createdAt))}</span>
                ${event.details ? `<span class="muted">${renderEventDetailsHtml(event.details)}</span>` : ''}
              </div>
            </div>
          </div>`).join('')
    : `${renderEmptyState({ title: t('admin.events.empty'), compact: true })}`;
  const content = `
    ${flash ? renderAlert('success', flash) : ''}
    <p class="admin-page-intro">${escapeHtml(t('admin.events.intro'))}</p>

    <div class="admin-card" data-admin-events-page>
      <div class="admin-events-bar">
        <div class="admin-events-presets">
          ${presetItems.map((preset) => `<a class="button ${currentPreset === preset.value ? 'is-active' : ''}" href="/admin/events?preset=${encodeURIComponent(preset.value)}">${preset.label}</a>`).join('')}
          ${currentPreset ? `<a class="button" href="/admin/events">${escapeHtml(t('admin.events.all'))}</a>` : ''}
        </div>
        <form action="/admin/events" method="get" style="display:contents;">
          ${currentPreset ? `<input type="hidden" name="preset" value="${escapeHtml(currentPreset)}">` : ''}
          <select name="level" onchange="this.form.submit()">
            <option value="">${escapeHtml(t('admin.events.levelAll'))}</option>
            <option value="info" ${currentLevel === 'info' ? 'selected' : ''}>INFO</option>
            <option value="warn" ${currentLevel === 'warn' ? 'selected' : ''}>WARN</option>
            <option value="error" ${currentLevel === 'error' ? 'selected' : ''}>ERROR</option>
          </select>
          <select name="category" onchange="this.form.submit()">
            <option value="">${escapeHtml(t('admin.events.categoryAll'))}</option>
            ${categories.map((category) => `<option value="${escapeHtml(category)}" ${currentCategory === category ? 'selected' : ''}>${escapeHtml(category)}</option>`).join('')}
          </select>
          ${(currentLevel || currentCategory || currentPreset) ? `<a class="button" href="/admin/events">${escapeHtml(t('admin.events.reset'))}</a>` : ''}
        </form>
        <span class="admin-events-bar-spacer"></span>
        <div class="admin-events-actions">
          <span class="muted admin-compact-btn" style="align-self:center;" data-admin-events-total>${countLabel('record', total)}</span>
          <a class="button" href="/admin/live-logs" target="_blank" rel="noopener noreferrer" title="${escapeHtml(t('admin.nav.liveLogs') + ' ' + t('common.newTab'))}" aria-label="${escapeHtml(t('admin.nav.liveLogs') + ' ' + t('common.newTab'))}">${escapeHtml(t('admin.nav.liveLogs'))}</a>
          <button type="button" data-operation-action="events-retain" data-retain-count="${retainCount}" data-operation-label="${escapeHtml(tp('admin.events.retain', { n: retainCount }))}">${escapeHtml(tp('admin.events.retain', { n: retainCount }))}</button>
          <form action="/admin/events/clear" method="post" class="admin-events-clear-form" data-confirm="${escapeHtml(t('admin.events.clearConfirm'))}" data-confirm-danger>
            ${csrfHiddenField(csrfToken)}
            <button type="submit" class="button-danger">${escapeHtml(t('admin.events.clear'))}</button>
          </form>
        </div>
      </div>

      <div class="admin-events-scroll" data-events-list>${eventsRows}</div>
    </div>
  `;
  return pageShell({ title: t('admin.events.title'), content, user, stats, indexStatus, breadcrumbs: [{ label: t('admin.events.title') }], mode: 'admin', currentPath: '/admin/events', csrfToken });
}


export function renderAdminContent({
  user,
  stats,
  indexStatus,
  languages = [],
  excludedLangSet = new Set(),
  genres = [],
  excludedGenreSet = new Set(),
  showDeletedBooks = false,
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
        <div style="display:flex;align-items:center;gap:10px;padding:10px 14px;cursor:pointer;background:var(--surface)" onclick="var p=this.parentElement;p.dataset.open=p.dataset.open==='1'?'':'1'">
          <input type="checkbox" style="flex:none;width:auto" class="genre-group-toggle" data-group="${gid}" aria-label="${escapeHtml(t('admin.content.toggleAll'))}" ${allChecked ? 'checked' : ''} ${!allChecked && !noneChecked ? 'data-indeterminate="1"' : ''} onclick="event.stopPropagation()">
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
        <div style="display:flex;align-items:center;gap:10px;padding:10px 14px;cursor:pointer;background:var(--surface)" onclick="var p=this.parentElement;p.dataset.open=p.dataset.open==='1'?'':'1'">
          <input type="checkbox" style="flex:none;width:auto" class="genre-group-toggle" data-group="${gid}" aria-label="${escapeHtml(t('admin.content.toggleAll'))}" ${allChecked ? 'checked' : ''} ${!allChecked && !noneChecked ? 'data-indeterminate="1"' : ''} onclick="event.stopPropagation()">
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
          <div style="display:flex;align-items:center;gap:10px;padding:10px 14px;cursor:pointer;background:var(--surface)" onclick="var p=this.parentElement;p.dataset.open=p.dataset.open==='1'?'':'1'">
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
          <div style="display:flex;align-items:center;gap:10px;padding:10px 14px;cursor:pointer;background:var(--surface)" onclick="var p=this.parentElement;p.dataset.open=p.dataset.open==='1'?'':'1'">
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
    <script>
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

export function renderAdminSources({ user, stats, indexStatus, sources = [], flash = '', csrfToken = '', scanIntervalHours = 0, scanSchedule = null, scanScheduleNextRunAt = null, scanScheduleLog = [], folderWatch = null, coverWidth = 220, coverHeight = 320, coverQuality = 86 }) {
  const typeBadge = (stype) => stype === 'inpx'
    ? '<span class="admin-chip admin-compact-btn">INPX</span>'
    : `<span class="admin-chip admin-compact-btn">${escapeHtml(t(stype === 'calibre' ? 'admin.sources.typeCalibre' : 'admin.sources.typeFolder'))}</span>`;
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

export function renderAdminSmtp({ user, stats, indexStatus, smtp = {}, passwordResetEnabled = false, publicBaseUrl = '', flash = '', csrfToken = '' }) {
  const content = `
    ${flash ? renderAlert('success', flash) : ''}
    <p class="admin-page-intro">${escapeHtml(t('admin.smtp.intro'))}</p>
    <div class="admin-card admin-card--form">
      <div class="admin-card-title">${escapeHtml(t('admin.smtp.cardTitle'))}</div>
      <div class="admin-card-subtitle">${escapeHtml(t('admin.smtp.cardSubtitle'))}</div>
      <form method="POST" action="/admin/smtp" data-track-dirty>
        ${csrfHiddenField(csrfToken)}
        <div class="admin-field-group">
          <label for="admin-host">${escapeHtml(t('admin.smtp.host'))}</label>
          <input id="admin-host" type="text" name="host" value="${escapeHtml(smtp.host || '')}" placeholder="smtp.gmail.com">
        </div>
        <div class="admin-form-grid admin-form-grid--gap-12">
          <div class="admin-field-group">
            <label for="admin-port">${escapeHtml(t('admin.smtp.port'))}</label>
            <input id="admin-port" type="number" name="port" value="${smtp.port || 587}" placeholder="587">
          </div>
          <div class="admin-field-group" style="justify-content:flex-end;">
            <label class="admin-checkbox-label" style="text-transform:none;letter-spacing:0;">
              <input type="checkbox" name="secure" value="1" ${smtp.secure ? 'checked' : ''} style="accent-color:var(--accent);width:16px;height:16px;">
              ${escapeHtml(t('admin.smtp.ssl'))}
            </label>
          </div>
        </div>
        <div class="admin-field-group">
          <label for="admin-user">${escapeHtml(t('admin.smtp.user'))}</label>
          <input id="admin-user" type="text" name="user" value="${escapeHtml(smtp.user || '')}" placeholder="your@gmail.com" autocomplete="off">
        </div>
        <div class="admin-field-group">
          <label for="admin-pass">${escapeHtml(t('admin.smtp.pass'))}</label>
          <input id="admin-pass" type="password" name="pass" value="${escapeHtml(smtp.pass || '')}" placeholder="App Password" autocomplete="off">
          <span class="admin-field-hint">${escapeHtml(t('admin.smtp.passHint'))} <a href="https://myaccount.google.com/apppasswords" target="_blank" style="color:var(--accent);">App Password</a></span>
        </div>
        <div class="admin-field-group">
          <label for="admin-from">${escapeHtml(t('admin.smtp.from'))}</label>
          <input id="admin-from" type="email" name="from" value="${escapeHtml(smtp.from || '')}" placeholder="your@gmail.com">
        </div>
        <div class="admin-actions-row">
          <button type="submit" class="button button-primary">${escapeHtml(t('admin.save'))}</button>
          <button type="submit" name="test" value="1">${escapeHtml(t('admin.smtp.test'))}</button>
        </div>
      </form>
    </div>

    <div class="admin-card admin-card--form">
      <div class="admin-card-title">${escapeHtml(t('admin.smtp.passwordResetTitle'))}</div>
      <div class="admin-card-subtitle">${escapeHtml(t('admin.smtp.passwordResetHint'))}</div>
      <form method="POST" action="/admin/settings/password-reset" data-track-dirty>
        ${csrfHiddenField(csrfToken)}
        <div class="admin-field-group" style="flex-direction:row;align-items:center;gap:10px;">
          <label class="admin-checkbox-label" style="text-transform:none;letter-spacing:0;">
            <input type="hidden" name="enabled" value="0">
            <input type="checkbox" name="enabled" value="1" ${passwordResetEnabled ? 'checked' : ''} style="accent-color:var(--accent);width:16px;height:16px;">
            ${escapeHtml(t('admin.smtp.passwordResetEnabled'))}
          </label>
        </div>
        <div class="admin-field-group">
          <label for="admin-publicBaseUrl">${escapeHtml(t('admin.smtp.publicBaseUrl'))}</label>
          <input id="admin-publicBaseUrl" type="url" name="publicBaseUrl" value="${escapeHtml(publicBaseUrl || '')}" placeholder="https://books.example.com" autocomplete="off">
          <span class="admin-field-hint">${escapeHtml(t('admin.smtp.publicBaseUrlHint'))}</span>
        </div>
        <div class="admin-actions-row">
          <button type="submit" class="button button-primary">${escapeHtml(t('admin.save'))}</button>
        </div>
      </form>
    </div>`;
  return pageShell({ title: t('admin.smtp.title'), content, user, stats, indexStatus, breadcrumbs: [{ label: t('admin.smtp.title') }], mode: 'admin', currentPath: '/admin/smtp', csrfToken });
}

export function renderAdminTelegram({ user, stats, indexStatus, tg = {}, botRunning = false, flash = '', csrfToken = '' }) {
  const statusColor = botRunning ? 'var(--green,#3fb95e)' : 'var(--muted,#888)';
  const statusLabel = botRunning ? escapeHtml(t('admin.telegram.statusRunning')) : escapeHtml(t('admin.telegram.statusStopped'));
  const tokenSaved = Boolean(tg.token);
  const profileDescription = tg.profileDescription || TELEGRAM_DEFAULT_PROFILE_DESCRIPTION;
  const profileShortDescription = tg.profileShortDescription || TELEGRAM_DEFAULT_PROFILE_SHORT;
  const welcomeMessage = tg.welcomeMessage || TELEGRAM_DEFAULT_WELCOME;
  const newBooksAnnounceTemplate = tg.newBooksAnnounceTemplate || TELEGRAM_DEFAULT_NEW_BOOKS_ANNOUNCE;
  const announceChatCount = Number(tg.announceChatCount) || 0;
  const content = `
    ${flash ? renderAlert('success', flash) : ''}
    <p class="admin-page-intro">${escapeHtml(t('admin.telegram.intro'))}</p>
    <form method="POST" action="/admin/telegram" data-track-dirty>
      ${csrfHiddenField(csrfToken)}
      <div class="admin-card admin-card--form">
        <div class="admin-card-title">${escapeHtml(t('admin.telegram.connectionTitle'))}</div>
        <div class="admin-card-subtitle">${escapeHtml(t('admin.telegram.cardSubtitle'))}</div>
        <p class="admin-field-hint" style="margin:0 0 14px;">${escapeHtml(t('admin.telegram.botAvatarHint'))}</p>
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:14px;">
          <span style="width:10px;height:10px;border-radius:50%;background:${statusColor};display:inline-block;flex-shrink:0;"></span>
          <span class="muted" style="font-size:13px;">${statusLabel}</span>
        </div>
        <div class="admin-field-group" style="flex-direction:row;align-items:center;gap:10px;">
          <label class="admin-checkbox-label" style="text-transform:none;letter-spacing:0;">
            <input type="checkbox" name="enabled" value="1" ${tg.enabled !== false ? 'checked' : ''} style="accent-color:var(--accent);width:16px;height:16px;">
            ${escapeHtml(t('admin.telegram.enabled'))}
          </label>
        </div>
        <div class="admin-field-group">
          <label for="admin-token">${escapeHtml(t('admin.telegram.token'))}</label>
          <input id="admin-token" type="password" name="token" value="" placeholder="${tokenSaved ? escapeHtml(t('admin.telegram.tokenSavedPlaceholder')) : '123456789:AAxxxxxx...'}" autocomplete="new-password">
          <span class="admin-field-hint">${escapeHtml(t('admin.telegram.tokenHint'))} <a href="https://t.me/BotFather" target="_blank" rel="noopener" style="color:var(--accent);">@BotFather</a>${tokenSaved ? ` · ${escapeHtml(t('admin.telegram.tokenSavedHint'))}` : ''}</span>
        </div>
        <div class="admin-field-group">
          <label for="admin-telegramApiUrl">${escapeHtml(t('admin.telegram.apiUrl'))}</label>
          <input id="admin-telegramApiUrl" type="url" name="telegramApiUrl" value="${escapeHtml(tg.apiUrl || '')}" placeholder="${escapeHtml(tg.apiUrlDefault || 'https://api.telegram.org')}" autocomplete="off" spellcheck="false">
          <span class="admin-field-hint">${escapeHtml(t('admin.telegram.apiUrlHint'))}</span>
        </div>
      </div>
      <div class="admin-card admin-card--form">
        <div class="admin-card-title">${escapeHtml(t('admin.telegram.accessTitle'))}</div>
        <div class="admin-field-group">
          <label for="admin-allowedUsers">${escapeHtml(t('admin.telegram.allowedUsers'))}</label>
          <input id="admin-allowedUsers" type="text" name="allowedUsers" value="${escapeHtml(tg.allowedUsers || '')}" placeholder="123456789, 987654321">
          <span class="admin-field-hint">${escapeHtml(t('admin.telegram.allowedUsersHint'))}</span>
        </div>
        <div class="admin-field-group">
          <label for="admin-accessMode">${escapeHtml(t('admin.telegram.accessMode'))}</label>
          <select id="admin-accessMode" name="accessMode">
            <option value="whitelist_or_linked" ${(tg.accessMode || 'whitelist_or_linked') === 'whitelist_or_linked' ? 'selected' : ''}>${escapeHtml(t('admin.telegram.accessModeWhitelistOrLinked'))}</option>
            <option value="linked_only" ${tg.accessMode === 'linked_only' ? 'selected' : ''}>${escapeHtml(t('admin.telegram.accessModeLinkedOnly'))}</option>
            <option value="open" ${tg.accessMode === 'open' ? 'selected' : ''}>${escapeHtml(t('admin.telegram.accessModeOpen'))}</option>
          </select>
          <span class="admin-field-hint">${escapeHtml(t('admin.telegram.accessModeHint'))}</span>
        </div>
      </div>
      <div class="admin-card admin-card--form">
        <div class="admin-card-title">${escapeHtml(t('admin.telegram.textsTitle'))}</div>
        <div class="admin-field-group">
          <label for="admin-profileDescription">${escapeHtml(t('admin.telegram.profileDescription'))}</label>
          <textarea id="admin-profileDescription" name="profileDescription" rows="6">${escapeHtml(profileDescription)}</textarea>
          <span class="admin-field-hint">${escapeHtml(t('admin.telegram.profileDescriptionHint'))}</span>
        </div>
        <div class="admin-field-group">
          <label for="admin-profileShortDescription">${escapeHtml(t('admin.telegram.profileShortDescription'))}</label>
          <input id="admin-profileShortDescription" type="text" name="profileShortDescription" value="${escapeHtml(profileShortDescription)}" maxlength="120">
          <span class="admin-field-hint">${escapeHtml(t('admin.telegram.profileShortDescriptionHint'))}</span>
        </div>
        <div class="admin-field-group">
          <label for="admin-welcomeMessage">${escapeHtml(t('admin.telegram.welcomeMessage'))}</label>
          <textarea id="admin-welcomeMessage" name="welcomeMessage" rows="8">${escapeHtml(welcomeMessage)}</textarea>
          <span class="admin-field-hint">${escapeHtml(t('admin.telegram.welcomeMessageHint'))}</span>
        </div>
        <div class="admin-field-group">
          <label for="admin-welcomeButtons">${escapeHtml(t('admin.telegram.welcomeButtons'))}</label>
          <textarea id="admin-welcomeButtons" name="welcomeButtons" rows="5" placeholder="${escapeHtml(t('admin.telegram.buttonsPlaceholder'))}">${escapeHtml(tg.welcomeButtons || TELEGRAM_DEFAULT_WELCOME_BUTTONS)}</textarea>
          <span class="admin-field-hint">${escapeHtml(t('admin.telegram.buttonsHint'))}</span>
        </div>
      </div>
      <div class="admin-card admin-card--form">
        <div class="admin-card-title">${escapeHtml(t('admin.telegram.newBooksAnnounce'))}</div>
        <div class="admin-field-group">
          <span class="admin-field-hint" style="margin-bottom:8px;">${escapeHtml(tp('admin.telegram.newBooksAnnounceHint', { count: announceChatCount }))}</span>
          <label class="admin-checkbox-label" style="text-transform:none;letter-spacing:0;margin-bottom:10px;">
            <input type="checkbox" name="newBooksAnnounceEnabled" value="1" ${tg.newBooksAnnounceEnabled ? 'checked' : ''} style="accent-color:var(--accent);width:16px;height:16px;">
            ${escapeHtml(t('admin.telegram.newBooksAnnounceEnabled'))}
          </label>
          <textarea name="newBooksAnnounceTemplate" rows="6">${escapeHtml(newBooksAnnounceTemplate)}</textarea>
          <span class="admin-field-hint">${escapeHtml(t('admin.telegram.newBooksAnnounceTemplateHint'))}</span>
          <label style="margin-top:10px;">${escapeHtml(t('admin.telegram.announceButtons'))}</label>
          <textarea name="announceButtons" rows="4" placeholder="${escapeHtml(t('admin.telegram.buttonsPlaceholder'))}">${escapeHtml(tg.announceButtons || TELEGRAM_DEFAULT_ANNOUNCE_BUTTONS)}</textarea>
          <span class="admin-field-hint">${escapeHtml(t('admin.telegram.buttonsHint'))}</span>
          <div style="display:flex;align-items:center;gap:10px;margin-top:10px;flex-wrap:wrap;">
            <label style="font-size:13px;color:var(--muted);">${escapeHtml(t('admin.telegram.newBooksAnnounceTestCount'))}</label>
            <input type="number" name="newBooksAnnounceTestCount" value="3" min="1" max="99999" style="width:90px;">
            <button type="submit" formaction="/admin/telegram/test-announce" formmethod="post">${escapeHtml(t('admin.telegram.testAnnounce'))}</button>
          </div>
          <span class="admin-field-hint">${escapeHtml(t('admin.telegram.testAnnounceHint'))}</span>
        </div>
      </div>
      <div class="admin-appearance-save">
        <button type="submit" class="button button-primary admin-appearance-save-btn">${escapeHtml(t('admin.save'))}</button>
        <button type="submit" name="test" value="1" style="align-self:center">${escapeHtml(t('admin.telegram.test'))}</button>
      </div>
    </form>`;
  return pageShell({ title: t('admin.telegram.title'), content, user, stats, indexStatus, breadcrumbs: [{ label: t('admin.telegram.title') }], mode: 'admin', currentPath: '/admin/telegram', csrfToken });
}

/** Style vars for a theme card preview: its own colours, background and header. */
function themeCardStyle({ dark, light, accentDark, accentLight, backgroundUrl = '', headerUrl = '' }) {
  const vars = [
    `--card-dark:${dark || '#1a1612'}`,
    `--card-light:${light || '#fff9f0'}`,
    `--card-accent:${accentDark || '#c4a35a'}`,
    `--card-accent-light:${accentLight || '#8a6230'}`,
  ];
  if (backgroundUrl) vars.push(`--card-bg:url("${backgroundUrl}")`);
  if (headerUrl) vars.push(`--card-header:url("${headerUrl}")`);
  return escapeHtml(vars.join(';'));
}

/** Editor header: back to the list, the theme name, what the site shows now and the set properties. */
function renderAppearanceEditorHead(editedTheme = null, themeSets = {}, csrfToken = '') {
  const active = themeSets.active || null;
  const isActive = (active?.id || '') === (editedTheme?.id || '');
  const md = (value) => {
    const m = /^(\d{2})-(\d{2})$/.exec(String(value || ''));
    return m ? `${m[2]}.${m[1]}` : '';
  };
  const title = editedTheme
    ? tp('admin.ui.sets.editorTitle', { name: editedTheme.name })
    : t('admin.ui.sets.editorTitleMain');
  const status = isActive
    ? `<span class="ui-theme-set-badge">${escapeHtml(t('admin.ui.sets.editorStatusOn'))}</span>`
    : active
      ? `<span class="ui-theme-editor-status">${escapeHtml(tp('admin.ui.sets.editorStatusOther', { name: active.name }))}</span>`
      : `<span class="ui-theme-editor-status">${escapeHtml(t('admin.ui.sets.onSiteMain'))}</span>`;
  const props = editedTheme ? `
        <details class="ui-theme-editor-props">
          <summary>${escapeHtml(t('admin.ui.sets.datesTitle'))}</summary>
          <form class="ui-theme-editor-meta" method="post" action="/admin/settings/ui/sets/${escapeHtml(editedTheme.id)}/update">
            ${csrfHiddenField(csrfToken)}
            <label>${escapeHtml(t('admin.ui.sets.name'))}
              <input type="text" name="name" value="${escapeHtml(editedTheme.name)}" maxlength="60" required>
            </label>
            <label>${escapeHtml(t('admin.ui.sets.from'))}
              <input type="text" name="from" value="${escapeHtml(md(editedTheme.from))}" placeholder="20.12" maxlength="5" size="5">
            </label>
            <label>${escapeHtml(t('admin.ui.sets.to'))}
              <input type="text" name="to" value="${escapeHtml(md(editedTheme.to))}" placeholder="10.01" maxlength="5" size="5">
            </label>
            <button type="submit" class="button">${escapeHtml(t('admin.ui.sets.saveMeta'))}</button>
            <span class="admin-field-hint">${escapeHtml(t('admin.ui.sets.datesHint'))}</span>
          </form>
          <div class="ui-theme-editor-actions">
            <form method="post" action="/admin/settings/ui/sets/${escapeHtml(editedTheme.id)}/duplicate">
              ${csrfHiddenField(csrfToken)}
              <button type="submit" class="button">${escapeHtml(t('admin.ui.sets.duplicate'))}</button>
            </form>
            <form method="post" action="/admin/settings/ui/sets/${escapeHtml(editedTheme.id)}/reset-base" data-confirm="${escapeHtml(t('admin.ui.sets.confirmResetToBase'))}">
              ${csrfHiddenField(csrfToken)}
              <button type="submit" class="button-danger">${escapeHtml(t('admin.ui.sets.resetToBase'))}</button>
            </form>
            <form method="post" action="/admin/settings/ui/sets/${escapeHtml(editedTheme.id)}/delete" data-confirm="${escapeHtml(tp('admin.ui.sets.confirmDelete', { name: editedTheme.name }))}">
              ${csrfHiddenField(csrfToken)}
              <button type="submit" class="button-danger">${escapeHtml(t('admin.ui.sets.delete'))}</button>
            </form>
          </div>
        </details>` : `<p class="admin-field-hint">${escapeHtml(t('admin.ui.sets.mainEditorHint'))}</p>`;
  return `
      <div class="admin-card ui-theme-editor" id="theme">
        <a class="admin-back-link" href="/admin/appearance#themes">← ${escapeHtml(t('admin.ui.sets.editorBack'))}</a>
        <div class="ui-theme-editor-top">
          <div class="ui-theme-editor-heading">${escapeHtml(title)} ${status}</div>
        </div>
        <p class="ui-theme-editor-scope">${escapeHtml(t('admin.ui.sets.scopeHint'))}</p>
        ${props}
      </div>`;
}

/** The site-wide content card: its own form, never part of a theme. */
function renderSiteSettingsCard({ siteName = '', homeSubtitle = '', homeNewestCount = '', homeNewestCountDefault = 12, csrfToken = '' }) {
  return `
      <form class="admin-card ui-site-settings-form" method="post" action="/admin/settings/site">
        ${csrfHiddenField(csrfToken)}
        <div class="admin-card-title">${escapeHtml(t('admin.ui.siteDetailsTitle'))} <span class="ui-scope-badge">${escapeHtml(t('admin.ui.siteDetailsBadge'))}</span></div>
        <p class="admin-card-subtitle">${escapeHtml(t('admin.ui.siteDetailsHint'))}</p>
        <div class="admin-field-group">
          <label for="admin-site-name">${escapeHtml(t('admin.siteName'))}</label>
          <input id="admin-site-name" name="siteName" value="${escapeHtml(siteName)}" placeholder="${escapeHtml(t('nav.library'))}" autocomplete="off">
          <span class="admin-field-hint">${escapeHtml(t('admin.siteNameHint'))}</span>
        </div>
        <div class="admin-field-group">
          <label for="admin-home-subtitle">${escapeHtml(t('admin.homeSubtitle'))}</label>
          <input id="admin-home-subtitle" name="homeSubtitle" value="${escapeHtml(homeSubtitle)}" placeholder="${escapeHtml(t('home.subtitle'))}" autocomplete="off">
          <span class="admin-field-hint">${escapeHtml(t('admin.homeSubtitleHint'))}</span>
        </div>
        <div class="admin-field-group">
          <label for="admin-home-newest-count">${escapeHtml(t('admin.homeNewestCount'))}</label>
          <input id="admin-home-newest-count" name="homeNewestCount" type="number" min="1" max="200" step="1" value="${escapeHtml(homeNewestCount)}" placeholder="${escapeHtml(String(homeNewestCountDefault))}" autocomplete="off">
          <span class="admin-field-hint">${escapeHtml(tp('admin.homeNewestCountHint', { default: homeNewestCountDefault }))}</span>
        </div>
        <div class="admin-actions-row">
          <button type="submit" class="button button-primary">${escapeHtml(t('admin.save'))}</button>
        </div>
      </form>`;
}

/** The theme cards: the main look, every saved theme, what is on the site and how to switch it. */
function renderThemeCardsSection({ sets = [], schedule = {}, active = null, mainLook = {}, csrfToken = '' } = {}) {
  const mainActive = !active;
  const mainHeader = mainLook.headerVariants?.dark || mainLook.headerVariants?.light || mainLook.headerUrl || '';
  const mainStyle = themeCardStyle({
    dark: mainLook.glassColorDark,
    light: mainLook.glassColorLight,
    accentDark: mainLook.glassAccentDark,
    accentLight: mainLook.glassAccentLight,
    backgroundUrl: mainLook.backgroundUrl || '',
    headerUrl: mainHeader,
  });
  const mainCard = `
    <li class="ui-theme-card is-main${mainActive ? ' is-active' : ''}">
      <div class="ui-theme-card-preview" style="${mainStyle}" aria-hidden="true">
        <span class="ui-theme-card-preview-head"></span>
        <span class="ui-theme-card-preview-panel"></span>
        <span class="ui-theme-card-preview-cover"></span>
      </div>
      <div class="ui-theme-card-body">
        <div class="ui-theme-card-title">
          <strong>${escapeHtml(t('admin.ui.sets.mainCardTitle'))}</strong>
          ${mainActive ? `<span class="ui-theme-set-badge">${escapeHtml(t('admin.ui.sets.activeBadge'))}</span>` : ''}
        </div>
        <div class="ui-theme-card-meta">${escapeHtml(t('admin.ui.sets.mainCardHint'))}</div>
        <div class="ui-theme-card-actions">
          <a class="button button-primary" href="/admin/appearance/theme#theme">${escapeHtml(t('admin.ui.sets.editMain'))}</a>
          ${mainActive ? '' : `<form method="post" action="/admin/settings/ui/sets/main" data-confirm="${escapeHtml(t('admin.ui.sets.confirmShowMain'))}">
            ${csrfHiddenField(csrfToken)}
            <button type="submit" class="button">${escapeHtml(t('admin.ui.sets.showMain'))}</button>
          </form>`}
        </div>
      </div>
    </li>`;
  const pictureUrl = (set, file, asset) => (set.files.includes(file)
    ? `/custom/ui/${asset}?s=${set.id}&v=${encodeURIComponent(set.updatedAt || set.createdAt)}`
    : '');
  const md = (value) => {
    const m = /^(\d{2})-(\d{2})$/.exec(String(value || ''));
    return m ? `${m[2]}.${m[1]}` : '';
  };
  const post = (set, action, label, cls = 'button', confirm = '', title = '') => `
    <form method="post" action="/admin/settings/ui/sets/${escapeHtml(set.id)}/${action}"${confirm ? ` data-confirm="${escapeHtml(confirm)}"` : ''}>
      ${csrfHiddenField(csrfToken)}
      <button type="submit" class="${cls}"${title ? ` title="${escapeHtml(title)}"` : ''}>${escapeHtml(label)}</button>
    </form>`;
  const rows = sets.map((set, index) => {
    const isActive = active?.id === set.id;
    const dates = set.from && set.to ? `${md(set.from)}–${md(set.to)}` : '';
    const header = pictureUrl(set, 'header-dark.webp', 'header-dark')
      || pictureUrl(set, 'header-light.webp', 'header-light')
      || pictureUrl(set, 'header.webp', 'header');
    const style = themeCardStyle({
      dark: set.settings.ui_glass_color_dark,
      light: set.settings.ui_glass_color_light,
      accentDark: set.settings.ui_accent_dark,
      accentLight: set.settings.ui_accent_light,
      backgroundUrl: pictureUrl(set, 'background.webp', 'background'),
      headerUrl: header,
    });
    return `
    <li class="ui-theme-card${isActive ? ' is-active' : ''}">
      <div class="ui-theme-card-preview" style="${style}" aria-hidden="true">
        <span class="ui-theme-card-preview-head"></span>
        <span class="ui-theme-card-preview-panel"></span>
        <span class="ui-theme-card-preview-cover"></span>
      </div>
      <div class="ui-theme-card-body">
        <div class="ui-theme-card-title">
          <strong>${escapeHtml(set.name)}</strong>
          ${isActive ? `<span class="ui-theme-set-badge">${escapeHtml(t('admin.ui.sets.activeBadge'))}</span>` : ''}
        </div>
        ${dates ? `<div class="ui-theme-card-meta">${escapeHtml(t('admin.ui.sets.calendarDates'))}: ${escapeHtml(dates)}</div>` : ''}
        <div class="ui-theme-card-actions">
          <a class="button" href="/admin/appearance/theme?theme=${escapeHtml(set.id)}#theme">${escapeHtml(t('admin.ui.sets.edit'))}</a>
          ${isActive
    ? ''
    : post(set, 'activate', t('admin.ui.sets.activate'), 'button button-primary', t('admin.ui.sets.confirmActivate'), t('admin.ui.sets.activateHint'))}
          <a class="button" href="/admin/settings/ui/sets/${escapeHtml(set.id)}/preview" title="${escapeHtml(t('admin.ui.sets.previewHint'))}">${escapeHtml(t('admin.ui.sets.preview'))}</a>
        </div>
        <div class="ui-theme-card-actions ui-theme-card-actions--muted">
          ${index > 0 ? post(set, 'up', '↑') : ''}
          ${index < sets.length - 1 ? post(set, 'down', '↓') : ''}
          ${post(set, 'duplicate', t('admin.ui.sets.duplicate'))}
          ${post(set, 'delete', t('admin.ui.sets.delete'), 'button-danger', tp('admin.ui.sets.confirmDelete', { name: set.name }))}
        </div>
      </div>
    </li>`;
  }).join('');
  const activeName = active ? `«${active.name}»` : t('admin.ui.sets.mainCardTitle');
  const activeReason = schedule.manual
    ? t('admin.ui.sets.onSiteManual')
    : schedule.mode !== 'off' ? t('admin.ui.sets.onSiteSchedule') : '';
  return `
      <div class="admin-card" id="themes">
        <div class="ui-theme-cards-head">
          <div class="admin-card-title">${escapeHtml(tp('admin.ui.sets.listTitle', { n: sets.length + 1 }))}</div>
          <form method="post" action="/admin/settings/ui/sets/create" title="${escapeHtml(t('admin.ui.sets.createHint'))}">
            ${csrfHiddenField(csrfToken)}
            <button type="submit" class="button button-primary">${escapeHtml(t('admin.ui.sets.create'))}</button>
          </form>
        </div>
        <p class="admin-card-subtitle">${escapeHtml(t('admin.ui.sets.listHint'))}</p>
        <p class="admin-field-hint">${escapeHtml(t('admin.ui.sets.actionsHint'))}</p>
        <p><strong>${escapeHtml(t('admin.ui.sets.nowShown'))}</strong> ${escapeHtml(activeName)}${activeReason ? ` <span class="muted">— ${escapeHtml(activeReason)}</span>` : ''}</p>
        ${schedule.manual && schedule.mode !== 'off' ? `<p class="admin-field-hint">${escapeHtml(t('admin.ui.sets.manualHint'))}</p>
        <div class="ui-theme-card-actions">
          <form method="post" action="/admin/settings/ui/sets/resume">
            ${csrfHiddenField(csrfToken)}
            <button type="submit" class="button">${escapeHtml(t('admin.ui.sets.resume'))}</button>
          </form>
        </div>` : ''}
        <ul class="ui-theme-cards">${mainCard}${rows}</ul>
      </div>`;
}

/** The automatic schedule: its current mode in the summary, the form and the next switches. */
function renderScheduleSection({ schedule = {}, upcoming = [] } = {}, csrfToken = '') {
  const loc = getLocale() === 'en' ? 'en-GB' : 'ru-RU';
  const thisYear = new Date().getFullYear();
  const fmtAt = (date, withTime) => date.toLocaleString(loc, {
    day: 'numeric',
    month: 'long',
    ...(date.getFullYear() !== thisYear ? { year: 'numeric' } : {}),
    ...(withTime ? { hour: '2-digit', minute: '2-digit' } : {}),
  });
  const setName = (set) => (set ? `«${set.name}»` : t('admin.ui.sets.mainCardTitle'));
  const withTime = schedule.mode === 'rotate' && schedule.unit === 'hours';
  const modeRadio = (mode) => `
    <label class="admin-checkbox-label">
      <input type="radio" name="mode" value="${mode}" ${schedule.mode === mode ? 'checked' : ''}>
      ${escapeHtml(t(`admin.ui.sets.mode_${mode}`))}
    </label>`;
  const scheduleLabel = schedule.mode === 'calendar'
    ? t('admin.ui.sets.modeShortCalendar')
    : schedule.mode === 'rotate'
      ? tp('admin.ui.sets.modeShortRotate', {
        every: schedule.every,
        unit: schedule.unit === 'hours' ? t('admin.ui.sets.unitHours') : t('admin.ui.sets.unitDays'),
      })
      : t('admin.ui.sets.modeShortOff');
  const upcomingHtml = upcoming.length
    ? `<ul class="ui-theme-set-upcoming">${upcoming.map((c) => `<li><strong>${escapeHtml(fmtAt(c.at, withTime))}</strong> → ${escapeHtml(setName(c.set))}</li>`).join('')}</ul>`
    : '';
  return `
      <details class="admin-card ui-set-options">
        <summary>${escapeHtml(t('admin.ui.sets.scheduleTitle'))}: <span class="muted">${escapeHtml(scheduleLabel)}</span></summary>
        ${upcomingHtml}
        <form method="post" action="/admin/settings/ui/sets/schedule" class="ui-theme-set-schedule">
          ${csrfHiddenField(csrfToken)}
          <div class="ui-theme-set-modes">
            ${modeRadio('off')}
            ${modeRadio('rotate')}
            ${modeRadio('calendar')}
          </div>
          <div class="ui-theme-set-rotate-only">
          <div class="ui-theme-set-every">
            <label for="ui-sets-every">${escapeHtml(t('admin.ui.sets.every'))}</label>
            <input type="number" id="ui-sets-every" name="every" min="1" max="365" value="${escapeHtml(String(schedule.every || 3))}">
            <select name="unit" aria-label="${escapeHtml(t('admin.ui.sets.every'))}">
              <option value="hours"${schedule.unit === 'hours' ? ' selected' : ''}>${escapeHtml(t('admin.ui.sets.unitHours'))}</option>
              <option value="days"${schedule.unit !== 'hours' ? ' selected' : ''}>${escapeHtml(t('admin.ui.sets.unitDays'))}</option>
            </select>
          </div>
          <input type="hidden" name="includeBase" value="0">
          <label class="admin-checkbox-label">
            <input type="checkbox" name="includeBase" value="1" ${schedule.includeBase !== false ? 'checked' : ''}>
            ${escapeHtml(t('admin.ui.sets.includeBase'))}
          </label>
          <span class="admin-field-hint">${escapeHtml(t('admin.ui.sets.rotateHint'))}</span>
          </div>
          <span class="admin-field-hint ui-theme-set-calendar-only">${escapeHtml(t('admin.ui.sets.calendarHint'))}</span>
          <button type="submit" class="button button-primary">${escapeHtml(t('admin.save'))}</button>
        </form>
      </details>`;
}

/** Page 1 of Admin → Appearance: what the site shows, site-wide content, every theme and the schedule. */
export function renderAdminAppearance({
  user, stats, indexStatus, siteName = '', homeSubtitle = '', homeNewestCount = '',
  homeNewestCountDefault = 12, mainLook = {}, flash = '', csrfToken = '',
  themeSets = { sets: [], schedule: { mode: 'off' }, active: null, upcoming: [] },
}) {
  const flashType = flash === t('admin.ui.sets.errorNotFound') ? 'error' : 'success';
  const content = `
    ${flash ? renderAlert(flashType, flash) : ''}
    <div class="admin-appearance-layout">
      <p class="admin-page-intro">${escapeHtml(t('admin.ui.sets.listIntro'))}</p>
      ${renderSiteSettingsCard({ siteName, homeSubtitle, homeNewestCount, homeNewestCountDefault, csrfToken })}
      ${renderThemeCardsSection({ sets: themeSets.sets || [], schedule: themeSets.schedule || {}, active: themeSets.active || null, mainLook, csrfToken })}
      ${renderScheduleSection({ schedule: themeSets.schedule || {}, upcoming: themeSets.upcoming || [] }, csrfToken)}
    </div>`;
  return pageShell({
    title: t('admin.ui.title'),
    content,
    user,
    stats,
    indexStatus,
    breadcrumbs: [{ label: t('admin.ui.title') }],
    mode: 'admin',
    currentPath: '/admin/appearance',
    csrfToken,
  });
}


export function renderAdminAppearanceTheme({
  user, stats, indexStatus, ui = {}, flash = '', csrfToken = '',
  editedTheme = null,
  themeSets = { sets: [], schedule: { mode: 'off' }, active: null, upcoming: [] },
}) {
  const logoPreview = ui.logoUrl
    ? `<img src="${escapeHtml(ui.logoUrl)}" alt="" class="ui-asset-preview">`
    : `<span class="muted">${escapeHtml(t('admin.ui.defaultAsset'))}</span>`;
  const faviconPreview = ui.faviconUrl
    ? `<img src="${escapeHtml(ui.faviconUrl)}" alt="" class="ui-asset-preview ui-asset-preview--favicon">`
    : `<span class="muted">${escapeHtml(t('admin.ui.defaultAsset'))}</span>`;
  const bgPreview = ui.backgroundUrl
    ? `<img src="${escapeHtml(ui.backgroundUrl)}" alt="" class="ui-asset-preview ui-asset-preview--bg">`
    : `<span class="muted">${escapeHtml(t('admin.ui.noBackground'))}</span>`;
  const headerPreview = (url, emptyKey = 'admin.ui.noHeader') => url
    ? `<img src="${escapeHtml(url)}" alt="" class="ui-asset-preview ui-asset-preview--bg">`
    : `<span class="muted">${escapeHtml(t(emptyKey))}</span>`;
  const fontPreview = ui.hasCustomFont
    ? `<div class="ui-font-preview">${escapeHtml(t('admin.ui.fontPreviewSample'))}</div>`
    : `<span class="muted">${escapeHtml(t('admin.ui.fontCustomEmpty'))}</span>`;

  /* `min` per role: text / muted / link 4.5 (AA), the accent as a fill 3 (WCAG 1.4.11). */
  const contrastBadge = (ratio, min = 4.5, fill = false) => {
    if (!Number.isFinite(Number(ratio))) return '<span class="ui-contrast-badge" data-ui-contrast hidden></span>';
    const low = Number(ratio) < min;
    const key = `admin.ui.${low ? 'contrastLow' : 'contrastOk'}${fill ? 'Fill' : ''}`;
    const title = t(key).split('{{min}}').join(String(min));
    return `<span class="ui-contrast-badge${low ? ' is-low' : ''}" data-ui-contrast title="${escapeHtml(title)}">${escapeHtml(String(ratio))}:1</span>`;
  };

  /* One color role of a theme mode: picker + hex + contrast with the surface + «Авто». */
  const colorRow = ({ theme, role, label, name, autoName = '', value, auto = false, contrast, locked = false, lockedTitle = '' }) => {
    const id = `ui-color-${role}-${theme}`;
    const disabled = auto || locked;
    return `
      <div class="ui-color-row" data-ui-color-row="${role}" data-ui-color-theme="${theme}">
        <label class="ui-color-row-label" for="${id}">${escapeHtml(label)}</label>
        <div class="ui-color-row-value">
          <input type="color" id="${id}" name="${name}" form="ui-main-form" value="${escapeHtml(value)}" data-ui-color-input${role === 'surface' ? ` data-ui-glass-color="${theme}"` : ''}${disabled ? ' disabled' : ''}${locked && lockedTitle ? ` title="${escapeHtml(lockedTitle)}"` : ''}>
          <code data-ui-color-hex>${escapeHtml(value)}</code>
          ${role === 'surface' ? '' : contrastBadge(contrast, role === 'accent' ? 3 : 4.5, role === 'accent')}
        </div>
        ${autoName ? `<label class="admin-checkbox-label ui-color-row-auto">
          <input type="checkbox" data-ui-color-auto ${auto ? 'checked' : ''}>
          ${escapeHtml(t('admin.ui.accentAuto'))}
        </label>
        <input type="hidden" name="${autoName}" value="${auto ? '1' : '0'}" form="ui-main-form" data-ui-color-auto-value>` : '<span></span>'}
      </div>`;
  };

  const glassThemeCard = (theme, palette, themeTitle, surfaceOpacity, ui) => {
    const opacity = Number(surfaceOpacity);
    const panelOpacity = Number.isFinite(opacity) ? opacity : 88;
    const isLight = theme === 'light';
    const suffix = isLight ? 'Light' : 'Dark';
    const previewPalette = isLight
      ? adjustLightTextForGlassOpacity(palette, panelOpacity)
      : palette;
    /* The glass fill sits on that mode's own page background, not on the admin page behind the card. */
    const glassFill = buildGlassPanelBackground(palette.surface, panelOpacity, isLight ? DEFAULT_GLASS_LIGHT : DEFAULT_GLASS_DARK);
    const panelBg = `linear-gradient(${glassFill}, ${glassFill}), ${palette.bg || palette.shellBg || palette.surface}`;
    const contrast =(isLight ? ui.contrastLight : ui.contrastDark) || {};
    return `
    <div class="ui-glass-theme-card" data-ui-glass-card="${theme}">
      <div class="ui-glass-theme-card-title">${escapeHtml(themeTitle)}</div>
      <div class="ui-glass-preview" data-ui-glass-preview-panel="${theme}" data-ui-glass-preview-light="${isLight ? '1' : '0'}" style="background:${escapeHtml(panelBg)};color:${escapeHtml(previewPalette.text)};">
        <div class="ui-glass-preview-main" data-ui-preview-role="text">${escapeHtml(t('admin.ui.glassPreviewSample'))}</div>
        <div class="ui-glass-preview-meta">
          <span data-ui-preview-role="muted" style="color:${escapeHtml(previewPalette.muted)}">${escapeHtml(t('admin.ui.glassPreviewMuted'))}</span>
          <span class="ui-glass-preview-link" data-ui-preview-role="link" style="color:${escapeHtml(palette.link)}">${escapeHtml(t('admin.ui.glassPreviewLink'))}</span>
        </div>
        <span class="ui-glass-preview-accent" data-ui-preview-role="accent" style="--preview-accent:${escapeHtml(palette.accent)}">${escapeHtml(t('admin.ui.glassPreviewAccent'))}</span>
      </div>
      <div class="ui-color-rows">
        ${colorRow({
          theme, role: 'surface', label: t('admin.ui.glassBaseColor'), name: `glassColor${suffix}`,
          value: palette.surface, locked: ui.dynamicThemeFromBg, lockedTitle: t('admin.ui.glassBaseColorLocked'),
        })}
        ${colorRow({
          theme, role: 'text', label: t('admin.ui.colorRoleText'), name: `glassText${suffix}`, autoName: `glassTextAuto${suffix}`,
          value: previewPalette.text, auto: isLight ? ui.glassTextAutoLight : ui.glassTextAutoDark, contrast: contrast.text,
        })}
        ${colorRow({
          theme, role: 'muted', label: t('admin.ui.colorRoleMuted'), name: `glassMuted${suffix}`, autoName: `glassMutedAuto${suffix}`,
          value: previewPalette.muted, auto: isLight ? ui.glassMutedAutoLight : ui.glassMutedAutoDark, contrast: contrast.muted,
        })}
        ${colorRow({
          theme, role: 'link', label: t('admin.ui.colorRoleLink'), name: `glassLink${suffix}`, autoName: `glassLinkAuto${suffix}`,
          value: palette.link, auto: isLight ? ui.glassLinkAutoLight : ui.glassLinkAutoDark, contrast: contrast.link,
        })}
        ${colorRow({
          theme, role: 'accent', label: t('admin.ui.accentColor'), name: `accent${suffix}`, autoName: `accentAuto${suffix}`,
          value: isLight ? ui.glassAccentLight : ui.glassAccentDark, auto: isLight ? ui.glassAccentAutoLight : ui.glassAccentAutoDark, contrast: contrast.accent,
        })}
      </div>
      <span class="admin-field-hint">${escapeHtml(ui.dynamicThemeFromBg ? t('admin.ui.glassBaseColorLockedHint') : t('admin.ui.colorRolesHint'))}</span>
      <span class="admin-field-hint ui-glass-contrast-warning" data-ui-glass-warning${ui.hasBackground && panelOpacity < GLASS_WARNING_OPACITY ? '' : ' hidden'}>${escapeHtml(t('admin.ui.glassContrastWarning').split('{{n}}').join(String(panelOpacity)))}</span>
    </div>`;
  };

  const assetBlock = (asset, title, hint, previewHtml, hasCustom, extraControls = '', accept = 'image/png,image/jpeg,image/webp,image/gif') => `
    <div class="ui-asset-block">
      <div class="ui-asset-block-meta">
        <strong>${escapeHtml(title)}</strong>
        <span class="muted">${escapeHtml(hint)}</span>
      </div>
      <div class="ui-asset-block-row">
        <div class="ui-asset-block-preview">${previewHtml}</div>
        <div class="ui-asset-block-controls">
          <div class="ui-asset-block-buttons">
            <label for="ui-${asset}-input" class="button ui-asset-pick-btn">${escapeHtml(t('admin.ui.pickFile'))}</label>
            <input type="file" id="ui-${asset}-input" data-ui-asset="${asset}" accept="${accept}" hidden>
            <form method="post" action="/admin/settings/ui/remove" class="ui-asset-remove-form"${hasCustom ? '' : ' hidden'}>
              ${csrfHiddenField(csrfToken)}
              <input type="hidden" name="asset" value="${asset}">
              <input type="hidden" name="theme" value="${escapeHtml(editedTheme?.id || '')}">
              <button type="submit" class="button-danger">${escapeHtml(t('admin.ui.remove'))}</button>
            </form>
          </div>
          <p class="ui-asset-block-status muted" data-ui-upload-status="${asset}">${escapeHtml(t('admin.ui.uploadAutoHint'))}</p>
          ${extraControls ? `<div class="ui-asset-block-extra">${extraControls}</div>` : ''}
        </div>
      </div>
    </div>`;

  const selectPreset = (name, value, options, labels) => {
    let html = `<select id="ui-${name}" name="${name}" form="ui-main-form" class="admin-preset-select">`;
    for (const [optVal, optLabel] of Object.entries(labels)) {
      html += `<option value="${optVal}"${value === optVal ? ' selected' : ''}>${escapeHtml(optLabel)}</option>`;
    }
    html += '</select>';
    return html;
  };

  const selectFontSize = (value) => {
    const current = Number(value);
    let html = `<select id="ui-font-size" name="fontSize" form="ui-main-form" class="admin-preset-select">`;
    for (let px = MIN_FONT_SIZE_PX; px <= MAX_FONT_SIZE_PX; px += 1) {
      html += `<option value="${px}"${current === px ? ' selected' : ''}>${px} px</option>`;
    }
    html += '</select>';
    return html;
  };

  const fontUploadField = `
    <div class="admin-field-group">
      <label for="ui-font-input">${escapeHtml(t('admin.ui.fontCustomTitle'))}</label>
      <div class="ui-font-upload-toolbar">
        <label for="ui-font-input" class="button ui-font-upload-btn ui-asset-pick-btn">${escapeHtml(t('admin.ui.fontUploadBtn'))}</label>
        <input type="file" id="ui-font-input" data-ui-asset="font" accept=".woff2,.woff,.ttf,.otf,font/woff2,font/woff,application/font-woff,application/x-font-ttf,application/x-font-opentype" hidden>
        <form method="post" action="/admin/settings/ui/remove" class="ui-asset-remove-form"${ui.hasCustomFont ? '' : ' hidden'}>
          ${csrfHiddenField(csrfToken)}
          <input type="hidden" name="asset" value="font">
          <input type="hidden" name="theme" value="${escapeHtml(editedTheme?.id || '')}">
          <button type="submit" class="button-danger">${escapeHtml(t('admin.ui.remove'))}</button>
        </form>
      </div>
      <div class="ui-font-upload-preview">${fontPreview}</div>
      <p class="ui-asset-block-status muted" data-ui-upload-status="font">${escapeHtml(t('admin.ui.uploadAutoHint'))}</p>
      <span class="admin-field-hint">${escapeHtml(t('admin.ui.fontCustomHint'))}</span>
    </div>`;

  const activePreset = ui.activePreset || '';
  const presetButtons = `
    <div class="ui-preset-row" data-ui-presets>
      ${THEME_PRESETS.map((p) => `
        <button type="button" class="ui-preset-btn${activePreset === p.id ? ' is-active' : ''}" data-ui-preset="${p.id}" aria-pressed="${activePreset === p.id ? 'true' : 'false'}"
          data-preset-dark="${escapeHtml(p.dark.surface)}" data-preset-light="${escapeHtml(p.light.surface)}"
          data-preset-accent-dark="${escapeHtml(p.dark.accent || '')}" data-preset-accent-light="${escapeHtml(p.light.accent || '')}"
          title="${escapeHtml(t('admin.ui.preset.' + p.id))}">
          <span class="ui-preset-swatch" style="--preset-dark:${escapeHtml(p.dark.surface)};--preset-light:${escapeHtml(p.light.surface)};--preset-accent-dark:${escapeHtml(p.dark.accent || '#c4a35a')};--preset-accent-light:${escapeHtml(p.light.accent || '#8a6230')}"></span>
          <span class="ui-preset-name">${escapeHtml(t('admin.ui.preset.' + p.id))}</span>
        </button>`).join('')}
      <span class="ui-preset-custom" data-ui-preset-custom${activePreset === 'custom' ? '' : ' hidden'}>${escapeHtml(t('admin.ui.presetCustom'))}</span>
    </div>`;

  const content = `
    ${flash ? renderAlert('success', flash) : ''}
    <div class="admin-appearance-layout" data-ui-appearance-page data-ui-theme="${escapeHtml(editedTheme?.id || '')}">
      ${renderAppearanceEditorHead(editedTheme, themeSets, csrfToken)}
      <div class="admin-appearance-preview-bar" data-ui-preview-bar hidden>
        <span class="admin-appearance-preview-dot"></span>
        <span>${escapeHtml(t('admin.ui.livePreviewActive'))}</span>
      </div>

      ${renderAdminTabs('appearance', [
        { id: 'theme', label: t('admin.ui.tabTheme'), title: t('admin.ui.tabThemeHint') },
        { id: 'background', label: t('admin.ui.tabBackground') },
        { id: 'brand', label: t('admin.ui.tabBrand') },
        { id: 'effects', label: t('admin.ui.tabEffects') }
      ])}
      <div class="admin-tab-panel" data-admin-tab-group="appearance" data-admin-tab-panel="brand" role="tabpanel">
      <!-- Логотип и шапка набора -->
      <div class="admin-card">
        <div class="admin-card-title">${escapeHtml(t('admin.ui.sectionAssets'))}</div>
        <div class="admin-card-subtitle">${escapeHtml(t('admin.ui.sectionAssetsHint'))}</div>
        ${assetBlock('logo', t('admin.ui.logoTitle'), t('admin.ui.logoHint'), logoPreview, ui.hasLogo, `
          <label class="admin-checkbox-label ui-asset-checkbox">
            <input type="checkbox" form="ui-main-form" name="showLogo" value="1" ${ui.showLogo !== false ? 'checked' : ''}>
            ${escapeHtml(t('admin.ui.showLogo'))}
          </label>
          <label class="admin-checkbox-label ui-asset-checkbox">
            <input type="checkbox" form="ui-main-form" name="showLogoOnLogin" value="1" ${ui.showLogoOnLogin !== false ? 'checked' : ''}>
            ${escapeHtml(t('admin.ui.showLogoOnLogin'))}
          </label>`)}
        <hr class="admin-divider">
        ${assetBlock('favicon', t('admin.ui.faviconTitle'), t('admin.ui.faviconHint'), faviconPreview, Boolean(ui.faviconUrl))}
        <hr class="admin-divider">
        <label class="admin-checkbox-label">
          <input type="checkbox" form="ui-main-form" name="showAppDownload" value="1" ${ui.showAppDownload !== false ? 'checked' : ''}>
          ${escapeHtml(t('admin.ui.showAppDownload'))}
        </label>
      </div>

      <div class="admin-card">
        <div class="admin-card-title">${escapeHtml(t('admin.ui.headerTitle'))}</div>
        <div class="admin-card-subtitle">${escapeHtml(t('admin.ui.headerHint'))}</div>
        <label class="admin-checkbox-label">
          <input type="checkbox" form="ui-main-form" name="showHeader" value="1" ${ui.showHeader !== false ? 'checked' : ''}>
          ${escapeHtml(t('admin.ui.showHeader'))}
        </label>
        ${['light', 'dark'].map((mode) => {
    const url = ui.headerVariants?.[mode];
    return `<hr class="admin-divider">${assetBlock(`header-${mode}`, t(`admin.ui.header${mode === 'light' ? 'Light' : 'Dark'}Title`), '',
      headerPreview(url || ui.headerUrl), Boolean(url))}`;
  }).join('')}
        ${`<div data-ui-header-section>`}
        <hr class="admin-divider">
        <div class="admin-form-grid admin-form-grid--gap-12">
          <div class="admin-field-group">
            <label for="ui-header-height">${escapeHtml(t('admin.ui.headerHeight'))}</label>
            <input type="range" id="ui-header-height" name="headerHeight" form="ui-main-form" min="${MIN_HEADER_HEIGHT}" max="${MAX_HEADER_HEIGHT}" step="10" value="${ui.headerHeight}">
            <span class="admin-field-hint">${escapeHtml(t('admin.ui.headerHeightHint'))} <strong data-ui-range-value="headerHeight">${ui.headerHeight}</strong></span>
          </div>
          <div class="admin-field-group">
            <label for="ui-headerPosition">${escapeHtml(t('admin.ui.headerPosition'))}</label>
            ${selectPreset('headerPosition', ui.headerPosition, ['center', 'top', 'bottom'], {
              center: t('admin.ui.bgPositionCenter'),
              top: t('admin.ui.bgPositionTop'),
              bottom: t('admin.ui.bgPositionBottom'),
            })}
            <span class="admin-field-hint">${escapeHtml(t('admin.ui.headerPositionHint'))}</span>
          </div>
        </div>
        <div class="admin-form-grid admin-form-grid--gap-12">
          <div class="admin-field-group">
            <label for="ui-headerSize">${escapeHtml(t('admin.ui.headerSize'))}</label>
            ${selectPreset('headerSize', ui.headerSize, ['contain', 'cover'], {
              contain: t('admin.ui.bgSizeContain'),
              cover: t('admin.ui.bgSizeCover'),
            })}
            <span class="admin-field-hint">${escapeHtml(t('admin.ui.headerSizeHint'))}</span>
          </div>
        </div>
        </div>
      </div>

      </div>
      <div class="admin-tab-panel" data-admin-tab-group="appearance" data-admin-tab-panel="background" role="tabpanel">
      <div class="admin-card">
        ${assetBlock('background', t('admin.ui.backgroundTitle'), t('admin.ui.backgroundHint'), bgPreview, ui.hasBackground)}
        ${`<div data-ui-bg-section${ui.hasBackground ? '' : ' hidden'}>`}
        <hr class="admin-divider">
        <div class="admin-form-grid admin-form-grid--gap-12">
          <div class="admin-field-group">
            <label for="ui-bg-blur">${escapeHtml(t('admin.ui.bgBlur'))}</label>
            <input type="range" id="ui-bg-blur" name="bgBlur" form="ui-main-form" min="0" max="24" step="1" value="${ui.blur}">
            <span class="admin-field-hint">${escapeHtml(t('admin.ui.bgBlurHint'))} <strong data-ui-range-value="bgBlur">${ui.blur}</strong></span>
          </div>
          <div class="admin-field-group">
            <label for="ui-bg-overlay">${escapeHtml(t('admin.ui.bgOverlay'))}</label>
            <input type="range" id="ui-bg-overlay" name="bgOverlay" form="ui-main-form" min="0" max="80" step="1" value="${ui.bgContrast}">
            <span class="admin-field-hint">${escapeHtml(t('admin.ui.bgOverlayHint'))} <strong data-ui-range-value="bgOverlay">${ui.bgContrast}</strong></span>
          </div>
        </div>
        <div class="admin-form-grid admin-form-grid--gap-12">
          <div class="admin-field-group">
            <label for="ui-bg-size">${escapeHtml(t('admin.ui.bgSize'))}</label>
            ${selectPreset('bgSize', ui.bgSize, ['cover', 'contain', 'tile'], {
              cover: t('admin.ui.bgSizeCover'),
              contain: t('admin.ui.bgSizeContain'),
              tile: t('admin.ui.bgSizeTile'),
            })}
            <span class="admin-field-hint">${escapeHtml(t('admin.ui.bgSizeHint'))}</span>
          </div>
          <div class="admin-field-group">
            <label for="ui-bg-position">${escapeHtml(t('admin.ui.bgPosition'))}</label>
            ${selectPreset('bgPosition', ui.bgPosition, ['center', 'top', 'bottom', 'left', 'right'], {
              center: t('admin.ui.bgPositionCenter'),
              top: t('admin.ui.bgPositionTop'),
              bottom: t('admin.ui.bgPositionBottom'),
              left: t('admin.ui.bgPositionLeft'),
              right: t('admin.ui.bgPositionRight'),
            })}
            <span class="admin-field-hint">${escapeHtml(t('admin.ui.bgPositionHint'))}</span>
          </div>
        </div>
        <div class="admin-form-grid admin-form-grid--gap-12">
          <div class="ui-color-field">
            <div class="ui-color-field-head">
              <label for="ui-overlay-dark">${escapeHtml(t('admin.ui.overlayColorDark'))}</label>
              <label class="admin-checkbox-label ui-accent-auto-label">
                <input type="checkbox" data-ui-overlay-auto="dark" ${ui.overlayColorAutoDark ? 'checked' : ''}>
                ${escapeHtml(t('admin.ui.accentAuto'))}
              </label>
            </div>
            <div class="ui-color-field-row">
              <input type="color" id="ui-overlay-dark" name="overlayColorDark" form="ui-main-form" value="${escapeHtml(ui.overlayColorDark)}" data-ui-overlay="dark"${ui.overlayColorAutoDark ? ' disabled' : ''}>
              <code data-ui-overlay-hex="dark">${escapeHtml(ui.overlayColorDark)}</code>
            </div>
            <input type="hidden" name="overlayColorAutoDark" id="ui-overlay-auto-dark" value="${ui.overlayColorAutoDark ? '1' : '0'}" form="ui-main-form">
          </div>
          <div class="ui-color-field">
            <div class="ui-color-field-head">
              <label for="ui-overlay-light">${escapeHtml(t('admin.ui.overlayColorLight'))}</label>
              <label class="admin-checkbox-label ui-accent-auto-label">
                <input type="checkbox" data-ui-overlay-auto="light" ${ui.overlayColorAutoLight ? 'checked' : ''}>
                ${escapeHtml(t('admin.ui.accentAuto'))}
              </label>
            </div>
            <div class="ui-color-field-row">
              <input type="color" id="ui-overlay-light" name="overlayColorLight" form="ui-main-form" value="${escapeHtml(ui.overlayColorLight)}" data-ui-overlay="light"${ui.overlayColorAutoLight ? ' disabled' : ''}>
              <code data-ui-overlay-hex="light">${escapeHtml(ui.overlayColorLight)}</code>
            </div>
            <input type="hidden" name="overlayColorAutoLight" id="ui-overlay-auto-light" value="${ui.overlayColorAutoLight ? '1' : '0'}" form="ui-main-form">
          </div>
        </div>
        </div>
        ${`<div class="admin-card-reset" data-ui-reset-wrap="sliders"${ui.hasCustomThemeSliders ? '' : ' hidden'}><button type="button" class="button-danger" data-ui-reset="sliders">${escapeHtml(t('admin.ui.resetSliders'))}</button></div>`}
      </div>

      <div class="admin-card">
        <div class="admin-card-title">${escapeHtml(t('admin.ui.sectionCover'))}</div>
        <div class="admin-card-subtitle">${escapeHtml(t('admin.ui.sectionCoverHint'))}</div>
        <div class="card cover-fallback-sample" aria-hidden="true">
          <div class="cover cover-fallback-active">
            <span class="cover-fallback">
              ${renderCoverFallbackImage()}
              <span class="cover-fallback-overlay"></span>
              <span class="cover-fallback-copy">
                <span class="cover-fallback-title">${escapeHtml(t('admin.ui.coverPreviewTitle'))}</span>
                <span class="cover-fallback-author">${escapeHtml(t('admin.ui.coverPreviewAuthor'))}</span>
              </span>
            </span>
          </div>
        </div>
        ${assetBlock('cover', t('admin.ui.coverImage'), t('admin.ui.coverImageHint'), ui.coverFallbackUrl ? `<img src="${escapeHtml(ui.coverFallbackUrl)}" alt="" class="ui-asset-preview">` : `<span class="muted">${escapeHtml(t('admin.ui.defaultAsset'))}</span>`, ui.hasCustomCover)}
        <div class="admin-form-grid admin-form-grid--gap-12">
          <div class="admin-field-group">
            <label for="ui-cover-title-font">${escapeHtml(t('admin.ui.coverTitleFont'))}</label>
            <select id="ui-cover-title-font" name="coverTitleFont" form="ui-main-form" class="admin-preset-select">
              ${Object.keys(COVER_TITLE_FONTS).map((id) => `<option value="${id}"${ui.coverTitleFont === id ? ' selected' : ''}>${escapeHtml(t('admin.ui.coverFont.' + id))}</option>`).join('')}
            </select>
          </div>
          <div class="admin-field-group">
            <label for="ui-cover-title-color">${escapeHtml(t('admin.ui.coverTitleColor'))}</label>
            <input type="color" id="ui-cover-title-color" name="coverTitleColor" form="ui-main-form" value="${escapeHtml(ui.coverTitleColor || '#f6f1e6')}">
            <span class="admin-field-hint">${escapeHtml(t('admin.ui.coverTitleColorHint'))}</span>
          </div>
          <div class="admin-field-group">
            <label for="ui-cover-title-shadow">${escapeHtml(t('admin.ui.coverTitleShadow'))}</label>
            <input type="range" id="ui-cover-title-shadow" name="coverTitleShadow" form="ui-main-form" min="${MIN_COVER_TITLE_SHADOW}" max="${MAX_COVER_TITLE_SHADOW}" step="1" value="${ui.coverTitleShadow ?? DEFAULT_COVER_TITLE_SHADOW}">
            <span class="admin-field-hint">${escapeHtml(t('admin.ui.coverTitleShadowHint'))} <strong data-ui-range-value="coverTitleShadow">${ui.coverTitleShadow ?? DEFAULT_COVER_TITLE_SHADOW}</strong></span>
          </div>
          <div class="admin-field-group">
            <label for="ui-cover-title-size">${escapeHtml(t('admin.ui.coverTitleSize'))}</label>
            <input type="range" id="ui-cover-title-size" name="coverTitleSize" form="ui-main-form" min="${MIN_COVER_TITLE_SIZE}" max="${MAX_COVER_TITLE_SIZE}" step="5" value="${ui.coverTitleSize ?? 100}">
            <span class="admin-field-hint">${escapeHtml(t('admin.ui.coverTitleSizeHint'))} <strong data-ui-range-value="coverTitleSize">${ui.coverTitleSize ?? 100}</strong></span>
          </div>
        </div>
        <div class="admin-form-grid admin-form-grid--gap-12">
          <div class="admin-field-group">
            <label for="ui-cover-title-x">${escapeHtml(t('admin.ui.coverTitleX'))}</label>
            <input type="range" id="ui-cover-title-x" name="coverTitleX" form="ui-main-form" min="${MIN_COVER_TITLE_OFFSET}" max="${MAX_COVER_TITLE_OFFSET}" step="1" value="${ui.coverTitleX ?? 0}">
            <span class="admin-field-hint">${escapeHtml(t('admin.ui.coverTitleXHint'))} <strong data-ui-range-value="coverTitleX">${ui.coverTitleX ?? 0}</strong></span>
          </div>
          <div class="admin-field-group">
            <label for="ui-cover-title-y">${escapeHtml(t('admin.ui.coverTitleY'))}</label>
            <input type="range" id="ui-cover-title-y" name="coverTitleY" form="ui-main-form" min="${MIN_COVER_TITLE_OFFSET}" max="${MAX_COVER_TITLE_OFFSET}" step="1" value="${ui.coverTitleY ?? 0}">
            <span class="admin-field-hint">${escapeHtml(t('admin.ui.coverTitleYHint'))} <strong data-ui-range-value="coverTitleY">${ui.coverTitleY ?? 0}</strong></span>
          </div>
        </div>
        ${`<div class="admin-card-reset" data-ui-reset-wrap="cover"${ui.hasCustomCoverFallback ? '' : ' hidden'}><button type="button" class="button-danger" data-ui-reset="cover">${escapeHtml(t('admin.ui.resetCover'))}</button></div>`}
      </div>

      </div>
      <div class="admin-tab-panel" data-admin-tab-group="appearance" data-admin-tab-panel="effects" role="tabpanel">
      <!-- Эффекты и рукопись набора -->
      <div class="admin-card">
        <div class="admin-card-title">${escapeHtml(t('admin.ui.sectionEffects'))}</div>
        <div class="admin-card-subtitle">${escapeHtml(t('admin.ui.sectionEffectsHint'))}</div>
        <div class="admin-field-group admin-field-group--compact">
          <label class="admin-checkbox-label ui-asset-checkbox">
            <input type="checkbox" form="ui-main-form" name="book3d" value="1" ${ui.book3d !== false ? 'checked' : ''}>
            ${escapeHtml(t('admin.ui.book3d'))}
          </label>
          <span class="admin-field-hint">${escapeHtml(t('admin.ui.book3dHint'))}</span>
        </div>
        <div class="admin-field-group admin-field-group--compact">
          <label class="admin-checkbox-label ui-asset-checkbox">
            <input type="checkbox" form="ui-main-form" name="pageTransitions" value="1" ${ui.pageTransitions !== false ? 'checked' : ''}>
            ${escapeHtml(t('admin.ui.pageTransitions'))}
          </label>
          <span class="admin-field-hint">${escapeHtml(t('admin.ui.pageTransitionsHint'))}</span>
        </div>
        <div class="admin-field-group admin-field-group--compact">
          <label class="admin-checkbox-label ui-asset-checkbox">
            <input type="checkbox" form="ui-main-form" name="coverDim" value="1" ${ui.coverDim !== false ? 'checked' : ''}>
            ${escapeHtml(t('admin.ui.coverDim'))}
          </label>
          <span class="admin-field-hint">${escapeHtml(t('admin.ui.coverDimHint'))}</span>
        </div>
        <div class="admin-field-group admin-field-group--compact">
          <span class="admin-field-label">${escapeHtml(t('admin.ui.decor'))}</span>
          <div class="ui-decor-options">
            ${['snow', 'leaves', 'garland'].map((v) => {
    const name = `decor${v[0].toUpperCase()}${v.slice(1)}`;
    const on = String(ui.decor || '').split(',').includes(v);
    return `<label class="admin-checkbox-label">
              <input type="checkbox" form="ui-main-form" name="${name}" value="1" ${on ? 'checked' : ''}>
              ${escapeHtml(t(`admin.ui.decor${v[0].toUpperCase()}${v.slice(1)}`))}
            </label>`;
  }).join('')}
          </div>
          <span class="admin-field-hint">${escapeHtml(t('admin.ui.decorHint'))}</span>
        </div>
        <hr class="admin-divider">
        <label class="admin-checkbox-label">
          <input type="checkbox" form="ui-main-form" name="manuscriptWash" value="1" ${ui.manuscriptWash !== false ? 'checked' : ''}>
          ${escapeHtml(t('admin.ui.manuscriptWash'))}
        </label>
        <div data-ui-manuscript-fields${ui.manuscriptWash === false ? ' hidden' : ''}>
          <div class="admin-form-grid admin-form-grid--gap-12">
            <div class="admin-field-group">
              <label for="ui-manuscript-font">${escapeHtml(t('admin.ui.manuscriptFont'))}</label>
              <select id="ui-manuscript-font" name="manuscriptFont" form="ui-main-form" class="admin-preset-select">
                ${Object.keys(COVER_TITLE_FONTS).map((id) => `<option value="${id}"${(ui.manuscriptFont || DEFAULT_MANUSCRIPT_FONT) === id ? ' selected' : ''}>${escapeHtml(t('admin.ui.coverFont.' + id))}</option>`).join('')}
              </select>
            </div>
            <div class="admin-field-group">
              <label for="ui-manuscript-ink">${escapeHtml(t('admin.ui.manuscriptInk'))}</label>
              <input type="range" id="ui-manuscript-ink" name="manuscriptInk" form="ui-main-form" min="${MIN_MANUSCRIPT_INK}" max="${MAX_MANUSCRIPT_INK}" step="1" value="${ui.manuscriptInk ?? DEFAULT_MANUSCRIPT_INK}">
              <span class="admin-field-hint">${escapeHtml(t('admin.ui.manuscriptInkHint'))} <strong data-ui-range-value="manuscriptInk">${ui.manuscriptInk ?? DEFAULT_MANUSCRIPT_INK}</strong></span>
            </div>
            <div class="admin-field-group">
              <label for="ui-manuscript-size">${escapeHtml(t('admin.ui.manuscriptSize'))}</label>
              <input type="range" id="ui-manuscript-size" name="manuscriptSize" form="ui-main-form" min="${MIN_MANUSCRIPT_SIZE}" max="${MAX_MANUSCRIPT_SIZE}" step="5" value="${ui.manuscriptSize ?? DEFAULT_MANUSCRIPT_SIZE}">
              <span class="admin-field-hint">${escapeHtml(t('admin.ui.manuscriptSizeHint'))} <strong data-ui-range-value="manuscriptSize">${ui.manuscriptSize ?? DEFAULT_MANUSCRIPT_SIZE}</strong></span>
            </div>
          </div>
          <div class="admin-field-group">
            <label for="ui-manuscript-text">${escapeHtml(t('admin.ui.manuscriptText'))}</label>
            <textarea id="ui-manuscript-text" name="manuscriptText" form="ui-main-form" rows="5" maxlength="${MAX_MANUSCRIPT_TEXT}" placeholder="${escapeHtml(t('admin.ui.manuscriptTextPlaceholder'))}">${escapeHtml(ui.manuscriptText || '')}</textarea>
            <span class="admin-field-hint">${escapeHtml(t('admin.ui.manuscriptTextHint'))}</span>
          </div>
          ${`<div class="admin-card-reset" data-ui-reset-wrap="manuscript"${ui.hasCustomManuscript ? '' : ' hidden'}><button type="button" class="button-danger" data-ui-reset="manuscript">${escapeHtml(t('admin.ui.resetManuscript'))}</button></div>`}
        </div>
      </div>

      </div>
      <div class="admin-tab-panel" data-admin-tab-group="appearance" data-admin-tab-panel="theme" role="tabpanel">

      <!-- Цвета, панели, форма и шрифт набора -->
      <div class="admin-card">
        <div class="admin-card-title">${escapeHtml(t('admin.ui.sectionColors'))}</div>
        <div class="admin-card-subtitle">${escapeHtml(t('admin.ui.glassSectionHint'))}</div>
        <div class="admin-section-label">${escapeHtml(t('admin.ui.presetsTitle'))}</div>
        ${presetButtons}
        <span class="admin-field-hint">${escapeHtml(t('admin.ui.presetsHint'))}</span>
        <hr class="admin-divider">
        <div class="admin-field-group admin-field-group--compact">
          <label class="admin-checkbox-label ui-asset-checkbox">
            <input type="checkbox" name="dynamicThemeFromBg" value="1" form="ui-main-form" ${ui.dynamicThemeFromBg ? 'checked' : ''} ${ui.hasBackground ? '' : 'disabled'}>
            ${escapeHtml(t('admin.ui.dynamicThemeFromBg'))}
          </label>
          <span class="admin-field-hint">${escapeHtml(t('admin.ui.dynamicThemeFromBgHint'))}</span>
          <div class="admin-card-reset admin-card-reset--inline" data-ui-bg-palette-wrap${ui.hasBackground ? '' : ' hidden'}>
            <button type="button" class="button button-secondary" data-ui-refresh-bg-palette>${escapeHtml(t('admin.ui.refreshBgPalette'))}</button>
          </div>
        </div>
        <hr class="admin-divider">
        <div class="ui-glass-theme-grid">
          ${glassThemeCard('dark', ui.themePair.dark, t('admin.ui.glassThemeDark'), ui.surfaceOpacity, ui)}
          ${glassThemeCard('light', ui.themePair.light, t('admin.ui.glassThemeLight'), ui.surfaceOpacity, ui)}
        </div>
        ${`<div class="admin-card-reset" data-ui-reset-wrap="colors"${ui.hasCustomThemeColors ? '' : ' hidden'}><button type="button" class="button-danger" data-ui-reset="colors">${escapeHtml(t('admin.ui.resetColors'))}</button></div>`}
      </div>

      <div class="admin-card">
        <div class="admin-card-title">${escapeHtml(t('admin.ui.sectionPanels'))}</div>
        <div class="admin-card-subtitle">${escapeHtml(t('admin.ui.sectionPanelsHint'))}</div>

        <div class="admin-form-grid admin-form-grid--gap-12">
          <div class="admin-field-group">
            <label for="ui-surface-opacity">${escapeHtml(t('admin.ui.surfaceOpacity'))}</label>
            <input type="range" id="ui-surface-opacity" name="surfaceOpacity" form="ui-main-form" min="0" max="100" step="1" value="${ui.surfaceOpacity}">
            <span class="admin-field-hint">${escapeHtml(t('admin.ui.surfaceOpacityHint'))} <strong data-ui-range-value="surfaceOpacity">${ui.surfaceOpacity}</strong></span>
          </div>
          <div class="admin-field-group">
            <label for="ui-surface-blur">${escapeHtml(t('admin.ui.surfaceBlur'))}</label>
            <input type="range" id="ui-surface-blur" name="surfaceBlur" form="ui-main-form" min="0" max="24" step="1" value="${ui.surfaceBlur}">
            <span class="admin-field-hint">${escapeHtml(t('admin.ui.surfaceBlurHint'))} <strong data-ui-range-value="surfaceBlur">${ui.surfaceBlur}</strong></span>
          </div>
        </div>
      </div>

      <!-- Форма и тени -->
      <div class="admin-card">
        <div class="admin-card-title">${escapeHtml(t('admin.ui.sectionShape'))}</div>
        <div class="admin-card-subtitle">${escapeHtml(t('admin.ui.sectionShapeHint'))}</div>
        <div class="admin-form-grid admin-form-grid--gap-12">
          <div class="admin-field-group">
            <label for="ui-radius-preset">${escapeHtml(t('admin.ui.radiusPreset'))}</label>
            ${selectPreset('radiusPreset', ui.radiusPreset, ['sharp', 'rounded', 'pill', 'custom'], {
              sharp: t('admin.ui.radiusSharp'),
              rounded: t('admin.ui.radiusRounded'),
              pill: t('admin.ui.radiusPill'),
              custom: t('admin.ui.radiusCustom'),
            })}
            <span class="admin-field-hint">${escapeHtml(t('admin.ui.radiusPresetHint'))}</span>
          </div>
          <div class="admin-field-group" data-ui-radius-scale-field${ui.radiusPreset === 'custom' ? '' : ' hidden'}>
            <label for="ui-radius-scale">${escapeHtml(t('admin.ui.radiusScale'))}</label>
            <input type="range" id="ui-radius-scale" name="radiusScale" form="ui-main-form" min="${MIN_RADIUS_SCALE}" max="${MAX_RADIUS_SCALE}" step="1" value="${ui.radiusScale}">
            <span class="admin-field-hint">${escapeHtml(t('admin.ui.radiusScaleHint'))} <strong data-ui-range-value="radiusScale">${ui.radiusScale}</strong></span>
          </div>
          <div class="admin-field-group">
            <label for="ui-shadow-preset">${escapeHtml(t('admin.ui.shadowPreset'))}</label>
            ${selectPreset('shadowPreset', ui.shadowPreset, ['none', 'subtle', 'normal', 'pronounced'], {
              none: t('admin.ui.shadowNone'),
              subtle: t('admin.ui.shadowSubtle'),
              normal: t('admin.ui.shadowNormal'),
              pronounced: t('admin.ui.shadowPronounced'),
            })}
            <span class="admin-field-hint">${escapeHtml(t('admin.ui.shadowPresetHint'))}</span>
          </div>
        </div>
        <div class="ui-shape-preview" data-ui-shape-preview aria-hidden="true">
          <span class="ui-shape-preview-label">${escapeHtml(t('admin.ui.shapePreviewTitle'))}</span>
          <div class="ui-shape-preview-chip"></div>
          <div class="ui-shape-preview-chip ui-shape-preview-chip--soft"></div>
        </div>
        ${`<div class="admin-card-reset" data-ui-reset-wrap="shape"${ui.hasCustomThemeShape ? '' : ' hidden'}><button type="button" class="button-danger" data-ui-reset="shape">${escapeHtml(t('admin.ui.resetShape'))}</button></div>`}
      </div>

      <!-- Типографика и плотность -->
      <div class="admin-card">
        <div class="admin-card-title">${escapeHtml(t('admin.ui.sectionTypography'))}</div>
        <div class="admin-card-subtitle">${escapeHtml(t('admin.ui.sectionTypographyHint'))}</div>
        <div class="admin-typography-fields">
          <div class="admin-form-grid admin-form-grid--gap-12 admin-form-grid--align-start">
            <div class="admin-field-group">
              <label for="ui-fontFamily">${escapeHtml(t('admin.ui.fontFamily'))}</label>
              ${selectPreset('fontFamily', ui.fontFamily, ['inter', 'system', 'serif', 'georgia', 'merriweather', 'rounded', 'mono', 'custom'], {
                inter: t('admin.ui.fontFamilyInter'),
                system: t('admin.ui.fontFamilySystem'),
                serif: t('admin.ui.fontFamilySerif'),
                georgia: t('admin.ui.fontFamilyGeorgia'),
                merriweather: t('admin.ui.fontFamilyMerriweather'),
                rounded: t('admin.ui.fontFamilyRounded'),
                mono: t('admin.ui.fontFamilyMono'),
                custom: t('admin.ui.fontFamilyCustom'),
              })}
              <span class="admin-field-hint">${escapeHtml(t('admin.ui.fontFamilyHint'))}</span>
            </div>
            ${fontUploadField}
          </div>
          <div class="admin-form-grid admin-form-grid--gap-12">
            <div class="admin-field-group">
              <label for="ui-font-size">${escapeHtml(t('admin.ui.fontScale'))}</label>
              ${selectFontSize(ui.fontSize)}
              <span class="admin-field-hint">${escapeHtml(t('admin.ui.fontScaleHint'))}</span>
            </div>
            <div class="admin-field-group">
              <label for="ui-heading-scale">${escapeHtml(t('admin.ui.headingScale'))}</label>
              <input type="range" id="ui-heading-scale" name="headingScale" form="ui-main-form" min="${MIN_HEADING_SCALE}" max="${MAX_HEADING_SCALE}" step="5" value="${ui.headingScale}">
              <span class="admin-field-hint">${escapeHtml(t('admin.ui.headingScaleHint'))} <strong data-ui-range-value="headingScale">${ui.headingScale}</strong>%</span>
            </div>
            <div class="admin-field-group">
              <label for="ui-density">${escapeHtml(t('admin.ui.density'))}</label>
              ${selectPreset('density', ui.density, ['compact', 'normal', 'comfortable'], {
                compact: t('admin.ui.densityCompact'),
                normal: t('admin.ui.densityNormal'),
                comfortable: t('admin.ui.densityComfortable'),
              })}
              <span class="admin-field-hint">${escapeHtml(t('admin.ui.densityHint'))}</span>
            </div>
          </div>
        </div>
        ${`<div class="admin-card-reset" data-ui-reset-wrap="typography"${ui.hasCustomThemeTypography ? '' : ' hidden'}><button type="button" class="button-danger" data-ui-reset="typography">${escapeHtml(t('admin.ui.resetTypography'))}</button></div>`}
      </div>

      </div>

      <!-- Основная форма сохранения: пишет в набор, который открыт, или в основной -->
      <form id="ui-main-form" method="post" action="/admin/settings/ui" data-track-dirty>
        ${csrfHiddenField(csrfToken)}
        <input type="hidden" name="theme" value="${escapeHtml(editedTheme?.id || '')}">
      </form>

      <!-- Кнопка сохранения: подпись говорит, сохранено ли уже и куда уйдёт -->
      <div class="admin-appearance-save">
        <span class="admin-appearance-save-target" data-ui-save-label
          data-clean="${escapeHtml(t('admin.ui.sets.saveClean'))}"
          data-dirty="${escapeHtml(editedTheme ? tp('admin.ui.sets.saveTarget', { name: editedTheme.name }) : t('admin.ui.sets.saveTargetMain'))}">${escapeHtml(t('admin.ui.sets.saveClean'))}</span>
        <button type="submit" form="ui-main-form" class="button button-primary admin-appearance-save-btn" data-ui-save-button>${escapeHtml(t('admin.save'))}</button>
      </div>
    </div>`;
  return pageShell({
    title: editedTheme
      ? tp('admin.ui.sets.editorPageTitle', { name: editedTheme.name })
      : t('admin.ui.sets.editorPageTitleMain'),
    content,
    user,
    stats,
    indexStatus,
    breadcrumbs: [{ label: t('admin.ui.title') }],
    mode: 'admin',
    currentPath: '/admin/appearance',
    csrfToken
  });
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
        <div style="display:flex;align-items:center;gap:10px;padding:10px 14px;cursor:pointer;background:var(--surface)" onclick="var p=this.parentElement;p.dataset.open=p.dataset.open==='1'?'':'1'">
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
            onchange="var f=this.files&&this.files[0],ta=this.form.elements.json;if(f&&ta)f.text().then(function(s){ta.value=s;});">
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

/** Админка → Контент → «Конвертация» (fb2cng): настройки (`FB2CNG_OPTION_DEFS`) + управление самим fbc. */
export function renderAdminConversionCard({ values = {}, templateDefaults = {}, fbc = {}, previewFormats = ['epub2', 'epub3'], fontLabel = (v) => String(v).slice(5), customBase = false, csrfToken = '', error = '' }) {
  const groups = ['text', 'templates', 'fix', 'images', 'fonts', 'css', 'vignettes', 'kindle', 'pdf', 'md'];
  const defs = FB2CNG_OPTION_DEFS.filter((def) => isFb2cngOptionSupported(def));
  const valueLabel = (def, o) => t(`admin.conv.val.${def.key}.${o}`);
  const field = (def) => {
    const id = `fb2cng-${def.key}`;
    const name = `fb2cng_${def.key}`;
    const label = escapeHtml(t(`admin.conv.opt.${def.key}`));
    const v = values[def.key];
    if (def.type === 'bool') {
      return `<label class="admin-checkbox-row" style="display:flex;align-items:center;gap:8px;margin:6px 0">
        <input type="checkbox" id="${id}" name="${name}" value="1" ${v ? 'checked' : ''}> <span>${label}</span></label>`;
    }
    if (def.type === 'font') {
      return `<div class="admin-field-group"><label for="${id}">${label}</label>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <select id="${id}" name="${name}" style="max-width:320px">
            <option value="" ${v ? '' : 'selected'}>${escapeHtml(t('admin.conv.font.none'))}</option>
            ${v ? `<option value="${escapeHtml(v)}" selected>${escapeHtml(fontLabel(v))}</option>` : ''}
          </select>
          <input type="file" accept=".ttf,.otf,font/ttf,font/otf" data-font-upload="${id}" style="max-width:260px">
        </div></div>`;
    }
    if (def.type === 'vignette') {
      const opts = ['off', 'builtin', ...(String(v).startsWith('file:') ? [v] : [])];
      return `<div class="admin-field-group"><label for="${id}">${label}</label>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <select id="${id}" name="${name}" style="max-width:320px">${opts.map((o) =>
            `<option value="${escapeHtml(o)}" ${v === o ? 'selected' : ''}>${escapeHtml(o.startsWith('file:') ? tp('admin.conv.vg.file', { name: o.slice(5) }) : t(`admin.conv.val.vignette.${o}`))}</option>`).join('')}</select>
          <input type="file" accept="image/png,image/jpeg,image/gif,image/webp" data-vg-upload="${id}" style="max-width:260px">
        </div></div>`;
    }
    if (def.type === 'enum') {
      const choices = fb2cngOptionValues(def);
      // a value this fbc does not know (saved under a newer one) is not written — show the effective default
      const sel = choices.includes(v) ? v : def.def;
      return `<div class="admin-field-group"><label for="${id}">${label}</label>
        <select id="${id}" name="${name}" style="max-width:420px">${choices.map((o) =>
          `<option value="${escapeHtml(o)}" ${sel === o ? 'selected' : ''}>${escapeHtml(valueLabel(def, o))}</option>`).join('')}</select></div>`;
    }
    if (def.type === 'text' || def.type === 'css') {
      const shown = v || templateDefaults[def.key] || '';
      const rows = def.type === 'css' ? 16 : 7;
      const hint = def.type === 'css' ? `<div class="muted" style="font-size:12px">${escapeHtml(t('admin.conv.cssHint'))}</div>` : '';
      return `<div class="admin-field-group"><label for="${id}">${label}</label>
        <textarea id="${id}" name="${name}" rows="${rows}" spellcheck="false" autocomplete="off" style="width:100%;max-width:760px;font-family:var(--font-mono, monospace);font-size:13px">${escapeHtml(shown)}</textarea>${hint}</div>`;
    }
    const step = def.type === 'float' ? '0.05' : '1';
    return `<div class="admin-field-group"><label for="${id}">${label}</label>
      <input type="number" id="${id}" name="${name}" value="${escapeHtml(String(v))}" min="${def.min}" max="${def.max}" step="${step}" style="max-width:160px"></div>`;
  };
  const sourceLabel = { env: 'admin.conv.fbc.srcEnv', admin: 'admin.conv.fbc.srcAdmin', bundled: 'admin.conv.fbc.srcBundled' }[fbc.source] || 'admin.conv.fbc.srcBundled';
  const latest = fbc.latest || null;
  const hasUpdate = Boolean(latest && fbc.version && fbc.compare > 0);
  const form = (action, label, extra = '') => `
    <form method="post" action="${action}" style="display:inline" ${extra}>
      ${csrfHiddenField(csrfToken)}
      <button type="submit" class="button admin-compact-btn">${escapeHtml(label)}</button>
    </form>`;
  const fbcBox = `
    <div class="admin-card" id="fbc">
      <div class="admin-card-title">${escapeHtml(t('admin.conv.fbc.title'))}</div>
      <p class="admin-compact-btn" style="margin:4px 0">
        ${escapeHtml(fbc.version ? tp('admin.conv.fbc.installed', { version: fbc.version }) : t('admin.conv.fbc.unknown'))}
        <span class="muted"> · ${escapeHtml(t(sourceLabel))}</span>
      </p>
      ${latest ? `<p class="admin-compact-btn" style="margin:4px 0">${escapeHtml(tp(hasUpdate || !fbc.version ? 'admin.conv.fbc.available' : 'admin.conv.fbc.upToDate', { version: latest.version, date: String(latest.publishedAt || '').slice(0, 10) || '—' }))}</p>` : ''}
      ${fbc.source === 'env' ? `<p class="muted admin-compact-btn">${escapeHtml(t('admin.conv.fbc.envLocked'))}</p>` : ''}
      ${fbc.updateSupported === false ? `<p class="muted admin-compact-btn">${escapeHtml(t('admin.conv.fbc.unsupported'))}</p>` : ''}
      <div class="admin-actions-row" style="gap:8px;flex-wrap:wrap;margin-top:8px">
        ${fbc.updateSupported === false ? '' : form('/admin/conversion/fbc-check', t('admin.conv.fbc.check'))}
        ${fbc.source !== 'env' && fbc.updateSupported !== false && latest && (hasUpdate || !fbc.version)
          ? form('/admin/conversion/fbc-update', tp('admin.conv.fbc.update', { version: latest.version }), `data-confirm="${escapeHtml(tp('admin.conv.fbc.updateConfirm', { version: latest.version }))}"`)
          : ''}
        ${fbc.source === 'admin' ? form('/admin/conversion/fbc-reset', t('admin.conv.fbc.reset'), `data-confirm="${escapeHtml(t('admin.conv.fbc.resetConfirm'))}"`) : ''}
      </div>
      <p class="muted admin-compact-btn" style="margin:8px 0 0">${escapeHtml(t('admin.conv.fbc.hint'))}</p>
    </div>`;
  return `
    ${error ? renderAlert('error', error) : ''}
    ${fbcBox}
    <div class="admin-card" id="conversion">
      <div class="admin-card-title">${escapeHtml(t('admin.conv.settingsTitle'))}</div>
      <p class="muted admin-compact-btn" style="margin:4px 0 12px">${escapeHtml(t('admin.conv.hint'))}</p>
      ${customBase ? `<p class="muted admin-compact-btn">${escapeHtml(t('admin.conv.customBase'))}</p>` : ''}
      <form method="post" action="/admin/conversion">
        ${csrfHiddenField(csrfToken)}
        ${groups.filter((g) => defs.some((d) => d.group === g)).map((g) => `
          <div class="admin-subsection">
            <div class="admin-subsection-title">${escapeHtml(t(`admin.conv.group.${g}`))}</div>
            ${g === 'templates' ? `<p class="muted admin-compact-btn" style="margin:4px 0 8px">${escapeHtml(t('admin.conv.templatesHint'))}</p>` : ''}
            ${g === 'fonts' ? `<p class="muted admin-compact-btn" style="margin:4px 0 8px">${escapeHtml(t('admin.conv.fontsHint'))}</p>
              ${['text', 'head', 'drop'].map((role) => `
                <div class="admin-font-role" data-font-role="${role}" style="margin:10px 0 14px">
                  <div style="font-weight:600;margin-bottom:4px">${escapeHtml(t(`admin.conv.fonts.role.${role}`))}</div>
                  ${defs.filter((d) => d.group === 'fonts' && d.role === role && d.type !== 'font').map(field).join('')}
                  <div class="admin-font-files" data-font-files="${role}" ${values[`font_${role}_family`] === 'custom' ? '' : 'hidden'} style="padding-left:12px;border-left:2px solid var(--border)">
                    ${defs.filter((d) => d.group === 'fonts' && d.role === role && d.type === 'font').map(field).join('')}
                  </div>
                </div>`).join('')}` : defs.filter((d) => d.group === g).map(field).join('')}
          </div>`).join('')}
        <div class="admin-actions-row">
          <button type="submit" class="button">${escapeHtml(t('admin.conv.save'))}</button>
          <button type="submit" name="reset" value="1" class="button">${escapeHtml(t('admin.conv.reset'))}</button>
          <script>
          (function () {
            var m = document.querySelector('meta[name="csrf-token"]');
            ['text', 'head', 'drop'].forEach(function (role) {
              var fam = document.getElementById('fb2cng-font_' + role + '_family');
              var files = document.querySelector('[data-font-files="' + role + '"]');
              if (!fam || !files) return;
              fam.addEventListener('change', function () { files.hidden = fam.value !== 'custom'; });
            });
            document.querySelectorAll('[data-font-upload]').forEach(function (inp) {
              inp.addEventListener('change', function () {
                var f = inp.files && inp.files[0];
                if (!f) return;
                var sel = document.getElementById(inp.dataset.fontUpload);
                f.arrayBuffer().then(function (buf) {
                  return fetch('/admin/conversion/font', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/octet-stream', 'x-csrf-token': m ? m.content : '', 'x-file-name': encodeURIComponent(f.name) },
                    body: buf
                  });
                }).then(function (x) { return x.json(); }).then(function (j) {
                  if (!j.ok) { alert(j.error || 'error'); inp.value = ''; return; }
                  var o = document.createElement('option');
                  o.value = j.token; o.textContent = j.label;
                  sel.appendChild(o); sel.value = j.token;
                }).catch(function (e) { alert(e.message); });
              });
            });
            document.querySelectorAll('[data-vg-upload]').forEach(function (inp) {
              inp.addEventListener('change', function () {
                var f = inp.files && inp.files[0];
                if (!f) return;
                var sel = document.getElementById(inp.dataset.vgUpload);
                var r = new FileReader();
                r.onload = function () {
                  fetch('/admin/conversion/vignette', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'x-csrf-token': m ? m.content : '' },
                    body: JSON.stringify({ data: String(r.result).split(',')[1] || '' })
                  }).then(function (x) { return x.json(); }).then(function (j) {
                    if (!j.ok) { alert(j.error || 'error'); inp.value = ''; return; }
                    var o = document.createElement('option');
                    o.value = j.token; o.textContent = j.label;
                    sel.appendChild(o); sel.value = j.token;
                  }).catch(function (e) { alert(e.message); });
                };
                r.readAsDataURL(f);
              });
            });
          })();
          </script>
        </div>
      </form>
    </div>
    <div class="admin-card" id="conv-preview">
        <div class="admin-card-title">${escapeHtml(t('admin.conv.pv.title'))}</div>
        <p class="muted admin-compact-btn" style="margin:4px 0 8px">${escapeHtml(t('admin.conv.pv.hint'))}</p>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <input type="text" id="conv-pv-book" placeholder="${escapeHtml(t('admin.conv.pv.bookPlaceholder'))}" style="min-width:260px;flex:1 1 260px;max-width:480px" autocomplete="off">
          <select id="conv-pv-format">${previewFormats.map((f) => `<option value="${escapeHtml(f)}">${escapeHtml(FORMAT_LABELS[f] || f.toUpperCase())}</option>`).join('')}</select>
          <button type="button" class="button" id="conv-pv-run">${escapeHtml(t('admin.conv.pv.run'))}</button>
          <span class="muted" id="conv-pv-status" aria-live="polite"></span>
        </div>
        <div id="conv-pv-out" hidden style="margin-top:12px">
          <div id="conv-pv-meta" class="admin-compact-btn" style="display:flex;gap:12px;align-items:flex-start;flex-wrap:wrap"></div>
          <div id="conv-pv-note" class="admin-compact-btn" style="margin:8px 0" hidden data-kindle="${escapeHtml(t('admin.conv.pv.kindleNote'))}" data-download="${escapeHtml(t('admin.conv.pv.download'))}"></div>
          <div style="margin:8px 0"><select id="conv-pv-page" style="max-width:100%"></select></div>
          <iframe id="conv-pv-frame" sandbox="allow-same-origin" title="${escapeHtml(t('admin.conv.pv.title'))}" style="width:100%;max-width:760px;height:560px;border:1px solid var(--border);border-radius:var(--radius);background:#fff"></iframe>
        </div>
        <script>
        (function () {
          var run = document.getElementById('conv-pv-run');
          if (!run) return;
          var st = document.getElementById('conv-pv-status');
          var out = document.getElementById('conv-pv-out');
          var meta = document.getElementById('conv-pv-meta');
          var pageSel = document.getElementById('conv-pv-page');
          var frame = document.getElementById('conv-pv-frame');
          var form = document.querySelector('#conversion form[action="/admin/conversion"]');
          var csrf = document.querySelector('meta[name="csrf-token"]');
          pageSel.addEventListener('change', function () { frame.src = pageSel.value; });
          function esc(s) { var d = document.createElement('div'); d.textContent = s == null ? '' : String(s); return d.innerHTML; }
          run.addEventListener('click', function () {
            var fields = {};
            new FormData(form).forEach(function (v, k) { if (typeof v === 'string') fields[k] = v; });
            run.disabled = true; st.textContent = '…';
            fetch('/admin/conversion/preview', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'x-csrf-token': csrf ? csrf.content : '' },
              body: JSON.stringify({ fields: fields, book: document.getElementById('conv-pv-book').value, format: document.getElementById('conv-pv-format').value })
            }).then(function (r) { return r.json(); }).then(function (j) {
              run.disabled = false;
              if (!j.ok) { st.textContent = j.error || 'error'; out.hidden = true; return; }
              st.textContent = '';
              var h = '';
              if (j.meta.cover) h += '<img src="' + esc(j.meta.cover) + '" alt="" style="height:120px;border-radius:4px">';
              h += '<div><strong>' + esc(j.meta.title) + '</strong>';
              if ((j.meta.authors || []).length) h += '<br>' + esc(j.meta.authors.join(', '));
              if (j.meta.series) h += '<br>' + esc(j.meta.series) + (j.meta.seriesIndex ? ' #' + esc(j.meta.seriesIndex) : '');
              h += '<br><span class="muted">' + esc(j.source) + ' · ' + Math.round(j.meta.size / 1024) + ' KB';
              if (j.kind === 'epub') h += ' · ' + j.pages.length;
              h += '</span></div>';
              meta.innerHTML = h;
              var note = document.getElementById('conv-pv-note');
              if (j.kind === 'kindle' && j.download) {
                note.hidden = false;
                note.innerHTML = esc(note.dataset.kindle) + ' <a href="' + esc(j.download.href) + '" download>' + esc(note.dataset.download) + ' (' + esc(j.download.ext.toUpperCase()) + ', ' + Math.round(j.download.size / 1024) + ' KB)</a>';
              } else { note.hidden = true; note.textContent = ''; }
              pageSel.innerHTML = '';
              j.pages.forEach(function (p, i) {
                var o = document.createElement('option'); o.value = p.href; o.textContent = (i + 1) + '. ' + p.title; pageSel.appendChild(o);
              });
              pageSel.hidden = j.pages.length < 2;
              if (j.kind === 'pdf') frame.removeAttribute('sandbox'); else frame.setAttribute('sandbox', 'allow-same-origin');
              out.hidden = false;
              var first = (j.kind === 'epub' || j.kind === 'kindle') && j.pages.length > 1 ? 1 : 0;
              pageSel.selectedIndex = first; frame.src = j.pages[first].href;
            }).catch(function (e) { run.disabled = false; st.textContent = e.message; });
          });
        })();
        </script>
    </div>`;
}

/** Админка → «Конвертация»: отдельная страница с карточкой fbc / настроек / предпросмотра. */
export function renderAdminConversion({ user, stats, indexStatus, deliveryHtml = '', cardHtml = '', flash = '', csrfToken = '' }) {
  const content = `
    ${flash ? renderAlert('success', flash) : ''}
    <p class="muted" style="margin:0 0 14px">${escapeHtml(t('admin.conv.pageIntro'))}</p>
    ${renderAdminTabs('conversion', [
    { id: 'delivery', label: t('admin.conv.tabDelivery') },
    { id: 'converter', label: t('admin.conv.tabConverter') }
  ])}
    <div class="admin-tab-panel" data-admin-tab-group="conversion" data-admin-tab-panel="delivery" role="tabpanel">
      ${deliveryHtml}
    </div>
    <div class="admin-tab-panel" data-admin-tab-group="conversion" data-admin-tab-panel="converter" role="tabpanel">
      ${cardHtml}
    </div>`;
  return pageShell({
    title: t('admin.conv.pageTitle'),
    content,
    user,
    stats,
    indexStatus,
    breadcrumbs: [{ label: t('admin.badge'), href: '/admin' }, { label: t('admin.conv.pageTitle') }],
    mode: 'admin',
    currentPath: '/admin/conversion',
    csrfToken
  });
}

/** «Конвертация» → «Скачивание»: какие форматы предлагать, как называть файлы, что делать с WebP в FB2. */
export function renderAdminDeliveryCard({ disabledDownloadFormatSet = new Set(), downloadFilenameStyle = 'translit-full', fb2WebpMode = 'keep', csrfToken = '' }) {
  const downloadFormatChips = getConfiguredDownloadFormats().map((code) => {
    const checked = !disabledDownloadFormatSet.has(code);
    const label = FORMAT_LABELS[code] || code.toUpperCase();
    return `
      <label class="admin-chip-toggle" title="${escapeHtml(code)}">
        <input type="checkbox" name="enabled_download_format" value="${escapeHtml(code)}" ${checked ? 'checked' : ''}>
        <span>${escapeHtml(label)}</span>
      </label>`;
  }).join('');

  return `
    <form method="POST" action="/admin/conversion/delivery" data-track-dirty>
      ${csrfHiddenField(csrfToken)}
      <div class="admin-card" id="delivery">
        <div class="admin-card-title">${escapeHtml(t('admin.conv.deliveryTitle'))}</div>
        <p class="muted admin-compact-btn" style="margin:4px 0 12px">${escapeHtml(t('admin.conv.deliveryHint'))}</p>
        <div class="admin-subsection">
          <div class="admin-subsection-title" style="display:flex;align-items:center;gap:12px">
            ${escapeHtml(t('admin.content.downloadSection'))}
            <label style="font-size:13px;font-weight:400;display:flex;align-items:center;gap:4px">
              <input type="checkbox" id="download-format-toggle-all" title="${escapeHtml(t('admin.content.toggleAll'))}">
              <span class="muted">${escapeHtml(t('admin.content.toggleAll'))}</span>
            </label>
          </div>
          <p class="muted admin-compact-btn" style="margin:4px 0 12px;">${escapeHtml(t('admin.content.downloadHint'))}</p>
          ${config.fb2cngPath ? '' : `<p class="muted admin-compact-btn" style="margin:0 0 12px;">${escapeHtml(t('admin.content.downloadFb2cngHint'))}</p>`}
          <div class="admin-chip-group">${downloadFormatChips}</div>
        </div>
        <div class="admin-subsection">
          <div class="admin-subsection-title">${escapeHtml(t('admin.content.filenameSection'))}</div>
          <p class="muted admin-compact-btn" style="margin:4px 0 12px;">${escapeHtml(t('admin.content.filenameHint'))}</p>
          <div class="admin-field-group">
            <label for="download-filename-style">${escapeHtml(t('admin.content.filenameLabel'))}</label>
            <select id="download-filename-style" name="download_filename_style" style="max-width:420px">
              ${DOWNLOAD_FILENAME_STYLES.map((style) => `
                <option value="${escapeHtml(style)}" ${downloadFilenameStyle === style ? 'selected' : ''}>${escapeHtml(t(`admin.content.filename.${style}`))}</option>
              `).join('')}
            </select>
          </div>
        </div>
        <div class="admin-subsection">
          <div class="admin-subsection-title">${escapeHtml(t('admin.content.webpSection'))}</div>
          <p class="muted admin-compact-btn" style="margin:4px 0 12px;">${escapeHtml(t('admin.content.webpHint'))}</p>
          <div class="admin-field-group">
            <label for="fb2-webp-images">${escapeHtml(t('admin.content.webpLabel'))}</label>
            <select id="fb2-webp-images" name="fb2_webp_images" style="max-width:420px">
              ${FB2_WEBP_MODES.map((mode) => `
                <option value="${escapeHtml(mode)}" ${fb2WebpMode === mode ? 'selected' : ''}>${escapeHtml(t(`admin.content.webp.${mode}`))}</option>
              `).join('')}
            </select>
          </div>
        </div>
        <div class="admin-actions-row">
          <button type="submit" class="button button-primary">${escapeHtml(t('admin.save'))}</button>
        </div>
      </div>
    </form>
    <script>
      document.getElementById('download-format-toggle-all')?.addEventListener('change', function() {
        document.querySelectorAll('input[name="enabled_download_format"]').forEach(cb => { cb.checked = this.checked; });
      });
      document.querySelectorAll('input[name="enabled_download_format"]').forEach(cb => {
        cb.addEventListener('change', updateGlobalDownloadFormatToggle);
      });
      function updateGlobalDownloadFormatToggle() {
        const all = document.querySelectorAll('input[name="enabled_download_format"]');
        const checked = [...all].filter(c => c.checked).length;
        const globalToggle = document.getElementById('download-format-toggle-all');
        if (globalToggle) {
          globalToggle.checked = checked === all.length;
          globalToggle.indeterminate = checked > 0 && checked < all.length;
        }
      }
      updateGlobalDownloadFormatToggle();
    </script>`;
}
