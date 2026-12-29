function formatDuration(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${sec}s`;
  return `${sec}s`;
}

function computeIndexTimeInfo(startedAt, processed, total) {
  if (!startedAt) return { elapsed: '', eta: '' };
  const start = new Date(startedAt).getTime();
  if (!start || isNaN(start)) return { elapsed: '', eta: '' };
  const elapsedMs = Date.now() - start;
  const elapsedSec = elapsedMs / 1000;
  const elapsed = formatDuration(elapsedSec);
  let eta = '';
  if (processed > 0 && total > 0 && processed < total) {
    const rate = elapsedSec / processed;
    const remaining = (total - processed) * rate;
    eta = formatDuration(remaining);
  }
  return { elapsed, eta };
}


async function pollAdminIndexControls() {
  const root = document.querySelector('[data-admin-index-controls]');
  if (!root) return;
  let timerId = 0;
  const clearTimer = () => { if (timerId) { clearTimeout(timerId); timerId = 0; } };
  window.addEventListener('pagehide', clearTimer, { once: true });
  // On sources page, attachSourcesReindex handles indexing progress,
  // but we still need to handle deletion progress on all pages.
  const isSourcesPage = Boolean(document.querySelector('[data-reindex-btn]'));
  const currentController = String(root.dataset.progressController || '');
  if (!isSourcesPage) {
    if (currentController && currentController !== 'admin-poll') return;
    root.dataset.progressController = 'admin-poll';
  }
  const textNode = document.getElementById('sources-progress-text');
  const archiveNode = document.getElementById('sources-progress-archive');
  const barNode = document.getElementById('sources-progress-bar');
  const timeNode = document.getElementById('sources-progress-time');

  const applyStatus = (status) => {
    const phase = String(status?.phase || '');
    const active = Boolean(status?.active) || phase === 'maintenance';
    if (!active) {
      root.style.display = 'none';
      return;
    }
    root.style.display = '';
    // Hide pause/stop buttons on non-sources pages
    const actionsRow = root.querySelector('.admin-actions-row');
    if (actionsRow) actionsRow.style.display = isSourcesPage ? '' : 'none';
    const total = Number(status?.totalArchives || 0);
    const processed = Number(status?.processedArchives || 0);
    const imported = Math.max(0, Math.floor(Number(status?.importedBooks) || 0));
    const unique = Math.max(0, Math.floor(Number(status?.uniqueBooks) || 0));
    const phaseDone = Number(status?.phaseDone || 0);
    const phaseTotal = Number(status?.phaseTotal || 0);
    const phaseLabel = String(status?.phaseLabel || '');
    let percent = 0;
    let title = escapeHtml(uiT('app.adminIndexingLabel'));
    let detail = '';
    let indeterminate = false;
    if (phase === 'fts') {
      percent = phaseTotal > 0 ? Math.min(100, Math.round((phaseDone / phaseTotal) * 100)) : 0;
      title = escapeHtml(uiT('app.adminIndexPhaseFts'));
      detail = phaseTotal > 0 ? `<span class="muted" style="margin-left:12px">${phaseDone} / ${phaseTotal}</span>` : '';
    } else if (phase === 'maintenance') {
      indeterminate = true;
      title = escapeHtml(uiT('app.adminIndexPhaseMaintenance'));
      detail = phaseLabel ? `<span class="muted" style="margin-left:12px">${escapeHtml(phaseLabel)}</span>` : '';
    } else {
      percent = total > 0 ? Math.min(100, Math.round((processed / total) * 100)) : 0;
      detail = `<span class="muted" style="margin-left:12px">${escapeHtml(uiTp('app.adminIndexFilesLine', { processed, total, imported, unique }))}</span>`;
    }
    const paused = Boolean(status?.pauseRequested || status?.paused);
    if (textNode) {
      textNode.innerHTML = `${title} ${indeterminate ? '' : `<strong>${percent}%</strong>`}${detail}`;
    }
    if (timeNode) {
      // ETA only meaningful during the archives phase; suppress during fts/maintenance.
      const showEta = !phase || phase === 'archives';
      const { elapsed, eta } = computeIndexTimeInfo(status?.startedAt, processed, total);
      const parts = [];
      if (elapsed) parts.push(uiTp('app.indexElapsed', { time: elapsed }));
      if (showEta && eta) parts.push(uiTp('app.indexEta', { time: eta }));
      timeNode.textContent = parts.join('  \u00b7  ');
    }
    if (archiveNode) {
      archiveNode.textContent = formatIndexArchiveLine(status);
    }
    if (barNode) {
      const barWidth = indeterminate ? 100 : percent;
      barNode.style.width = `${barWidth}%`;
      barNode.style.background = 'var(--accent)';
      barNode.classList.toggle('progress-indeterminate', indeterminate);
    }
    if (!isSourcesPage) {
      const pauseButtons = [...root.querySelectorAll('[data-operation-action="reindex-toggle-pause"]')];
      for (const button of pauseButtons) {
        button.disabled = false;
        button.dataset.reindexPaused = paused ? '1' : '0';
        button.dataset.operationLabel = paused ? uiT('app.adminIndexResumeLabel') : uiT('app.adminIndexPauseLabel');
        button.textContent = paused ? uiT('app.adminIndexResume') : uiT('app.adminIndexPause');
      }
      const stopButtons = [...root.querySelectorAll('[data-operation-action="reindex-stop"]')];
      for (const button of stopButtons) {
        button.disabled = false;
      }
    }
  };

  const applyDeleteStatus = (status) => {
    if (!status?.running) {
      return false;
    }
    root.style.display = '';
    const actionsRow = root.querySelector('.admin-actions-row');
    if (actionsRow) actionsRow.style.display = 'none';
    const stage = status.stage || 'prepare';
    const stageLabels = {
      prepare: uiT('app.adminDeleteStagePrepare') || '\u041f\u043e\u0434\u0433\u043e\u0442\u043e\u0432\u043a\u0430\u2026',
      cleanup: uiT('app.adminDeleteStageCleanup') || '\u041e\u0447\u0438\u0441\u0442\u043a\u0430 \u0441\u0432\u044f\u0437\u0435\u0439\u2026',
      books: uiT('app.adminDeleteStageBooks') || '\u0423\u0434\u0430\u043b\u0435\u043d\u0438\u0435 \u043a\u043d\u0438\u0433\u2026',
      catalogs: uiT('app.adminDeleteStageCatalogs') || '\u041e\u0447\u0438\u0441\u0442\u043a\u0430 \u043a\u0430\u0442\u0430\u043b\u043e\u0433\u043e\u0432\u2026',
      fts: uiT('app.adminDeleteStageFts') || '\u041f\u0435\u0440\u0435\u0441\u0442\u0440\u043e\u0435\u043d\u0438\u0435 \u043f\u043e\u0438\u0441\u043a\u0430\u2026',
      vacuum: uiT('app.adminDeleteStageVacuum') || '\u0421\u0436\u0430\u0442\u0438\u0435 \u0431\u0430\u0437\u044b\u2026',
      done: uiT('app.adminDeleteStageDone') || '\u0413\u043e\u0442\u043e\u0432\u043e'
    };
    const label = stageLabels[stage] || stage;
    let percent = 0;
    if (stage === 'books' && status.total > 0) {
      percent = Math.round((status.deleted / status.total) * 100);
    } else if (stage === 'fts' && status.ftsTotal > 0) {
      percent = Math.round((status.ftsDone / status.ftsTotal) * 100);
    } else if (stage === 'done') {
      percent = 100;
    }
    if (textNode) {
      const detail = stage === 'books' && status.total > 0
        ? ` <span class="muted">${status.deleted} / ${status.total}</span>`
        : '';
      textNode.innerHTML = `${escapeHtml(uiT('app.adminDeleteLabel') || '\u0423\u0434\u0430\u043b\u0435\u043d\u0438\u0435 \u0438\u0441\u0442\u043e\u0447\u043d\u0438\u043a\u0430')} \u2014 ${escapeHtml(label)}${detail}`;
    }
    if (archiveNode) archiveNode.textContent = status.sourceName || '';
    if (barNode) {
      barNode.style.width = `${percent}%`;
      barNode.style.background = 'var(--accent)';
    }
    if (timeNode) timeNode.textContent = '';
    return true;
  };

  const refresh = async () => {
    clearTimer();
    if (!root.isConnected) return;
    // On sources page, attachSourceDelete handles deletion progress — skip here to avoid conflicts.
    if (!isSourcesPage) {
      try {
        // Check deletion status first (higher priority)
        const delRes = await fetch('/api/admin/sources/delete-progress', { credentials: 'same-origin' });
        if (delRes.ok) {
          const delStatus = await delRes.json();
          if (applyDeleteStatus(delStatus)) {
            timerId = window.setTimeout(scheduleRefresh, 500);
            return;
          }
        }
      } catch {}
      // Then check indexing status
      try {
        const res = await fetch('/api/index-status', { credentials: 'same-origin' });
        if (res.ok) {
          const status = await res.json();
          applyStatus(status);
        }
      } catch {}
    }
    timerId = window.setTimeout(scheduleRefresh, 3000);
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
}

async function attachOperationActions() {
  const buttons = [...document.querySelectorAll('[data-operation-action]')];
  for (const button of buttons) {
    button.addEventListener('click', async () => {
      const action = button.dataset.operationAction;

      if (action === 'restart') {
        if (!await confirmAction(uiT('app.confirmRestart'))) return;
      }

      if (action === 'events-retain') {
        const retainN = button.dataset.retainCount || '';
        if (!await confirmAction(uiTp('admin.events.retainConfirm', { n: retainN }), { danger: true })) return;
      }

      if (action === 'reindex' && button.dataset.operationMode === 'full') {
        if (!await confirmAction(uiT('app.confirmFullReindex'))) return;
      }

      button.disabled = true;
      const previousText = button.textContent;
      button.textContent = '';
      button.insertAdjacentHTML('beforeend', '<span class="btn-spinner"></span>');
      button.insertAdjacentHTML('beforeend', '<span>' + escapeHtml(uiT('app.running')) + '</span>');
      try {
        if (action === 'reindex-toggle-pause' || action === 'reindex-stop') {
          const effectiveAction = action === 'reindex-toggle-pause'
            ? 'reindex-toggle-pause'
            : action;
          const response = await fetch(`/api/operations/${effectiveAction}`, {
            method: 'POST',
            credentials: 'same-origin'
          });
          if (!response.ok) {
            button.textContent = uiT('app.error');
            showToast(uiT('app.operationFailed'), 'error');
            window.setTimeout(() => {
              button.disabled = false;
              button.textContent = previousText;
            }, 1500);
            return;
          }
          button.textContent = uiT('app.started');
          showToast(uiT('app.operationStarted'), 'success');
          if (action === 'reindex-toggle-pause') {
            let nowPaused = button.dataset.reindexPaused === '1';
            try {
              const payload = await response.clone().json();
              if (payload && typeof payload === 'object' && payload.paused !== undefined) {
                nowPaused = Boolean(payload.paused);
              }
            } catch {
              // keep previous state when payload parsing fails
            }
            button.dataset.reindexPaused = nowPaused ? '1' : '0';
            button.dataset.operationLabel = nowPaused ? uiT('app.adminIndexResumeLabel') : uiT('app.adminIndexPauseLabel');
            button.textContent = nowPaused ? uiT('app.adminIndexResume') : uiT('app.adminIndexPause');
            button.disabled = false;
          } else {
            window.setTimeout(() => {
              button.disabled = false;
              button.textContent = previousText;
            }, 1000);
          }
          return;
        }

        const mode = button.dataset.operationMode || '';
        const hasMode = mode && action === 'reindex';
        const url = hasMode
          ? `/api/operations/${action}?mode=${encodeURIComponent(mode)}`
          : `/api/operations/${action}`;
        const fetchOptions = {
          method: 'POST',
          credentials: 'same-origin'
        };
        if (action === 'sidecar-rebuild') {
          fetchOptions.headers = { 'Content-Type': 'application/json' };
          fetchOptions.body = JSON.stringify({});
        }
        const response = await fetch(url, fetchOptions);
        if (!response.ok) {
          button.textContent = uiT('app.error');
          showToast(uiT('app.operationFailed'), 'error');
          window.setTimeout(() => {
            button.disabled = false;
            button.textContent = previousText;
          }, 1500);
          return;
        }

        if (action === 'restart') {
          button.textContent = uiT('app.restarting');
          showToast(uiT('app.serverRestarting'), 'success');
          const pollUntilUp = async () => {
            for (let i = 0; i < 30; i++) {
              await new Promise(r => setTimeout(r, 2000));
              try {
                const r = await fetch('/api/operations', { credentials: 'same-origin' });
                if (r.ok) { window.location.reload(); return; }
              } catch {}
            }
            window.location.reload();
          };
          pollUntilUp();
          return;
        }

        if (action === 'sidecar-rebuild') {
          button.textContent = uiT('app.started');
          showToast('Sidecar rebuild started', 'success');
          window.setTimeout(() => {
            button.disabled = false;
            button.textContent = previousText;
          }, 1200);
          return;
        }

        button.textContent = uiT('app.started');
        showToast(uiT('app.operationStarted'), 'success');
        window.setTimeout(() => {
          window.location.reload();
        }, 1200);
      } catch (error) {
        console.error(error);
        if (action === 'restart') {
          button.textContent = uiT('app.restarting');
          showToast(uiT('app.serverRestarting'), 'success');
          const pollUntilUp = async () => {
            for (let i = 0; i < 30; i++) {
              await new Promise(r => setTimeout(r, 2000));
              try {
                const r = await fetch('/api/operations', { credentials: 'same-origin' });
                if (r.ok) { window.location.reload(); return; }
              } catch {}
            }
            window.location.reload();
          };
          pollUntilUp();
          return;
        }
        button.textContent = uiT('app.error');
        showToast(uiT('app.operationNetworkError'), 'error');
        window.setTimeout(() => {
          button.disabled = false;
          button.textContent = previousText;
        }, 1500);
      }
    });
  }
}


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
  function updateMemoryBreakdown(first, second) {
    const row = dashboard.querySelector('[data-monitor-breakdown="mem"]');
    if (!row) return;
    row.hidden = !Number.isFinite(first) || !Number.isFinite(second);
    if (row.hidden) return;
    const total = first + second;
    const [left, right] = row.querySelectorAll('.db-seg');
    left.style.width = (total ? 100 * first / total : 0) + '%';
    right.style.width = (total ? 100 * second / total : 0) + '%';
  }

  const renderSparkStats = (field) => {
    const el = document.querySelector(`[data-operations-field="${field}"]`);
    if (el) el.innerHTML = '';
  };

  const refresh = async () => {
    clearTimer();
    if (!dashboard.isConnected) { cleanupObserved(); return; }
    try {
      const response = await fetch('/api/operations?memory=1', { credentials: 'same-origin' });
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
      const fmtCpu = n => Number.isFinite(n)
        ? n.toLocaleString(loc, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) + '%'
        : uiT('common.dash');
      const sample = payload.workingSet;
      const sampleBytes = sample && sample.serverBytes + sample.databaseBytes;
      updateMemoryBreakdown(sample?.serverBytes, sample?.databaseBytes);
      const formatMemory = mb => mb >= 1024
        ? (mb / 1024).toLocaleString(loc, { maximumFractionDigits: 2 }) + ' ' + uiT('common.unitGB')
        : mb.toLocaleString(loc, { maximumFractionDigits: 0 }) + ' ' + uiT('common.unitMB');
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
        monitorCpu: fmtCpu(cpuAll),
        memServer: sample ? formatMemory(sample.serverBytes / 1048576) : '',
        memDb: sample ? formatMemory(sample.databaseBytes / 1048576) : '',
        monitorMem: (() => {
          if (!Number.isFinite(rssMb)) return uiT('common.dash');
          // Keep the headline and both legend values from the same reading. The chart stays live.
          const cur = formatMemory(sampleBytes ? sampleBytes / 1048576 : rssMb);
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
        monitorCpuBar: Number.isFinite(cpuAll) ? Math.max(0, Math.min(100, cpuAll)) : 0,
        monitorMemBar: memPct,
        monitorDiskBar: Number.isFinite(diskUsedMb) && Number.isFinite(diskTotalMb) && diskTotalMb > 0
          ? Math.max(0, Math.min(100, (diskUsedMb / diskTotalMb) * 100))
          : 0
      };

      /* Перестраиваем разбивку БД (стэковый бар + легенда) если данные пришли. */
      const dbBreakdown = operations.dbBreakdown;
      if (dbBreakdown && Array.isArray(dbBreakdown.segments) && dbBreakdown.segments.length) {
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
      } else if (dbBreakdown && !dbBreakdown.pending) {
        const legend = document.querySelector('[data-operations-field="monitorDbLegend"]');
        if (legend && !legend.querySelector('.db-legend-item')) legend.textContent = uiT('admin.monitor.dbUnavailable');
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

function watchAdminPerformance(root) {
  if (!root) return;
  const note = root.querySelector('[data-perf-note]');
  const caption = note.textContent;
  const unitMs = root.dataset.unitMs || 'ms';
  const unitMb = root.dataset.unitMb || 'MB';
  const noDataLabel = root.dataset.noData || '—';
  const reasonsEl = root.querySelector('[data-perf-reasons]');
  const lanesEl = root.querySelector('[data-perf-lanes]');
  const routesBody = root.querySelector('[data-perf-routes]');
  const cachesBody = root.querySelector('[data-perf-caches]');
  let timer;
  let stopped = false;

  const fmtCacheBytes = (bytes) => {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n < 0) return '—';
    if (n >= 1048576) return (n / 1048576).toFixed(1) + ' ' + unitMb;
    if (n >= 1024) return Math.round(n / 1024) + ' KB';
    return n + ' B';
  };

  const renderTextCell = (tr, text, cls) => {
    const td = document.createElement('td');
    if (cls) td.className = cls;
    td.textContent = text;
    tr.appendChild(td);
  };

  async function refresh() {
    if (stopped) return;
    try {
      if (document.hidden) return;
      const response = await fetch('/health/perf', { cache: 'no-store', signal: AbortSignal.timeout(9000) });
      if (!response.ok) throw new Error('Performance snapshot unavailable');
      const { perf } = await response.json();
      const { queries, resources, writes, caches } = perf;
      const count = Math.max(1, queries.completed);
      const now = perf.sampledAt || Date.now();
      const point = { now, lag: perf.lastEventLoopLagMs, sql: queries.totalSqlMs / count,
        wait: queries.totalWaitMs / count, ram: resources.rss / 1048576 };
      const samples = (perf.history || []).filter(sample => sample.now >= now - 300000 && sample.now < now);
      samples.push(point);
      for (const chart of root.querySelectorAll('[data-chart]')) {
        const key = chart.dataset.chart;
        chart.querySelector('[data-value]').textContent = point[key].toLocaleString(undefined, { maximumFractionDigits: 1 });
        const scale = 44 / Math.max(1, ...samples.map(sample => sample[key]));
        const points = samples.map(sample => (298 - (now - sample.now) * 296 / 300000) + ',' + (46 - sample[key] * scale));
        if (points.length === 1) points.push(points[0]);
        chart.querySelector('polyline').setAttribute('points', points.join(' '));
      }
      const walBytes = Number(perf.wal?.bytes ?? resources.walBytes) || 0;
      const ckpt = perf.wal?.checkpoint || {};
      const walMb = (walBytes / 1048576).toFixed(1) + ' ' + unitMb;
      const walMeta = ckpt.runs || ckpt.deferred
        ? ' (' + (ckpt.runs || 0) + ' ckpt' + (ckpt.deferred ? ', ' + ckpt.deferred + ' def' : '') + ')'
        : '';
      const stallCount = Number(perf.stalls?.count) || 0;
      const totals = {
        pending: (queries.pendingCount ?? 0).toLocaleString(),
        retries: (writes.retry?.retries ?? 0).toLocaleString()
          + (writes.retry?.p95BackoffMs ? ' (p95 ' + writes.retry.p95BackoffMs + ' ' + unitMs + ')' : ''),
        entries: (caches.totalEntries ?? 0).toLocaleString(),
        wal: walMb + walMeta,
        stalls: stallCount.toLocaleString()
      };
      for (const el of root.querySelectorAll('[data-total]')) {
        const val = totals[el.dataset.total];
        if (val !== undefined) el.textContent = val;
      }

      if (reasonsEl) {
        const reasons = Array.isArray(perf.slowdownReasons) ? perf.slowdownReasons : [];
        reasonsEl.textContent = '';
        if (reasons.length) {
          reasonsEl.hidden = false;
          for (const reason of reasons) {
            const chip = document.createElement('span');
            chip.className = 'admin-chip' + (reason.severity === 'critical' || reason.severity === 'warn' ? ' admin-chip--warn' : '');
            chip.title = reason.code || '';
            chip.textContent = reason.detail || reason.code || '';
            reasonsEl.appendChild(chip);
          }
        } else {
          reasonsEl.hidden = true;
        }
      }

      if (lanesEl) {
        const byLane = queries?.byLane && typeof queries.byLane === 'object' ? Object.entries(queries.byLane) : [];
        lanesEl.textContent = '';
        if (byLane.length) {
          lanesEl.hidden = false;
          for (const [lane, st] of byLane) {
            const span = document.createElement('span');
            span.appendChild(document.createTextNode('SQL ' + lane + ': '));
            const b = document.createElement('b');
            b.textContent = 'q=' + (st.queued || 0) + ' · p95 ' + (st.waitP95Ms || 0) + ' ' + unitMs;
            span.appendChild(b);
            lanesEl.appendChild(span);
          }
        } else {
          lanesEl.hidden = true;
        }
      }

      if (routesBody) {
        const routes = Array.isArray(perf.hottestRoutes) ? perf.hottestRoutes.slice(0, 10) : [];
        routesBody.textContent = '';
        if (!routes.length) {
          const tr = document.createElement('tr');
          const td = document.createElement('td');
          td.colSpan = 6;
          td.className = 'muted';
          td.textContent = noDataLabel;
          tr.appendChild(td);
          routesBody.appendChild(tr);
        } else {
          for (const r of routes) {
            const tr = document.createElement('tr');
            renderTextCell(tr, r.route || '');
            renderTextCell(tr, String(r.count ?? 0));
            renderTextCell(tr, (r.p95Ms ?? 0) + ' ' + unitMs);
            renderTextCell(tr, (r.p99Ms ?? 0) + ' ' + unitMs);
            renderTextCell(tr, String(r.busy503 ?? 0));
            renderTextCell(tr, String(r.errors ?? 0));
            routesBody.appendChild(tr);
          }
        }
      }

      if (cachesBody) {
        const entries = caches?.caches && typeof caches.caches === 'object' ? Object.entries(caches.caches) : [];
        cachesBody.textContent = '';
        if (!entries.length) {
          const tr = document.createElement('tr');
          const td = document.createElement('td');
          td.colSpan = 4;
          td.className = 'muted';
          td.textContent = noDataLabel;
          tr.appendChild(td);
          cachesBody.appendChild(tr);
        } else {
          for (const [name, info] of entries) {
            const tr = document.createElement('tr');
            renderTextCell(tr, name);
            renderTextCell(tr, info.entries != null ? Number(info.entries).toLocaleString() : '—');
            renderTextCell(tr, fmtCacheBytes(info.bytes));
            const hits = Number(info.hits);
            const misses = Number(info.misses);
            const total = (Number.isFinite(hits) ? hits : 0) + (Number.isFinite(misses) ? misses : 0);
            const hitRate = total > 0 ? ((hits / total) * 100).toFixed(0) + '%' : '—';
            renderTextCell(tr, hitRate);
            cachesBody.appendChild(tr);
          }
        }
      }

      note.textContent = caption;
    } catch {
      note.textContent = root.dataset.error;
    } finally {
      if (!stopped) timer = setTimeout(refresh, 10000);
    }
  }
  window.addEventListener('pagehide', () => { stopped = true; clearTimeout(timer); });
  window.addEventListener('pageshow', () => { if (stopped) { stopped = false; refresh(); } });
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

function attachUsersImport() {
  const portableForm = document.querySelector('[data-portable-restore]');
  if (portableForm || document.querySelector('[data-portable-store]')) {
    const input = document.getElementById('portable-restore-input');
    const nameSpan = document.getElementById('portable-restore-name');
    const checkBtn = document.getElementById('portable-restore-check');
    const applyBtn = document.getElementById('portable-restore-apply');
    const result = document.getElementById('portable-restore-result');
    const flag = (name) => (portableForm.querySelector(`[name="${name}"]`)?.checked ? '1' : '0');
    const restorePw = () => document.getElementById('portable-restore-pw')?.value || '';
    const describe = (d) => uiTp('admin.portable.result', {
      created: d.users?.created || 0, replaced: d.users?.replaced || 0, kept: d.users?.kept || 0,
      shelves: (d.shelves || 0) + (d.smartShelves || 0), books: d.bookRows || 0,
      waiting: Math.max(0, (d.bookRefs || 0) - (d.matchedNow || 0)),
      settings: d.settings || 0, sources: d.sources || 0
    });
    input?.addEventListener('change', () => {
      const file = input.files[0];
      if (nameSpan) nameSpan.textContent = file ? file.name : '';
      if (checkBtn) checkBtn.disabled = !file;
      if (applyBtn) applyBtn.disabled = !file;
      if (result) result.textContent = '';
    });
    const run = async (dryRun) => {
      const file = input?.files[0];
      if (!file) return;
      if (!dryRun && !(await confirmAction(uiT('admin.portable.confirm'), { danger: true }))) return;
      checkBtn.disabled = true;
      applyBtn.disabled = true;
      result.textContent = uiT('app.running');
      try {
        const qs = new URLSearchParams({
          dryRun: dryRun ? '1' : '0', replaceUsers: flag('replaceUsers'),
          includeSettings: flag('includeSettings'), includeSources: flag('includeSources')
        });
        const response = await fetch(`/api/operations/portable-restore?${qs}`, {
          method: 'POST', credentials: 'same-origin',
          headers: { 'Content-Type': 'application/gzip', 'X-Backup-Password': restorePw() }, body: file
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          result.textContent = data.error || data.flash || uiT('app.networkError');
          showToast(data.error || uiT('admin.portable.invalid'), 'error');
        } else {
          result.textContent = `${uiT(dryRun ? 'admin.portable.checked' : 'admin.portable.done')}\n${describe(data)}`;
          if (!dryRun) showToast(uiT('admin.portable.done'), 'success');
        }
      } catch {
        result.textContent = uiT('app.networkError');
      } finally {
        checkBtn.disabled = false;
        applyBtn.disabled = false;
      }
    };
    const post = async (url, opts) => {
      const response = await fetch(url, { credentials: 'same-origin', ...opts });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || uiT('app.networkError'));
      return data;
    };
    const savePassword = async (body) => {
      try {
        await post('/api/operations/portable-backup-password', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
        });
        window.location.reload();
      } catch (error) {
        showToast(error.message, 'error');
      }
    };
    document.getElementById('portable-pw-save')?.addEventListener('click', () => {
      savePassword({ password: document.getElementById('portable-pw')?.value || '' });
    });
    document.getElementById('portable-pw-clear')?.addEventListener('click', async () => {
      if (await confirmAction(uiT('admin.portable.pwClearConfirm'))) savePassword({ clear: true });
    });
    const store = document.querySelector('[data-portable-store]');
    document.getElementById('portable-make-now')?.addEventListener('click', async (event) => {
      event.target.disabled = true;
      try {
        await post('/api/operations/portable-backups', { method: 'POST' });
        window.location.reload();
      } catch (error) {
        showToast(error.message, 'error');
        event.target.disabled = false;
      }
    });
    document.getElementById('portable-schedule-save')?.addEventListener('click', async () => {
      try {
        await post('/api/operations/portable-backup-schedule', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            enabled: Boolean(document.getElementById('portable-schedule-enabled')?.checked),
            keep: Number(document.getElementById('portable-schedule-keep')?.value) || 7
          })
        });
        showToast(uiT('admin.portable.scheduleSaved'), 'success');
      } catch (error) {
        showToast(error.message, 'error');
      }
    });
    store?.addEventListener('click', async (event) => {
      const del = event.target.closest('[data-portable-delete]');
      const rest = event.target.closest('[data-portable-restore-file]');
      if (del) {
        if (!(await confirmAction(uiT('admin.portable.deleteConfirm'), { danger: true }))) return;
        try {
          await post(`/api/operations/portable-backups/${encodeURIComponent(del.dataset.portableDelete)}`, { method: 'DELETE' });
          del.closest('tr')?.remove();
        } catch (error) {
          showToast(error.message, 'error');
        }
      } else if (rest) {
        if (!(await confirmAction(uiT('admin.portable.confirm'), { danger: true }))) return;
        const qs = new URLSearchParams({
          file: rest.dataset.portableRestoreFile, dryRun: '0', replaceUsers: flag('replaceUsers'),
          includeSettings: flag('includeSettings'), includeSources: flag('includeSources')
        });
        result.textContent = uiT('app.running');
        try {
          const data = await post(`/api/operations/portable-restore?${qs}`, { method: 'POST', headers: { 'X-Backup-Password': restorePw() } });
          result.textContent = `${uiT('admin.portable.done')}\n${describe(data)}`;
        } catch (error) {
          result.textContent = error.message;
        }
      }
    });
    checkBtn?.addEventListener('click', () => run(true));
    applyBtn?.addEventListener('click', () => run(false));
  }

  const form = document.querySelector('[data-users-import]');
  const fileInput = document.getElementById('users-import-input');
  const nameSpan = document.getElementById('users-import-name');
  const submitBtn = document.getElementById('users-import-btn');
  if (!form || !fileInput || !submitBtn) return;

  fileInput.addEventListener('change', () => {
    const file = fileInput.files[0];
    if (file) {
      if (nameSpan) nameSpan.textContent = file.name;
      submitBtn.disabled = false;
    } else {
      if (nameSpan) nameSpan.textContent = '';
      submitBtn.disabled = true;
    }
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const file = fileInput.files[0];
    if (!file) return;
    submitBtn.disabled = true;
    const previousText = submitBtn.textContent;
    submitBtn.textContent = uiT('app.running');
    try {
      const text = await file.text();
      let payload;
      try {
        payload = JSON.parse(text);
      } catch {
        showToast(uiT('admin.update.importUsersInvalid'), 'error');
        return;
      }
      const response = await fetch('/api/operations/users-import', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        showToast(data.error || uiT('admin.update.importUsersInvalid'), 'error');
        return;
      }
      showToast(
        `${uiT('admin.update.importUsersDone')}. ${uiTp('admin.update.importUsersResult', {
          created: data.created || 0,
          skipped: data.skipped || 0,
          favorites: data.favorites || 0
        })}`,
        'success'
      );
    } catch {
      showToast(uiT('app.networkError'), 'error');
    } finally {
      submitBtn.disabled = !fileInput.files[0];
      submitBtn.textContent = previousText;
    }
  });
}

function attachAdminCollapsePersistence() {
  const prefix = 'inpx-admin-collapse:';
  document.querySelectorAll('[data-admin-collapse]').forEach((el) => {
    const id = el.dataset.adminCollapse;
    if (!id) return;
    try {
      const saved = localStorage.getItem(prefix + id);
      if (saved === '1') el.open = true;
      else if (saved === '0') el.open = false;
    } catch {
      /* ignore */
    }
    el.addEventListener('toggle', () => {
      try {
        localStorage.setItem(prefix + id, el.open ? '1' : '0');
      } catch {
        /* ignore */
      }
    });
  });
}


function attachUpdateUpload() {
  const fileInput = document.getElementById('update-zip-input');
  const nameSpan = document.getElementById('update-zip-name');
  const startBtn = document.getElementById('update-start-btn');
  const progressWrap = document.getElementById('update-progress');
  const progressBar = document.getElementById('update-progress-bar');
  const logPre = document.getElementById('update-log');

  if (!fileInput || !startBtn) return;

  fileInput.addEventListener('change', () => {
    const file = fileInput.files[0];
    if (file) {
      if (nameSpan) nameSpan.textContent = file.name + ' (' + (file.size / 1024 / 1024).toFixed(1) + ' ' + uiT('app.unitMb') + ')';
      startBtn.disabled = false;
    } else {
      if (nameSpan) nameSpan.textContent = '';
      startBtn.disabled = true;
    }
  });

  startBtn.addEventListener('click', async () => {
    const file = fileInput.files[0];
    if (!file) return;
    if (!await confirmAction(uiTp('app.backupConfirm', { name: file.name }))) return;

    startBtn.disabled = true;
    fileInput.disabled = true;
    startBtn.textContent = uiT('app.backupUploading');
    if (progressWrap) progressWrap.style.display = 'block';
    if (progressBar) progressBar.style.width = '0%';
    if (logPre) {
      logPre.textContent = uiT('app.backupUploadLog1');
    }

    try {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/operations/update', true);
      xhr.setRequestHeader('Content-Type', 'application/zip');
      const csrf = getCsrfTokenFromPage();
      if (csrf) {
        xhr.setRequestHeader('X-CSRF-Token', csrf);
      }

      xhr.upload.addEventListener('progress', (e) => {
        if (e.lengthComputable) {
          const pct = Math.round((e.loaded / e.total) * 40);
          if (progressBar) progressBar.style.width = pct + '%';
          const up = Math.round((e.loaded / e.total) * 100);
          if (logPre) {
            logPre.textContent = uiTp('app.backupUploadLogPct', { p: up });
          }
        }
      });

      xhr.onload = () => {
        if (progressBar) progressBar.style.width = '40%';
        if (xhr.status < 200 || xhr.status >= 300) {
          let errMsg = uiT('app.backupStartFail');
          try {
            const j = JSON.parse(xhr.responseText || '{}');
            if (j.error) errMsg = j.error;
          } catch { /* ignore */ }
          if (logPre) logPre.textContent += `❌ ${errMsg} (HTTP ${xhr.status})\n`;
          startBtn.textContent = uiT('app.error');
          setTimeout(() => {
            startBtn.disabled = false;
            fileInput.disabled = false;
            startBtn.textContent = uiT('app.backupBtnUpdate');
          }, 3000);
          return;
        }
        startBtn.textContent = uiT('app.backupBtnUpdating');
        pollUpdateLog();
      };

      xhr.onerror = () => {
        if (logPre) logPre.textContent += uiT('app.backupNetworkErrLog');
        startBtn.textContent = uiT('app.error');
        setTimeout(() => {
          startBtn.disabled = false;
          fileInput.disabled = false;
          startBtn.textContent = uiT('app.backupBtnUpdate');
        }, 3000);
      };

      xhr.send(file);
    } catch (error) {
      if (logPre) logPre.textContent += '❌ ' + error.message + '\n';
      startBtn.disabled = false;
      fileInput.disabled = false;
      startBtn.textContent = uiT('app.backupBtnUpdate');
    }
  });

  async function pollUpdateLog(activeBtn = startBtn) {
    let finished = false;
    for (let i = 0; i < 120; i++) {
      if (i > 0) await new Promise((r) => setTimeout(r, 800));
      try {
        const r = await fetch('/api/operations/update-log', { credentials: 'same-origin' });
        if (!r.ok) continue;
        const data = await r.json();
        if (logPre) {
          logPre.textContent = data.log || '';
          logPre.scrollTop = logPre.scrollHeight;
        }

        const lines = (data.log || '').split('\n').filter(Boolean);
        const totalSteps = 6;
        const doneSteps = lines.filter((l) => l.startsWith('✅') || l.startsWith('🎉')).length;
        if (progressBar) progressBar.style.width = Math.min(40 + Math.round((doneSteps / totalSteps) * 60), 100) + '%';

        if (data.log && (data.log.includes('[update:done] restart') || data.log.includes('[update:done] error'))) {
          finished = true;
          break;
        }
      } catch {
        // server may be restarting
      }
    }

    if (finished && logPre && logPre.textContent.includes('[update:done] restart')) {
      if (progressBar) progressBar.style.width = '100%';
      activeBtn.textContent = uiT('app.restarting');
      showToast(uiT('app.backupDoneRestart'), 'success');
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        try {
          const r = await fetch('/api/operations', { credentials: 'same-origin' });
          if (r.ok) { window.location.reload(); return; }
        } catch {}
      }
      window.location.reload();
    } else if (finished) {
      activeBtn.textContent = uiT('app.error');
      showToast(uiT('app.backupDoneError'), 'error');
      setTimeout(() => {
        startBtn.disabled = false;
        fileInput.disabled = false;
        startBtn.textContent = uiT('app.backupBtnUpdate');
      }, 3000);
    } else {
      activeBtn.textContent = uiT('app.restarting');
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        try {
          const r = await fetch('/api/operations', { credentials: 'same-origin' });
          if (r.ok) { window.location.reload(); return; }
        } catch {}
      }
      window.location.reload();
    }
  }

  // --- Проверка новой версии на GitHub + установка в один клик ---
  const checkBtn = document.getElementById('update-check-btn');
  const applyBtn = document.getElementById('update-apply-btn');
  const checkStatus = document.getElementById('update-check-status');
  let updateInfo = null;

  async function runUpdateCheck(force) {
    if (checkBtn) checkBtn.disabled = true;
    if (applyBtn) applyBtn.style.display = 'none';
    if (checkStatus) checkStatus.textContent = uiT('app.updateChecking');
    try {
      const r = await fetch('/api/operations/update-check' + (force ? '?force=1' : ''), { credentials: 'same-origin' });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || !data.ok) throw new Error(data.error || ('HTTP ' + r.status));
      updateInfo = data;
      if (!checkStatus) return;
      if (data.updateAvailable) {
        checkStatus.textContent = uiTp('app.updateAvailable', { v: data.latestVersion }) + ' ';
        if (data.releaseUrl) {
          const link = document.createElement('a');
          link.href = data.releaseUrl;
          link.target = '_blank';
          link.rel = 'noopener';
          link.textContent = uiT('app.updateNotesLink');
          checkStatus.appendChild(link);
        }
        if (applyBtn) {
          applyBtn.textContent = uiTp('app.updateInstallBtn', { v: data.latestVersion });
          applyBtn.style.display = '';
          applyBtn.disabled = false;
        }
      } else {
        checkStatus.textContent = uiTp('app.updateUpToDate', { v: data.currentVersion });
      }
    } catch (error) {
      updateInfo = null;
      if (checkStatus) checkStatus.textContent = uiT('app.updateCheckFail') + ': ' + error.message;
    } finally {
      if (checkBtn) checkBtn.disabled = false;
    }
  }

  if (checkBtn) {
    checkBtn.addEventListener('click', () => runUpdateCheck(true));
    runUpdateCheck(false);
  }

  if (applyBtn) {
    applyBtn.addEventListener('click', async () => {
      if (!updateInfo || !updateInfo.updateAvailable) return;
      if (!await confirmAction(uiTp('app.updateApplyConfirm', { v: updateInfo.latestVersion }))) return;

      applyBtn.disabled = true;
      if (checkBtn) checkBtn.disabled = true;
      startBtn.disabled = true;
      fileInput.disabled = true;
      if (progressWrap) progressWrap.style.display = 'block';
      if (progressBar) progressBar.style.width = '10%';
      if (logPre) logPre.textContent = '';

      try {
        const csrf = getCsrfTokenFromPage();
        const r = await fetch('/api/operations/update-apply', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', ...(csrf ? { 'X-CSRF-Token': csrf } : {}) },
          body: '{}'
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok || !data.ok) throw new Error(data.error || ('HTTP ' + r.status));
        applyBtn.textContent = uiT('app.backupBtnUpdating');
        pollUpdateLog(applyBtn);
      } catch (error) {
        showToast(uiT('app.backupStartFail') + ': ' + error.message, 'error');
        applyBtn.disabled = false;
        if (checkBtn) checkBtn.disabled = false;
        startBtn.disabled = false;
        fileInput.disabled = false;
      }
    });
  }
}

function attachUiAppearanceUpload() {
  const page = document.querySelector('[data-ui-appearance-page]');
  if (!page) return;
  /* Theme being edited (?theme=<id>): uploads / removals / resets / previews target that theme. */
  const editTheme = page.getAttribute('data-ui-theme') || '';
  const themeQuery = editTheme ? `&theme=${encodeURIComponent(editTheme)}` : '';

  async function uploadUiAsset(asset, file, statusEl) {
    if (!file) return;
    if (statusEl) statusEl.textContent = uiT('admin.ui.uploading');
    try {
      const csrf = getCsrfTokenFromPage();
      const resp = await fetch(`/api/admin/ui/upload?asset=${encodeURIComponent(asset)}${themeQuery}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': file.type || 'application/octet-stream',
          ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
          ...(asset === 'font' && file.name ? { 'X-Ui-Asset-Name': encodeURIComponent(file.name) } : {}),
        },
        body: file,
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data.error || uiT('admin.ui.uploadFailed'));
      applyUiAssetState(asset, data.ui || {}, data.appearance);
      if (statusEl) statusEl.textContent = uiT('admin.ui.uploadAutoHint');
      showToast(uiT('admin.ui.uploadOk'), 'success');
    } catch (error) {
      if (statusEl) statusEl.textContent = uiT('admin.ui.uploadAutoHint');
      showToast(error.message || uiT('admin.ui.uploadFailed'), 'error');
    }
  }

  async function removeUiAssetClient(asset) {
    try {
      const csrf = getCsrfTokenFromPage();
      const resp = await fetch('/api/admin/ui/remove', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
        },
        body: JSON.stringify({ asset, theme: editTheme }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data.error || uiT('admin.ui.uploadFailed'));
      applyUiAssetState(asset, data.ui || {}, data.appearance);
      showToast(uiT('admin.ui.flashRemoved'), 'success');
    } catch (error) {
      showToast(error.message || uiT('admin.ui.uploadFailed'), 'error');
    }
  }

  function syncBrandLogos(logoUrl) {
    const src = logoUrl || '/logo.png';
    document.querySelectorAll('.brand-logo').forEach((img) => {
      if (img instanceof HTMLImageElement) img.src = src;
    });
  }

  function syncBackgroundSections(hasBackground) {
    page.querySelector('[data-ui-bg-section]')?.toggleAttribute('hidden', !hasBackground);
    page.querySelector('[data-ui-bg-palette-wrap]')?.toggleAttribute('hidden', !hasBackground);
    const dynamic = page.querySelector('[name="dynamicThemeFromBg"]');
    if (dynamic) {
      dynamic.disabled = !hasBackground;
      if (!hasBackground) dynamic.checked = false;
    }
    syncDynamicBaseColorInputs();
  }

  function syncHeaderSections(hasHeader) {
    page.querySelector('[data-ui-header-section]')?.toggleAttribute('hidden', !hasHeader);
  }

  function applyUiAssetState(asset, ui, appearance) {
    const block = page.querySelector(`[data-ui-upload-status="${asset}"]`)?.closest('.ui-asset-block')
      || page.querySelector(`#ui-${asset}-input`)?.closest('.admin-field-group, .ui-asset-block, .ui-font-upload-toolbar');
    const preview = block?.querySelector('.ui-asset-block-preview, .ui-font-preview-wrap');
    const removeForm = block?.querySelector('.ui-asset-remove-form');

    if (asset === 'logo') {
      if (preview) {
        preview.innerHTML = ui.logoUrl
          ? `<img src="${escapeHtml(ui.logoUrl)}" alt="" class="ui-asset-preview">`
          : `<span class="muted">${escapeHtml(uiT('admin.ui.defaultAsset'))}</span>`;
      }
      if (removeForm) removeForm.hidden = !ui.hasLogo;
      syncBrandLogos(ui.logoUrl);
      schedulePreview();
      return;
    }
    if (asset === 'favicon') {
      if (preview) {
        preview.innerHTML = ui.faviconUrl
          ? `<img src="${escapeHtml(ui.faviconUrl)}" alt="" class="ui-asset-preview ui-asset-preview--favicon">`
          : `<span class="muted">${escapeHtml(uiT('admin.ui.defaultAsset'))}</span>`;
      }
      if (removeForm) removeForm.hidden = !ui.faviconUrl;
      schedulePreview();
      return;
    }
    if (asset === 'background') {
      if (preview) {
        preview.innerHTML = ui.backgroundUrl
          ? `<img src="${escapeHtml(ui.backgroundUrl)}" alt="" class="ui-asset-preview ui-asset-preview--bg">`
          : `<span class="muted">${escapeHtml(uiT('admin.ui.noBackground'))}</span>`;
      }
      if (removeForm) removeForm.hidden = !ui.hasBackground;
      syncBackgroundSections(Boolean(ui.hasBackground));
      schedulePreview();
      return;
    }
    if (asset === 'header' || asset === 'header-light' || asset === 'header-dark') {
      const shared = asset === 'header';
      const customUrl = shared ? ui.headerUrl : appearance?.headerVariants?.[asset.slice('header-'.length)];
      const url = customUrl || ui.headerUrl;
      if (preview) {
        preview.innerHTML = url
          ? `<img src="${escapeHtml(url)}" alt="" class="ui-asset-preview ui-asset-preview--bg">`
          : `<span class="muted">${escapeHtml(uiT('admin.ui.noHeader'))}</span>`;
      }
      if (removeForm) removeForm.hidden = !(shared ? ui.hasCustomHeader : customUrl);
      syncHeaderSections(true);
      schedulePreview();
      return;
    }
    if (asset === 'cover') {
      const dark = ui.coverFallbackUrl || '/book-fallback.png';
      const light = ui.coverFallbackLightUrl || (ui.hasCustomCover ? dark : '/book-fallback-light.png');
      syncCoverFallbackImages(dark, light);
      if (preview) {
        preview.innerHTML = ui.hasCustomCover
          ? `<img src="${escapeHtml(dark)}" alt="" class="ui-asset-preview">`
          : `<span class="muted">${escapeHtml(uiT('admin.ui.defaultAsset'))}</span>`;
      }
      if (removeForm) removeForm.hidden = !ui.hasCustomCover;
      if (appearance && typeof appearance.hasCustomCoverFallback === 'boolean') {
        setResetWrapVisible('cover', appearance.hasCustomCoverFallback);
      } else if (ui.hasCustomCover) {
        setResetWrapVisible('cover', true);
      }
      if (typeof appearance?.coverTitleColor === 'string' && appearance.coverTitleColor) {
        const colorInput = page.querySelector('[name="coverTitleColor"]');
        if (colorInput) colorInput.value = appearance.coverTitleColor;
        patchDirtyFormBaseline('ui-main-form', ['coverTitleColor']);
      }
      schedulePreview();
      return;
    }
    if (asset === 'font') {
      const fontWrap = block?.querySelector('.ui-font-upload-preview');
      if (fontWrap) {
        fontWrap.innerHTML = ui.hasCustomFont
          ? `<div class="ui-font-preview">${escapeHtml(uiT('admin.ui.fontPreviewSample'))}</div>`
          : `<span class="muted">${escapeHtml(uiT('admin.ui.fontCustomEmpty'))}</span>`;
      }
      if (removeForm) removeForm.hidden = !ui.hasCustomFont;
      const fontFamily = page.querySelector('[name="fontFamily"]');
      if (fontFamily && ui.fontFamily) fontFamily.value = ui.fontFamily;
      if (appearance) {
        applyTypographyState(appearance);
        updateResetWraps(appearance);
        patchDirtyFormBaseline('ui-main-form', 'typography');
      }
      schedulePreview();
    }
  }

  page.querySelectorAll('.ui-asset-remove-form').forEach((form) => {
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const asset = form.querySelector('[name="asset"]')?.value;
      if (!asset) return;
      if (!(await confirmAction(uiT('admin.ui.confirmRemoveAsset'), { danger: true }))) return;
      removeUiAssetClient(String(asset));
    });
  });

  page.querySelectorAll('input[data-ui-asset]').forEach((input) => {
    const asset = input.dataset.uiAsset;
    const statusEl = page.querySelector(`[data-ui-upload-status="${asset}"]`);
    input.addEventListener('change', () => {
      const file = input.files?.[0];
      if (!file) return;
      uploadUiAsset(asset, file, statusEl);
      input.value = '';
    });
  });

  function previewGlassFillOpacity(hex, surfaceOpacity, isLight) {
    const opacity = Number(surfaceOpacity);
    const base = Number.isFinite(opacity) ? opacity : 88;
    if (!isLight) return base;
    return Math.max(0, base - 14);
  }

  function buildPreviewPanelBackground(hex, surfaceOpacity, isLight) {
    const panelOpacity = previewGlassFillOpacity(hex, surfaceOpacity, isLight);
    const surface = String(hex || '').trim();
    if (!/^#[0-9a-fA-F]{6}$/.test(surface)) {
      return `color-mix(in srgb, ${surface || '#fff9f0'} ${panelOpacity}%, transparent)`;
    }
    return `color-mix(in srgb, ${surface} ${panelOpacity}%, transparent)`;
  }

  function readSurfaceOpacity() {
    const input = page.querySelector('#ui-surface-opacity');
    const value = Number(input?.value);
    return Number.isFinite(value) ? value : 88;
  }

  /* Auto colors come only from the server (POST /api/admin/ui/preview): one palette engine, no
     client-side approximation that drifts from what the site really shows. */
  const lastPalettes = { dark: null, light: null };
  const COLOR_ROLES = ['surface', 'text', 'muted', 'link', 'accent'];

  function colorRow(theme, role) {
    return page.querySelector(`[data-ui-color-row="${role}"][data-ui-color-theme="${theme}"]`);
  }

  function rowIsAuto(row) {
    return Boolean(row?.querySelector('[data-ui-color-auto]')?.checked);
  }

  function setRowColor(row, color) {
    const input = row?.querySelector('[data-ui-color-input]');
    if (!input || !/^#[0-9a-fA-F]{6}$/.test(String(color || ''))) return;
    input.value = color;
    const hex = row.querySelector('[data-ui-color-hex]');
    if (hex) hex.textContent = color;
  }

  function setRowAuto(row, auto) {
    if (!row) return;
    const chk = row.querySelector('[data-ui-color-auto]');
    const hidden = row.querySelector('[data-ui-color-auto-value]');
    const input = row.querySelector('[data-ui-color-input]');
    if (chk) chk.checked = auto;
    if (hidden) hidden.value = auto ? '1' : '0';
    if (input) input.disabled = auto;
  }

  /* `min` per role from the preview API (`contrast.min`): text roles 4.5, the accent fill 3. */
  function setRowContrast(row, ratio, min = 4.5, fill = false) {
    const badge = row?.querySelector('[data-ui-contrast]');
    if (!badge) return;
    const value = Number(ratio);
    if (!Number.isFinite(value)) {
      badge.hidden = true;
      return;
    }
    const low = value < min;
    badge.hidden = false;
    badge.textContent = `${value}:1`;
    badge.classList.toggle('is-low', low);
    badge.title = uiTp(`admin.ui.${low ? 'contrastLow' : 'contrastOk'}${fill ? 'Fill' : ''}`, { min });
  }

  /* Same threshold as GLASS_WARNING_OPACITY in theme-engine.js. */
  const GLASS_WARNING_OPACITY = 70;
  function syncGlassWarning(theme) {
    const warning = page.querySelector(`[data-ui-glass-card="${theme}"] [data-ui-glass-warning]`);
    if (!warning) return;
    const bgSection = page.querySelector('[data-ui-bg-section]');
    const hasBackground = Boolean(bgSection && !bgSection.hidden);
    const opacity = readSurfaceOpacity();
    warning.hidden = !(hasBackground && opacity < GLASS_WARNING_OPACITY);
    warning.textContent = uiTp('admin.ui.glassContrastWarning', { n: opacity });
  }

  function syncGlassPreview(theme) {
    const panel = page.querySelector(`[data-ui-glass-preview-panel="${theme}"]`);
    if (!panel) return;
    const palette = lastPalettes[theme];
    const roleColor = (role) => {
      const row = colorRow(theme, role);
      const value = row?.querySelector('[data-ui-color-input]')?.value;
      if (role === 'surface') return palette && row?.querySelector('[data-ui-color-input]')?.disabled ? palette.surface : value;
      if (row && !rowIsAuto(row)) return value;
      return palette?.[role] || value;
    };
    const glassFill = buildPreviewPanelBackground(roleColor('surface'), readSurfaceOpacity(), theme === 'light');
    const pageBg = palette?.bg || roleColor('surface');
    panel.style.background = `linear-gradient(${glassFill}, ${glassFill}), ${pageBg}`;
    panel.style.color = roleColor('text') || '';
    const muted = panel.querySelector('[data-ui-preview-role="muted"]');
    if (muted) muted.style.color = roleColor('muted') || '';
    const link = panel.querySelector('[data-ui-preview-role="link"]');
    if (link) link.style.color = roleColor('link') || '';
    const accent = panel.querySelector('[data-ui-preview-role="accent"]');
    if (accent) accent.style.setProperty('--preview-accent', roleColor('accent') || '');
    syncGlassWarning(theme);
  }

  function applyPreviewPalettes(palettes) {
    if (!palettes) return;
    for (const theme of ['dark', 'light']) {
      const palette = palettes[theme];
      if (!palette) continue;
      lastPalettes[theme] = palette;
      for (const role of COLOR_ROLES) {
        const row = colorRow(theme, role);
        if (!row) continue;
        const input = row.querySelector('[data-ui-color-input]');
        if (role === 'surface' ? input?.disabled : rowIsAuto(row)) setRowColor(row, palette[role]);
        if (role !== 'surface') setRowContrast(row, palette.contrast?.[role], palette.contrast?.min?.[role] ?? 4.5, role === 'accent');
      }
      syncGlassPreview(theme);
    }
  }

  function markActivePreset(id) {
    page.querySelectorAll('[data-ui-preset]').forEach((b) => {
      const on = b.dataset.uiPreset === id;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    const custom = page.querySelector('[data-ui-preset-custom]');
    if (custom) custom.hidden = id !== 'custom';
  }

  page.querySelectorAll('[data-ui-color-row]').forEach((row) => {
    const theme = row.dataset.uiColorTheme;
    const input = row.querySelector('[data-ui-color-input]');
    input?.addEventListener('input', () => {
      setRowColor(row, input.value);
      syncGlassPreview(theme);
      markActivePreset('custom');
      setResetWrapVisible('colors', true);
      schedulePreview();
    });
    row.querySelector('[data-ui-color-auto]')?.addEventListener('change', (event) => {
      setRowAuto(row, event.target.checked);
      syncGlassPreview(theme);
      markActivePreset('custom');
      setResetWrapVisible('colors', true);
      schedulePreview();
    });
  });
  ['dark', 'light'].forEach((theme) => syncGlassPreview(theme));

  function syncDynamicBaseColorInputs() {
    const dynamic = page.querySelector('[name="dynamicThemeFromBg"]')?.checked;
    page.querySelectorAll('[data-ui-glass-color]').forEach((input) => {
      input.disabled = Boolean(dynamic);
    });
  }

  page.querySelector('[name="dynamicThemeFromBg"]')?.addEventListener('change', (event) => {
    syncDynamicBaseColorInputs();
    markActivePreset(event.target.checked ? '' : 'custom');
    setResetWrapVisible('colors', true);
    schedulePreview();
  });
  syncDynamicBaseColorInputs();

  // ── Live preview (apply draft to the page without saving) ──
  const mainForm = document.getElementById('ui-main-form');
  const previewBar = page.querySelector('[data-ui-preview-bar]');
  let previewStyleEl = null;
  let previewFontLink = null;
  let previewTimer = 0;
  let showPreviewBar = false;

  function ensurePreviewStyle() {
    if (!previewStyleEl) {
      previewStyleEl = document.createElement('style');
      previewStyleEl.id = 'ui-live-preview';
      document.head.appendChild(previewStyleEl);
    }
    return previewStyleEl;
  }

  function setRootAttr(name, on) {
    if (on) document.documentElement.setAttribute(name, '1');
    else document.documentElement.removeAttribute(name);
  }

  function applyPreview(data, { showBar = false } = {}) {
    if (!data || !Array.isArray(data.vars)) return;
    ensurePreviewStyle().textContent = `:root{${data.vars.join(';')}}`;
    const attrs = data.attrs || {};
    setRootAttr('data-ui-theme', attrs.theme);
    setRootAttr('data-ui-sliders', attrs.sliders);
    setRootAttr('data-ui-bg', attrs.bg);
    setRootAttr('data-ui-header', attrs.header);
    if (attrs.headerFit === 'cover' || attrs.headerFit === 'contain') {
      document.documentElement.setAttribute('data-ui-header-fit', attrs.headerFit);
    } else {
      document.documentElement.removeAttribute('data-ui-header-fit');
    }
    if (attrs.logo === false) document.documentElement.setAttribute('data-ui-logo', '0');
    else document.documentElement.removeAttribute('data-ui-logo');
    if (attrs.manuscript === false) document.documentElement.setAttribute('data-ui-manuscript', '0');
    else document.documentElement.removeAttribute('data-ui-manuscript');
    if (attrs.book3d === false) document.documentElement.setAttribute('data-ui-book3d', '0');
    else document.documentElement.removeAttribute('data-ui-book3d');
    if (typeof attrs.decor === 'string' && attrs.decor) document.documentElement.setAttribute('data-ui-decor', attrs.decor.split(',').join(' '));
    else if (attrs.decor !== undefined) document.documentElement.removeAttribute('data-ui-decor');
    if (attrs.coverDim === false) document.documentElement.setAttribute('data-ui-cover-dim', '0');
    else if (attrs.coverDim !== undefined) document.documentElement.removeAttribute('data-ui-cover-dim');
    setRootAttr('data-ui-shape', attrs.shape);
    setRootAttr('data-ui-typography', attrs.typography);
    if (data.webfont && /^[a-z0-9-]+$/.test(data.webfont)) {
      const href = new URL(`/fonts/${data.webfont}.css`, location.origin).href;
      if (!previewFontLink) {
        previewFontLink = document.createElement('link');
        previewFontLink.rel = 'stylesheet';
        previewFontLink.id = 'ui-preview-font';
        document.head.appendChild(previewFontLink);
      }
      if (previewFontLink.href !== href) previewFontLink.href = href;
    }
    if (data.coverWebfont && /^[a-z0-9-]+$/.test(data.coverWebfont)) {
      const href = new URL(`/fonts/${data.coverWebfont}.css`, location.origin).href;
      let coverLink = document.getElementById('ui-preview-cover-font');
      if (!coverLink) {
        coverLink = document.createElement('link');
        coverLink.rel = 'stylesheet';
        coverLink.id = 'ui-preview-cover-font';
        document.head.appendChild(coverLink);
      }
      if (coverLink.href !== href) coverLink.href = href;
    }
    if (data.manuscriptWebfont && /^[a-z0-9-]+$/.test(data.manuscriptWebfont)) {
      const href = new URL(`/fonts/${data.manuscriptWebfont}.css`, location.origin).href;
      let manuscriptLink = document.getElementById('ui-preview-manuscript-font');
      if (!manuscriptLink) {
        manuscriptLink = document.createElement('link');
        manuscriptLink.rel = 'stylesheet';
        manuscriptLink.id = 'ui-preview-manuscript-font';
        document.head.appendChild(manuscriptLink);
      }
      if (manuscriptLink.href !== href) manuscriptLink.href = href;
    }
    mountManuscriptWash();
    if (previewBar) previewBar.hidden = !showBar;
  }

  function collectDraft() {
    const draft = {};
    if (!mainForm) return draft;
    page.querySelectorAll('[form="ui-main-form"]').forEach((el) => {
      if (!(el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement)) return;
      const name = el.name;
      if (!name) return;
      if (el instanceof HTMLInputElement) {
        if (el.type === 'checkbox') {
          draft[name] = el.checked ? (el.value || '1') : '0';
        } else if (el.type === 'radio') {
          if (el.checked) draft[name] = el.value;
        } else if (!el.disabled) {
          draft[name] = el.value;
        }
      } else if (!el.disabled) {
        draft[name] = el.value;
      }
    });
    return draft;
  }

  async function runPreview() {
    try {
      const csrf = getCsrfTokenFromPage();
      const resp = await fetch('/api/admin/ui/preview', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
        },
        body: JSON.stringify({ ...collectDraft(), ...(editTheme ? { theme: editTheme } : {}) }),
      });
      if (!resp.ok) return;
      const data = await resp.json().catch(() => null);
      if (data && data.ok) {
        applyPreview(data, { showBar: showPreviewBar });
        applyPreviewPalettes(data.palettes);
      }
    } catch { /* preview is best-effort */ }
  }

  function schedulePreview({ showBar = true } = {}) {
    if (showBar) showPreviewBar = true;
    if (previewTimer) clearTimeout(previewTimer);
    previewTimer = window.setTimeout(runPreview, 120);
  }

  function setResetWrapVisible(section, visible) {
    const wrap = page.querySelector(`[data-ui-reset-wrap="${section}"]`);
    if (wrap) wrap.hidden = !visible;
  }

  // Radius scale field visibility follows the radius preset select.
  const radiusPresetSel = page.querySelector('[name="radiusPreset"]');
  const radiusScaleField = page.querySelector('[data-ui-radius-scale-field]');
  function syncRadiusScaleField() {
    if (radiusScaleField) radiusScaleField.hidden = radiusPresetSel?.value !== 'custom';
  }
  radiusPresetSel?.addEventListener('change', () => { syncRadiusScaleField(); setResetWrapVisible('shape', true); schedulePreview(); });
  syncRadiusScaleField();

  const manuscriptWashChk = page.querySelector('[name="manuscriptWash"]');
  const manuscriptFields = page.querySelector('[data-ui-manuscript-fields]');
  function syncManuscriptFields() {
    if (manuscriptFields) manuscriptFields.hidden = Boolean(manuscriptWashChk) && !manuscriptWashChk.checked;
  }
  manuscriptWashChk?.addEventListener('change', syncManuscriptFields);
  syncManuscriptFields();

  // Accent / overlay color: hex label + auto checkbox enable/disable.
  function bindAutoColor(colorSel, autoAttr, hexAttr, autoHiddenId, resetSection) {
    page.querySelectorAll(`[${colorSel}]`).forEach((input) => {
      const key = input.getAttribute(colorSel);
      const hexEl = page.querySelector(`[${hexAttr}="${key}"]`);
      input.addEventListener('input', () => {
        if (hexEl) hexEl.textContent = input.value;
        if (resetSection) setResetWrapVisible(resetSection, true);
        schedulePreview();
      });
    });
    page.querySelectorAll(`[${autoAttr}]`).forEach((chk) => {
      const key = chk.getAttribute(autoAttr);
      const colorInput = page.querySelector(`[${colorSel}="${key}"]`);
      const hidden = page.querySelector(`#${autoHiddenId}-${key}`);
      chk.addEventListener('change', () => {
        if (hidden) hidden.value = chk.checked ? '1' : '0';
        if (colorInput) colorInput.disabled = chk.checked;
        if (resetSection) setResetWrapVisible(resetSection, true);
        schedulePreview();
      });
    });
  }
  bindAutoColor('data-ui-overlay', 'data-ui-overlay-auto', 'data-ui-overlay-hex', 'ui-overlay-auto', 'sliders');

  page.querySelector('[name="shadowPreset"]')?.addEventListener('change', () => {
    setResetWrapVisible('shape', true);
    schedulePreview();
  });
  page.querySelectorAll('[name="fontFamily"], [name="fontSize"], [name="density"]').forEach((el) => {
    el.addEventListener('change', () => {
      setResetWrapVisible('typography', true);
      schedulePreview();
    });
  });

  // Theme presets: apply surface + accent, put text / muted / link back on auto, then preview.
  page.querySelectorAll('[data-ui-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const map = [
        { theme: 'dark', surface: btn.dataset.presetDark, accent: btn.dataset.presetAccentDark },
        { theme: 'light', surface: btn.dataset.presetLight, accent: btn.dataset.presetAccentLight },
      ];
      const dynamic = page.querySelector('[name="dynamicThemeFromBg"]');
      if (dynamic?.checked) { dynamic.checked = false; syncDynamicBaseColorInputs(); }
      for (const { theme, surface, accent } of map) {
        const surfaceRow = colorRow(theme, 'surface');
        if (surfaceRow && surface) {
          surfaceRow.querySelector('[data-ui-color-input]').disabled = false;
          setRowColor(surfaceRow, surface);
        }
        for (const role of ['text', 'muted', 'link']) setRowAuto(colorRow(theme, role), true);
        const accentRow = colorRow(theme, 'accent');
        const hasAccent = Boolean(accent) && /^#[0-9a-fA-F]{6}$/.test(accent);
        setRowAuto(accentRow, !hasAccent);
        if (hasAccent) setRowColor(accentRow, accent);
        syncGlassPreview(theme);
      }
      markActivePreset(btn.dataset.uiPreset);
      setResetWrapVisible('colors', true);
      if (mainForm) mainForm.classList.add('is-dirty');
      schedulePreview();
    });
  });

  // All appearance controls (including those outside #ui-main-form via form=) trigger preview.
  page.addEventListener('input', (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    if (target.closest('[data-ui-appearance-page]') && target.form === mainForm) {
      if (String(target.name || '').startsWith('coverTitle')) setResetWrapVisible('cover', true);
      if (String(target.name || '').startsWith('manuscript') && target.name !== 'manuscriptWash') {
        setResetWrapVisible('manuscript', true);
      }
      schedulePreview();
    }
  });
  page.addEventListener('change', (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    if (target.closest('[data-ui-appearance-page]') && target.form === mainForm) {
      if (String(target.name || '').startsWith('coverTitle')) setResetWrapVisible('cover', true);
      if (String(target.name || '').startsWith('manuscript') && target.name !== 'manuscriptWash') {
        setResetWrapVisible('manuscript', true);
      }
      schedulePreview();
    }
  });
  page.querySelector('#admin-site-name')?.addEventListener('input', schedulePreview);
  page.querySelector('#admin-home-subtitle')?.addEventListener('input', schedulePreview);

  page.querySelectorAll('input[type="range"]').forEach((input) => {
    const valueEl = page.querySelector(`[data-ui-range-value="${input.name}"]`);
    if (!valueEl) return;
    const syncDisplay = () => {
      valueEl.textContent = input.value;
      if (input.name === 'surfaceOpacity') {
        ['dark', 'light'].forEach((theme) => syncGlassPreview(theme));
      }
    };
    const sync = () => {
      syncDisplay();
      if (['bgBlur', 'bgOverlay', 'surfaceOpacity', 'surfaceBlur'].includes(input.name)) {
        setResetWrapVisible('sliders', true);
      }
      if (input.name === 'radiusScale') setResetWrapVisible('shape', true);
      if (input.name === 'headingScale') setResetWrapVisible('typography', true);
      if (input.name === 'manuscriptInk' || input.name === 'manuscriptSize') {
        setResetWrapVisible('manuscript', true);
      }
      schedulePreview();
    };
    input.addEventListener('input', sync);
    syncDisplay();
  });

  page.querySelectorAll('[name="bgSize"], [name="bgPosition"]').forEach((sel) => {
    sel.addEventListener('change', () => {
      setResetWrapVisible('sliders', true);
      schedulePreview();
    });
  });

  function setHiddenFlag(name, auto) {
    const el = page.querySelector(`[name="${name}"]`);
    if (el) el.value = auto ? '1' : '0';
  }

  function setRangeField(name, value) {
    const input = page.querySelector(`[form="ui-main-form"][name="${name}"]`);
    if (!input) return;
    input.value = value;
    page.querySelector(`[data-ui-range-value="${name}"]`)?.replaceChildren(String(value));
  }

  function setOverlayColor(theme, color, auto) {
    const colorInput = page.querySelector(`[data-ui-overlay="${theme}"]`);
    const autoChk = page.querySelector(`[data-ui-overlay-auto="${theme}"]`);
    const hidden = page.querySelector(`#ui-overlay-auto-${theme}`);
    const hexEl = page.querySelector(`[data-ui-overlay-hex="${theme}"]`);
    if (autoChk) autoChk.checked = auto;
    if (hidden) hidden.value = auto ? '1' : '0';
    if (colorInput) {
      colorInput.disabled = auto;
      if (!auto && color) colorInput.value = color;
    }
    if (hexEl && !auto && color) hexEl.textContent = color;
  }

  function applySlidersState(st) {
    setRangeField('bgBlur', st.blur);
    setRangeField('bgOverlay', st.bgContrast);
    setRangeField('surfaceOpacity', st.surfaceOpacity);
    setRangeField('surfaceBlur', st.surfaceBlur);
    const bgSize = page.querySelector('[name="bgSize"]');
    if (bgSize) bgSize.value = st.bgSize;
    const bgPos = page.querySelector('[name="bgPosition"]');
    if (bgPos) bgPos.value = st.bgPosition;
    ['dark', 'light'].forEach((theme) => syncGlassPreview(theme));
  }

  function applyColorsState(st) {
    const dynamic = page.querySelector('[name="dynamicThemeFromBg"]');
    if (dynamic) dynamic.checked = Boolean(st.dynamicThemeFromBg);
    syncDynamicBaseColorInputs();
    for (const theme of ['dark', 'light']) {
      const sfx = theme === 'dark' ? 'Dark' : 'Light';
      setRowColor(colorRow(theme, 'surface'), st[`glassColor${sfx}`]);
      const roles = {
        text: ['glassText', 'glassTextAuto'],
        muted: ['glassMuted', 'glassMutedAuto'],
        link: ['glassLink', 'glassLinkAuto'],
        accent: ['glassAccent', 'glassAccentAuto'],
      };
      for (const [role, [colorKey, autoKey]] of Object.entries(roles)) {
        const row = colorRow(theme, role);
        setRowAuto(row, Boolean(st[`${autoKey}${sfx}`]));
        setRowColor(row, st[`${colorKey}${sfx}`]);
      }
      setOverlayColor(theme, st[`overlayColor${sfx}`], Boolean(st[`overlayColorAuto${sfx}`]));
      syncGlassPreview(theme);
    }
    markActivePreset(st.activePreset || '');
  }

  function applyShapeState(st) {
    const radiusPreset = page.querySelector('[name="radiusPreset"]');
    if (radiusPreset) radiusPreset.value = st.radiusPreset;
    setRangeField('radiusScale', st.radiusScale);
    const shadow = page.querySelector('[name="shadowPreset"]');
    if (shadow) shadow.value = st.shadowPreset;
    syncRadiusScaleField();
  }

  function applyTypographyState(st) {
    const fontFamily = page.querySelector('[name="fontFamily"]');
    if (fontFamily) fontFamily.value = st.fontFamily;
    const fontSize = page.querySelector('[name="fontSize"]');
    if (fontSize) fontSize.value = String(st.fontSize);
    setRangeField('headingScale', st.headingScale);
    const density = page.querySelector('[name="density"]');
    if (density) density.value = st.density;
    page.querySelectorAll('.ui-font-upload-toolbar .ui-asset-remove-form').forEach((form) => {
      form.hidden = !st.hasCustomFont;
    });
  }

  function applyManuscriptState(st) {
    const font = page.querySelector('[name="manuscriptFont"]');
    if (font) font.value = st.manuscriptFont || 'pochaevsk';
    setRangeField('manuscriptInk', st.manuscriptInk);
    setRangeField('manuscriptSize', st.manuscriptSize);
    const text = page.querySelector('[name="manuscriptText"]');
    if (text) text.value = st.manuscriptText || '';
  }

  function applyCoverState(st) {
    const font = page.querySelector('[name="coverTitleFont"]');
    if (font) font.value = st.coverTitleFont;
    const color = page.querySelector('[name="coverTitleColor"]');
    if (color && st.coverTitleColor) color.value = st.coverTitleColor;
    setRangeField('coverTitleSize', st.coverTitleSize);
    setRangeField('coverTitleX', st.coverTitleX);
    setRangeField('coverTitleY', st.coverTitleY);
    setRangeField('coverTitleShadow', st.coverTitleShadow);
    applyUiAssetState('cover', {
      coverFallbackUrl: st.coverFallbackUrl,
      coverFallbackLightUrl: st.coverFallbackLightUrl,
      hasCustomCover: st.hasCustomCover,
    }, st);
  }

  function updateResetWraps(st) {
    setResetWrapVisible('sliders', st.hasCustomThemeSliders);
    setResetWrapVisible('colors', st.hasCustomThemeColors);
    setResetWrapVisible('shape', st.hasCustomThemeShape);
    setResetWrapVisible('typography', st.hasCustomThemeTypography);
    setResetWrapVisible('cover', st.hasCustomCoverFallback);
    setResetWrapVisible('manuscript', st.hasCustomManuscript);
  }

  const RESET_FLASH = {
    sliders: 'admin.ui.flashResetSliders',
    colors: 'admin.ui.flashResetColors',
    shape: 'admin.ui.flashResetShape',
    typography: 'admin.ui.flashResetTypography',
    cover: 'admin.ui.flashResetCover',
    manuscript: 'admin.ui.flashResetManuscript',
  };

  async function runAppearanceReset(section) {
    const flashKey = RESET_FLASH[section];
    if (!flashKey) return;
    const btn = page.querySelector(`[data-ui-reset="${section}"]`);
    if (btn?.disabled) return;
    const label = (btn?.textContent || section).trim();
    if (!(await confirmAction(uiTp('admin.ui.confirmResetSection', { label }), { danger: true }))) return;
    if (btn) btn.disabled = true;
    try {
      const csrf = getCsrfTokenFromPage();
      const resp = await fetch(`/api/admin/ui/reset/${encodeURIComponent(section)}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
        },
        body: JSON.stringify(editTheme ? { theme: editTheme } : {}),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data.error || uiT('app.errorPrefix'));
      const st = data.state;
      if (!st) throw new Error(uiT('app.errorPrefix'));
      if (section === 'sliders') applySlidersState(st);
      else if (section === 'colors') applyColorsState(st);
      else if (section === 'shape') applyShapeState(st);
      else if (section === 'typography') applyTypographyState(st);
      else if (section === 'cover') applyCoverState(st);
      else if (section === 'manuscript') applyManuscriptState(st);
      updateResetWraps(st);
      schedulePreview();
      patchDirtyFormBaseline('ui-main-form', section);
      showToast(uiT(flashKey), 'success');
    } catch (error) {
      showToast(error.message || uiT('app.errorPrefix'), 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  page.querySelectorAll('[data-ui-reset]').forEach((btn) => {
    btn.addEventListener('click', () => runAppearanceReset(btn.dataset.uiReset));
  });

  async function runRefreshBgPalette() {
    const btn = page.querySelector('[data-ui-refresh-bg-palette]');
    if (btn?.disabled) return;
    if (btn) btn.disabled = true;
    try {
      const csrf = getCsrfTokenFromPage();
      const resp = await fetch('/api/admin/ui/refresh-bg-palette', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
        },
        body: JSON.stringify(editTheme ? { theme: editTheme } : {}),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data.error || uiT('app.errorPrefix'));
      const st = data.state;
      if (!st) throw new Error(uiT('app.errorPrefix'));
      applyColorsState(st);
      updateResetWraps(st);
      schedulePreview();
      patchDirtyFormBaseline('ui-main-form', 'colors');
      showToast(uiT('admin.ui.flashBgPaletteRefreshed'), 'success');
    } catch (error) {
      showToast(error.message || uiT('app.errorPrefix'), 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  page.querySelector('[data-ui-refresh-bg-palette]')?.addEventListener('click', () => runRefreshBgPalette());

  // Sync live preview with the current form (preserves panel glass after asset changes).
  showPreviewBar = false;
  schedulePreview({ showBar: false });
}

function registrationInviteShareUrl(token, serverUrl) {
  const code = String(token || '').trim();
  const fromServer = String(serverUrl || '').trim();
  if (/^https?:\/\//i.test(fromServer)) return fromServer;
  if (fromServer.includes('/register?invite=')) {
    try {
      return new URL(fromServer, window.location.origin).href;
    } catch {
      /* fall through */
    }
  }
  if (!code) return '';
  return `${window.location.origin}/register?invite=${encodeURIComponent(code)}`;
}

function attachRegistrationInviteForm() {
  const form = document.getElementById('registration-invite-form');
  if (!form) return;
  const tokenInput = document.getElementById('registration-invite-token');
  const linkWrap = document.getElementById('registration-invite-link-wrap');
  const linkInput = document.getElementById('registration-invite-url');
  const copyBtn = form.querySelector('[data-copy-invite]');
  const syncInviteLink = (token, serverUrl) => {
    const url = registrationInviteShareUrl(token, serverUrl);
    if (linkInput) linkInput.value = url;
    if (copyBtn) {
      if (url) copyBtn.setAttribute('data-copy-text', url);
      else copyBtn.removeAttribute('data-copy-text');
    }
    if (linkWrap) linkWrap.style.display = url ? '' : 'none';
    return url;
  };
  copyBtn?.addEventListener('click', async () => {
    const text = registrationInviteShareUrl(tokenInput?.value, linkInput?.value || copyBtn.getAttribute('data-copy-text'));
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      showToast(copyBtn.getAttribute('data-copy-done') || uiT('admin.users.inviteCopied'), 'success');
    } catch {
      if (linkInput) {
        linkInput.focus();
        linkInput.select();
      }
    }
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const btn = event.submitter || form.querySelector('button[type="submit"]');
    const params = new URLSearchParams(new FormData(form));
    if (btn?.name) params.set(btn.name, btn.value);
    const csrfMeta = document.querySelector('meta[name="csrf-token"]');
    const headers = { Accept: 'application/json' };
    if (csrfMeta) headers['x-csrf-token'] = csrfMeta.content;
    const prevHtml = btn ? btn.innerHTML : '';
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = '<span class="btn-spinner"></span>' + escapeHtml(uiT('app.running') || '\u0412\u044b\u043f\u043e\u043b\u043d\u044f\u0435\u0442\u0441\u044f\u2026');
    }
    const endpoint = form.getAttribute('action') || '/admin/settings/registration-invite';
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        credentials: 'same-origin',
        headers,
        body: params
      });
      const data = await response.json().catch(() => null);
      if (!data) {
        showToast(uiT('app.networkError'), 'error');
        return;
      }
      if (!data.ok) {
        showToast(data.flash || uiT('app.errorPrefix'), 'error');
        return;
      }
      if (tokenInput && typeof data.token === 'string') tokenInput.value = data.token;
      syncInviteLink(data.token, data.url);
      if (data.flash) showToast(data.flash, 'success');
    } catch {
      showToast(uiT('app.networkError'), 'error');
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = prevHtml;
      }
    }
  });
}

function attachCopyButtons() {
  document.addEventListener('click', async (event) => {
    const btn = event.target.closest('[data-copy-from], [data-copy-text]');
    if (!btn || btn.hasAttribute('data-copy-invite')) return;
    const input = document.querySelector(btn.getAttribute('data-copy-from') || '');
    const text = String(btn.getAttribute('data-copy-text') || input?.value || '').trim();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      showToast(btn.getAttribute('data-copy-done') || uiT('admin.users.inviteCopied'), 'success');
    } catch {
      input?.focus();
      input?.select();
    }
  });
}

function attachAdminRecaptchaDisclosure() {
  const details = document.querySelector('.admin-recaptcha-disclosure, [data-admin-collapse="recaptcha"], [data-admin-collapse="admin-recaptcha"]')
    || document.querySelector('form[action="/admin/settings/recaptcha"]')?.closest('details');
  if (!details) return;
  const form = details.querySelector('form[action="/admin/settings/recaptcha"]');

  function collapseRecaptchaDisclosure() {
    details.open = false;
    details.removeAttribute('open');
    const active = document.activeElement;
    if (active && details.contains(active) && typeof active.blur === 'function') {
      active.blur();
    }
  }

  function stripRecaptchaSavedFromUrl() {
    try {
      const params = new URLSearchParams(window.location.search);
      if (params.get('recaptcha') !== 'saved') return;
      params.delete('recaptcha');
      const q = params.toString();
      const path = `${window.location.pathname}${q ? `?${q}` : ''}${window.location.hash}`;
      window.history.replaceState(null, '', path);
    } catch { /* ignore */ }
  }

  function applySavedRecaptchaState() {
    try {
      const params = new URLSearchParams(window.location.search);
      if (params.get('recaptcha') !== 'saved') return;
      collapseRecaptchaDisclosure();
      stripRecaptchaSavedFromUrl();
      requestAnimationFrame(() => {
        collapseRecaptchaDisclosure();
      });
    } catch { /* ignore */ }
  }

  applySavedRecaptchaState();
  window.addEventListener('pageshow', (ev) => {
    if (ev.persisted) applySavedRecaptchaState();
  });

  if (form) {
    form.addEventListener('submit', () => {
      collapseRecaptchaDisclosure();
    });
  }

  document.addEventListener('click', (e) => {
    if (!details.open) return;
    const t = e.target;
    if (t instanceof Node && details.contains(t)) return;
    collapseRecaptchaDisclosure();
  });
}

function attachSourceEdit() {
  const editBtns = document.querySelectorAll('[data-edit-source]');
  if (!editBtns.length) return;

  for (const btn of editBtns) {
    const id = btn.dataset.editSource;
    const editRow = document.getElementById(`source-edit-${id}`);
    const nameInput = editRow?.querySelector(`[data-edit-name="${id}"]`);
    const pathInput = editRow?.querySelector(`[data-edit-path="${id}"]`);
    const hint = editRow?.querySelector(`[data-edit-hint="${id}"]`);
    const checkBtn = editRow?.querySelector(`[data-check-edit="${id}"]`);
    const saveBtn = editRow?.querySelector(`[data-save-edit="${id}"]`);
    const cancelBtn = editRow?.querySelector(`[data-cancel-edit="${id}"]`);
    const actionsDiv = document.querySelector(`[data-source-actions="${id}"]`);
    const nameText = document.querySelector(`[data-source-name="${id}"]`);
    const pathText = document.querySelector(`[data-path-status="${id}"]`);

    if (!editRow || !nameInput || !pathInput || !hint || !checkBtn || !saveBtn || !cancelBtn) continue;

    const showEditor = () => {
      editRow.style.display = '';
      if (actionsDiv) actionsDiv.style.display = 'none';
      hint.textContent = '';
      hint.style.color = '';
      nameInput.focus();
    };
    const hideEditor = () => {
      editRow.style.display = 'none';
      if (actionsDiv) actionsDiv.style.display = '';
      hint.textContent = '';
      hint.style.color = '';
    };

    btn.addEventListener('click', showEditor);
    cancelBtn.addEventListener('click', hideEditor);

    checkBtn.addEventListener('click', async () => {
      hint.textContent = uiT('app.adminProbeRunning') || 'Checking…';
      hint.style.color = '';
      try {
        const probe = await fetch('/api/sources/probe', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ path: pathInput.value })
        }).then(r => r.json());
        if (probe.ok && probe.exists) {
          hint.textContent = (uiT('app.adminPathFound') || 'Path found') + (probe.isFile ? ' (INPX)' : ` (${probe.inpxFiles?.length ?? 0} INPX)`);
          hint.style.color = 'var(--success)';
        } else {
          hint.textContent = uiT('app.adminPathMissing') || 'Path not found';
          hint.style.color = 'var(--danger)';
        }
      } catch {
        hint.textContent = 'Error';
        hint.style.color = 'var(--danger)';
      }
    });

    saveBtn.addEventListener('click', async () => {
      const newName = nameInput.value.trim();
      const newPath = pathInput.value.trim();
      if (!newName || !newPath) return;
      saveBtn.disabled = true;
      try {
        const csrf = getCsrfTokenFromPage();
        const headers = { 'Content-Type': 'application/json' };
        if (csrf) headers['X-CSRF-Token'] = csrf;
        const resp = await fetch(`/api/admin/sources/${id}/edit`, {
          method: 'POST',
          credentials: 'same-origin',
          headers,
          body: JSON.stringify({ name: newName, path: newPath })
        });
        const data = await resp.json().catch(() => ({}));
        if (data.ok && data.source) {
          if (nameText) nameText.textContent = data.source.name;
          if (pathText) pathText.textContent = data.source.path;
          const row = document.querySelector(`tr[data-source-id="${id}"]`);
          if (row) row.dataset.sourcePath = data.source.path;
          const delBtn = document.querySelector(`[data-delete-source="${id}"]`);
          if (delBtn) delBtn.dataset.sourceName = data.source.name;
          hideEditor();
          showToast(uiT('app.adminPathSaved') || 'Saved', 'success');
        } else {
          hint.textContent = data.error || 'Error';
          hint.style.color = 'var(--danger)';
        }
      } catch {
        hint.textContent = 'Error';
        hint.style.color = 'var(--danger)';
      } finally {
        saveBtn.disabled = false;
      }
    });
  }

  /* Автопроверка текущих путей при загрузке страницы */
  async function checkCurrentPaths() {
    for (const row of document.querySelectorAll('tr[data-source-id]')) {
      const id = row.dataset.sourceId;
      const pathText = row.querySelector(`[data-path-status="${id}"]`);
      if (!pathText || !id) continue;
      try {
        const res = await fetch(`/api/admin/sources/${id}/check-path`, { credentials: 'same-origin' });
        const data = await res.json();
        if (!data.exists) {
          pathText.style.color = 'var(--danger)';
          pathText.title = uiT('app.adminPathMissing') || 'Path not found — click Edit to fix';
        } else {
          pathText.style.color = '';
          pathText.title = '';
        }
      } catch {
        /* ignore */
      }
    }
  }
  checkCurrentPaths();
}

function attachSourcesReindex() {
  const buttons = document.querySelectorAll('[data-reindex-btn]');
  if (!buttons.length) return;
  const controlsRoot = document.querySelector('[data-admin-index-controls]');
  if (controlsRoot) {
    const currentController = String(controlsRoot.dataset.progressController || '');
    if (currentController && currentController !== 'sources-reindex') return;
    controlsRoot.dataset.progressController = 'sources-reindex';
  }

  const progress = document.getElementById('sources-index-progress');
  const progressText = document.getElementById('sources-progress-text');
  const progressArchive = document.getElementById('sources-progress-archive');
  const progressBar = document.getElementById('sources-progress-bar');
  const progressTime = document.getElementById('sources-progress-time');
  const pauseToggleButtons = [...document.querySelectorAll('[data-operation-action="reindex-toggle-pause"]')];
  const stopButtons = [...document.querySelectorAll('[data-operation-action="reindex-stop"]')];
  let polling = false;

  function showProgress(text, percent, archiveText = '', timeText = '') {
    if (progress) progress.style.display = '';
    if (progressText) progressText.innerHTML = text;
    if (progressArchive) progressArchive.textContent = archiveText ? String(archiveText) : '';
    if (progressBar) progressBar.style.width = Math.min(100, Math.max(0, percent)) + '%';
    if (progressTime) progressTime.textContent = timeText;
  }

  function hideProgress() {
    if (progress) progress.style.display = 'none';
  }

  function setButtonsDisabled(disabled) {
    buttons.forEach((b) => { b.disabled = disabled; });
  }

  function syncIndexControlButtons(status) {
    if (!pauseToggleButtons.length && !stopButtons.length) return;
    const active = Boolean(status?.active);
    const paused = Boolean(status?.pauseRequested || status?.paused);
    for (const btn of pauseToggleButtons) {
      btn.disabled = !active;
      btn.dataset.reindexPaused = paused ? '1' : '0';
      btn.dataset.operationLabel = paused ? uiT('app.adminIndexResumeLabel') : uiT('app.adminIndexPauseLabel');
      btn.textContent = paused ? uiT('app.adminIndexResume') : uiT('app.adminIndexPause');
    }
    for (const btn of stopButtons) {
      btn.disabled = !active;
    }
  }

  async function refreshSourcesTable() {
    try {
      const res = await fetch('/api/sources', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
      if (!res.ok) return;
      const loc = getUiLocale() === 'en' ? 'en-US' : 'ru-RU';
      const { sources } = await res.json();
      for (const s of sources) {
        const row = document.querySelector(`tr[data-source-id="${s.id}"]`);
        if (!row) continue;
        const booksCell = row.querySelector('[data-source-books]');
        if (booksCell) booksCell.textContent = Number(s.bookCount || 0).toLocaleString(loc);
        const indexedCell = row.querySelector('[data-source-indexed]');
        if (indexedCell) {
          if (s.lastIndexedAt) {
            try { indexedCell.textContent = new Date(s.lastIndexedAt).toLocaleDateString(loc, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }); }
            catch { indexedCell.textContent = s.lastIndexedAt; }
          } else {
            indexedCell.textContent = '\u2014';
          }
        }
      }
    } catch {}
  }

  async function pollProgress() {
    if (polling) return;
    polling = true;
    setButtonsDisabled(true);

    const POLL_MS = 1500;
    const MAX_CONSECUTIVE_POLL_FAILS = 20;
    let consecutiveFails = 0;
    let stoppedWhileActiveUnknown = false;

    while (true) {
      await new Promise((r) => setTimeout(r, POLL_MS));
      try {
        const res = await fetch('/api/index-status', { credentials: 'same-origin' });
        if (!res.ok) {
          consecutiveFails += 1;
          if (consecutiveFails >= MAX_CONSECUTIVE_POLL_FAILS) {
            stoppedWhileActiveUnknown = true;
            break;
          }
          continue;
        }
        const status = await res.json();
        consecutiveFails = 0;
        syncIndexControlButtons(status);
        const phase = String(status?.phase || '');
        const stillBusy = Boolean(status?.active) || phase === 'maintenance';
        if (stillBusy) {
          const imported = Math.max(0, Math.floor(Number(status.importedBooks) || 0));
          const unique = Math.max(0, Math.floor(Number(status.uniqueBooks) || 0));
          const phaseDone = Number(status.phaseDone || 0);
          const phaseTotal = Number(status.phaseTotal || 0);
          const phaseLabel = String(status.phaseLabel || '');
          let percent = 0;
          let title = escapeHtml(uiT('app.adminIndexingLabel'));
          let detail = '';
          let indeterminate = false;
          if (phase === 'fts') {
            percent = phaseTotal > 0 ? Math.min(100, Math.round((phaseDone / phaseTotal) * 100)) : 0;
            title = escapeHtml(uiT('app.adminIndexPhaseFts'));
            detail = phaseTotal > 0 ? `<span class="muted" style="margin-left:12px">${phaseDone} / ${phaseTotal}</span>` : '';
          } else if (phase === 'maintenance') {
            indeterminate = true;
            percent = 100;
            title = escapeHtml(uiT('app.adminIndexPhaseMaintenance'));
            detail = phaseLabel ? `<span class="muted" style="margin-left:12px">${escapeHtml(phaseLabel)}</span>` : '';
          } else {
            percent = status.totalArchives ? Math.min(100, Math.round((status.processedArchives / status.totalArchives) * 100)) : 0;
            detail = `<span class="muted" style="margin-left:12px">${escapeHtml(uiTp('app.adminIndexFilesLine', { processed: status.processedArchives || 0, total: status.totalArchives || 0, imported, unique }))}</span>`;
          }
          const showEta = !phase || phase === 'archives';
          const archiveLabel = formatIndexArchiveLine(status);
          const { elapsed, eta } = computeIndexTimeInfo(status.startedAt, status.processedArchives || 0, status.totalArchives || 0);
          const timeParts = [];
          if (elapsed) timeParts.push(uiTp('app.indexElapsed', { time: elapsed }));
          if (showEta && eta) timeParts.push(uiTp('app.indexEta', { time: eta }));
          showProgress(
            `${title} ${indeterminate ? '' : `<strong>${percent}%</strong>`}${detail}`,
            percent,
            archiveLabel,
            timeParts.join('  \u00b7  ')
          );
          if (progressBar) progressBar.classList.toggle('progress-indeterminate', indeterminate);
        } else {
          break;
        }
      } catch {
        consecutiveFails += 1;
        if (consecutiveFails >= MAX_CONSECUTIVE_POLL_FAILS) {
          stoppedWhileActiveUnknown = true;
          break;
        }
      }
    }

    try {
      const finalRes = await fetch('/api/index-status', { credentials: 'same-origin' });
      const finalStatus = finalRes.ok ? await finalRes.json() : null;
      syncIndexControlButtons(finalStatus || { active: false, paused: false, pauseRequested: false });
      if (stoppedWhileActiveUnknown) {
        showProgress(`<span style="color:var(--danger)">${escapeHtml(uiT('app.adminIndexPollLost'))}</span>`, 100);
        if (progressBar) progressBar.style.background = 'var(--danger, #f43f5e)';
        showToast(uiT('app.adminIndexPollLost'), 'error');
      } else if (finalStatus?.error) {
        showProgress(`<span style="color:var(--danger)">${escapeHtml(uiT('app.errorPrefix'))} ${escapeHtml(finalStatus.error)}</span>`, 100);
        if (progressBar) progressBar.style.background = 'var(--danger, #f43f5e)';
      } else {
        const startAttr = progressTime?.dataset?.indexStarted || '';
        const { elapsed: totalElapsed } = computeIndexTimeInfo(startAttr || finalStatus?.startedAt, 1, 1);
        const doneTime = totalElapsed ? uiTp('app.indexElapsedDone', { time: totalElapsed }) : '';
        showProgress(escapeHtml(uiT('app.adminIndexingComplete')), 100, '', doneTime);
      }
    } catch {
      if (stoppedWhileActiveUnknown) {
        showProgress(`<span style="color:var(--danger)">${escapeHtml(uiT('app.adminIndexPollLost'))}</span>`, 100);
        if (progressBar) progressBar.style.background = 'var(--danger, #f43f5e)';
      } else {
        showProgress(escapeHtml(uiT('app.adminIndexingComplete')), 100);
      }
    }
    await refreshSourcesTable();
    setButtonsDisabled(false);
    polling = false;
    if (progressBar) progressBar.style.background = '';
    setTimeout(hideProgress, 4000);
  }

  for (const btn of buttons) {
    btn.addEventListener('click', async () => {
      const sourceId = btn.dataset.sourceId;
      const mode = btn.dataset.mode || 'incremental';
      if (mode === 'full' && !(await confirmAction(uiT('app.confirmSourceFullReindex'), { danger: true }))) return;

      btn.disabled = true;
      try {
        const res = await fetch(`/admin/sources/${sourceId}/reindex`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ mode })
        });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        if (!data.ok) {
          showToast(data.error || uiT('app.adminIndexStartError'), 'error');
          btn.disabled = false;
          return;
        }
        showProgress(escapeHtml(uiT('app.adminIndexLaunching')), 0);
        pollProgress();
      } catch (err) {
        showToast(uiT('app.errorPrefix') + ' ' + err.message, 'error');
        btn.disabled = false;
      }
    });
  }

  // If page loads while indexing is active, start polling immediately
  fetch('/api/index-status', { credentials: 'same-origin' })
    .then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
    .then((status) => {
      syncIndexControlButtons(status);
      if (status.active) { showProgress(escapeHtml(uiT('app.adminIndexingEllipsis')), 0); pollProgress(); }
    })
    .catch(() => {});
}

function attachSourceDelete() {
  const buttons = document.querySelectorAll('[data-delete-source]');

  const stageLabels = {
    prepare: uiT('app.adminDeleteStagePrepare') || 'Подготовка…',
    cleanup: uiT('app.adminDeleteStageCleanup') || 'Очистка связей…',
    books: uiT('app.adminDeleteStageBooks') || 'Удаление книг…',
    catalogs: uiT('app.adminDeleteStageCatalogs') || 'Очистка каталогов…',
    fts: uiT('app.adminDeleteStageFts') || 'Перестроение поиска…',
    vacuum: uiT('app.adminDeleteStageVacuum') || 'Сжатие базы…',
    done: uiT('app.adminDeleteStageDone') || 'Готово'
  };

  // Reuse the same progress banner as indexing
  const banner = document.getElementById('sources-index-progress');
  const bannerText = document.getElementById('sources-progress-text');
  const bannerArchive = document.getElementById('sources-progress-archive');
  const bannerBar = document.getElementById('sources-progress-bar');
  const bannerTime = document.getElementById('sources-progress-time');

  function showDeleteProgress(label, percent, detail) {
    if (banner) {
      banner.style.display = '';
      // Hide indexing-specific buttons during deletion
      for (const b of banner.querySelectorAll('[data-operation-action]')) b.style.display = 'none';
    }
    if (bannerText) bannerText.innerHTML = label;
    if (bannerBar) {
      bannerBar.style.width = Math.min(100, Math.max(0, percent)) + '%';
      bannerBar.style.background = 'var(--accent)';
    }
    if (bannerArchive) bannerArchive.textContent = detail || '';
    if (bannerTime) bannerTime.textContent = '';
  }

  function hideDeleteProgress() {
    if (banner) {
      setTimeout(() => { banner.style.display = 'none'; }, 3000);
      // Restore indexing-specific buttons
      for (const b of banner.querySelectorAll('[data-operation-action]')) b.style.display = '';
    }
  }

  /** Poll deletion progress and update banner until done. */
  async function pollDeleteProgress() {
    for (;;) {
      await new Promise(r => setTimeout(r, 500));
      try {
        const r = await fetch('/api/admin/sources/delete-progress', { credentials: 'same-origin' });
        const p = await r.json();
        const stage = stageLabels[p.stage] || p.stage;
        let percent = 0;
        let detail = '';
        if (p.stage === 'fts' && p.ftsTotal > 0) {
          percent = Math.round(p.ftsDone / p.ftsTotal * 100);
          detail = `${stage} ${p.ftsDone.toLocaleString()} / ${p.ftsTotal.toLocaleString()}`;
        } else if (p.stage === 'books' && p.total > 0) {
          percent = Math.round(p.deleted / p.total * 100);
          detail = `${stage} ${p.deleted.toLocaleString()} / ${p.total.toLocaleString()}`;
        } else {
          detail = stage;
        }
        const label = `${escapeHtml(uiT('app.adminDeletingSource') || 'Удаление источника')} <strong>${percent}%</strong>`;
        showDeleteProgress(label, percent, detail);
        if (!p.running) break;
      } catch { break; }
    }
    showDeleteProgress(
      escapeHtml(uiT('app.adminSourceDeleted') || 'Источник удалён'), 100, ''
    );
    showToast(uiT('app.adminSourceDeleted') || 'Источник удалён', 'success');
    hideDeleteProgress();
    window.location.reload();
  }

  // On page load: check if a deletion is already running and resume progress display.
  if (banner) {
    fetch('/api/admin/sources/delete-progress', { credentials: 'same-origin' })
      .then(r => r.json())
      .then(p => {
        if (p.running) {
          // Disable all delete buttons while deletion is in progress
          for (const b of buttons) {
            b.disabled = true;
            b.innerHTML = '<span class="btn-spinner"></span>' + escapeHtml(uiT('app.running') || 'Выполняется…');
          }
          showDeleteProgress(escapeHtml(uiT('app.adminDeletingSource') || 'Удаление источника') + ' <strong>…</strong>', 0, p.sourceName || '');
          pollDeleteProgress();
        }
      })
      .catch(() => {});
  }

  if (!buttons.length) return;

  for (const btn of buttons) {
    btn.addEventListener('click', async () => {
      const sourceId = btn.dataset.deleteSource;
      const sourceName = btn.dataset.sourceName || '';
      const confirmMsg = uiTp('app.adminDeleteSourceConfirm', { name: sourceName });
      if (!(await confirmAction(confirmMsg, { danger: true }))) return;

      btn.disabled = true;
      btn.innerHTML = '<span class="btn-spinner"></span>' + escapeHtml(uiT('app.running') || 'Выполняется…');
      showDeleteProgress(escapeHtml(stageLabels.prepare), 0, sourceName);

      try {
        const csrf = getCsrfTokenFromPage();
        const headers = { 'Content-Type': 'application/json' };
        if (csrf) headers['X-CSRF-Token'] = csrf;
        const resp = await fetch(`/api/admin/sources/${sourceId}/delete`, {
          method: 'POST', credentials: 'same-origin', headers
        });
        const data = await resp.json().catch(() => ({}));
        if (!data.ok) {
          showToast(data.error || 'Error', 'error');
          window.location.reload();
          return;
        }

        await pollDeleteProgress();
      } catch (err) {
        showToast(err.message || 'Error', 'error');
        window.location.reload();
      }
    });
  }
}
function attachAddSourceForm() {
  const form = document.getElementById('add-source-form');
  if (!form) return;

  const nameInput = form.querySelector('#source-name');
  const pathInput = form.querySelector('#source-path');
  const typeSelect = form.querySelector('#source-type');
  const fastScanInput = form.querySelector('#source-fast-scan');
  const folderSeriesInput = form.querySelector('#source-folder-series');
  const submitBtn = form.querySelector('#add-source-btn');
  const calibreOptions = form.querySelector('#source-calibre-options');
  const calibreTagsInput = form.querySelector('#source-calibre-tags');
  const calibreDetected = form.querySelector('#source-calibre-detected');

  async function addSource(name, type, sourcePath, fastScan = false) {
    const body = { name, type, path: sourcePath, fast_scan: fastScan ? 1 : 0 };
    if (type === 'calibre' && calibreTagsInput) body.calibre_tags = calibreTagsInput.value;
    if (type === 'folder' && folderSeriesInput?.checked) body.folder_series = 1;
    const res = await fetch('/admin/sources/add', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body)
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.json();
  }

  /* Calibre-библиотека (metadata.db в папке): показываем режим тегов ещё до «Добавить». */
  function showCalibreOptions(probe) {
    const isCalibre = Boolean(probe?.ok && probe.exists && probe.isCalibre);
    if (calibreOptions) calibreOptions.hidden = !isCalibre;
    // Быстрое сканирование — только для обычных папок: Calibre и так не распаковывает книги.
    const fastScanGroup = fastScanInput?.closest('.admin-field-group');
    if (fastScanGroup) fastScanGroup.hidden = isCalibre;
    const folderSeriesGroup = folderSeriesInput?.closest('.admin-field-group');
    if (folderSeriesGroup) folderSeriesGroup.hidden = isCalibre;
    if (calibreDetected) {
      calibreDetected.textContent = isCalibre && probe.calibreBooks != null
        ? uiTp('app.adminCalibreDetected', { count: probe.calibreBooks })
        : '';
    }
  }

  pathInput?.addEventListener('change', async () => {
    const sourcePath = pathInput.value.trim();
    if (!sourcePath || sourcePath.toLowerCase().endsWith('.inpx')) {
      showCalibreOptions(null);
      return;
    }
    try {
      const probe = await fetch('/api/sources/probe', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ path: sourcePath })
      }).then((r) => (r.ok ? r.json() : null));
      if (pathInput.value.trim() === sourcePath) showCalibreOptions(probe);
    } catch {
      showCalibreOptions(null);
    }
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = nameInput.value.trim();
    const sourcePath = pathInput.value.trim();
    if (!name || !sourcePath) return;

    submitBtn.disabled = true;
    submitBtn.innerHTML = '<span class="btn-spinner"></span>' + escapeHtml(uiT('app.adminProbeRunning'));

    try {
      const chosenType = typeSelect?.value || 'auto';
      if (form.closest('[data-setup]') && (chosenType !== 'auto' || /\.inpx$/i.test(sourcePath))) {
        const probe = await fetch('/api/sources/probe', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: sourcePath })
        }).then(r => r.json());
        const valid = chosenType === 'folder' ? !probe.isFile
          : chosenType === 'calibre' ? probe.isCalibre
            : chosenType === 'metabib' ? probe.isMetabib : probe.isInpx;
        if (!probe.exists || !valid) {
          showToast(probe.error || uiT('app.adminPathMissing'), 'error');
          return;
        }
      }
      if (chosenType === 'metabib') {
        const probe = await fetch('/api/sources/probe', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ path: sourcePath })
        }).then((r) => {
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return r.json();
        });
        if (!probe.ok || !probe.exists) {
          showToast(probe.error || uiT('app.adminPathMissing'), 'error');
          return;
        }
        const result = await addSource(name, 'metabib', sourcePath);
        if (result.ok) { window.location.reload(); return; }
        showToast(result.error || uiT('app.adminAddFail'), 'error');
        return;
      }
      if (chosenType !== 'auto') {
        const result = await addSource(name, chosenType, sourcePath, fastScanInput ? fastScanInput.checked : false);
        if (result.ok) { window.location.reload(); return; }
        showToast(result.error || uiT('app.adminAddFail'), 'error');
        return;
      }
      if (sourcePath.toLowerCase().endsWith('.inpx')) {
        const result = await addSource(name, 'inpx', sourcePath);
        if (result.ok) { window.location.reload(); return; }
        showToast(result.error || uiT('app.adminAddFail'), 'error');
        return;
      }

      const probe = await fetch('/api/sources/probe', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ path: sourcePath })
      }).then((r) => {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      });

      if (!probe.ok || !probe.exists) {
        showToast(probe.error || uiT('app.adminPathMissing'), 'error');
        return;
      }

      if (probe.isFile && probe.isInpx) {
        const result = await addSource(name, 'inpx', sourcePath);
        if (result.ok) { window.location.reload(); return; }
        showToast(result.error || uiT('app.adminAddFail'), 'error');
        return;
      }

      if (probe.isMetabib) {
        const result = await addSource(name, 'metabib', sourcePath);
        if (result.ok) { window.location.reload(); return; }
        showToast(result.error || uiT('app.adminAddFail'), 'error');
        return;
      }

      if (probe.isCalibre) {
        const result = await addSource(name, 'calibre', sourcePath);
        if (result.ok) { window.location.reload(); return; }
        showToast(result.error || uiT('app.adminAddFail'), 'error');
        return;
      }

      if (probe.inpxFiles && probe.inpxFiles.length > 0) {
        showInpxChoiceModal(name, sourcePath, probe.inpxFiles);
        return;
      }

      const result = await addSource(name, 'folder', sourcePath, fastScanInput ? fastScanInput.checked : false);
      if (result.ok) { window.location.reload(); return; }
      showToast(result.error || uiT('app.adminAddFail'), 'error');
    } catch (err) {
      showToast(uiT('app.errorPrefix') + ' ' + err.message, 'error');
    } finally {
      submitBtn.disabled = false;
      submitBtn.innerHTML = escapeHtml(uiT('app.adminAddBtn'));
    }
  });

  function showInpxChoiceModal(name, folderPath, inpxFiles) {
    const inpxList = inpxFiles.length > 1
      ? `<select id="inpx-file-choice" style="width:100%;margin:0 0 16px;padding:8px 10px;border-radius:6px;border:1px solid var(--border);background:var(--bg-input);color:inherit" aria-label="${escapeHtml(uiT('app.adminInpxSelectFile'))}">
          ${inpxFiles.map((f) => `<option value="${escapeHtml(f)}">${escapeHtml(f)}</option>`).join('')}
        </select>`
      : `<ul style="margin:0 0 16px;padding-left:20px">${inpxFiles.map((f) => `<li style="margin:4px 0"><code style="font-size:.9em">${escapeHtml(f.split(/[/\\]/).pop())}</code></li>`).join('')}</ul>`;

    const html = `
      <button class="modal-close" aria-label="${escapeHtml(uiT('reader.close'))}">&times;</button>
      <div style="padding:4px 0">
        <h3 style="margin:0 0 12px">${escapeHtml(uiT('app.adminInpxFoundTitle'))}</h3>
        <p style="margin:0 0 8px;color:var(--text-secondary)">
          ${escapeHtml(uiT('app.adminInpxFoundIntro'))}
        </p>
        ${inpxList}
        <p style="margin:0 0 16px;color:var(--text-secondary);font-size:.95em">
          ${escapeHtml(uiT('app.adminInpxChooseMethod'))}
        </p>
        <div style="display:flex;flex-direction:column;gap:12px">
          <button type="button" data-choice="inpx" style="text-align:left;padding:12px 16px">
            <strong>${escapeHtml(uiT('app.adminInpxChoiceInpxTitle'))}</strong>
            <div class="muted" style="font-size:.85em;margin-top:4px">
              ${escapeHtml(uiT('app.adminInpxChoiceInpxText'))}
            </div>
          </button>
          <button type="button" data-choice="folder" style="text-align:left;padding:12px 16px">
            <strong>${escapeHtml(uiT('app.adminInpxChoiceFolderTitle'))}</strong>
            <div class="muted" style="font-size:.85em;margin-top:4px">
              ${escapeHtml(uiT('app.adminInpxChoiceFolderText'))}
            </div>
          </button>
        </div>
      </div>
    `;

    const modal = openModal(html);
    const panel = modal.overlay.querySelector('.modal-panel');

    panel.querySelector('[data-choice="inpx"]').addEventListener('click', async () => {
      const chosenInpx = panel.querySelector('#inpx-file-choice')?.value || inpxFiles[0];
      modal.forceClose();
      submitBtn.disabled = true;
      submitBtn.innerHTML = '<span class="btn-spinner"></span>' + escapeHtml(uiT('app.adminAddingSource'));
      try {
        const result = await addSource(name, 'inpx', chosenInpx);
        if (result.ok) { window.location.reload(); return; }
        showToast(result.error || uiT('app.adminAddFail'), 'error');
      } catch (err) { showToast(uiT('app.errorPrefix') + ' ' + err.message, 'error'); }
      finally { submitBtn.disabled = false; submitBtn.innerHTML = escapeHtml(uiT('app.adminAddBtn')); }
    });

    panel.querySelector('[data-choice="folder"]').addEventListener('click', async () => {
      const fastScan = fastScanInput ? fastScanInput.checked : false;
      if (!fastScan && !(await confirmAction(uiT('app.adminFolderConfirmSlow'), { danger: true }))) return;
      modal.forceClose();
      submitBtn.disabled = true;
      submitBtn.innerHTML = '<span class="btn-spinner"></span>' + escapeHtml(uiT('app.adminAddingSource'));
      try {
        const result = await addSource(name, 'folder', folderPath, fastScan);
        if (result.ok) { window.location.reload(); return; }
        showToast(result.error || uiT('app.adminAddFail'), 'error');
      } catch (err) { showToast(uiT('app.errorPrefix') + ' ' + err.message, 'error'); }
      finally { submitBtn.disabled = false; submitBtn.innerHTML = escapeHtml(uiT('app.adminAddBtn')); }
    });
  }
}

/**
 * Appearance editor: the sticky save states whether there is anything to save and stays disabled
 * while the form matches its baseline (the generic `data-track-dirty` tracker flips `is-dirty`).
 */
function attachAppearanceSaveState() {
  const form = document.getElementById('ui-main-form');
  const label = document.querySelector('[data-ui-save-label]');
  const button = document.querySelector('[data-ui-save-button]');
  if (!form || !label) return;
  const apply = () => {
    const dirty = form.classList.contains('is-dirty');
    label.textContent = dirty ? (label.dataset.dirty || '') : (label.dataset.clean || '');
    if (button) button.disabled = !dirty;
  };
  new MutationObserver(apply).observe(form, { attributes: true, attributeFilter: ['class'] });
  apply();
}

/** A page rendered after a failed submit focuses the invalid input and opens its collapsed section. */
function focusFirstInvalidField() {
  const field = document.querySelector('[aria-invalid="true"]');
  if (!field) return;
  const tabPanel = field.closest('[data-admin-tab-panel]');
  if (tabPanel && tabPanel.hidden) {
    const group = tabPanel.getAttribute('data-admin-tab-group');
    const panelId = tabPanel.getAttribute('data-admin-tab-panel');
    const tabBtn = document.querySelector(`[data-admin-tabs="${CSS.escape(group || '')}"] [data-admin-tab="${CSS.escape(panelId || '')}"]`);
    if (tabBtn) tabBtn.click();
  }
  const details = field.closest('details');
  if (details) details.open = true;
  if (field.closest('.admin-split-main')) {
    const pane = field.closest('[data-admin-users-pane]');
    if (pane) pane.classList.add('is-user-selected');
  }
  field.focus({ preventScroll: true });
  field.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

/** Mobile user switcher & progressive instant filter on Admin -> Users. */
function attachAdminUsersMobileNav() {
  document.querySelectorAll('[data-admin-user-jump]').forEach((select) => {
    select.addEventListener('change', () => {
      if (select.value) window.location.href = select.value;
    });
  });

  const pane = document.querySelector('[data-admin-users-pane][data-server-filtered="0"]');
  if (!pane) return;
  const items = [...pane.querySelectorAll('.admin-user-list-item[data-user-filter-text]')];
  if (!items.length) return;
  const searchInput = pane.querySelector('.admin-users-toolbar input[name="q"]');
  const roleSelect = pane.querySelector('.admin-users-toolbar select[name="role"]');
  const statusSelect = pane.querySelector('.admin-users-toolbar select[name="status"]');
  const emptyEl = pane.querySelector('[data-admin-user-list-empty]');
  if (!searchInput && !roleSelect && !statusSelect) return;

  if (roleSelect) roleSelect.removeAttribute('data-auto-submit');
  if (statusSelect) statusSelect.removeAttribute('data-auto-submit');

  const applyFilter = () => {
    const q = (searchInput?.value || '').trim().toLowerCase();
    const role = (roleSelect?.value || '').trim();
    const status = (statusSelect?.value || '').trim();
    let visible = 0;
    for (const item of items) {
      const text = item.getAttribute('data-user-filter-text') || '';
      const itemRole = item.getAttribute('data-user-role') || '';
      const itemStatus = item.getAttribute('data-user-status') || '';
      const match = (!q || text.includes(q))
        && (!role || itemRole === role)
        && (!status || itemStatus === status);
      item.hidden = !match;
      if (match) visible += 1;
    }
    if (emptyEl) emptyEl.hidden = visible > 0;
  };

  if (searchInput) searchInput.addEventListener('input', applyFilter);
  if (roleSelect) roleSelect.addEventListener('change', applyFilter);
  if (statusSelect) statusSelect.addEventListener('change', applyFilter);
}


function initAdminHelp() {
  const root = document.querySelector('[data-admin-help-root]');
  if (!root) return;

  const searchInput = root.querySelector('[data-help-search]');
  const clearBtn = root.querySelector('[data-help-search-clear]');
  const mobileJump = root.querySelector('[data-help-mobile-jump]');
  const levelButtons = [...root.querySelectorAll('[data-help-level-filter]')];
  const sectionLinks = [...root.querySelectorAll('[data-help-section-link]')];
  const tocSectionLinks = [...root.querySelectorAll('.admin-help-toc [data-help-section-link]')];
  const subLinks = [...root.querySelectorAll('[data-help-sub-link]')];
  const tocItems = [...root.querySelectorAll('[data-help-toc-item]')];
  const chaptersWrap = root.querySelector('[data-help-chapters]');
  const chapters = [...root.querySelectorAll('[data-help-section]')];
  const emptyBox = root.querySelector('[data-help-empty]');
  const resultsBar = root.querySelector('[data-help-results-bar]');
  const resultsCountEl = root.querySelector('[data-help-results-count]');
  const resetBtns = [...root.querySelectorAll('[data-help-reset]')];
  const zoomBtns = [...root.querySelectorAll('[data-help-zoom-btn]')];
  const lightbox = root.querySelector('#admin-help-lightbox');
  const lightboxImg = lightbox?.querySelector('[data-help-lightbox-img]');
  const lightboxCaption = lightbox?.querySelector('[data-help-lightbox-caption]');
  const lightboxClose = lightbox?.querySelector('[data-help-lightbox-close]');

  if (!chapters.length) return;

  const chapterIds = new Set(chapters.map((el) => el.dataset.helpSection));
  let activeSection = root.dataset.activeSection || chapters[0].dataset.helpSection || 'overview';
  if (activeSection !== 'all' && !chapterIds.has(activeSection)) {
    activeSection = chapters[0].dataset.helpSection || 'overview';
  }
  let activeLevel = root.dataset.activeLevel || 'all';
  if (!['all', 'core', 'optional', 'advanced'].includes(activeLevel)) activeLevel = 'all';

  root.classList.add('is-js-ready');

  const prefersReducedMotion = () => window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  function syncUrl(hash = '') {
    try {
      const url = new URL(window.location.href);
      if (activeSection) url.searchParams.set('section', activeSection);
      else url.searchParams.delete('section');
      if (activeLevel && activeLevel !== 'all') url.searchParams.set('level', activeLevel);
      else url.searchParams.delete('level');
      const qVal = (searchInput?.value || '').trim();
      if (qVal) url.searchParams.set('q', qVal);
      else url.searchParams.delete('q');
      url.hash = hash || '';
      window.history.replaceState(null, '', url.pathname + url.search + url.hash);
    } catch { /* ignore history errors in restricted contexts */ }
  }

  function updateControlsState(hasQuery) {
    if (clearBtn) clearBtn.hidden = !(searchInput?.value || '');
    levelButtons.forEach((btn) => {
      const active = btn.dataset.helpLevelFilter === activeLevel;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    const showSingleHighlight = !hasQuery && activeLevel === 'all';
    tocSectionLinks.forEach((link) => {
      const target = link.dataset.helpSectionLink;
      const isCurrent = showSingleHighlight && target === activeSection;
      link.classList.toggle('is-active', isCurrent);
      if (isCurrent) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    });
    tocItems.forEach((item) => {
      const isCurrent = showSingleHighlight && item.dataset.helpTocItem === activeSection;
      item.classList.toggle('is-active', isCurrent);
    });
    if (mobileJump && mobileJump.value !== activeSection) {
      mobileJump.value = activeSection;
    }
    const hasFilters = hasQuery || activeLevel !== 'all';
    resetBtns.forEach((btn) => { btn.hidden = !hasFilters; });
  }

  function applyView({ updateHistory = false, hash = '' } = {}) {
    const rawQuery = (searchInput?.value || '').trim().toLowerCase();
    const tokens = rawQuery ? rawQuery.split(/\s+/).filter(Boolean) : [];
    const hasQuery = tokens.length > 0;
    const isFiltering = hasQuery || activeLevel !== 'all';
    const showAllChapters = isFiltering || activeSection === 'all';

    let visibleChapters = 0;
    let visibleOptions = 0;

    chapters.forEach((chap) => {
      const secId = chap.dataset.helpSection || '';
      if (!showAllChapters && secId !== activeSection) {
        chap.hidden = true;
        return;
      }

      const chapBlob = chap.dataset.helpSearchText || '';
      const subsections = [...chap.querySelectorAll('[data-help-subsection]')];
      let chapterVisibleSubs = 0;
      let chapterVisibleOpts = 0;

      subsections.forEach((sub) => {
        const subBlob = sub.dataset.helpSearchText || '';
        const options = [...sub.querySelectorAll('[data-help-option]')];
        let subVisibleOpts = 0;

        options.forEach((opt) => {
          const optLevel = opt.dataset.helpLevel || 'optional';
          const levelOk = activeLevel === 'all' || optLevel === activeLevel;
          let queryOk = true;
          if (hasQuery) {
            const combined = `${chapBlob} ${subBlob} ${opt.dataset.helpSearchText || ''}`;
            queryOk = tokens.every((tk) => combined.includes(tk));
          }
          const showOpt = levelOk && queryOk;
          opt.hidden = !showOpt;
          if (showOpt) subVisibleOpts += 1;
        });

        let showSub = subVisibleOpts > 0;
        if (!options.length && activeLevel === 'all') {
          const combinedSub = `${chapBlob} ${subBlob}`;
          showSub = !hasQuery || tokens.every((tk) => combinedSub.includes(tk));
        }

        sub.hidden = !showSub;
        if (showSub) {
          chapterVisibleSubs += 1;
          chapterVisibleOpts += subVisibleOpts;
        }
      });

      const showChapter = chapterVisibleSubs > 0
        || (!subsections.length && activeLevel === 'all' && (!hasQuery || tokens.every((tk) => chapBlob.includes(tk))));

      chap.hidden = !showChapter;
      if (showChapter) {
        visibleChapters += 1;
        visibleOptions += chapterVisibleOpts;
      }
    });

    if (chaptersWrap) chaptersWrap.hidden = visibleChapters === 0;
    if (emptyBox) emptyBox.hidden = visibleChapters > 0;
    if (resultsBar) {
      resultsBar.hidden = !showAllChapters || visibleChapters === 0;
    }
    if (resultsCountEl) {
      resultsCountEl.textContent = uiTp('admin.help.resultsCount', {
        sections: visibleChapters,
        options: visibleOptions
      });
    }

    updateControlsState(hasQuery);
    if (updateHistory) syncUrl(hash);
  }

  function scrollToTarget(el) {
    if (!el) return;
    const behavior = prefersReducedMotion() ? 'auto' : 'smooth';
    el.scrollIntoView({ behavior, block: 'start' });
  }

  function selectSection(sectionId, { scroll = true, subTargetId = '' } = {}) {
    if (sectionId !== 'all' && !chapterIds.has(sectionId)) return;
    activeSection = sectionId;
    if (searchInput && searchInput.value.trim()) {
      searchInput.value = '';
    }
    if (activeLevel !== 'all' && !subTargetId) {
      activeLevel = 'all';
    }
    applyView({ updateHistory: true, hash: subTargetId ? `#${subTargetId}` : '' });
    if (subTargetId) {
      const subEl = document.getElementById(subTargetId);
      if (subEl) {
        scrollToTarget(subEl);
        return;
      }
    }
    if (scroll) {
      const activeChapterEl = activeSection !== 'all'
        ? document.getElementById(`help-sec-${activeSection}`)
        : root.querySelector('.admin-help-main');
      scrollToTarget(activeChapterEl || root.querySelector('.admin-help-main') || root);
    }
  }

  let searchTimer = 0;
  searchInput?.addEventListener('input', () => {
    window.clearTimeout(searchTimer);
    if (clearBtn) clearBtn.hidden = !searchInput.value;
    searchTimer = window.setTimeout(() => {
      applyView({ updateHistory: true });
    }, 100);
  });

  searchInput?.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && searchInput.value) {
      event.preventDefault();
      searchInput.value = '';
      applyView({ updateHistory: true });
    }
  });

  clearBtn?.addEventListener('click', () => {
    if (!searchInput) return;
    searchInput.value = '';
    searchInput.focus();
    applyView({ updateHistory: true });
  });

  levelButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.helpLevelFilter || 'all';
      activeLevel = next === activeLevel && next !== 'all' ? 'all' : next;
      applyView({ updateHistory: true });
    });
  });

  sectionLinks.forEach((link) => {
    link.addEventListener('click', (event) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      selectSection(link.dataset.helpSectionLink || 'overview');
    });
  });

  subLinks.forEach((link) => {
    link.addEventListener('click', (event) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      selectSection(link.dataset.helpSubLink || activeSection, {
        scroll: true,
        subTargetId: link.dataset.helpSubTarget || ''
      });
    });
  });

  mobileJump?.addEventListener('change', () => {
    selectSection(mobileJump.value || 'overview', { scroll: true });
  });

  resetBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      if (searchInput) searchInput.value = '';
      activeLevel = 'all';
      applyView({ updateHistory: true });
    });
  });

  if (lightbox && lightboxImg && zoomBtns.length) {
    let lastTrigger = null;

    const pickVisibleShot = (btn) => {
      const html = document.documentElement;
      const useLight = html.dataset.theme === 'light' || html.dataset.eink === '1';
      const preferred = btn.querySelector(useLight ? '.admin-help-shot--light' : '.admin-help-shot--dark');
      if (preferred && window.getComputedStyle(preferred).display !== 'none') return preferred;
      const imgs = [...btn.querySelectorAll('img.admin-help-shot')];
      return imgs.find((img) => window.getComputedStyle(img).display !== 'none') || preferred || imgs[0] || null;
    };

    const openLightbox = (btn) => {
      const shot = pickVisibleShot(btn);
      if (!shot) return;
      lastTrigger = btn;
      lightboxImg.src = shot.currentSrc || shot.getAttribute('src') || '';
      lightboxImg.alt = shot.getAttribute('alt') || '';
      if (lightboxCaption) {
        lightboxCaption.textContent = btn.dataset.helpCaption || '';
      }
      if (typeof lightbox.showModal === 'function') {
        if (!lightbox.open) lightbox.showModal();
      } else {
        lightbox.setAttribute('open', '');
      }
      lightboxClose?.focus({ preventScroll: true });
    };

    const closeLightbox = () => {
      if (typeof lightbox.close === 'function') {
        if (lightbox.open) lightbox.close();
      } else {
        lightbox.removeAttribute('open');
      }
    };

    zoomBtns.forEach((btn) => {
      btn.addEventListener('click', () => openLightbox(btn));
    });

    lightboxClose?.addEventListener('click', closeLightbox);

    lightbox.addEventListener('click', (event) => {
      if (event.target === lightbox) closeLightbox();
    });

    lightbox.addEventListener('close', () => {
      if (lastTrigger && typeof lastTrigger.focus === 'function') {
        lastTrigger.focus({ preventScroll: true });
      }
    });
  }

  applyView({ updateHistory: false });

  if (/^#help-(sub|opt)-/.test(window.location.hash)) {
    const target = document.getElementById(window.location.hash.slice(1));
    if (target) {
      const parentChapter = target.closest('[data-help-section]');
      if (parentChapter && parentChapter.dataset.helpSection && parentChapter.dataset.helpSection !== activeSection) {
        activeSection = parentChapter.dataset.helpSection;
        applyView({ updateHistory: false });
      }
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: 'start', behavior: 'instant' });
    }
  }
}

