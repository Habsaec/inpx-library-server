import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { formatAuthorLabel, authorInitials, localizeGenreLabel, formatLanguageLabel, parseGenreCodes } from '../../genre-map.js';
import { getAvailableDownloadFormats, FORMAT_LABELS } from '../../conversion.js';
import { resolveTelegramRuntimeConfig, isGuestReadingEnabled, guestSamplesOnly } from '../../db.js';
import { config } from '../../config.js';
import { bookPagePath, readPagePath, apiBookPath, downloadBookPath, liteBookPagePath, liteReadPagePath, encodeBookRef, bookIdNeedsSafeUrl } from '../../utils/book-ref.js';
import { formatSingleAuthorName, splitAuthorValues } from '../../inpx.js';
import { attachCoverTones } from '../../services/cover-tones.js';
import { t, tp, getLocale, plural, countLabel, formatLocaleInt, formatLocaleDateShort, formatLocaleDateTimeShort, formatLocaleDateLong, serializeClientI18n, clientI18nScriptUrl } from '../../i18n.js';
import { resolveIndexStageLine } from '../../index-stage-i18n.js';
import { canOpenInWebReader, sampleFormat } from '../../utils/book-format.js';
import { getUiCustomization, bundledCoverUrl } from '../../services/ui-customization.js';
import { balanceHtmlFragment, stripFlibustaMediaPlaceholders, unwrapEscapedMarkup } from '../../html-sanitize.js';

export { t, tp, getLocale, plural, countLabel, formatLocaleInt, formatLocaleDateShort, formatLocaleDateTimeShort, formatLocaleDateLong, serializeClientI18n, clientI18nScriptUrl };
export { formatAuthorLabel, authorInitials, formatLanguageLabel, parseGenreCodes, localizeGenreLabel };

/** Genre name for display in the request's UI language (English names when the page is English). */
export function formatGenreLabel(value = '') {
  return localizeGenreLabel(value);
}
export { getAvailableDownloadFormats, FORMAT_LABELS, canOpenInWebReader };
export { bookPagePath, readPagePath, apiBookPath, downloadBookPath, liteBookPagePath, liteReadPagePath };

/** data-* атрибут с ID книги (base64url), безопасен для NUL и спецсимволов в HTML. */
export function bookIdDataAttr(id) {
  return `data-book-id-ref="${escapeHtml(encodeBookRef(String(id ?? '')))}"`;
}

/** Атрибуты карточки книги: ref всегда; legacy data-book-id только для «безопасных» id. */
export function bookCardDataAttrs(id) {
  const s = String(id ?? '');
  const attrs = [bookIdDataAttr(s)];
  if (!bookIdNeedsSafeUrl(s)) attrs.push(`data-book-id="${escapeHtml(s)}"`);
  return attrs.join(' ');
}

/** batch-select checkbox: ref для id с управляющими символами. */
export function batchBookIdDataAttr(id) {
  const s = String(id ?? '');
  if (bookIdNeedsSafeUrl(s)) {
    return `data-batch-book-id-ref="${escapeHtml(encodeBookRef(s))}"`;
  }
  return `data-batch-book-id="${escapeHtml(s)}"`;
}

/** Единая кнопка «×» для строк личного кабинета (профиль, избранное, полки). */
export function renderListRemoveBtn({ extraAttrs = '', titleKey = 'profile.removeTitle' } = {}) {
  const label = t(titleKey);
  const attrs = extraAttrs ? ` ${extraAttrs}` : '';
  return `<button type="button" class="profile-remove-btn account-list-remove"${attrs} title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}">&times;</button>`;
}

