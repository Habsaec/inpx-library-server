function attachSidecarDiagnostics() {
  const root = document.querySelector('[data-sidecar-diagnostics]');
  if (!root) return;
  const bookInput = root.querySelector('[data-sidecar-book-id]');
  const authorInput = root.querySelector('[data-sidecar-author-name]');
  const out = root.querySelector('[data-sidecar-output]');
  const btnBook = root.querySelector('[data-sidecar-check-book]');
  const btnAuthor = root.querySelector('[data-sidecar-check-author]');
  if (!bookInput || !authorInput || !out || !btnBook || !btnAuthor) return;

  const setOut = (value) => {
    out.textContent = String(value || '');
  };

  const run = async (kind) => {
    const isBook = kind === 'book';
    const value = String(isBook ? bookInput.value : authorInput.value).trim();
    if (!value) {
      setOut(isBook ? uiT('app.sidecarCheckBookHint') : uiT('app.sidecarCheckAuthorHint'));
      return;
    }
    btnBook.disabled = true;
    btnAuthor.disabled = true;
    setOut(uiT('app.sidecarChecking'));
    try {
      const url = isBook
        ? `/api/admin/sidecar/book/${encodeURIComponent(value)}`
        : `/api/admin/sidecar/author?name=${encodeURIComponent(value)}`;
      const res = await fetch(url, { credentials: 'same-origin' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setOut(JSON.stringify({ ok: false, status: res.status, ...data }, null, 2));
        return;
      }
      setOut(JSON.stringify(data, null, 2));
    } catch (error) {
      setOut(`Ошибка запроса: ${error.message}`);
    } finally {
      btnBook.disabled = false;
      btnAuthor.disabled = false;
    }
  };

  btnBook.addEventListener('click', () => { run('book'); });
  btnAuthor.addEventListener('click', () => { run('author'); });
  bookInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      run('book');
    }
  });
  authorInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      run('author');
    }
  });
}

function levelBadgeCls(level) {
  return level === 'error' ? 'event-level-error' : level === 'warn' ? 'event-level-warn' : 'event-level-info';
}

function formatEventDetails(details) {
  const looksLikeTimestamp = (value) => {
    const s = String(value || '').trim();
    return Boolean(s) && (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(s) || /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s));
  };
  const formatDetailValue = (value) => {
    if (looksLikeTimestamp(value)) {
      return formatEventCreatedAt(value);
    }
    if (value && typeof value === 'object') {
      try {
        return JSON.stringify(value);
      } catch {
        return String(value);
      }
    }
    return String(value);
  };
  if (!details) return '';
  try {
    const parsed = JSON.parse(details);
    return Object.entries(parsed).map(([key, value]) => `${escapeHtml(key)}: ${escapeHtml(formatDetailValue(value))}`).join(' · ');
  } catch {
    return escapeHtml(String(details));
  }
}

function normalizeIsoUtcTimestamp(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (raw.includes('T') && (raw.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(raw))) {
    return raw;
  }
  if (raw.includes(' ')) {
    return `${raw.replace(' ', 'T')}Z`;
  }
  return raw;
}

function localizeAdminTimes() {
  const times = document.querySelectorAll('time[data-admin-local]');
  if (!times.length) return;
  const locale = getUiLocale() === 'en' ? 'en-US' : 'ru-RU';
  const date = { day: 'numeric', month: 'short', year: 'numeric' };
  const day = new Intl.DateTimeFormat(locale, date);
  const moment = new Intl.DateTimeFormat(locale, { ...date, hour: '2-digit', minute: '2-digit' });
  for (const time of times) {
    const stamp = Date.parse(time.dateTime);
    if (Number.isFinite(stamp)) time.textContent = (time.dataset.adminLocal === 'date' ? day : moment).format(stamp);
  }
}

function formatEventCreatedAt(value) {
  const iso = normalizeIsoUtcTimestamp(value);
  if (!iso) return uiT('common.dash');
  try {
    const loc = getUiLocale() === 'en' ? 'en-US' : 'ru-RU';
    return new Date(iso).toLocaleString(loc, {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    });
  } catch {
    return String(value || uiT('common.dash'));
  }
}

function renderEventsListInnerHtml(events) {
  const list = events || [];
  const freshestId = list[0]?.id;
  const rows = list.map((event) => {
    const err = event.level === 'error';
    const fresh = event.id === freshestId;
    const iso = normalizeIsoUtcTimestamp(event.createdAt);
    return `<div class="admin-events-row admin-events-grid-row ${err ? 'event-error' : ''} ${fresh ? 'event-fresh' : ''}">
            <time class="admin-event-time muted" data-admin-local="datetime" datetime="${escapeHtml(iso)}">${escapeHtml(formatEventCreatedAt(event.createdAt))}</time>
            <span class="event-level-badge ${levelBadgeCls(event.level)}">${escapeHtml(String(event.level || '').toUpperCase())}</span>
            <span class="admin-event-category">${escapeHtml(String(event.category || ''))}</span>
            <div class="admin-event-body">
              <span class="admin-events-message">${escapeHtml(String(event.message || ''))}</span>
              ${event.details ? `<div class="admin-event-meta"><span class="muted">${formatEventDetails(event.details)}</span></div>` : ''}
            </div>
          </div>`;
  }).join('');
  return rows || `<div class="muted admin-events-empty">${escapeHtml(uiT('admin.events.empty'))}</div>`;
}

const _sparklineSizes = new WeakMap();
let _sparklineResizeObs = null;

function _ensureSparklineResizeObs() {
  if (_sparklineResizeObs || typeof ResizeObserver === 'undefined') return;
  _sparklineResizeObs = new ResizeObserver((entries) => {
    for (const entry of entries) {
      const svg = entry.target;
      if (!svg) continue;
      const w = Math.round(entry.contentRect.width) || Math.round(svg.clientWidth) || 400;
      const h = Math.round(entry.contentRect.height) || Math.round(svg.clientHeight) || 48;
      _sparklineSizes.set(svg, { w, h });
    }
  });
}

