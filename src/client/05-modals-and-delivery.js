function listFocusableNodes(root) {
  if (!root) return [];
  return [...root.querySelectorAll('a[href],button:not([disabled]),textarea,input,select,[tabindex]:not([tabindex="-1"])')]
    .filter((el) => {
      if (!(el instanceof HTMLElement)) return false;
      if (el.hidden) return false;
      if (el.getAttribute('aria-hidden') === 'true') return false;
      return el.offsetParent !== null || el === document.activeElement;
    });
}

let activeModalClose = null;

function openModal(html, options = {}) {
  const { beforeClose, title = uiT('app.modalConfirmTitle') } = options;
  while (activeModalClose) activeModalClose();
  const existing = document.querySelector('.modal-overlay');
  if (existing) existing.remove();
  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.innerHTML = `<div class="modal-panel">${html}</div>`;
  document.body.appendChild(overlay);
  const panel = overlay.querySelector('.modal-panel');
  if (panel) {
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    const heading = panel.querySelector('.modal-header span');
    if (heading) {
      if (!heading.id) heading.id = `modal-title-${Date.now()}`;
      panel.setAttribute('aria-labelledby', heading.id);
    } else {
      panel.setAttribute('aria-label', title);
    }
    const desc = panel.querySelector('.modal-form p, .modal-shelf-hint, .modal-list-empty');
    if (desc) {
      if (!desc.id) desc.id = `modal-desc-${Date.now()}`;
      panel.setAttribute('aria-describedby', desc.id);
    }
    const closeBtn = panel.querySelector('.modal-close');
    if (closeBtn && !closeBtn.getAttribute('aria-label')) {
      closeBtn.setAttribute('aria-label', uiT('app.modalCancel'));
    }
  }

  let closed = false;
  const forceClose = () => {
    if (closed) return;
    closed = true;
    if (activeModalClose === forceClose) activeModalClose = null;
    overlay.remove();
    document.removeEventListener('keydown', modalKeyHandler, true);
    if (previousFocus && previousFocus.isConnected) previousFocus.focus();
  };
  activeModalClose = forceClose;

  async function tryClose() {
    if (closed || activeModalClose !== forceClose) return;
    if (beforeClose) {
      const ok = await Promise.resolve(beforeClose());
      if (ok === false) return;
    }
    forceClose();
  }

  function modalKeyHandler(e) {
    if (activeModalClose !== forceClose) return;
    if (e.key === 'Escape') {
      void tryClose();
      return;
    }
    if (e.key !== 'Tab') return;
    const focusables = listFocusableNodes(panel);
    if (!focusables.length) {
      e.preventDefault();
      panel?.focus();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }

  overlay.querySelector('.modal-close')?.addEventListener('click', () => { void tryClose(); });
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) void tryClose();
  });
  document.addEventListener('keydown', modalKeyHandler, true);
  const focusables = listFocusableNodes(panel);
  if (focusables.length) {
    focusables[0].focus();
  } else {
    panel?.setAttribute('tabindex', '-1');
    panel?.focus();
  }

  return { overlay, close: tryClose, forceClose };
}