const APP_MIN_PATH = path.join(config.publicDir, 'app.min.js');
const CSS_MIN_PATH = path.join(config.publicDir, 'styles.min.css');
const APP_SRC_PATH = path.join(config.publicDir, 'app.js');
const CSS_SRC_PATH = path.join(config.publicDir, 'styles.css');
const ADMIN_JS_PATH = path.join(config.publicDir, 'admin.js');
const ADMIN_MIN_JS_PATH = path.join(config.publicDir, 'admin.min.js');
const ADMIN_CSS_PATH = path.join(config.publicDir, 'admin.css');
const ADMIN_MIN_CSS_PATH = path.join(config.publicDir, 'admin.min.css');
const LITE_CSS_PATH = path.join(config.publicDir, 'lite.css');
const LITE_MIN_CSS_PATH = path.join(config.publicDir, 'lite.min.css');
const READER_JS_PATH = path.join(config.publicDir, 'reader.js');
const READER_MIN_JS_PATH = path.join(config.publicDir, 'reader.min.js');
const READER_SHORTCUTS_PATH = path.join(config.publicDir, 'reader-shortcuts.js');
const READER_CSS_PATH = path.join(config.publicDir, 'reader.css');
const READER_MIN_CSS_PATH = path.join(config.publicDir, 'reader.min.css');
const TAP_ZONES_PATH = path.join(config.publicDir, 'tap-zones.js');
const BOOK_REF_PATH = path.join(config.publicDir, 'book-ref.js');
const DECOR_PATH = path.join(config.publicDir, 'decor.js');
const DECOR_MIN_PATH = path.join(config.publicDir, 'decor.min.js');
const POSITION_SYNC_PATH = path.join(config.publicDir, 'position-sync.js');
const READER_SHARED_DIR = path.join(config.publicDir, 'reader-shared');
const FONTS_DIR = path.join(config.publicDir, 'fonts');
const FOLIATE_DIR = path.join(config.publicDir, 'foliate');
const FOLIATE_PROGRESS_PATH = path.join(FOLIATE_DIR, 'progress.js');
const FOLIATE_VIEW_PATH = path.join(FOLIATE_DIR, 'view.js');
const FOLIATE_FB2_PATH = path.join(FOLIATE_DIR, 'fb2.js');
/* Split out of fb2.js (#40): the bucketing rule must be in the asset hash too, otherwise
   editing it would not change `?v=` and browsers would keep the old module. */
const FOLIATE_FB2_SECTIONS_PATH = path.join(FOLIATE_DIR, 'fb2-sections.js');

/**
 * Returns true only if the minified bundle is at least as new as its source.
 * Guards against a deployment where `public/app.js` was updated but someone
 * forgot to run `npm run build:assets` — otherwise the server would silently
 * serve stale minified JS/CSS and break home page "Continue reading" etc.
 */
function isMinifiedFresh(minPath, srcPath) {
  try {
    return fs.statSync(minPath).mtimeMs >= fs.statSync(srcPath).mtimeMs;
  } catch {
    return false;
  }
}

/* Minified bundles by default (Windows launchers never set NODE_ENV); NODE_ENV=development
   keeps the readable sources. A stale .min (older than its source) is never served. */
const _isProdEnv = String(process.env.NODE_ENV || '').toLowerCase() !== 'development';
const _hasMinifiedFiles = fs.existsSync(APP_MIN_PATH) && fs.existsSync(CSS_MIN_PATH);
const _minifiedFresh =
  _hasMinifiedFiles &&
  isMinifiedFresh(APP_MIN_PATH, APP_SRC_PATH) &&
  isMinifiedFresh(CSS_MIN_PATH, CSS_SRC_PATH);

const USE_MINIFIED_ASSETS = _isProdEnv && _minifiedFresh;

if (_isProdEnv && _hasMinifiedFiles && !_minifiedFresh) {
  console.warn(
    '[assets] ВНИМАНИЕ: public/app.min.js или public/styles.min.css старше исходников.\n' +
    '          Сервер временно отдаёт НЕминифицированные версии, чтобы не сломать клиент.\n' +
    '          Пересоберите ассеты командой: npm run build:assets'
  );
} else if (_isProdEnv && !_hasMinifiedFiles) {
  console.warn(
    '[assets] ВНИМАНИЕ: public/app.min.js и/или public/styles.min.css отсутствуют.\n' +
    '          Сервер отдаёт НЕминифицированные версии. Запустите: npm run build:assets'
  );
}

