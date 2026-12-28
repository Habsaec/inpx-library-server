function attachAccountNavSelect() {
  document.querySelectorAll('[data-account-nav-select]').forEach((sel) => {
    if (sel.dataset.bound === '1') return;
    sel.dataset.bound = '1';
    sel.addEventListener('change', () => {
      const url = sel.value;
      if (!url) return;
      const cur = `${window.location.pathname}${window.location.search}`;
      if (url !== cur) window.location.assign(url);
    });
  });
}

function resolveBookIdFromRow(row) {
  if (!row) return '';
  if (typeof resolveBookIdFromElement === 'function') {
    const fromEl = resolveBookIdFromElement(row);
    if (fromEl) return fromEl;
  }
  return row.dataset.bookId || row.dataset.removeReading || '';
}

/** «Убрать» на странице «Читаю» (/library/continue): те же запросы и «Отменить», что в профиле. */
function attachReadingRemoveActions() {
  if (!document.querySelector('[data-reading-remove]')) return;
  const bumpHintTotal = (delta) => {
    const strong = document.querySelector('.list-context-hint strong');
    if (!strong) return;
    const n = parseInt(String(strong.textContent).replace(/\D/g, ''), 10);
    if (Number.isFinite(n)) strong.textContent = formatClientInt(Math.max(0, n + delta));
  };
  document.addEventListener('click', async (event) => {
    const btn = event.target.closest('[data-reading-remove]');
    if (!btn) return;
    event.preventDefault();
    const card = btn.closest('.card, .author-flibusta-book');
    const bookId = resolveBookIdFromElement(btn);
    if (!card || !bookId) {
      showToast(uiT('app.removeReadingFail'), 'error');
      return;
    }
    const title = (card.querySelector('.meta h3 a, .author-flibusta-title')?.textContent || '').trim();
    const msg = title ? uiTp('app.removeReadingConfirm', { title }) : uiT('app.removeReadingConfirmShort');
    if (!await confirmAction(msg, { danger: true })) return;

    const lastOpenedAt = btn.dataset.readingLastOpened || '';
    const openCount = Math.max(1, Number(btn.dataset.readingOpenCount) || 1);
    btn.disabled = true;
    try {
      const r = await fetch(apiReadingHistoryPath(bookId), { method: 'DELETE', credentials: 'same-origin' });
      if (await handleAuthRequired(r)) return;
      if (!r.ok) {
        btn.disabled = false;
        showToast(uiT('app.removeReadingFail'), 'error');
        return;
      }
    } catch {
      btn.disabled = false;
      showToast(uiT('app.networkError'), 'error');
      return;
    }
    card.style.display = 'none';
    bumpHintTotal(-1);
    const removeTimer = window.setTimeout(() => {
      if (card.style.display !== 'none') return;
      card.remove();
      // Last card of the page gone: reload to show the empty state / the previous page.
      if (!document.querySelector('[data-reading-remove]')) window.location.reload();
    }, 5500);
    showToast(uiT('app.removedFromReading'), 'success', {
      actionLabel: uiT('app.undo'),
      duration: 5000,
      onAction: () => {
        window.clearTimeout(removeTimer);
        void (async () => {
          try {
            const restore = await fetch(apiReadingHistoryPath(bookId), {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ lastOpenedAt, openCount })
            });
            if (await handleAuthRequired(restore)) return;
            if (!restore.ok) {
              showToast(uiT('app.restoreReadingFail'), 'error');
              return;
            }
            card.style.display = '';
            btn.disabled = false;
            bumpHintTotal(1);
          } catch {
            showToast(uiT('app.networkError'), 'error');
          }
        })();
      }
    });
  });
}