async function pollOperationsDashboard() {
  const dashboard = document.querySelector('[data-operations-dashboard]');
  if (!dashboard) {
    return;
  }
  let timerId = 0;
  const clearTimer = () => { if (timerId) { clearTimeout(timerId); timerId = 0; } };
  const SPARK_HISTORY_POINTS = 30;
  const cpuHistory = new Array(SPARK_HISTORY_POINTS).fill(0);
  const memHistory = new Array(SPARK_HISTORY_POINTS).fill(0);
  const pushSparkHistory = (arr, value) => {
    if (!Number.isFinite(value)) return;
    arr.push(Math.max(0, Math.min(100, Number(value))));
    arr.shift();
  };
  const observedSvgs = new Set();
  const cleanupObserved = () => {
    for (const svg of observedSvgs) {
      if (_sparklineResizeObs) _sparklineResizeObs.unobserve(svg);
    }
    observedSvgs.clear();
  };
  const onPageHide = () => { clearTimer(); cleanupObserved(); };
  window.addEventListener('pagehide', onPageHide, { once: true });

  const renderSparkline = (field, values) => {
    const svg = document.querySelector(`[data-operations-field="${field}"]`);
    if (!svg) return;
    const LINES_COUNT = 2;
    /* Фактические размеры SVG кэшируются; ResizeObserver обновляет при resize. */
    let size = _sparklineSizes.get(svg);
    if (!size) {
      const rect = svg.getBoundingClientRect();
      size = { w: Math.round(rect.width) || 400, h: Math.round(rect.height) || 48 };
      _sparklineSizes.set(svg, size);
      _ensureSparklineResizeObs();
      if (_sparklineResizeObs) {
        _sparklineResizeObs.observe(svg);
        observedSvgs.add(svg);
      }
    }
    const H = size.h;
    const TOTAL_W = size.w;
    const PAD = 34;
    const Y_INSET = 8;
    const GRAPH_W = Math.max(50, TOTAL_W - PAD);
    const plotH = Math.max(16, H - Y_INSET * 2);
    if (!values || values.length < 2) {
      svg.setAttribute('viewBox', `0 0 ${TOTAL_W} ${H}`);
      svg.innerHTML = '';
      return;
    }
    /* Autoscale Y: округляем max до кратного 5, минимум 10%. */
    let maxVal = values[0];
    for (let i = 1; i < values.length; i++) {
      if (values[i] > maxVal) maxVal = values[i];
    }
    const currentMaxY = Math.max(10, Math.ceil(maxVal / 5) * 5);
    /* 3 отметки (max / mid / 0) с inset, чтобы 100% и 0% не резались об край. */
    const grid = [];
    for (let i = 0; i <= LINES_COUNT; i++) {
      const y = Y_INSET + (plotH / LINES_COUNT) * i;
      const pct = Math.round(currentMaxY - (i * (currentMaxY / LINES_COUNT)));
      grid.push(`<text class="spark-label" x="${PAD - 4}" y="${y}" dy="0.35em">${pct}%</text>`);
      grid.push(`<line class="spark-grid" x1="${PAD}" y1="${y}" x2="${TOTAL_W}" y2="${y}"/>`);
    }
    /* Разделительная линия между шкалой и графиком. */
    const plotBottom = Y_INSET + plotH;
    grid.push(`<line class="spark-axis" x1="${PAD}" y1="${Y_INSET}" x2="${PAD}" y2="${plotBottom}"/>`);
    const stepX = GRAPH_W / (SPARK_HISTORY_POINTS - 1);
    const points = values.map((v, i) => {
      const x = PAD + i * stepX;
      const y = plotBottom - (v / currentMaxY) * plotH;
      return `${x.toFixed(2)} ${y.toFixed(2)}`;
    });
    const linePath = `M ${points.join(' L ')}`;
    const fillPath = `${linePath} L ${TOTAL_W} ${plotBottom} L ${PAD} ${plotBottom} Z`;
    svg.setAttribute('viewBox', `0 0 ${TOTAL_W} ${H}`);
    svg.innerHTML = `${grid.join('')}<path class="spark-fill" d="${fillPath}"></path><path class="spark-line" d="${linePath}"></path>`;
  };
  /* Статистика под графиком отключена — данные видны в заголовке тайла. */
  const renderSparkStats = (field) => {
    const el = document.querySelector(`[data-operations-field="${field}"]`);
    if (el) el.innerHTML = '';
  };

  const refresh = async () => {
    clearTimer();
    if (!dashboard.isConnected) { cleanupObserved(); return; }
    try {
      const response = await fetch('/api/operations', { credentials: 'same-origin' });
      if (!response.ok) {
        timerId = window.setTimeout(scheduleRefresh, 2000);
        return;
      }

      const payload = await response.json();
      const { operations, indexStatus } = payload;
      const actionStates = {
        reindex: Boolean(operations.reindexRunning || indexStatus.active),
        'reindex-toggle-pause': !Boolean(indexStatus.active),
        'reindex-stop': !Boolean(indexStatus.active),
        repair: Boolean(operations.repairRunning),
        'fts-rebuild': Boolean(operations.ftsRebuildRunning || indexStatus.active),
        'sidecar-rebuild': Boolean(operations.sidecarRunning),
        'cache-clear': false,
        'events-retain': false
      };
      const loc = getUiLocale() === 'en' ? 'en-US' : 'ru-RU';
      const mb = (Number(operations.cacheApproxBytes) || 0) / 1024 / 1024;
      /* CPU: оба значения (% от всех ядер / % от одного ядра). */
      const cpuAll = Number(operations.cpuAll ?? operations.cpuPercent);
      const cpuSingle = Number(operations.cpuSingle);
      /* «Память приложения» = RSS (как в htop / диспетчере задач), а не V8 heap.
         Heap показывает только JS-объекты (~5% от реального потребления у нас),
         основная масса сидит в нативной памяти SQLite page cache. */
      const rssMb = Number(operations.memoryMB);
      const systemMb = Number(operations.systemMemoryMB);
      const memPct = Number.isFinite(rssMb) && Number.isFinite(systemMb) && systemMb > 0
        ? Math.max(0, Math.min(100, (rssMb / systemMb) * 100))
        : 0;
      const diskTotalMb = Number(operations.diskTotalMB);
      const diskFreeMb = Number(operations.diskFreeMB);
      /* «База данных»: размер файла + цветной стэковый бар разбивки по категориям.
         Бар — это структура (что внутри), а не «процент диска» (всегда был ~0). */
      const dbBytes = Number(operations.dbSizeBytes);
      const dbMb = Number.isFinite(dbBytes) && dbBytes > 0 ? dbBytes / 1024 / 1024 : NaN;
      const diskUsedMb = Number.isFinite(diskTotalMb) && Number.isFinite(diskFreeMb)
        ? Math.max(0, diskTotalMb - diskFreeMb)
        : NaN;
      const diskTotalGb = Number.isFinite(diskTotalMb) ? diskTotalMb / 1024 : NaN;
      const diskFreeGb = Number.isFinite(diskFreeMb) ? diskFreeMb / 1024 : NaN;
      const uptimeSec = Math.max(0, Math.floor(Number(operations.uptimeSeconds) || 0));
      const upDays = Math.floor(uptimeSec / 86400);
      const upHrs = Math.floor((uptimeSec % 86400) / 3600);
      const upMin = Math.floor((uptimeSec % 3600) / 60);
      const upText = upDays
        ? `${upDays}d ${upHrs}h ${upMin}m`
        : upHrs
          ? `${upHrs}h ${upMin}m`
          : `${upMin}m`;
      /* Живые библиотечные счётчики наверху дашборда (книги/авторы/серии/скрытые/последняя индексация).
         Сервер кладёт их в operations.{totalBooks,totalAuthors,totalSeries,suppressedCount,lastIndexImported,lastIndexUnique} —
         без этого панель показывала бы значения, замороженные на момент server-side рендера. */
      const lastImported = Math.max(0, Math.floor(Number(operations.lastIndexImported) || 0));
      const lastUnique = Math.max(0, Math.floor(Number(operations.lastIndexUnique) || 0));
      /* Дата последней индексации переживает рестарт. Источники важнее meta indexed_at:
         max по scanReport.lastSuccessAt (как на /admin/sources) → lastIndexedAt источника → meta. */
      const lastIndexedDate = (() => {
        const parseTs = (value) => { const ts = Date.parse(String(value || '')); return Number.isFinite(ts) ? ts : 0; };
        const sourceScanTs = (operations.sources || []).reduce((max, source) => {
          const ts = parseTs(source?.scanReport?.lastSuccessAt || source?.lastIndexedAt || '');
          return ts > max ? ts : max;
        }, 0);
        const ts = Math.max(sourceScanTs, parseTs(operations.lastIndexedAt));
        if (!ts) return '';
        try { return new Date(ts).toLocaleDateString(loc, { day: 'numeric', month: 'short', year: 'numeric' }); } catch { return ''; }
      })();
      const lastIndexText = (lastImported > 0 || lastUnique > 0)
        ? uiTp('admin.statsLastIndex', { imported: lastImported.toLocaleString(loc), unique: lastUnique.toLocaleString(loc) })
        : lastIndexedDate
          ? uiTp('admin.statsLastIndexAt', { date: lastIndexedDate })
          : uiT('admin.statsLastIndexEmpty');
      const ftsSnap = operations.ftsStatus || (indexStatus && indexStatus.ftsStatus) || {};
      let ftsSt = ftsSnap.status || '';
      if (operations.ftsRebuildRunning) ftsSt = 'rebuilding';
      const ftsStatusText = ftsSt === 'ok' ? uiT('admin.ftsStatusOk')
        : ftsSt === 'dirty' ? uiT('admin.ftsStatusDirty')
          : ftsSt === 'rebuilding' ? uiT('admin.ftsStatusRebuilding')
            : ftsSt === 'desynced' ? uiT('admin.ftsStatusDesynced')
              : ftsSt === 'empty' ? uiT('admin.ftsStatusEmpty')
                : uiT('admin.ftsStatusUnknown');
      const ftsTip = uiTp('admin.ftsStatusTip', {
        books: Number(ftsSnap.booksCount) || 0,
        fts: Number(ftsSnap.ftsDocCount) || 0
      });
      const operationsFields = {
        statsBooks: uiCountLabel('book', Number(operations.totalBooks) || 0),
        statsAuthors: uiCountLabel('author', Number(operations.totalAuthors) || 0),
        statsSeries: uiCountLabel('series', Number(operations.totalSeries) || 0),
        statsSuppressed: uiTp('admin.statsSuppressed', { n: (Number(operations.suppressedCount) || 0).toLocaleString(loc) }),
        statsDeleted: uiTp('admin.statsDeleted', { n: (Number(operations.deletedCount) || 0).toLocaleString(loc) }),
        statsLastIndex: lastIndexText,
        ftsStatus: ftsStatusText,
        appVersion: 'v' + (operations.appVersion || '?'),
        lastRepairAt: `${uiT('app.lastRepair')} ${operations.lastRepairAt || uiT('common.dash')}`,
        lastRepairError: operations.lastRepairError || '',
        cacheCountInline: `${uiCountLabel('record', operations.cacheCount)} · ${mb.toLocaleString(loc, { maximumFractionDigits: 1, minimumFractionDigits: 1 })} ${uiT('app.unitMb')}`,
        /* CPU: «% всей машины · % на ядро», как в серверном рендере; полоска и график — % одного ядра. */
        monitorCpu: (() => {
          const fmt = (n) => (Number.isFinite(n) ? n.toLocaleString(loc, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : uiT('common.dash'));
          return `${fmt(cpuAll)}% · ${fmt(cpuSingle)}% ${uiT('admin.monitor.cpuSingleSuffix')}`;
        })(),
        /* RSS как для тайла «Память приложения». Авто-единицы + «из X ГБ». */
        monitorMem: (() => {
          if (!Number.isFinite(rssMb)) return uiT('common.dash');
          const cur = rssMb >= 1024
            ? `${(rssMb / 1024).toLocaleString(loc, { maximumFractionDigits: 2, minimumFractionDigits: 2 })} ${uiT('common.unitGB') || uiT('app.unitGb')}`
            : `${rssMb.toLocaleString(loc, { maximumFractionDigits: 0 })} ${uiT('common.unitMB')}`;
          if (!Number.isFinite(systemMb) || systemMb <= 0) return cur;
          const totalStr = systemMb >= 1024
            ? `${(systemMb / 1024).toLocaleString(loc, { maximumFractionDigits: 1, minimumFractionDigits: 1 })} ${uiT('common.unitGB') || uiT('app.unitGb')}`
            : `${systemMb.toLocaleString(loc, { maximumFractionDigits: 0 })} ${uiT('common.unitMB')}`;
          return `${cur} ${uiTp('admin.monitor.memOfTotal', { total: totalStr })}`;
        })(),
        /* «База данных»: размер файла. При >1 ГБ показываем в ГБ. */
        monitorDb: Number.isFinite(dbMb)
          ? (dbMb >= 1024
            ? `${(dbMb / 1024).toLocaleString(loc, { maximumFractionDigits: 2, minimumFractionDigits: 2 })} ${uiT('common.unitGB') || uiT('app.unitGb')}`
            : `${dbMb.toLocaleString(loc, { maximumFractionDigits: 1, minimumFractionDigits: 1 })} ${uiT('common.unitMB')}`)
          : uiT('common.dash'),
        /* monitorDisk теперь обновляется отдельным блоком ниже (Used/Free/Total). */
        uptime: uiTp('admin.uptime', { s: upText }),
        monitorUsers: `${uiT('admin.monitor.users')}: ${uiTp('admin.monitor.usersFmt', {
          total: (Number(operations.totalUsers) || 0).toLocaleString(loc),
          online: (Number(operations.onlineUsers) || 0).toLocaleString(loc)
        })}`
      };

      for (const [field, value] of Object.entries(operationsFields)) {
        const node = document.querySelector(`[data-operations-field="${field}"]`);
        if (!node) {
          continue;
        }
        node.textContent = value;
        if (field === 'lastRepairError') {
          node.style.display = value ? '' : 'none';
        }
        if (field === 'ftsStatus') {
          node.title = ftsTip;
          node.dataset.ftsStatus = ftsSt;
          node.classList.toggle('admin-chip--warn', ftsSt === 'dirty' || ftsSt === 'desynced' || ftsSt === 'rebuilding' || Boolean(operations.ftsRebuildRunning));
        }
      }

      const monitorBars = {
        /* CPU-полоска опирается на cpuSingle: 1 ядро = реальный лимит для нашей синхронной нагрузки. */
        monitorCpuBar: Number.isFinite(cpuSingle) ? Math.max(0, Math.min(100, cpuSingle)) : 0,
        monitorMemBar: memPct,
        monitorDiskBar: Number.isFinite(diskUsedMb) && Number.isFinite(diskTotalMb) && diskTotalMb > 0
          ? Math.max(0, Math.min(100, (diskUsedMb / diskTotalMb) * 100))
          : 0
      };

      /* Перестраиваем разбивку БД (стэковый бар + легенда) если данные пришли. */
      const dbBreakdown = operations.dbBreakdown;
      if (dbBreakdown && Array.isArray(dbBreakdown.segments)) {
        const fmtSize = (bytes) => {
          const n = Number(bytes) || 0;
          if (n >= 1024 * 1024 * 1024) return `${(n / (1024*1024*1024)).toLocaleString(loc, { maximumFractionDigits: 2, minimumFractionDigits: 2 })} ${uiT('common.unitGB') || uiT('app.unitGb')}`;
          if (n >= 1024 * 1024) return `${(n / (1024*1024)).toLocaleString(loc, { maximumFractionDigits: 1, minimumFractionDigits: 1 })} ${uiT('common.unitMB')}`;
          if (n >= 1024) return `${(n / 1024).toLocaleString(loc, { maximumFractionDigits: 1, minimumFractionDigits: 1 })} ${uiT('common.unitKB') || 'KB'}`;
          return `${n} B`;
        };
        const stackEl = document.querySelector('[data-operations-field="monitorDbStack"]');
        if (stackEl) {
          stackEl.innerHTML = dbBreakdown.segments.map((s) => {
            const label = uiT('admin.monitor.dbSeg.' + s.key) || s.key;
            const size = fmtSize(s.bytes);
            return `<span class="db-seg db-seg-${escapeHtml(s.key)}" style="width:${Number(s.pct).toFixed(2)}%" title="${escapeHtml(label)}: ${escapeHtml(size)}"></span>`;
          }).join('');
        }
        const legendEl = document.querySelector('[data-operations-field="monitorDbLegend"]');
        if (legendEl) {
          legendEl.innerHTML = dbBreakdown.segments.map((s) => {
            const label = uiT('admin.monitor.dbSeg.' + s.key) || s.key;
            const size = fmtSize(s.bytes);
            return `<span class="db-legend-item"><i class="db-seg-dot db-seg-${escapeHtml(s.key)}"></i><span class="db-legend-label">${escapeHtml(label)}</span><span class="db-legend-size muted">${escapeHtml(size)}</span></span>`;
          }).join('');
        }
      }
      /* Тот же градиент severity, что и на сервере: зелёный → жёлтый (0–70%) → красный (70–100%).
         Используется и для полосок (линейная заливка), и для donut-индикатора диска (solid stroke). */
      const monitorSeverityRgb = (pct) => {
        const p = Math.max(0, Math.min(100, Number(pct) || 0));
        const c0 = { r: 63, g: 185, b: 94 };
        const c1 = { r: 226, g: 187, b: 79 };
        const c2 = { r: 217, g: 80, b: 80 };
        const lerp = (a, b, t) => Math.round(a + (b - a) * t);
        if (p <= 70) {
          const t = p / 70;
          return { r: lerp(c0.r, c1.r, t), g: lerp(c0.g, c1.g, t), b: lerp(c0.b, c1.b, t) };
        }
        const t = (p - 70) / 30;
        return { r: lerp(c1.r, c2.r, t), g: lerp(c1.g, c2.g, t), b: lerp(c1.b, c2.b, t) };
      };
      const monitorSeverityColor = (pct) => {
        const out = monitorSeverityRgb(pct);
        return `rgb(${out.r}, ${out.g}, ${out.b})`;
      };
      const monitorBarGradient = (pct) => {
        const out = monitorSeverityRgb(pct);
        return `linear-gradient(90deg, rgb(63, 185, 94) 0%, rgb(${out.r}, ${out.g}, ${out.b}) 100%)`;
      };
      for (const [field, pct] of Object.entries(monitorBars)) {
        const bar = document.querySelector(`[data-operations-field="${field}"]`);
        if (!bar) continue;
        bar.style.width = `${pct.toFixed(1)}%`;
        bar.style.background = monitorBarGradient(pct);
      }
      pushSparkHistory(cpuHistory, monitorBars.monitorCpuBar);
      pushSparkHistory(memHistory, monitorBars.monitorMemBar);
      renderSparkline('monitorCpuSpark', cpuHistory);
      renderSparkline('monitorMemSpark', memHistory);
      renderSparkStats('monitorCpuStats', cpuHistory);
      renderSparkStats('monitorMemStats', memHistory);

      /* Диск: процент справа, толстая полоса с градиентом + три статистики снизу.
         monitorDiskBar — уже занятая в monitorBars-цикле, она апдейтит .disk-bar-fill
         (width + background) автоматически по полю data-operations-field. Здесь
         только цифра процента и три текстовые статистики. */
      const diskPctVal = monitorBars.monitorDiskBar;
      const diskPctEl = document.querySelector('[data-operations-field="monitorDiskPct"]');
      if (diskPctEl) diskPctEl.textContent = `${diskPctVal.toFixed(0)}%`;
      const fmtDisk = (mb) => {
        if (!Number.isFinite(mb)) return uiT('common.dash');
        if (mb >= 1024) return `${(mb / 1024).toLocaleString(loc, { maximumFractionDigits: 1, minimumFractionDigits: 1 })} ${uiT('common.unitGB') || uiT('app.unitGb')}`;
        return `${mb.toLocaleString(loc, { maximumFractionDigits: 0 })} ${uiT('common.unitMB')}`;
      };
      const diskStats = [
        { sel: 'monitorDiskUsed',  label: uiT('admin.monitor.diskUsedLabel'),  value: fmtDisk(diskUsedMb) },
        { sel: 'monitorDiskFree',  label: uiT('admin.monitor.diskFreeLabel'),  value: fmtDisk(diskFreeMb) },
        { sel: 'monitorDiskTotal', label: uiT('admin.monitor.diskTotalLabel'), value: fmtDisk(diskTotalMb) }
      ];
      for (const s of diskStats) {
        const el = document.querySelector(`[data-operations-field="${s.sel}"]`);
        if (!el) continue;
        el.innerHTML = `<span class="muted">${escapeHtml(s.label)}</span><strong>${escapeHtml(s.value)}</strong>`;
      }

      const operationButtons = [...document.querySelectorAll('[data-operation-action]')];
      for (const button of operationButtons) {
        const action = button.dataset.operationAction;
        const running = Boolean(actionStates[action]);
        const label = button.dataset.operationLabel || button.textContent;
        button.disabled = running;
        if (action === 'reindex-toggle-pause') {
          const paused = Boolean(indexStatus.pauseRequested || indexStatus.paused);
          button.dataset.reindexPaused = paused ? '1' : '0';
          button.dataset.operationLabel = paused ? uiT('app.adminIndexResumeLabel') : uiT('app.adminIndexPauseLabel');
          button.textContent = paused ? uiT('app.adminIndexResume') : uiT('app.adminIndexPause');
        } else if (action === 'reindex-stop') {
          button.textContent = label;
        } else {
          button.textContent = running ? uiT('app.running') : label;
        }
      }

      const activeNode = document.querySelector('[data-index-field="active"]');
      if (activeNode) activeNode.textContent = indexStatus.active ? uiT('app.indexActive') : uiT('app.indexIdle');

      document.querySelectorAll('[data-index-field="indexedAt"]').forEach((node) => {
        node.textContent = uiT('app.lastIndexedLabel') + ' ' + (indexStatus.indexedAt ? new Date(indexStatus.indexedAt).toLocaleString(loc, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : uiT('common.dash'));
      });

      const errorNode = document.querySelector('[data-index-field="error"]');
      if (errorNode) {
        if (indexStatus.error) {
          errorNode.textContent = uiT('app.errorPrefix') + ' ' + indexStatus.error;
          errorNode.style.display = '';
        } else {
          errorNode.style.display = 'none';
        }
      }

      const stageNode = document.querySelector('[data-index-field="currentArchive"]');
      if (stageNode) {
        const line = indexStatus.active ? formatIndexArchiveLine(indexStatus).trim() : '';
        stageNode.textContent = line;
      }

    } catch (error) {
      console.error(error);
    }
    timerId = window.setTimeout(scheduleRefresh, 2000);
  };

  const scheduleRefresh = () => {
    clearTimer();
    if (document.visibilityState === 'visible') { refresh(); } else {
      const onVisible = () => { document.removeEventListener('visibilitychange', onVisible); scheduleRefresh(); };
      document.addEventListener('visibilitychange', onVisible);
    }
  };

  refresh();
}

async function pollAdminEventsPage() {
  const pageRoot = document.querySelector('[data-admin-events-page]');
  if (!pageRoot) {
    return;
  }

  const eventsList = document.querySelector('[data-events-list]');
  const totalEl = document.querySelector('[data-admin-events-total]');
  let latestEvents = [];
  let latestTotal = null;
  let _lastEventsSig = '';
  const renderEventsPayload = (events, total = null) => {
    const sig = (events[0]?.id || '') + ':' + (events.length) + ':' + (total ?? '');
    if (sig === _lastEventsSig) return;
    _lastEventsSig = sig;
    if (eventsList) {
      eventsList.innerHTML = renderEventsListInnerHtml(events || []);
    }
    if (totalEl && total != null) {
      totalEl.textContent = uiCountLabel('record', total);
    }
  };

  const startPolling = () => {
    let timerId = 0;
    const clearTimer = () => { if (timerId) { clearTimeout(timerId); timerId = 0; } };
    window.addEventListener('pagehide', clearTimer, { once: true });
    const refresh = async () => {
      clearTimer();
      if (!pageRoot.isConnected) return;
      try {
        const q = window.location.search || '';
        const response = await fetch(`/api/admin/system-events${q}`, { credentials: 'same-origin' });
        if (!response.ok) {
          timerId = window.setTimeout(scheduleRefresh, 2000);
          return;
        }
        const data = await response.json();
        latestEvents = Array.isArray(data.events) ? data.events : [];
        latestTotal = Number.isFinite(data.total) ? data.total : latestEvents.length;
        renderEventsPayload(latestEvents, latestTotal);
      } catch (error) {
        console.error(error);
      }
      timerId = window.setTimeout(scheduleRefresh, 2000);
    };

    const scheduleRefresh = () => {
      clearTimer();
      if (document.visibilityState === 'visible') {
        refresh();
      } else {
        const onVisible = () => {
          document.removeEventListener('visibilitychange', onVisible);
          scheduleRefresh();
        };
        document.addEventListener('visibilitychange', onVisible);
      }
    };

    refresh();
  };

  if (typeof EventSource !== 'function') {
    startPolling();
    return;
  }

  let fallbackStarted = false;
  const q = window.location.search || '';
  const stream = new EventSource(`/api/admin/system-events/stream${q}`, { withCredentials: true });
  stream.onmessage = (event) => {
    let payload = null;
    try {
      payload = JSON.parse(String(event.data || '{}'));
    } catch {
      return;
    }
    if (payload.type === 'snapshot') {
      latestEvents = Array.isArray(payload.events) ? payload.events : [];
      latestTotal = Number.isFinite(payload.total) ? payload.total : latestEvents.length;
      renderEventsPayload(latestEvents, latestTotal);
      return;
    }
    if (payload.type === 'event' && payload.event) {
      latestEvents = [payload.event, ...latestEvents.filter((row) => row.id !== payload.event.id)].slice(0, 200);
      if (Number.isFinite(latestTotal)) {
        latestTotal += 1;
      }
      renderEventsPayload(latestEvents, latestTotal);
    }
  };
  stream.onerror = () => {
    if (fallbackStarted) return;
    fallbackStarted = true;
    stream.close();
    startPolling();
  };
  window.addEventListener('beforeunload', () => stream.close(), { once: true });
}

function attachCatalogNavLoading() {
  document.querySelectorAll('form[data-catalog-loading]').forEach((form) => {
    form.addEventListener('submit', () => {
      form.setAttribute('aria-busy', 'true');
      const btn = form.querySelector('button[type="submit"]');
      if (btn) {
        btn.disabled = true;
        btn.setAttribute('aria-label', uiT('app.catalogSearching'));
      }
    });
  });
}

const SEARCH_HISTORY_KEY = 'inpx-search-history';
const SEARCH_HISTORY_MAX = 8;

function readSearchHistory() {
  try {
    const raw = localStorage.getItem(SEARCH_HISTORY_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed)
      ? parsed.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim()).slice(0, SEARCH_HISTORY_MAX)
      : [];
  } catch {
    return [];
  }
}

function writeSearchHistory(list) {
  try {
    localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(list.slice(0, SEARCH_HISTORY_MAX)));
  } catch { /* quota / private mode */ }
}

