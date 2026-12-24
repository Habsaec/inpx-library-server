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

attachBfCacheFacetReload();
silenceSkippedViewTransitions();
attachScrollToTop();
attachSidebarToggle();
/**
 * `[data-sortable]` lists (Profile → «Главная страница», /shelves): drag a row by its
 * `[data-sort-handle]` (mouse, touch, pen) or move it with ↑↓ on the focused handle. The dragged
 * row follows the pointer, the others slide aside (FLIP on `offsetTop`, which ignores running
 * transforms) and the row settles into its slot on drop; `prefers-reduced-motion` turns the
 * motion off. On drop the new order (`data-sort-key` of the rows) goes to `data-sort-url` as
 * `order=a,b,c`; ▲▼ buttons stay for pages without JS and are hidden by `.is-sortable`.
 */
function initSortableLists() {
  const SLIDE_MS = 180;
  const reduceMotion = () => Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);

  document.querySelectorAll('[data-sortable]').forEach((list) => {
    const url = list.getAttribute('data-sort-url');
    if (!url) return;
    list.classList.add('is-sortable');
    const rows = () => [...list.children].filter((el) => el.hasAttribute('data-sort-key'));
    const keys = () => rows().map((el) => el.getAttribute('data-sort-key')).join(',');
    const save = () => {
      list.classList.add('is-saving');
      fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({ order: keys() }),
      })
        .then((res) => { if (!res.ok) throw new Error(String(res.status)); })
        .catch(() => window.location.reload())
        .finally(() => list.classList.remove('is-saving'));
    };

    /** Runs `mutate` (a DOM move) and slides the other rows from their old to their new place. */
    const slideAround = (mutate, skip = null) => {
      const moving = rows().filter((el) => el !== skip);
      const before = new Map(moving.map((el) => [el, el.offsetTop]));
      mutate();
      if (reduceMotion()) return;
      for (const el of moving) {
        const dy = before.get(el) - el.offsetTop;
        if (!dy) continue;
        el.style.transition = 'none';
        el.style.transform = `translateY(${dy}px)`;
        // Force the start position before the transition back to 0.
        void el.offsetHeight;
        el.style.transition = `transform ${SLIDE_MS}ms ease`;
        el.style.transform = '';
      }
    };

    list.addEventListener('pointerdown', (e) => {
      const handle = e.target.closest('[data-sort-handle]');
      const row = handle?.closest('[data-sort-key]');
      if (!row || row.parentElement !== list || e.button > 0) return;
      e.preventDefault();
      const before = keys();
      const pointerId = e.pointerId;
      const startY = e.clientY;
      const startTop = row.offsetTop;
      const startScroll = window.scrollY;
      let lastY = e.clientY;
      let scrollTimer = 0;
      row.classList.add('is-dragging');
      row.style.transition = 'none';

      // The row stays under the pointer wherever the DOM put it.
      const follow = () => {
        const dy = lastY - startY + (window.scrollY - startScroll) - (row.offsetTop - startTop);
        row.style.transform = reduceMotion() ? '' : `translateY(${dy}px)`;
      };
      const reorder = () => {
        const y = lastY - list.getBoundingClientRect().top;
        const others = rows().filter((el) => el !== row);
        const next = others.find((el) => y < el.offsetTop + el.offsetHeight / 2);
        if (next) {
          if (row.nextElementSibling !== next) slideAround(() => list.insertBefore(row, next), row);
        } else if (list.lastElementChild !== row) {
          slideAround(() => list.appendChild(row), row);
        }
        follow();
      };
      // Near the top / bottom edge of the window the page scrolls on its own.
      const autoScroll = () => {
        const edge = 48;
        const step = lastY < edge ? -12 : lastY > window.innerHeight - edge ? 12 : 0;
        if (step) {
          window.scrollBy(0, step);
          reorder();
        }
        scrollTimer = step ? window.setTimeout(autoScroll, 16) : 0;
      };
      // Listen on the document: moving the row in the DOM drops any pointer capture on the handle.
      const onMove = (ev) => {
        if (ev.pointerId !== pointerId) return;
        ev.preventDefault();
        lastY = ev.clientY;
        reorder();
        if (!scrollTimer) autoScroll();
      };
      const onEnd = (ev) => {
        if (ev.pointerId !== pointerId) return;
        document.removeEventListener('pointermove', onMove);
        document.removeEventListener('pointerup', onEnd);
        document.removeEventListener('pointercancel', onEnd);
        window.clearTimeout(scrollTimer);
        scrollTimer = 0;
        const done = () => {
          row.classList.remove('is-dragging');
          row.style.transition = '';
          row.style.transform = '';
        };
        if (reduceMotion() || !row.style.transform) {
          done();
        } else {
          // Settle into the slot, then drop the lifted look.
          row.style.transition = `transform ${SLIDE_MS}ms ease`;
          row.style.transform = '';
          window.setTimeout(done, SLIDE_MS);
        }
        if (keys() !== before) save();
      };
      document.addEventListener('pointermove', onMove, { passive: false });
      document.addEventListener('pointerup', onEnd);
      document.addEventListener('pointercancel', onEnd);
    });

    list.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
      const handle = e.target.closest('[data-sort-handle]');
      const row = handle?.closest('[data-sort-key]');
      if (!row || row.parentElement !== list) return;
      e.preventDefault();
      const sibling = e.key === 'ArrowUp' ? row.previousElementSibling : row.nextElementSibling;
      if (!sibling?.hasAttribute('data-sort-key')) return;
      slideAround(() => {
        if (e.key === 'ArrowUp') list.insertBefore(row, sibling);
        else list.insertBefore(sibling, row);
      });
      handle.focus();
      save();
    });
  });
}

