  /* ===== Progress ===== */
  let currentTocHref = '';
  let currentFraction = 0;
  let fb2FlatToc = [];

  /* FB2 <title> может состоять из нескольких <p> (автор + название, «Глава N» + заголовок):
     общий конвертер (public/foliate/fb2.js) склеивает их textContent без разделителя —
     «Глава 1В Альвидре все спокойно», «Сергей ПлотниковЧумной доктор». Разделяем по границам
     «цифра→заглавная» и «строчная→заглавная»; только для FB2-пунктов с якорем (#), которые
     строятся именно из таких многоабзацных title. */
  function fb2TocLabel(label, href) {
    const text = String(label || '').trim();
    if (!text || !isFb2Active() || !String(href || '').includes('#')) return text;
    return text
      .replace(/(\d)([A-ZА-ЯЁ])/g, '$1 \u2014 $2')
      .replace(/([a-zа-яё])([A-ZА-ЯЁ])/g, '$1 \u2014 $2');
  }

  function flattenTocForSeek(toc, out = []) {
    for (const item of toc ?? []) {
      if (item?.href != null && item.href !== '') out.push({ ...item, label: fb2TocLabel(item.label, item.href) });
      if (item?.subitems?.length) flattenTocForSeek(item.subitems, out);
    }
    return out;
  }

  /** Flat TOC для подписи главы в диалоге: [{ href, label, startFraction }] в порядке чтения.
   *  startFraction — доля по объёму текста (как Foliate считает fraction), чтобы глава
   *  в диалоге была согласована с процентом. */
  function flatTocForPrompt() {
    const sections = view?.book?.sections || [];
    const sizes = sections.map((s) => (s?.linear === 'no' ? 0 : Math.max(0, Number(s?.size) || 0)));
    const total = sizes.reduce((a, b) => a + b, 0) || 1;
    const cumStart = [];
    let run = 0;
    for (let i = 0; i < sizes.length; i++) { cumStart[i] = run / total; run += sizes[i]; }
    const innerCount = {};
    for (const t of fb2FlatToc) {
      const [sStr, kStr] = String(t.href).split('#');
      if (kStr != null) { const s = Number(sStr); innerCount[s] = (innerCount[s] || 0) + 1; }
    }
    /* One pass per section instead of one Range.toString() per TOC entry. On a 2500-section book
       the old shape spent ~40 s here, ~22 s building those strings and ~66 s in GC before the
       first page was drawn: every entry serialized the whole text before its marker, so the cost
       was quadratic in the book size.
       The offsets must stay identical to `String(range.toString()).replace(/[\t\n\f\r ]+/g, ' ')
       .trim().length`, hence the incremental whitespace collapse: a run counts as one space, a
       leading or trailing run counts as none. */
    const sectionOffsets = new Map();
    const isFb2Space = (c) => c === ' ' || c === '\t' || c === '\n' || c === '\f' || c === '\r';
    const offsetsForSection = (sectionIndex) => {
      const cached = sectionOffsets.get(sectionIndex);
      if (cached) return cached;
      const found = new Map();
      sectionOffsets.set(sectionIndex, found);
      try {
        const doc = sections[sectionIndex]?.createDocument?.();
        if (!doc || !doc.body) return found;
        const walker = doc.createTreeWalker(doc.body, 1 /* SHOW_ELEMENT */ | 4 /* SHOW_TEXT */);
        let out = '';
        let pendingSpace = false;
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (node.nodeType === 1) {
            const raw = node.getAttribute?.('data-foliate-id');
            if (raw != null) {
              const id = Number(raw);
              if (!found.has(id)) found.set(id, out.length);
            }
            continue;
          }
          if (node.nodeType !== 3) continue;
          const data = String(node.data || '');
          for (let i = 0; i < data.length;) {
            if (isFb2Space(data[i])) {
              if (out.length) pendingSpace = true;
              i++;
              continue;
            }
            let j = i;
            while (j < data.length && !isFb2Space(data[j])) j++;
            if (pendingSpace) { out += ' '; pendingSpace = false; }
            out += data.slice(i, j);
            i = j;
          }
        }
      } catch { /* a section that cannot be parsed has no offsets */ }
      return found;
    };
    const textOffsetFor = (sectionIndex, fragmentIndex) => {
      if (fragmentIndex == null) return 0;
      return offsetsForSection(sectionIndex).get(Number(fragmentIndex)) ?? null;
    };
    return fb2FlatToc.map((t) => {
      const [sStr, kStr] = String(t.href).split('#');
      const s = Number(sStr);
      const k = kStr != null ? Number(kStr) : null;
      let startFraction = Number.isFinite(cumStart[s]) ? cumStart[s] : null;
      if (startFraction != null && k != null) {
        const secFrac = (sizes[s] || 0) / total;
        const n = innerCount[s] || 1;
        startFraction = cumStart[s] + secFrac * (Math.max(0, k) / n);
      }
      return {
        href: t.href,
        label: String(t.label || '').trim(),
        startFraction,
        sectionIndex: Number.isFinite(s) ? s : null,
        textOffset: Number.isFinite(s) ? textOffsetFor(s, k) : null,
        sectionStartFraction: Number.isFinite(cumStart[s]) ? cumStart[s] : null,
        sectionFraction: Number.isFinite(sizes[s]) ? sizes[s] / total : null,
        sectionTextLength: Number.isFinite(sizes[s]) ? sizes[s] : null,
      };
    });
  }

  function isFb2Active() {
    // Формат книги известен серверу (__READER_BOOK_EXT) — доверяем расширению.
    // Раньше приоритет был у view.book.isFB2; если foliate его не выставлял,
    // FB2 сохранялась как EPUB-CFI (fb2_href=null) и ломался кросс-девайс restore.
    const ext = String(effectiveBookExt || bookExt || '').toLowerCase().replace(/^\./, '').replace(/\.zip$/, '');
    if (ext === 'fb2' || ext === 'fbz') return true;
    return Boolean(view?.book?.isFB2);
  }

  function fractionFromFb2TocHref(href) {
    if (!href || fb2FlatToc.length < 2) return null;
    const idx = fb2FlatToc.findIndex((t) => t.href === href);
    if (idx < 0) return null;
    return normalizeFraction(idx / fb2FlatToc.length);
  }

  /** Доля книги для отображения и сохранения — только Foliate loc.fraction (не TOC). */
  function readingFractionFromLocation(loc) {
    return normalizeFraction(loc?.fraction ?? 0);
  }

  function displayFractionFromLocation(loc) {
    return readingFractionFromLocation(loc);
  }

  async function seekReaderToFraction(f) {
    if (!view) return;
    const frac = normalizeFraction(f);
    // Size-based (по объёму текста, как считается сам fraction). Индексный пересчёт
    // по TOC (floor(frac × N)) промахивается на неравных главах — 95% попадало бы
    // в «Приложение» вместо Части VI.
    await view.goToFraction(frac);
  }

  function updateSeekbar() {
    if (!seekBar) return;
    seekBar.style.setProperty('--seek-pct', (currentFraction * 100).toFixed(4) + '%');
  }

  function setProgress(pct, tocItem) {
    setProgressFromFraction(pct / 100, tocItem);
  }
  function setProgressFromFraction(fraction, tocItem) {
    const f = normalizeFraction(fraction);
    if (!seekBarUserActive) {
      currentFraction = f;
      // fractionToProgress даёт 0.0001% для sync-контракта; людям показываем одну десятую.
      const pctDisplay = (Math.round(fractionToProgress(f) * 10) / 10).toFixed(1).replace(/\.0$/, '');
      if (seekBar) seekBar.value = f;
      updateSeekbar();
      if (pctLabel) pctLabel.textContent = pctDisplay + '%';
      if (progressText) progressText.textContent = pctDisplay + '%';
    }
    const chapterLabel = window.__READER_SAMPLE
      ? '(' + rt('book.sampleSubtitle') + ')'
      : (tocItem?.label ? fb2TocLabel(tocItem.label, tocItem.href) : '');
    if (chapterLabel) {
      if (ftChapter) ftChapter.textContent = chapterLabel;
      if (toolbarChapter) toolbarChapter.textContent = chapterLabel;
    }
    currentTocHref = tocItem?.href || currentTocHref;
    updateTocHighlight();
    updateTocBtnState();
    updateSeekbar();
    if (activePanelTab === 'bookmarks' && panelOverlay.classList.contains('is-open')) updateBmCard();
  }

  /* ===== Seekbar ===== */
  let seekTimer = null;
  let seekBarUserActive = false;
  let seekNavToken = 0;

  seekBar?.addEventListener('pointerdown', () => { seekBarUserActive = true; });
  seekBar?.addEventListener('pointercancel', () => { seekBarUserActive = false; });

  seekBar?.addEventListener('input', () => {
    const f = parseFloat(seekBar.value);
    if (pctLabel) pctLabel.textContent = fractionToProgress(f) + '%';
    seekBar.style.setProperty('--seek-pct', (f * 100).toFixed(4) + '%');
    scheduleChromeHide();
    clearTimeout(seekTimer);
    const token = ++seekNavToken;
    seekTimer = setTimeout(() => {
      seekTimer = null;
      void (async () => {
        if (!view || isNaN(f)) {
          seekBarUserActive = false;
          return;
        }
        try {
          await seekReaderToFraction(f);
          await waitForLayoutSettled(800);
        } catch { /* */ }
        if (token !== seekNavToken) return;
        seekBarUserActive = false;
        const loc = view?.lastLocation;
        if (loc) {
          setProgressFromFraction(readingFractionFromLocation(loc), loc.tocItem);
        }
      })();
    }, 150);
  });

  seekBar?.addEventListener('pointerup', () => {
    window.setTimeout(() => {
      if (!seekTimer) seekBarUserActive = false;
    }, 250);
  });

  /* ===== Position sync ===== */
  let syncTimer = null;
  let positionSaveEpoch = 0;
  let positionSaveChain = Promise.resolve();
  let autoReadToastShown = false;
  const positionSaveSuppression = createSuppressionCounter();
  const pendingStyleDocs = new Set();

  async function applySectionStyles(doc) {
    if (!doc) return;
    await syncReaderGoogleFont(doc);
    applyBookStyles();
    await waitForLayoutSettled(3000);
  }

  async function flushPendingSectionStyles() {
    const docs = pendingStyleDocs.size
      ? [...pendingStyleDocs]
      : (getLoadedSectionDoc() ? [getLoadedSectionDoc()] : []);
    pendingStyleDocs.clear();
    for (const doc of docs) {
      await applySectionStyles(doc);
    }
  }

  function isFb2Href(href) {
    const h = String(href || '').trim();
    if (!h) return false;
    const hashPos = h.indexOf('#');
    const section = hashPos === -1 ? h : h.slice(0, hashPos);
    const id = hashPos === -1 ? '' : h.slice(hashPos + 1);
    if (!section || Number.isNaN(Number(section))) return false;
    if (id !== '' && Number.isNaN(Number(id))) return false;
    return true;
  }

  function isFb2Book() {
    const ext = String(effectiveBookExt || bookExt || '').toLowerCase();
    if (ext.includes('fb2') || ext === 'fbz') return true;
    return Boolean(view?.book && !view.book.resolveCFI);
  }

  function fb2ResolveHref(loc) {
    return resolveFb2Href(loc, isFb2Book());
  }

  function fb2PositionFromLocation(loc) {
    return sharedPositionFromLocation(loc, isFb2Active());
  }

  function savedFraction(saved) {
    return sharedSavedFraction(saved);
  }

  function savedFractionLocal(saved) {
    return savedFraction(saved);
  }

  function posSeenStorageKey() {
    return `inpx_reader_pos_seen_${bookId}`;
  }

  function readPosSeenCtx() {
    try {
      const raw = localStorage.getItem(posSeenStorageKey());
      const parsed = raw ? JSON.parse(raw) : null;
      const normalized = normalizeSeenContext(parsed, { isFb2: isFb2Active() });
      if (!raw || Number(parsed?.positionVersion) < POSITION_VERSION) writePosSeenCtx(normalized);
      return normalized;
    } catch {
      return normalizeSeenContext(null, { isFb2: isFb2Active() });
    }
  }

  function writePosSeenCtx(ctx) {
    try {
      localStorage.setItem(posSeenStorageKey(), JSON.stringify(
        normalizeSeenContext(ctx, { isFb2: isFb2Active() }),
      ));
    } catch { /* */ }
  }

  function buildLocalCtxForPrompt() {
    return readPosSeenCtx();
  }

  function rememberPosSeenFromServer(saved) {
    if (!saved) return;
    writePosSeenCtx(acceptServerPosition(readPosSeenCtx(), saved));
  }

  function rememberDismissedServerPosition(saved, localCtx) {
    if (!saved) return;
    writePosSeenCtx(dismissServerPosition(localCtx || readPosSeenCtx(), saved));
  }

  function savedToRestorePayload(saved) {
    if (!saved) return null;
    return {
      ...positionFields(saved),
      updatedAt: saved.updatedAt || null,
      revision: Number(saved.revision) || 0,
    };
  }

  function localCtxToRestorePayload(localCtx) {
    if (!localCtx) return null;
    return {
      ...positionFields(localCtx),
      updatedAt: localCtx.updatedAt || null,
    };
  }

  let crossDevicePromptPromise = null;
  let pendingCrossDevicePrompt = null;

  function ensureCrossDevicePromptShell() {
    let el = $('reader-cross-device-prompt');
    if (el) return el;
    el = document.createElement('div');
    el.id = 'reader-cross-device-prompt';
    el.className = 'reader-cross-device-prompt';
    el.hidden = true;
    el.setAttribute('role', 'alertdialog');
    el.setAttribute('aria-modal', 'true');
    el.innerHTML =
      '<div class="reader-cross-device-backdrop" tabindex="-1"></div>' +
      '<div class="reader-cross-device-panel">' +
      `<p class="reader-cross-device-message">${esc(rt('readerJs.crossDevicePosition'))}</p>` +
      '<div class="reader-cross-device-compare">' +
      '<div class="reader-cross-device-row"><span class="reader-cross-device-label">Сейчас</span><span class="reader-cross-device-value" data-role="local-line"></span></div>' +
      '<div class="reader-cross-device-row reader-cross-device-row-server"><span class="reader-cross-device-label">На другом устройстве</span><span class="reader-cross-device-value" data-role="server-line"></span></div>' +
      '</div>' +
      '<div class="reader-cross-device-actions">' +
      `<button type="button" class="reader-cross-device-decline">${esc(rt('readerJs.crossDeviceStay'))}</button>` +
      `<button type="button" class="reader-cross-device-accept">${esc(rt('readerJs.crossDeviceGo'))}</button>` +
      '</div></div>';
    document.body.appendChild(el);
    return el;
  }

  function confirmCrossDevicePosition(lines) {
    if (crossDevicePromptPromise) return crossDevicePromptPromise;
    crossDevicePromptPromise = new Promise((resolve) => {
      const el = ensureCrossDevicePromptShell();
      const localLineEl = el.querySelector('[data-role="local-line"]');
      const serverLineEl = el.querySelector('[data-role="server-line"]');
      if (localLineEl) localLineEl.textContent = lines?.localLine || '0%';
      if (serverLineEl) serverLineEl.textContent = lines?.serverLine || '0%';
      const acceptBtn = el.querySelector('.reader-cross-device-accept');
      const declineBtn = el.querySelector('.reader-cross-device-decline');
      const backdrop = el.querySelector('.reader-cross-device-backdrop');
      if (!acceptBtn || !declineBtn) {
        crossDevicePromptPromise = null;
        resolve(null);
        return;
      }
      let settled = false;
      const finish = (accepted) => {
        if (settled) return;
        settled = true;
        el.hidden = true;
        document.body.classList.remove('reader-cross-device-open');
        acceptBtn.removeEventListener('click', onAccept);
        declineBtn.removeEventListener('click', onDecline);
        backdrop?.removeEventListener('click', onDecline);
        crossDevicePromptPromise = null;
        resolve(accepted);
      };
      const onAccept = () => finish(true);
      const onDecline = () => finish(false);
      acceptBtn.addEventListener('click', onAccept);
      declineBtn.addEventListener('click', onDecline);
      backdrop?.addEventListener('click', onDecline);
      el.hidden = false;
      document.body.classList.add('reader-cross-device-open');
      acceptBtn.focus();
    });
    return crossDevicePromptPromise;
  }

  async function maybeShowDeferredCrossDevicePrompt() {
    const pending = pendingCrossDevicePrompt;
    pendingCrossDevicePrompt = null;
    if (!pending || !view) return false;
    clearTimeout(syncTimer);
    syncTimer = null;
    try {
      const liveLocal = view.lastLocation
        ? { ...pending.localCtx, ...positionFromLocation(view.lastLocation) }
        : pending.localCtx;
      const accepted = await confirmCrossDevicePosition(
        buildCrossDevicePromptLines(liveLocal, pending.saved, flatTocForPrompt()),
      );
      if (accepted === true) {
        const serverTarget = savedToRestorePayload(pending.saved);
        const restored = serverTarget
          ? await restoreReadingPosition(serverTarget, null)
          : false;
        if (restored) {
          rememberPosSeenFromServer(pending.saved);
          return true;
        }
        writePosSeenCtx(observeServerConflict(pending.localCtx, pending.saved));
        return false;
      }
      if (accepted === false) {
        rememberDismissedServerPosition(pending.saved, pending.localCtx);
      } else {
        writePosSeenCtx(observeServerConflict(pending.localCtx, pending.saved));
      }
      return false;
    } catch (err) {
      console.warn('[reader] deferred cross-device prompt failed', err);
      writePosSeenCtx(observeServerConflict(pending.localCtx, pending.saved));
      return false;
    }
  }

  /** Куда восстанавливать при открытии (учитывает pending-диалог и отклонённую правку). */
  let crossDeviceRestoreTarget = null;

  async function resolveCrossDevicePositionOnOpen(saved, urlPos) {
    pendingCrossDevicePrompt = null;
    crossDeviceRestoreTarget = saved;
    if (urlPos || !saved) return saved;
    try {
      const localCtx = buildLocalCtxForPrompt();
      const decision = decidePositionOnOpen(localCtx, saved);
      if (decision === 'prompt') {
        writePosSeenCtx(observeServerConflict(localCtx, saved));
        pendingCrossDevicePrompt = { saved, localCtx };
        // Local-first: открываем на локальной позиции, диалог предложит серверную.
        crossDeviceRestoreTarget = localCtxToRestorePayload(localCtx);
      } else if (decision === 'server') {
        rememberPosSeenFromServer(saved);
        crossDeviceRestoreTarget = saved;
      } else {
        if (
          localCtx.positionDirty
          || hasMeaningfulPosition(localCtx)
          || (
            localCtx.dismissedServerRevision != null
            && Number(localCtx.dismissedServerRevision) === Number(saved.revision)
          )
        ) {
          crossDeviceRestoreTarget = localCtxToRestorePayload(localCtx) || saved;
        }
        if (Number(saved.revision) > Number(localCtx.serverRevision)) {
          writePosSeenCtx(observeServerConflict(localCtx, saved));
        }
      }
    } catch (err) {
      console.warn('[reader] cross-device position check failed', err);
    }
    return crossDeviceRestoreTarget;
  }

  function positionFromLocation(loc) {
    const payload = fb2PositionFromLocation(loc);
    const sectionIndex = Number(loc?.section?.current);
    const page = Number(view?.renderer?.page);
    const pages = Number(view?.renderer?.pages);
    if (Number.isFinite(sectionIndex)) payload.sectionIndex = sectionIndex;
    if (Number.isFinite(page)) payload.paginatorPage = page;
    if (Number.isFinite(pages)) payload.paginatorPages = pages;
    if (Number.isFinite(page) && Number.isFinite(pages) && pages > 2) {
      payload.sectionPageFraction = normalizeFraction((page - 1) / (pages - 2));
    }
    payload.layoutMode = layoutMode();
    return payload;
  }

  function buildPositionBody(payload) {
    const f = sharedSavedFraction(payload);
    return {
      ...positionFields({ ...payload, fraction: f, progress: fractionToProgress(f) }),
      positionVersion: POSITION_VERSION,
      sessionId: readerSessionId,
    };
  }

  function isReaderSessionIdle(nowMs = Date.now()) {
    return (nowMs - lastUserActivityAt) > IDLE_MS;
  }

  function noteUserPositionActivity(reason) {
    if (isUserPositionSaveReason(reason)) {
      lastUserActivityAt = Date.now();
    }
  }

  async function postPositionPayload(body, changedAt, baseRevision, allowRetry = true) {
    if (!READER_AUTH) return;
    const requestBody = { ...body, baseRevision };
    try {
      const response = await api('POST', '/position', requestBody);
      writePosSeenCtx(acceptPositionSave(readPosSeenCtx(), body, response, changedAt));
      if (response?.markedRead && !autoReadToastShown) {
        autoReadToastShown = true;
        toast(rt('readerJs.autoMarkedRead'));
      }
    } catch (error) {
      if (error?.status === 409 && error?.data?.current) {
        const current = error.data.current;
        const localCtx = readPosSeenCtx();
        if (shouldPromptLiveCrossDevice(readerSessionId, localCtx, current)) {
          positionSaveEpoch += 1;
          clearTimeout(syncTimer);
          syncTimer = null;
          writePosSeenCtx(observeServerConflict(localCtx, current));
          pendingCrossDevicePrompt = { saved: current, localCtx };
          await positionSaveSuppression.run(() => maybeShowDeferredCrossDevicePrompt());
          return;
        }
        const adopted = adoptConflictBaseRevision(localCtx, current);
        writePosSeenCtx(adopted);
        if (allowRetry && shouldRetryPositionConflict(readerSessionId, current)) {
          return postPositionPayload(body, changedAt, adopted.baseRevision, false);
        }
      }
    }
  }

  let finishDialogWired = false;
  let finishDialogRating = 0;

  function renderFinishStars(rating) {
    finishDialogRating = rating;
    document.querySelectorAll('#finish-stars [data-finish-star]').forEach((btn) => {
      const n = Number(btn.dataset.finishStar || 0);
      const active = n > 0 && n <= rating;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(n === rating));
    });
  }

  function closeFinishDialog() {
    const overlay = $('finish-overlay');
    if (overlay) overlay.hidden = true;
    updateFinishCue();
  }

  async function saveFinishRating(nextRating) {
    if (!READER_AUTH) return;
    const target = nextRating === finishDialogRating ? 0 : nextRating;
    const prev = finishDialogRating;
    renderFinishStars(target);
    try {
      const url = globalThis.apiRatingPath ? globalThis.apiRatingPath(bookId) : `/api/rating/${encodeURIComponent(bookId)}`;
      const res = target > 0
        ? await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rating: target }) })
        : await fetch(url, { method: 'DELETE' });
      if (!res.ok) throw new Error(String(res.status));
      toast(rt(target > 0 ? 'readerJs.ratingSaved' : 'readerJs.ratingCleared'));
    } catch {
      renderFinishStars(prev);
    }
  }

  function isFinishDialogOpen() {
    const overlay = $('finish-overlay');
    return Boolean(overlay && !overlay.hidden);
  }

  function syncFinishDialogColors() {
    const overlay = $('finish-overlay');
    if (!overlay) return;
    if (typeof getEffectiveBgColor !== 'function' || typeof getEffectiveTextColor !== 'function') return;
    const bg = getEffectiveBgColor();
    const fg = getEffectiveTextColor();
    overlay.style.background = bg;
    overlay.style.color = fg;
    const card = overlay.querySelector('.finish-card');
    if (card) {
      card.style.background = bg;
      card.style.color = fg;
    }
  }

  function updateFinishCue() {
    const cue = $('finish-cue');
    if (!cue) return;
    const shouldShow = Boolean(view?.renderer?.atEnd) && !isFinishDialogOpen();
    cue.hidden = !shouldShow;
    if (!shouldShow) return;
    const isRtl = view?.book?.dir === 'rtl';
    cue.dataset.dir = isRtl ? 'rtl' : 'ltr';
    const arrow = cue.querySelector('.finish-cue-arrow');
    if (arrow) arrow.textContent = isRtl ? '←' : '→';
    if (typeof getEffectiveBgColor === 'function' && typeof getEffectiveTextColor === 'function') {
      cue.style.background = getEffectiveBgColor();
      cue.style.color = getEffectiveTextColor();
    }
  }

  function resetFinishNextButton() {
    const linkEl = $('finish-next-link');
    if (!linkEl) return;
    delete linkEl.dataset.loading;
    linkEl.classList.remove('is-loading');
    linkEl.removeAttribute('aria-busy');
    linkEl.textContent = rt('readerJs.finishReadNext');
  }

  $('finish-cue')?.addEventListener('click', () => {
    void openFinishDialog();
  });
  document.addEventListener('reader-theme-change', () => {
    updateFinishCue();
  });

  function goNextPage() {
    if (!view) return;
    if (isFinishDialogOpen()) return;
    if (view.renderer?.atEnd) {
      void openFinishDialog();
      return;
    }
    view.next?.();
  }

  function goPrevPage() {
    if (isFinishDialogOpen()) {
      closeFinishDialog();
      return;
    }
    view?.prev?.();
  }

  /** Execute a page turn in reading order ('prev' | 'next'). */
  function goPageDirection(direction) {
    if (direction === 'next') goNextPage();
    else if (direction === 'prev') goPrevPage();
  }

  /**
   * Visual horizontal swipe (mouse/stylus): dragging left pulls the next page from the right in
   * LTR books, and from the left in RTL books. Page turns themselves stay in reading order.
   */
  function goSwipePage(dx) {
    const rtl = view?.book?.dir === 'rtl';
    if (dx < 0) goPageDirection(rtl ? 'prev' : 'next');
    else goPageDirection(rtl ? 'next' : 'prev');
  }

  function wireFinishDialogOnce() {
    if (finishDialogWired) return;
    finishDialogWired = true;
    document.addEventListener('reader-theme-change', () => {
      if (isFinishDialogOpen()) syncFinishDialogColors();
    });
    window.addEventListener('pageshow', resetFinishNextButton);
    $('finish-backdrop')?.addEventListener('click', closeFinishDialog);
    $('finish-close-x')?.addEventListener('click', closeFinishDialog);
    $('finish-close-btn')?.addEventListener('click', closeFinishDialog);
    $('finish-next-link')?.addEventListener('click', (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      const linkEl = e.currentTarget;
      if (!linkEl || linkEl.dataset.loading === '1') {
        e.preventDefault();
        return;
      }
      linkEl.dataset.loading = '1';
      linkEl.classList.add('is-loading');
      linkEl.setAttribute('aria-busy', 'true');
      linkEl.textContent = '';
      const spinner = document.createElement('span');
      spinner.className = 'finish-btn-spinner';
      spinner.setAttribute('aria-hidden', 'true');
      linkEl.appendChild(spinner);
      linkEl.appendChild(document.createTextNode(rt('readerJs.finishOpeningNext')));
    });
    const overlay = $('finish-overlay');
    if (overlay) {
      let sx = 0;
      let sy = 0;
      overlay.addEventListener('touchstart', (e) => {
        if (e.touches.length === 1) { sx = e.touches[0].clientX; sy = e.touches[0].clientY; }
      }, { passive: true });
      overlay.addEventListener('touchend', (e) => {
        if (!sx || e.changedTouches.length !== 1) return;
        const dx = e.changedTouches[0].clientX - sx;
        const dy = e.changedTouches[0].clientY - sy;
        sx = 0; sy = 0;
        if (dx > 50 && Math.abs(dx) > Math.abs(dy) * 1.3) closeFinishDialog();
      }, { passive: true });
    }
    document.addEventListener('keydown', (e) => {
      if (!isFinishDialogOpen()) return;
      if (e.key === 'Escape' || e.key === 'ArrowLeft' || e.key === 'h') {
        e.preventDefault();
        closeFinishDialog();
      }
    });
    $('finish-stars')?.addEventListener('click', (e) => {
      const btn = e.target?.closest?.('[data-finish-star]');
      if (!btn) return;
      const n = Number(btn.dataset.finishStar || 0);
      if (n >= 1 && n <= 5) void saveFinishRating(n);
    });
  }

  function formatFinishReadingTime(totalSec) {
    const sec = Math.floor(Number(totalSec) || 0);
    if (sec <= 0) return '';
    if (sec < 60) return rt('readerJs.finishTimeLt1m');
    const totalMin = Math.round(sec / 60);
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    if (h > 0 && m > 0) return rtp('readerJs.finishTimeHM', { h, m });
    if (h > 0) return rtp('readerJs.finishTimeH', { h });
    return rtp('readerJs.finishTimeM', { m });
  }

  function renderFinishStats(readingSeconds) {
    const statsEl = $('finish-stats');
    if (!statsEl) return;
    const items = [];
    const timeStr = formatFinishReadingTime(readingSeconds);
    if (timeStr) items.push({ value: timeStr, label: rt('readerJs.finishStatTime') });
    const pages = lastBookTotalPages || Math.floor(Number(view?.lastLocation?.location?.total) || 0);
    if (pages > 0) items.push({ value: String(pages), label: rt('readerJs.finishStatPages') });
    const chapters = Array.isArray(tocData) ? tocData.length : 0;
    if (chapters > 0) items.push({ value: String(chapters), label: rt('readerJs.finishStatChapters') });
    const bmCount = Array.isArray(bookmarksData) ? bookmarksData.length : 0;
    if (bmCount > 0) items.push({ value: String(bmCount), label: rt('readerJs.finishStatBookmarks') });
    const noteCount = Array.isArray(annotationsData) ? annotationsData.length : 0;
    if (noteCount > 0) items.push({ value: String(noteCount), label: rt('readerJs.finishStatNotes') });
    if (items.length === 0) {
      statsEl.hidden = true;
      statsEl.textContent = '';
      return;
    }
    statsEl.textContent = '';
    for (const item of items) {
      const tile = document.createElement('div');
      tile.className = 'finish-stat';
      const val = document.createElement('div');
      val.className = 'finish-stat-val';
      val.textContent = item.value;
      const lbl = document.createElement('div');
      lbl.className = 'finish-stat-lbl';
      lbl.textContent = item.label;
      tile.appendChild(val);
      tile.appendChild(lbl);
      statsEl.appendChild(tile);
    }
    statsEl.hidden = false;
  }

  async function openFinishDialog() {
    const overlay = $('finish-overlay');
    if (!overlay) return;
    wireFinishDialogOnce();
    resetFinishNextButton();
    syncFinishDialogColors();
    overlay.hidden = false;
    updateFinishCue();
    if (window.__READER_SAMPLE) {
      const statsEl = $('finish-stats');
      if (statsEl) { statsEl.hidden = true; statsEl.textContent = ''; }
    } else {
      renderFinishStats(readingTimePendingSec);
    }
    const nextWrap = $('finish-next-wrap');
    if (nextWrap) nextWrap.hidden = true;

    const ratingUrl = globalThis.apiRatingPath ? globalThis.apiRatingPath(bookId) : `/api/rating/${encodeURIComponent(bookId)}`;
    const timeUrl = globalThis.apiBookPath ? globalThis.apiBookPath(bookId, 'reading-time') : `/api/books/${encodeURIComponent(bookId)}/reading-time`;
    const seriesName = String(window.__READER_BOOK_SERIES || '').trim();
    const seriesDisplay = String(window.__READER_BOOK_SERIES_DISPLAY || seriesName).trim();

    const tasks = [];
    if (READER_AUTH) {
      tasks.push(
        fetch(ratingUrl).then((r) => (r.ok ? r.json() : null)).then((data) => {
          if (data && typeof data.rating === 'number') {
            renderFinishStars(Math.max(0, Math.min(5, Math.floor(data.rating))));
          }
        }).catch(() => {})
      );
      tasks.push(
        fetch(timeUrl).then((r) => (r.ok ? r.json() : null)).then((data) => {
          if (data && typeof data.totalSeconds === 'number') {
            renderFinishStats(Math.max(0, Math.floor(data.totalSeconds)) + readingTimePendingSec);
          }
        }).catch(() => {})
      );
    }
    if (READER_AUTH && seriesName) {
      tasks.push(
        fetch(`/api/series-progress?name=${encodeURIComponent(seriesName)}&afterBookId=${encodeURIComponent(bookId)}`).then((r) => (r.ok ? r.json() : null)).then((data) => {
          const next = data?.next;
          if (!next?.id || next.id === bookId || !nextWrap) return;
          const metaEl = $('finish-next-meta');
          const titleEl = $('finish-next-title');
          const linkEl = $('finish-next-link');
          const parts = [];
          if (seriesDisplay) parts.push(seriesDisplay);
          if (next.seriesNo != null && next.seriesNo !== '') {
            parts.push(rtp('readerJs.finishSeriesVol', { n: next.seriesNo }));
          }
          if (metaEl) metaEl.textContent = parts.join(' · ');
          if (titleEl) titleEl.textContent = next.title || '';
          if (linkEl) {
            const href = READER_LITE
              ? (globalThis.liteReadPagePath ? globalThis.liteReadPagePath(next.id) : `/lite/read/${encodeURIComponent(next.id)}`)
              : (globalThis.readPagePath ? globalThis.readPagePath(next.id) : `/read/${encodeURIComponent(next.id)}`);
            linkEl.setAttribute('href', href);
          }
          nextWrap.hidden = false;
        }).catch(() => {})
      );
    }
    await Promise.all(tasks);
  }

  let pendingPositionSave = null;

  /* ── Active reading time heartbeat (every 60s while visible & active) ── */
  const READING_TIME_TICK_MS = 15_000;
  const READING_TIME_FLUSH_SEC = 60;
  let readingTimePendingSec = 0;

  function flushReadingTime(minSec = READING_TIME_FLUSH_SEC, keepalive = false) {
    if (!READER_AUTH || readingTimePendingSec < minSec) return;
    const sec = Math.min(1800, Math.floor(readingTimePendingSec));
    readingTimePendingSec = 0;
    if (sec < 1) return;
    const url = globalThis.apiBookPath ? globalThis.apiBookPath(bookId, 'reading-time') : `/api/books/${encodeURIComponent(bookId)}/reading-time`;
    fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ seconds: sec, utcOffsetMinutes: -new Date().getTimezoneOffset() }),
      keepalive
    }).catch(() => {});
  }

  if (READER_AUTH) {
    setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      if (isReaderSessionIdle()) return;
      readingTimePendingSec += READING_TIME_TICK_MS / 1000;
      if (readingTimePendingSec >= READING_TIME_FLUSH_SEC) {
        flushReadingTime(READING_TIME_FLUSH_SEC, false);
      }
    }, READING_TIME_TICK_MS);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flushReadingTime(15, true);
    });
    window.addEventListener('pagehide', () => flushReadingTime(15, true));
  }

  /**
   * Tab closed / navigated away: give up this session's hold on the position, otherwise the
   * next open (here or in the Android app) gets 409 until this session turns idle (4 min).
   * A save still waiting for its debounce is sent now, with `releaseSession`.
   */
  function releasePositionSessionOnLeave() {
    if (!READER_AUTH) return;
    const base = globalThis.apiBookPath ? globalThis.apiBookPath(bookId) : `/api/books/${encodeURIComponent(bookId)}`;
    /* Not conditional on the debounce timer any more: an idle save is recorded without a timer,
       and it is exactly the case that used to be dropped on close (issue #39). */
    const pending = pendingPositionSave;
    clearTimeout(syncTimer);
    syncTimer = null;
    pendingPositionSave = null;
    const path = pending ? '/position' : '/position/release';
    const body = pending
      ? { ...pending.body, baseRevision: pending.baseRevision, releaseSession: true }
      : { sessionId: readerSessionId };
    try {
      void fetch(base + path, {
        method: 'POST',
        credentials: 'same-origin',
        keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }).catch(() => {});
    } catch { /* ignore */ }
  }
  window.addEventListener('pagehide', (e) => {
    if (!e.persisted) releasePositionSessionOnLeave();
  });

  function savePositionPayload(payload, reason) {
    if (!READER_AUTH || window.__READER_SAMPLE) return;
    if (positionSaveSuppression.isSuppressed()) return;
    noteUserPositionActivity(reason);
    clearTimeout(syncTimer);
    const body = buildPositionBody(payload);
    const changedAt = new Date().toISOString();
    const epoch = positionSaveEpoch;
    const dirty = markPositionDirty(readPosSeenCtx(), body, changedAt);
    writePosSeenCtx(dirty);
    const baseRevision = dirty.baseRevision;
    /* Recorded BEFORE the idle check. An idle session must not schedule a save, but its last
       position still has to survive a tab close: pagehide flushes `pendingPositionSave`. The old
       order returned first, so there was nothing to flush and the position was lost silently
       (issue #39). */
    pendingPositionSave = { body, baseRevision };
    if (isReaderSessionIdle()) return;
    syncTimer = setTimeout(() => {
      syncTimer = null;
      if (isReaderSessionIdle()) return;
      pendingPositionSave = null;
      positionSaveChain = positionSaveChain
        .then(() => {
          if (epoch !== positionSaveEpoch) return undefined;
          return postPositionPayload(body, changedAt, baseRevision);
        })
        .catch(() => {});
    }, 1500);
  }

  async function loadSavedPosition() {
    if (!READER_AUTH) return null;
    try {
      const d = await api('GET', '/position');
      if (Number(d?.positionVersion) === POSITION_VERSION) return d;
      const pos = String(d?.position || '').trim();
      if (pos && !isAppReaderPosition(pos)) return d;
      const fb2Href = String(d?.fb2Href || '').trim();
      if (fb2Href && isFb2Href(fb2Href)) return d;
      if (savedFraction(d) > 0) return d;
      return null;
    } catch { return null; }
  }

  function isAppReaderPosition(pos) {
    return /^(?:app:)?ch\d+:p\d+$/.test(String(pos || '').trim());
  }

  function getLoadedSectionDoc() {
    const contents = view?.renderer?.getContents?.() || [];
    return contents[0]?.doc || null;
  }

  function waitForRelocateQuiet(quietMs = 400, maxMs = 3000) {
    return new Promise((resolve) => {
      let quietTimer = null;
      const deadline = setTimeout(finish, maxMs);
      function finish() {
        clearTimeout(deadline);
        clearTimeout(quietTimer);
        view?.removeEventListener('relocate', onRelocate);
        resolve();
      }
      function onRelocate() {
        clearTimeout(quietTimer);
        quietTimer = setTimeout(finish, quietMs);
      }
      view?.addEventListener('relocate', onRelocate);
      quietTimer = setTimeout(finish, quietMs);
    });
  }

  async function waitForFontsReady(doc, timeoutMs = 2000) {
    if (!doc?.fonts?.ready) return;
    try {
      await Promise.race([
        doc.fonts.ready,
        new Promise((r) => setTimeout(r, timeoutMs)),
      ]);
    } catch { /* */ }
  }

  async function waitForLayoutSettled(timeoutMs = 3000) {
    const doc = getLoadedSectionDoc();
    await waitForFontsReady(doc, Math.min(2000, timeoutMs));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    await waitForRelocateQuiet(Math.min(450, Math.max(200, timeoutMs / 5)), timeoutMs);
  }

  function isRestoredPositionVerified(saved) {
    if (!saved || !hasMeaningfulPosition(saved)) return true;
    const landed = view?.lastLocation;
    if (!landed) return false;
    const targetSectionIndex = Number(saved.sectionIndex);
    const targetTextOffset = Number(saved.textOffset);
    if (
      Number.isInteger(targetSectionIndex)
      && targetSectionIndex >= 0
      && Number.isInteger(targetTextOffset)
      && targetTextOffset >= 0
    ) {
      if (Number(landed?.section?.current) !== targetSectionIndex) return false;
      const targetQuote = String(saved.textQuote || '').replace(/\s+/g, ' ').trim();
      const visibleText = String(landed?.range?.toString?.() || '').replace(/\s+/g, ' ').trim();
      const probe = targetQuote.slice(0, Math.min(32, targetQuote.length));
      if (probe && visibleText.includes(probe)) return true;
      return Math.abs(Number(landed?.textOffset) - targetTextOffset) <= 8;
    }
    const targetFraction = savedFraction(saved);
    const landedFraction = savedFraction(positionFromLocation(landed));
    if (targetFraction > 0) return Math.abs(targetFraction - landedFraction) <= 0.035;
    const targetCfi = String(saved.position || '').trim();
    if (targetCfi && !isAppReaderPosition(targetCfi)) {
      return String(landed.cfi || '').trim() === targetCfi;
    }
    const targetFb2 = String(saved.fb2Href || '').trim();
    if (targetFb2) return fb2ResolveHref(landed) === targetFb2;
    if (Number.isFinite(Number(saved.sectionIndex))) {
      return Number(landed?.section?.current) === Number(saved.sectionIndex);
    }
    if (Number.isFinite(Number(saved.paginatorPage))) {
      return Math.abs(Number(view?.renderer?.page) - Number(saved.paginatorPage)) <= 1;
    }
    return false;
  }

  /** Стандартный Foliate: view.init({ lastLocation }) с CFI, href или fraction. */
  async function restoreReadingPosition(rawSaved, urlPos) {
    if (urlPos) {
      try { await view.goTo(urlPos); } catch { await view.renderer.next(); }
      return true;
    }
    if (!rawSaved) {
      await view.renderer.next();
      return true;
    }
    // Saved in the app's EPUB copy of this FB2 (or vice versa): only the fraction applies.
    const formatSafe = positionForBookFormat(rawSaved, isFb2Active());
    const saved = isFb2Active() ? resolveFb2Position(formatSafe, view.book) : formatSafe;
    const cfi = String(saved.position || '').trim();
    const fb2Href = String(saved.fb2Href || '').trim();
    const frac = savedFraction(saved);
    let verificationTarget = saved;
    const hasCfi = cfi && !isAppReaderPosition(cfi);
    try {
      if (isFb2Active()) {
        // v4 text anchor is layout-independent and exact. Fraction remains the
        // book-wide display/fallback coordinate; fb2Href is the coarsest fallback.
        const sectionIndex = saved.sectionIndex == null ? NaN : Number(saved.sectionIndex);
        const textOffset = saved.textOffset == null ? NaN : Number(saved.textOffset);
        const linearCount = view.book.sections.filter((s) => s.linear !== 'no').length;
        const staleExplodedSection = (view.book.fb2FictionCount ?? linearCount) <= 1 && sectionIndex > 0;
        let restoredByTextAnchor = false;
        if (
          Number.isInteger(sectionIndex)
          && sectionIndex >= 0
          && Number.isInteger(textOffset)
          && textOffset >= 0
          && !staleExplodedSection
          && typeof view.goToTextAnchor === 'function'
        ) {
          try {
            await view.goToTextAnchor(sectionIndex, textOffset, String(saved.textQuote || ''));
            restoredByTextAnchor = true;
          } catch { /* fall through to fraction/href */ }
        }
        if (restoredByTextAnchor) {
          // Exact anchor restored.
        } else if (frac > 0) {
          verificationTarget = { fraction: frac };
          await view.goToFraction(frac);
        } else if (fb2Href && isFb2Href(fb2Href)) {
          await view.init({ lastLocation: fb2Href });
        } else if (hasCfi) {
          await view.init({ lastLocation: cfi });
        } else {
          await view.renderer.next();
        }
      } else if (hasCfi) {
        await view.init({ lastLocation: cfi });
      } else if (fb2Href && isFb2Href(fb2Href)) {
        await view.init({ lastLocation: fb2Href });
      } else if (frac > 0) {
        await view.goToFraction(frac);
      } else {
        await view.renderer.next();
      }
    } catch {
      await view.renderer.next();
    }
    await waitForLayoutSettled(1200);
    return isRestoredPositionVerified(verificationTarget);
  }
