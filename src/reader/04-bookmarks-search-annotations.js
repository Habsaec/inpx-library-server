  /* ===== Auto-mark as read when finished ===== */
  // Handled server-side in position save endpoint when progress >= 95%

  /* ===== Bookmarks ===== */
  async function loadBookmarks() {
    if (!READER_AUTH) { bookmarksData = []; return; }
    try { const d = await api('GET', '/bookmarks'); bookmarksData = Array.isArray(d) ? d : []; } catch { bookmarksData = []; }
  }

  function addBookmark() {
    if (!view?.lastLocation) return;
    const loc = view.lastLocation;
    const pos = loc.cfi || '';
    const title = fb2TocLabel(loc.tocItem?.label, loc.tocItem?.href) || rtp('readerJs.positionPct', { n: Math.round((loc.fraction ?? 0) * 100) });
    api('POST', '/bookmarks', { position: pos, title }).then(r => {
      if (r.ok) { toast(rt('readerJs.bookmarkAdded')); loadBookmarks().then(renderBmTab); }
      else { toast(rt('readerJs.saveFailed') || rt('app.loadFailed') || 'Error'); }
    }).catch((err) => {
      console.error(err);
      toast(err?.message || rt('readerJs.saveFailed') || 'Error');
    });
  }

  async function removeBookmark(id) {
    try {
      await api('DELETE', '/bookmarks/' + id);
    } catch (error) {
      if (error.status !== 404 || error.data?.code !== 'BOOKMARK_INVALID_ID') {
        console.error(error);
        toast(error?.message || rt('readerJs.deleteFailed') || 'Error');
        return;
      }
    }
    await loadBookmarks();
    renderBmTab();
  }

  function goToBookmark(bm) { if (!view || !bm.position) return; view.goTo(bm.position).catch(console.error); closePanel(); }

  function getSnapshot() {
    const rawChapter = (ftChapter?.textContent || toolbarChapter?.textContent || '').trim();
    // Пока книга грузится (или в ней нет TOC), в тулбаре стоит плейсхолдер шаблона — это не глава.
    const knownChapter = rawChapter && rawChapter !== initialToolbarChapter ? rawChapter : '';
    const ch = knownChapter || rt('readerJs.currentPos');
    return { chapter: ch, percent: Math.round(fractionToProgress(currentFraction)) };
  }

  /* Плейсхолдер «Загрузка…» в тулбаре убираем, когда книга открылась; если глава так и не
     определилась (книга без TOC), не оставляем его висеть ни в тулбаре, ни в «Сейчас читаете». */
  function finishReaderLoading() {
    toolbarChapter?.removeAttribute('aria-busy');
    if (window.__READER_SAMPLE) {
      const sampleLabel = '(' + rt('book.sampleSubtitle') + ')';
      if (toolbarChapter) toolbarChapter.textContent = sampleLabel;
      if (ftChapter) ftChapter.textContent = sampleLabel;
      return;
    }
    if (toolbarChapter && (toolbarChapter.textContent || '').trim() === initialToolbarChapter) {
      toolbarChapter.textContent = '';
    }
    if (ftChapter && (ftChapter.textContent || '').trim() === initialToolbarChapter) {
      ftChapter.textContent = '';
    }
  }

  function updateBmCard() {
    const c = $('bookmarks-content'); if (!c) return;
    const s = getSnapshot();
    const t = c.querySelector('.bm-current-title');
    const m = c.querySelector('.bm-current-meta');
    if (t) t.textContent = s.chapter;
    if (m) m.textContent = rtp('readerJs.pctOfBook', { n: s.percent });
  }

  function renderBmTab() {
    const c = $('bookmarks-content'); if (!c) return;
    const s = getSnapshot();
    let h = '<div class="bm-current-card"><div class="bm-current-kicker">' + esc(rt('readerJs.readingNow')) + '</div>' +
      '<div class="bm-current-title">' + esc(s.chapter) + '</div>' +
      '<div class="bm-current-meta">' + esc(rtp('readerJs.pctOfBook', { n: s.percent })) + '</div>' +
      '<button class="bm-primary-btn" id="bm-add-btn" type="button">' + esc(rt('readerJs.addBmBtn')) + '</button></div>';
    if (!bookmarksData.length) { h += '<div class="bm-empty">' + esc(rt('readerJs.noBookmarks')) + '</div>'; }
    else {
      const n = bookmarksData.length;
      h += '<div class="bm-section-title">' + esc(rtp('readerJs.savedBookmarks', { n, word: rPlural('bookmark', n) })) + '</div>';
      bookmarksData.forEach(bm => {
        h += '<div class="bm-item"><button class="bm-item-body" type="button" data-bm-go="' + bm.id + '">' +
          '<div class="bm-item-title">' + esc(bm.title || rt('readerJs.bookmarkFallback')) + '</div>' +
          '<div class="bm-item-date">' + esc(fmtDate(bm.createdAt)) + '</div></button>' +
          '<button class="bm-item-del" type="button" data-bm-del="' + bm.id + '" title="' + esc(rt('readerJs.delete')) + '" aria-label="' + esc(rt('readerJs.delete')) + '">&times;</button></div>';
      });
    }
    c.innerHTML = h;
    c.querySelectorAll('[data-bm-go]').forEach(el => el.addEventListener('click', () => { const bm = bookmarksData.find(b => b.id === Number(el.dataset.bmGo)); if (bm) goToBookmark(bm); }));
    c.querySelectorAll('[data-bm-del]').forEach(el => el.addEventListener('click', () => removeBookmark(Number(el.dataset.bmDel))));
    $('bm-add-btn')?.addEventListener('click', addBookmark);
  }

  /* ===== Book search (full-text) ===== */
  let searchClickBound = false;
  function ensureSearchClickDelegate(c) {
    if (searchClickBound || !c) return;
    searchClickBound = true;
    c.addEventListener('click', (e) => {
      const btn = e.target?.closest?.('[data-search-cfi]');
      if (!btn || !c.contains(btn)) return;
      const cfi = btn.dataset.searchCfi;
      if (view && cfi) view.goTo(cfi).catch(console.error);
      closePanel();
    });
  }

  function runBookSearch(query) {
    const c = $('search-content');
    if (!c) return;
    ensureSearchClickDelegate(c);
    const q = String(query || '').trim();
    if (!view?.book) return;
    if (q.length < 2) {
      try { view.clearSearch?.(); } catch { /* */ }
      c.innerHTML = '<div class="bm-empty">' + esc(q ? rt('readerJs.searchMinChars') : rt('readerJs.searchHint')) + '</div>';
      return;
    }
    const seq = ++searchSeq;
    c.innerHTML = '<div class="bm-empty">' + esc(rt('readerJs.searching')) + '</div>';
    (async () => {
      let total = 0;
      let titleEl = null;
      try {
        for await (const r of view.search({ query: q })) {
          if (seq !== searchSeq) return;
          if (r === 'done') break;
          if (r && r.subitems && r.subitems.length) {
            if (!titleEl) {
              c.innerHTML = '';
              titleEl = document.createElement('div');
              titleEl.className = 'bm-section-title';
              c.appendChild(titleEl);
            }
            total += r.subitems.length;
            titleEl.textContent = rtp('readerJs.searchResults', { n: total, word: rPlural('result', total) });
            appendSearchGroup(c, r);
          }
        }
      } catch (e) {
        console.error(e);
      }
      if (seq !== searchSeq) return;
      if (!total) {
        c.innerHTML = '<div class="bm-empty">' + esc(rt('readerJs.searchNoResults')) + '</div>';
      }
    })();
  }

  function renderExcerpt(ex) {
    if (!ex) return '';
    if (typeof ex === 'string') return esc(ex);
    return '<span class="search-ctx">' + esc(ex.pre || '') + '</span>' +
      '<mark>' + esc(ex.match || '') + '</mark>' +
      '<span class="search-ctx">' + esc(ex.post || '') + '</span>';
  }

  function appendSearchGroup(c, g) {
    let h = '';
    if (g.label) h += '<div class="search-group">' + esc(g.label) + '</div>';
    (g.subitems || []).forEach(it => {
      h += '<button class="search-item" type="button" data-search-cfi="' + esc(it.cfi) + '">' + renderExcerpt(it.excerpt) + '</button>';
    });
    c.insertAdjacentHTML('beforeend', h);
  }

  /* ===== Annotations (highlights & notes) ===== */
  const HL_FILL = {
    yellow: 'rgba(255,214,10,.45)',
    green: 'rgba(52,211,153,.45)',
    blue: 'rgba(96,165,250,.45)',
    pink: 'rgba(244,114,182,.5)'
  };
  function hlFill(color) { return HL_FILL[color] || HL_FILL.yellow; }
  let pendingNote = null;

  async function loadAnnotations() {
    if (!READER_AUTH) { annotationsData = []; return; }
    try { const d = await api('GET', '/annotations'); annotationsData = Array.isArray(d) ? d : []; } catch { annotationsData = []; }
  }

  function drawAnnotation(a) {
    if (!view || !a?.cfi) return;
    try { view.addAnnotation({ value: a.cfi, color: a.color }); } catch { /* */ }
  }
  function applyAllAnnotations() { annotationsData.forEach(drawAnnotation); }

  function hideSelMenu() {
    const m = $('reader-sel-menu');
    if (m) { m.classList.remove('is-open'); m.setAttribute('aria-hidden', 'true'); }
  }
  function rectToPage(rect, doc) {
    const win = doc?.defaultView;
    const iframe = win?.frameElement;
    if (!iframe || !rect) return { left: rect?.left || 0, top: rect?.top || 0, right: rect?.right || 0, bottom: rect?.bottom || 0, cx: (rect?.left || 0) + (rect?.width || 0) / 2 };
    const fr = iframe.getBoundingClientRect();
    return {
      left: fr.left + rect.left, top: fr.top + rect.top,
      right: fr.left + rect.right, bottom: fr.top + rect.bottom,
      cx: fr.left + rect.left + rect.width / 2
    };
  }
  function showSelMenuAt(pageRect, isExisting) {
    const m = $('reader-sel-menu');
    if (!m) return;
    const rem = m.querySelector('#rsm-remove');
    if (rem) rem.hidden = !isExisting;
    m.classList.add('is-open');
    m.setAttribute('aria-hidden', 'false');
    const mw = m.offsetWidth || 240;
    const mh = m.offsetHeight || 44;
    const host = readerBody?.getBoundingClientRect?.();
    const minX = (host?.left ?? 0) + 8;
    const maxX = (host?.right ?? innerWidth) - mw - 8;
    const minY = (host?.top ?? 0) + 8;
    const maxY = (host?.bottom ?? innerHeight) - mh - 8;
    let left = pageRect.cx - mw / 2;
    left = Math.max(minX, Math.min(maxX, left));
    let top = pageRect.top - mh - 10;
    if (top < minY) top = Math.min(maxY, pageRect.bottom + 10);
    m.style.left = left + 'px';
    m.style.top = top + 'px';
  }
  function maybeShowSelMenu(doc) {
    // Подсветка озвучки рисуется оверлеем, не Selection: выделение во время TTS — от пользователя
    // (в меню есть «Читать отсюда»).
    if (lookupDialog.open || panelOverlay.classList.contains('is-open') || isFootnoteOverlayOpen()) { hideSelMenu(); return; }
    const sel = doc.getSelection?.();
    if (!sel || sel.isCollapsed || !sel.rangeCount) {
      if (!activeSel?.existing) { hideSelMenu(); activeSel = null; }
      return;
    }
    const text = sel.toString().replace(/\s+/g, ' ').trim();
    if (!text) { hideSelMenu(); return; }
    const range = sel.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    if (!rect || (!rect.width && !rect.height)) { hideSelMenu(); return; }
    const index = docIndexMap.get(doc);
    if (index == null) { hideSelMenu(); return; }
    activeSel = { doc, index, range: range.cloneRange(), text, existing: null };
    showSelMenuAt(rectToPage(rect, doc), false);
  }
  function openSelMenuForExisting(a, range) {
    if (ttsChainActive) return;
    if (panelOverlay.classList.contains('is-open')) return;
    const doc = range?.startContainer?.ownerDocument || range?.commonAncestorContainer?.ownerDocument;
    activeSel = { doc, index: doc ? docIndexMap.get(doc) : null, range, text: a.text, existing: a };
    const rect = range?.getBoundingClientRect?.();
    if (rect) showSelMenuAt(rectToPage(rect, doc), true);
  }

  async function createHighlightFromSel(color) {
    if (!activeSel || !view) { hideSelMenu(); return; }
    if (activeSel.existing) { recolorAnnotation(activeSel.existing, color); return; }
    if (activeSel.index == null) { hideSelMenu(); return; }
    const cfi = view.getCFI(activeSel.index, activeSel.range);
    const text = activeSel.text;
    if (!cfi) { hideSelMenu(); return; }
    drawAnnotation({ cfi, color });
    hideSelMenu();
    try { view.deselect?.(); } catch { /* */ }
    try {
      const r = await api('POST', '/annotations', { cfi, text, color, note: '' });
      annotationsData.push({ id: r.id, cfi, text, color, note: '', createdAt: new Date().toISOString() });
      toast(rt('readerJs.highlightAdded'));
      if (activePanelTab === 'notes') renderNotesTab();
    } catch (e) {
      console.error(e);
      try { view.deleteAnnotation?.({ value: cfi }); } catch { /* */ }
      toast(e?.message || rt('readerJs.saveFailed') || 'Error');
    }
    activeSel = null;
  }
  async function recolorAnnotation(a, color) {
    const prevColor = a.color;
    a.color = color;
    drawAnnotation(a);
    hideSelMenu();
    activeSel = null;
    try {
      await api('PATCH', '/annotations/' + a.id, { color });
      if (activePanelTab === 'notes') renderNotesTab();
    } catch (e) {
      console.error(e);
      a.color = prevColor;
      drawAnnotation(a);
      toast(e?.message || rt('readerJs.saveFailed') || 'Error');
    }
  }
  async function copySelText() {
    const text = activeSel?.text || activeSel?.existing?.text || '';
    hideSelMenu();
    if (!text) return;
    try { await navigator.clipboard.writeText(text); toast(rt('readerJs.copied')); }
    catch { toast(rt('readerJs.copyFailed')); }
  }
  const lookupDialog = $('reader-lookup');
  const selectionLookup = createSelectionLookup({
    dialog: lookupDialog, t: rt, getLocale: rLocale,
    async lookupDictionary({ word, lang, target }, signal) {
      const params = new URLSearchParams({ word, lang, target });
      const response = await fetch('/api/reader-dictionary?' + params, { credentials: 'same-origin', signal });
      if (!response.ok) throw new Error('Dictionary unavailable');
      return response.json();
    },
  });
  function openSelectionLookup(mode) {
    if (!activeSel || !view) return;
    const selection = activeSel;
    hideSelMenu();
    activeSel = null;
    selection.doc?.getSelection()?.removeAllRanges();
    void selectionLookup.open(mode, selection, view);
  }
  async function removeActiveAnnotation() {
    const a = activeSel?.existing;
    hideSelMenu();
    activeSel = null;
    if (!a) return;
    try { view.deleteAnnotation?.({ value: a.cfi }); } catch { /* */ }
    const prevAnnotations = annotationsData;
    annotationsData = annotationsData.filter(x => x.id !== a.id);
    if (activePanelTab === 'notes') renderNotesTab();
    try {
      await api('DELETE', '/annotations/' + a.id);
      toast(rt('readerJs.annotationRemoved'));
    } catch (e) {
      console.error(e);
      annotationsData = prevAnnotations;
      drawAnnotation(a);
      if (activePanelTab === 'notes') renderNotesTab();
      toast(e?.message || rt('readerJs.deleteFailed') || 'Error');
    }
  }

  function openNoteEditor() {
    const ed = $('reader-note-editor');
    if (!ed || !activeSel) return;
    if (activeSel.existing) {
      pendingNote = { mode: 'existing', a: activeSel.existing };
      $('rne-quote').textContent = activeSel.existing.text || '';
      $('rne-text').value = activeSel.existing.note || '';
    } else {
      if (activeSel.index == null || !view) return;
      const cfi = view.getCFI(activeSel.index, activeSel.range);
      if (!cfi) return;
      pendingNote = { mode: 'new', cfi, text: activeSel.text, color: 'yellow' };
      $('rne-quote').textContent = activeSel.text || '';
      $('rne-text').value = '';
    }
    hideSelMenu();
    ed.classList.add('is-open');
    ed.setAttribute('aria-hidden', 'false');
    setTimeout(() => { try { $('rne-text').focus(); } catch { /* */ } }, 60);
  }
  function closeNoteEditor() {
    const ed = $('reader-note-editor');
    ed?.classList.remove('is-open');
    ed?.setAttribute('aria-hidden', 'true');
    pendingNote = null;
  }
  async function saveNoteEditor() {
    if (!pendingNote) { closeNoteEditor(); return; }
    const note = ($('rne-text')?.value || '').trim();
    if (pendingNote.mode === 'new') {
      const { cfi, text, color } = pendingNote;
      drawAnnotation({ cfi, color });
      try { view.deselect?.(); } catch { /* */ }
      try {
        const r = await api('POST', '/annotations', { cfi, text, color, note });
        annotationsData.push({ id: r.id, cfi, text, color, note, createdAt: new Date().toISOString() });
        toast(rt('readerJs.noteSaved'));
      } catch (e) {
        console.error(e);
        try { view.deleteAnnotation?.({ value: cfi }); } catch { /* */ }
        toast(e?.message || rt('readerJs.saveFailed') || 'Error');
        return;
      }
    } else {
      const a = pendingNote.a;
      const prevNote = a.note;
      a.note = note;
      try {
        await api('PATCH', '/annotations/' + a.id, { note });
        toast(rt('readerJs.noteSaved'));
      } catch (e) {
        console.error(e);
        a.note = prevNote;
        toast(e?.message || rt('readerJs.saveFailed') || 'Error');
        return;
      }
    }
    activeSel = null;
    closeNoteEditor();
    if (activePanelTab === 'notes') renderNotesTab();
  }

  function renderNotesTab() {
    const c = $('notes-content');
    if (!c) return;
    if (!annotationsData.length) {
      c.innerHTML = '<div class="bm-empty">' + esc(rt('readerJs.noNotes')) + '<div class="bm-empty-hint">' + esc(rt('readerJs.notesHint')) + '</div></div>';
      return;
    }
    const n = annotationsData.length;
    let h = '<div class="bm-section-title">' + esc(rtp('readerJs.savedNotes', { n, word: rPlural('note', n) })) + '</div>';
    annotationsData.forEach(a => {
      h += '<div class="note-item note-color-' + esc(a.color) + '">' +
        '<button class="note-item-body" type="button" data-note-go="' + a.id + '">' +
        '<div class="note-quote">' + esc(a.text || '') + '</div>' +
        (a.note ? '<div class="note-text">' + esc(a.note) + '</div>' : '') +
        '<div class="bm-item-date">' + esc(fmtDate(a.createdAt)) + '</div></button>' +
        '<button class="bm-item-del" type="button" data-note-del="' + a.id + '" title="' + esc(rt('readerJs.delete')) + '" aria-label="' + esc(rt('readerJs.delete')) + '">&times;</button></div>';
    });
    c.innerHTML = h;
    c.querySelectorAll('[data-note-go]').forEach(el => el.addEventListener('click', () => {
      const a = annotationsData.find(x => x.id === Number(el.dataset.noteGo));
      if (a && view) { view.goTo(a.cfi).catch(console.error); closePanel(); }
    }));
    c.querySelectorAll('[data-note-del]').forEach(el => el.addEventListener('click', () => removeAnnotationById(Number(el.dataset.noteDel))));
  }
  async function removeAnnotationById(id) {
    const a = annotationsData.find(x => x.id === id);
    if (!a) return;
    try { view.deleteAnnotation?.({ value: a.cfi }); } catch { /* */ }
    annotationsData = annotationsData.filter(x => x.id !== id);
    renderNotesTab();
    try { await api('DELETE', '/annotations/' + id); } catch (e) { console.error(e); }
  }

  function initAnnotations() {
    const m = $('reader-sel-menu');
    m?.querySelectorAll('.rsm-color').forEach(b => b.addEventListener('click', () => createHighlightFromSel(b.dataset.color)));
    $('rsm-note')?.addEventListener('click', openNoteEditor);
    $('rsm-copy')?.addEventListener('click', copySelText);
    $('rsm-mentions')?.addEventListener('click', () => openSelectionLookup('mentions'));
    $('rsm-dict')?.addEventListener('click', () => openSelectionLookup('dictionary'));
    $('rsm-remove')?.addEventListener('click', removeActiveAnnotation);
    $('rne-cancel')?.addEventListener('click', closeNoteEditor);
    $('rne-save')?.addEventListener('click', saveNoteEditor);
    $('reader-note-editor')?.addEventListener('click', e => { if (e.target?.id === 'reader-note-editor') closeNoteEditor(); });
    document.addEventListener('pointerdown', e => {
      const sm = $('reader-sel-menu');
      if (sm && sm.classList.contains('is-open') && !sm.contains(e.target)) { hideSelMenu(); if (!activeSel?.existing) activeSel = null; }
    }, true);
  }

  function wireViewAnnotations() {
    if (!view) return;
    view.addEventListener('draw-annotation', ({ detail }) => {
      const color = detail?.annotation?.color;
      if (color === 'underline') detail.draw(Overlayer.underline, { color: '#f43f5e' });
      else detail.draw(Overlayer.highlight, { color: hlFill(color) });
    });
    view.addEventListener('show-annotation', ({ detail }) => {
      const a = annotationsData.find(x => x.cfi === detail.value);
      if (a) openSelMenuForExisting(a, detail.range);
    });
    view.addEventListener('create-overlay', () => applyAllAnnotations());
  }

  function wireSelection(doc) {
    let selTimer = null;
    doc.addEventListener('selectionchange', () => {
      clearTimeout(selTimer);
      selTimer = setTimeout(() => maybeShowSelMenu(doc), 250);
    });
  }
