import '/foliate/view.js?v=tts-hl1';
import { Overlayer } from '/foliate/overlayer.js?v=fb2seek4';
import { createSelectionLookup } from '/reader-shared/selection-lookup.js';
import {
  FootnoteHandler,
  footnoteTargetFragmentFromHref,
  shouldTrySpineFootnoteClone,
} from '/foliate/footnotes.js?v=fb2seek4';
import {
  buildCrossDevicePromptLines,
  savedFraction as sharedSavedFraction,
  IDLE_MS,
  isUserPositionSaveReason,
  positionForBookFormat,
} from '/position-sync.js';
import {
  normalizeFraction,
  fractionToProgress,
  foliateIdFromRange,
  resolveFb2Href,
  positionFromLocation as sharedPositionFromLocation,
} from '/reader-shared/reader-position.js';
import { createSuppressionCounter } from '/reader-shared/suppression-counter.js';
import { resolveFb2Position } from '/reader-shared/fb2-rebucket.js';
import {
  acceptPositionSave,
  acceptServerPosition,
  decidePositionOnOpen,
  dismissServerPosition,
  hasMeaningfulPosition,
  markPositionDirty,
  normalizeSeenContext,
  observeServerConflict,
  POSITION_VERSION,
  positionFields,
  shouldPromptLiveCrossDevice,
  shouldRetryPositionConflict,
  adoptConflictBaseRevision,
} from '/reader-shared/position-revision.js';
import {
  TAP_ZONE_IDS,
  TAP_ACTIONS,
  defaultTapZonesShort,
  defaultTapZonesLong,
  normalizeTapZones,
  resolveTapZone9,
} from '/tap-zones.js';
import {
  MAX_KEYS_PER_ACTION,
  SHORTCUT_ACTIONS,
  AUTH_ONLY_SHORTCUT_ACTIONS,
  defaultShortcuts,
  eventToShortcut,
  formatShortcutLabel,
  normalizeShortcuts,
  findShortcutConflict,
  findActionForShortcut,
  isShortcutsCustomized,
  isEditableShortcutTarget,
  resolvePageTurnDirection,
  tapZoneSpatialKey,
} from '/reader-shortcuts.js';

  /* Anonymous readers may open the book; position/bookmarks/annotations need an account. */
  const READER_AUTH = Boolean(window.__READER_AUTH);

  const _nativeFetch = window.fetch.bind(window);
  function readerCsrfToken() {
    const m = document.querySelector('meta[name="csrf-token"]');
    const t = m && m.getAttribute('content');
    return t && String(t).trim() ? String(t).trim() : '';
  }
  window.fetch = function readerPatchedFetch(input, init) {
    const opts = init === undefined ? {} : { ...init };
    const method = String(opts.method || 'GET').toUpperCase();
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      const token = readerCsrfToken();
      if (token) {
        const headers = new Headers(opts.headers);
        if (!headers.has('X-CSRF-Token')) {
          headers.set('X-CSRF-Token', token);
        }
        opts.headers = headers;
      }
    }
    return _nativeFetch(input, opts);
  };

  let _readerI18n = { locale: 'ru', strings: {} };
  try {
    // Cached /i18n/<locale>.js sets window.__UI_I18N__; the inline JSON is a fallback.
    if (window.__UI_I18N__ && window.__UI_I18N__.strings) _readerI18n = window.__UI_I18N__;
    else {
      const el = document.getElementById('ui-i18n-json');
      if (el && el.textContent) _readerI18n = JSON.parse(el.textContent);
    }
  } catch { /* */ }
  function rt(key) {
    const s = _readerI18n.strings;
    if (!s || !Object.prototype.hasOwnProperty.call(s, key)) return key;
    const v = s[key];
    if (v === undefined || v === null) return key;
    return v;
  }
  function rtp(key, vars = {}) {
    let str = rt(key);
    for (const [k, v] of Object.entries(vars)) str = str.split(`{{${k}}}`).join(String(v));
    return str;
  }
  function rLocale() {
    return _readerI18n.locale === 'en' ? 'en' : 'ru';
  }
  function rPlural(type, n) {
    const lang = rLocale();
    const v = Math.floor(Math.abs(Number(n) || 0));
    if (lang === 'en') {
      return rt(`plural.${type}.${v === 1 ? 'one' : 'other'}`);
    }
    const m10 = v % 10;
    const m100 = v % 100;
    let suf;
    if (m100 >= 11 && m100 <= 14) suf = 'many';
    else if (m10 === 1) suf = 'one';
    else if (m10 >= 2 && m10 <= 4) suf = 'few';
    else suf = 'many';
    return rt(`plural.${type}.${suf}`);
  }

  /* ===== Constants & DOM refs ===== */
  const bookId = window.__READER_BOOK_ID;
  const bookExt = window.__READER_BOOK_EXT;
  let effectiveBookExt = bookExt;
  const READER_LITE = Boolean(window.__READER_LITE);
  const SETTINGS_STORAGE_KEY = READER_LITE ? 'reader-settings-lite' : 'reader-settings';
  const readerSessionId = (() => {
    try {
      return crypto.randomUUID();
    } catch {
      return `s-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    }
  })();
  let lastUserActivityAt = Date.now();

  function readerBookPagePath() {
    if (window.__READER_BOOK_PAGE_PATH) return window.__READER_BOOK_PAGE_PATH;
    return globalThis.bookPagePath ? globalThis.bookPagePath(bookId) : `/book/${encodeURIComponent(bookId)}`;
  }
  const $ = (s) => document.getElementById(s);
  const readerBody = $('reader-body');
  const toolbarChapter = $('toolbar-chapter');
  /* Плейсхолдер «Загрузка…» из шаблона: это не название главы — не показываем его как данные
     (панель «Закладки»/«Сейчас читаете» иначе оставалась с ним, если книга без TOC). */
  const initialToolbarChapter = window.__READER_SAMPLE ? '' : (toolbarChapter?.textContent || '').trim();
  if (!window.__READER_SAMPLE) toolbarChapter?.setAttribute('aria-busy', 'true');
  const progressText = $('progress-text');
  const panelKickerEl = $('panel-kicker');
  const panelTitleEl = $('panel-title');
  const seekBar = $('ft-seek');
  const pctLabel = $('ft-pct');
  const ftChapter = $('ft-chapter');
  const tocSearchInput = $('toc-search-input');
  const tocPrevBtn = $('toc-prev-chapter');
  const tocNextBtn = $('toc-next-chapter');
  const panelOverlay = $('panel-overlay');
  const panelTabs = document.querySelectorAll('.panel-tab');
  const panelBodies = document.querySelectorAll('[data-panel-tab]');
  const toastEl = $('reader-toast');
  const bookPagesEl = $('reader-book-pages');
  const bookPageLeft = $('book-page-left');
  const bookPageRight = $('book-page-right');

  const isTouch = window.matchMedia('(pointer: coarse)');

  /**
   * ===== Screen Wake Lock =====
   * Экран не гаснет во время чтения (Chrome/Android, Safari 16.4+, нужен HTTPS).
   * Во время TTS удержание экрана ОБЯЗАТЕЛЬНО: на Android Chrome останавливает
   * SpeechSynthesis на уровне платформы, как только у страницы пропадает видимое окно
   * (TtsPlatformImpl в Chromium игнорирует речь фоновых/невидимых вкладок) — никакой
   * аудио-keepalive или Media Session это не обходят. Поэтому пока идёт озвучка,
   * держим wake lock, чтобы экран не гас сам по таймауту бездействия. Против ручной
   * блокировки экрана (кнопка питания) Wake Lock API бессилен — это ограничение ОС/Chrome.
   */
  let wakeLock = null;
  async function acquireReaderWakeLock() {
    if (!('wakeLock' in navigator)) return;
    if (wakeLock) return;
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => {
        wakeLock = null;
        if (document.visibilityState === 'visible') void acquireReaderWakeLock();
      });
    } catch {
      /* Нет активного жеста пользователя, запрет ОС (энергосбережение) или API недоступен */
    }
  }
  function releaseReaderWakeLock() {
    try {
      wakeLock?.release();
    } catch { /* */ }
    wakeLock = null;
  }
  function clearTtsBackgroundMaintain() {
    if (ttsBgMaintainTimer != null) {
      clearInterval(ttsBgMaintainTimer);
      ttsBgMaintainTimer = null;
    }
  }

  /**
   * Пока страница скрыта (ручная блокировка экрана / переход в другое приложение — Wake Lock
   * это не предотвращает), синтез речи на Android всё равно не работает. Раньше здесь
   * форсировался переход к следующему сегменту по таймауту простоя — из-за этого отменённая
   * платформой фраза мгновенно дёргала onend/onerror и цепочка проматывала книгу вперёд
   * (иногда на главы), пока не находилась в невидимой вкладке. Теперь просто поддерживаем
   * keepalive/Media Session и ждём возврата видимости — сегмент, прерванный платформой,
   * не пропускается (guard на document.visibilityState в onend/onerror), а повторяется.
   */
  function maintainTtsInBackground() {
    clearTtsBackgroundMaintain();
    if (!ttsChainActive || ttsPausedByUser) return;
    const tick = () => {
      if (!ttsChainActive || ttsPausedByUser || document.visibilityState === 'visible') {
        clearTtsBackgroundMaintain();
        return;
      }
      void startTtsKeepalivePlayback();
      syncTtsMediaSessionPlayback();
    };
    tick();
    ttsBgMaintainTimer = setInterval(tick, 2000);
  }

  /** Возврат из фона/разблокировка: если платформа прервала фразу без реальной озвучки — повторяем её, а не пропускаем. */
  function resumeTtsAfterHidden() {
    if (!ttsChainActive || ttsPausedByUser) return;
    if (speechSynthesis.speaking || speechSynthesis.pending) return;
    try { readerTts?.kick(); } catch (e) { console.warn('[reader TTS resume]', e); }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      clearTtsBackgroundMaintain();
      void acquireReaderWakeLock();
      if (ttsChainActive && !ttsPausedByUser) {
        void startTtsKeepalivePlayback();
        try { speechSynthesis.resume(); } catch { /* */ }
        resumeTtsAfterHidden();
      }
    } else if (ttsChainActive && !ttsPausedByUser) {
      maintainTtsInBackground();
    } else {
      releaseReaderWakeLock();
    }
  });
  window.addEventListener('pagehide', () => {
    if (ttsChainActive && !ttsPausedByUser) {
      void startTtsKeepalivePlayback();
      maintainTtsInBackground();
    } else {
      releaseReaderWakeLock();
    }
  });
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) void acquireReaderWakeLock();
  });
  /* Панель/тулбар вне iframe — первый тап даёт жест для request() на мобильных. */
  document.body.addEventListener(
    'touchstart',
    () => {
      void acquireReaderWakeLock();
    },
    { capture: true, passive: true }
  );

  let view = null;
  /** Озвучка (reader-shared/reader-tts.js); состояние зеркалится из onStateChange. */
  let readerTts = null;
  let ttsChainActive = false;
  let ttsPausedByUser = false;
  const ttsNav = {
    skipBack: () => readerTts?.prevSentence(),
    skipForward: () => readerTts?.nextSentence(),
  };
  let ttsKeepaliveUrl = null;
  let ttsKeepaliveEl = null;
  let ttsMediaSessionHandlers = false;
  let ttsBgMaintainTimer = null;
  let tocData = [];
  let bookmarksData = [];
  let annotationsData = [];
  let lastBookTotalPages = 0;
  let searchSeq = 0;
  let searchDebounce = null;
  const docIndexMap = new WeakMap();
  let activeSel = null;
  let chromeVisible = false;
  let chromeTimer = null;
  let activePanelTab = 'toc';

  /**
   * Едва слышимый зацикленный WAV (Blob URL), чтобы ОС считала вкладку «воспроизводящей медиа» —
   * помогает пережить выключение экрана (Chrome/Android; на iOS не гарантировано).
   * Важно: сэмплы НЕ должны быть полной цифровой тишиной (все нули) — Chrome/Android определяют
   * «слышимость» по реальному уровню сигнала (RMS) и не выдают вкладке медиа-сессию/foreground-статус
   * для абсолютно пустого потока, из-за чего страница всё равно замораживается при блокировке экрана.
   * Поэтому пишем очень тихий низкочастотный тон (почти не воспроизводится динамиком телефона).
   */
  function createSilentWavKeepaliveUrl() {
    const sampleRate = 8000;
    /* 4 с вместо 1 с и плавное нарастание/затухание по краям: на стыке повтора браузер вставляет
       короткий разрыв, и обрыв тона слышался щелчком раз в секунду поверх голоса. */
    const seconds = 4;
    const fadeSamples = Math.floor(sampleRate * 0.5);
    const numSamples = Math.floor(sampleRate * seconds);
    const dataSize = numSamples * 2;
    const buffer = new ArrayBuffer(44 + dataSize);
    const v = new DataView(buffer);
    let o = 0;
    const wstr = (s) => {
      for (let i = 0; i < s.length; i++) v.setUint8(o++, s.charCodeAt(i));
    };
    wstr('RIFF');
    v.setUint32(o, 36 + dataSize, true);
    o += 4;
    wstr('WAVE');
    wstr('fmt ');
    v.setUint32(o, 16, true);
    o += 4;
    v.setUint16(o, 1, true);
    o += 2;
    v.setUint16(o, 1, true);
    o += 2;
    v.setUint32(o, sampleRate, true);
    o += 4;
    v.setUint32(o, sampleRate * 2, true);
    o += 4;
    v.setUint16(o, 2, true);
    o += 2;
    v.setUint16(o, 16, true);
    o += 2;
    wstr('data');
    v.setUint32(o, dataSize, true);
    o += 4;
    /** ~-36 dBFS, 30 Гц: заметно выше типичного порога «тишины» у браузера, но ниже слышимого баса большинства динамиков. */
    const amplitude = 500;
    const freqHz = 30;
    for (let i = 0; i < numSamples; i++) {
      const edge = Math.min(i, numSamples - 1 - i);
      const env = edge >= fadeSamples ? 1 : 0.5 - 0.5 * Math.cos((Math.PI * edge) / fadeSamples);
      const sample = Math.round(env * amplitude * Math.sin((2 * Math.PI * freqHz * i) / sampleRate));
      v.setInt16(o, sample, true);
      o += 2;
    }
    return URL.createObjectURL(new Blob([buffer], { type: 'audio/wav' }));
  }

  function ensureTtsKeepaliveEl() {
    if (ttsKeepaliveEl) return ttsKeepaliveEl;
    if (!ttsKeepaliveUrl) ttsKeepaliveUrl = createSilentWavKeepaliveUrl();
    const a = document.createElement('audio');
    a.setAttribute('playsinline', '');
    a.setAttribute('webkit-playsinline', 'true');
    a.playsInline = true;
    a.setAttribute('aria-hidden', 'true');
    a.loop = true;
    a.volume = 0.15;
    a.src = ttsKeepaliveUrl;
    a.preload = 'auto';
    document.body.appendChild(a);
    ttsKeepaliveEl = a;
    return ttsKeepaliveEl;
  }

  function pauseTtsKeepalive() {
    try {
      ttsKeepaliveEl?.pause();
    } catch { /* */ }
  }

  async function startTtsKeepalivePlayback() {
    if (!ttsChainActive || ttsPausedByUser) return;
    try {
      const a = ensureTtsKeepaliveEl();
      await a.play();
    } catch (e) {
      console.warn('[reader TTS keepalive]', e);
    }
  }

  function syncTtsMediaSessionPlayback() {
    if (!('mediaSession' in navigator)) return;
    try {
      if (!ttsChainActive) {
        navigator.mediaSession.playbackState = 'none';
      } else {
        navigator.mediaSession.playbackState = ttsPausedByUser ? 'paused' : 'playing';
      }
    } catch { /* */ }
  }

  function syncTtsMediaMetadata() {
    if (!('mediaSession' in navigator) || !ttsChainActive) return;
    try {
      const title = document.querySelector('.tb-title')?.textContent?.trim() || '';
      const kicker = document.querySelector('.tb-kicker')?.textContent?.trim() || '';
      navigator.mediaSession.metadata = new MediaMetadata({
        title: title || document.title || 'Read aloud',
        artist: kicker || '',
      });
    } catch { /* */ }
  }

  function initReaderMediaSessionHandlers() {
    if (ttsMediaSessionHandlers || !('mediaSession' in navigator)) return;
    ttsMediaSessionHandlers = true;
    try {
      navigator.mediaSession.setActionHandler('play', () => {
        if (ttsChainActive) {
          if (ttsPausedByUser) toggleReaderTts();
        } else {
          void startReaderTts();
        }
      });
      navigator.mediaSession.setActionHandler('pause', () => {
        if (ttsChainActive && !ttsPausedByUser) toggleReaderTts();
      });
      navigator.mediaSession.setActionHandler('previoustrack', () => {
        if (ttsChainActive) ttsNav.skipBack();
      });
      navigator.mediaSession.setActionHandler('nexttrack', () => {
        if (ttsChainActive) ttsNav.skipForward();
      });
      navigator.mediaSession.setActionHandler('stop', () => {
        stopReaderTts();
      });
      // Not every browser knows these actions: last, so a TypeError does not skip the ones above.
      navigator.mediaSession.setActionHandler('seekbackward', () => readerTts?.prevParagraph());
      navigator.mediaSession.setActionHandler('seekforward', () => readerTts?.nextParagraph());
    } catch (e) {
      console.warn('[reader MediaSession]', e);
    }
  }

  /** Индекс секции → число «экранов» (pages−2 у пагинатора); точные значения после прохода. */
  const sectionPaginatorPages = new Map();
  let bookPageLayoutKeyCached = '';

  function bookPageLayoutKey() {
    return [S.font, S.fontSize, S.fontWeight, S.lineHeight, S.maxWidth, S.maxBlockSize, S.pageMargin, S.verticalMargin, S.columnGap, layoutMode(), innerWidth, innerHeight].join('|');
  }

  function invalidateBookPageCache() {
    sectionPaginatorPages.clear();
    bookPageLayoutKeyCached = '';
  }

  function ensureBookPageLayoutKey() {
    const k = bookPageLayoutKey();
    if (k !== bookPageLayoutKeyCached) {
      sectionPaginatorPages.clear();
      bookPageLayoutKeyCached = k;
    }
  }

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