function syncThemeColor() {
  const meta = document.querySelector('meta[name="theme-color"]');
  if (!meta) return;
  const styles = getComputedStyle(document.documentElement);
  const background = styles.getPropertyValue('--bg-side').trim() || styles.getPropertyValue('--bg').trim();
  if (/^#[0-9a-f]{3,6}$/i.test(background)) meta.setAttribute('content', background);
}

function initThemeColor() {
  syncThemeColor();
  new MutationObserver(syncThemeColor).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
}

initThemeColor();
initAppDownloadUi();
initAppPairingUi();
initSortableLists();
attachTopbarSearchToggle();
attachGooeySearch();
attachAdminTabs();
attachAdminFilters();
initAdminHelp();
attachTopbarAutoHide();
attachThemeToggle();
attachCatalogFilters();
attachDownloadMenus();
attachCoverErrorFallback(document);
setTimeout(() => upgradeBookCoverQuality(document), 250);
loadCardDetails();
loadBookPageReview();
initBookFantlab();
loadBookPagePublishInfo();
attachBookmarkActions();
attachWantActions();
attachSeriesWantActions();
applyReadProgressMarks();
attachHideReadToggle();
attachMyRating();
attachReadingImport();
attachHotkeys();
attachReadBookActions();

/* Кнопка «Отмена» в редакторе метаданных книги: откатывает поля формы
   к исходным значениям (form.reset()) и закрывает <details>. */
document.querySelectorAll('[data-book-edit-cancel]').forEach((btn) => {
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    const form = btn.closest('form');
    if (form && typeof form.reset === 'function') form.reset();
    const details = btn.closest('details');
    if (details) details.open = false;
  });
});
attachCoverLongPress();
attachSeriesLongPress();
attachMarkSeriesReadActions();
attachFavoriteActions();
attachNotRecommendAuthorActions();
localizeAdminTimes();
attachOperationActions();
attachSidecarDiagnostics();
attachCatalogNavLoading();
attachSmartSearch();
attachBookIllustrationLightbox();
loadHomeRecommendationsProgressively();
loadHomeContinueProgressively();
syncSidebarBrandToHeader();
mountManuscriptWash();
initHomeWelcomeReveal();
initHomeQuoteRotation();
attachPointerSpotlight();
attachLoadMore();
attachBatchDownloadSelection();
attachConfirmedFormSubmits();
attachConfirmedButtonSubmits();
attachFormSubmitSpinners();
attachShelfActions();
attachAddToShelfButtons();
attachSendToEreader();
attachSendToTelegram();
attachSendBatchToEreader();
attachSendBatchToTelegram();
attachUpdateUpload();
attachUsersImport();
attachAdminCollapsePersistence();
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