function addSearchHistory(query) {
  const trimmed = String(query || '').trim();
  if (trimmed.length < 2) return;
  const next = [trimmed, ...readSearchHistory().filter((item) => item.toLowerCase() !== trimmed.toLowerCase())]
    .slice(0, SEARCH_HISTORY_MAX);
  writeSearchHistory(next);
}

function removeSearchHistory(query) {
  const needle = String(query || '').trim().toLowerCase();
  writeSearchHistory(readSearchHistory().filter((item) => item.toLowerCase() !== needle));
}

function clearSearchHistory() {
  writeSearchHistory([]);
}

function attachSearchHistory() {
  const form = document.querySelector('[data-smart-search]');
  const input = form?.querySelector('[data-suggest-input], #global-search-input, [name="q"]');
  const dropdown = form?.querySelector('[data-suggest-dropdown]');
  if (!form || !input || !dropdown) return;

  let activeIdx = -1;
  let items = [];
  let suggestTimer = 0;
  let suggestSeq = 0;
  let lastApi = { books: [], authors: [], series: [] };

  const setExpanded = (open) => {
    input.setAttribute('aria-expanded', open ? 'true' : 'false');
  };
  const hide = () => {
    dropdown.hidden = true;
    activeIdx = -1;
    input.removeAttribute('aria-activedescendant');
    setExpanded(false);
  };
  const show = () => {
    dropdown.hidden = false;
    setExpanded(true);
  };

  const filteredHistory = () => {
    const q = input.value.trim().toLowerCase();
    const all = readSearchHistory();
    if (!q) return all;
    return all.filter((item) => item.toLowerCase().includes(q));
  };

  const runHistoryQuery = (query) => {
    input.value = query;
    hide();
    addSearchHistory(query);
    if (typeof form.requestSubmit === 'function') form.requestSubmit();
    else form.submit();
  };

  const activateSuggestItem = (el) => {
    if (!el) return;
    const href = el.getAttribute('data-suggest-href');
    const q = el.getAttribute('data-search-history-query')
      || el.getAttribute('data-suggest-query')
      || '';
    if (href) {
      if (q) addSearchHistory(q);
      hide();
      window.location.href = href;
      return;
    }
    if (q) runHistoryQuery(q);
  };

  const render = () => {
    const history = filteredHistory();
    const q = input.value.trim();
    const rows = [];
    let seq = 0;

    const pushGroup = (title, groupItems) => {
      if (!groupItems.length) return;
      rows.push(`<div class="suggest-history-header"><span class="suggest-group-title">${escapeHtml(title)}</span></div>`);
      for (const row of groupItems) rows.push(row);
    };

    if (history.length) {
      rows.push(`
        <div class="suggest-history-header">
          <span class="suggest-group-title">${escapeHtml(uiT('search.recentTitle'))}</span>
          <button type="button" class="suggest-history-clear" data-search-history-clear>${escapeHtml(uiT('search.recentClear'))}</button>
        </div>`);
      for (const query of history.slice(0, 6)) {
        const itemId = `search-history-item-${seq++}`;
        rows.push(`
          <div class="suggest-history-row">
            <button type="button" class="suggest-item" id="${itemId}" data-suggest-item data-search-history-query="${escapeHtml(query)}" role="option">
              <span class="suggest-item-title">${escapeHtml(query)}</span>
            </button>
            <button type="button" class="suggest-history-remove" data-search-history-remove="${escapeHtml(query)}" aria-label="${escapeHtml(uiT('search.recentRemove'))} ${escapeHtml(query)}">×</button>
          </div>`);
      }
    }

    if (q.length >= 2) {
      const bookRows = (lastApi.books || []).slice(0, 5).map((book) => {
        const itemId = `search-suggest-book-${seq++}`;
        const href = bookPagePath(book.id);
        return `<button type="button" class="suggest-item" id="${itemId}" data-suggest-item data-suggest-href="${escapeHtml(href)}" data-suggest-query="${escapeHtml(book.title || q)}" role="option">
          <img class="suggest-cover" data-img-error="fallback" data-fallback-src="${escapeHtml(coverFallbackPair()[document.documentElement.dataset.theme === 'light' ? 'light' : 'dark'])}" src="${apiBookPath(book.id, 'cover-thumb')}" width="32" height="46" alt="${escapeHtml(uiCoverAlt(book))}" decoding="async">
          <span class="suggest-copy">
            <span class="suggest-item-title">${escapeHtml(book.title || '')}</span>
            <span class="suggest-item-sub">${escapeHtml(uiFormatAuthorsLabel(book.authorsList, book.authors))}</span>
          </span>
          ${book.editionCount > 1 ? `<span class="suggest-count">${escapeHtml(uiT('book.editions'))} · ${Number(book.editionCount)}</span>` : ''}
        </button>`;
      });
      const authorRows = (lastApi.authors || []).slice(0, 4).map((row) => {
        const itemId = `search-suggest-author-${seq++}`;
        const label = row.displayName || row.name || '';
        const href = `/facet/authors/${encodeURIComponent(row.name || label)}`;
        return `<button type="button" class="suggest-item" id="${itemId}" data-suggest-item data-suggest-href="${escapeHtml(href)}" data-suggest-query="${escapeHtml(label)}" role="option">
          <span class="suggest-item-title">${escapeHtml(label)}</span>
          <span class="suggest-item-sub">${escapeHtml(String(row.bookCount || ''))}</span>
        </button>`;
      });
      const seriesRows = (lastApi.series || []).slice(0, 4).map((row) => {
        const itemId = `search-suggest-series-${seq++}`;
        const label = row.displayName || row.name || '';
        const href = `/facet/series/${encodeURIComponent(row.name || label)}`;
        return `<button type="button" class="suggest-item" id="${itemId}" data-suggest-item data-suggest-href="${escapeHtml(href)}" data-suggest-query="${escapeHtml(label)}" role="option">
          <span class="suggest-item-title">${escapeHtml(label)}</span>
          <span class="suggest-item-sub">${escapeHtml(String(row.bookCount || ''))}</span>
        </button>`;
      });
      pushGroup(uiT('search.suggestBooks'), bookRows);
      pushGroup(uiT('search.suggestAuthors'), authorRows);
      pushGroup(uiT('search.suggestSeries'), seriesRows);
    }

    if (!rows.length) {
      hide();
      return;
    }
    dropdown.innerHTML = rows.join('');
    items = [...dropdown.querySelectorAll('[data-suggest-item]')];
    activeIdx = -1;
    show();
  };

  const fetchSuggest = () => {
    const q = input.value.trim();
    if (q.length < 3) {
      lastApi = { books: [], authors: [], series: [] };
      render();
      return;
    }
    const seq = ++suggestSeq;
    fetch(`/api/search/suggest?q=${encodeURIComponent(q)}&field=books`, { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (seq !== suggestSeq) return;
        lastApi = {
          books: Array.isArray(data?.books) ? data.books : [],
          authors: Array.isArray(data?.authors) ? data.authors : [],
          series: Array.isArray(data?.series) ? data.series : []
        };
        if (document.activeElement === input) render();
      })
      .catch(() => {});
  };

  const setActive = (idx) => {
    items.forEach((el, i) => {
      const active = i === idx;
      el.classList.toggle('suggest-active', active);
      el.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    activeIdx = idx;
    if (idx >= 0 && items[idx]) {
      input.setAttribute('aria-activedescendant', items[idx].id);
      items[idx].scrollIntoView({ block: 'nearest' });
    } else {
      input.removeAttribute('aria-activedescendant');
    }
  };

  form.addEventListener('submit', () => {
    const q = (input.value || '').trim();
    input.value = q;
    if (q) addSearchHistory(q);
    hide();
  });

  input.addEventListener('focus', () => {
    render();
    if (input.value.trim().length >= 3) fetchSuggest();
  });

  input.addEventListener('input', () => {
    if (document.activeElement !== input) return;
    suggestSeq++;
    lastApi = { books: [], authors: [], series: [] };
    render();
    window.clearTimeout(suggestTimer);
    suggestTimer = window.setTimeout(fetchSuggest, 320);
  });

  input.addEventListener('keydown', (e) => {
    if (dropdown.hidden && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      render();
    }
    if (dropdown.hidden) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive(activeIdx < items.length - 1 ? activeIdx + 1 : 0);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive(activeIdx > 0 ? activeIdx - 1 : items.length - 1);
    } else if (e.key === 'Enter' && activeIdx >= 0 && items[activeIdx]) {
      e.preventDefault();
      activateSuggestItem(items[activeIdx]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      hide();
    }
  });

  dropdown.addEventListener('mousedown', (e) => {
    /* Keep input focus while clicking inside dropdown. */
    e.preventDefault();
  });

  dropdown.addEventListener('click', (e) => {
    const clearBtn = e.target.closest('[data-search-history-clear]');
    if (clearBtn) {
      clearSearchHistory();
      hide();
      return;
    }
    const removeBtn = e.target.closest('[data-search-history-remove]');
    if (removeBtn) {
      removeSearchHistory(removeBtn.getAttribute('data-search-history-remove') || '');
      render();
      return;
    }
    const item = e.target.closest('[data-suggest-item]');
    if (item) activateSuggestItem(item);
  });

  document.addEventListener('click', (e) => {
    if (!form.contains(e.target)) hide();
  });

  /* Persist query already shown in the bar (results / overview page). */
  const current = (input.value || '').trim();
  if (current.length >= 2) addSearchHistory(current);
}

function attachSmartSearch() {
  const forms = [...document.querySelectorAll('[data-smart-search]')];
  if (!forms.length) return;

  // Main search submits to /catalog?q=… (no field) → unified overview hub.
  // Scoped drilldown uses /catalog?q=…&field=books|authors|series from overview links.
  for (const form of forms) {
    form.addEventListener('submit', () => {
      const queryInput = form.querySelector('[name="q"]');
      if (queryInput) queryInput.value = (queryInput.value || '').trim();
    });
  }
  attachSearchHistory();
}

function attachSidebarToggle() {
  const toggle = document.querySelector('[data-sidebar-toggle]');
  const sidebar = document.querySelector('.sidebar');
  const overlay = document.querySelector('[data-sidebar-overlay]');
  if (!toggle || !sidebar) {
    return;
  }

  const open = () => {
    sidebar.classList.add('sidebar-open');
    if (overlay) overlay.classList.add('sidebar-overlay-visible');
    toggle.setAttribute('aria-expanded', 'true');
  };

  const close = () => {
    sidebar.classList.remove('sidebar-open');
    if (overlay) overlay.classList.remove('sidebar-overlay-visible');
    toggle.setAttribute('aria-expanded', 'false');
  };

  toggle.addEventListener('click', () => {
    if (sidebar.classList.contains('sidebar-open')) {
      close();
    } else {
      open();
    }
  });

  if (overlay) {
    overlay.addEventListener('click', close);
  }

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && sidebar.classList.contains('sidebar-open')) {
      close();
    }
  });
}