function confirmAction(message, { danger = false, stacked = false } = {}) {
  return new Promise((resolve) => {
    if (!stacked) {
      while (activeModalClose) activeModalClose();
    }
    const parentClose = stacked ? activeModalClose : null;
    const parentOverlay = parentClose ? [...document.querySelectorAll('.modal-overlay')].at(-1) : null;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (parentOverlay) parentOverlay.inert = true;

    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.innerHTML = `<div class="modal-panel">
      <div class="modal-header"><span id="confirm-modal-title">${escapeHtml(uiT('app.modalConfirmTitle'))}</span><button class="modal-close" aria-label="${escapeHtml(uiT('app.modalCancel'))}">&times;</button></div>
      <div class="modal-form"><p id="confirm-modal-desc" style="margin:0;font-size:14px;">${escapeHtml(message)}</p></div>
      <div class="confirm-modal-actions">
        <button class="button confirm-modal-cancel">${escapeHtml(uiT('app.modalCancel'))}</button>
        <button class="button ${danger ? 'confirm-modal-danger' : 'confirm-modal-ok'}">${escapeHtml(uiT('app.modalOk'))}</button>
      </div>
    </div>`;
    document.body.appendChild(overlay);
    const panel = overlay.querySelector('.modal-panel');
    panel?.setAttribute('role', 'dialog');
    panel?.setAttribute('aria-modal', 'true');
    panel?.setAttribute('aria-labelledby', 'confirm-modal-title');
    panel?.setAttribute('aria-describedby', 'confirm-modal-desc');

    let resolved = false;
    function keyHandler(e) {
      if (activeModalClose !== cancelClose) return;
      if (e.key === 'Escape') {
        close(false);
        return;
      }
      if (e.key !== 'Tab') return;
      const focusables = listFocusableNodes(panel);
      if (!focusables.length) {
        e.preventDefault();
        panel?.focus();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
    const close = (val) => {
      if (resolved) return;
      resolved = true;
      if (activeModalClose === cancelClose) activeModalClose = parentClose;
      if (parentOverlay) parentOverlay.inert = false;
      overlay.remove();
      document.removeEventListener('keydown', keyHandler, true);
      if (previousFocus && previousFocus.isConnected) previousFocus.focus();
      resolve(val);
    };
    const cancelClose = () => close(false);
    activeModalClose = cancelClose;
    overlay.querySelector('.confirm-modal-cancel').addEventListener('click', () => close(false));
    overlay.querySelector('.confirm-modal-ok, .confirm-modal-danger')?.addEventListener('click', () => close(true));
    overlay.querySelector('.modal-close').addEventListener('click', () => close(false));
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(false); });
    document.addEventListener('keydown', keyHandler, true);
    const focusables = listFocusableNodes(panel);
    if (focusables.length) {
      focusables[0].focus();
    } else {
      panel?.setAttribute('tabindex', '-1');
      panel?.focus();
    }
  });
}