// --- Admin bundle boot (runs after app.js on admin pages) ---
attachAdminTabs();
attachAdminFilters();
initAdminHelp();
localizeAdminTimes();
attachOperationActions();
attachSidecarDiagnostics();
attachUpdateUpload();
attachUsersImport();
attachAdminCollapsePersistence();
attachUiAppearanceUpload();
attachAppearanceSaveState();
focusFirstInvalidField();
attachAdminRecaptchaDisclosure();
attachAdminUsersMobileNav();
attachRegistrationInviteForm();
attachCopyButtons();
if (document.querySelector('[data-admin-index-controls]')) pollAdminIndexControls();
if (document.querySelector('[data-operations-dashboard]')) {
  pollOperationsDashboard();
  watchAdminPerformance(document.querySelector('[data-admin-perf]'));
}
if (document.querySelector('[data-admin-events-page]')) pollAdminEventsPage();
attachSourcesReindex();
attachSourceDelete();
attachAddSourceForm();
attachSourceEdit();

const dirtyBaselineUpdaters = new Map();
const dirtyBaselinePatchers = new Map();

const UI_APPEARANCE_FIELD_GROUPS = {
  sliders: [
    'bgBlur', 'bgOverlay', 'surfaceOpacity', 'surfaceBlur', 'bgSize', 'bgPosition',
    'overlayColorDark', 'overlayColorLight', 'overlayColorAutoDark', 'overlayColorAutoLight',
  ],
  colors: [
    'dynamicThemeFromBg',
    'glassColorDark', 'glassColorLight',
    'glassTextDark', 'glassTextLight', 'glassTextAutoDark', 'glassTextAutoLight',
    'glassMutedDark', 'glassMutedLight', 'glassMutedAutoDark', 'glassMutedAutoLight',
    'glassLinkDark', 'glassLinkLight', 'glassLinkAutoDark', 'glassLinkAutoLight',
    'accentDark', 'accentLight', 'accentAutoDark', 'accentAutoLight',
  ],
  shape: ['radiusPreset', 'radiusScale', 'shadowPreset'],
  typography: ['fontSize', 'fontFamily', 'density', 'headingScale'],
  cover: ['coverTitleFont', 'coverTitleColor', 'coverTitleSize', 'coverTitleX', 'coverTitleY', 'coverTitleShadow'],
  manuscript: ['manuscriptFont', 'manuscriptInk', 'manuscriptSize', 'manuscriptText'],
};