const TOPBAR_COMPACT_MQ = '(max-width: 900px)';

function attachTopbarSearchToggle() {
  const topbar = document.querySelector('[data-topbar]');
  const btn = document.querySelector('[data-topbar-search-toggle]');
  if (!topbar || !btn) return;

  const input = document.getElementById('global-search-input');
  const setOpen = (open) => {
    topbar.classList.toggle('topbar-search-expanded', open);
    topbar.classList.remove('topbar-hidden');
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    btn.setAttribute(
      'aria-label',
      open ? (uiT('topbar.searchClose') || uiT('topbar.searchToggle')) : uiT('topbar.searchToggle')
    );
    btn.title = btn.getAttribute('aria-label') || '';
    if (open && input) {
      requestAnimationFrame(() => input.focus());
    }
  };

  btn.addEventListener('click', () => {
    setOpen(!topbar.classList.contains('topbar-search-expanded'));
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && topbar.classList.contains('topbar-search-expanded')) {
      setOpen(false);
    }
  });
}

/** Desktop: поиск свёрнут в капсулу и раскрывается при фокусе (gooey-фильтр в CSS). */
function attachGooeySearch() {
  const form = document.querySelector('[data-gooey-search]');
  const input = form?.querySelector('#global-search-input');
  if (!form || !input) return;
  const orb = form.querySelector('[data-gooey-search-orb]');
  const setOpen = (open) => form.classList.toggle('is-open', open);
  if (input.value.trim() || document.activeElement === input) setOpen(true);

  input.addEventListener('focus', () => setOpen(true));
  form.addEventListener('focusout', (event) => {
    if (form.contains(event.relatedTarget)) return;
    if (!input.value.trim()) setOpen(false);
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !input.value.trim()) input.blur();
  });
  orb?.addEventListener('click', () => {
    if (!form.classList.contains('is-open') || !input.value.trim()) {
      input.focus();
      return;
    }
    if (typeof form.requestSubmit === 'function') form.requestSubmit();
    else form.submit();
  });
}

