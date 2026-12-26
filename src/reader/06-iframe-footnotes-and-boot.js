  /* ===== Iframe event wiring (foliate Shadow DOM) ===== */
  /* ===== Сноски / примечания (как в Foliate: foliate-js FootnoteHandler) ===== */
  let footnoteHandler = null;

  function ensureFootnoteShell() {
    let el = $('reader-footnote-overlay');
    if (el) {
      return {
        overlay: el,
        body: el.querySelector('.reader-footnote-body'),
        closeBtn: el.querySelector('.reader-footnote-close'),
      };
    }
    el = document.createElement('div');
    el.id = 'reader-footnote-overlay';
    el.className = 'reader-footnote-overlay';
    el.hidden = true;
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-modal', 'true');
    el.setAttribute('aria-label', rt('readerJs.footnote'));
    el.innerHTML =
      '<div class="reader-footnote-backdrop" tabindex="-1"></div>' +
      '<div class="reader-footnote-panel">' +
      '<button type="button" class="reader-footnote-close" aria-label="' + esc(rt('readerJs.close')) + '">&times;</button>' +
      '<div class="reader-footnote-body"></div>' +
      '</div>';
    document.body.appendChild(el);
    const body = el.querySelector('.reader-footnote-body');
    const closeBtn = el.querySelector('.reader-footnote-close');
    const backdrop = el.querySelector('.reader-footnote-backdrop');
    const close = () => closeReaderFootnote();
    closeBtn.addEventListener('click', close);
    backdrop.addEventListener('click', close);
    return { overlay: el, body, closeBtn };
  }

  function closeReaderFootnote() {
    const el = $('reader-footnote-overlay');
    if (!el || el.hidden) return;
    const body = el.querySelector('.reader-footnote-body');
    if (body) body.replaceChildren();
    el.hidden = true;
    document.body.classList.remove('reader-footnote-open');
  }

  function isFootnoteOverlayOpen() {
    const el = $('reader-footnote-overlay');
    return el && !el.hidden;
  }

  function findFootnoteTargetEl(doc, id) {
    if (!doc || !id) return null;
    let el = doc.getElementById(id);
    if (el) return el;
    try {
      el = doc.querySelector(`[name="${CSS.escape(id)}"]`);
    } catch { /* */ }
    if (el) return el;
    try {
      el = doc.querySelector(`[xml\\:id="${CSS.escape(id)}"]`);
    } catch { /* */ }
    return el || null;
  }

  const FOOTNOTE_EPUB_NS = 'http://www.idpf.org/2007/ops';

  /** Popup copy of a note: drop backlinks («[page 3]») and in-book links (they would navigate the page itself). */
  function cleanFootnoteClone(node) {
    if (!node?.querySelectorAll) return node;
    for (const link of [...node.querySelectorAll('a')]) {
      const type = link.getAttributeNS?.(FOOTNOTE_EPUB_NS, 'type') || link.getAttribute('epub:type') || '';
      const role = link.getAttribute('role') || '';
      if (link.classList.contains('link-backlink') || /\bbacklink\b/.test(type) || /\bdoc-backlink\b/.test(role)) {
        link.remove();
        continue;
      }
      const target = (link.getAttribute('href') || '').trim();
      if (!/^(?:https?|mailto):/i.test(target)) link.removeAttribute('href');
    }
    return node;
  }

  function showFootnoteClonePopup(clonedNode) {
    const shell = ensureFootnoteShell();
    shell.body.replaceChildren();
    const wrap = document.createElement('div');
    wrap.className = 'reader-footnote-clone';
    const fg = getEffectiveTextColor();
    const ff = fontMap[S.font] || fontMap.serif;
    wrap.style.cssText =
      `color:${fg};background:transparent;font-family:${ff};font-size:${S.fontSize}px;line-height:${S.lineHeight};word-break:break-word;`;
    wrap.appendChild(cleanFootnoteClone(clonedNode));
    shell.body.appendChild(wrap);
    shell.overlay.hidden = false;
    document.body.classList.add('reader-footnote-open');
  }

  /**
   * Сноска в том же XHTML, что и ссылка: не трогаем spine/второй foliate-view.
   * Срабатывает на href="#id" и на href="тот_же_файл.xhtml#id" в blob-документе.
   */
  function tryOpenSameDocumentFootnote(e) {
    const book = view?.book;
    const { a, href } = e.detail || {};
    if (!book || !a?.ownerDocument) return false;
    if (book.isExternal?.(href)) return false;
    const raw = (a.getAttribute('href') || '').trim();
    if (!raw) return false;

    const doc = a.ownerDocument;
    const docUrl = doc.documentURI || '';
    let fragId = '';

    if (raw.startsWith('#')) {
      try {
        fragId = decodeURIComponent(raw.slice(1));
      } catch {
        return false;
      }
    } else if (docUrl.startsWith('blob:')) {
      try {
        const abs = new URL(raw, docUrl);
        const base = new URL(docUrl);
        if (abs.origin !== base.origin || abs.pathname !== base.pathname || !abs.hash) return false;
        fragId = decodeURIComponent(abs.hash.slice(1));
      } catch {
        return false;
      }
    } else {
      return false;
    }

    if (!fragId) return false;
    const footEl = findFootnoteTargetEl(doc, fragId);
    if (!footEl || footEl === a || footEl.contains(a)) return false;

    e.preventDefault();
    showFootnoteClonePopup(footEl.cloneNode(true));
    return true;
  }

  /**
   * FB2 / EPUB: сноска в другой секции (другой blob). Второй foliate-view часто не в DOM
   * до load — клонируем из createDocument() целевой секции (как Foliate-попап).
   */
  function tryOpenSpineFootnoteClone(e) {
    const book = view?.book;
    const { a, href } = e.detail || {};
    if (!book?.resolveHref || !book.sections?.length || book.isExternal?.(href)) return false;
    const frag = footnoteTargetFragmentFromHref(href || '');
    if (!frag || !shouldTrySpineFootnoteClone(a, href)) return false;
    // FB2 resolves a bare id; EPUB needs the section path (OEBPS/footnotes.xhtml#n1).
    let resolved = null;
    try {
      resolved = book.resolveHref(`#${frag}`)
        || (href && !href.startsWith('#') ? book.resolveHref(href) : null);
    } catch {
      resolved = null;
    }
    if (!resolved || typeof resolved.then === 'function') return false;
    let doc;
    try {
      doc = book.sections[resolved.index]?.createDocument?.();
    } catch {
      return false;
    }
    if (!doc) return false;
    const pick = (d) => {
      let el = null;
      try {
        el = typeof resolved.anchor === 'function' ? resolved.anchor(d) : null;
      } catch {
        el = null;
      }
      if (!el?.nodeType) el = findFootnoteTargetEl(d, frag);
      if (!el || el === a || el.contains?.(a)) return null;
      return el;
    };
    if (typeof doc.then !== 'function') {
      const el = pick(doc);
      if (!el) return false;
      e.preventDefault();
      showFootnoteClonePopup(el.cloneNode(true));
      return true;
    }
    // EPUB: createDocument() is async, but view.js reads defaultPrevented right after dispatch,
    // so claim the tap now; if the note cannot be found, go to it instead of doing nothing.
    e.preventDefault();
    const goToNote = () => {
      try {
        Promise.resolve(view.goTo(href)).catch(() => {});
      } catch { /* */ }
    };
    Promise.resolve(doc).then((d) => {
      const el = d ? pick(d) : null;
      if (el) showFootnoteClonePopup(el.cloneNode(true));
      else goToNote();
    }).catch(goToNote);
    return true;
  }

  function wireFootnotes() {
    if (!view?.book) return;
    footnoteHandler = new FootnoteHandler();
    footnoteHandler.addEventListener('render', ({ detail }) => {
      const fnView = detail.view;
      if (!fnView) return;
      const shell = ensureFootnoteShell();
      shell.body.replaceChildren(fnView);
      try {
        fnView.renderer?.setAttribute?.('flow', 'scrolled');
        syncReaderGoogleFont(fnView.renderer?.getContents?.()?.[0]?.doc).then(() => {
          fnView.renderer?.setStyles?.(getBookCSS());
        });
      } catch (err) {
        console.warn('[reader] footnote styles', err);
      }
      shell.overlay.hidden = false;
      document.body.classList.add('reader-footnote-open');
    });
    view.addEventListener('link', (e) => {
      if (tryOpenSameDocumentFootnote(e)) return;
      if (tryOpenSpineFootnoteClone(e)) return;
      footnoteHandler.handle(view.book, e);
    });
  }

  const readerWiredDocs = new WeakSet();

  function wireDoc(doc) {
    if (readerWiredDocs.has(doc)) return;
    readerWiredDocs.add(doc);

    doc.addEventListener('keydown', handleKeydown);

    let pinchStartDist = 0;
    let pinchStartSize = 0;
    function touchDistPinch(t) { return Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY); }

    /* Тап по ссылке в режиме колонок: foliate на touchmove/touchend листает страницу и
     * перебивает клик; pointerup у нас срабатывает до click и зоны листания тоже мешают.
     * Не вызывать preventDefault на touchmove — иначе WebKit часто шлёт touchcancel, touchend
     * не обрабатывает жест, а synthetic click не вызывается. */
    const LINK_TAP_SLOP = 28;
    let linkTapTouch = null;
    const isFlowPaginated = () => S.layout !== 'scrolled';

    /** Макс. сдвиг пальца для «тапа»; Foliate на touchmove листает при меньшем dx — см. touchmove cancel. */
    const TAP_SLOP_PX = 22;
    const TAP_MAX_MS = 700;
    const TAP_LONG_MS = 480;
    /** Любой touchmove дальше — не тап (иначе после лёгкого drag Foliate touchend + наш тап = двойной сдвиг). */
    const TAP_CANCEL_MOVE_PX = 10;
    let screenTapTrack = null;

    /**
     * Координаты тапа относительно видимого foliate-view + id зоны 3×3.
     * clientX/Y в iframe → page coords через frameElement.
     */
    function tapCoordsInHost(clientX, clientY, doc_) {
      const win = doc_?.defaultView;
      const iframe = win?.frameElement;
      const host = view?.getBoundingClientRect?.();
      if (!iframe || !host?.width) return null;
      const fr = iframe.getBoundingClientRect();
      const px = fr.left + clientX;
      const py = fr.top + clientY;
      const fx = Math.max(0, Math.min(1, (px - host.left) / Math.max(1, host.width)));
      const fy = Math.max(0, Math.min(1, (py - host.top) / Math.max(1, host.height)));
      const el = doc_?.documentElement;
      const wm = (el && win?.getComputedStyle(el).writingMode || 'horizontal-tb').toLowerCase();
      const zone = resolveTapZone9(fx, fy, { verticalWriting: wm.startsWith('vertical') });
      return { fx, fy, zone, pageX: px, pageY: py };
    }

    function clearScreenTapLongPress() {
      if (screenTapTrack?.longTimer) clearTimeout(screenTapTrack.longTimer);
      if (screenTapTrack) screenTapTrack.longTimer = null;
    }

    function armScreenTapLongPress(doc_) {
      clearScreenTapLongPress();
      if (!screenTapTrack) return;
      screenTapTrack.longTimer = setTimeout(() => {
        if (!screenTapTrack || screenTapTrack.longFired) return;
        try {
          const sel = doc_?.getSelection?.();
          if (sel && !sel.isCollapsed && String(sel).trim()) {
            clearScreenTapLongPress();
            screenTapTrack = null;
            return;
          }
        } catch { /* */ }
        screenTapTrack.longFired = true;
        const coords = tapCoordsInHost(screenTapTrack.x, screenTapTrack.y, doc_);
        const zone = coords?.zone || 'mm';
        const action = S.tapZonesLong?.[zone] || 'none';
        screenTapTrack = null;
        runTapAction(action, zone);
      }, TAP_LONG_MS);
    }

    function slopOk(t) {
      return Math.hypot(t.clientX - linkTapTouch.x, t.clientY - linkTapTouch.y) <= LINK_TAP_SLOP;
    }

    /* Любое касание по тексту = пользовательский жест; листание Foliate не всегда доходит до touchend с зонами. */
    doc.addEventListener(
      'touchstart',
      () => {
        void acquireReaderWakeLock();
      },
      { capture: true, passive: true }
    );

    function finishLinkTapFromTouch(e, a) {
      linkTapTouch = null;
      pinchStartDist = 0;
      e.stopImmediatePropagation();
      e.preventDefault();
      queueMicrotask(() => {
        if (a.isConnected) a.click();
      });
    }

    doc.addEventListener('touchstart', e => {
      if (!isFlowPaginated() || e.touches.length !== 1) {
        linkTapTouch = null;
        return;
      }
      const a = e.target.closest?.('a[href]');
      if (!a) {
        linkTapTouch = null;
        return;
      }
      const t = e.touches[0];
      linkTapTouch = { el: a, x: t.clientX, y: t.clientY };
    }, { capture: true, passive: true });

    doc.addEventListener('touchstart', e => {
      if (isFlowPaginated() && e.touches.length === 1 && !e.target.closest?.('a[href]')) {
        const t = e.touches[0];
        screenTapTrack = { x: t.clientX, y: t.clientY, t: Date.now(), longFired: false, longTimer: null };
        armScreenTapLongPress(doc);
      } else {
        clearScreenTapLongPress();
        screenTapTrack = null;
      }
    }, { capture: true, passive: true });

    doc.addEventListener('touchmove', e => {
      if (!isFlowPaginated() || !screenTapTrack || e.touches.length !== 1) return;
      const t = e.touches[0];
      if (Math.hypot(t.clientX - screenTapTrack.x, t.clientY - screenTapTrack.y) > TAP_CANCEL_MOVE_PX) {
        clearScreenTapLongPress();
        screenTapTrack = null;
      }
    }, { capture: true, passive: true });

    /* Короткий тап: только preventDefault — foliate-paginator #onTouchEnd всё равно вызывается и
     * должен отработать (сброс #touchScrolled); при defaultPrevented foliate не делает snap().
     * Нельзя stopImmediatePropagation — иначе #onTouchEnd не выполняется и состояние ломается. */
    doc.addEventListener('touchend', e => {
      if (linkTapTouch) return;
      if (!isFlowPaginated()) return;
      if (isFootnoteOverlayOpen()) return;
      if (!screenTapTrack || e.changedTouches.length !== 1) return;
      if (screenTapTrack.longFired) {
        clearScreenTapLongPress();
        screenTapTrack = null;
        e.preventDefault();
        return;
      }
      const t = e.changedTouches[0];
      if (panelBlocksBookTap(touchToPageY(t.clientY, doc))) {
        clearScreenTapLongPress();
        screenTapTrack = null;
        return;
      }
      const dt = Date.now() - screenTapTrack.t;
      const adx = Math.abs(t.clientX - screenTapTrack.x);
      const ady = Math.abs(t.clientY - screenTapTrack.y);
      if (dt > TAP_MAX_MS || adx > TAP_SLOP_PX || ady > TAP_SLOP_PX) {
        clearScreenTapLongPress();
        screenTapTrack = null;
        return;
      }
      clearScreenTapLongPress();
      const zone = tapCoordsInHost(t.clientX, t.clientY, doc)?.zone || 'mm';
      const action = S.tapZonesShort?.[zone] || 'toggleChrome';
      screenTapTrack = null;
      e.preventDefault();
      runTapAction(action, zone);
    }, { capture: true, passive: false });

    doc.addEventListener('touchcancel', () => {
      clearScreenTapLongPress();
      screenTapTrack = null;
    }, { capture: true, passive: true });

    doc.addEventListener('touchmove', e => {
      if (!linkTapTouch) return;
      if (e.touches.length !== 1) {
        linkTapTouch = null;
        return;
      }
      const t = e.touches[0];
      if (!slopOk(t)) {
        linkTapTouch = null;
        return;
      }
      e.stopImmediatePropagation();
    }, { capture: true, passive: false });

    doc.addEventListener('touchend', e => {
      if (!linkTapTouch) return;
      if (e.changedTouches.length !== 1) {
        linkTapTouch = null;
        return;
      }
      const t = e.changedTouches[0];
      if (!slopOk(t)) {
        linkTapTouch = null;
        return;
      }
      finishLinkTapFromTouch(e, linkTapTouch.el);
    }, { capture: true, passive: false });

    doc.addEventListener('touchcancel', e => {
      if (!linkTapTouch || e.changedTouches.length !== 1) {
        linkTapTouch = null;
        return;
      }
      const t = e.changedTouches[0];
      if (!slopOk(t)) {
        linkTapTouch = null;
        return;
      }
      finishLinkTapFromTouch(e, linkTapTouch.el);
    }, { capture: true, passive: false });

    let pStart = null;
    let pointerDownOnLink = false;
    let pointerLongTrack = null;
    let pointerLongFired = false;

    function clearPointerLongPress() {
      if (pointerLongTrack?.longTimer) clearTimeout(pointerLongTrack.longTimer);
      pointerLongTrack = null;
    }

    function armPointerLongPress(doc_, x, y) {
      clearPointerLongPress();
      pointerLongFired = false;
      pointerLongTrack = { x, y, longTimer: null };
      pointerLongTrack.longTimer = setTimeout(() => {
        if (!pointerLongTrack || pointerLongFired) return;
        try {
          const sel = doc_?.getSelection?.();
          if (sel && !sel.isCollapsed && String(sel).trim()) {
            clearPointerLongPress();
            return;
          }
        } catch { /* */ }
        pointerLongFired = true;
        const zone = tapCoordsInHost(pointerLongTrack.x, pointerLongTrack.y, doc_)?.zone || 'mm';
        const action = S.tapZonesLong?.[zone] || 'none';
        clearPointerLongPress();
        runTapAction(action, zone);
      }, TAP_LONG_MS);
    }

    doc.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      pointerDownOnLink = !!e.target.closest?.('a[href]');
      pStart = { x: e.clientX, y: e.clientY, t: Date.now() };
      pointerLongFired = false;
      if (
        isFlowPaginated()
        && (e.pointerType === 'mouse' || e.pointerType === 'pen')
        && !pointerDownOnLink
      ) {
        armPointerLongPress(doc, e.clientX, e.clientY);
      } else {
        clearPointerLongPress();
      }
    });

    doc.addEventListener('pointermove', e => {
      if (!pointerLongTrack) return;
      if (Math.hypot(e.clientX - pointerLongTrack.x, e.clientY - pointerLongTrack.y) > TAP_CANCEL_MOVE_PX) {
        clearPointerLongPress();
      }
    });

    doc.addEventListener('pointercancel', () => {
      clearPointerLongPress();
    });

    doc.addEventListener('touchstart', e => {
      if (e.touches.length === 2) {
        pinchStartDist = touchDistPinch(e.touches);
        pinchStartSize = S.fontSize;
      }
    }, { passive: true });
    doc.addEventListener('touchmove', e => {
      if (e.touches.length !== 2 || !pinchStartDist) return;
      e.preventDefault();
      const ratio = touchDistPinch(e.touches) / pinchStartDist;
      const dampened = 1 + (ratio - 1) * 0.35;
      const newSize = Math.round(Math.min(48, Math.max(12, pinchStartSize * dampened)));
      if (newSize !== S.fontSize) { S.fontSize = newSize; applySettings(); refreshSettingsUI(); }
    }, { passive: false });
    doc.addEventListener('touchend', () => { pinchStartDist = 0; }, { passive: true });

    doc.addEventListener('pointerup', e => {
      /* Тач: зоны только в capture-touchend (ниже). Иначе pointerup и touchend оба листают —
       * порядок событий между ними не гарантирован (PE + Touch Events). */
      if (e.pointerType === 'touch') {
        pStart = null;
        pointerDownOnLink = false;
        return;
      }
      if (e.pointerType !== 'mouse' && e.pointerType !== 'pen') {
        pStart = null;
        pointerDownOnLink = false;
        clearPointerLongPress();
        return;
      }
      if (!pStart || e.button !== 0) {
        pointerDownOnLink = false;
        clearPointerLongPress();
        return;
      }
      const fromLink = pointerDownOnLink;
      pointerDownOnLink = false;
      const startX = pStart.x, startY = pStart.y, startT = pStart.t;
      const dx = e.clientX - startX, dy = e.clientY - startY, dt = Date.now() - startT;
      pStart = null;
      const longFired = pointerLongFired;
      clearPointerLongPress();
      if (longFired) return;

      const adx = Math.abs(dx), ady = Math.abs(dy);
      /* Мышь: горизонтальный свайп с любого места (как у многих десктоп-ридеров). Перо: только с края — иначе мешает выделению. */
      if (adx > 30 && adx > ady * 2 && dt < 800) {
        if (e.pointerType === 'mouse') {
          goSwipePage(dx);
          void acquireReaderWakeLock();
          return;
        }
        if (e.pointerType === 'pen') {
          const zStart = tapCoordsInHost(startX, startY, doc)?.zone || '';
          if (zStart.endsWith('l') || zStart.endsWith('r')) {
            goSwipePage(dx);
            void acquireReaderWakeLock();
            return;
          }
        }
      }

      if (dt > TAP_MAX_MS || adx > TAP_SLOP_PX || ady > TAP_SLOP_PX) return;
      /* Не отсекаем по getSelection(): после relocate foliate может оставить несвёрнутый range —
       * короткий тап с малым сдвигом уже отфильтрован выше. */
      if (fromLink) return;

      const zone = tapCoordsInHost(e.clientX, e.clientY, doc)?.zone || 'mm';
      runTapAction(S.tapZonesShort?.[zone] || 'toggleChrome', zone);
    });

    /* Клик по полям foliate-view вне iframe (фон колонок) — тоже зоны 3×3. */
    view.addEventListener('click', e => {
      if (!isFlowPaginated()) return;
      if (e.defaultPrevented) return;
      const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
      if (path.some((n) => n && (n.tagName === 'IFRAME' || n.tagName === 'A' || n.tagName === 'BUTTON'
        || n.tagName === 'INPUT' || n.tagName === 'TEXTAREA' || n.tagName === 'SELECT'))) return;
      const host = view.getBoundingClientRect();
      if (!host.width) return;
      const fx = (e.clientX - host.left) / host.width;
      const fy = (e.clientY - host.top) / host.height;
      const zone = resolveTapZone9(fx, fy);
      runTapAction(S.tapZonesShort?.[zone] || 'toggleChrome', zone);
    });

    const WHEEL_FLIP_PX = 28;
    doc.addEventListener('wheel', e => {
      if (S.layout === 'scrolled') return;
      if (e.ctrlKey || e.metaKey) return;
      const dy = e.deltaY;
      const dx = e.deltaX;
      const mag = Math.hypot(dx, dy);
      if (e.deltaMode === 0 && mag < WHEEL_FLIP_PX) return;
      e.preventDefault();
      const dominant = Math.abs(dy) >= Math.abs(dx) ? dy : dx;
      if (dominant > 0) goNextPage();
      else if (dominant < 0) goPrevPage();
      void acquireReaderWakeLock();
    }, { passive: false });

  }

  /* ===== Build TOC ===== */
  function buildToc(toc, depth) {
    if (!toc) return;
    for (const item of toc) {
      tocData.push({ href: item.href, label: fb2TocLabel(item.label, item.href), depth });
      if (item.subitems?.length) buildToc(item.subitems, depth + 1);
    }
  }

  /* ===== Error ===== */
  function showError(msg) {
    bookPagesEl?.classList.add('is-hidden');
    const loginBtn = window.__READER_SAMPLE
      ? '<a href="' + (READER_LITE ? '/lite/login' : '/login') + '" class="tb-btn">' + esc(rt('nav.login')) + '</a>'
      : '';
    readerBody.innerHTML = '<div class="reader-error"><div class="reader-error-title">' + esc(rt('readerJs.errorTitle')) + '</div>' +
      '<div class="reader-error-text">' + esc(msg) + '</div>' +
      '<div style="display:flex;gap:10px;margin-top:12px;flex-wrap:wrap;justify-content:center;">' +
      loginBtn +
      '<a href="' + readerBookPagePath() + '" class="tb-btn">' + esc(rt('readerJs.back')) + '</a></div></div>';
  }

  /* foliate-js reports unreadable/odd book files with cryptic English messages ("Failed to load
     container file", "No package document", "XML parsing error"). Show a clear localized text and
     the way back to the book page (where another format can be downloaded). */
  const DAMAGED_BOOK_ERROR_RE = /Failed to load container file|No package document|Failed to load package document|XML parsing error|invalid (?:epub|zip)|corrupt/i;
  function showBookOpenError(error) {
    const raw = String(error?.message || '');
    if (DAMAGED_BOOK_ERROR_RE.test(raw)) showError(rt('readerJs.bookDamagedText'));
    else showError(raw || rt('readerJs.loadBookFail'));
  }

  /* ===== Reader ext classifier (kept in sync with server utils/book-format.js) ===== */
  function classifyExt(ext) {
    // Strip trailing `.zip` so composite exts like `pdf.zip` / `djvu.zip`
    // (Flibusta wrapper packs) classify as their underlying format.
    const raw = String(ext || '').toLowerCase().replace(/^\./, '');
    const e = raw.replace(/\.zip$/, '');
    if (e === 'pdf') return 'pdf';
    if (e === 'djvu' || e === 'djv') return 'djvu';
    if (e === 'fb2' || e === 'fbz' || e === 'epub' || e === 'mobi' || e === 'azw3' || e === 'kf8' || e === 'cbz') return 'foliate';
    return 'unsupported';
  }

  function isZipMagic(h) {
    return h[0] === 0x50 && h[1] === 0x4b && h[2] === 0x03 && h[3] === 0x04;
  }

  function isSevenZipMagic(h) {
    return h[0] === 0x37 && h[1] === 0x7a && h[2] === 0xbc && h[3] === 0xaf;
  }

  async function inspectZipBookKind(buffer) {
    try {
      const { configure, ZipReader, BlobReader, TextWriter } = await import('/foliate/vendor/zip.js');
      configure({ useWebWorkers: false });
      const reader = new ZipReader(new BlobReader(new Blob([buffer])));
      const entries = await reader.getEntries();
      const mimeEntry = entries.find((entry) => {
        const p = String(entry.filename || '').replace(/\\/g, '/').toLowerCase();
        return p === 'mimetype' || p.endsWith('/mimetype');
      });
      if (mimeEntry) {
        const mime = String(await mimeEntry.getData(new TextWriter())).trim();
        if (mime === 'application/epub+zip') {
          await reader.close();
          return 'epub';
        }
      }
      if (entries.some((entry) => /meta-inf\/container\.xml$/i.test(String(entry.filename || '').replace(/\\/g, '/')))) {
        await reader.close();
        return 'epub';
      }
      const fb2Entry = entries.find((entry) => /\.fb2$/i.test(String(entry.filename || '')));
      if (fb2Entry) {
        await reader.close();
        return 'fb2.zip';
      }
      await reader.close();
    } catch {
      /* fall through */
    }
    return null;
  }

  /** Определяет реальный формат по содержимому — важно, если ext в URL/профиле неверный. */
  async function sniffBookExt(buffer, fallbackExt) {
    const raw = String(fallbackExt || 'fb2').toLowerCase().replace(/^\./, '');
    const fb = raw === 'zip' ? 'zip' : raw.replace(/\.zip$/, '');
    if (!buffer || buffer.byteLength < 4) return fb || 'fb2';
    const h = new Uint8Array(buffer);
    if (h[0] === 0x25 && h[1] === 0x50 && h[2] === 0x44 && h[3] === 0x46) return 'pdf';
    if (isSevenZipMagic(h)) {
      if (fb.includes('epub')) {
        throw new Error(
          'EPUB сохранён в формате 7z. Скачайте книгу заново — сервер перепакует файл в EPUB (ZIP).',
        );
      }
      return fb || 'fb2';
    }
    if (isZipMagic(h)) {
      const zipKind = await inspectZipBookKind(buffer);
      if (zipKind) return zipKind;
      if (fb.includes('epub')) return 'epub';
      if (fb === 'fb2' || fb === 'fbz' || fb === 'zip' || raw === 'fb2.zip') return 'fb2.zip';
      if (fb.includes('mobi') || fb.includes('azw')) return fb;
      // Comic book: Foliate picks its comic path by the `.cbz` file name (it was opened as EPUB and failed).
      if (fb === 'cbz') return 'cbz';
      return 'epub';
    }
    const sample = new TextDecoder('utf-8', { fatal: false }).decode(buffer.slice(0, Math.min(buffer.byteLength, 512)));
    if (sample.includes('FictionBook') || /<\?xml/i.test(sample)) return 'fb2';
    return fb || 'fb2';
  }

  /**
   * PDF/DJVU are not supported by foliate-js. For PDF we fall back to the
   * browser's native PDF viewer (same-origin iframe, which Chrome/Edge/Firefox
   * render via their built-in viewer). For DJVU — no browser has a native
   * renderer, so we show a clear "download to read" banner instead of the
   * cryptic "Failed to load container file" message from foliate-js.
   */
  function showUnsupportedBanner(kind) {
    bookPagesEl?.classList.add('is-hidden');
    const downloadHref = globalThis.downloadBookPath ? globalThis.downloadBookPath(bookId) : `/download/${encodeURIComponent(bookId)}`;
    const title = kind === 'djvu' ? rt('readerJs.djvuUnsupportedTitle') : rt('readerJs.unsupportedTitle');
    const text = kind === 'djvu' ? rt('readerJs.djvuUnsupportedText') : rt('readerJs.unsupportedText');
    readerBody.innerHTML =
      '<div class="reader-error">' +
      '<div class="reader-error-title">' + esc(title) + '</div>' +
      '<div class="reader-error-text">' + esc(text) + '</div>' +
      '<div style="display:flex;gap:10px;margin-top:14px;flex-wrap:wrap;">' +
      '<a href="' + downloadHref + '" class="tb-btn" download>' + esc(rt('readerJs.download')) + '</a>' +
      '<a href="' + readerBookPagePath() + '" class="tb-btn">' + esc(rt('readerJs.back')) + '</a>' +
      '</div></div>';
  }

  /* ===== Main ===== */
  async function loadBook() {
    stopReaderTts();
    invalidateBookPageCache();
    bookPagesEl?.classList.add('is-hidden');
    closeReaderFootnote();
    footnoteHandler = null;

    // Branch on book type: foliate-js doesn't handle PDF/DJVU. For PDF we let
    // the browser's native PDF viewer render the file; for DJVU we surface a
    // clear download prompt (no browser has a native DJVU renderer).
    const kind = classifyExt(bookExt);
    const sampleExt = bookExt.toLowerCase() === 'epub' ? 'epub' : 'fb2';
    const contentSuffix = window.__READER_SAMPLE ? 'content/sample.' + sampleExt : 'content/book.' + bookExt.toLowerCase();
    const url = globalThis.apiBookPath
      ? globalThis.apiBookPath(bookId, contentSuffix)
      : `/api/books/${encodeURIComponent(bookId)}/${contentSuffix}`;

    if (kind === 'pdf') {
      readerBody.innerHTML = '<iframe class="reader-pdf-frame" src="' + url + '" title="PDF"></iframe>';
      return;
    }
    if (kind === 'djvu') {
      showUnsupportedBanner('djvu');
      return;
    }
    if (kind === 'unsupported') {
      showUnsupportedBanner('generic');
      return;
    }

    const contentFetchPromise = fetch(url, { credentials: 'same-origin' });
    const savedPositionPromise = loadSavedPosition();
    const res = await contentFetchPromise;
    if (!res.ok && window.__READER_SAMPLE && (res.status === 422 || res.status === 401)) throw new Error(rt('book.sampleUnavailable'));
    if (!res.ok) throw new Error(rtp('readerJs.loadError', { status: res.status }));
    const buffer = await res.arrayBuffer();
    const effectiveExt = await sniffBookExt(buffer, bookExt);
    effectiveBookExt = effectiveExt;
    const file = new File([buffer], 'book.' + effectiveExt.toLowerCase());

    view = document.createElement('foliate-view');
    readerBody.replaceChildren(view);
    await view.open(file);
    view.renderer.addEventListener('book-end', () => { if (!isFinishDialogOpen()) void openFinishDialog(); });

      fb2FlatToc = isFb2Active() ? flattenTocForSeek(view.book?.toc) : [];
      window.__READER_FB2_FLAT_TOC__ = flatTocForPrompt();

    view.renderer.setAttribute('flow', layoutMode() === 'scrolled' ? 'scrolled' : 'paginated');
    applyRendererLayout();
    await syncReaderGoogleFont();
    applyBookStyles();

    view.addEventListener('load', ({ detail: { doc, index } }) => {
      if (!readerTts?.isAdvancingSection()) stopReaderTts();
      if (doc && index != null) docIndexMap.set(doc, index);
      void applySectionStyles(doc);
      wireDoc(doc);
      wireSelection(doc);
    });

    wireViewAnnotations();
    wireFootnotes();

    view.addEventListener('relocate', ({ detail }) => {
      const loc = view.lastLocation || detail;
      const payload = positionFromLocation(loc);
      const why = detail.reason;
      if (!seekBarUserActive) {
        setProgressFromFraction(payload.fraction, loc.tocItem ?? detail.tocItem);
      }
      updateBookPageDisplay(loc);
      updateFinishCue();
      if (
        !seekBarUserActive
        && (
          payload.position
          || payload.fb2Href
          || payload.fraction > 0
          || Number.isFinite(Number(payload.sectionIndex))
        )
      ) {
        savePositionPayload(payload, why);
      }
      if (why === 'snap' || why === 'page' || why === 'navigation') {
        try { view.deselect?.(); } catch { /* */ }
        hideSelMenu();
        activeSel = null;
      }
    });

    if (view.book?.toc) { tocData = []; buildToc(view.book.toc, 1); }
    renderTocTab(); updateTocBtnState();

    await positionSaveSuppression.run(async () => {
      const urlPos = new URLSearchParams(location.search).get('pos');
      const saved = await savedPositionPromise;
      const restoreTarget = await resolveCrossDevicePositionOnOpen(saved, urlPos);
      await restoreReadingPosition(restoreTarget, urlPos);
      await waitForLayoutSettled(2000);
      updateFinishCue();
      await maybeShowDeferredCrossDevicePrompt();
    });
    clearTimeout(chromeTimer);
    setChromeVisible(false);
    void acquireReaderWakeLock();
  }

  /* Две колонки: при ресайзе окна пересчитать ширину колонки (без лишнего saveSettings). */
  let resizeTimer = null;
  function onViewportResize() {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(async () => {
      if (!view?.renderer) return;
      await positionSaveSuppression.run(async () => {
        applyRendererLayout();
        if (view.lastLocation) updateBookPageDisplay(view.lastLocation);
        await waitForLayoutSettled(1500);
        updateFinishCue();
      });
    }, 120);
  }
  window.addEventListener('resize', onViewportResize);
  window.visualViewport?.addEventListener('resize', onViewportResize);

  /* ===== Boot ===== */
  applySettings();

  async function pollOpenBookPosition() {
    if (!READER_AUTH || window.__READER_SAMPLE) return;
    if (document.visibilityState === 'hidden') return;
    if (crossDevicePromptPromise || pendingCrossDevicePrompt) return;
    if (!view) return;
    try {
      const saved = await loadSavedPosition();
      if (!saved) return;
      const localCtx = readPosSeenCtx();
      if (!shouldPromptLiveCrossDevice(readerSessionId, localCtx, saved)) return;
      writePosSeenCtx(observeServerConflict(localCtx, saved));
      pendingCrossDevicePrompt = { saved, localCtx };
      await positionSaveSuppression.run(() => maybeShowDeferredCrossDevicePrompt());
    } catch {
      /* ignore poll errors */
    }
  }

  const OPEN_BOOK_POSITION_POLL_MS = 15_000;
  if (READER_AUTH && !window.__READER_SAMPLE) {
    setInterval(() => { void pollOpenBookPosition(); }, OPEN_BOOK_POSITION_POLL_MS);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') void pollOpenBookPosition();
    });
  }
  (async () => {
    try {
      const bookmarksPromise = loadBookmarks().then(() => {
        renderBmTab();
      });
      const annotationsPromise = loadAnnotations().then(() => {
        if (view) applyAllAnnotations();
        if (activePanelTab === 'notes') renderNotesTab();
      });
      await loadBook();
      applyAllAnnotations();
      finishReaderLoading();
      void bookmarksPromise;
      void annotationsPromise;
    } catch (e) {
      console.error(e);
      finishReaderLoading();
      showBookOpenError(e);
    }
  })();
