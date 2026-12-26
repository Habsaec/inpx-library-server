  /* ===== TOC ===== */
  function updateTocHighlight() { document.querySelectorAll('.toc-item').forEach(el => el.classList.toggle('is-active', !!currentTocHref && el.dataset.tocHref === currentTocHref)); }
  function getTocIdx() { return tocData.findIndex(i => i.href === currentTocHref); }
  /* Докрутить оглавление к текущей главе — после того как панель стала видимой (scrollIntoView в скрытом контейнере не работает). */
  function scrollTocToCurrent() {
    const el = $('toc-content')?.querySelector('.toc-item.is-active');
    if (!el) return;
    requestAnimationFrame(() => { try { el.scrollIntoView({ block: 'center' }); } catch { /* */ } });
  }
  function updateTocBtnState() { const i = getTocIdx(); if (tocPrevBtn) tocPrevBtn.disabled = i <= 0; if (tocNextBtn) tocNextBtn.disabled = i === -1 || i >= tocData.length - 1; }
  function goTocIdx(i) { const item = tocData[i]; if (!item || !view) return; view.goTo(item.href).catch(console.error); if (panelOverlay.classList.contains('is-open') && activePanelTab === 'toc') closePanel(); }

  function renderTocTab() {
    const c = $('toc-content'); if (!c) return;
    if (!tocData.length) { c.innerHTML = '<div class="bm-empty">' + esc(rt('readerJs.tocNotFound')) + '</div>'; updateTocBtnState(); return; }
    const q = (tocSearchInput?.value || '').trim().toLowerCase();
    const items = q ? tocData.filter(i => (i.label || '').toLowerCase().includes(q)) : tocData;
    if (!items.length) { c.innerHTML = '<div class="bm-empty">' + esc(rt('readerJs.tocEmpty')) + '</div>'; updateTocBtnState(); return; }
    let h = '<ul class="toc-list">';
    items.forEach(i => { h += '<li class="toc-item toc-item-depth-' + (i.depth || 1) + '" data-toc-href="' + esc(i.href) + '" tabindex="0">' + esc(i.label) + '</li>'; });
    h += '</ul>';
    c.innerHTML = h;
    c.querySelectorAll('.toc-item').forEach(el => {
      const go = () => { if (view) view.goTo(el.dataset.tocHref).catch(console.error); closePanel(); };
      el.addEventListener('click', go);
      el.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } });
    });
    updateTocHighlight(); updateTocBtnState();
    if (!q && panelOverlay.classList.contains('is-open') && activePanelTab === 'toc') scrollTocToCurrent();
  }

  /* ===== Panel ===== */
  function getPanelMeta(tab) {
    return {
      settings: { kicker: rt('readerJs.panelSettings'), title: rt('readerJs.panelSettingsTitle') },
      toc: { kicker: rt('readerJs.panelTocKicker'), title: rt('readerJs.panelTocTitle') },
      bookmarks: { kicker: rt('readerJs.panelBmKicker'), title: rt('readerJs.panelBmTitle') },
      search: { kicker: rt('readerJs.panelSearchKicker'), title: rt('readerJs.panelSearchTitle') },
      notes: { kicker: rt('readerJs.panelNotesKicker'), title: rt('readerJs.panelNotesTitle') }
    }[tab] || { kicker: '', title: '' };
  }
  const triggerMap = { settings: $('btn-settings'), toc: $('btn-toc'), search: $('btn-search') };

  function refreshTriggers() {
    Object.entries(triggerMap).forEach(([k, el]) => {
      if (!el) return;
      const on = panelOverlay.classList.contains('is-open') && activePanelTab === k;
      el.classList.toggle('is-active', on);
    });
  }
  let panelHistoryPushed = false;
  function openPanel(tab) {
    const t = tab || 'toc';
    hideSelMenu();
    if (panelOverlay.classList.contains('is-open') && activePanelTab === t) { closePanel(); return; }
    const wasOpen = panelOverlay.classList.contains('is-open');
    document.body.classList.remove('quick-open');
    panelOverlay.classList.add('is-open');
    switchTab(t);
    syncPanelChrome(t);
    refreshTriggers();
    if (!wasOpen && !panelHistoryPushed) { history.pushState({ readerPanel: true }, ''); panelHistoryPushed = true; }
  }
  function closePanelDirect() {
    cancelShortcutCapture();
    panelOverlay.classList.remove('is-open', 'panel-mobile', 'panel-settings-mode');
    refreshTriggers();
    clearTimeout(chromeTimer);
    setChromeVisible(false);
    if (activePanelTab === 'search') { try { view?.clearSearch?.(); } catch { /* */ } }
  }
  function closePanel() {
    if (!panelOverlay.classList.contains('is-open')) return;
    closePanelDirect();
    if (panelHistoryPushed) {
      const steps = settingsPageHistory ? 2 : 1;
      panelHistoryPushed = false;
      settingsPageHistory = false;
      history.go(-steps);
    }
  }
  function switchTab(tab) {
    activePanelTab = tab;
    panelOverlay.classList.toggle('is-settings', tab === 'settings');
    syncPanelMobileMode(tab);
    panelTabs.forEach(t => {
      const active = t.dataset.tab === tab;
      t.classList.toggle('is-active', active);
      t.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    panelBodies.forEach(b => { b.hidden = b.dataset.panelTab !== tab; });
    const pm = getPanelMeta(tab);
    if (panelKickerEl) panelKickerEl.textContent = pm.kicker;
    if (panelTitleEl) panelTitleEl.textContent = pm.title;
    refreshTriggers();
    syncPanelChrome(tab);
    if (tab === 'settings') showSettingsPage('', { push: false });
    if (tab === 'bookmarks') renderBmTab();
    if (tab === 'notes') renderNotesTab();
    if (tab === 'toc') scrollTocToCurrent();
    if (tab === 'search') {
      const inp = $('book-search-input');
      if (inp) setTimeout(() => { try { inp.focus(); } catch { /* */ } }, 60);
    }
  }
  panelOverlay.addEventListener('click', e => {
    if (!mobileMq.matches && e.target === panelOverlay) closePanel();
  });
  $('panel-backdrop')?.addEventListener('click', closePanel);
  $('panel-close')?.addEventListener('click', closePanel);
  panelTabs.forEach(t => t.addEventListener('click', () => switchTab(t.dataset.tab)));
  mobileMq.addEventListener('change', () => {
    if (!panelOverlay.classList.contains('is-open')) return;
    syncPanelMobileMode();
    syncPanelChrome();
  });

  /* ===== Settings sheet: list of sections → one section page (AlReader-style) =====
   * The root lists sections with their current values; a section opens as its own page
   * with a back arrow in the panel header (and a history entry, so Android back returns
   * to the list instead of closing the sheet). Sliders get − / + buttons (enhanceRangeSteppers). */
  const settingsRoot = $('rs-root');
  const settingsPages = document.querySelectorAll('.rs-page');
  const panelBackBtn = $('panel-back');
  let settingsPage = '';
  let settingsPageHistory = false;

  function showSettingsPage(name, { push = true } = {}) {
    const page = name ? document.querySelector(`.rs-page[data-rs-page="${name}"]`) : null;
    if (name !== 'controls') cancelShortcutCapture();
    settingsPage = page ? name : '';
    if (settingsRoot) settingsRoot.hidden = Boolean(page);
    settingsPages.forEach((p) => { p.hidden = p !== page; });
    if (panelBackBtn) panelBackBtn.hidden = !page;
    if (panelTitleEl && activePanelTab === 'settings') {
      panelTitleEl.textContent = page ? page.dataset.rsTitle : getPanelMeta('settings').title;
    }
    if (page) {
      const setupRanges = () => {
        enhanceRangeSteppers(page);
        page.querySelectorAll('input[type="range"]').forEach(guardRangeSliderTouchScroll);
      };
      if (name === 'tts') void ensureReaderTts().then((tts) => {
        tts?.onSettingsOpen();
        setupRanges();
      });
      else setupRanges();
      if (push && panelHistoryPushed && !settingsPageHistory) {
        history.pushState({ readerSettingsPage: true }, '');
        settingsPageHistory = true;
      }
    } else {
      refreshSettingsSummaries();
    }
    const body = (page || settingsRoot)?.closest('.panel-body');
    if (body) body.scrollTop = 0;
  }
  function settingsBack() {
    if (settingsPageHistory) { history.back(); return; }
    showSettingsPage('');
  }
  function openSettingsPage(name) {
    if (!panelOverlay.classList.contains('is-open') || activePanelTab !== 'settings') openPanel('settings');
    showSettingsPage(name);
  }
  document.querySelectorAll('[data-rs-open]').forEach((b) => b.addEventListener('click', () => showSettingsPage(b.dataset.rsOpen)));
  panelBackBtn?.addEventListener('click', settingsBack);
  document.querySelectorAll('[data-quick-tab]').forEach((b) => b.addEventListener('click', () => openPanel(b.dataset.quickTab)));

  /** − / + around every settings slider: exact steps without dragging (essential on e-ink, where ranges are hidden). */
  function stepRange(slider, dir) {
    if (slider.disabled) return;
    const step = Number(slider.step) || 1;
    const decimals = (String(slider.step).split('.')[1] || '').length;
    const next = Math.min(Number(slider.max), Math.max(Number(slider.min), Number(slider.value) + dir * step));
    slider.value = next.toFixed(decimals);
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    slider.dispatchEvent(new Event('change', { bubbles: true }));
  }
  function enhanceRangeSteppers(root) {
    root.querySelectorAll('input[type="range"]').forEach((slider) => {
      if (slider.dataset.stepper) return;
      slider.dataset.stepper = '1';
      const label = slider.getAttribute('aria-label') || '';
      const make = (dir) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'rs-step-btn';
        b.textContent = dir < 0 ? '−' : '+';
        b.setAttribute('aria-label', `${label} ${dir < 0 ? '−' : '+'}`.trim());
        b.addEventListener('click', () => stepRange(slider, dir));
        return b;
      };
      slider.before(make(-1));
      const val = slider.nextElementSibling?.classList.contains('rs-val') ? slider.nextElementSibling : slider;
      val.after(make(1));
    });
  }

  function tapZonesCustomized() {
    return JSON.stringify(S.tapZonesShort) !== JSON.stringify(defaultTapZonesShort())
      || JSON.stringify(S.tapZonesLong) !== JSON.stringify(defaultTapZonesLong());
  }
  function refreshSettingsSummaries() {
    const set = (key, text) => {
      const el = document.querySelector(`[data-rs-summary="${key}"]`);
      if (el) el.textContent = text;
    };
    const fontLabel = S.usePublisherFont ? rt('reader.publisherFont') : ($('rs-font-family')?.selectedOptions?.[0]?.textContent || '');
    set('text', [fontLabel, S.fontSize].filter(Boolean).join(', '));
    set('look', READER_LITE ? '' : rt(`reader.theme.${S.theme}`));
    set('page', rt({ paginated: 'reader.layoutPaginated', dual: 'reader.layoutDual', scrolled: 'reader.layoutScrolled' }[S.layout] || 'reader.layoutPaginated'));
    set('controls', rt((tapZonesCustomized() || isShortcutsCustomized(S.shortcuts)) ? 'readerJs.zonesCustom' : 'readerJs.zonesDefault'));
    set('tts', `${Number(S.ttsRate || 1).toFixed(2).replace(/0$/, '')}×`);
    const mode = S.einkMode || 'auto';
    set('eink', rt(`reader.einkMode.${mode}`) + (mode === 'auto' && isEinkModeActive() ? ` · ${rt('readerJs.einkActive')}` : ''));
  }

  /* Back gesture / back button: section page → settings list; otherwise closes the panel */
  window.addEventListener('popstate', () => {
    if (settingsPageHistory) {
      settingsPageHistory = false;
      if (panelOverlay.classList.contains('is-open') && activePanelTab === 'settings') {
        showSettingsPage('', { push: false });
        return;
      }
    }
    if (panelOverlay.classList.contains('is-open')) {
      panelHistoryPushed = false;
      closePanelDirect();
    }
  });

  /* ===== Settings controls ===== */
  function setRangeFromClientX(slider, clientX) {
    const rect = slider.getBoundingClientRect();
    if (!rect.width) return;
    const pct = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const min = Number(slider.min);
    const max = Number(slider.max);
    const step = Number(slider.step) || 1;
    let val = min + pct * (max - min);
    val = min + Math.round((val - min) / step) * step;
    val = Math.max(min, Math.min(max, val));
    const stepText = String(step);
    const decimals = stepText.includes('.') ? (stepText.split('.')[1]?.length || 0) : 0;
    const str = decimals ? val.toFixed(decimals) : String(Math.round(val));
    if (slider.value !== str) {
      slider.value = str;
      slider.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }

  /**
   * На таче вертикальный свайп по ползунку = прокрутка панели, не смена значения.
   * Откат value в capture ДО bubble applySettings — иначе визуально «как было»,
   * а настройка уже записана. Меняем только после явного горизонтального drag.
   */
  function guardRangeSliderTouchScroll(slider) {
    if (!isTouch.matches || slider.dataset.scrollGuardWired) return;
    slider.dataset.scrollGuardWired = '1';
    let startX = 0;
    let startY = 0;
    let startVal = '';
    let mode = 'idle'; // idle | pending | scroll | slide

    const restore = () => {
      if (slider.value !== startVal) slider.value = startVal;
    };

    slider.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) return;
      const t = e.touches[0];
      startX = t.clientX;
      startY = t.clientY;
      startVal = slider.value;
      mode = 'pending';
      queueMicrotask(() => {
        if (mode === 'pending' || mode === 'scroll') restore();
      });
    }, { capture: true, passive: true });

    slider.addEventListener('input', () => {
      if (mode === 'pending' || mode === 'scroll') restore();
    }, { capture: true });

    slider.addEventListener('change', () => {
      if (mode === 'pending' || mode === 'scroll') restore();
    }, { capture: true });

    slider.addEventListener('touchmove', (e) => {
      if (mode !== 'pending' && mode !== 'slide') return;
      if (e.touches.length !== 1) return;
      const t = e.touches[0];
      const adx = Math.abs(t.clientX - startX);
      const ady = Math.abs(t.clientY - startY);
      if (mode === 'pending') {
        if (ady > 6 && ady >= adx) {
          mode = 'scroll';
          restore();
          slider.style.pointerEvents = 'none';
          return;
        }
        if (adx > 12 && adx > ady * 1.25) {
          mode = 'slide';
        } else {
          return;
        }
      }
      if (mode === 'slide') setRangeFromClientX(slider, t.clientX);
    }, { passive: true });

    const end = () => {
      if (mode !== 'slide') restore();
      mode = 'idle';
      slider.style.pointerEvents = '';
    };
    slider.addEventListener('touchend', end, { capture: true, passive: true });
    slider.addEventListener('touchcancel', end, { capture: true, passive: true });
  }

  function bindSeg(sel, prop) {
    document.querySelectorAll(sel).forEach(btn => btn.addEventListener('click', () => {
      S[prop] = btn.dataset['set' + prop[0].toUpperCase() + prop.slice(1)];
      applySettings(); refreshSettingsUI();
    }));
  }
  function initSettings() {
    bindSeg('[data-set-theme]', 'theme');
    bindSeg('[data-set-layout]', 'layout');
    bindSeg('[data-set-eink-mode]', 'einkMode');
    const stepFont = (dir) => {
      S.fontSize = Math.min(48, Math.max(12, Number(S.fontSize) + dir));
      applySettings(); refreshSettingsUI();
      scheduleChromeHide();
    };
    $('rq-font-dec')?.addEventListener('click', () => stepFont(-1));
    $('rq-font-inc')?.addEventListener('click', () => stepFont(1));
    /* Theme dots in the tile menu share bindSeg; keep the menu open a little longer after a pick. */
    document.querySelectorAll('.rq-theme-dot').forEach((b) => b.addEventListener('click', () => scheduleChromeHide()));
    const quickEl = $('reader-quick');
    if (quickEl && 'ResizeObserver' in window) {
      new ResizeObserver(() => {
        document.documentElement.style.setProperty('--r-quick-h', `${quickEl.offsetHeight}px`);
      }).observe(quickEl);
    }
    populateFontSelect();
    const fontSel = $('rs-font-family');
    if (fontSel) {
      fontSel.addEventListener('change', () => {
        S.font = fontSel.value;
        if (!(S.font in fontMap)) S.font = defaults.font;
        applySettings();
        refreshSettingsUI();
      });
    }
    document.querySelectorAll('[data-preset]').forEach(b => b.addEventListener('click', () => applyPreset(b.dataset.preset)));
    $('reader-reset-settings')?.addEventListener('click', resetSettings);

    const textColorInput = $('rs-text-color');
    const textColorDefaultBtn = $('rs-text-color-default');
    if (textColorInput) {
      textColorInput.addEventListener('input', () => {
        S.textColor = textColorInput.value;
        applySettings();
      });
    }
    textColorDefaultBtn?.addEventListener('click', () => {
      S.textColor = '';
      applySettings();
      refreshSettingsUI();
    });

    const bgColorInput = $('rs-bg-color');
    const bgColorDefaultBtn = $('rs-bg-color-default');
    if (bgColorInput) {
      bgColorInput.addEventListener('input', () => {
        S.bgColor = bgColorInput.value;
        applySettings();
      });
    }
    bgColorDefaultBtn?.addEventListener('click', () => {
      S.bgColor = '';
      applySettings();
      refreshSettingsUI();
    });

    const linkColorInput = $('rs-link-color');
    const linkColorDefaultBtn = $('rs-link-color-default');
    if (linkColorInput) {
      linkColorInput.addEventListener('input', () => {
        S.linkColor = linkColorInput.value;
        applySettings();
      });
    }
    linkColorDefaultBtn?.addEventListener('click', () => {
      S.linkColor = '';
      applySettings();
      refreshSettingsUI();
    });

    const wire = (id, valId, prop, fmt, parse) => {
      const sl = $(id), vl = $(valId); if (!sl) return;
      sl.value = S[prop]; if (vl) vl.textContent = fmt ? fmt(S[prop]) : S[prop];
      sl.addEventListener('input', () => {
        const raw = Number(sl.value);
        S[prop] = parse ? parse(raw) : (fmt ? Number(raw.toFixed(1)) : raw);
        if (vl) vl.textContent = fmt ? fmt(S[prop]) : S[prop];
        applySettings();
      });
    };
    wire('rs-font-size', 'rs-font-size-val', 'fontSize');
    wire('rs-line-height', 'rs-line-height-val', 'lineHeight', v => Number(v).toFixed(1));
    wire('rs-page-margin', 'rs-page-margin-val', 'pageMargin', v => `${Math.round(v)} px`);
    wire('rs-vertical-margin', 'rs-vertical-margin-val', 'verticalMargin', v => `${Math.round(v)} px`);
    wire('rs-column-gap', 'rs-column-gap-val', 'columnGap', v => `${Math.round(v)}%`);
    wire('rs-column-width', 'rs-column-width-val', 'maxWidth', v => `${Math.round(v)} px`);
    wire('rs-max-block-size', 'rs-max-block-size-val', 'maxBlockSize', v => `${Math.round(v)} px`);
    wire('rs-letter-spacing', 'rs-letter-spacing-val', 'letterSpacing', v => Number(v).toFixed(2), v => Number(v.toFixed(2)));
    wire('rs-paragraph-spacing', 'rs-paragraph-spacing-val', 'paragraphSpacing', v => Number(v).toFixed(2), v => Number(v.toFixed(2)));
    wire('rs-text-indent', 'rs-text-indent-val', 'textIndent', v => `${Number(v).toFixed(1)} em`, v => Number(v.toFixed(1)));

    const fontWeightEl = $('rs-font-weight');
    if (fontWeightEl) {
      fontWeightEl.addEventListener('change', () => {
        const fw = Number(fontWeightEl.value);
        S.fontWeight = [400, 500, 600, 700].includes(fw) ? fw : 400;
        applySettings();
        refreshSettingsUI();
      });
    }

    const bindCheck = (id, key) => {
      const el = $(id);
      if (!el) return;
      el.addEventListener('change', () => {
        S[key] = el.checked;
        applySettings();
        refreshSettingsUI();
      });
    };
    bindCheck('rs-justify', 'justify');
    bindCheck('rs-hyphenate', 'hyphenate');
    bindCheck('rs-publisher-font', 'usePublisherFont');

    const fullWidthEl = $('rs-full-width');
    if (fullWidthEl) {
      fullWidthEl.addEventListener('change', () => {
        if (fullWidthEl.checked) {
          S.maxWidth = 99999;
        } else if (isFullWidth()) {
          S.maxWidth = 720;
        }
        applySettings();
        refreshSettingsUI();
      });
    }

    const chromePinnedEl = $('rs-chrome-pinned');
    if (chromePinnedEl) {
      chromePinnedEl.addEventListener('change', () => {
        S.chromePinned = chromePinnedEl.checked;
        applyChromePinnedLayout({ triggerResize: true, resumeAutohide: !S.chromePinned });
        saveSettings();
        refreshSettingsUI();
      });
    }

    initTapZonesSettings();
    initShortcutsSettings();

    document.querySelectorAll('.panel-body input[type="range"]').forEach(guardRangeSliderTouchScroll);
  }

  function refreshSettingsUI() {
    const toggle = (sel, attr, val) => document.querySelectorAll(sel).forEach(b => b.classList.toggle('is-active', b.dataset[attr] === val));
    toggle('[data-set-theme]', 'setTheme', S.theme);
    toggle('[data-set-layout]', 'setLayout', S.layout);
    toggle('[data-set-eink-mode]', 'setEinkMode', S.einkMode || 'auto');
    const rqFont = $('rq-font-val');
    if (rqFont) rqFont.textContent = String(S.fontSize);
    populateFontSelect();
    const fs = $('rs-font-family');
    if (fs) {
      if (!(S.font in fontMap)) S.font = defaults.font;
      fs.value = S.font;
      fs.disabled = S.usePublisherFont === true;
    }
    const sync = (id, v) => { const el = $(id); if (el) el.value !== undefined ? el.value = v : el.textContent = v; };
    sync('rs-font-size', S.fontSize); sync('rs-font-size-val', S.fontSize);
    sync('rs-line-height', S.lineHeight); sync('rs-line-height-val', Number(S.lineHeight).toFixed(1));
    sync('rs-page-margin', S.pageMargin);
    sync('rs-page-margin-val', `${S.pageMargin} px`);
    sync('rs-vertical-margin', S.verticalMargin);
    sync('rs-vertical-margin-val', `${S.verticalMargin} px`);
    sync('rs-column-gap', S.columnGap);
    sync('rs-column-gap-val', `${S.columnGap}%`);
    sync('rs-max-block-size', S.maxBlockSize);
    sync('rs-max-block-size-val', `${Math.round(S.maxBlockSize)} px`);
    sync('rs-letter-spacing', S.letterSpacing);
    sync('rs-letter-spacing-val', Number(S.letterSpacing).toFixed(2));
    sync('rs-paragraph-spacing', S.paragraphSpacing);
    sync('rs-paragraph-spacing-val', Number(S.paragraphSpacing).toFixed(2));
    sync('rs-text-indent', S.textIndent);
    sync('rs-text-indent-val', `${Number(S.textIndent).toFixed(1)} em`);
    const fwEl = $('rs-font-weight');
    if (fwEl) fwEl.value = String(S.fontWeight || 400);
    const justifyEl = $('rs-justify');
    if (justifyEl) justifyEl.checked = S.justify !== false;
    const hyphenateEl = $('rs-hyphenate');
    if (hyphenateEl) hyphenateEl.checked = S.hyphenate !== false;
    const publisherFontEl = $('rs-publisher-font');
    if (publisherFontEl) publisherFontEl.checked = S.usePublisherFont === true;
    const cwSlider = $('rs-column-width');
    const cwVal = $('rs-column-width-val');
    const fullW = isFullWidth();
    if (cwSlider) {
      cwSlider.disabled = fullW;
      cwSlider.value = fullW ? 720 : Math.min(920, Math.max(480, Number(S.maxWidth) || 720));
    }
    if (cwVal) cwVal.textContent = fullW ? rt('reader.fullWidth') : `${Math.round(S.maxWidth)} px`;
    const fullWidthEl = $('rs-full-width');
    if (fullWidthEl) fullWidthEl.checked = fullW;
    const chromePinnedEl = $('rs-chrome-pinned');
    if (chromePinnedEl) chromePinnedEl.checked = Boolean(S.chromePinned);
    const pagGroup = $('rs-layout-paginated');
    const dualGroup = $('rs-layout-dual');
    const scrolledGroup = $('rs-layout-scrolled');
    if (pagGroup) pagGroup.hidden = S.layout !== 'paginated';
    if (dualGroup) dualGroup.hidden = S.layout !== 'dual';
    if (scrolledGroup) scrolledGroup.hidden = S.layout !== 'scrolled';
    const ap = getActivePreset();
    document.querySelectorAll('[data-preset]').forEach(b => b.classList.toggle('is-active', b.dataset.preset === ap));
    const tcEl = $('rs-text-color');
    if (tcEl) {
      const c = themeColors[S.theme] || themeColors.dark;
      const v = (S.textColor && /^#[0-9A-Fa-f]{6}$/.test(String(S.textColor).trim())) ? S.textColor.trim() : c.fg;
      if (tcEl.value !== v) tcEl.value = v;
    }
    const bgEl = $('rs-bg-color');
    if (bgEl) {
      const c = themeColors[S.theme] || themeColors.dark;
      const v = (S.bgColor && /^#[0-9A-Fa-f]{6}$/.test(String(S.bgColor).trim())) ? S.bgColor.trim() : c.bg;
      if (bgEl.value !== v) bgEl.value = v;
    }
    const lcEl = $('rs-link-color');
    if (lcEl) {
      const v = getEffectiveLinkColor();
      if (lcEl.value !== v) lcEl.value = v;
    }
    refreshTapZonesUi();
    refreshShortcutsUi();
    updateSeekbar();
    updateDayNightButton();
    readerTts?.refreshSettingsUi();
    refreshSettingsSummaries();
  }

  /* ===== TTS (read aloud): lazy-loaded on first TTS interaction from /reader-shared/reader-tts.js ===== */
  let readerTtsPromise = null;
  function ensureReaderTts() {
    if (readerTts) return Promise.resolve(readerTts);
    if (readerTtsPromise) return readerTtsPromise;
    readerTtsPromise = import('/reader-shared/reader-tts.js')
      .then((mod) => {
        if (typeof mod.normalizeTtsSettings === 'function') mod.normalizeTtsSettings(S);
        readerTts = mod.createReaderTts({
          getView: () => view,
          getSettings: () => S,
          saveSettings,
          toast,
          locale: rLocale,
          getChapterLabel: () => ftChapter?.textContent || '',
          getSelectionRange: () => activeSel?.range || null,
          onReadFromSelection: () => {
            hideSelMenu();
            try { activeSel?.doc?.getSelection?.()?.removeAllRanges?.(); } catch { /* */ }
            activeSel = null;
          },
          onBeforeStart: () => {
            try { view?.deselect?.(); } catch { /* */ }
            hideSelMenu();
            activeSel = null;
            initReaderMediaSessionHandlers();
            setChromeVisible(false);
          },
          onSpeechStart: () => { void startTtsKeepalivePlayback(); },
          /* Пока страница скрыта, Chrome/Android отменяет фразу без произнесения и всё равно шлёт
             onend/onerror — не продвигаемся; resumeTtsAfterHidden() повторит фразу при возврате. */
          canAdvance: () => document.visibilityState !== 'hidden',
          onStateChange: ({ active, paused }) => {
            ttsChainActive = active;
            ttsPausedByUser = paused;
            if (active && !paused) {
              void acquireReaderWakeLock();
              void startTtsKeepalivePlayback();
              if (document.visibilityState === 'hidden') maintainTtsInBackground();
            } else {
              clearTtsBackgroundMaintain();
              pauseTtsKeepalive();
              releaseReaderWakeLock();
            }
            syncTtsMediaSessionPlayback();
            if (active) syncTtsMediaMetadata();
          },
          openSettings: () => openSettingsPage('tts'),
          afterControl: () => scheduleChromeHide(),
        });
        return readerTts;
      })
      .catch((err) => {
        readerTtsPromise = null;
        console.error('[reader TTS load]', err);
        toast(rt('app.loadFailed') || 'Error');
        return null;
      });
    return readerTtsPromise;
  }

  function startReaderTts(opts) {
    if (readerTts) return readerTts.start(opts);
    return ensureReaderTts().then((tts) => tts?.start(opts));
  }
  function stopReaderTts() { readerTts?.stop(); }
  let ttsBootstrapPending = false;
  function toggleReaderTts() {
    if (readerTts) return readerTts.toggle();
    if (ttsBootstrapPending) return;
    ttsBootstrapPending = true;
    return ensureReaderTts().then((tts) => {
      ttsBootstrapPending = false;
      if (!tts) return;
      tts.toggle();
      scheduleChromeHide();
    });
  }

  /* Once loaded the module handles button clicks itself. */
  $('btn-tts')?.addEventListener('click', (e) => {
    if (readerTts) return;
    e.preventDefault();
    void toggleReaderTts();
  });
  (() => {
    const m = $('reader-sel-menu');
    if (!m || m.querySelector('#rsm-tts')) return;
    const label = rLocale() === 'en' ? 'Read from here' : 'Читать отсюда';
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'rsm-btn';
    b.id = 'rsm-tts';
    b.textContent = label;
    b.title = label;
    const before = m.querySelector('#rsm-copy') || m.querySelector('#rsm-remove');
    if (before) m.insertBefore(b, before);
    else m.appendChild(b);
    b.addEventListener('click', () => {
      const r = activeSel?.range || null;
      hideSelMenu();
      try { activeSel?.doc?.getSelection?.()?.removeAllRanges?.(); } catch { /* */ }
      activeSel = null;
      void startReaderTts(r ? { range: r } : {});
    });
  })();

  /* ===== Toolbar buttons ===== */
  const btnFullscreen = $('btn-fullscreen');
  function toggleFullscreen() {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen?.();
    } else {
      document.exitFullscreen?.();
    }
  }
  function updateFullscreenIcon() {
    if (!btnFullscreen) return;
    const isFs = !!document.fullscreenElement;
    (btnFullscreen.querySelector('.rq-ico') || btnFullscreen).innerHTML = isFs
      ? '<svg viewBox="0 0 24 24"><path d="M8 3v3a2 2 0 01-2 2H3m18 0h-3a2 2 0 01-2-2V3m0 18v-3a2 2 0 012-2h3M3 16h3a2 2 0 012 2v3"/></svg>'
      : '<svg viewBox="0 0 24 24"><path d="M8 3H5a2 2 0 00-2 2v3m18 0V5a2 2 0 00-2-2h-3m0 18h3a2 2 0 002-2v-3M3 16v3a2 2 0 002 2h3"/></svg>';
    btnFullscreen.title = isFs ? rt('readerJs.fullscreenExit') : rt('readerJs.fullscreenEnter');
  }
  if (btnFullscreen && !document.fullscreenEnabled) btnFullscreen.hidden = true;
  btnFullscreen?.addEventListener('click', toggleFullscreen);
  document.addEventListener('fullscreenchange', updateFullscreenIcon);

  $('btn-day-night')?.addEventListener('click', () => {
    toggleDayNightTheme();
    scheduleChromeHide();
  });

  $('btn-settings')?.addEventListener('click', () => openPanel('settings'));
  $('btn-toc')?.addEventListener('click', () => openPanel('toc'));
  $('btn-search')?.addEventListener('click', () => openPanel('search'));
  $('btn-bookmark-add')?.addEventListener('click', addBookmark);
  tocSearchInput?.addEventListener('input', renderTocTab);
  tocPrevBtn?.addEventListener('click', () => goTocIdx(getTocIdx() - 1));
  tocNextBtn?.addEventListener('click', () => goTocIdx(getTocIdx() + 1));
  const bookSearchInput = $('book-search-input');
  if (bookSearchInput) {
    bookSearchInput.addEventListener('input', () => {
      clearTimeout(searchDebounce);
      searchDebounce = setTimeout(() => runBookSearch(bookSearchInput.value), 350);
    });
    bookSearchInput.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); clearTimeout(searchDebounce); runBookSearch(bookSearchInput.value); }
    });
  }
  initAnnotations();
  initSettings();
  refreshSettingsUI();
  refreshTriggers();
  initReaderMediaSessionHandlers();

  /* ===== Keyboard ===== */
  function dispatchShortcutAction(action, e, key) {
    if (action === 'prevPage' || action === 'nextPage') {
      e.preventDefault();
      goPageDirection(resolvePageTurnDirection(action, key, view?.book?.dir === 'rtl'));
      return;
    }
    switch (action) {
      case 'prevChapter':
      case 'nextChapter':
      case 'toggleChrome':
      case 'toc':
      case 'settings':
      case 'bookmark':
      case 'dayNight':
        e.preventDefault();
        runTapAction(action);
        return;
      case 'search':
        e.preventDefault();
        openPanel('search');
        return;
      case 'bookmarks':
        e.preventDefault();
        openPanel('bookmarks');
        return;
      case 'notes':
        e.preventDefault();
        openPanel('notes');
        return;
      case 'fullscreen':
        e.preventDefault();
        toggleFullscreen();
        return;
      case 'ttsToggle':
        e.preventDefault();
        if (e.shiftKey && ttsChainActive) stopReaderTts();
        else toggleReaderTts();
        scheduleChromeHide();
        return;
      case 'ttsPrev':
        e.preventDefault();
        ttsNav.skipBack();
        scheduleChromeHide();
        return;
      case 'ttsNext':
        e.preventDefault();
        ttsNav.skipForward();
        scheduleChromeHide();
        return;
      case 'ttsPrevPara':
        e.preventDefault();
        readerTts?.prevParagraph();
        scheduleChromeHide();
        return;
      case 'ttsNextPara':
        e.preventDefault();
        readerTts?.nextParagraph();
        scheduleChromeHide();
        return;
      default:
        return;
    }
  }

  function handleKeydown(e) {
    if (capturingShortcut) {
      e.preventDefault();
      e.stopPropagation();
      const { action, index } = capturingShortcut;
      if (e.key === 'Escape') {
        cancelShortcutCapture();
        return;
      }
      if ((e.key === 'Backspace' || e.key === 'Delete') && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        if (index >= 0) {
          const cur = Array.isArray(S.shortcuts?.[action]) ? S.shortcuts[action] : [];
          S.shortcuts = { ...S.shortcuts, [action]: cur.filter((_, i) => i !== index) };
          saveSettings();
        }
        capturingShortcut = null;
        refreshShortcutsUi();
        return;
      }
      const key = eventToShortcut(e);
      if (!key) return;
      const curList = Array.isArray(S.shortcuts?.[action]) ? S.shortcuts[action] : [];
      if (curList.includes(key)) {
        capturingShortcut = null;
        refreshShortcutsUi();
        return;
      }
      const conflict = findShortcutConflict(S.shortcuts, action, key);
      const next = { ...S.shortcuts };
      if (conflict) {
        next[conflict] = (Array.isArray(next[conflict]) ? next[conflict] : []).filter((k) => k !== key);
        toast(rtp('reader.shortcuts.reassigned', {
          key: formatShortcutLabel(key),
          action: rt(`reader.shortcutAction.${conflict}`),
        }));
      }
      const updated = [...curList];
      if (index >= 0 && index < updated.length) {
        updated[index] = key;
      } else if (updated.length < MAX_KEYS_PER_ACTION) {
        updated.push(key);
      }
      next[action] = updated;
      S.shortcuts = next;
      capturingShortcut = null;
      saveSettings();
      refreshShortcutsUi();
      return;
    }
    if (isFinishDialogOpen()) {
      if (e.key === 'Escape') { e.preventDefault(); closeFinishDialog(); }
      return;
    }
    if (lookupDialog.open) {
      if (e.key === 'Escape') selectionLookup.close();
      return;
    }
    if (isFootnoteOverlayOpen()) {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeReaderFootnote();
      }
      return;
    }
    if (e.key === 'Escape') {
      const ed = $('reader-note-editor');
      if (ed && ed.classList.contains('is-open')) { closeNoteEditor(); return; }
      const sm = $('reader-sel-menu');
      if (sm && sm.classList.contains('is-open')) { hideSelMenu(); activeSel = null; return; }
      if (settingsPage && panelOverlay.classList.contains('is-open')) { settingsBack(); return; }
      closePanel();
      return;
    }
    if (isEditableShortcutTarget(e.target)) return;
    if (panelOverlay.classList.contains('is-open')) return;
    const key = eventToShortcut(e);
    if (!key) return;
    const matched = findActionForShortcut(S.shortcuts, key, { readerAuth: READER_AUTH });
    if (matched) {
      dispatchShortcutAction(matched, e, key);
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (key === 'h' && Array.isArray(S.shortcuts?.prevPage) && S.shortcuts.prevPage.includes('ArrowLeft')) {
      e.preventDefault();
      goPageDirection(resolvePageTurnDirection('prevPage', 'ArrowLeft', view?.book?.dir === 'rtl'));
      return;
    }
    if (key === 'l' && Array.isArray(S.shortcuts?.nextPage) && S.shortcuts.nextPage.includes('ArrowRight')) {
      e.preventDefault();
      goPageDirection(resolvePageTurnDirection('nextPage', 'ArrowRight', view?.book?.dir === 'rtl'));
    }
  }
  document.addEventListener('keydown', handleKeydown);