/** Вкладки внутри страниц админки: выбор запоминается на время сессии, `#id` в URL открывает нужную вкладку. */
function attachAdminTabs() {
  document.querySelectorAll('[data-admin-tabs]').forEach((nav) => {
    const group = nav.getAttribute('data-admin-tabs');
    const tabs = [...nav.querySelectorAll('[data-admin-tab]')];
    const panels = [...document.querySelectorAll('[data-admin-tab-panel]')]
      .filter((panel) => panel.getAttribute('data-admin-tab-group') === group);
    if (!tabs.length || !panels.length) return;
    const storeKey = `admin-tab:${location.pathname}:${group}`;
    const ids = tabs.map((tab) => tab.getAttribute('data-admin-tab'));
    const select = (id, { remember = true, focus = false } = {}) => {
      const active = ids.includes(id) ? id : ids[0];
      tabs.forEach((tab) => {
        const on = tab.getAttribute('data-admin-tab') === active;
        tab.classList.toggle('is-active', on);
        tab.setAttribute('aria-selected', on ? 'true' : 'false');
        tab.tabIndex = on ? 0 : -1;
        if (on && focus) tab.focus();
      });
      panels.forEach((panel) => {
        panel.hidden = panel.getAttribute('data-admin-tab-panel') !== active;
      });
      if (remember) {
        try { sessionStorage.setItem(storeKey, active); } catch { /* private mode */ }
      }
    };
    const fromHash = decodeURIComponent((location.hash || '').slice(1));
    const forced = nav.getAttribute('data-admin-tab-force') || '';
    let initial = ids.includes(fromHash) ? fromHash : (ids.includes(forced) ? forced : '');
    if (!initial && group === 'users' && location.pathname === '/admin/users') {
      const qs = new URLSearchParams(location.search || '');
      if (['selected', 'statsLogUser', 'statsLogPage', 'section', 'bookTab', 'q', 'role', 'status'].some((k) => qs.has(k))) {
        initial = 'users';
      }
    }
    if (!initial) {
      try { initial = sessionStorage.getItem(storeKey) || ''; } catch { initial = ''; }
    }
    select(initial, { remember: false });
    tabs.forEach((tab, index) => {
      tab.addEventListener('click', () => select(tab.getAttribute('data-admin-tab')));
      tab.addEventListener('keydown', (event) => {
        if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
        event.preventDefault();
        const next = (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
        select(tabs[next].getAttribute('data-admin-tab'), { focus: true });
      });
    });
  });
}

/** Быстрый фильтр длинных списков админки (языки, жанры): `data-admin-filter="#id"` у поля поиска. */
function attachAdminFilters() {
  document.querySelectorAll('[data-admin-filter]').forEach((input) => {
    const root = document.querySelector(input.getAttribute('data-admin-filter'));
    if (!root) return;
    input.addEventListener('input', () => {
      const query = input.value.trim().toLowerCase();
      root.querySelectorAll('tbody tr').forEach((row) => {
        row.classList.toggle('is-filtered-out', Boolean(query) && !row.textContent.toLowerCase().includes(query));
      });
      root.querySelectorAll('.acg').forEach((group) => {
        const hasRows = [...group.querySelectorAll('tbody tr')].some((row) => !row.classList.contains('is-filtered-out'));
        group.classList.toggle('is-filtered-out', Boolean(query) && !hasRows);
        if (query && hasRows) group.dataset.open = '1';
      });
    });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') event.preventDefault();
    });
  });
}

