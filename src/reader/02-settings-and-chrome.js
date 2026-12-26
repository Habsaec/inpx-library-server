  /* ===== Settings ===== */
  /* Lightweight TTS setting defaults & normalizer so reader-tts.js (79 KB) loads lazily on first TTS use. */
  const TTS_SETTING_DEFAULTS = Object.freeze({
    ttsRate: 1,
    ttsVoice: '',
    ttsPitch: 1,
    ttsHighlight: 'word',
    ttsHlColor: 'yellow',
    ttsHlStyle: 'fill',
    ttsFollow: true,
    ttsSkipNoteRefs: true,
    ttsParaPause: 0,
    ttsSleepMotion: true,
    ttsSleepMotionLevel: 'medium',
  });
  function normalizeTtsSettings(settings) {
    const d = TTS_SETTING_DEFAULTS;
    const rate = Number(settings.ttsRate);
    settings.ttsRate = Number.isFinite(rate) ? Math.min(3, Math.max(0.5, Math.round(rate * 100) / 100)) : d.ttsRate;
    const pitch = Number(settings.ttsPitch);
    settings.ttsPitch = Number.isFinite(pitch) ? Math.min(2, Math.max(0.5, Math.round(pitch * 100) / 100)) : d.ttsPitch;
    if (typeof settings.ttsVoice !== 'string') settings.ttsVoice = d.ttsVoice;
    if (!['off', 'sentence', 'word'].includes(settings.ttsHighlight)) settings.ttsHighlight = d.ttsHighlight;
    if (!['yellow', 'green', 'blue', 'pink', 'gray'].includes(settings.ttsHlColor)) settings.ttsHlColor = d.ttsHlColor;
    if (!['fill', 'underline'].includes(settings.ttsHlStyle)) settings.ttsHlStyle = d.ttsHlStyle;
    settings.ttsFollow = typeof settings.ttsFollow === 'boolean' ? settings.ttsFollow : d.ttsFollow;
    settings.ttsSkipNoteRefs = typeof settings.ttsSkipNoteRefs === 'boolean' ? settings.ttsSkipNoteRefs : d.ttsSkipNoteRefs;
    const pp = Number(settings.ttsParaPause);
    settings.ttsParaPause = [0, 1, 2].includes(pp) ? pp : d.ttsParaPause;
    settings.ttsSleepMotion = typeof settings.ttsSleepMotion === 'boolean' ? settings.ttsSleepMotion : d.ttsSleepMotion;
    if (!['high', 'medium', 'low'].includes(settings.ttsSleepMotionLevel)) settings.ttsSleepMotionLevel = d.ttsSleepMotionLevel;
    return settings;
  }
  /* Justified text needs workable hyphenation; narrow phone columns space words out instead. */
  const NARROW_READER = window.matchMedia('(max-width: 600px)').matches;
  const defaults = {
    theme: 'sepia', font: 'serif', fontSize: 18, lineHeight: 1.6,
    pageMargin: 32, verticalMargin: 32, columnGap: 7, maxWidth: 99999, maxBlockSize: 1440,
    layout: 'paginated', textColor: '', bgColor: '', linkColor: '',
    justify: !NARROW_READER, hyphenate: true,
    usePublisherFont: false, fontWeight: 400,
    letterSpacing: 0, paragraphSpacing: 0.4, textIndent: 0,
    ...TTS_SETTING_DEFAULTS, chromePinned: false, einkMode: 'auto',
    tapZonesShort: defaultTapZonesShort(),
    tapZonesLong: defaultTapZonesLong(),
    shortcuts: defaultShortcuts(),
  };
  let tapEditMode = 'short';
  let tapEditSelected = 'mm';
  let capturingShortcut = null;
  const SYSTEM_FONTS = {
    serif: { label: 'Georgia', stack: 'Georgia, "Times New Roman", serif' },
    palatino: { label: 'Palatino', stack: '"Palatino Linotype", Palatino, "Book Antiqua", Georgia, serif' },
    times: { label: 'Times New Roman', stack: '"Times New Roman", Times, "Liberation Serif", "Noto Serif", serif' },
    charter: { label: 'Charter', stack: 'Charter, "Bitstream Charter", "Sitka Text", Cambria, Georgia, serif' },
    sans: { label: 'System UI', stack: '-apple-system, BlinkMacSystemFont, system-ui, "Segoe UI", Roboto, sans-serif' },
    verdana: { label: 'Verdana', stack: 'Verdana, Geneva, "DejaVu Sans", sans-serif' },
    arial: { label: 'Arial', stack: 'Arial, Helvetica, "Helvetica Neue", sans-serif' },
    mono: { label: 'Monospace', stack: '"Cascadia Code", "Fira Code", Consolas, "Liberation Mono", monospace' },
  };
  const GOOGLE_FONTS = {
    'gf-pt-serif': { label: 'PT Serif', family: 'PT Serif', weights: '400;700', stack: '"PT Serif", Georgia, serif' },
    'gf-pt-sans': { label: 'PT Sans', family: 'PT Sans', weights: '400;700', stack: '"PT Sans", system-ui, sans-serif' },
    'gf-literata': { label: 'Literata', family: 'Literata', weights: '400;700', stack: '"Literata", Georgia, serif' },
    'gf-merriweather': { label: 'Merriweather', family: 'Merriweather', weights: '400;700', stack: '"Merriweather", Georgia, serif' },
    'gf-noto-serif': { label: 'Noto Serif', family: 'Noto Serif', weights: '400;700', stack: '"Noto Serif", Georgia, serif' },
    'gf-eb-garamond': { label: 'EB Garamond', family: 'EB Garamond', weights: '400;700', stack: '"EB Garamond", Georgia, serif' },
    'gf-spectral': { label: 'Spectral', family: 'Spectral', weights: '400;700', stack: '"Spectral", Georgia, serif' },
    'gf-ibm-plex-serif': { label: 'IBM Plex Serif', family: 'IBM Plex Serif', weights: '400;700', stack: '"IBM Plex Serif", Georgia, serif' },
    'gf-roboto': { label: 'Roboto', family: 'Roboto', weights: '400;700', stack: '"Roboto", system-ui, sans-serif' },
    'gf-fira-sans': { label: 'Fira Sans', family: 'Fira Sans', weights: '400;700', stack: '"Fira Sans", system-ui, sans-serif' },
    'gf-ibm-plex-sans': { label: 'IBM Plex Sans', family: 'IBM Plex Sans', weights: '400;700', stack: '"IBM Plex Sans", system-ui, sans-serif' },
    'gf-commissioner': { label: 'Commissioner', family: 'Commissioner', weights: '400;700', stack: '"Commissioner", system-ui, sans-serif' },
  };
  const fontMap = Object.fromEntries([
    ...Object.entries(SYSTEM_FONTS).map(([k, v]) => [k, v.stack]),
    ...Object.entries(GOOGLE_FONTS).map(([k, v]) => [k, v.stack]),
  ]);
  const loadedGoogleFonts = new Set();
  function googleFontCssUrl(def) {
    const slug = def.family.trim().toLowerCase().replace(/\s+/g, '-');
    return new URL(`/fonts/${slug}.css`, location.origin).href;
  }
  function ensureGoogleFont(key) {
    const def = GOOGLE_FONTS[key];
    if (!def || loadedGoogleFonts.has(key)) return;
    loadedGoogleFonts.add(key);
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = googleFontCssUrl(def);
    document.head.appendChild(link);
  }
  function ensureGoogleFontInDoc(doc, key) {
    const def = GOOGLE_FONTS[key];
    if (!def || !doc?.head) return Promise.resolve();
    const id = `reader-gf-${key}`;
    const existing = doc.getElementById(id);
    if (existing) {
      return existing.dataset.loaded === '1'
        ? (doc.fonts?.ready ?? Promise.resolve())
        : new Promise(resolve => {
          existing.addEventListener('load', () => resolve(doc.fonts?.ready), { once: true });
          existing.addEventListener('error', () => resolve(), { once: true });
        });
    }
    return new Promise(resolve => {
      const link = doc.createElement('link');
      link.id = id;
      link.rel = 'stylesheet';
      link.href = googleFontCssUrl(def);
      link.addEventListener('load', () => {
        link.dataset.loaded = '1';
        resolve(doc.fonts?.ready);
      }, { once: true });
      link.addEventListener('error', () => resolve(), { once: true });
      doc.head.appendChild(link);
    });
  }
  function syncReaderGoogleFont(doc) {
    const key = S.font;
    if (!GOOGLE_FONTS[key]) return Promise.resolve();
    ensureGoogleFont(key);
    const bookDoc = doc || view?.renderer?.getContents?.()?.[0]?.doc;
    if (!bookDoc) return Promise.resolve();
    return ensureGoogleFontInDoc(bookDoc, key);
  }
  function populateFontSelect() {
    const sel = $('rs-font-family');
    if (!sel) return;
    const cur = S.font;
    sel.replaceChildren();
    const addGroup = (label, entries) => {
      const og = document.createElement('optgroup');
      og.label = label;
      for (const [key, def] of entries) {
        const o = document.createElement('option');
        o.value = key;
        o.textContent = def.label;
        og.appendChild(o);
      }
      sel.appendChild(og);
    };
    addGroup(rt('reader.fontSystem'), Object.entries(SYSTEM_FONTS));
    addGroup(rt('reader.fontGoogle'), Object.entries(GOOGLE_FONTS));
    if (!(cur in fontMap)) S.font = defaults.font;
    sel.value = S.font;
  }
  function readerSideMarginPx() {
    return Math.max(0, Math.min(80, Number(S.pageMargin) || 0));
  }
  function readerViewportWidth() {
    return readerBody?.clientWidth ?? innerWidth;
  }
  function readerContentWidth() {
    return Math.max(320, readerViewportWidth() - 2 * readerSideMarginPx());
  }
  function resolveMaxInlineSizePx() {
    const w = readerContentWidth();
    if (layoutMode() === 'dual') return Math.floor(w / 2);
    if (Number(S.maxWidth) >= 9000) return w;
    return Math.max(320, Math.min(Number(S.maxWidth) || 720, w));
  }
  function layoutMode() {
    if (S.layout === 'scrolled') return 'scrolled';
    if (mobileMq.matches) return 'paginated';
    return S.layout;
  }

  function applyRendererLayout() {
    if (!view?.renderer) return;
    invalidateBookPageCache();
    // Fixed layout (CBZ comics): foliate-fxl fits the page itself — paginator margins / columns /
    // side padding pushed the page off-centre and out of the screen (same branch as the Android reader).
    if (view.isFixedLayout) {
      view.style.paddingInline = '0';
      view.style.paddingBlock = '0';
      document.documentElement.classList.add('is-fixed-layout');
      return;
    }
    document.documentElement.classList.remove('is-fixed-layout');
    const side = readerSideMarginPx();
    const gapPct = Math.max(0, Math.min(20, Number(S.columnGap) || 0));
    const vert = Math.max(0, Math.min(96, Number(S.verticalMargin) || 0));
    const mode = layoutMode();
    view.style.boxSizing = 'border-box';
    view.style.paddingInline = side ? `${side}px` : '';
    view.renderer.setAttribute('margin', `${vert}px`);
    // Single-column: gap would add side padding; horizontal margins use paddingInline only.
    view.renderer.setAttribute('gap', mode === 'dual' ? `${gapPct}%` : '0%');
    view.renderer.setAttribute('max-inline-size', `${resolveMaxInlineSizePx()}px`);
    view.renderer.setAttribute('max-column-count', mode === 'dual' ? '2' : '1');
    view.renderer.setAttribute('flow', mode === 'scrolled' ? 'scrolled' : 'paginated');
    if (mode === 'scrolled') {
      view.renderer.setAttribute('max-block-size', `${Math.round(S.maxBlockSize || defaults.maxBlockSize)}px`);
    } else {
      view.renderer.removeAttribute('max-block-size');
    }
  }
  function isFullWidth() {
    return Number(S.maxWidth) >= 9000;
  }
  let S = {};
  function loadSettings() {
    try { S = JSON.parse(localStorage.getItem(SETTINGS_STORAGE_KEY) || '{}'); } catch { S = {}; }
    for (const k of Object.keys(defaults)) if (S[k] === undefined) S[k] = defaults[k];
    if (READER_LITE) {
      S.theme = 'eink';
      S.textColor = '';
      S.bgColor = '';
      if (!localStorage.getItem(SETTINGS_STORAGE_KEY)) {
        S.fontSize = 21;
        S.lineHeight = 1.7;
        S.pageMargin = 24;
        S.font = 'serif';
        S.layout = 'paginated';
        S.textColor = '';
        S.bgColor = '';
      }
    }
    if (!['paginated', 'dual', 'scrolled'].includes(S.layout)) S.layout = defaults.layout;
    if (typeof S.justify !== 'boolean') S.justify = defaults.justify;
    if (typeof S.hyphenate !== 'boolean') S.hyphenate = defaults.hyphenate;
    if (typeof S.usePublisherFont !== 'boolean') S.usePublisherFont = defaults.usePublisherFont;
    if (S.textColor && !/^#[0-9A-Fa-f]{6}$/.test(String(S.textColor).trim())) S.textColor = '';
    if (S.bgColor && !/^#[0-9A-Fa-f]{6}$/.test(String(S.bgColor).trim())) S.bgColor = '';
    if (S.linkColor && !/^#[0-9A-Fa-f]{6}$/.test(String(S.linkColor).trim())) S.linkColor = '';
    if (!(S.font in fontMap)) S.font = defaults.font;
    const pm = Number(S.pageMargin);
    S.pageMargin = Number.isFinite(pm) ? Math.min(80, Math.max(0, Math.round(pm))) : defaults.pageMargin;
    const vm = Number(S.verticalMargin);
    S.verticalMargin = Number.isFinite(vm) ? Math.min(96, Math.max(0, Math.round(vm))) : defaults.verticalMargin;
    const cg = Number(S.columnGap);
    S.columnGap = Number.isFinite(cg) ? Math.min(20, Math.max(0, Math.round(cg))) : defaults.columnGap;
    const mw = Number(S.maxWidth);
    S.maxWidth = Number.isFinite(mw) ? mw : defaults.maxWidth;
    const mbs = Number(S.maxBlockSize);
    S.maxBlockSize = Number.isFinite(mbs) ? Math.min(2400, Math.max(720, Math.round(mbs))) : defaults.maxBlockSize;
    const fw = Number(S.fontWeight);
    S.fontWeight = [400, 500, 600, 700].includes(fw) ? fw : defaults.fontWeight;
    const ls = Number(S.letterSpacing);
    S.letterSpacing = Number.isFinite(ls) ? Math.min(0.2, Math.max(-0.05, ls)) : defaults.letterSpacing;
    const ps = Number(S.paragraphSpacing);
    S.paragraphSpacing = Number.isFinite(ps) ? Math.min(1.5, Math.max(0, ps)) : defaults.paragraphSpacing;
    const ti = Number(S.textIndent);
    S.textIndent = Number.isFinite(ti) ? Math.min(3, Math.max(0, ti)) : defaults.textIndent;
    normalizeTtsSettings(S);
    S.chromePinned = Boolean(S.chromePinned);
    S.tapZonesShort = normalizeTapZones(S.tapZonesShort, defaultTapZonesShort());
    S.tapZonesLong = normalizeTapZones(S.tapZonesLong, defaultTapZonesLong());
    S.shortcuts = normalizeShortcuts(S.shortcuts);
  }
  function saveSettings() { localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(S)); }
  loadSettings();
  const themeColors = {
    dark:  { bg: '#1b1b2f', fg: '#d4cfc4', link: '#8ab4f8' },
    light: { bg: '#faf9f6', fg: '#222',    link: '#1a5fb4' },
    sepia: { bg: '#f4edd5', fg: '#3d3121', link: '#6b4226' },
    night: { bg: '#0d0d0d', fg: '#888',    link: '#5a8ab8' },
    eink:  { bg: '#ffffff', fg: '#000000', link: '#000000' },
  };
  const presets = {
    compact:  { fontSize: 16, lineHeight: 1.45, pageMargin: 20, maxWidth: 680 },
    balanced: { fontSize: 18, lineHeight: 1.6,  pageMargin: 32, maxWidth: 720 },
    relaxed:  { fontSize: 21, lineHeight: 1.8,  pageMargin: 48, maxWidth: 800 },
  };

  function getEffectiveTextColor() {
    const c = themeColors[S.theme] || themeColors.dark;
    const t = S.textColor && String(S.textColor).trim();
    if (t && /^#[0-9A-Fa-f]{6}$/.test(t)) return t;
    return c.fg;
  }

  function getEffectiveBgColor() {
    const c = themeColors[S.theme] || themeColors.dark;
    const t = S.bgColor && String(S.bgColor).trim();
    if (t && /^#[0-9A-Fa-f]{6}$/.test(t)) return t;
    return c.bg;
  }

  function getEffectiveLinkColor() {
    const c = themeColors[S.theme] || themeColors.dark;
    const t = S.linkColor && String(S.linkColor).trim();
    if (t && /^#[0-9A-Fa-f]{6}$/.test(t)) return t;
    if (READER_LITE || S.theme === 'eink') return getEffectiveTextColor();
    return c.link;
  }

  function getBookCSS() {
    const fg = getEffectiveTextColor();
    const bg = getEffectiveBgColor();
    const link = getEffectiveLinkColor();
    const ff = fontMap[S.font] || fontMap.serif;
    const mono = fontMap.mono;
    const align = S.justify !== false ? 'justify' : 'start';
    const hyph = S.hyphenate !== false ? 'auto' : 'manual';
    const pubFont = S.usePublisherFont === true;
    const weight = Number(S.fontWeight) || 400;
    const ls = Number(S.letterSpacing) || 0;
    const ps = Number(S.paragraphSpacing) || 0;
    const ti = Number(S.textIndent) || 0;
    const fontFamilyRule = pubFont ? '' : `
      body, p, div, span, li, td, th, h1, h2, h3, h4, h5, h6, blockquote, dd, dt, em, strong, i, b, u, a, section, article {
        font-family: ${ff} !important;
      }`;
    const text = `
      @namespace epub "http://www.idpf.org/2007/ops";
      html { color: ${fg} !important; background: ${bg} !important; }
      ${fontFamilyRule}
      body { color: ${fg} !important; background: ${bg} !important; font-size: ${S.fontSize}px !important; font-weight: ${weight} !important; letter-spacing: ${ls}em !important; }
      pre, code, kbd, samp { font-family: ${mono} !important; }
      p,li,blockquote,dd,div { line-height: ${S.lineHeight} !important; }
      p { margin-block-start: ${ps}em !important; margin-block-end: 0 !important; text-indent: ${ti}em !important; }
      p:first-child, li p:first-child, blockquote p:first-child { margin-block-start: 0 !important; }
      p,li,blockquote,dd { text-align: ${align}; hyphens: ${hyph}; -webkit-hyphens: ${hyph}; -webkit-hyphenate-limit-before: 3; -webkit-hyphenate-limit-after: 2; -webkit-hyphenate-limit-lines: 2; hanging-punctuation: allow-end last; widows: 2; }
      [align="left"]{text-align:left} [align="right"]{text-align:right} [align="center"]{text-align:center} [align="justify"]{text-align:justify}
      pre { white-space: pre-wrap !important; }
      aside[epub|type~="endnote"],aside[epub|type~="footnote"],aside[epub|type~="note"],aside[epub|type~="rearnote"] { display: none; }
      a { color: ${link} !important; }
      /* Paper-book flow: next chapter continues on the same page. */
      body:not(.notesBodyType) h1,
      body:not(.notesBodyType) section[epub|type~="chapter"],
      body:not(.notesBodyType) div[epub|type~="chapter"],
      body:not(.notesBodyType) article[epub|type~="chapter"],
      body:not(.notesBodyType) section.chapter,
      body:not(.notesBodyType) div.chapter {
        break-before: auto !important;
        -webkit-column-break-before: auto !important;
        page-break-before: auto !important;
      }
      ${READER_LITE ? 'img,svg image { filter: grayscale(100%) contrast(115%) !important; }' : ''}
      ${window.__READER_SAMPLE ? '#inpx-sample-txt > .title, .title:has(+ #inpx-sample-subtitle), .title:has(+ #inpx-sample-subtitle-wrap) { margin-bottom: 0.25em !important; } #inpx-sample-txt > .title h1, .title:has(+ #inpx-sample-subtitle) h1, .title:has(+ #inpx-sample-subtitle-wrap) h1 { margin-bottom: 0 !important; } h1:has(+ .inpx-sample-subtitle), h2:has(+ .inpx-sample-subtitle), h3:has(+ .inpx-sample-subtitle) { margin-bottom: 0.2em !important; } #inpx-sample-subtitle-wrap { margin: 0 !important; padding: 0 !important; } #inpx-sample-txt > h2.subtitle, #inpx-sample-subtitle, p.inpx-sample-subtitle, .inpx-sample-subtitle { text-align: center !important; text-indent: 0 !important; font-size: 0.9em !important; font-weight: 400 !important; font-style: italic !important; opacity: 0.75 !important; margin: 0.25em 0 1.4em !important; margin-block-start: 0.25em !important; margin-block-end: 1.4em !important; } #inpx-sample-end, #inpx-sample-end p, p.inpx-sample-end, .inpx-sample-end { margin-top: 2em !important; margin-block-start: 2em !important; text-align: center !important; text-indent: 0 !important; font-style: italic !important; opacity: 0.85 !important; }' : ''}
    `;
    const gf = GOOGLE_FONTS[S.font];
    if (gf && !pubFont) return [`@import url("${googleFontCssUrl(gf)}");`, text];
    return text;
  }
  function applyBookStyles() {
    if (!view?.renderer) return;
    view.renderer.setStyles?.(getBookCSS());
  }

  function isNightReaderTheme() {
    return S.theme === 'dark' || S.theme === 'night';
  }

  function toggleDayNightTheme() {
    S.theme = isNightReaderTheme() ? 'light' : 'dark';
    applySettings();
    refreshSettingsUI();
    toast(isNightReaderTheme() ? rt('readerJs.nightOn') : rt('readerJs.dayOn'));
  }

  const svgMoon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12.79A9 9 0 1111.21 3 7 7 0 0021 12.79z"/></svg>';
  const svgSun = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/></svg>';

  function updateDayNightButton() {
    const btn = $('btn-day-night');
    if (!btn) return;
    const night = isNightReaderTheme();
    btn.title = night ? rt('readerJs.dayModeBtn') : rt('readerJs.nightModeBtn');
    /* Keep the visible tile label inside the accessible name (axe label-content-name-mismatch). */
    const visible = btn.querySelector('.rq-label')?.textContent?.trim() || '';
    const action = night ? rt('readerJs.enableDayMode') : rt('readerJs.enableNightMode');
    btn.setAttribute('aria-label', visible ? `${action} — ${visible}` : action);
    (btn.querySelector('.rq-ico') || btn).innerHTML = night ? svgSun : svgMoon;
  }

  /**
   * Номера страниц по реальным экранам пагинатора Foliate (один шаг = один «лист» в одноколоннике
   * или разворот в двухколоннике). Неоткрытые главы оцениваются по объёму текста и плотности уже известных секций.
   */
  function updateBookPageDisplay(loc) {
    if (!bookPagesEl || !bookPageLeft || !bookPageRight) return;
    if (!view || view.isFixedLayout) {
      bookPagesEl.classList.add('is-hidden');
      return;
    }
    const r = view.renderer;
    if (!r || r.localName !== 'foliate-paginator') {
      bookPagesEl.classList.add('is-hidden');
      return;
    }
    if (r.scrolled) {
      bookPagesEl.classList.add('is-hidden');
      return;
    }

    const pages = r.pages;
    const page = r.page;
    if (pages == null || page == null || pages < 2) {
      bookPagesEl.classList.add('is-hidden');
      return;
    }

    const contents = r.getContents?.();
    const index = contents?.[0]?.index ?? loc?.section?.current;
    if (index == null || index < 0) {
      bookPagesEl.classList.add('is-hidden');
      return;
    }

    ensureBookPageLayoutKey();
    const tp = Math.max(0, pages - 2);
    const prevTp = sectionPaginatorPages.get(index) ?? 0;
    sectionPaginatorPages.set(index, Math.max(prevTp, tp));

    let screenInSection;
    if (page <= 0) screenInSection = 0;
    else if (page >= pages - 1) screenInSection = tp;
    else screenInSection = Math.min(tp, page - 1);

    const secs = view.book?.sections;
    if (!secs?.length) {
      bookPagesEl.classList.add('is-hidden');
      return;
    }

    const secAt = secs[index];
    const sizeCur = secAt?.size > 0 ? secAt.size : 0;

    function charsPerScreenGuess() {
      let sz = 0;
      let pg = 0;
      for (const [idx, tpp] of sectionPaginatorPages) {
        const s = secs[idx];
        if (!s || s.linear === 'no' || tpp <= 0) continue;
        sz += s.size || 0;
        pg += tpp;
      }
      if (pg > 0 && sz > 0) return sz / pg;
      if (tp > 0 && sizeCur > 0) return sizeCur / tp;
      return 2800;
    }

    function textPagesForSection(j) {
      const s = secs[j];
      if (!s || s.linear === 'no') return 0;
      if (sectionPaginatorPages.has(j)) return sectionPaginatorPages.get(j);
      const sz = s.size || 0;
      if (sz <= 0) return 1;
      const cps = charsPerScreenGuess();
      return Math.max(1, Math.round(sz / cps));
    }

    function sumScreensUpTo(beforeIndex) {
      let sum = 0;
      for (let j = 0; j < beforeIndex; j++) sum += textPagesForSection(j);
      return sum;
    }

    function totalScreensBook() {
      let t = 0;
      for (let j = 0; j < secs.length; j++) t += textPagesForSection(j);
      return Math.max(1, t);
    }

    const globalScreen0 = sumScreensUpTo(index) + screenInSection;
    const totalScreens = totalScreensBook();
    lastBookTotalPages = S.layout === 'dual' ? Math.max(1, totalScreens * 2) : totalScreens;

    bookPagesEl.classList.remove('is-hidden');
    const rtl = view.language?.direction === 'rtl';
    const dual = S.layout === 'dual';

    let leftText;
    let rightText;
    if (dual) {
      const totalDisp = Math.max(1, totalScreens * 2);
      const leftP = 2 * globalScreen0 + 1;
      const rightP = Math.min(totalDisp, 2 * globalScreen0 + 2);
      leftText = String(leftP);
      rightText = String(rightP);
      if (rtl) [leftText, rightText] = [rightText, leftText];
    } else {
      leftText = String(globalScreen0 + 1);
      rightText = String(totalScreens);
      if (rtl) [leftText, rightText] = [rightText, leftText];
    }
    bookPageLeft.textContent = leftText;
    bookPageRight.textContent = rightText;
  }

  /* «Режим E-Ink»: auto = /lite or an e-reader browser (same UA test as the boot script in renderReader). */
  const EINK_UA_RE = /onyx|boox|pocketbook|kindle|kobo|tolino|bigme|meebook|likebook|inkbook|remarkable|supernote|boyue|hisense a[579]/i;
  function isEinkModeActive() {
    if (READER_LITE) return true;
    const mode = S.einkMode || 'auto';
    return mode === 'on' || (mode !== 'off' && EINK_UA_RE.test(navigator.userAgent || ''));
  }
  function applyEinkMode() {
    if (isEinkModeActive()) document.documentElement.dataset.eink = '1';
    else delete document.documentElement.dataset.eink;
  }

  function applySettings() {
    if (READER_LITE) S.theme = 'eink';
    applyEinkMode();
    document.documentElement.dataset.readerTheme = S.theme;
    document.body.dataset.readerTheme = S.theme;
    const bg = getEffectiveBgColor();
    document.body.style.background = bg;
    if (readerBody) readerBody.style.background = bg;
    // Open overlays copy the effective colors inline (custom backgrounds), so they re-sync on every theme change.
    document.dispatchEvent(new CustomEvent('reader-theme-change'));
    applyChromePinnedLayout();
    saveSettings();
    if (view?.renderer) {
      applyRendererLayout();
      applyBookStyles();
      syncReaderGoogleFont().then(() => applyBookStyles());
    }
    updateDayNightButton();
    if (view?.lastLocation) updateBookPageDisplay(view.lastLocation);
  }

  function applyPreset(name) {
    const p = presets[name]; if (!p) return;
    Object.assign(S, p);
    applySettings(); refreshSettingsUI();
  }

  function resetSettings() {
    S = {
      ...defaults,
      tapZonesShort: defaultTapZonesShort(),
      tapZonesLong: defaultTapZonesLong(),
      shortcuts: defaultShortcuts(),
    };
    capturingShortcut = null;
    applySettings(); refreshSettingsUI(); toast(rt('readerJs.settingsReset'));
  }

  function tapActionLabel(action) {
    const key = `reader.tapAction.${action}`;
    const lab = rt(key);
    return lab === key ? action : lab;
  }

  function runTapAction(action, zone = '') {
    if (!action || action === 'none') return;
    void acquireReaderWakeLock();
    switch (action) {
      case 'prevPage':
      case 'nextPage': {
        // The actual zone column decides the spatial arrow, not the action assigned to it.
        // Center/unknown zones have no spatial key and keep the action's logical direction.
        goPageDirection(resolvePageTurnDirection(action, tapZoneSpatialKey(zone), view?.book?.dir === 'rtl'));
        break;
      }
      case 'toggleChrome': toggleChromeFromCenterTap(); break;
      case 'toc': openPanel('toc'); break;
      case 'search': openPanel('search'); break;
      case 'settings': openPanel('settings'); break;
      case 'bookmark': addBookmark(); break;
      case 'dayNight': toggleDayNightTheme(); break;
      case 'tts': toggleReaderTts(); break;
      case 'prevChapter': {
        const i = getTocIdx();
        if (i > 0) goTocIdx(i - 1);
        break;
      }
      case 'nextChapter': {
        const i = getTocIdx();
        if (i >= 0 && i < tocData.length - 1) goTocIdx(i + 1);
        break;
      }
      case 'goto':
        setChromeVisible(true);
        scheduleChromeHide();
        seekBar?.focus?.();
        break;
      default: break;
    }
  }

  function shortActionLabel(action) {
    const full = tapActionLabel(action);
    if (full.length <= 10) return full;
    return full.slice(0, 9) + '…';
  }

  function refreshTapZonesUi() {
    const grid = $('rs-tap-grid');
    const sel = $('rs-tap-action');
    const hint = $('rs-tap-hint');
    if (!grid) return;
    const map = tapEditMode === 'long' ? S.tapZonesLong : S.tapZonesShort;
    if (!grid.dataset.built) {
      grid.dataset.built = '1';
      grid.innerHTML = TAP_ZONE_IDS.map((id) =>
        `<button type="button" class="rs-tap-cell" data-tap-zone="${id}">` +
        `<span class="rs-tap-cell-id">${id}</span>` +
        `<span class="rs-tap-cell-label"></span></button>`
      ).join('');
      grid.addEventListener('click', (e) => {
        const cell = e.target.closest?.('[data-tap-zone]');
        if (!cell) return;
        tapEditSelected = cell.dataset.tapZone;
        refreshTapZonesUi();
        sel?.focus();
      });
    }
    grid.querySelectorAll('[data-tap-zone]').forEach((cell) => {
      const id = cell.dataset.tapZone;
      const action = map?.[id] || 'none';
      cell.classList.toggle('is-selected', id === tapEditSelected);
      const label = cell.querySelector('.rs-tap-cell-label');
      if (label) label.textContent = shortActionLabel(action);
    });
    if (sel) {
      if (!sel.dataset.built) {
        sel.dataset.built = '1';
        sel.hidden = false;
        sel.innerHTML = TAP_ACTIONS
          .map((k) => `<option value="${k}">${esc(tapActionLabel(k))}</option>`)
          .join('');
        sel.addEventListener('change', () => {
          const mapKey = tapEditMode === 'long' ? 'tapZonesLong' : 'tapZonesShort';
          S[mapKey] = { ...S[mapKey], [tapEditSelected]: sel.value };
          saveSettings();
          refreshTapZonesUi();
        });
      }
      sel.value = map?.[tapEditSelected] || 'none';
    }
    if (hint) {
      const zone = String(tapEditSelected || 'mm').toUpperCase();
      hint.textContent = rtp(
        tapEditMode === 'long' ? 'reader.tapZones.hintLong' : 'reader.tapZones.hintShort',
        { zone }
      );
    }
    document.querySelectorAll('[data-tap-edit]').forEach((b) => {
      b.classList.toggle('is-active', b.dataset.tapEdit === tapEditMode);
    });
  }

  function initTapZonesSettings() {
    document.querySelectorAll('[data-tap-edit]').forEach((btn) => {
      btn.addEventListener('click', () => {
        tapEditMode = btn.dataset.tapEdit === 'long' ? 'long' : 'short';
        refreshTapZonesUi();
      });
    });
    $('rs-tap-reset')?.addEventListener('click', () => {
      S.tapZonesShort = defaultTapZonesShort();
      S.tapZonesLong = defaultTapZonesLong();
      saveSettings();
      refreshTapZonesUi();
      toast(rt('reader.tapZones.resetDone'));
    });
    refreshTapZonesUi();
  }

  function cancelShortcutCapture() {
    if (!capturingShortcut) return;
    capturingShortcut = null;
    refreshShortcutsUi();
  }

  function refreshShortcutsUi() {
    const list = $('rs-shortcuts-list');
    if (!list) return;
    const actions = SHORTCUT_ACTIONS.filter((id) => READER_AUTH || !AUTH_ONLY_SHORTCUT_ACTIONS.includes(id));
    if (!list.dataset.built) {
      list.dataset.built = '1';
      list.addEventListener('click', (e) => {
        const bindBtn = e.target.closest?.('[data-shortcut-bind]');
        if (bindBtn) {
          const action = bindBtn.dataset.shortcutBind;
          const index = Number(bindBtn.dataset.shortcutIndex);
          if (capturingShortcut && capturingShortcut.action === action && capturingShortcut.index === index) {
            capturingShortcut = null;
          } else {
            capturingShortcut = { action, index };
          }
          refreshShortcutsUi();
          return;
        }
        const addBtn = e.target.closest?.('[data-shortcut-add]');
        if (addBtn) {
          const action = addBtn.dataset.shortcutAdd;
          capturingShortcut = { action, index: -1 };
          refreshShortcutsUi();
          return;
        }
        const removeBtn = e.target.closest?.('[data-shortcut-remove]');
        if (removeBtn) {
          const action = removeBtn.dataset.shortcutRemove;
          const index = Number(removeBtn.dataset.shortcutIndex);
          if (capturingShortcut && capturingShortcut.action === action) capturingShortcut = null;
          const cur = Array.isArray(S.shortcuts?.[action]) ? S.shortcuts[action] : [];
          S.shortcuts = { ...S.shortcuts, [action]: cur.filter((_, i) => i !== index) };
          saveSettings();
          refreshShortcutsUi();
        }
      });
    }
    const clearLabel = esc(rt('reader.shortcuts.clear'));
    const addLabel = esc(rt('reader.shortcuts.add'));
    const pressLabel = esc(rt('reader.shortcuts.pressKey'));
    list.innerHTML = actions.map((id) => {
      const keys = Array.isArray(S.shortcuts?.[id]) ? S.shortcuts[id] : [];
      const chips = keys.map((k, idx) => {
        const isCap = Boolean(capturingShortcut && capturingShortcut.action === id && capturingShortcut.index === idx);
        return (
          `<span class="rs-shortcut-chip${isCap ? ' is-capturing' : ''}">` +
          `<button type="button" class="rs-shortcut-key${isCap ? ' is-capturing' : ''}" data-shortcut-bind="${id}" data-shortcut-index="${idx}" aria-pressed="${isCap ? 'true' : 'false'}">${isCap ? pressLabel : esc(formatShortcutLabel(k))}</button>` +
          `<button type="button" class="rs-shortcut-chip-remove" data-shortcut-remove="${id}" data-shortcut-index="${idx}" aria-label="${clearLabel}" title="${clearLabel}">×</button>` +
          `</span>`
        );
      }).join('');
      const isAdding = Boolean(capturingShortcut && capturingShortcut.action === id && capturingShortcut.index === -1);
      let tail = '';
      if (isAdding) {
        tail = `<button type="button" class="rs-shortcut-key is-capturing" data-shortcut-bind="${id}" data-shortcut-index="-1" aria-pressed="true">${pressLabel}</button>`;
      } else if (keys.length < MAX_KEYS_PER_ACTION) {
        tail = `<button type="button" class="rs-shortcut-add" data-shortcut-add="${id}" aria-label="${addLabel}" title="${addLabel}">+</button>`;
      }
      return (
        `<div class="rs-shortcut-row" role="listitem" data-shortcut-row="${id}">` +
        `<span class="rs-shortcut-name">${esc(rt(`reader.shortcutAction.${id}`))}</span>` +
        `<div class="rs-shortcut-keys">${chips}${tail}</div>` +
        `</div>`
      );
    }).join('');
  }

  function initShortcutsSettings() {
    $('rs-shortcuts-reset')?.addEventListener('click', () => {
      capturingShortcut = null;
      S.shortcuts = defaultShortcuts();
      saveSettings();
      refreshShortcutsUi();
      toast(rt('reader.shortcuts.resetDone'));
    });
    refreshShortcutsUi();
  }

  function getActivePreset() {
    return Object.entries(presets).find(([, p]) =>
      S.fontSize === p.fontSize && Math.abs(S.lineHeight - p.lineHeight) < 0.05
    )?.[0] || '';
  }

  /* ===== Utilities ===== */
  async function api(method, path, body) {
    const opts = { method, credentials: 'same-origin', headers: {} };
    if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
    const base = globalThis.apiBookPath ? globalThis.apiBookPath(bookId) : `/api/books/${encodeURIComponent(bookId)}`;
    const response = await fetch(base + path, opts);
    let data = null;
    try { data = await response.json(); } catch { /* empty/non-JSON response */ }
    if (!response.ok) {
      const error = new Error(data?.message || ('HTTP ' + response.status));
      error.status = response.status;
      error.data = data;
      throw error;
    }
    return data;
  }
  function esc(s) { const d = document.createElement('div'); d.appendChild(document.createTextNode(s)); return d.innerHTML; }
  let toastTimer = null;
  function toast(msg) { if (!toastEl) return; toastEl.textContent = msg; toastEl.classList.add('is-visible'); clearTimeout(toastTimer); toastTimer = setTimeout(() => toastEl.classList.remove('is-visible'), 2000); }
  const bmDateFmt = new Intl.DateTimeFormat(rLocale() === 'en' ? 'en-US' : 'ru-RU', { dateStyle: 'medium', timeStyle: 'short' });
  function fmtDate(v) { if (!v) return ''; const d = new Date(String(v).replaceAll(' ', 'T') + (String(v).includes('Z') ? '' : 'Z')); return Number.isNaN(d.getTime()) ? String(v) : bmDateFmt.format(d); }

  /* ===== Chrome (toolbar/footer) visibility =====
   * Листание: края страницы; центр — переключить хром (тап мышью, пером или тачем).
   * Горячие клавиши и кнопки в toolbar тоже открывают панели.
   * scheduleChromeHide — продлевает автоскрытие, если chrome уже виден (и панель закрыта). */
  const CHROME_AUTOHIDE_MS = () => (isTouch.matches ? 14000 : 9000);

  const mobileMq = window.matchMedia('(max-width: 640px)');

  function syncPanelMobileMode(tab = activePanelTab) {
    if (!panelOverlay) return;
    panelOverlay.classList.toggle('panel-mobile', mobileMq.matches);
    panelOverlay.classList.toggle('panel-settings-mode', mobileMq.matches && tab === 'settings');
  }

  function touchToPageY(clientY, doc_) {
    const iframe = doc_?.defaultView?.frameElement;
    if (!iframe) return clientY;
    return iframe.getBoundingClientRect().top + clientY;
  }

  function panelBlocksBookTap(pageY) {
    if (!panelOverlay.classList.contains('is-open')) return false;
    if (!mobileMq.matches) return false;
    const panel = panelOverlay.querySelector('.panel');
    if (!panel) return false;
    return pageY >= panel.getBoundingClientRect().top - 8;
  }

  function syncPanelChrome(tab = activePanelTab) {
    if (!panelOverlay.classList.contains('is-open')) return;
    if (mobileMq.matches) {
      setChromeVisible(false);
      return;
    }
    setChromeVisible(true);
  }

  function isChromePinned() {
    return Boolean(S.chromePinned);
  }

  function applyChromePinnedLayout({ triggerResize = false, resumeAutohide = false } = {}) {
    const pinned = isChromePinned();
    document.documentElement.dataset.chromePinned = pinned ? '1' : '0';
    document.body.classList.toggle('chrome-pinned', pinned);
    if (pinned) {
      clearTimeout(chromeTimer);
      chromeVisible = true;
      document.body.classList.remove('chrome-hidden');
    } else if (resumeAutohide) {
      setChromeVisible(true);
      scheduleChromeHide();
    }
    if (triggerResize) onViewportResize();
  }

  function setChromeVisible(show) {
    if (isChromePinned()) {
      chromeVisible = true;
      document.body.classList.remove('chrome-hidden');
      return;
    }
    chromeVisible = show;
    const panelOpen = panelOverlay.classList.contains('is-open');
    const settingsPreview = panelOpen && panelOverlay.classList.contains('panel-settings-mode');
    const hideChrome = !(show || (panelOpen && !settingsPreview));
    document.body.classList.toggle('chrome-hidden', hideChrome);
  }
  /** Сбросить таймер скрытия, не показывая панели силой (если уже скрыты — ничего не делаем). */
  function scheduleChromeHide() {
    clearTimeout(chromeTimer);
    if (isChromePinned()) return;
    if (panelOverlay.classList.contains('is-open')) return;
    if (!chromeVisible) return;
    chromeTimer = setTimeout(() => setChromeVisible(false), CHROME_AUTOHIDE_MS());
  }
  /** Тап по центру поля: скрыто → показать и снова автоскрытие; уже видно → скрыть. */
  function toggleChromeFromCenterTap() {
    if (isChromePinned()) {
      /* Pinned bars stay; the tap shows / hides only the tile menu above the footer. */
      if (!panelOverlay.classList.contains('is-open')) document.body.classList.toggle('quick-open');
      return;
    }
    clearTimeout(chromeTimer);
    if (panelOverlay.classList.contains('is-open')) return;
    if (document.body.classList.contains('chrome-hidden')) {
      setChromeVisible(true);
      chromeTimer = setTimeout(() => setChromeVisible(false), CHROME_AUTOHIDE_MS());
    } else {
      setChromeVisible(false);
    }
  }