function patchDirtyFormBaseline(formId, sectionOrFields) {
  const fields = Array.isArray(sectionOrFields)
    ? sectionOrFields
    : UI_APPEARANCE_FIELD_GROUPS[sectionOrFields] || [];
  dirtyBaselinePatchers.get(formId)?.(fields);
}

function syncDirtyFormBaseline(formId = 'ui-main-form') {
  dirtyBaselineUpdaters.get(formId)?.();
}

attachDirtyFormTracking();
attachAdminUserFormAutofillGuard();

// --- Dirty form tracking ---
function attachDirtyFormTracking() {
  document.querySelectorAll('form[data-track-dirty]').forEach(form => {
    const getState = () => {
      const fd = new FormData(form);
      const state = {};
      for (const [k, v] of fd.entries()) state[k] = v;
      form.querySelectorAll('input[type="checkbox"]').forEach(cb => {
        if (!cb.checked) state[cb.name] = 'off';
      });
      if (form.id) {
        document.querySelectorAll(`[form="${CSS.escape(form.id)}"][type="checkbox"]`).forEach((cb) => {
          if (!cb.checked && cb.name) state[cb.name] = 'off';
        });
      }
      return JSON.stringify(state);
    };
    let baseline = getState();
    const check = () => {
      const dirty = getState() !== baseline;
      form.classList.toggle('is-dirty', dirty);
    };
    const syncBaseline = () => {
      baseline = getState();
      check();
    };
    const patchBaseline = (fields) => {
      const current = JSON.parse(getState());
      const base = JSON.parse(baseline);
      for (const key of fields) {
        if (key in current) base[key] = current[key];
        else delete base[key];
      }
      baseline = JSON.stringify(base);
      check();
    };
    if (form.id) {
      dirtyBaselineUpdaters.set(form.id, syncBaseline);
      dirtyBaselinePatchers.set(form.id, patchBaseline);
    }
    const bindDirtyEvents = (el) => {
      el.addEventListener('input', check);
      el.addEventListener('change', check);
    };
    bindDirtyEvents(form);
    if (form.id) {
      document.querySelectorAll(`[form="${CSS.escape(form.id)}"]`).forEach(bindDirtyEvents);
    }
    /* При сабмите снимаем «грязный» флаг: иначе beforeunload, который стреляет
       перед уходом на POST/redirect, увидит .is-dirty и покажет «Покинуть страницу?».
       Если сабмит провалится — сервер отдаст redirect с flash, страница перерендерится,
       initial пересчитается заново. */
    form.addEventListener('submit', () => {
      form.classList.remove('is-dirty');
    });
  });
  document.querySelectorAll('form[data-clears-dirty]').forEach((form) => {
    const targetId = form.getAttribute('data-clears-dirty');
    if (!targetId) return;
    const clearDirty = () => document.getElementById(targetId)?.classList.remove('is-dirty');
    form.addEventListener('submit', clearDirty);
    if (form.id) {
      document.querySelectorAll(`button[type="submit"][form="${CSS.escape(form.id)}"], input[type="submit"][form="${CSS.escape(form.id)}"]`).forEach((btn) => {
        btn.addEventListener('click', clearDirty, { capture: true });
      });
    }
  });
  window.addEventListener('beforeunload', (e) => {
    if (document.querySelector('form.is-dirty')) {
      e.preventDefault();
    }
  });
}