/** Скрывает компактный topbar при скролле вниз, показывает при скролле вверх. */
function attachTopbarAutoHide() {
  const topbar = document.querySelector('[data-topbar]');
  if (!topbar) return;

  const mq = window.matchMedia(TOPBAR_COMPACT_MQ);
  let lastY = window.scrollY;
  let ticking = false;

  const closeSearch = () => {
    if (!topbar.classList.contains('topbar-search-expanded')) return;
    topbar.classList.remove('topbar-search-expanded');
    const btn = document.querySelector('[data-topbar-search-toggle]');
    if (btn) {
      btn.setAttribute('aria-expanded', 'false');
      btn.setAttribute('aria-label', uiT('topbar.searchToggle'));
      btn.title = uiT('topbar.searchToggle');
    }
  };

  const onScroll = () => {
    if (!mq.matches) {
      topbar.classList.remove('topbar-hidden');
      return;
    }
    const y = window.scrollY;
    const dy = y - lastY;
    if (y < 56) {
      topbar.classList.remove('topbar-hidden');
    } else if (dy > 6) {
      closeSearch();
      topbar.classList.add('topbar-hidden');
    } else if (dy < -6) {
      topbar.classList.remove('topbar-hidden');
    }
    lastY = y;
  };

  window.addEventListener(
    'scroll',
    () => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(() => {
        onScroll();
        ticking = false;
      });
    },
    { passive: true }
  );

  const onMq = () => {
    if (!mq.matches) topbar.classList.remove('topbar-hidden', 'topbar-search-expanded');
    lastY = window.scrollY;
  };
  if (mq.addEventListener) mq.addEventListener('change', onMq);
  else if (mq.addListener) mq.addListener(onMq);
}