async function openAddToShelfPicker(bookIds, { series = '' } = {}) {
  const ids = [...new Set(bookIds.map(String).filter(Boolean))];
  if (!ids.length && !series) return;
  // Declared before the first use: reading it earlier threw a ReferenceError and the picker never opened.
  const isMulti = Boolean(series) || ids.length > 1;

  try {
    let shelves;
    if (!isMulti) {
      const res = await fetch(`/api/book-shelves/${ids[0]}`, { credentials: 'same-origin' });
      if (!res.ok) {
        showToast(uiT('app.shelvesLoadFail'), 'error');
        return;
      }
      shelves = await res.json();
    } else {
      const res = await fetch('/api/shelves', { credentials: 'same-origin' });
      if (!res.ok) {
        showToast(uiT('app.shelvesLoadFail'), 'error');
        return;
      }
      const raw = await res.json();
      shelves = Array.isArray(raw) ? raw.map((s) => ({ id: s.id, name: s.name, hasBook: false })) : [];
    }

    const initialShelfState = new Map(shelves.map((s) => [String(s.id), Boolean(s.hasBook)]));
    const hint = series
      ? `<p class="modal-shelf-hint muted">${escapeHtml(uiT('series.shelfHint'))}</p>`
      : isMulti
      ? `<p class="modal-shelf-hint muted">${uiTp('app.shelfModalMultiHint', { n: ids.length })}</p>`
      : `<p class="modal-shelf-hint muted">${escapeHtml(uiT('app.shelfModalHint'))}</p>`;

    const { overlay, close, forceClose } = openModal(
      `
          <div class="modal-header">
            <span>${escapeHtml(uiT('app.shelfModalTitle'))}</span>
            <button type="button" class="modal-close">&times;</button>
          </div>
          ${hint}
          <div class="modal-list">
            ${shelves.length ? shelves.map((s) => `
              <label class="modal-list-item">
                <div class="modal-list-item-content">
                  <input type="checkbox" id="shelf-toggle-${safeDomIdPart(s.id)}" name="shelfToggle_${safeDomIdPart(s.id)}" value="${escapeHtml(String(s.id))}" data-shelf-toggle="${s.id}" ${s.hasBook ? 'checked' : ''}>
                  <span>${escapeHtml(s.name)}</span>
                </div>
              </label>
            `).join('') : `<div class="modal-list-empty">${escapeHtml(uiT('app.shelfModalEmpty'))}</div>`}
          </div>
          <form class="modal-inline-form" data-shelf-create-inline>
            <input type="text" id="modal-new-shelf-name" name="newShelfName" placeholder="${escapeHtml(uiT('app.shelfNewPlaceholder'))}" autocomplete="off" required>
            <button type="submit">${escapeHtml(isMulti ? uiT('app.shelfCreateAndAddMulti') : uiT('app.shelfCreateAndAdd'))}</button>
          </form>
          <div class="modal-shelf-footer">
            <button type="button" class="button modal-shelf-cancel">${escapeHtml(uiT('app.modalCancel'))}</button>
            <button type="button" class="button modal-shelf-done">${escapeHtml(uiT('app.shelfModalDone'))}</button>
          </div>
        `,
      {
        beforeClose: async () => {
          const root = document.querySelector('.modal-overlay');
          if (!root) return true;
          const dirty = [...root.querySelectorAll('[data-shelf-toggle]')].some((cb) => {
            const id = String(cb.dataset.shelfToggle);
            return cb.checked !== (initialShelfState.get(id) ?? false);
          });
          if (!dirty) return true;
          return confirmAction(uiT('app.closeWithoutSave'), { stacked: true });
        }
      }
    );

    async function applyShelfPickerSelections() {
      if (isMulti) {
        const shelfIds = [...overlay.querySelectorAll('[data-shelf-toggle]:checked')].map((cb) => Number(cb.dataset.shelfToggle));
        if (!shelfIds.length) return true;
        try {
          const r = await fetch('/api/shelves/batch-add-books', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify(series ? { shelfIds, series } : { shelfIds, bookIds: ids })
          });
          if (await handleAuthRequired(r)) return false;
          if (!r.ok) {
            const d = await r.json().catch(() => ({}));
            showToast(d.error || uiT('app.saveFailed'), 'error');
            return false;
          }
          const data = await r.json().catch(() => ({}));
          showToast(typeof data.added === 'number' && data.added > 0 ? uiTp('app.addedCount', { n: data.added }) : uiT('app.noChanges'), 'success');
          return true;
        } catch {
          showToast(uiT('app.networkError'), 'error');
          return false;
        }
      }

      const bookId = ids[0];
      const ops = [];
      for (const cb of overlay.querySelectorAll('[data-shelf-toggle]')) {
        const shelfId = cb.dataset.shelfToggle;
        const want = cb.checked;
        const was = initialShelfState.get(String(shelfId)) ?? false;
        if (want === was) continue;
        if (want) {
          ops.push(
            fetch(`/api/shelves/${encodeURIComponent(shelfId)}/books`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              credentials: 'same-origin',
              body: JSON.stringify({ bookId })
            }).then(async (r) => {
              if (await handleAuthRequired(r)) return;
              if (!r.ok) throw new Error('save');
            })
          );
        } else {
          ops.push(
            fetch(`/api/shelves/${encodeURIComponent(shelfId)}/books/${encodeURIComponent(bookId)}`, { method: 'DELETE', credentials: 'same-origin' }).then(async (r) => {
              if (await handleAuthRequired(r)) return;
              if (!r.ok) throw new Error('save');
            })
          );
        }
      }
      if (!ops.length) return true;
      try {
        await Promise.all(ops);
        showToast(uiT('app.shelvesUpdated'), 'success');
        return true;
      } catch {
        showToast(uiT('app.saveFailed'), 'error');
        return false;
      }
    }

    overlay.querySelector('.modal-shelf-done').addEventListener('click', async () => {
      const ok = await applyShelfPickerSelections();
      if (ok) forceClose();
    });

    overlay.querySelector('.modal-shelf-cancel').addEventListener('click', () => {
      void close();
    });

    overlay.querySelector('[data-shelf-create-inline]').addEventListener('submit', async (e) => {
      e.preventDefault();
      const input = e.target.querySelector('input');
      const name = (input?.value || '').trim();
      if (!name) return;
      const doneBtn = overlay.querySelector('.modal-shelf-done');
      const subBtn = e.target.querySelector('button[type="submit"]');
      doneBtn.disabled = true;
      subBtn.disabled = true;
      try {
        if (!(await applyShelfPickerSelections())) {
          doneBtn.disabled = false;
          subBtn.disabled = false;
          return;
        }
        const createRes = await fetch('/api/shelves', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ name })
        });
        if (!createRes.ok) {
          const d = await createRes.json().catch(() => ({}));
          showToast(d.error || uiT('app.errorShort'), 'error');
          doneBtn.disabled = false;
          subBtn.disabled = false;
          return;
        }
        const data = await createRes.json();
        const addRes = isMulti
          ? await fetch('/api/shelves/batch-add-books', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              credentials: 'same-origin',
              body: JSON.stringify(series ? { shelfIds: [data.id], series } : { shelfIds: [data.id], bookIds: ids })
            })
          : await fetch(`/api/shelves/${data.id}/books`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              credentials: 'same-origin',
              body: JSON.stringify({ bookId: ids[0] })
            });
        if (!addRes.ok) {
          showToast(isMulti ? uiT('app.shelfCreatedAddBooksFail') : uiT('app.shelfCreatedAddBookFail'), 'error');
          forceClose();
          return;
        }
        if (isMulti) {
          const ad = await addRes.json().catch(() => ({}));
          showToast(uiTp('app.shelfAddedBooks', { name, n: ad.added ?? 0 }), 'success');
        } else {
          showToast(uiTp('app.shelfAddedBook', { name }), 'success');
        }
        forceClose();
      } catch {
        showToast(uiT('app.networkError'), 'error');
        doneBtn.disabled = false;
        subBtn.disabled = false;
      }
    });
  } catch {
    showToast(uiT('app.networkError'), 'error');
  }
}

