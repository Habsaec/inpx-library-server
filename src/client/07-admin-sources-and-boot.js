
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

document.querySelectorAll('.book-list-editor').forEach((editor) => {
  const rows = editor.querySelector('[data-edit-rows]');
  const original = rows.cloneNode(true);
  const add = editor.querySelector('[data-edit-add]');
  add.addEventListener('click', () => {
    rows.append(editor.querySelector('template').content.cloneNode(true));
    rows.lastElementChild.querySelector('input').focus();
  });
  rows.addEventListener('click', (event) => {
    const button = event.target.closest('[data-edit-remove]');
    if (!button) return;
    const row = button.closest('.book-edit-row');
    const next = row.nextElementSibling || row.previousElementSibling;
    row.remove();
    (next?.querySelector('input') || add).focus();
  });
  editor.closest('form').addEventListener('reset', () => {
    rows.replaceChildren(...original.cloneNode(true).children);
  });
});

document.querySelectorAll('.book-genre-editor').forEach((editor) => {
  const chips = editor.querySelector('[data-genre-chips]');
  const original = chips.cloneNode(true);
  const input = editor.querySelector('input[type=search]');
  const options = editor.querySelector('[data-genre-options]');
  const genres = JSON.parse(options.dataset.genreOptions);
  const normalize = value => value.trim().toLowerCase().replace(/ё/g, 'е');
  const selected = code => [...chips.querySelectorAll('input')].some(item => normalize(item.value) === normalize(code));
  function suggest() {
    const query = normalize(input.value);
    options.replaceChildren();
    for (const [code, label] of genres) {
      if (!(normalize(label).includes(query) || code.includes(query)) || selected(code)) continue;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'button';
      button.dataset.code = code;
      button.textContent = label;
      button.title = code;
      options.append(button);
      if (options.children.length === 8) break;
    }
    options.hidden = !options.children.length;
  }
  function add(code) {
    const raw = input.value.trim();
    const exact = genres.find(([key, label]) => key === normalize(raw) || normalize(label) === normalize(raw));
    const key = code || exact?.[0] || options.firstElementChild?.dataset.code || raw;
    if (key && !selected(key)) {
      const chip = editor.querySelector('template').content.firstElementChild.cloneNode(true);
      chip.querySelector('input').value = key;
      chip.querySelector('span').textContent = genres.find(([id]) => id === key)?.[1] || key;
      chips.append(chip);
    }
    input.value = '';
    input.focus();
    options.hidden = true;
  }
  editor.closest('form').addEventListener('submit', () => {
    if (input.value.trim()) add();
  });
  input.addEventListener('input', suggest);
  input.addEventListener('focus', suggest);
  input.addEventListener('keydown', event => {
    if (event.key === 'Escape') options.hidden = true;
    if (event.key === 'Enter') {
      event.preventDefault();
      if (input.value.trim()) add();
    }
  });
  editor.addEventListener('focusout', event => {
    if (!editor.contains(event.relatedTarget)) options.hidden = true;
  });
  options.addEventListener('click', event => {
    if (event.target.dataset.code) add(event.target.dataset.code);
  });
  editor.querySelector('[data-add-genre]').addEventListener('click', () => {
    if (input.value.trim()) add();
    else input.focus();
  });
  chips.addEventListener('click', event => event.target.closest('[data-genre-chip]')?.remove());
  editor.closest('form').addEventListener('reset', () => {
    chips.replaceChildren(...original.cloneNode(true).children);
    options.hidden = true;
  });
});

// Only opaque job IDs travel between pages. The server checks the admin account.
(() => {
  const panel = document.querySelector('[data-write-id]');
  const ids = new Set();
  try {
    for (const key of Object.keys(sessionStorage)) {
      if (key.startsWith('book-write:')) ids.add(key.slice(11));
    }
  } catch { /* The book page also carries its current write. */ }
  if (panel?.dataset.state === 'pending') ids.add(panel.dataset.writeId);
  let dirty = false;
  if (panel) document.addEventListener('input', () => { dirty = true; }, { once: true });
  async function poll(id, delay = 1500) {
    const current = panel?.dataset.writeId === id;
    try {
      const response = await fetch('/book-edit-status/' + encodeURIComponent(id), { cache: 'no-store' });
      if ([401, 403, 404].includes(response.status) || response.redirected) {
        sessionStorage.removeItem('book-write:' + id);
        return;
      }
      if (!response.ok) throw Error('Status unavailable');
      const status = await response.json();
      if (current) {
        panel.lastElementChild.textContent = status.message;
        panel.dataset.state = status.failed ? 'error' : status.done ? 'success' : 'pending';
      }
      if (status.done) {
        showToast(status.title + ' — ' + status.message, status.failed ? 'error' : 'success', { duration: status.failed ? 10000 : 4000 });
        try { sessionStorage.removeItem('book-write:' + id); } catch { /* Storage disabled */ }
        if (current && !status.failed && !dirty && panel.isConnected) location.reload();
        return;
      }
      delay = 1500;
    } catch { delay = Math.min(delay * 2, 30000); }
    setTimeout(() => poll(id, delay), delay);
  }
  for (const id of ids) poll(id);
})();