export const APP_ASSET_FILE = USE_MINIFIED_ASSETS ? 'app.min.js' : 'app.js';
export const CSS_ASSET_FILE = USE_MINIFIED_ASSETS ? 'styles.min.css' : 'styles.css';
const _adminJsMinFresh = fs.existsSync(ADMIN_MIN_JS_PATH) && isMinifiedFresh(ADMIN_MIN_JS_PATH, ADMIN_JS_PATH);
export const ADMIN_JS_ASSET_FILE = _isProdEnv && _adminJsMinFresh ? 'admin.min.js' : 'admin.js';
const _adminCssMinFresh = fs.existsSync(ADMIN_MIN_CSS_PATH) && isMinifiedFresh(ADMIN_MIN_CSS_PATH, ADMIN_CSS_PATH);
export const ADMIN_CSS_ASSET_FILE = _isProdEnv && _adminCssMinFresh ? 'admin.min.css' : 'admin.css';
const _decorMinFresh = fs.existsSync(DECOR_MIN_PATH) && isMinifiedFresh(DECOR_MIN_PATH, DECOR_PATH);
export const DECOR_ASSET_FILE = _isProdEnv && _decorMinFresh ? 'decor.min.js' : 'decor.js';
const _readerJsMinFresh = fs.existsSync(READER_MIN_JS_PATH) && isMinifiedFresh(READER_MIN_JS_PATH, READER_JS_PATH);
export const READER_JS_ASSET_FILE = _isProdEnv && _readerJsMinFresh ? 'reader.min.js' : 'reader.js';
const _readerCssMinFresh = fs.existsSync(READER_MIN_CSS_PATH) && isMinifiedFresh(READER_MIN_CSS_PATH, READER_CSS_PATH);
export const READER_CSS_ASSET_FILE = _isProdEnv && _readerCssMinFresh ? 'reader.min.css' : 'reader.css';
const _liteCssMinFresh = fs.existsSync(LITE_MIN_CSS_PATH) && isMinifiedFresh(LITE_MIN_CSS_PATH, LITE_CSS_PATH);
export const LITE_CSS_ASSET_FILE = _isProdEnv && _liteCssMinFresh ? 'lite.min.css' : 'lite.css';

function listReaderSharedAssetPaths() {
  try {
    return fs.readdirSync(READER_SHARED_DIR)
      .filter((name) => name.endsWith('.js'))
      .sort()
      .map((name) => path.join(READER_SHARED_DIR, name));
  } catch {
    return [];
  }
}

function listFontCssAssetPaths() {
  try {
    return fs.readdirSync(FONTS_DIR)
      .filter((name) => name.endsWith('.css'))
      .sort()
      .map((name) => path.join(FONTS_DIR, name));
  } catch {
    return [];
  }
}

function computeStaticAssetVersion() {
  const readerShared = listReaderSharedAssetPaths();
  const fontCss = listFontCssAssetPaths();
  const adminJsPath = ADMIN_JS_ASSET_FILE === 'admin.min.js' ? ADMIN_MIN_JS_PATH : ADMIN_JS_PATH;
  const adminCssPath = ADMIN_CSS_ASSET_FILE === 'admin.min.css' ? ADMIN_MIN_CSS_PATH : ADMIN_CSS_PATH;
  const decorPath = DECOR_ASSET_FILE === 'decor.min.js' ? DECOR_MIN_PATH : DECOR_PATH;
  const readerJsPath = READER_JS_ASSET_FILE === 'reader.min.js' ? READER_MIN_JS_PATH : READER_JS_PATH;
  const readerCssPath = READER_CSS_ASSET_FILE === 'reader.min.css' ? READER_MIN_CSS_PATH : READER_CSS_PATH;
  const liteCssPath = LITE_CSS_ASSET_FILE === 'lite.min.css' ? LITE_MIN_CSS_PATH : LITE_CSS_PATH;
  const files = USE_MINIFIED_ASSETS
    ? [APP_MIN_PATH, CSS_MIN_PATH, adminJsPath, adminCssPath, liteCssPath, readerJsPath, READER_SHORTCUTS_PATH, readerCssPath, TAP_ZONES_PATH, POSITION_SYNC_PATH, BOOK_REF_PATH, decorPath,
      ...fontCss, ...readerShared, FOLIATE_PROGRESS_PATH, FOLIATE_VIEW_PATH, FOLIATE_FB2_PATH, FOLIATE_FB2_SECTIONS_PATH]
    : [APP_SRC_PATH, CSS_SRC_PATH, ADMIN_JS_PATH, ADMIN_CSS_PATH, LITE_CSS_PATH, READER_JS_PATH, READER_SHORTCUTS_PATH, READER_CSS_PATH, TAP_ZONES_PATH, POSITION_SYNC_PATH, BOOK_REF_PATH, DECOR_PATH,
      ...fontCss, ...readerShared, FOLIATE_PROGRESS_PATH, FOLIATE_VIEW_PATH, FOLIATE_FB2_PATH, FOLIATE_FB2_SECTIONS_PATH];
  const hash = crypto.createHash('md5');
  for (const p of files) {
    try {
      hash.update(fs.readFileSync(p));
    } catch { /* ignore missing files */ }
  }
  return hash.digest('hex').slice(0, 8);
}