function attachAddToShelfButtons() {
  for (const btn of document.querySelectorAll('[data-add-to-shelf]')) {
    btn.addEventListener('click', async () => {
      const bookId = typeof resolveBookIdFromElement === 'function' ? resolveBookIdFromElement(btn) : (btn.dataset.addToShelf ? decodeURIComponent(btn.dataset.addToShelf).replace(/\uFFFD/g, '\0') : null);
      if (!bookId) return;
      await openAddToShelfPicker([bookId]);
    });
  }
  for (const btn of document.querySelectorAll('[data-add-series-to-shelf]')) {
    btn.addEventListener('click', () => openAddToShelfPicker([], { series: btn.dataset.addSeriesToShelf }));
  }
}

const EREADER_FORMAT_KEY = 'ereader-format';

function readLastEreaderFormat() {
  try { return localStorage.getItem(EREADER_FORMAT_KEY) || ''; } catch { return ''; }
}

function rememberEreaderFormat(format) {
  try { localStorage.setItem(EREADER_FORMAT_KEY, String(format || '')); } catch { /* private mode */ }
}

function markEreaderSent(ids) {
  const sent = new Set(ids);
  for (const card of document.querySelectorAll('.card, .author-flibusta-book')) {
    if (!sent.has(resolveBookIdFromElement(card)) || card.querySelector('.ereader-sent')) continue;
    const label = document.createElement('span');
    label.className = 'ereader-sent';
    label.textContent = '✓ ' + uiT('yearReview.sent');
    card.querySelector('.meta h3, .author-flibusta-title')?.after(label);
  }
}