document.querySelectorAll('.book-edit-cover').forEach(editor => {
  const form = editor.closest('form');
  const input = editor.querySelector('input[type=file]');
  const reset = editor.querySelector('[name=resetCover]');
  const preview = editor.querySelector('img');
  const restore = editor.querySelector('[data-cover-restore]');
  const undo = editor.querySelector('[data-cover-undo]');
  const error = editor.querySelector('[role=alert]');
  const pending = editor.querySelector('[role=status]');
  const submit = form.querySelector('button[type=submit]');
  function select(file, restoring = false) {
    if (preview.src) URL.revokeObjectURL(preview.src);
    preview.removeAttribute('src');
    error.textContent = '';
    if (file && (!file.size || file.size > 5 * 1024 * 1024 || !input.accept.split(',').includes(file.type))) {
      error.textContent = editor.dataset.invalid;
      file = null;
    }
    if (file) preview.src = URL.createObjectURL(file);
    else input.value = '';
    preview.hidden = !file;
    reset.disabled = pending.hidden = !restoring;
    undo.hidden = !file && !restoring;
    if (restore) restore.hidden = restoring || Boolean(file);
  }
  editor.querySelector('[data-cover-pick]').addEventListener('click', () => input.click());
  input.addEventListener('change', () => select(input.files[0]));
  restore?.addEventListener('click', () => select(null, true));
  undo.addEventListener('click', () => select(null));
  form.addEventListener('reset', () => select(null));
  preview.addEventListener('error', () => {
    if (!preview.hidden) error.textContent = editor.dataset.invalid;
  });
  form.addEventListener('submit', async event => {
    const file = input.files[0];
    const mode = event.submitter?.name === 'editMode' ? event.submitter.value : '';
    if (!file && !mode) return;
    event.preventDefault();
    if (submit.disabled || (mode === 'file' && event.submitter.dataset.confirmed !== '1')) return;
    const body = new FormData(form);
    if (file) body.set('cover', file);
    if (mode) body.set('editMode', mode);
    if (mode === 'file') body.set('confirmWrite', '1');
    error.textContent = '';
    const actions = form.querySelectorAll('.book-edit-actions button');
    const active = event.submitter || submit;
    const label = active.textContent;
    active.textContent = uiT('app.running') || '…';
    actions.forEach(button => { button.disabled = true; });
    try {
      if (mode === 'file') body.set('background', '1');
      const response = await fetch(form.action, {
        method: 'POST', headers: { 'X-CSRF-Token': body.get('_csrf') || '' }, body
      });
      const disposition = response.headers.get('Content-Disposition') || '';
      if (mode === 'copy' && response.ok && disposition.startsWith('attachment')) {
        const link = document.createElement('a');
        const encoded = disposition.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
        link.download = encoded ? decodeURIComponent(encoded) : disposition.match(/filename="([^"]+)"/)?.[1] || 'book';
        link.href = URL.createObjectURL(await response.blob());
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 60000);
        return;
      }
      const result = await response.json();
      if (result.job) {
        try { sessionStorage.setItem('book-write:' + result.job, '1'); } catch { /* Storage disabled */ }
      }
      if (response.ok && result.redirect) location.assign(result.redirect);
      else error.textContent = result.error || editor.dataset.failed;
    } catch {
      error.textContent = mode === 'file' ? editor.dataset.disconnected || editor.dataset.failed : editor.dataset.failed;
    } finally {
      active.textContent = label;
      actions.forEach(button => { button.disabled = false; });
      if (error.textContent) error.scrollIntoView({ block: 'center' });
    }
  });
});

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
attachProfileRemoveActions();
attachReadingRemoveActions();
attachNotesPage();
attachAccountNavSelect();
if (document.querySelector('[data-index-status]')) pollIndexStatus();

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


// PWA: Service Worker registered by pageShell with versioned URL