/* Content hash of every file linked with `?v=${STATIC_ASSET_VERSION}`; server.js serves exactly that
   query with a one-year immutable cache, so any such file must be listed above. */
export const STATIC_ASSET_VERSION = computeStaticAssetVersion();

export const READ_CHECK_SVG = '<svg viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"/></svg>';

/** Dark leather and light parchment, or the one uploaded image for both themes. */
export function coverFallbackPair(ui = getUiCustomization()) {
  const custom = ui?.coverFallbackUrl;
  if (custom) return { dark: custom, light: custom };
  return { dark: bundledCoverUrl('dark'), light: bundledCoverUrl('light') };
}

/**
 * Fallback background is painted via CSS (`.cover-fallback::before` using `--cover-fallback-img-dark`
 * / `--cover-fallback-img-light` emitted by `coverFallbackToCssVars`), avoiding 2 eager `<img>` nodes
 * per book card and preventing preload-scanner fetches of both theme PNGs.
 */
export function renderCoverFallbackImage() {
  return '';
}

const COVER_TONE_RE = /^#[0-9a-f]{6}$/;

/** ` style="--cover-tone:#rrggbb"` when the cover's dominant color is known (src/services/cover-tones.js). */
export function coverToneStyle(book) {
  return COVER_TONE_RE.test(String(book?.coverColor || '')) ? ` style="--cover-tone:${book.coverColor}"` : '';
}

export function renderCoverRatingBadge(libRate) {
  /* Шкала рейтинга — 1..5; клампим на случай легаси-значений в БД (импорт из INPX или старый UI). */
  const clamped = Math.max(0, Math.min(5, Math.floor(Number(libRate) || 0)));
  return clamped
    ? `<span class="cover-rating-wrapper"><span class="cover-rating-badge cover-rating-${clamped}">${Array.from({ length: clamped }, () => '<span>★</span>').join('')}</span></span>`
    : '';
}

export function coverAlt(book) {
  const author = book.authorsList?.[0] || splitAuthorValues(book.authors)[0];
  return [author && formatSingleAuthorName(author), book.title].filter(Boolean).join(' - ');
}

export function renderCover(book, { readBookIds = null, eager = false, fetchPriority = '' } = {}) {
  /* Lists come from caches built before a tone existed: look it up at render time (grids batch it). */
  if (book && book.coverColor === undefined) attachCoverTones([book]);
  const readBadge = readBookIds && readBookIds.has(book.id) ? `<span class="read-badge" role="img" aria-label="${escapeHtml(t('book.markedRead'))}"></span>` : '';
  const deletedBadge = Number(book.deleted)
    ? `<span class="deleted-badge" title="${escapeHtml(t('book.deletedHint'))}">${escapeHtml(t('book.deletedBadge'))}</span>`
    : '';
  const coverRating = renderCoverRatingBadge(book.libRate);
  const loadingAttr = eager ? 'eager' : 'lazy';
  const priorityAttr = fetchPriority ? ` fetchpriority="${escapeHtml(fetchPriority)}"` : '';
  return `
    <a class="cover" href="${bookPagePath(book.id)}" data-role="cover"${coverToneStyle(book)}>
      <span class="cover-fallback">
        ${renderCoverFallbackImage()}
        <span class="cover-fallback-overlay"></span>
        <span class="cover-fallback-copy">
          <span class="cover-fallback-title">${escapeHtml(book.title)}</span>
          <span class="cover-fallback-author">${escapeHtml(formatAuthorLabel(book.authors) || t('book.authorUnknown'))}</span>
        </span>
      </span>
      <img class="cover-image" loading="${loadingAttr}" decoding="async"${priorityAttr} draggable="false" data-img-loaded-class="is-loaded" src="${apiBookPath(book.id, 'cover-thumb')}" data-cover-src="${apiBookPath(book.id, 'cover-thumb')}" alt="${escapeHtml(coverAlt(book))}">
      ${readBadge}
      ${deletedBadge}
      ${coverRating}
    </a>`;
}

export function browseEntityPluralType(path) {
  if (path === '/authors') return 'author';
  if (path === '/series') return 'series';
  if (path === '/genres') return 'genre';
  if (path === '/languages') return 'language';
  return 'book';
}

