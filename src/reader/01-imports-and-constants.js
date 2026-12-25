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
import { createReaderTts, normalizeTtsSettings, TTS_SETTING_DEFAULTS } from '/reader-shared/reader-tts.js';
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