function attachSendToEreader() {
  if (attachSendToEreader._bound) return;
  attachSendToEreader._bound = true;

  document.addEventListener('click', async (e) => {
    const btn = e.target instanceof Element ? e.target.closest('[data-send-to-ereader]') : null;
    if (!btn) return;
    // Batch format buttons use a different handler.
    if (btn.hasAttribute('data-batch-email-format')) return;
    const sendMenu = btn.closest('details.download-menu');
    if (sendMenu) sendMenu.open = false;

    const bookId = typeof resolveBookIdFromElement === 'function'
      ? resolveBookIdFromElement(btn)
      : (btn.dataset.sendToEreader ? decodeURIComponent(btn.dataset.sendToEreader).replace(/\uFFFD/g, '\0') : null);
    if (!bookId) return;

    try {
      const emailRes = await fetch('/api/ereader-email', { credentials: 'same-origin' });
      if (!emailRes.ok) throw new Error('HTTP ' + emailRes.status);
      const emailData = await emailRes.json();
      const ereaderEmail = emailData.email || '';

      if (!ereaderEmail) {
        openModal(`
          <div class="modal-header">
            <span>${escapeHtml(uiT('app.emailSendTitle'))}</span>
            <button type="button" class="modal-close">&times;</button>
          </div>
          <div class="modal-form">
            <p>${escapeHtml(uiT('app.emailNotConfigured'))}</p>
            <p style="margin-top:8px;"><a href="/profile#settings" style="color:var(--accent);">${escapeHtml(uiT('app.emailProfileHint'))}</a>${escapeHtml(uiT('app.emailProfileHintSuffix'))}</p>
          </div>
        `);
        return;
      }

      const { overlay, forceClose } = openModal(`
        <div class="modal-header">
          <span>${escapeHtml(uiT('app.emailSendTitle'))}</span>
          <button type="button" class="modal-close">&times;</button>
        </div>
        <form class="modal-form" data-ereader-form>
          <div>
            <div class="modal-form-hint" style="margin-bottom:8px;">${escapeHtml(uiT('app.emailSendTo'))} <strong>${escapeHtml(ereaderEmail)}</strong></div>
          </div>
          <div>
            <label>${escapeHtml(uiT('app.emailBookFormat'))}</label>
            <select name="format">
              <option value="epub2">EPUB</option>
              <option value="epub3">EPUB3</option>
              <option value="kepub">KEPUB (Kobo)</option>
              <option value="kfx">KFX (Kindle)</option>
              <option value="azw8">AZW8 (Kindle)</option>
              <option value="azw3">AZW3</option>
              <option value="fb2">FB2</option>
              <option value="fb2zip">FB2.ZIP</option>
            </select>
          </div>
          <button type="submit" class="modal-form-submit">${escapeHtml(uiT('app.emailSendBtn'))}</button>
        </form>
      `);

      const formatSelect = overlay.querySelector('select[name="format"]');
      const lastFormat = readLastEreaderFormat();
      if (lastFormat && [...formatSelect.options].some((o) => o.value === lastFormat)) {
        formatSelect.value = lastFormat;
      }

      overlay.querySelector('[data-ereader-form]').addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const format = formatSelect.value;
        rememberEreaderFormat(format);
        const submitBtn = overlay.querySelector('.modal-form-submit');
        submitBtn.disabled = true;
        submitBtn.textContent = uiT('app.emailSending');
        try {
          const res = await fetch(apiSendToEreaderPath(bookId), { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify({ format }) });
          const data = await res.json();
          if (res.ok) {
            markEreaderSent([bookId]);
            showToast(data.message || uiT('app.emailSent'), 'success');
            forceClose();
          } else {
            showToast(data.error || uiT('app.emailSendError'), 'error');
            submitBtn.disabled = false;
            submitBtn.textContent = uiT('app.emailSendBtn');
          }
        } catch {
          showToast(uiT('app.networkError'), 'error');
          submitBtn.disabled = false;
          submitBtn.textContent = uiT('app.emailSendBtn');
        }
      });
    } catch { showToast(uiT('app.networkError'), 'error'); }
  });
}