/** Строка «Всего: N …» для списков авторов/серий/жанров/языков. */
export function browseTotalLine(path, total, query) {
  const n = Math.max(0, Math.floor(Number(total) || 0));
  const num = formatLocaleInt(n);
  const ptype = browseEntityPluralType(path);
  const inner = `<strong>${num}</strong> ${plural(ptype, n)}`;
  const filterPart = query ? ` · ${t('browse.filter')}: <strong>${escapeHtml(query)}</strong>` : '';
  return `${t('browse.total')}: ${inner}${filterPart}`;
}

const _pkgDir = path.dirname(fileURLToPath(import.meta.url));
let _packageVersion = null;
export function getPackageVersion() {
  if (_packageVersion === null) {
    try {
      const raw = fs.readFileSync(path.join(_pkgDir, '..', '..', '..', 'package.json'), 'utf8');
      const pkg = JSON.parse(raw);
      _packageVersion = String(pkg.version || '?');
    } catch {
      _packageVersion = '?';
    }
  }
  return _packageVersion;
}

let _siteName = '';
export function setSiteName(name) { _siteName = String(name || '').trim(); }
export function getSiteName() { return _siteName; }

/** Заголовок сайта для UI: настройка или локализованный fallback. */
export function siteTitleForDisplay() {
  const n = String(_siteName || '').trim();
  return n || t('library.titleFallback');
}

/** Синхронизировать с getSetting('allow_anonymous_download') — влияет на меню «Скачать» и пакетный UI для гостей. */
let _allowAnonymousDownload = false;
export function setAllowAnonymousDownload(enabled) {
  _allowAnonymousDownload = Boolean(enabled);
}

export function canReadInUi(user) {
  return Boolean(user?.username) || isGuestReadingEnabled();
}

export { guestSamplesOnly };

export function readActionLabel(user, book, labelKey = 'book.read') {
  if (!canReadInUi(user)) return '';
  if (guestSamplesOnly(user)) return sampleFormat(book.ext) ? t('book.readSample') : '';
  return canOpenInWebReader(book.ext) ? t(labelKey) : '';
}

export function canDownloadInUi(user) {
  return Boolean(user?.username) || (_allowAnonymousDownload && !guestSamplesOnly(user));
}

export function canSendToEmailInUi(user) {
  return Boolean(user?.username) && user.ereaderEmailAllowed !== false;
}

/** Bot settings are read (token decrypt) at most every 5 s — list rows ask once per book. */
let _telegramSendCheck = { at: 0, ok: false };
function isTelegramSendConfigured() {
  const now = Date.now();
  if (now - _telegramSendCheck.at > 5000) {
    let ok = false;
    try {
      const cfg = resolveTelegramRuntimeConfig();
      ok = Boolean(cfg.enabled && cfg.token);
    } catch { /* settings unreadable → hide Telegram send */ }
    _telegramSendCheck = { at: now, ok };
  }
  return _telegramSendCheck.ok;
}

export function canSendToTelegramInUi(user) {
  return Boolean(user?.username) && user.telegramBotAllowed !== false && isTelegramSendConfigured();
}

/** Удаляет символы, запрещённые в XML 1.0 (кроме tab/LF/CR). */
function stripXmlInvalidControls(value) {
  return String(value ?? '').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
}