function attachProfileRemoveActions() {
  for (const btn of document.querySelectorAll('[data-remove-reading]')) {
    btn.addEventListener('click', async () => {
      const row = btn.closest('.profile-list-item');
      const bookId = resolveBookIdFromRow(row);
      if (!bookId) {
        showToast(uiT('app.removeReadingFail'), 'error');
        return;
      }
      const title = (row?.querySelector('a')?.textContent || '').trim();
      const msg = title ? uiTp('app.removeReadingConfirm', { title }) : uiT('app.removeReadingConfirmShort');
      if (!await confirmAction(msg, { danger: true })) return;

      const lastOpenedAt = row?.dataset.readingLastOpened || '';
      const openCount = Math.max(1, Number(row?.dataset.readingOpenCount) || 1);

      try {
        const r = await fetch(apiReadingHistoryPath(bookId), { method: 'DELETE', credentials: 'same-origin' });
        if (await handleAuthRequired(r)) return;
        if (!r.ok) {
          showToast(uiT('app.removeReadingFail'), 'error');
          return;
        }
        if (!row) return;
        row.style.display = 'none';
        bumpProfileReadingTotal(-1);
        const removeTimer = window.setTimeout(() => {
          if (row.style.display === 'none') row.remove();
        }, 5500);
        showToast(uiT('app.removedFromReading'), 'success', {
          actionLabel: uiT('app.undo'),
          duration: 5000,
          onAction: () => {
            window.clearTimeout(removeTimer);
            void (async () => {
              try {
                const restore = await fetch(apiReadingHistoryPath(bookId), {
                  method: 'POST',
                  credentials: 'same-origin',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ lastOpenedAt, openCount })
                });
                if (await handleAuthRequired(restore)) return;
                if (!restore.ok) {
                  showToast(uiT('app.restoreReadingFail'), 'error');
                  return;
                }
                row.style.display = '';
                bumpProfileReadingTotal(1);
              } catch {
                showToast(uiT('app.networkError'), 'error');
              }
            })();
          }
        });
      } catch {
        showToast(uiT('app.networkError'), 'error');
      }
    });
  }
  for (const btn of document.querySelectorAll('[data-remove-bookmark]')) {
    btn.addEventListener('click', async () => {
      const bmId = btn.dataset.removeBookmark;
      const row = btn.closest('.profile-list-item');
      const bookId = resolveBookIdFromElement(row);
      const position = row?.dataset.readerBmPosition ?? '';
      const bmTitle = row?.dataset.readerBmTitle ?? '';
      const link = row?.querySelector('a');
      const labelText = (link?.textContent || '').trim();
      const msg = labelText ? uiTp('app.deleteReaderBmConfirm', { label: labelText }) : uiT('app.deleteReaderBmConfirmShort');
      if (!await confirmAction(msg, { danger: true })) return;

      if (!bookId) {
        showToast(uiT('app.readerBmBookUnknown'), 'error');
        return;
      }

      try {
        const r = await fetch(`/api/reader-bookmarks/${encodeURIComponent(bmId)}`, { method: 'DELETE', credentials: 'same-origin' });
        if (await handleAuthRequired(r)) return;
        if (r.status === 404) {
          const error = await r.json().catch(() => null);
          if (error?.code === 'BOOKMARK_INVALID_ID') {
            window.location.reload();
            return;
          }
        }
        if (!r.ok) {
          showToast(uiT('app.readerBmDeleteFail'), 'error');
          return;
        }
        if (!row) return;
        row.style.display = 'none';
        bumpProfileReaderBmTotal(-1);
        const removeTimer = window.setTimeout(() => {
          if (row.style.display === 'none') row.remove();
        }, 5500);
        showToast(uiT('app.readerBmDeleted'), 'success', {
          actionLabel: uiT('app.undo'),
          duration: 5000,
          onAction: () => {
            window.clearTimeout(removeTimer);
            void (async () => {
              try {
                const restore = await fetch(`${apiBookPath(bookId, 'bookmarks')}`, {
                  method: 'POST',
                  credentials: 'same-origin',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ position, title: bmTitle })
                });
                if (await handleAuthRequired(restore)) return;
                if (!restore.ok) {
                  showToast(uiT('app.readerBmRestoreFail'), 'error');
                  return;
                }
                const payload = await restore.json();
                const newId = payload.id;
                if (newId != null) {
                  row.dataset.profileBookmark = String(newId);
                  btn.dataset.removeBookmark = String(newId);
                }
                row.style.display = '';
                bumpProfileReaderBmTotal(1);
              } catch {
                showToast(uiT('app.networkError'), 'error');
              }
            })();
          }
        });
      } catch {
        showToast(uiT('app.networkError'), 'error');
      }
    });
  }
}

function copyTextToClipboard(text) {
  if (navigator.clipboard?.writeText && window.isSecureContext) {
    return navigator.clipboard.writeText(text);
  }
  return new Promise((resolve, reject) => {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.cssText = 'position:fixed;top:-1000px;opacity:0';
    document.body.appendChild(area);
    area.select();
    try {
      if (document.execCommand('copy')) resolve();
      else reject(new Error('copy failed'));
    } catch (error) {
      reject(error);
    } finally {
      area.remove();
    }
  });
}

