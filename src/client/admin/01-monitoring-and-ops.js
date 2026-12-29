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