attachUiAppearanceUpload();
attachAppearanceSaveState();
focusFirstInvalidField();
attachProfileRemoveActions();
attachReadingRemoveActions();
attachNotesPage();
attachAccountNavSelect();
attachAdminRecaptchaDisclosure();
attachAdminUsersMobileNav();
attachRegistrationInviteForm();
attachCopyButtons();
if (document.querySelector('[data-index-status]')) pollIndexStatus();
if (document.querySelector('[data-admin-index-controls]')) pollAdminIndexControls();
if (document.querySelector('[data-operations-dashboard]')) pollOperationsDashboard();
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
            + '<td data-label=""><button type="button" class="button-danger admin-compact-btn" data-dup-delete="' + escapeHtml(book.id) + '" data-title="' + escapeHtml(book.title) + '">' + escapeHtml(uiT('admin.duplicates.delete')) + '</button></td></tr>';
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
          + '<td data-label="" style="text-align:right;white-space:nowrap"><button type="button" class="button admin-compact-btn" data-dup-unsuppress="' + escapeHtml(s.book_id) + '">' + escapeHtml(uiT('admin.duplicates.unsuppress')) + '</button></td></tr>';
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
        const id = btn.getAttribute('data-dup-delete');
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
        dupAction('/api/admin/duplicates/unsuppress', { bookId: btn.getAttribute('data-dup-unsuppress') }, null, false, btn);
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

function formatAppPairCountdown(ms) {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function initAppDownloadUi() {
  const btn = document.querySelector('[data-app-download-open]');
  if (!btn) return;
  const url = btn.getAttribute('data-app-download-url') || '';
  const qrHtml = btn.querySelector('[data-app-download-qr]')?.innerHTML || '';
  let modalEl = null;

  function ensureModal() {
    if (modalEl) return modalEl;
    modalEl = document.createElement('div');
    modalEl.className = 'app-pair-modal';
    modalEl.hidden = true;
    modalEl.setAttribute('role', 'dialog');
    modalEl.setAttribute('aria-modal', 'true');
    modalEl.setAttribute('aria-label', uiT('profile.appDownload.title'));
    modalEl.innerHTML = `
      <div class="app-pair-modal-backdrop" data-app-download-close></div>
      <div class="app-pair-modal-card">
        <h3 class="app-pair-modal-title">${escapeHtml(uiT('profile.appDownload.title'))}</h3>
        <p class="muted app-pair-hint">${escapeHtml(uiT('profile.appDownload.hint'))}</p>
        <div class="app-pair-modal-qr" data-app-download-modal-qr></div>
        <p class="app-pair-app-link"><a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(uiT('profile.appPair.appLink'))}</a></p>
        <div class="app-pair-modal-actions">
          <button type="button" class="button" data-app-download-close>${escapeHtml(uiT('profile.appPair.close'))}</button>
        </div>
      </div>`;
    const qrEl = modalEl.querySelector('[data-app-download-modal-qr]');
    if (qrEl) qrEl.innerHTML = qrHtml;
    document.body.appendChild(modalEl);
    modalEl.addEventListener('click', (event) => {
      if (event.target.closest('[data-app-download-close]')) closeModal();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && modalEl && !modalEl.hidden) {
        event.preventDefault();
        closeModal();
      }
    });
    return modalEl;
  }

  function closeModal() {
    if (!modalEl) return;
    modalEl.hidden = true;
  }

  btn.addEventListener('click', () => {
    ensureModal().hidden = false;
  });
}