function attachAdminUserFormAutofillGuard() {
  document.querySelectorAll('.user-admin-form').forEach((form) => {
    const details = form.closest('details');
    const hydrateScopedFields = () => {
      form.querySelectorAll('[data-admin-fields-ready]').forEach((input) => {
        input.value = '1';
      });
      form.querySelectorAll('[data-initial-telegram-id]').forEach((input) => {
        if (input.dataset.hydrated === '1') return;
        input.value = input.getAttribute('data-initial-telegram-id') || '';
        input.dataset.hydrated = '1';
      });
      form.querySelectorAll('[data-initial-account-email]').forEach((input) => {
        if (input.dataset.hydrated === '1') return;
        input.value = input.getAttribute('data-initial-account-email') || '';
        input.dataset.hydrated = '1';
      });
      form.querySelectorAll('[data-initial-ereader-email]').forEach((input) => {
        if (input.dataset.hydrated === '1') return;
        input.value = input.getAttribute('data-initial-ereader-email') || '';
        input.dataset.hydrated = '1';
      });
    };
    if (details) {
      details.addEventListener('toggle', () => {
        if (details.open) hydrateScopedFields();
      });
      if (details.open) hydrateScopedFields();
    } else {
      hydrateScopedFields();
    }

    form.querySelectorAll('[data-admin-no-autofill]').forEach((input) => {
      input.setAttribute('readonly', 'readonly');
      const unlock = () => {
        input.removeAttribute('readonly');
      };
      input.addEventListener('focus', unlock, { once: true });
      input.addEventListener('mousedown', unlock, { once: true });
    });
  });
}