function attachNotesPage() {
  const page = document.querySelector('[data-notes-page]');
  if (!page) return;
  const toolbar = page.querySelector('[data-notes-toolbar]');
  const selectAll = page.querySelector('[data-notes-select-all]');
  const selectedLabel = page.querySelector('[data-notes-selected]');
  const bulkMenu = page.querySelector('[data-notes-bulk]');
  const bulkDelete = page.querySelector('[data-notes-bulk-delete]');
  const cards = () => [...page.querySelectorAll('.note-card')];
  const selectedCards = () => cards().filter((card) => card.querySelector('[data-note-select]')?.checked);
  const selectedIds = () => selectedCards().map((card) => Number(card.dataset.noteId));

  function jsonHeaders() {
    const csrfMeta = document.querySelector('meta[name="csrf-token"]');
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
    if (csrfMeta) headers['x-csrf-token'] = csrfMeta.content;
    return headers;
  }

  async function request(url, method, body) {
    const response = await fetch(url, {
      method, credentials: 'same-origin', headers: jsonHeaders(), body: body ? JSON.stringify(body) : undefined
    });
    if (await handleAuthRequired(response)) return null;
    const data = await response.json().catch(() => null);
    return { ok: response.ok && data?.ok !== false, data };
  }

  function syncSelection() {
    const all = cards();
    const count = selectedIds().length;
    for (const card of all) card.classList.toggle('is-selected', Boolean(card.querySelector('[data-note-select]')?.checked));
    if (selectAll) {
      selectAll.checked = all.length > 0 && count === all.length;
      selectAll.indeterminate = count > 0 && count < all.length;
    }
    if (selectedLabel) {
      selectedLabel.hidden = !count;
      selectedLabel.textContent = count ? uiTp('notes.select.count', { count }) : '';
    }
    if (bulkMenu) bulkMenu.hidden = !count;
    if (bulkDelete) bulkDelete.hidden = !count;
  }

  function removeCards(list) {
    for (const card of list) {
      const group = card.closest('.notes-group');
      card.remove();
      if (group && !group.querySelector('.note-card')) group.remove();
    }
    if (!cards().length) {
      window.location.reload();
      return;
    }
    syncSelection();
  }

  function applyCardColor(card, color) {
    card.className = card.className.replace(/\bnote-card-\w+/, `note-card-${color}`);
    card.dataset.noteColor = color;
    const swatch = card.querySelector('.note-meta-color .notes-swatch');
    if (swatch) swatch.className = `notes-swatch notes-swatch-${color}`;
    const label = card.querySelector('[data-note-color-label]');
    if (label) label.textContent = uiT(`notes.color.${color}`);
    const radio = card.querySelector(`.note-edit input[value="${color}"]`);
    if (radio) radio.checked = true;
  }

  function noteCopyText(card) {
    const quote = card.querySelector('.note-quote')?.textContent.trim() || '';
    const note = card.querySelector('.note-comment')?.textContent.trim() || '';
    const book = card.dataset.noteBook || '';
    return [quote && `\u00ab${quote}\u00bb`, note, book && `\u2014 ${book}`].filter(Boolean).join('\n\n');
  }

  function closeMenu(el) {
    el.closest('details')?.removeAttribute('open');
  }

  for (const select of page.querySelectorAll('[data-notes-autosubmit]')) {
    select.addEventListener('change', () => select.form?.submit());
  }

  selectAll?.addEventListener('change', () => {
    for (const box of page.querySelectorAll('[data-note-select]')) box.checked = selectAll.checked;
    syncSelection();
  });
  page.addEventListener('change', (event) => {
    if (event.target instanceof Element && event.target.matches('[data-note-select]')) syncSelection();
  });

  page.addEventListener('submit', async (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || !form.classList.contains('note-edit')) return;
    event.preventDefault();
    const card = form.closest('.note-card');
    const note = form.elements.note.value;
    const color = form.querySelector('input[type="radio"]:checked')?.value || card.dataset.noteColor;
    try {
      const result = await request(card.dataset.noteUrl, 'PATCH', { note, color });
      if (!result) return;
      if (!result.ok) {
        showToast(result.data?.error || uiT('notes.saveFail'), 'error');
        return;
      }
      const comment = card.querySelector('.note-comment');
      comment.textContent = note.trim();
      comment.hidden = !note.trim();
      applyCardColor(card, color);
      form.hidden = true;
      showToast(uiT('notes.saved'), 'success');
    } catch {
      showToast(uiT('app.networkError'), 'error');
    }
  });

  page.addEventListener('click', async (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const card = target.closest('.note-card');

    if (card && target.closest('[data-note-copy]')) {
      try {
        await copyTextToClipboard(noteCopyText(card));
        showToast(uiT('notes.copied'), 'success');
      } catch {
        showToast(uiT('notes.copyFail'), 'error');
      }
      return;
    }
    if (card && target.closest('[data-note-edit]')) {
      const form = card.querySelector('.note-edit');
      form.hidden = !form.hidden;
      if (!form.hidden) form.elements.note.focus();
      return;
    }
    if (card && target.closest('[data-note-edit-cancel]')) {
      const form = card.querySelector('.note-edit');
      form.elements.note.value = card.querySelector('.note-comment')?.textContent || '';
      const radio = form.querySelector(`input[value="${card.dataset.noteColor}"]`);
      if (radio) radio.checked = true;
      form.hidden = true;
      return;
    }
    if (card && target.closest('[data-note-delete]')) {
      if (!await confirmAction(uiT('notes.deleteConfirm'), { danger: true })) return;
      try {
        const result = await request(card.dataset.noteUrl, 'DELETE');
        if (!result) return;
        if (!result.ok) {
          showToast(uiT('app.annotationDeleteFail'), 'error');
          return;
        }
        showToast(uiT('notes.deleted'), 'success');
        removeCards([card]);
      } catch {
        showToast(uiT('app.networkError'), 'error');
      }
      return;
    }

    const exportBtn = target.closest('[data-notes-export]');
    if (exportBtn && toolbar) {
      closeMenu(exportBtn);
      const params = new URLSearchParams(toolbar.dataset.notesFilterQs || '');
      params.set('format', exportBtn.dataset.notesExport);
      const ids = selectedIds();
      if (ids.length) params.set('ids', ids.join(','));
      window.location.href = `/api/reader-notes/export?${params}`;
      return;
    }

    const sendBtn = target.closest('[data-notes-send]');
    if (sendBtn && toolbar) {
      closeMenu(sendBtn);
      const body = Object.fromEntries(new URLSearchParams(toolbar.dataset.notesFilterQs || ''));
      body.format = sendBtn.dataset.notesSend;
      const ids = selectedIds();
      if (ids.length) body.ids = ids;
      sendBtn.disabled = true;
      showToast(uiT('notes.send.sending'), 'info');
      try {
        const result = await request('/api/reader-notes/send', 'POST', body);
        if (!result) return;
        if (result.ok) showToast(result.data?.message || uiT('notes.send.sent'), 'success');
        else showToast(result.data?.error || uiT('notes.send.fail'), 'error');
      } catch {
        showToast(uiT('app.networkError'), 'error');
      } finally {
        sendBtn.disabled = false;
      }
      return;
    }

    const colorBtn = target.closest('[data-notes-bulk-color]');
    if (colorBtn) {
      closeMenu(colorBtn);
      const list = selectedCards();
      const color = colorBtn.dataset.notesBulkColor;
      if (!list.length) return;
      try {
        const result = await request('/api/reader-notes/bulk', 'POST', { action: 'color', color, ids: list.map((c) => Number(c.dataset.noteId)) });
        if (!result) return;
        if (!result.ok) {
          showToast(result.data?.error || uiT('notes.bulk.fail'), 'error');
          return;
        }
        for (const c of list) applyCardColor(c, color);
        showToast(uiTp('notes.bulk.recolored', { count: result.data?.updated ?? list.length }), 'success');
      } catch {
        showToast(uiT('app.networkError'), 'error');
      }
      return;
    }

    if (target.closest('[data-notes-bulk-delete]')) {
      const list = selectedCards();
      if (!list.length) return;
      if (!await confirmAction(uiTp('notes.bulk.confirmDelete', { count: list.length }), { danger: true })) return;
      try {
        const result = await request('/api/reader-notes/bulk', 'POST', { action: 'delete', ids: list.map((c) => Number(c.dataset.noteId)) });
        if (!result) return;
        if (!result.ok) {
          showToast(result.data?.error || uiT('notes.bulk.fail'), 'error');
          return;
        }
        showToast(uiTp('notes.bulk.deleted', { count: result.data?.deleted ?? list.length }), 'success');
        removeCards(list);
      } catch {
        showToast(uiT('app.networkError'), 'error');
      }
    }
  });
}