function attachSendToTelegram() {
  if (attachSendToTelegram._bound) return;
  attachSendToTelegram._bound = true;

  document.addEventListener('click', async (e) => {
    const btn = e.target instanceof Element ? e.target.closest('[data-send-to-telegram]') : null;
    if (!btn || btn.disabled) return;
    const sendMenu = btn.closest('details.download-menu');
    if (sendMenu) sendMenu.open = false;
    const bookId = typeof resolveBookIdFromElement === 'function'
      ? resolveBookIdFromElement(btn)
      : (btn.dataset.sendToTelegram ? decodeURIComponent(btn.dataset.sendToTelegram).replace(/\uFFFD/g, '\0') : null);
    if (!bookId) return;

    const origHtml = btn.innerHTML;
    btn.disabled = true;
    btn.textContent = uiT('telegram.sending');
    try {
      const res = await fetch(apiSendToTelegramPath(bookId), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({})
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok) {
        showToast(data.message || uiT('telegram.sentOk'), 'success');
      } else if (data.code === 'TELEGRAM_NOT_LINKED') {
        openModal(`
          <div class="modal-header">
            <span>${escapeHtml(uiT('telegram.sendToTelegram'))}</span>
            <button type="button" class="modal-close">&times;</button>
          </div>
          <div class="modal-form">
            <p>${escapeHtml(uiT('telegram.linkPrompt'))}</p>
            <p style="margin-top:8px;"><a href="${escapeHtml(data.linkUrl || '/profile#settings')}" style="color:var(--accent);">${escapeHtml(uiT('telegram.linkBtn'))}</a></p>
          </div>
        `);
      } else {
        showToast(data.error || uiT('telegram.sendFailed'), 'error');
      }
    } catch {
      showToast(uiT('app.networkError'), 'error');
    } finally {
      btn.disabled = false;
      btn.innerHTML = origHtml;
    }
  });
}

/** Выбранные книги для меню «Отправить» панели выбора: { ctx, ids } или null. */
function collectBatchSendSelection(menu) {
  const fab = menu.closest('[data-batch-fab]');
  const scope = menu.closest('.batch-select-scope')
    || (fab?.dataset.batchScopeId
      ? document.querySelector(`.batch-select-scope[data-batch-scope-id="${fab.dataset.batchScopeId}"]`)
      : null);
  if (!scope) return null;

  let ctx;
  try {
    ctx = JSON.parse(menu.dataset.batchEreaderParams || '{}');
  } catch {
    return null;
  }

  const ids = [...scope.querySelectorAll('input.batch-select-cb')]
    .filter((c) => c.checked)
    .map((c) => (typeof resolveBatchBookIdFromElement === 'function' ? resolveBatchBookIdFromElement(c) : (c.getAttribute('data-batch-book-id') || c.closest('.card')?.dataset.bookId)))
    .filter(Boolean);
  return { ctx, ids };
}