/** Формы с data-confirm / data-confirm-danger — модальное подтверждение вместо window.confirm */
function attachConfirmedFormSubmits() {
  const forms = [...document.querySelectorAll('form[data-confirm]')];
  for (const form of forms) {
    const message = form.getAttribute('data-confirm');
    if (!message) continue;
    const danger = form.hasAttribute('data-confirm-danger');
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (await confirmAction(message, { danger })) {
        const btn = form.querySelector('button[type="submit"]');
        if (btn) {
          btn.disabled = true;
          const prev = btn.innerHTML;
          btn.innerHTML = '<span class="btn-spinner"></span>' + escapeHtml(uiT('app.running') || 'Выполняется…');
        }
        form.submit();
      }
    });
  }
}

/**
 * A submit button with its own data-confirm (e.g. a theme set action that posts the appearance form
 * through `formaction`): ask first, then submit the form with that button as the submitter.
 */
function attachConfirmedButtonSubmits() {
  for (const btn of document.querySelectorAll('button[type="submit"][data-confirm]')) {
    btn.addEventListener('click', async (event) => {
      const form = btn.form;
      if (!form || btn.dataset.confirmed === '1') return;
      event.preventDefault();
      if (!(await confirmAction(btn.getAttribute('data-confirm'), { danger: btn.hasAttribute('data-confirm-danger') }))) return;
      btn.dataset.confirmed = '1';
      if (form.requestSubmit) form.requestSubmit(btn);
      else btn.click();
      btn.dataset.confirmed = '';
    });
  }
}

/** Add inline btn-spinner to all regular form submit buttons (forms without data-confirm). */
function attachFormSubmitSpinners() {
  const forms = [...document.querySelectorAll('form[action][method="post"], form[action][method="POST"]')];
  for (const form of forms) {
    if (form.hasAttribute('data-confirm') || form.hasAttribute('data-confirm-danger')) continue;
    if (form.hasAttribute('data-ajax')) continue;
    if (form.id === 'add-source-form') continue; // handled by attachAddSourceForm
    form.addEventListener('submit', (e) => {
      const btn = e.submitter || form.querySelector('button[type="submit"]');
      if (!btn || btn.disabled) return;
      // Preserve submitter name/value before disabling (disabled buttons are excluded from form data)
      if (btn.name) {
        const hidden = document.createElement('input');
        hidden.type = 'hidden';
        hidden.name = btn.name;
        hidden.value = btn.value;
        form.appendChild(hidden);
      }
      window.setTimeout(() => {
        btn.disabled = true;
        btn.innerHTML = '<span class="btn-spinner"></span>' + escapeHtml(uiT('app.running') || '\u0412\u044b\u043f\u043e\u043b\u043d\u044f\u0435\u0442\u0441\u044f\u2026');
      }, 0);
    });
  }
}