export function escapeHtml(value = '') {
  return stripXmlInvalidControls(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const ALLOWED_HTML_TAG_RE = /^(b|i|u|s|em|strong|p|br|span|div|ul|ol|li|h[1-6]|blockquote|sup|sub|a|img|table|thead|tbody|tr|td|th|details|summary)$/i;

export function sanitizeHtml(html) {
  const cleaned = stripXmlInvalidControls(stripFlibustaMediaPlaceholders(unwrapEscapedMarkup(html)))
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/javascript:/gi, 'blocked:')
    .replace(/\s+on\w+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/<(\/?)(\w+)([^>]*)>/g, (match, slash, tag, attrs) => {
      const lowerTag = tag.toLowerCase();
      if (!ALLOWED_HTML_TAG_RE.test(lowerTag)) return '';
      if (slash) return `</${lowerTag}>`;
      if (lowerTag === 'a') {
        const hrefMatch = attrs.match(/\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
        const href = (hrefMatch?.[1] || hrefMatch?.[2] || hrefMatch?.[3] || '').trim();
        if (!href || !/^(https?:\/\/|mailto:|tel:|#)/i.test(href)) return '';
        return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">`;
      }
      if (lowerTag === 'img') {
        const srcMatch = attrs.match(/\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
        const src = (srcMatch?.[1] || srcMatch?.[2] || srcMatch?.[3] || '').trim();
        if (!src || !/^(https?:\/\/|data:image\/)/i.test(src)) return '';
        const altMatch = attrs.match(/\salt\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
        const alt = escapeHtml(altMatch?.[1] || altMatch?.[2] || altMatch?.[3] || '');
        return `<img src="${escapeHtml(src)}" alt="${alt}">`;
      }
      return `<${lowerTag}>`;
    });
  return balanceHtmlFragment(stripFlibustaMediaPlaceholders(cleaned));
}

/** Фрагмент для HTML id/name (аудит DevTools: у полей формы должен быть id или name). */
export function safeDomIdPart(value = '') {
  const s = String(value).trim().replace(/\s+/g, '_');
  const t = s.replace(/[^a-zA-Z0-9_-]/g, '_');
  return t || 'field';
}

export function batchSelectInputAttrs(bookId) {
  const safe = safeDomIdPart(bookId);
  return `id="batch-select-${safe}" name="batch-select-${safe}"`;
}

export function uniqueBooksById(items = []) {
  const seen = new Set();
  const result = [];
  for (const book of items) {
    const id = String(book?.id || '');
    if (!id || seen.has(id)) continue;
    seen.add(id);
    result.push(book);
  }
  return result;
}

export function csrfHiddenField(csrfToken = '') {
  return csrfToken ? `<input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">` : '';
}

const ALERT_ICONS = {
  success: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 10.5l3 3 5.5-6.5"/><circle cx="10" cy="10" r="8.5"/></svg>',
  error: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="10" cy="10" r="8.5"/><path d="M10 6.5v4"/><circle cx="10" cy="13.5" r="0.6" fill="currentColor" stroke="none"/></svg>',
  info: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="10" cy="10" r="8.5"/><path d="M10 9v4.5"/><circle cx="10" cy="6.5" r="0.6" fill="currentColor" stroke="none"/></svg>'
};

export function renderAlert(type, content, { extraClass = '', attrs = '' } = {}) {
  const icon = ALERT_ICONS[type] || ALERT_ICONS.success;
  const cls = ['alert', type !== 'success' ? `alert-${type}` : '', extraClass].filter(Boolean).join(' ');
  /* Errors interrupt the screen reader, everything else is announced politely. */
  const live = type === 'error' ? ' role="alert"' : ' aria-live="polite"';
  return `<div class="${cls}"${live}${attrs ? ' ' + attrs : ''}><span class="alert-icon">${icon}</span><span class="alert-content">${escapeHtml(content)}</span></div>`;
}

export function renderIndexStatus(indexStatus, stats) {
  if (!indexStatus) {
    return '';
  }

  if (indexStatus.active) {
    return renderAlert('info', t('index.active'), { attrs: 'data-index-status' });
  }

  if (indexStatus.error) {
    return renderAlert('error', t('index.error') + ' ' + indexStatus.error, { attrs: 'data-index-status' });
  }

  return '';
}

function renderAdminIndexStatus(indexStatus) {
  if (!indexStatus) return '';
  if (indexStatus.active) {
    return renderAlert('info', t('index.active'), { attrs: 'data-index-status' });
  }
  if (indexStatus.error) {
    return renderAlert('error', t('index.error') + ' ' + indexStatus.error, { attrs: 'data-index-status' });
  }
  return '';
}

export function renderAdminIndexControls(indexStatus) {
  const phase = String(indexStatus?.phase || '');
  const active = Boolean(indexStatus?.active) || phase === 'maintenance';
  const paused = Boolean(indexStatus?.pauseRequested || indexStatus?.paused);
  const total = Number(indexStatus?.totalArchives || 0);
  const processed = Number(indexStatus?.processedArchives || 0);
  const imported = Math.max(0, Math.floor(Number(indexStatus?.importedBooks) || 0));
  const unique = Math.max(0, Math.floor(Number(indexStatus?.uniqueBooks) || 0));
  const phaseDone = Number(indexStatus?.phaseDone || 0);
  const phaseTotal = Number(indexStatus?.phaseTotal || 0);
  const phaseLabel = String(indexStatus?.phaseLabel || '');
  // Percent reflects the active phase: archives during import, FTS during rebuild,
  // indeterminate (animated bar) during post-index maintenance.
  let percent = 0;
  let title = escapeHtml(t('app.adminIndexingLabel'));
  let detail = '';
  let indeterminate = false;
  if (phase === 'fts') {
    percent = phaseTotal > 0 ? Math.min(100, Math.round((phaseDone / phaseTotal) * 100)) : 0;
    title = escapeHtml(t('app.adminIndexPhaseFts'));
    detail = phaseTotal > 0 ? `<span class="muted" style="margin-left:12px">${phaseDone} / ${phaseTotal}</span>` : '';
  } else if (phase === 'maintenance') {
    indeterminate = true;
    title = escapeHtml(t('app.adminIndexPhaseMaintenance'));
    detail = phaseLabel ? `<span class="muted" style="margin-left:12px">${escapeHtml(phaseLabel)}</span>` : '';
  } else {
    percent = total > 0 ? Math.min(100, Math.round((processed / total) * 100)) : 0;
    detail = `<span class="muted" style="margin-left:12px">${escapeHtml(tp('app.adminIndexFilesLine', { processed, total, imported, unique }))}</span>`;
  }
  const line = active
    ? `${title} ${indeterminate ? '' : `<strong>${percent}%</strong>`}${detail}`
    : '';
  const archiveRaw = active
    ? (resolveIndexStageLine(indexStatus?.currentStage, t, tp) ||
      (indexStatus?.currentArchive ? String(indexStatus.currentArchive) : ''))
    : '';
  const archive = archiveRaw ? escapeHtml(archiveRaw) : '';
  const barWidth = indeterminate ? 100 : percent;
  return `
    <div id="sources-index-progress" class="alert alert-info" data-admin-index-controls style="${active ? '' : 'display:none'}">
      <div class="index-banner-row">
        <div id="sources-progress-text">${line}</div>
      </div>
      <div class="admin-actions-row" style="margin-top:8px">
        <button type="button" data-operation-action="reindex-toggle-pause" data-operation-label="${escapeHtml(paused ? t('app.adminIndexResumeLabel') : t('app.adminIndexPauseLabel'))}" data-reindex-paused="${paused ? '1' : '0'}">${escapeHtml(paused ? t('app.adminIndexResume') : t('app.adminIndexPause'))}</button>
        <button type="button" data-operation-action="reindex-stop" data-operation-label="${escapeHtml(t('app.adminIndexStopLabel'))}" class="button-danger">${escapeHtml(t('app.adminIndexStop'))}</button>
      </div>
      <div class="muted" id="sources-progress-archive" style="margin-top:6px;word-break:break-word;min-height:1.2em">${archive}</div>
      <div class="muted" id="sources-progress-time" style="margin-top:4px;font-size:12px;min-height:1.2em" data-index-started="${active && indexStatus?.startedAt ? escapeHtml(indexStatus.startedAt) : ''}"></div>
      <div style="margin-top:8px;height:4px;background:var(--border);border-radius:2px;overflow:hidden">
        <div id="sources-progress-bar" class="${indeterminate ? 'progress-indeterminate' : ''}" style="height:100%;width:${barWidth}%;background:var(--accent);transition:width .3s ease"></div>
      </div>
    </div>
  `;
}


export function renderEventDetailsHtml(details) {
  if (!details) return '';
  const looksLikeTimestamp = (value) => {
    const s = String(value || '').trim();
    return Boolean(s) && (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(s) || /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s));
  };
  const toIsoUtc = (value) => {
    const s = String(value || '').trim();
    if (!s) return '';
    if (s.includes('T') && s.endsWith('Z')) return s;
    if (s.includes(' ')) return `${s.replace(' ', 'T')}Z`;
    return s;
  };
  const formatDetailValue = (value) => {
    if (looksLikeTimestamp(value)) {
      return formatLocaleDateTimeShort(toIsoUtc(value));
    }
    if (value && typeof value === 'object') {
      try {
        return JSON.stringify(value);
      } catch {
        return String(value);
      }
    }
    return String(value);
  };
  try {
    const parsed = JSON.parse(details);
    return Object.entries(parsed)
      .map(([key, value]) => `${escapeHtml(key)}: ${escapeHtml(formatDetailValue(value))}`)
      .join(' · ');
  } catch {
    return escapeHtml(String(details));
  }
}

export function firstAuthorValue(value = '') {
  return String(value || '')
    .split(':')
    .map((author) => author.trim())
    .filter(Boolean)[0] || '';
}

const WELCOME_QUOTE_NON_AUTHOR_RE = /пословица|proverb/i;

export function isWelcomeQuoteAuthorLinkable(author = '') {
  const name = String(author || '').trim();
  if (!name) return false;
  if (/^anonymous$/i.test(name)) return false;
  if (WELCOME_QUOTE_NON_AUTHOR_RE.test(name)) return false;
  return true;
}

export function renderWelcomeQuoteAuthor(author = '') {
  const name = String(author || '').trim();
  if (!name) return '';
  if (!isWelcomeQuoteAuthorLinkable(name)) {
    return escapeHtml(name);
  }
  const href = `/catalog?field=authors&q=${encodeURIComponent(name)}`;
  return `<a href="${href}">${escapeHtml(name)}</a>`;
}

export function renderAuthorLinks(authorsList = [], { limit = 1, bookAuthors = '', popoverId = '', inlineExpand = false } = {}) {
  const list = authorsList?.length ? authorsList : splitAuthorValues(bookAuthors);
  if (!list.length) return '';
  const visible = list.slice(0, limit);
  const rest = list.slice(limit);
  const visibleHtml = visible.map((author) => {
    const name = formatSingleAuthorName(author) || author;
    return `<a href="/facet/authors/${encodeURIComponent(author)}">${escapeHtml(name)}</a>`;
  }).join(', ');
  if (!rest.length) {
    return `<span class="author-visible">${visibleHtml}</span>`;
  }
  const restHtml = rest.map((author) => {
    const name = formatSingleAuthorName(author) || author;
    return `<a href="/facet/authors/${encodeURIComponent(author)}">${escapeHtml(name)}</a>`;
  }).join(', ');
  if (inlineExpand) {
    const uid = escapeHtml(safeDomIdPart(`inline-${bookAuthors}`));
    return `<span class="author-visible">${visibleHtml}</span> <label class="author-inline"><input type="checkbox" class="author-inline-check" id="${uid}"><span class="author-inline-trigger"><span class="muted">${escapeHtml(tp('book.moreItems', { n: rest.length }))}</span> <span class="author-inline-arrow"></span></span><span class="author-inline-rest">${restHtml}</span></label>`;
  }
  const id = escapeHtml(safeDomIdPart(popoverId));
  const anchorName = `--${id}`;
  const moreLabel = tp('meta.moreAuthors', { n: rest.length });
  return `<span class="author-visible">${visibleHtml}</span><button type="button" class="author-popover-trigger" popovertarget="${id}" style="anchor-name:${anchorName}" aria-label="${escapeHtml(moreLabel)}" title="${escapeHtml(moreLabel)}">+${rest.length}</button><div id="${id}" popover="auto" class="author-popover" style="position-anchor:${anchorName}"><div class="author-popover-inner">${restHtml}</div></div>`;
}

export function renderSeriesLinks(seriesList = [], { limit = 1, popoverId = '', firstAuthor = '' } = {}) {
  const list = seriesList || [];
  if (!list.length) return '';
  const visible = list.slice(0, limit);
  const rest = list.slice(limit);
  const sParam = firstAuthor ? `?author=${encodeURIComponent(firstAuthor)}` : '';
  const visibleHtml = visible.map((s) => {
    return `<a href="/facet/series/${encodeURIComponent(s.name)}${sParam}">${escapeHtml(s.displayName || s.name)}${s.seriesNo ? ` #${escapeHtml(String(s.seriesNo))}` : ''}</a>`;
  }).join(', ');
  if (!rest.length) {
    return `<span class="series-visible">${visibleHtml}</span>`;
  }
  const restHtml = rest.map((s) => {
    return `<a href="/facet/series/${encodeURIComponent(s.name)}${sParam}">${escapeHtml(s.displayName || s.name)}${s.seriesNo ? ` #${escapeHtml(String(s.seriesNo))}` : ''}</a>`;
  }).join(', ');
  const id = escapeHtml(safeDomIdPart(popoverId));
  const anchorName = `--${id}`;
  const moreLabel = tp('meta.moreSeries', { n: rest.length });
  return `<span class="series-visible">${visibleHtml}</span><button type="button" class="series-popover-trigger" popovertarget="${id}" style="anchor-name:${anchorName}" aria-label="${escapeHtml(moreLabel)}" title="${escapeHtml(moreLabel)}">+${rest.length}</button><div id="${id}" popover="auto" class="series-popover" style="position-anchor:${anchorName}"><div class="series-popover-inner">${restHtml}</div></div>`;
}