/* ── Форма расписания сканирования: переключение видимости полей по выбранному режиму
   и периодический поллинг /api/admin/scan-schedule, чтобы чип «Следующий запуск»
   и история запусков были живыми без перезагрузки страницы. ── */
(function initScanScheduleForm() {
  const form = document.querySelector('[data-scan-schedule-form]');
  if (!form) return;

  const modeSelect = form.querySelector('[data-scan-schedule-mode]');
  const sections = form.querySelectorAll('[data-scan-schedule-when]');
  function applyMode() {
    const mode = modeSelect ? modeSelect.value : 'off';
    sections.forEach(function(node) {
      const when = node.getAttribute('data-scan-schedule-when');
      if (when === mode) node.removeAttribute('hidden');
      else node.setAttribute('hidden', '');
    });
  }
  if (modeSelect) {
    modeSelect.addEventListener('change', applyMode);
    applyMode();
  }

  const nextRunEl = form.querySelector('[data-scan-schedule-next]');
  const logBody = form.querySelector('[data-scan-schedule-log]');
  /* fmtDateTime: используем браузерный toLocaleString — серверный formatLocaleDateTimeShort
     недоступен в клиенте, но локаль уже корректно определяется через getUiLocale(). */
  function fmtDateTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    const loc = getUiLocale() === 'en' ? 'en-US' : 'ru-RU';
    try {
      return d.toLocaleString(loc, { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
    } catch (e) {
      return d.toLocaleString();
    }
  }

  async function refresh() {
    try {
      const res = await fetch('/api/admin/scan-schedule', { credentials: 'same-origin' });
      if (!res.ok) return;
      const data = await res.json();
      if (!data || !data.ok) return;

      const mode = data.schedule && data.schedule.mode;
      if (nextRunEl) {
        let line;
        if (!mode || mode === 'off' || !data.nextRunAt) {
          line = uiT('admin.schedule.nextRunNone');
        } else {
          line = uiTp('admin.schedule.nextRun', { when: fmtDateTime(data.nextRunAt) });
        }
        nextRunEl.textContent = line;
        nextRunEl.setAttribute('data-next-run-at', data.nextRunAt || '');
      }

      if (logBody && Array.isArray(data.log)) {
        if (!data.log.length) {
          logBody.innerHTML = '<tr><td colspan="3" class="muted" style="text-align:center;padding:8px">'
            + escapeHtml(uiT('admin.schedule.logEmpty')) + '</td></tr>';
        } else {
          logBody.innerHTML = data.log.map(function(row) {
            const kind = row.full ? uiT('admin.schedule.kindFull') : uiT('admin.schedule.kindIncremental');
            let status;
            if (row.status === 'error') {
              status = escapeHtml(uiT('admin.schedule.statusError')) + ': ' + escapeHtml(row.message || '');
            } else if (row.status === 'ok') {
              status = escapeHtml(uiT('admin.schedule.statusOk'));
            } else {
              status = escapeHtml(uiT('admin.schedule.statusStarted'));
            }
            return '<tr>'
              + '<td>' + escapeHtml(fmtDateTime(row.ranAt)) + '</td>'
              + '<td><span class="admin-chip" style="font-size:.85em">' + escapeHtml(kind) + '</span></td>'
              + '<td>' + status + '</td>'
              + '</tr>';
          }).join('');
        }
      }
    } catch (e) {
      /* network hiccups — silent; следующая итерация попробует снова */
    }
  }

  /* Опрос каждые 30 секунд: «Следующий запуск» обычно меняется на минутах,
     чаще — лишний шум. */
  setInterval(refresh, 30_000);
  /* Первый отложенный refresh — чтобы подтянуть свежее значение nextRunAt
     после перезагрузки страницы (а вдруг таймер сработал между рендером и DOM). */
  setTimeout(refresh, 1500);
})();

/* ── Страница дубликатов в админке ──────────────────────────────────────────
   Точки монтирования задаёт renderAdminDuplicates (src/templates/admin.js):
     #dup-filter-wrap — поле поиска,
     #dup-results     — панель автоочистки + группы дубликатов + пагинация,
     #supp-wrap       — список подавленных книг.
   Данные тянутся из /api/admin/duplicates и /api/admin/suppressed. ── */
(function initDuplicatesPage() {
  const container = document.querySelector('[data-duplicates-page]');
  if (!container) return;
  const resultsWrap = container.querySelector('#dup-results');
  const suppWrap = container.querySelector('#supp-wrap');
  const filterWrap = container.querySelector('#dup-filter-wrap');
  if (!resultsWrap || !suppWrap || !filterWrap) return;
  const help = id => container.querySelector(`template[data-dup-help="${id}"]`)?.innerHTML || '';

  let currentPage = Math.max(1, parseInt(container.getAttribute('data-page'), 10) || 1);
  let currentFilter = '';
  let dupBusy = false;
  let suppPage = 1;
  let dupReqToken = 0;     // последовательность запросов дубликатов: игнорируем устаревшие ответы
  let suppReqToken = 0;    // то же для подавленных книг
  let filterTimer = 0;     // debounce живого поиска
  let firstLoadDup = true; // первая загрузка рисует крупный индикатор, далее — мягкий
  let firstLoadSupp = true;

  let cleanElapsedTimer = 0;
  let cleanClientStartedAt = 0;
  let cleanPolling = false;

  function fmtSize(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function fmtDupElapsed(ms) {
    const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    const m = Math.floor(s / 60);
    const r = s % 60;
    if (m <= 0) return r + ' с';
    return m + ':' + String(r).padStart(2, '0');
  }

  function dupStageLabel(stage) {
    const key = {
      prepare: 'admin.duplicates.stagePrepare',
      rank: 'admin.duplicates.stageRank',
      hide: 'admin.duplicates.stageHide',
      suppress: 'admin.duplicates.stageSuppress',
      restore: 'admin.duplicates.stageRestore',
      clear: 'admin.duplicates.stageClear',
      catalog_authors: 'admin.duplicates.stageCatalogAuthors',
      catalog_series: 'admin.duplicates.stageCatalogSeries',
      catalog_genres: 'admin.duplicates.stageCatalogGenres',
      done: 'admin.duplicates.stageDone',
      error: 'admin.duplicates.stageError'
    }[stage];
    return key ? uiT(key) : String(stage || '');
  }

  function startCleanElapsedTicker(startedAt) {
    cleanClientStartedAt = Number(startedAt) || Date.now();
    if (cleanElapsedTimer) clearInterval(cleanElapsedTimer);
    cleanElapsedTimer = setInterval(function() {
      const text = uiTp('admin.duplicates.elapsed', { t: fmtDupElapsed(Date.now() - cleanClientStartedAt) });
      container.querySelectorAll('[data-dup-clean-elapsed]').forEach(function(el) {
        el.textContent = text;
      });
    }, 1000);
  }

  function stopCleanElapsedTicker() {
    if (cleanElapsedTimer) {
      clearInterval(cleanElapsedTimer);
      cleanElapsedTimer = 0;
    }
  }

  function renderCleanProgress(p) {
    const isRestore = p && p.mode === 'restore';
    const stage = (p && p.stage) || 'prepare';
    const percent = Math.max(0, Math.min(100, Number(p && p.percent) || 0));
    const pulse = stage === 'prepare' || stage === 'rank' || stage === 'hide'
      || stage === 'suppress' || stage === 'restore' || stage === 'clear'
      || String(stage).indexOf('catalog_') === 0;
    const started = Number((p && p.startedAt) || cleanClientStartedAt || 0);
    const elapsed = started ? Date.now() - started : Number(p && p.elapsedMs) || 0;
    let detail = dupStageLabel(stage);
    const count = isRestore ? Number(p && (p.restored || p.deleted) || 0) : Number(p && p.deleted || 0);
    const total = Number(p && p.total || 0);
    if (total > 0 && (stage === 'hide' || stage === 'suppress' || stage === 'restore' || stage === 'clear' || stage === 'done')) {
      detail += ' · ' + count.toLocaleString() + ' / ' + total.toLocaleString();
    }
    const title = uiT(isRestore ? 'admin.duplicates.restoreTitle' : 'admin.duplicates.autoCleanTitle');
    const hint = uiT(isRestore ? 'admin.duplicates.restoreProgressHint' : 'admin.duplicates.autoCleanProgressHint');
    const barClass = pulse ? 'progress-indeterminate' : '';
    const barWidth = pulse ? 100 : percent;
    return '<div class="admin-card admin-dup-auto-clean" data-dup-clean-progress style="margin-bottom:20px;box-shadow:inset 0 0 0 1px color-mix(in srgb, var(--accent-color, var(--accent)) 35%, transparent)">'
      + '<div class="admin-card-title">' + escapeHtml(title) + '</div>'
      + '<p style="margin:8px 0">' + escapeHtml(detail)
      + (percent ? ' · <strong>' + percent + '%</strong>' : '') + '</p>'
      + '<p class="muted" data-dup-clean-elapsed style="font-size:.85em;margin:4px 0">'
      + escapeHtml(uiTp('admin.duplicates.elapsed', { t: fmtDupElapsed(elapsed) })) + '</p>'
      + '<p class="muted" style="font-size:.85em;margin:4px 0">' + escapeHtml(hint) + '</p>'
      + '<div style="margin-top:8px;height:4px;background:var(--border);border-radius:2px;overflow:hidden">'
      + '<div data-dup-clean-bar class="' + barClass + '" style="height:100%;width:' + barWidth + '%;background:var(--accent);transition:width .3s ease"></div>'
      + '</div></div>';
  }

  function paintCleanProgress(p) {
    const html = renderCleanProgress(p);
    resultsWrap.innerHTML = html;
    const splitPanels = resultsWrap.closest('[data-admin-tab-panel]') !== suppWrap.closest('[data-admin-tab-panel]');
    suppWrap.innerHTML = splitPanels ? html : '';
    startCleanElapsedTicker((p && p.startedAt) || cleanClientStartedAt);
  }

  async function pollAutoClean() {
    if (cleanPolling) return;
    cleanPolling = true;
    dupBusy = true;
    try {
      for (;;) {
        await new Promise(function(r) { setTimeout(r, 500); });
        try {
          const r = await fetch('/api/admin/duplicates/auto-clean/progress', { credentials: 'same-origin' });
          const p = await r.json();
          paintCleanProgress(p);
          if (!p.running) {
            stopCleanElapsedTicker();
            if (p.error) showToast(p.error, 'error');
            else if (p.mode === 'restore') {
              showToast(uiTp('admin.duplicates.flashUnsuppressedAll', {
                n: p.restored || p.deleted || 0
              }), 'success');
            } else if (p.stage === 'done' || Number(p.deleted) > 0) {
              showToast(uiTp('admin.duplicates.autoCleanDone', {
                groups: p.groups || 0,
                deleted: p.deleted || 0
              }), 'success');
            }
            break;
          }
        } catch {
          /* запрос мог зависнуть на занятом SQLite — таймер на клиенте продолжает тикать */
        }
      }
    } finally {
      cleanPolling = false;
      dupBusy = false;
    }
    firstLoadDup = true;
    loadDuplicates(currentPage);
    loadSuppressed(suppPage);
  }

  /* POST JSON на API, показываем спиннер на нажатой кнопке, перезагружаем данные при успехе. */
  async function dupAction(url, body, confirmMsg, danger, triggerBtn) {
    if (dupBusy) return;
    if (confirmMsg && !(await confirmAction(confirmMsg, { danger }))) return;
    dupBusy = true;
    let prevHtml = '';
    if (triggerBtn) {
      prevHtml = triggerBtn.innerHTML;
      triggerBtn.disabled = true;
      triggerBtn.innerHTML = '<span class="btn-spinner"></span>' + escapeHtml(uiT('app.running') || '…');
    }
    try {
      const csrf = getCsrfTokenFromPage();
      const headers = { 'Content-Type': 'application/json' };
      if (csrf) headers['X-CSRF-Token'] = csrf;
      const resp = await fetch(url, { method: 'POST', credentials: 'same-origin', headers, body: JSON.stringify(body || {}) });
      const data = await resp.json().catch(() => ({}));
      if (data.message) showToast(data.message, data.ok ? 'success' : 'error');
      else if (!data.ok) showToast(data.error || 'Error', 'error');
    } catch (err) {
      showToast(err.message || 'Error', 'error');
    } finally {
      dupBusy = false;
      if (triggerBtn) {
        triggerBtn.disabled = false;
        triggerBtn.innerHTML = prevHtml;
      }
    }
    loadDuplicates(currentPage);
    loadSuppressed(suppPage);
  }

  function fmtScanWhen(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso || '');
    return d.toLocaleString(document.documentElement.lang || undefined, { dateStyle: 'medium', timeStyle: 'short' });
  }

  /* Поиск дубликатов запускается только кнопкой; здесь же видно, когда он выполнялся в последний раз. */
  function renderScanCard(scan) {
    const info = scan
      ? uiTp('admin.duplicates.scanLast', {
        when: fmtScanWhen(scan.scannedAt),
        groups: scan.totalGroups,
        delete: scan.willDelete,
        sec: Math.max(0, Math.round((Number(scan.tookMs) || 0) / 1000))
      })
      : uiT('admin.duplicates.scanNever');
    return '<div class="admin-card" data-dup-scan-card>'
      + '<div class="admin-card-title">' + escapeHtml(uiT('admin.duplicates.scanTitle')) + help('dup-scan') + '</div>'
      + '<p class="muted" style="margin:0 0 6px">' + escapeHtml(info) + '</p>'
      + (scan ? '<p class="muted" style="font-size:.85em;margin:0 0 12px">' + escapeHtml(uiT('admin.duplicates.scanStale')) + '</p>' : '')
      + '<div class="admin-actions-row"><button type="button" class="button button-primary" data-dup-scan>'
      + escapeHtml(uiT(scan ? 'admin.duplicates.scanBtnAgain' : 'admin.duplicates.scanBtn'))
      + '</button></div></div>';
  }

  function renderScanSlot(scan) {
    const slot = filterWrap.querySelector('[data-dup-scan-slot]');
    if (!slot) return;
    if (!scan) {
      slot.innerHTML = '';
      return;
    }
    const info = uiTp('admin.duplicates.scanLast', {
      when: fmtScanWhen(scan.scannedAt),
      groups: scan.totalGroups,
      delete: scan.willDelete,
      sec: Math.max(0, Math.round((Number(scan.tookMs) || 0) / 1000))
    });
    slot.innerHTML = '<span class="muted" style="font-size:.8rem" title="' + escapeHtml(uiT('admin.duplicates.scanStale')) + '">' + escapeHtml(info) + '</span>'
      + '<button type="button" class="button button-primary" data-dup-scan>'
      + escapeHtml(uiT('admin.duplicates.scanBtnAgain'))
      + '</button>' + help('dup-scan');
  }

  function wireScanButton() {
    const btn = container.querySelector('[data-dup-scan]');
    if (!btn || btn.dataset.dupScanWired) return;
    btn.dataset.dupScanWired = '1';
    btn.addEventListener('click', function() {
      currentPage = 1;
      dupAction('/api/admin/duplicates/scan', {}, null, false, btn);
    });
  }

  function renderAutoCleanPanel(preview) {
    if (!preview || preview.willDelete <= 0) return '';
    return '<div class="admin-card admin-dup-auto-clean" style="box-shadow:inset 0 0 0 1px color-mix(in srgb, var(--accent-color, var(--accent)) 35%, transparent)">'
      + '<div class="admin-card-title">' + escapeHtml(uiT('admin.duplicates.autoCleanTitle')) + help('dup-auto-clean') + '</div>'
      + '<p style="margin:8px 0">' + escapeHtml(uiTp('admin.duplicates.autoCleanDesc', { groups: preview.totalGroups, total: preview.totalBooks, delete: preview.willDelete })) + '</p>'
      + '<p class="muted" style="font-size:.85em;margin:4px 0">' + escapeHtml(uiT('admin.duplicates.autoCleanStrategy')) + '</p>'
      + '<div class="admin-actions-row">'
      + '<button type="button" class="button button-danger" data-dup-auto-clean data-n="' + preview.willDelete + '">'
      + escapeHtml(uiTp('admin.duplicates.autoCleanBtn', { n: preview.willDelete }))
      + '</button></div></div>';
  }

  /* Двухуровневая группировка: автор (заголовок <details>) → наборы дубликатов
     по названию книги (внутри). Сервер уже отдаёт строки, отсортированные по
     authors → title_sort, поэтому подгруппы формируются простым проходом. */
  function renderGroups(groups) {
    if (!groups || !groups.length) {
      return '<p class="muted" style="margin:24px 0">' + escapeHtml(uiT('admin.duplicates.empty')) + '</p>';
    }
    const thFormat = escapeHtml(uiT('admin.duplicates.thFormat'));
    const thSize = escapeHtml(uiT('admin.duplicates.thSize'));
    const thLang = escapeHtml(uiT('admin.duplicates.thLang'));
    const thFile = escapeHtml(uiT('admin.duplicates.thFile'));
    return groups.map(function(group, gi) {
      const sets = [];
      let cur = null;
      group.items.forEach(function(book) {
        const key = book.title_sort || book.title || '';
        if (!cur || cur.key !== key) {
          cur = { key: key, title: book.title || book.title_sort || '', items: [] };
          sets.push(cur);
        }
        cur.items.push(book);
      });
      const totalCopies = group.items.length;
      const setsHtml = sets.map(function(set) {
        const rows = set.items.map(function(book) {
          return '<tr>'
            + '<td data-label="' + thFormat + '"><a href="' + bookPagePath(book.id) + '" class="admin-chip admin-compact-btn">' + escapeHtml((book.ext || '').toUpperCase()) + '</a></td>'
            + '<td data-label="' + thSize + '" style="white-space:nowrap">' + escapeHtml(fmtSize(book.size)) + '</td>'
            + '<td data-label="' + thLang + '">' + escapeHtml(book.lang || '') + '</td>'
            + '<td data-label="' + thFile + '" class="muted" style="font-size:.85em;word-break:break-all">' + escapeHtml(book.archive_name || book.file_name || '') + '</td>'
            + '<td data-label=""><button type="button" class="button-danger admin-compact-btn" data-dup-delete data-book-id-ref="' + encodeBookRef(book.id) + '" data-title="' + escapeHtml(book.title) + '">' + escapeHtml(uiT('admin.duplicates.delete')) + '</button></td></tr>';
        }).join('');
        return '<div class="admin-dup-set">'
          + '<div class="admin-dup-set-title"><span>' + escapeHtml(set.title) + '</span>'
          + '<span class="admin-chip" style="font-size:.78em">' + set.items.length + ' ' + escapeHtml(uiPlural('copy', set.items.length)) + '</span></div>'
          + '<table class="admin-table admin-dup-table" style="width:100%;margin:6px 0 0"><thead><tr>'
          + '<th>' + thFormat + '</th>'
          + '<th>' + thSize + '</th>'
          + '<th>' + thLang + '</th>'
          + '<th>' + thFile + '</th>'
          + '<th></th></tr></thead><tbody>' + rows + '</tbody></table></div>';
      }).join('');
      return '<details class="admin-dup-group">'
        + '<summary class="admin-dup-group-summary">'
        + '<strong class="admin-dup-group-title">' + escapeHtml(group.authors || uiT('book.authorUnknown')) + '</strong>'
        + '<span class="admin-chip admin-dup-group-count">' + totalCopies + ' ' + escapeHtml(uiPlural('copy', totalCopies)) + '</span>'
        + '</summary>'
        + '<div class="admin-dup-table-wrap">' + setsHtml + '</div></details>';
    }).join('');
  }

  function pageBtn(i, page, attr) {
    if (i === page) return '<span class="page-link page-link-active" aria-current="page">' + i + '</span> ';
    return '<button type="button" class="page-link" ' + attr + '="' + i + '">' + i + '</button> ';
  }

  /* Оконная пагинация: prev/next + первая/последняя страница и окно вокруг текущей,
     чтобы список кнопок оставался коротким даже на тысячах групп. attr задаёт
     data-атрибут кнопок (data-dup-page для дубликатов, data-supp-page для подавленных). */
  function renderPagination(total, pageSize, page, attr) {
    attr = attr || 'data-dup-page';
    const totalPages = Math.ceil(total / pageSize) || 1;
    if (totalPages <= 1) return '';
    let html = '<div class="pagination" style="margin-top:16px">';
    if (page > 1) html += '<button type="button" class="page-link page-link-prev" ' + attr + '="' + (page - 1) + '" aria-label="prev">\u2039</button> ';
    const win = 2;
    const from = Math.max(1, page - win);
    const to = Math.min(totalPages, page + win);
    if (from > 1) {
      html += pageBtn(1, page, attr);
      if (from > 2) html += '<span class="muted" style="padding:0 4px">\u2026</span> ';
    }
    for (let i = from; i <= to; i++) html += pageBtn(i, page, attr);
    if (to < totalPages) {
      if (to < totalPages - 1) html += '<span class="muted" style="padding:0 4px">\u2026</span> ';
      html += pageBtn(totalPages, page, attr);
    }
    if (page < totalPages) html += '<button type="button" class="page-link page-link-next" ' + attr + '="' + (page + 1) + '" aria-label="next">\u203a</button> ';
    html += '</div>';
    return html;
  }

  function reasonLabel(reason) {
    if (reason === 'auto_clean') return uiT('admin.duplicates.reasonAutoClean');
    return uiT('admin.duplicates.reasonUser');
  }

  /* Секция подавленных книг: тоже группируется по авторам (раскрывающиеся блоки)
     и пагинируется независимо от дубликатов (data-supp-page). Фильтр общий. */
  function renderSuppressedSection(sdata) {
    const totalBooks = Number(sdata && sdata.totalBooks) || 0;
    if (!totalBooks) {
      return '<div class="admin-card"><div class="admin-card-title">' + escapeHtml(uiT('admin.duplicates.suppressedTitle')) + help('suppressed') + '</div><p class="muted">' + escapeHtml(uiT('admin.duplicates.suppressedEmpty')) + '</p></div>';
    }
    const thTitle = escapeHtml(uiT('admin.duplicates.thTitle'));
    const groups = [];
    let cur = null;
    (sdata.rows || []).forEach(function(s) {
      const a = s.authors || '';
      if (!cur || cur.key !== a) { cur = { key: a, author: a, items: [] }; groups.push(cur); }
      cur.items.push(s);
    });
    const groupsHtml = groups.map(function(group, gi) {
      const rows = group.items.map(function(s) {
        return '<tr>'
          + '<td data-label="' + thTitle + '">' + escapeHtml(s.title || s.book_id) + '</td>'
          + '<td data-label=""><span class="admin-chip" style="font-size:.8em">' + escapeHtml(reasonLabel(s.reason)) + '</span></td>'
          + '<td data-label="" style="text-align:right;white-space:nowrap"><button type="button" class="button admin-compact-btn" data-dup-unsuppress data-book-id-ref="' + encodeBookRef(s.book_id) + '">' + escapeHtml(uiT('admin.duplicates.unsuppress')) + '</button></td></tr>';
      }).join('');
      return '<details class="admin-dup-group">'
        + '<summary class="admin-dup-group-summary">'
        + '<strong class="admin-dup-group-title">' + escapeHtml(group.author || uiT('book.authorUnknown')) + '</strong>'
        + '<span class="admin-chip admin-dup-group-count">' + group.items.length + ' ' + escapeHtml(uiPlural('copy', group.items.length)) + '</span>'
        + '</summary>'
        + '<div class="admin-dup-table-wrap"><table class="admin-table admin-dup-table" style="width:100%;margin:6px 0 0"><tbody>' + rows + '</tbody></table></div></details>';
    }).join('');
    const unsuppressAllBtn = totalBooks > 1
      ? '<div class="admin-actions-row"><button type="button" class="button button-danger" data-dup-unsuppress-all data-n="' + totalBooks + '">' + escapeHtml(uiT('admin.duplicates.unsuppressAll')) + '</button></div>'
      : '';
    return '<div class="admin-card">'
      + '<div class="admin-card-title">' + escapeHtml(uiT('admin.duplicates.suppressedTitle')) + help('suppressed') + '</div>'
      + '<div class="admin-card-subtitle">' + escapeHtml(uiT('admin.duplicates.suppressedHint')) + '</div>'
      + '<div class="list-context-hint" style="margin:12px 0">' + escapeHtml(uiTp('admin.duplicates.suppressedCount', { n: totalBooks })) + '</div>'
      + groupsHtml
      + renderPagination(Number(sdata.total) || 0, Number(sdata.pageSize) || 50, Number(sdata.page) || suppPage, 'data-supp-page')
      + unsuppressAllBtn
      + '</div>';
  }

  function wireDupActions() {
    resultsWrap.querySelectorAll('[data-dup-delete]').forEach(function(btn) {
      btn.addEventListener('click', function() {
        const id = resolveBookIdFromElement(btn);
        if (!id) return;
        const title = btn.getAttribute('data-title') || id;
        dupAction('/api/admin/duplicates/delete', { bookId: id }, uiTp('admin.duplicates.deleteConfirm', { title: title }), true, btn);
      });
    });
    resultsWrap.querySelectorAll('[data-dup-auto-clean]').forEach(function(btn) {
      btn.addEventListener('click', async function() {
        const n = Number(btn.getAttribute('data-n') || 0);
        if (dupBusy) return;
        if (!(await confirmAction(uiTp('admin.duplicates.autoCleanConfirm', { n: n }), { danger: true }))) return;
        dupBusy = true;
        paintCleanProgress({ stage: 'prepare', percent: 1, startedAt: Date.now(), deleted: 0, total: n });
        try {
          const csrf = getCsrfTokenFromPage();
          const headers = { 'Content-Type': 'application/json' };
          if (csrf) headers['X-CSRF-Token'] = csrf;
          const resp = await fetch('/api/admin/duplicates/auto-clean', {
            method: 'POST', credentials: 'same-origin', headers, body: '{}'
          });
          const data = await resp.json().catch(function() { return {}; });
          if (!data.ok && !data.started) {
            stopCleanElapsedTicker();
            dupBusy = false;
            showToast(data.error || 'Error', 'error');
            loadDuplicates(currentPage);
            return;
          }
          if (data.cleanProgress) paintCleanProgress(data.cleanProgress);
          pollAutoClean();
        } catch (err) {
          stopCleanElapsedTicker();
          dupBusy = false;
          showToast(err.message || 'Error', 'error');
          loadDuplicates(currentPage);
        }
      });
    });
    resultsWrap.querySelectorAll('[data-dup-page]').forEach(function(btn) {
      btn.addEventListener('click', function() {
        const p = Math.max(1, parseInt(btn.getAttribute('data-dup-page'), 10) || 1);
        loadDuplicates(p);
        resultsWrap.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });
  }

  function wireSuppActions() {
    suppWrap.querySelectorAll('[data-dup-unsuppress]').forEach(function(btn) {
      btn.addEventListener('click', function() {
        const bookId = resolveBookIdFromElement(btn);
        if (!bookId) return;
        dupAction('/api/admin/duplicates/unsuppress', { bookId }, null, false, btn);
      });
    });
    suppWrap.querySelectorAll('[data-dup-unsuppress-all]').forEach(function(btn) {
      btn.addEventListener('click', async function() {
        const n = Number(btn.getAttribute('data-n') || 0);
        if (dupBusy) return;
        if (!(await confirmAction(uiTp('admin.duplicates.unsuppressAllConfirm', { n: n }), { danger: true }))) return;
        dupBusy = true;
        const scrollTarget = resultsWrap.closest('[hidden]') ? suppWrap : resultsWrap;
        scrollTarget.scrollIntoView({ behavior: 'smooth', block: 'start' });
        paintCleanProgress({ mode: 'restore', stage: 'prepare', percent: 1, startedAt: Date.now(), restored: 0, deleted: 0, total: n });
        try {
          const csrf = getCsrfTokenFromPage();
          const headers = { 'Content-Type': 'application/json' };
          if (csrf) headers['X-CSRF-Token'] = csrf;
          const resp = await fetch('/api/admin/duplicates/unsuppress-all', {
            method: 'POST', credentials: 'same-origin', headers, body: '{}'
          });
          const data = await resp.json().catch(function() { return {}; });
          if (!data.ok && !data.started) {
            stopCleanElapsedTicker();
            dupBusy = false;
            showToast(data.error || 'Error', 'error');
            loadDuplicates(currentPage);
            loadSuppressed(suppPage);
            return;
          }
          if (data.cleanProgress) paintCleanProgress(data.cleanProgress);
          pollAutoClean();
        } catch (err) {
          stopCleanElapsedTicker();
          dupBusy = false;
          showToast(err.message || 'Error', 'error');
          loadDuplicates(currentPage);
          loadSuppressed(suppPage);
        }
      });
    });
    suppWrap.querySelectorAll('[data-supp-page]').forEach(function(btn) {
      btn.addEventListener('click', function() {
        const p = Math.max(1, parseInt(btn.getAttribute('data-supp-page'), 10) || 1);
        loadSuppressed(p);
        suppWrap.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });
  }

  /* Живой поиск: фильтрация по мере ввода с debounce, без перезагрузки страницы.
     Поле ввода рендерится один раз и не пересоздаётся при обновлении данных,
     чтобы не терять фокус и позицию курсора. */
  function renderFilterBox() {
    filterWrap.innerHTML = '<div class="admin-card admin-toolbar" data-dup-toolbar>'
      + '<div class="admin-toolbar-group" style="flex:1 1 240px">'
      + '<input type="search" data-dup-filter-input placeholder="' + escapeHtml(uiT('admin.duplicates.filterPlaceholder')) + '" value="' + escapeHtml(currentFilter) + '" style="flex:1 1 200px;max-width:360px">'
      + '<span data-dup-filter-spinner class="btn-spinner" style="display:none"></span>'
      + '</div>'
      + '<div class="admin-toolbar-group" data-dup-scan-slot></div>'
      + '</div>';
    const input = filterWrap.querySelector('[data-dup-filter-input]');
    input.addEventListener('input', function() {
      const val = String(input.value || '').trim();
      if (filterTimer) clearTimeout(filterTimer);
      const delay = val.length === 0 ? 0 : 300;
      filterTimer = setTimeout(function() {
        filterTimer = 0;
        if (val === currentFilter) return;
        currentFilter = val;
        loadDuplicates(1);
        loadSuppressed(1);
      }, delay);
    });
  }

  function dim(el, on) {
    el.style.opacity = on ? '0.55' : '';
    el.style.pointerEvents = on ? 'none' : '';
  }
  function spinner(on) {
    const sp = filterWrap.querySelector('[data-dup-filter-spinner]');
    if (sp) sp.style.display = on ? 'inline-block' : 'none';
  }

  function loadDuplicates(page) {
    currentPage = Math.max(1, page || 1);
    container.setAttribute('data-page', String(currentPage));
    const token = ++dupReqToken;
    if (!firstLoadDup) {
      spinner(true); dim(resultsWrap, true);
    }
    const q = 'page=' + currentPage + (currentFilter ? '&filter=' + encodeURIComponent(currentFilter) : '');
    fetch('/api/admin/duplicates?' + q, { credentials: 'same-origin' })
      .then(function(r) { return r.json(); })
      .then(function(data) {
        if (token !== dupReqToken) return; // устаревший ответ — игнорируем
        firstLoadDup = false;
        spinner(false); dim(resultsWrap, false);
        if (!data || !data.ok) {
          resultsWrap.innerHTML = '<div class="admin-card"><p class="muted">' + escapeHtml((data && data.error) || 'Error loading duplicates') + '</p></div>';
          return;
        }
        if (data.cleanProgress && data.cleanProgress.running) {
          paintCleanProgress(data.cleanProgress);
          pollAutoClean();
          return;
        }
        if (!data.scan) {
          renderScanSlot(null);
          resultsWrap.innerHTML = renderScanCard(null);
          wireScanButton();
          return;
        }
        renderScanSlot(data.scan);
        resultsWrap.innerHTML = renderAutoCleanPanel(data.preview)
          + '<div class="admin-card">'
          + '<div class="admin-card-title">' + escapeHtml(uiT('admin.duplicates.cardTitle')) + help('dup-manual-suppress') + '</div>'
          + '<div class="admin-card-subtitle">' + escapeHtml(uiT('admin.duplicates.cardSubtitle')) + '</div>'
          + '<div class="list-context-hint" style="margin:12px 0">' + escapeHtml(uiTp('admin.duplicates.totalGroups', { n: data.total })) + '</div>'
          + renderGroups(data.groups)
          + renderPagination(data.total, data.pageSize, data.page, 'data-dup-page')
          + '</div>';
        wireDupActions();
        wireScanButton();
      })
      .catch(function(err) {
        if (token !== dupReqToken) return;
        firstLoadDup = false;
        spinner(false); dim(resultsWrap, false);
        resultsWrap.innerHTML = '<div class="admin-card"><p class="muted">Error: ' + escapeHtml(String(err)) + '</p></div>';
      });
  }

  function loadSuppressed(page) {
    suppPage = Math.max(1, page || 1);
    const token = ++suppReqToken;
    if (!firstLoadSupp) dim(suppWrap, true);
    const q = 'page=' + suppPage + (currentFilter ? '&filter=' + encodeURIComponent(currentFilter) : '');
    fetch('/api/admin/suppressed?' + q, { credentials: 'same-origin' })
      .then(function(r) { return r.json(); })
      .then(function(sdata) {
        if (token !== suppReqToken) return;
        firstLoadSupp = false;
        dim(suppWrap, false);
        if (sdata && sdata.cleanProgress && sdata.cleanProgress.running) {
          if (!cleanPolling) {
            paintCleanProgress(sdata.cleanProgress);
            pollAutoClean();
          }
          return;
        }
        suppWrap.innerHTML = renderSuppressedSection(sdata && sdata.ok ? sdata : { totalBooks: 0, rows: [] });
        wireSuppActions();
      })
      .catch(function() {
        if (token !== suppReqToken) return;
        firstLoadSupp = false;
        dim(suppWrap, false);
        suppWrap.innerHTML = '';
      });
  }

  renderFilterBox();
  loadDuplicates(currentPage);
  loadSuppressed(suppPage);
})();

function initSetupWizard() {
  const panel = document.querySelector('.setup-panel');
  if (!panel) return;
  panel.querySelector('[data-setup-invite]')?.addEventListener('focus', event => event.target.select());
  panel.addEventListener('input', event => {
    if (event.target.closest('[data-setup-inline]')) event.target.form?.classList.add('is-dirty');
  });
  let saving = false;
  panel.addEventListener('submit', async event => {
    const form = event.target;
    const block = form.closest('[data-setup-inline]');
    if (!block && !saving) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (saving) return;
    const submitter = event.submitter;
    if (form.dataset.confirm && !await confirmAction(form.dataset.confirm, { danger: true })) return;
    const body = new URLSearchParams(new FormData(form));
    if (submitter?.name) body.set(submitter.name, submitter.value);
    const status = block.querySelector('[data-setup-result]') || document.createElement('p');
    status.dataset.setupResult = '';
    status.setAttribute('role', 'status');
    status.textContent = uiT('app.running');
    block.append(status);
    const navigation = panel.querySelectorAll(':scope > form button');
    navigation.forEach(button => { button.disabled = true; });
    saving = true;
    form.inert = true;
    try {
      const response = await fetch(form.action, {
        method: 'POST', headers: { 'X-Setup-Form': '1', Accept: 'application/json' }, body
      });
      const result = await response.json();
      status.textContent = result.flash || uiT('app.networkError');
      if (!response.ok || !result.ok || (submitter?.name === 'test' && form.getAttribute('action') === '/admin/telegram')) return;
      if (result.csrfToken) {
        document.querySelector('meta[name="csrf-token"]').content = result.csrfToken;
        document.querySelectorAll('input[name="_csrf"]').forEach(input => { input.value = result.csrfToken; });
      }
      form.classList.remove('is-dirty');
      const path = form.getAttribute('action');
      if (path === '/admin/users/create' || path === '/profile/password') form.reset();
      if (path === '/admin/content' || path === '/admin/users/create' || path === '/profile/email') return;
      // Refresh only this section so other drafts and the Android pairing code survive.
      form.querySelectorAll('input[type="password"]').forEach(input => { input.value = ''; });
      const page = await fetch('/admin/setup', { cache: 'no-store' });
      const fresh = new DOMParser().parseFromString(await page.text(), 'text/html');
      const updated = fresh.getElementById(block.parentElement.id)?.querySelector('[data-setup-inline]');
      if (updated) block.replaceChildren(...updated.childNodes, status);
    } catch {
      if (status.textContent === uiT('app.running')) status.textContent = uiT('app.networkError');
    } finally {
      navigation.forEach(button => { button.disabled = false; });
      saving = false;
      form.inert = false;
      status.scrollIntoView({ block: 'nearest' });
    }
  }, true);

  const scan = panel.querySelector('[data-setup-index]');
  scan?.addEventListener('click', async () => {
    scan.disabled = true;
    const status = panel.querySelector('[data-setup-status]');
    status.textContent = uiT('app.running');
    try {
      const result = await fetch('/api/operations/reindex', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'incremental' })
      }).then(r => r.json());
      if (!result.started) throw new Error(result.error || uiT('app.networkError'));
      window.location.reload();
    } catch (error) {
      status.textContent = error.message;
      scan.disabled = false;
    }
  });

  const picker = panel.querySelector('[data-setup-picker]');
  if (!picker) return;
  const path = panel.querySelector('#source-path');
  const name = panel.querySelector('#source-name');
  panel.querySelector('#setup-move').addEventListener('submit', event => {
    if (event.submitter?.value !== 'next' || (!name.value.trim() && !path.value.trim())) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    panel.querySelector('#add-source-form').requestSubmit();
  }, true);
  const list = picker.querySelector('[data-folders]');
  const up = picker.querySelector('[data-folder-up]');
  const use = picker.querySelector('[data-folder-use]');
  const status = picker.querySelector('[data-folder-path]');
  function select(value) {
    path.value = value;
    if (!name.value.trim()) name.value = value.split(/[\\/]/).filter(Boolean).pop() || value;
    path.dispatchEvent(new Event('change'));
    picker.open = false;
    path.focus();
  }
  async function browse(value) {
    up.disabled = use.disabled = true;
    list.replaceChildren();
    status.textContent = uiT('app.running');
    picker.querySelector('[data-folder-limit]').hidden = true;
    try {
      const data = await fetch('/admin/setup/folders', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ path: value })
      }).then(r => r.json());
      if (!data.folders) throw new Error(data.error || uiT('app.networkError'));
      status.textContent = data.current;
      use.disabled = !data.current;
      up.disabled = data.parent === null;
      up.onclick = () => browse(data.parent);
      use.onclick = () => select(data.current);
      const prefix = data.current && !data.current.endsWith(data.separator) ? data.current + data.separator : data.current;
      function add(item, folder) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'button';
        button.textContent = item + (folder ? ' ›' : '');
        button.onclick = () => folder ? browse(prefix + item) : select(prefix + item);
        list.append(button);
      }
      data.folders.forEach(item => add(item, true));
      data.files.forEach(item => add(item, false));
      picker.querySelector('[data-folder-limit]').hidden = !data.truncated;
    } catch (error) {
      status.textContent = error.message;
      up.disabled = false;
      up.onclick = () => browse('');
    }
  }
  picker.addEventListener('toggle', () => { if (picker.open) browse(''); });
}
initSetupWizard();