function attachSendBatchToEreader() {
  if (attachSendBatchToEreader._bound) return;
  attachSendBatchToEreader._bound = true;

  document.addEventListener('toggle', (e) => {
    const menu = e.target;
    if (!(menu instanceof HTMLDetailsElement) || !menu.open || !menu.classList.contains('batch-email-menu')) return;
    const last = readLastEreaderFormat();
    for (const btn of menu.querySelectorAll('[data-batch-email-format]')) {
      btn.classList.toggle('is-last-used', btn.getAttribute('data-batch-email-format') === last);
    }
  }, true);

  document.addEventListener('click', async (e) => {
    const fmtBtn = e.target.closest('[data-batch-email-format]');
    if (!fmtBtn) return;
    const menu = fmtBtn.closest('details.batch-email-menu');
    if (!menu) return;

    const format = fmtBtn.getAttribute('data-batch-email-format') || 'epub2';
    e.preventDefault();

    const selection = collectBatchSendSelection(menu);
    if (!selection) return;
    const { ctx, ids } = selection;
    if (!ids.length) {
      showToast(uiT('app.batchSelectAtLeastOne'), 'error');
      return;
    }
    rememberEreaderFormat(format);
    const zipMax = getBatchZipMax();
    if (ids.length > zipMax) {
      showToast(uiTp('app.batchEmailMax', { n: zipMax }), 'error');
      return;
    }

    const body = { format, ids };
    if (ctx.shelf != null && Number(ctx.shelf) > 0) {
      body.shelf = Number(ctx.shelf);
    } else if (ctx.adhoc !== true) {
      body.facet = ctx.facet;
      body.value = ctx.value;
    }

    try {
      const emailRes = await fetch('/api/ereader-email', { credentials: 'same-origin' });
      if (!emailRes.ok) throw new Error('HTTP ' + emailRes.status);
      const emailData = await emailRes.json();
      const ereaderEmail = emailData.email || '';

      if (!ereaderEmail) {
        openModal(`
          <div class="modal-header">
            <span>${escapeHtml(uiT('email.toEreader'))}</span>
            <button type="button" class="modal-close">&times;</button>
          </div>
          <div class="modal-form">
            <p>${escapeHtml(uiT('app.emailNotConfigured'))}</p>
            <p style="margin-top:8px;"><a href="/profile#settings" style="color:var(--accent);">${escapeHtml(uiT('app.emailProfileHint'))}</a>${escapeHtml(uiT('app.emailProfileHintSuffix'))}</p>
          </div>
        `);
        return;
      }

      fmtBtn.disabled = true;
      showToast(uiT('app.emailBatchWait'), 'info');
      menu.removeAttribute('open');

      try {
        const res = await fetch('/api/send-to-ereader/batch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify(body)
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok) {
          markEreaderSent(data.sentIds || []);
          let msg = data.message || uiT('app.emailSent');
          if (data.partial && data.skipped > 0) {
            msg += ' ' + uiTp('app.emailPartialSkipped', { skipped: data.skipped, requested: data.requested });
          }
          showToast(msg, 'success');
        } else {
          showToast(data.error || uiT('app.emailSendError'), 'error');
        }
      } catch {
        showToast(uiT('app.networkError'), 'error');
      } finally {
        fmtBtn.disabled = false;
      }
    } catch {
      showToast(uiT('app.networkError'), 'error');
    }
  });
}

function attachSendBatchToTelegram() {
  if (attachSendBatchToTelegram._bound) return;
  attachSendBatchToTelegram._bound = true;

  document.addEventListener('click', async (e) => {
    const btn = e.target instanceof Element ? e.target.closest('[data-batch-send-telegram]') : null;
    if (!btn || btn.disabled) return;
    const menu = btn.closest('details.batch-email-menu');
    if (!menu) return;
    e.preventDefault();

    const selection = collectBatchSendSelection(menu);
    if (!selection) return;
    const { ids } = selection;
    if (!ids.length) {
      showToast(uiT('app.batchSelectAtLeastOne'), 'error');
      return;
    }
    const max = Number(btn.getAttribute('data-batch-send-telegram')) || 20;
    if (ids.length > max) {
      showToast(uiTp('telegram.batchMax', { n: max }), 'error');
      return;
    }

    btn.disabled = true;
    menu.removeAttribute('open');
    showToast(uiT('telegram.sending'), 'info');
    try {
      const res = await fetch('/api/send-to-telegram/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ ids })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok) {
        let msg = data.message || uiT('telegram.sentOk');
        if (data.partial && data.skipped > 0) {
          msg += ' ' + uiTp('telegram.batchSkipped', { skipped: data.skipped, requested: data.requested });
        }
        showToast(msg, 'success');
      } else if (data.code === 'TELEGRAM_NOT_LINKED') {
        openModal(`
          <div class="modal-header">
            <span>${escapeHtml(uiT('telegram.sendToTelegram'))}</span>
            <button type="button" class="modal-close">&times;</button>
          </div>
          <div class="modal-form">
            <p>${escapeHtml(uiT('telegram.linkPrompt'))}</p>
            <p style="margin-top:8px;"><a href="${escapeHtml(data.linkUrl || '/profile#settings')}" style="color:var(--accent);">${escapeHtml(uiT('telegram.linkBtn'))}</a></p>
          </div>
        `);
      } else {
        showToast(data.error || uiT('telegram.sendFailed'), 'error');
      }
    } catch {
      showToast(uiT('app.networkError'), 'error');
    } finally {
      btn.disabled = false;
    }
  });
}