function initAppPairingUi() {
  const roots = [...document.querySelectorAll('[data-app-pair-root]')];
  if (!roots.length) return;

  let sharedState = null;
  let sharedPromise = null;
  let tickTimer = 0;

  async function fetchPairing(force) {
    const expiresAt = sharedState?.expiresAt ? Date.parse(sharedState.expiresAt) : 0;
    if (!force && sharedState?.svg && expiresAt > Date.now() + 15_000) {
      return sharedState;
    }
    if (sharedPromise) return sharedPromise;
    sharedPromise = (async () => {
      try {
        const res = await fetch('/api/auth/pairing', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
          body: '{}',
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data?.ok) {
          throw new Error(data?.error || uiT('profile.appPair.error'));
        }
        sharedState = {
          svg: String(data.svg || ''),
          serverUrl: String(data.serverUrl || ''),
          username: String(data.username || ''),
          expiresAt: String(data.expiresAt || ''),
          error: '',
        };
        return sharedState;
      } catch (err) {
        sharedState = {
          svg: '',
          serverUrl: sharedState?.serverUrl || '',
          username: sharedState?.username || '',
          expiresAt: '',
          error: err?.message || uiT('profile.appPair.error'),
        };
        return sharedState;
      } finally {
        sharedPromise = null;
      }
    })();
    return sharedPromise;
  }

  function paintExpires(el, expiresAt) {
    if (!el) return;
    const ms = expiresAt ? Date.parse(expiresAt) - Date.now() : 0;
    if (!expiresAt) {
      el.textContent = '';
      return;
    }
    if (ms <= 0) {
      el.textContent = uiT('profile.appPair.expired');
      return;
    }
    el.textContent = uiTp('profile.appPair.expiresIn', { time: formatAppPairCountdown(ms) });
  }

  function setQr(el, svg) {
    if (!el) return;
    if (svg) {
      el.innerHTML = svg;
    } else if (!el.innerHTML) {
      el.innerHTML = `<span class="muted" style="font-size:11px">${escapeHtml(uiT('profile.appPair.loading'))}</span>`;
    }
  }

  function paintRoot(root) {
    if (!sharedState) return;
    const qr = root.querySelector('[data-app-pair-qr]');
    setQr(qr, sharedState.svg);
    const urlEl = root.querySelector('[data-app-pair-url]');
    const userEl = root.querySelector('[data-app-pair-user]');
    const expEl = root.querySelector('[data-app-pair-expires]');
    const errEl = root.querySelector('[data-app-pair-error]');
    if (urlEl) urlEl.textContent = sharedState.serverUrl || '';
    if (userEl) userEl.textContent = sharedState.username || '';
    paintExpires(expEl, sharedState.expiresAt);
    if (errEl) {
      errEl.hidden = !sharedState.error;
      errEl.textContent = sharedState.error || '';
    }
  }

  function paintAll() {
    roots.forEach(paintRoot);
  }

  function startTicker() {
    if (tickTimer) return;
    tickTimer = window.setInterval(() => {
      if (!sharedState?.expiresAt) return;
      const ms = Date.parse(sharedState.expiresAt) - Date.now();
      paintAll();
      if (ms <= 0) {
        fetchPairing(true).then(() => paintAll());
      }
    }, 1000);
  }

  roots.forEach((root) => {
    root.querySelector('[data-app-pair-refresh]')?.addEventListener('click', () => {
      fetchPairing(true).then(() => paintAll());
    });
    function loadPairing() {
      setQr(root.querySelector('[data-app-pair-qr]'), '');
      fetchPairing(false).then(() => {
        paintAll();
        startTicker();
      });
    }
    if (root.dataset.appPairAutoload === '1') loadPairing();
    else root.closest('details')?.addEventListener('toggle', loadPairing, { once: true });
  });
}

document.querySelectorAll('.page-picker').forEach((picker) => {
  const form = picker.querySelector('.page-jump');
  const input = form.querySelector('.page-jump-input');
  const summary = picker.querySelector('summary');
  const close = () => {
    picker.open = false;
    summary.focus({ preventScroll: true });
  };
  picker.addEventListener('toggle', () => {
    if (!picker.open) return;
    const rect = summary.getBoundingClientRect();
    const bottom = document.querySelector('.bottom-nav')?.getBoundingClientRect();
    const limit = bottom?.height ? bottom.top : window.innerHeight;
    picker.classList.toggle('page-picker-up', rect.bottom + form.offsetHeight + 12 > limit && rect.top > form.offsetHeight);
    input.value = input.dataset.page;
    input.focus({ preventScroll: true });
    input.select();
  });
  document.addEventListener('click', (event) => {
    if (picker.open && !picker.contains(event.target)) picker.open = false;
  });
  picker.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && picker.open) close();
  });
  form.addEventListener('submit', (event) => {
    if (!input.value) {
      event.preventDefault();
      input.focus();
      return;
    }
    input.value = String(Math.min(Number(input.dataset.max), Math.max(1, Number(input.value))));
    if (input.value === input.dataset.page) {
      event.preventDefault();
      close();
    }
  });
});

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

// PWA: Service Worker registered by pageShell with versioned URL
