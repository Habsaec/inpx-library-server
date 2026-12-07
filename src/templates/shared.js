/**
 * Shared template helpers: layout, page shell, grids, sidebars, and small UI fragments.
 * Every exported symbol here is used by one or more sibling template modules.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { formatAuthorLabel, authorInitials, localizeGenreLabel, formatLanguageLabel, parseGenreCodes, getGenreGroup } from '../genre-map.js';
import { getAvailableDownloadFormats, getConfiguredDownloadFormats, FORMAT_LABELS, isDownloadFormatEnabled } from '../conversion.js';
import { resolveTelegramRuntimeConfig, getUserDownloadFormat } from '../db.js';
import { config } from '../config.js';
import { cspNonceAttr } from '../middleware/security-headers.js';
import { BATCH_ZIP_MAX, TELEGRAM_BATCH_MAX } from '../constants.js';
import { bookPagePath, readPagePath, apiBookPath, downloadBookPath, liteBookPagePath, liteReadPagePath, encodeBookRef, bookIdNeedsSafeUrl } from '../utils/book-ref.js';
import { formatSingleAuthorName, splitAuthorValues, getFollowingNewCount, getInProgressBookMap } from '../inpx.js';
import { attachCoverTones } from '../services/cover-tones.js';
import { effectiveContentLangs } from '../user-content-langs.js';
import {
  t,
  tp,
  getLocale,
  plural,
  countLabel,
  formatLocaleInt,
  formatLocaleDateShort,
  formatLocaleDateTimeShort,
  formatLocaleDateLong,
  serializeClientI18n,
  clientI18nScriptUrl
} from '../i18n.js';
import { resolveIndexStageLine } from '../index-stage-i18n.js';
import { canOpenInWebReader } from '../utils/book-format.js';
import { getUiCustomization, getThemeCssVars, coverFallbackToCssVars, manuscriptToCssVars, hasUiThemeColorsConfigured, usesPanelGlass, hasUiThemeShapeConfigured, hasUiThemeTypographyConfigured, FONT_FAMILY_WEBFONT, DISPLAY_FONT_WEBFONT, COVER_TITLE_FONTS, bundledCoverUrl, bundledLogoUrl, bundledFaviconUrl, bundledFaviconAppleUrl, bundledManifestUrl } from '../services/ui-customization.js';
import { balanceHtmlFragment, stripFlibustaMediaPlaceholders, unwrapEscapedMarkup } from '../html-sanitize.js';
import { APP_DOWNLOAD_URL, appDownloadQrSvg } from '../app-download-qr.js';
import { currentThemeSetPreview } from '../services/theme-sets.js';
import { csrfTokenForSession } from '../services/session.js';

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
const LITE_CSS_PATH = path.join(config.publicDir, 'lite.css');
const READER_JS_PATH = path.join(config.publicDir, 'reader.js');
const READER_CSS_PATH = path.join(config.publicDir, 'reader.css');
const TAP_ZONES_PATH = path.join(config.publicDir, 'tap-zones.js');
const BOOK_REF_PATH = path.join(config.publicDir, 'book-ref.js');
const DECOR_PATH = path.join(config.publicDir, 'decor.js');
const POSITION_SYNC_PATH = path.join(config.publicDir, 'position-sync.js');
const READER_SHARED_DIR = path.join(config.publicDir, 'reader-shared');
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

const APP_ASSET_FILE = USE_MINIFIED_ASSETS ? 'app.min.js' : 'app.js';
const CSS_ASSET_FILE = USE_MINIFIED_ASSETS ? 'styles.min.css' : 'styles.css';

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

function computeStaticAssetVersion() {
  const readerShared = listReaderSharedAssetPaths();
  const files = USE_MINIFIED_ASSETS
    ? [APP_MIN_PATH, CSS_MIN_PATH, LITE_CSS_PATH, READER_JS_PATH, READER_CSS_PATH, TAP_ZONES_PATH, POSITION_SYNC_PATH, BOOK_REF_PATH, DECOR_PATH,
      ...readerShared, FOLIATE_PROGRESS_PATH, FOLIATE_VIEW_PATH, FOLIATE_FB2_PATH, FOLIATE_FB2_SECTIONS_PATH]
    : [APP_SRC_PATH, CSS_SRC_PATH, LITE_CSS_PATH, READER_JS_PATH, READER_CSS_PATH, TAP_ZONES_PATH, POSITION_SYNC_PATH, BOOK_REF_PATH, DECOR_PATH,
      ...readerShared, FOLIATE_PROGRESS_PATH, FOLIATE_VIEW_PATH, FOLIATE_FB2_PATH, FOLIATE_FB2_SECTIONS_PATH];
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
export function coverFallbackPair() {
  const custom = getUiCustomization().coverFallbackUrl;
  if (custom) return { dark: custom, light: custom };
  return { dark: bundledCoverUrl('dark'), light: bundledCoverUrl('light') };
}

export function renderCoverFallbackImage() {
  const { dark, light } = coverFallbackPair();
  if (dark === light) {
    return `<img class="cover-fallback-image" draggable="false" src="${escapeHtml(dark)}" alt="">`;
  }
  return `<img class="cover-fallback-image cover-fallback-image--dark" draggable="false" src="${escapeHtml(dark)}" alt=""><img class="cover-fallback-image cover-fallback-image--light" draggable="false" src="${escapeHtml(light)}" alt="">`;
}

const COVER_TONE_RE = /^#[0-9a-f]{6}$/;

/** ` style="--cover-tone:#rrggbb"` when the cover's dominant color is known (src/services/cover-tones.js). */
export function coverToneStyle(book) {
  return COVER_TONE_RE.test(String(book?.coverColor || '')) ? ` style="--cover-tone:${book.coverColor}"` : '';
}

export function renderCover(book, { readBookIds = null } = {}) {
  /* Lists come from caches built before a tone existed: look it up at render time (grids batch it). */
  if (book && book.coverColor === undefined) attachCoverTones([book]);
  const readBadge = readBookIds && readBookIds.has(book.id) ? `<span class="read-badge">${READ_CHECK_SVG}</span>` : '';
  const deletedBadge = Number(book.deleted)
    ? `<span class="deleted-badge" title="${escapeHtml(t('book.deletedHint'))}">${escapeHtml(t('book.deletedBadge'))}</span>`
    : '';
  /* Шкала рейтинга — 1..5; клампим на случай легаси-значений в БД (импорт из INPX или старый UI). */
  const _libRateClamped = Math.max(0, Math.min(5, Math.floor(Number(book.libRate) || 0)));
  const coverRating = _libRateClamped
    ? `<span class="cover-rating-wrapper"><span class="cover-rating-badge cover-rating-${_libRateClamped}">${Array.from({ length: _libRateClamped }, () => '<span>★</span>').join('')}</span></span>`
    : '';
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
      <img class="cover-image" loading="lazy" decoding="async" draggable="false" src="${apiBookPath(book.id, 'cover-thumb')}" data-cover-src="${apiBookPath(book.id, 'cover-thumb')}" alt="${escapeHtml(book.title)}">
      ${readBadge}
      ${deletedBadge}
      ${coverRating}
    </a>`;
}

function renderCardCoverActions(book, downloadHtml = '', sendHtml = '') {
  const more = sendHtml || `<a class="button card-cover-action" href="${bookPagePath(book.id)}">${escapeHtml(t('card.more'))}</a>`;
  return `<div class="card-cover-actions">${downloadHtml || ''}${more}</div>`;
}

export function renderCardCover(book, { readBookIds = null, downloadHtml = '', user = null } = {}) {
  const sendHtml = user ? renderCardSendMenu(book, user) : '';
  return `<div class="card-cover-hit"><div class="card-cover">${renderCover(book, { readBookIds })}${renderCardCoverActions(book, downloadHtml, sendHtml)}</div></div>`;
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
function getPackageVersion() {
  try {
    const raw = fs.readFileSync(path.join(_pkgDir, '..', '..', 'package.json'), 'utf8');
    const pkg = JSON.parse(raw);
    return String(pkg.version || '?');
  } catch {
    return '?';
  }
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

export function canDownloadInUi(user) {
  return Boolean(user?.username) || _allowAnonymousDownload;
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

function renderAdminIndexControls(indexStatus) {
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

export function renderPagination(basePath, page, pageSize, total, query = '') {
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  if (totalPages <= 1) {
    return '';
  }
  const separator = basePath.includes('?') ? '&' : '?';
  const pageHref = (p) => `${basePath}${separator}page=${p}${query ? `&q=${encodeURIComponent(query)}` : ''}`;
  const qMark = basePath.indexOf('?');
  const jumpPath = qMark >= 0 ? basePath.slice(0, qMark) : basePath;
  const jumpParams = new URLSearchParams(qMark >= 0 ? basePath.slice(qMark + 1) : '');
  jumpParams.delete('page');
  if (query && !jumpParams.has('q')) jumpParams.set('q', query);
  const jumpHidden = [...jumpParams.entries()].map(([key, value]) =>
    `<input type="hidden" name="${escapeHtml(key)}" value="${escapeHtml(value)}">`
  ).join('');
  const pageNumbers = [];
  const windowSize = 2;
  for (let i = Math.max(1, page - windowSize); i <= Math.min(totalPages, page + windowSize); i++) {
    pageNumbers.push(i);
  }
  if (pageNumbers[0] > 1) {
    if (pageNumbers[0] > 2) pageNumbers.unshift('...');
    pageNumbers.unshift(1);
  }
  if (pageNumbers[pageNumbers.length - 1] < totalPages) {
    if (pageNumbers[pageNumbers.length - 1] < totalPages - 1) pageNumbers.push('...');
    pageNumbers.push(totalPages);
  }
  const jumpField = `<form class="page-jump" method="get" action="${escapeHtml(jumpPath || '/')}">${jumpHidden}<input class="page-jump-input" type="text" name="page" value="${page}" inputmode="numeric" pattern="[0-9]*" autocomplete="off" enterkeyhint="go" data-page="${page}" data-max="${totalPages}" title="${escapeHtml(tp('pagination.jumpHint', { max: totalPages }))}" aria-label="${escapeHtml(t('pagination.page'))}" aria-current="page" style="width:${Math.max(4, String(totalPages).length + 2)}ch"></form>`;
  return `
    <nav class="pagination" style="margin-top:20px;" aria-label="${escapeHtml(t('pagination.label'))}">
      ${page > 1 ? `<a class="page-link page-link-prev" rel="prev" href="${pageHref(page - 1)}" aria-label="${escapeHtml(t('pagination.prev'))}">${escapeHtml(t('pagination.prev'))}</a>` : ''}
      ${pageNumbers.map((p) => p === '...'
    ? '<span class="page-ellipsis muted">…</span>'
    : p === page
      ? jumpField
      : `<a class="page-link" href="${pageHref(p)}">${p}</a>`
  ).join('')}
      ${page < totalPages ? `<a class="page-link page-link-next" rel="next" href="${pageHref(page + 1)}" aria-label="${escapeHtml(t('pagination.next'))}">${escapeHtml(t('pagination.next'))}</a>` : ''}
    </nav>`;
}

export function renderBreadcrumbs(items = []) {
  if (!items.length || items.length === 1) {
    return '';
  }

  return `
    <nav class="breadcrumbs" aria-label="${escapeHtml(t('aria.breadcrumbs'))}">
      ${items.map((item, index) => item.href ? `<a href="${item.href}">${escapeHtml(item.label)}</a>` : `<span>${escapeHtml(item.label)}</span>`).join('<span class="muted">/</span>')}
    </nav>`;
}

const SORT_NATURAL_DIR = {
  recent: 'DESC', title: 'ASC', author: 'ASC', series: 'ASC',
  rating: 'DESC', date: 'DESC', count: 'DESC', name: 'ASC'
};

export function renderSortControl({ action, sort, order = '', options, query = '', field = '', genre = '', extraHidden = {} }) {
  const extraFields = Object.entries(extraHidden).map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`).join('');
  const natural = SORT_NATURAL_DIR[sort] || 'ASC';
  const effective = order === 'asc' ? 'ASC' : order === 'desc' ? 'DESC' : natural;
  const nextOrder = effective === 'ASC' ? 'desc' : 'asc';
  const toggleLabel = nextOrder === 'asc' ? t('sort.toggleAsc') : t('sort.toggleDesc');
  const icon = effective === 'ASC'
    ? '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 13V3M4 7l4-4 4 4"/></svg>'
    : '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3v10M4 9l4 4 4-4"/></svg>';
  return `
    <form class="search-form sort-control" action="${action}" method="get">
      ${query ? `<input type="hidden" name="q" value="${escapeHtml(query)}">` : ''}
      ${field ? `<input type="hidden" name="field" value="${escapeHtml(field)}">` : ''}
      ${genre ? `<input type="hidden" name="genre" value="${escapeHtml(genre)}">` : ''}
      ${extraFields}
      <select name="sort" data-auto-submit="1" aria-label="${escapeHtml(t('sort.label'))}">
        ${options.map((option) => `<option value="${escapeHtml(option.value)}" ${option.value === sort ? 'selected' : ''}>${escapeHtml(option.label)}</option>`).join('')}
      </select>
      <button type="submit" name="order" value="${nextOrder}" class="button sort-control-order" title="${escapeHtml(toggleLabel)}" aria-label="${escapeHtml(toggleLabel)}">${icon}</button>
    </form>`;
}

/** Book language picker for author / series / genre pages. Hidden when there is nothing to choose. */
export function renderLangFilterControl({ action, lang = '', langs = [], extraHidden = {} }) {
  if (langs.length < 2 && !lang) return '';
  const extraFields = Object.entries(extraHidden)
    .filter(([, v]) => v !== '' && v != null)
    .map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`).join('');
  const options = langs.includes(lang) || !lang ? langs : [lang, ...langs];
  return `
    <form class="search-form sort-control lang-filter-control" action="${action}" method="get">
      ${extraFields}
      <select name="lang" data-auto-submit="1" aria-label="${escapeHtml(t('catalog.allLanguages'))}">
        <option value="">${escapeHtml(t('catalog.allLanguages'))}</option>
        ${options.map((code) => `<option value="${escapeHtml(code)}"${code === lang ? ' selected' : ''}>${escapeHtml(code.toUpperCase())}</option>`).join('')}
      </select>
    </form>`;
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
    return `<span class="author-visible">${visibleHtml}</span> <label class="author-inline"><input type="checkbox" class="author-inline-check" id="${uid}"><span class="author-inline-trigger"><span class="muted">и ещё ${rest.length}</span> <span class="author-inline-arrow"></span></span><span class="author-inline-rest">${restHtml}</span></label>`;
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

/**
 * Контейнер для AJAX-секций (рекомендации, "продолжить читать" и т.п.).
 * Намеренно пустой — никаких скелетонов. Карточки рендерятся при подгрузке
 * данных и сразу показывают текстовый fallback, поверх которого затем
 * появляется настоящая картинка. Это уменьшает количество промежуточных
 * визуальных состояний с 4 (skeleton → пустота → fallback → image) до 2
 * (fallback → image).
 */
export function renderSkeletonGrid(_count = 8) {
  return `<div class="grid skeleton-grid" data-skeleton-grid></div>`;
}

/* Badge icons of the empty-state illustration (24×24 paths, drawn inside the badge circle). */
const EMPTY_STATE_BADGES = {
  books: '<path d="M4 6.5c2.5-1 5-1 8 1 3-2 5.5-2 8-1V18c-2.5-1-5-1-8 1-3-2-5.5-2-8-1z"/><path d="M12 7.5V19"/>',
  search: '<circle cx="10.5" cy="10.5" r="5.5"/><path d="m15 15 4.5 4.5"/>',
  heart: '<path d="M12 19.5s-7-4.3-7-9a3.9 3.9 0 0 1 7-2.4 3.9 3.9 0 0 1 7 2.4c0 4.7-7 9-7 9z"/>',
  shelf: '<path d="M7 4h10a1 1 0 0 1 1 1v15l-6-3.8L6 20V5a1 1 0 0 1 1-1z"/>',
};

/**
 * A small library scene — a shelf with three books, one leaning — and a round badge with the meaning of
 * the screen (`kind`: books | search | heart | shelf). Colors come from the theme (`currentColor` = muted,
 * books tinted by the accent); the Android app draws the same scene in `ui/EmptyState.tsx`.
 */
export function renderEmptyStateIllustration(kind = 'books') {
  const badge = EMPTY_STATE_BADGES[kind] || EMPTY_STATE_BADGES.books;
  return `<svg class="empty-state-art" viewBox="0 0 120 96" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <ellipse class="ei-shadow" cx="58" cy="84" rx="44" ry="5" stroke="none"/>
    <path d="M14 80h88"/>
    <rect class="ei-book ei-b1" x="24" y="36" width="14" height="44" rx="2"/>
    <rect class="ei-book ei-b2" x="40" y="27" width="16" height="53" rx="2"/>
    <rect class="ei-book ei-b3" x="60" y="41" width="12" height="39" rx="2" transform="rotate(14 66 80)"/>
    <path d="M28 46h6M28 70h6M44 37h8M44 71h8"/>
    <circle class="ei-badge" cx="90" cy="36" r="17"/>
    <g class="ei-badge-icon" transform="translate(78 24)">${badge}</g>
  </svg>`;
}

export function renderEmptyState({
  title, text, actionHref = '', actionLabel = '',
  secondaryHref = '', secondaryLabel = '', kind = 'books', compact = false
} = {}) {
  const textLine = String(text || '').trim()
    ? `<span class="muted">${escapeHtml(text)}</span>`
    : '';
  const primary = actionHref && actionLabel
    ? `<a class="button" href="${escapeHtml(actionHref)}">${escapeHtml(actionLabel)}</a>`
    : '';
  const secondary = secondaryHref && secondaryLabel
    ? `<a class="button" href="${escapeHtml(secondaryHref)}">${escapeHtml(secondaryLabel)}</a>`
    : '';
  const actions = (primary || secondary)
    ? `<div class="actions empty-state-actions">${primary}${secondary}</div>`
    : '';
  return `
    <div class="empty-state${compact ? ' empty-state--compact' : ''}">
      <span class="empty-state-icon">${renderEmptyStateIllustration(kind)}</span>
      <strong>${escapeHtml(title)}</strong>
      ${textLine}
      ${actions}
    </div>`;
}

export function renderDownloadMenu(book, { compact = false, accent = false, user = null } = {}) {
  if (!canDownloadInUi(user)) return '';
  const formats = getAvailableDownloadFormats(book).map((f) => [f, FORMAT_LABELS[f] || f.toUpperCase()]);
  if (!formats.length) return '';
  const triggerClass = [
    'button',
    'download-menu-trigger',
    compact ? 'download-menu-trigger-compact' : ''
  ].filter(Boolean).join(' ');
  const preferred = user?.username ? getUserDownloadFormat(user.username) : '';
  const preferredPair = formats.length > 1 ? formats.find(([f]) => f === preferred) : null;
  /* Short hints for the two formats new users actually pick; other formats stay unannotated. */
  const formatHint = (format) => (format === 'fb2'
    ? t('download.formatHintFb2')
    : (format === 'epub2' || format === 'epub3')
      ? t('download.formatHintEpub')
      : '');
  const formatTitleAttr = (format) => {
    const hint = formatHint(format);
    return hint ? ` title="${escapeHtml(hint)}"` : '';
  };
  if (preferredPair) {
    /* Profile → «Формат скачивания»: the button downloads that format, the caret opens the others. */
    const [format, label] = preferredPair;
    const text = compact ? t('download.label') : `${t('download.label')} ${label}`;
    const others = formats.map(([f, l]) => `<a class="download-format-link${f === format ? ' is-preferred' : ''}" href="${downloadBookPath(book.id, `format=${encodeURIComponent(f)}`)}"${formatTitleAttr(f)}>${escapeHtml(l)}</a>`).join('');
    return `<span class="download-split${compact ? ' download-split-compact' : ''}">
      <a class="${triggerClass} download-direct-link download-split-main" href="${downloadBookPath(book.id, `format=${encodeURIComponent(format)}`)}" title="${escapeHtml(`${t('download.label')} ${label}`)}">${escapeHtml(text)}</a>
      <details class="download-menu download-split-more">
        <summary class="${triggerClass} download-split-caret" aria-label="${escapeHtml(t('download.otherFormats'))}" title="${escapeHtml(t('download.otherFormats'))}">▾</summary>
        <div class="download-menu-popover">${others}</div>
      </details>
    </span>`;
  }
  if (formats.length === 1) {
    const [format, label] = formats[0];
    // Single format: name it, so the button says what file arrives (cards stay short).
    const text = compact ? t('download.label') : `${t('download.label')} ${label}`;
    return `<a class="${triggerClass} download-direct-link" href="${downloadBookPath(book.id, `format=${encodeURIComponent(format)}`)}" title="${escapeHtml(`${t('download.label')} ${label}`)}">${escapeHtml(text)}</a>`;
  }
  return `
    <details class="download-menu ${compact ? 'download-menu-compact' : ''}">
      <summary class="${triggerClass}">${escapeHtml(t('download.label'))}</summary>
      <div class="download-menu-popover">
        ${formats.map(([format, label]) => `<a class="download-format-link" href="${downloadBookPath(book.id, `format=${encodeURIComponent(format)}`)}"${formatTitleAttr(format)}>${escapeHtml(label)}</a>`).join('')}
      </div>
    </details>`;
}

/** «Отправить» для выбранных книг: форматы email + «В Telegram»; тот же batchContext, что и для скачивания (в т.ч. { adhoc: true }) */
function renderBatchSendMenu(params, { email = false, telegram = false } = {}) {
  if (!email && !telegram) return '';
  const paramsJson = escapeHtml(JSON.stringify(params));
  const links = email
    ? batchZipFormatPairs()
      .map(
        ([format, label]) =>
          `<button type="button" class="download-format-link batch-email-format-btn" data-batch-email-format="${escapeHtml(format)}">${escapeHtml(label)}</button>`
      )
      .join('')
    : '';
  const emailHtml = links
    ? `<div class="batch-send-group-label">${escapeHtml(t('book.toEmail'))}</div>${links}`
    : '';
  const telegramHtml = telegram
    ? `<button type="button" class="download-format-link batch-send-telegram-btn" data-batch-send-telegram="${TELEGRAM_BATCH_MAX}">${escapeHtml(t('telegram.sendToTelegram'))}</button>`
    : '';
  return `
    <details class="download-menu batch-email-menu" data-batch-ereader-params="${paramsJson}">
      <summary class="button download-menu-trigger batch-fab-btn">${escapeHtml(t('book.send'))}</summary>
      <div class="download-menu-popover">${emailHtml}${telegramHtml}</div>
    </details>`;
}

function batchZipFormatPairs() {
  return getConfiguredDownloadFormats()
    .filter((format) => isDownloadFormatEnabled(format))
    .map((format) => [format, FORMAT_LABELS[format] || format.toUpperCase()]);
}

/** batchContext: { facet, value } | { shelf } | { adhoc: true } — для чекбоксов и POST выбранных книг */
export function renderBatchDownloadToolbar(batchContext, { extraActions = '', user = null } = {}) {
  if (!canDownloadInUi(user)) return '';
  const hasShelf = batchContext && Number(batchContext.shelf) > 0;
  const hasFacet =
    batchContext &&
    (batchContext.facet === 'authors' || batchContext.facet === 'series') &&
    String(batchContext.value ?? '').length > 0;
  const hasAdhoc = batchContext && batchContext.adhoc === true;
  if (!hasShelf && !hasFacet && !hasAdhoc) {
    return '';
  }
  const ctxJson = escapeHtml(JSON.stringify(batchContext));
  const formats = batchZipFormatPairs();
  if (!formats.length) {
    return '';
  }
  const selectedLinks = formats
    .map(
      ([format, label]) =>
        `<button type="button" class="download-format-link batch-selected-format-btn" data-batch-download-selected-format="${escapeHtml(format)}">${escapeHtml(label)}</button>`
    )
    .join('');
  const emailHtml = renderBatchSendMenu(batchContext, {
    email: canSendToEmailInUi(user),
    telegram: canSendToTelegramInUi(user)
  });
  /* Floating dock — shown via JS when at least one book is checked. */
  return `
    <div class="batch-fab" data-batch-fab hidden>
      <div class="batch-fab-inner batch-download-toolbar" data-batch-download-toolbar data-batch-context="${ctxJson}">
        <span class="batch-fab-count" data-batch-selected-count hidden></span>
        <button type="button" class="button batch-fab-btn batch-fab-select-all" data-batch-select-all>${escapeHtml(t('app.batchSelectAll'))}</button>
        <button type="button" class="button batch-fab-btn batch-fab-clear" data-batch-clear-select>${escapeHtml(t('app.batchDeselectAll'))}</button>
        <details class="download-menu batch-fab-menu">
          <summary class="button batch-fab-btn batch-fab-download download-menu-trigger">${escapeHtml(t('download.label'))}</summary>
          <div class="download-menu-popover download-menu-popover--batch">
            <label class="batch-per-book-zip-option">
              <input type="checkbox" name="perBookZip" value="1" data-batch-per-book-zip>
              <span>${escapeHtml(t('batch.perBookZip'))}</span>
            </label>
            <div class="batch-download-format-list" role="group" aria-label="${escapeHtml(t('batch.formatAria'))}">
              ${selectedLinks}
            </div>
          </div>
        </details>
        ${extraActions}${emailHtml}
      </div>
    </div>`;
}

export function batchScopeDownloadPath({ facet, value, format, perBookZip = false }) {
  const params = new URLSearchParams();
  params.set('facet', String(facet || ''));
  params.set('value', String(value ?? ''));
  if (format) params.set('format', String(format));
  if (perBookZip) params.set('perBookZip', '1');
  return `/download/batch?${params.toString()}`;
}

/** One-click ZIP of every book in an author or series (no checkbox selection). */
export function renderScopeDownloadMenu(batchContext, { user = null } = {}) {
  if (!canDownloadInUi(user)) return '';
  const facet = batchContext && String(batchContext.facet || '');
  const value = batchContext ? String(batchContext.value ?? '') : '';
  if ((facet !== 'authors' && facet !== 'series') || !value) return '';
  const formats = batchZipFormatPairs();
  if (!formats.length) return '';
  const label = t('download.all');
  const title = facet === 'authors' ? t('download.allAuthor') : t('download.allSeries');
  const links = formats
    .map(
      ([format, fmtLabel]) =>
        `<a class="download-format-link" data-scope-download-format href="${escapeHtml(batchScopeDownloadPath({ facet, value, format }))}" download>${escapeHtml(fmtLabel)}</a>`
    )
    .join('');
  return `
    <details class="download-menu download-menu-compact" data-scope-download>
      <summary class="button" title="${escapeHtml(title)}">${escapeHtml(label)}</summary>
      <div class="download-menu-popover download-menu-popover--batch">
        <label class="batch-per-book-zip-option">
          <input type="checkbox" name="perBookZip" value="1" data-scope-per-book-zip>
          <span>${escapeHtml(t('batch.perBookZip'))}</span>
        </label>
        <div class="batch-download-format-list" role="group" aria-label="${escapeHtml(t('batch.formatAria'))}">
          ${links}
        </div>
      </div>
    </details>`;
}

/* Алфавитный указатель убран — есть фильтрация */

function renderSidebarNavigation(user, currentPath = '/', stats = null) {
  const pathOnly = String(currentPath || '').split('?')[0];
  const link = (href, label, exact = false) => {
    if (!currentPath) {
      return `<a href="${href}">${label}</a>`;
    }
    const active = exact ? pathOnly === href : pathOnly === href || pathOnly.startsWith(`${href}/`);
    return `<a class="${active ? 'active' : ''}" href="${href}">${label}</a>`;
  };
  const showLanguages = (stats?.totalLanguages ?? 2) > 1;
  const groupLabel = (key) => `<div class="sidenav-group-label">${escapeHtml(t(key))}</div>`;

  return `
    <div class="sidenav-links">
      ${link('/', t('nav.home'), true)}
      ${link('/catalog', t('nav.catalog'), true)}
      ${link('/library/recent', t('nav.recent'), true)}
      ${user ? link('/library/recommended', t('nav.recommended'), true) : ''}
      ${groupLabel('nav.groupBrowse')}
      ${link('/authors', t('nav.authors'), true)}
      ${link('/series', t('nav.series'), true)}
      ${link('/genres', t('nav.genres'), true)}
      ${showLanguages ? link('/languages', t('nav.languages'), true) : ''}
      ${link('/collections', t('nav.collections'))}
      ${user ? `
      ${groupLabel('nav.groupMy')}
      ${link('/library/continue', t('nav.reading'), true)}
      ${link('/library/want', t('nav.want'), true)}
      ${(() => {
        /* «Новое у любимых» + unseen count (memoized per user in inpx.js, ~2 min). */
        let count = 0;
        try { count = getFollowingNewCount(user.username, { langs: effectiveContentLangs(user.username) }); } catch { count = 0; }
        const active = pathOnly === '/library/following' ? 'active' : '';
        const badge = count > 0 ? ` <span class="nav-badge" aria-label="${escapeHtml(tp('nav.followingBadge', { n: count }))}">${count > 99 ? '99+' : count}</span>` : '';
        return `<a class="${active}" href="/library/following">${escapeHtml(t('nav.following'))}${badge}</a>`;
      })()}
      ${link('/favorites', t('nav.favorites'))}
      ${link('/shelves', t('nav.shelves'))}
      ${link('/library/read', t('library.title.read'), true)}
      ${link('/library/bookmarks', t('nav.bookmarks'), true)}
      ${link('/library/notes', t('nav.notes'), true)}` : ''}
    </div>`;
}

// Вкладки внутри раздела (избранное, профиль). Каждый пункт — отдельная
// страница (дёшево по рендеру), но визуально это один раздел с вкладками.
// Переиспользуем стиль .view-switcher для единообразия.
function renderSectionTabs(items, active = '', counts = {}, ariaKey = 'profile.tablistAria') {
  counts = counts || {};
  const navLinks = items.map((it) => {
    const count = counts[it.key];
    const badge = count != null ? ` <span class="view-switcher-count">${formatLocaleInt(count)}</span>` : '';
    return `<a class="button view-switcher-link${it.key === active ? ' is-active' : ''}"${it.key === active ? ' aria-current="page"' : ''} href="${it.href}">${escapeHtml(it.label)}${badge}</a>`;
  }).join('');
  const selectOptions = items.map((it) => {
    const count = counts[it.key];
    const label = count != null ? `${it.label} (${formatLocaleInt(count)})` : it.label;
    const selected = it.key === active ? ' selected' : '';
    return `<option value="${escapeHtml(it.href)}"${selected}>${escapeHtml(label)}</option>`;
  }).join('');
  return `
    <div class="account-nav-shell">
      <select class="account-nav-select" data-account-nav-select aria-label="${escapeHtml(t(ariaKey))}">
        ${selectOptions}
      </select>
      <nav class="view-switcher account-nav account-nav-tabs" aria-label="${escapeHtml(t(ariaKey))}">
        ${navLinks}
      </nav>
    </div>`;
}

export function renderFavoritesNav(active = 'books', counts = {}) {
  return renderSectionTabs([
    { key: 'books', label: t('favorites.books'), href: '/favorites?view=books' },
    { key: 'series', label: t('favorites.series'), href: '/favorites?view=series' },
    { key: 'authors', label: t('favorites.authors'), href: '/favorites?view=authors' }
  ], active, counts, 'favorites.tablistAria');
}

export function renderProfileNav(active = 'stats') {
  return renderSectionTabs([
    { key: 'stats', label: t('profile.tabStats'), href: '/profile' },
    { key: 'settings', label: t('profile.tabSettings'), href: '/profile/settings' }
  ], active, {}, 'profile.tablistAria');
}

function renderTopbarSearch(query = '', field = 'all') {
  const placeholderDefault = t('search.placeholder');
  const openClass = String(query || '').trim() ? ' is-open' : '';
  return `
    <form class="topbar-search${openClass}" data-smart-search data-gooey-search data-catalog-loading action="/catalog" method="get" autocomplete="off">
      <svg class="gooey-search-defs" width="0" height="0" aria-hidden="true" focusable="false">
        <filter id="topbar-search-goo" x="-20%" y="-60%" width="140%" height="220%" color-interpolation-filters="sRGB">
          <feGaussianBlur in="SourceAlpha" stdDeviation="3" result="blur"/>
          <feColorMatrix in="blur" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 20 -9" result="goo"/>
          <feMorphology in="goo" operator="dilate" radius="1" result="outer"/>
          <feComposite in="outer" in2="goo" operator="out" result="ring"/>
          <feFlood class="gooey-search-line" result="line"/>
          <feComposite in="line" in2="ring" operator="in" result="edge"/>
          <feFlood class="gooey-search-fill" result="fill"/>
          <feComposite in="fill" in2="goo" operator="in" result="body"/>
          <feMerge><feMergeNode in="edge"/><feMergeNode in="body"/></feMerge>
        </filter>
      </svg>
      <span class="gooey-search-blobs" aria-hidden="true"><span class="gooey-search-blob-orb"></span><span class="gooey-search-blob-bar"></span></span>
      <span class="gooey-search-sheen" aria-hidden="true"></span>
      <button type="button" class="gooey-search-orb" data-gooey-search-orb tabindex="-1" aria-label="${escapeHtml(t('search.submit'))}"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg></button>
      <span class="gooey-search-label" aria-hidden="true">${escapeHtml(t('topbar.searchToggle'))}</span>
      <div class="search-suggest-wrap">
        <input id="global-search-input" name="q" value="${escapeHtml(query)}" placeholder="${escapeHtml(placeholderDefault)}" aria-label="${escapeHtml(placeholderDefault)}" data-suggest-input autocomplete="off" aria-autocomplete="list" aria-haspopup="listbox" aria-expanded="false" aria-controls="global-search-suggest-list" role="combobox">
        <div class="search-suggest-dropdown" id="global-search-suggest-list" data-suggest-dropdown role="listbox" aria-label="${escapeHtml(t('search.recentTitle'))}" hidden></div>
      </div>
      <button type="submit">${escapeHtml(t('search.submit'))}</button>
    </form>`;
}

/** Язык / тема / аккаунт — в topbar (desktop) и в сайдбаре (mobile). */
function renderChromeAccountTools({
  isAdmin = false,
  canAccessAdmin = false,
  isAuthenticated = false,
  userLabel = '',
  csrfToken = '',
  className = ''
} = {}) {
  return `
    <div class="${escapeHtml(className)}">
      <span class="topbar-lang" aria-label="${escapeHtml(t('aria.langSwitch'))}">
        <a href="/set-lang?lang=ru" class="topbar-lang-link${getLocale() === 'ru' ? ' is-active' : ''}" hreflang="ru">${escapeHtml(t('nav.langRu'))}</a>
        <span class="muted">·</span>
        <a href="/set-lang?lang=en" class="topbar-lang-link${getLocale() === 'en' ? ' is-active' : ''}" hreflang="en">${escapeHtml(t('nav.langEn'))}</a>
      </span>
      <button type="button" class="theme-toggle" data-theme-toggle aria-label="${escapeHtml(t('themeToggle'))}" title="${escapeHtml(t('themeToggle'))}"><span data-theme-toggle-label>☀</span></button>
      ${!isAdmin ? `${canAccessAdmin ? `<a class="button" href="/admin">${escapeHtml(t('nav.admin'))}</a>` : ''}` : `<a class="button" href="/">${escapeHtml(t('nav.library'))}</a>`}
      ${isAuthenticated
      ? `<a class="button" href="/profile">${escapeHtml(userLabel)}</a><form method="post" action="/logout" class="topbar-logout-form">${csrfHiddenField(csrfToken)}<button type="submit" class="button">${escapeHtml(t('nav.logout'))}</button></form>`
      : `<a class="button" href="/login">${escapeHtml(t('nav.login'))}</a>`}
    </div>`;
}

/* ── Card HTML fragment cache (M7) ── */
const _cardHtmlCache = new Map();
const CARD_CACHE_MAX = 3000;
const CARD_CACHE_TTL = 600_000; // 10 minutes

function _cardCacheKey(book, flags) {
  return `${book.id}|${flags}`;
}

function getCachedCardHtml(key) {
  const cached = _cardHtmlCache.get(key);
  if (cached && Date.now() - cached.ts < CARD_CACHE_TTL) return cached.html;
  if (cached) _cardHtmlCache.delete(key);
  return null;
}

function setCachedCardHtml(key, html) {
  if (_cardHtmlCache.size >= CARD_CACHE_MAX) {
    const firstKey = _cardHtmlCache.keys().next().value;
    if (firstKey !== undefined) _cardHtmlCache.delete(firstKey);
  }
  _cardHtmlCache.set(key, { html, ts: Date.now() });
}

/** Clear all cached card HTML fragments. Call when book metadata is edited. */
export function clearCardHtmlCache() { _cardHtmlCache.clear(); }

/** «Убрать» из «Читаю» (/library/continue): дата и счётчик открытий нужны для «Отменить». */
function renderReadingRemoveButton(book, className) {
  const label = escapeHtml(t('library.removeFromReading'));
  const openCount = Math.max(1, Number(book.openCount) || 1);
  return `<button class="button ${className}" type="button" ${bookIdDataAttr(book.id)} data-reading-remove="1" data-reading-last-opened="${escapeHtml(book.lastOpenedAt || '')}" data-reading-open-count="${openCount}" title="${label}" aria-label="${label}">${escapeHtml(t('book.remove'))}</button>`;
}

/** «Убрать» on /library/want cards and rows (handled by attachWantActions, which toggles the entry off). */
function renderWantRemoveButton(book, className) {
  const label = escapeHtml(t('library.removeFromWant'));
  return `<button class="button ${className}" type="button" ${bookIdDataAttr(book.id)} data-want-button="1" title="${label}" aria-label="${label}">${escapeHtml(t('book.remove'))}</button>`;
}

export function renderBookGrid(items = [], { isAuthenticated = false, lazyDetails = false, batchSelect = false, user = null, hideDownloads = false, readBookIds = null, seriesContext = null, removeReading = false, removeWant = false } = {}) {
  const uniqueItems = uniqueBooksById(items);
  attachCoverTones(uniqueItems.filter((b) => b && !b.coverColor));
  const effectiveBatch = batchSelect && !hideDownloads;
  const canDl = canDownloadInUi(user);
  // Flags string encodes rendering-affecting state for cache key
  /* a3: per-card download stays visible alongside batch checkboxes (series / outside-series). */
  const coverUser = hideDownloads ? null : user;
  const sendKey = `${canSendToEmailInUi(coverUser) ? 'e' : ''}${canSendToTelegramInUi(coverUser) ? 't' : ''}`;
  const flags = `${getLocale()}|${effectiveBatch ? '1' : '0'}${hideDownloads ? '1' : '0'}${canDl ? '1' : '0'}${seriesContext ? 's' : ''}|${sendKey}a5`;
  const batchCb = (book) =>
    effectiveBatch
      ? `<label class="batch-select-hit" title="${escapeHtml(t('batch.selectTitle'))}"><input type="checkbox" class="batch-select-cb" ${batchSelectInputAttrs(book.id)} ${batchBookIdDataAttr(book.id)} aria-label="${escapeHtml(t('batch.selectAria'))}"></label>`
      : '';
  return `
    <div class="grid">
      ${uniqueItems.map((book) => {
    const isRead = readBookIds && readBookIds.has(book.id);
    /* readProgress входит в ключ кеша: иначе HTML карточки, отрендеренный
       без прогресса (на каталоге), переиспользуется на /library/continue,
       где прогресс реально присутствует — и полоска не появляется. */
    const progressKey = Math.round(Number(book.readProgress) || 0);
    const cacheKey = _cardCacheKey(book, `${flags}${isRead ? '1' : '0'}${book.libRate || 0}|p${progressKey}|d${Number(book.deleted) ? 1 : 0}|t${book.coverColor ? 1 : 0}`);
    // The reading page card embeds per-user open history, so it is never shared through the cache.
    const cached = removeReading || removeWant ? null : getCachedCardHtml(cacheKey);
    if (cached) return cached;
    const cardDl = hideDownloads ? '' : renderDownloadMenu(book, { compact: true, user });
    const seriesInfo = seriesContext
      ? (book.seriesList?.find((s) => s.name === seriesContext) || null)
      : null;
    const titlePrefix = seriesInfo?.seriesNo ? `${escapeHtml(String(seriesInfo.seriesNo))}. ` : '';
    const showSeries = !seriesContext && book.seriesList?.length;
    const html = `
        <article class="card" ${bookCardDataAttrs(book.id)}>
          ${batchCb(book)}
          ${renderCardCover(book, { readBookIds, downloadHtml: cardDl, user: coverUser })}
          <div class="meta">
            <h3><a href="${bookPagePath(book.id)}">${titlePrefix}${escapeHtml(book.title)}</a></h3>
            <div class="author">${book.authors ? renderAuthorLinks(book.authorsList, { limit: 1, bookAuthors: book.authors, popoverId: `card-a-${book.id}` }) : escapeHtml(t('book.authorUnknown'))}</div>
            ${renderBookLangBadge(book) ? `<div class="card-lang">${renderBookLangBadge(book)}</div>` : ''}
            ${showSeries ? `<div class="card-series">${renderSeriesLinks(book.seriesList, { limit: 1, popoverId: `card-s-${book.id}`, firstAuthor: book.authorsList?.[0] || firstAuthorValue(book.authors) })}</div>` : ''}
            ${book.readProgress > 0 ? `<div class="card-read-progress"><div class="read-progress-bar" role="progressbar" aria-valuenow="${Math.round(book.readProgress)}" aria-valuemin="0" aria-valuemax="100"><div class="read-progress-fill" style="width:${Math.round(book.readProgress)}%"></div></div><span class="read-progress-label">${Math.round(book.readProgress)}%</span></div>` : ''}
            ${removeReading ? `<div class="card-actions card-actions-favorites">${renderReadingRemoveButton(book, 'card-remove-reading-action')}</div>` : ''}
            ${removeWant ? `<div class="card-actions card-actions-favorites">${renderWantRemoveButton(book, 'card-remove-reading-action')}</div>` : ''}
          </div>
        </article>`;
    if (!removeReading && !removeWant) setCachedCardHtml(cacheKey, html);
    return html;
  }).join('')}
    </div>`;
}

export function renderFavoriteBookGrid(items = [], { batchSelect = false, user = null, readBookIds = null, seriesContext = null } = {}) {
  const uniqueItems = uniqueBooksById(items);
  const batchCb = (book) =>
    batchSelect
      ? `<label class="batch-select-hit" title="${escapeHtml(t('batch.selectTitle'))}"><input type="checkbox" class="batch-select-cb" ${batchSelectInputAttrs(book.id)} ${batchBookIdDataAttr(book.id)} aria-label="${escapeHtml(t('batch.selectAria'))}"></label>`
      : '';
  return `
    <div class="grid">
      ${uniqueItems.map((book) => {
    const seriesInfo = seriesContext
      ? (book.seriesList?.find((s) => s.name === seriesContext) || null)
      : null;
    const titlePrefix = seriesInfo?.seriesNo ? `${escapeHtml(String(seriesInfo.seriesNo))}. ` : '';
    const showSeries = !seriesContext && book.seriesList?.length;
    return `
        <article class="card" ${bookCardDataAttrs(book.id)}>
          ${batchCb(book)}
          ${renderCardCover(book, { readBookIds, downloadHtml: renderDownloadMenu(book, { compact: true, user }), user })}
          <div class="meta">
            <h3><a href="${bookPagePath(book.id)}">${titlePrefix}${escapeHtml(book.title)}</a></h3>
            <div class="author">${book.authors ? renderAuthorLinks(book.authorsList, { limit: 1, bookAuthors: book.authors, popoverId: `fav-a-${book.id}` }) : escapeHtml(t('book.authorUnknown'))}</div>
            ${renderBookLangBadge(book) ? `<div class="card-lang">${renderBookLangBadge(book)}</div>` : ''}
            ${showSeries ? `<div class="card-series">${renderSeriesLinks(book.seriesList, { limit: 1, popoverId: `card-s-${book.id}`, firstAuthor: book.authorsList?.[0] || firstAuthorValue(book.authors) })}</div>` : ''}
            <div class="card-actions card-actions-favorites">
              <button class="button card-remove-favorite-action" type="button" ${bookIdDataAttr(book.id)} data-bookmark-button="1">${escapeHtml(t('book.remove'))}</button>
            </div>
          </div>
        </article>`;
  }).join('')}
    </div>`;
}

/** Stable djb2-xor hash over code points; the Android app's `genrePatternHash` is the same function. */
export function genreSwatchHash(name) {
  let h = 5381;
  for (const ch of String(name || '')) h = ((h * 33) ^ ch.codePointAt(0)) >>> 0;
  return h;
}

/**
 * Patterned tile of a genre row: motif (8 kinds, `.genre-swatch.gm-N` in styles.css) and hue from the
 * genre's group, so the genres of one group share a look. Android draws the same tiles on its groups.
 */
export function renderGenreSwatch(genreCode) {
  const h = genreSwatchHash(getGenreGroup(genreCode) || genreCode);
  return `<span class="genre-swatch gm-${h % 8}" style="--gh:${h % 360}" aria-hidden="true"></span>`;
}

export function renderEntityGrid(items = [], facetBasePath = '/facet/authors', emptyText = null, readSeriesNames = null) {
  const empty = emptyText ?? t('browse.empty');
  if (!items.length) {
    return renderEmptyState({
      title: empty,
      text: t('facet.emptyText')
    });
  }
  const isSeries = facetBasePath.includes('series');
  const seriesBadge = (name) => isSeries && readSeriesNames && readSeriesNames.has(name) ? `<span class="read-series-badge">${READ_CHECK_SVG}</span>` : '';
  const isAuthors = facetBasePath.includes('/authors');
  const isGenres = facetBasePath.includes('/genres');
  return `
    <div class="table-list entity-list">
      ${items.map((item) => {
        const rawLabel = facetItemLabel(item, facetBasePath);
        const label = isAuthors ? (formatSingleAuthorName(rawLabel) || rawLabel) : rawLabel;
        return `
        <a class="table-row table-row-link" href="${facetBasePath}/${encodeURIComponent(item.name)}">
          <div style="display:flex;align-items:center">
            ${isGenres ? renderGenreSwatch(item.name) : ''}
            <span><strong>${escapeHtml(label)}</strong><br>
            <span class="muted">${countLabel('book', item.bookCount)} ${escapeHtml(t('entity.inLibrary'))}</span></span>
            ${seriesBadge(item.name)}
          </div>
        </a>`;
      }).join('')}
    </div>`;
}

/** Список серий на странице автора (как в разделе «Серии», счётчик — книги этого автора в серии). */
export function renderAuthorFacetSeriesList(series = [], outsideSeries = null, readSeriesNames = null, authorName = '', seriesReadCounts = null) {
  if (!series.length && !outsideSeries) {
    return '';
  }
  const authorParam = authorName ? `?author=${encodeURIComponent(authorName)}` : '';
  const seriesBadge = (seriesName) =>
    readSeriesNames && readSeriesNames.has(seriesName)
      ? `<span class="read-series-badge">${READ_CHECK_SVG}</span>`
      : '';
  const outsideRow = outsideSeries
    ? `
        <a class="table-row table-row-link" href="${escapeHtml(outsideSeries.href)}">
          <div>
            <strong>${escapeHtml(outsideSeries.label || t('authorPage.outsideSeries'))}</strong><br>
            <span class="muted">${countLabel('book', outsideSeries.bookCount || 0)}</span>
          </div>
        </a>`
    : '';
  const seriesRow = (s) => `
        <a class="table-row table-row-link" href="/facet/series/${encodeURIComponent(s.name)}${authorParam}">
          <div style="display:flex;align-items:center">
            <span><strong>${escapeHtml(s.displayName || s.name)}</strong><br>
            <span class="muted">${countLabel('book', s.bookCount)}${(() => {
              /* «· прочитано N» while a series is started but not finished (finished ones get the badge). */
              const n = seriesReadCounts?.get(s.name) || 0;
              return n > 0 && !(readSeriesNames && readSeriesNames.has(s.name))
                ? ` · ${escapeHtml(tp('series.readCountShort', { n: formatLocaleInt(n) }))}`
                : '';
            })()}</span></span>
            ${seriesBadge(s.name)}
          </div>
        </a>`;
  const { own, shared } = splitAuthorSeries(series);
  const ownRows = own.map(seriesRow).join('');
  const sharedBlock = shared.length
    ? `
    <h3 class="author-facet-shared-heading">${escapeHtml(t('authorPage.sharedSeries'))}</h3>
    <div class="table-list entity-list author-facet-series-entity-list">
      ${shared.map(seriesRow).join('')}
    </div>`
    : '';
  const ownBlock = ownRows || outsideRow
    ? `
    <div class="table-list entity-list author-facet-series-entity-list">
      ${ownRows}
      ${outsideRow}
    </div>`
    : '';
  return `${ownBlock}${sharedBlock}`;
}

/** Авторские серии (все книги серии — этого автора) отдельно от межавторских/издательских. */
function splitAuthorSeries(series = []) {
  const own = [];
  const shared = [];
  for (const s of series || []) (s.authorSeries === false ? shared : own).push(s);
  return { own, shared };
}

export function renderAuthorFacetStandaloneBookRows(books = [], batchSelect = false) {
  if (!books.length) {
    return '';
  }
  return `
    <div class="table-list compact-list author-facet-standalone-books">
      ${books
      .map((book) => {
        const id = escapeHtml(String(book.id));
        const title = escapeHtml(book.title || '');
        const meta = `${escapeHtml(formatLanguageLabel(book.lang || 'unknown'))} · ${escapeHtml(String(book.ext || 'fb2').toUpperCase())}`;
        const batchCb = batchSelect
          ? `<label class="batch-select-hit" title="${escapeHtml(t('batch.selectTitle'))}"><input type="checkbox" class="batch-select-cb" ${batchSelectInputAttrs(book.id)} ${batchBookIdDataAttr(book.id)} aria-label="${escapeHtml(t('batch.selectAria'))}"></label>`
          : '';
        return `
        <div class="author-facet-standalone-row" ${bookCardDataAttrs(book.id)}>
          ${batchCb}
          <a class="table-row-stack table-row-link compact-row author-facet-standalone-link" href="${bookPagePath(book.id)}">
            <div>
              <strong>${title}</strong><br>
              <span class="muted">${meta}</span>
            </div>
          </a>
        </div>`;
      })
      .join('')}
    </div>`;
}

function formatAuthorListSeriesNo(book) {
  const raw = book?.seriesNo ?? book?.seriesIndex ?? '';
  const s = String(raw || '').trim();
  if (!s || s === '0') return '';
  const num = parseFloat(s.replace(/[^\d.]/g, ''));
  if (Number.isFinite(num) && num > 0) return `${Number.isInteger(num) ? String(num) : String(num)}.`;
  return `${s}.`;
}

function renderBookLangBadge(book) {
  const code = String(book?.lang || '').trim();
  if (!code || code.toLowerCase() === 'unknown') return '';
  const label = formatLanguageLabel(code);
  return `<span class="book-lang-badge" title="${escapeHtml(t('meta.language'))}">${escapeHtml(label)}</span>`;
}

function renderAuthorListRating(book) {
  const r = Math.max(0, Math.min(5, Math.floor(Number(book?.libRate) || 0)));
  if (!r) return '';
  const label = tp('meta.ratingValue', { n: r });
  return `<span class="author-flibusta-rating" role="img" aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}"><span aria-hidden="true">${'★'.repeat(r)}</span></span>`;
}

/** «Отправить» в строке списка (как на странице книги); при одном доступном способе — сразу кнопка. */
function sendTargetsInUi(user) {
  return [
    canSendToEmailInUi(user) ? ['data-send-to-ereader="1"', t('book.toEmail')] : null,
    canSendToTelegramInUi(user) ? ['data-send-to-telegram="1"', t('telegram.sendToTelegram')] : null
  ].filter(Boolean);
}

/** «Отправить» на обложке карточки (вместо «Подробнее»); '' — если отправлять некуда. */
function renderCardSendMenu(book, user) {
  const items = sendTargetsInUi(user);
  if (!items.length) return '';
  const idAttr = bookIdDataAttr(book.id);
  if (items.length === 1) {
    const [attr, label] = items[0];
    return `<button class="button card-cover-action" type="button" ${idAttr} ${attr}>${escapeHtml(label)}</button>`;
  }
  const links = items
    .map(([attr, label]) => `<button type="button" class="download-format-link" ${idAttr} ${attr}>${escapeHtml(label)}</button>`)
    .join('');
  return `<details class="download-menu download-menu-compact card-send-menu">
    <summary class="button card-cover-action">${escapeHtml(t('book.send'))}</summary>
    <div class="download-menu-popover">${links}</div>
  </details>`;
}

function renderListSendMenu(book, user) {
  const items = sendTargetsInUi(user);
  if (!items.length) return '';
  const idAttr = bookIdDataAttr(book.id);
  if (items.length === 1) {
    const [attr, label] = items[0];
    return `<button class="button author-flibusta-email" type="button" ${idAttr} ${attr}>${escapeHtml(label)}</button>`;
  }
  const links = items
    .map(([attr, label]) => `<button type="button" class="download-format-link" ${idAttr} ${attr}>${escapeHtml(label)}</button>`)
    .join('');
  return `<span class="author-flibusta-dl author-flibusta-send"><details class="download-menu download-menu-compact">
    <summary class="button download-menu-trigger download-menu-trigger-compact">${escapeHtml(t('book.send'))}</summary>
    <div class="download-menu-popover">${links}</div>
  </details></span>`;
}

function renderAuthorFlibustaBookRow(book, {
  user = null, showSeriesNo = true, batchSelect = false, showAuthor = false, removeReading = false, removeWant = false
} = {}) {
  const no = showSeriesNo ? formatAuthorListSeriesNo(book) : '';
  const noHtml = no ? `<span class="author-flibusta-no">${escapeHtml(no)}</span>` : '';
  const ext = String(book.ext || 'fb2').toUpperCase();
  const langBadge = renderBookLangBadge(book);
  const meta = `<span class="muted author-flibusta-meta">${langBadge}${langBadge ? '<span class="author-flibusta-meta-sep">·</span>' : ''}${escapeHtml(ext)}</span>`;
  const rating = renderAuthorListRating(book);
  const authorHtml = showAuthor
    ? `<span class="author-flibusta-author muted">${book.authors
      ? renderAuthorLinks(book.authorsList, { limit: 1, bookAuthors: book.authors, popoverId: `list-a-${book.id}` })
      : escapeHtml(t('book.authorUnknown'))}</span>`
    : '';
  const batchCb = batchSelect
    ? `<label class="author-flibusta-batch" title="${escapeHtml(t('batch.selectTitle'))}"><input type="checkbox" class="batch-select-cb" ${batchSelectInputAttrs(book.id)} ${batchBookIdDataAttr(book.id)} aria-label="${escapeHtml(t('batch.selectAria'))}"></label>`
    : '';
  // DJVU, CBR, TXT, RTF, DOCX: no reader — the row keeps download / send.
  const readBtnLabel = `${t('book.read')} ${t('common.newTab')}`;
  const readBtn = !canOpenInWebReader(book.ext) ? '' : `<a class="button author-flibusta-read" href="${readPagePath(book.id)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(readBtnLabel)}" aria-label="${escapeHtml(readBtnLabel)}">${escapeHtml(t('book.read'))}</a>`;
  const dl = canDownloadInUi(user)
    ? `<span class="author-flibusta-dl">${renderDownloadMenu(book, { compact: true, user })}</span>`
    : '';
  const emailBtn = renderListSendMenu(book, user);
  const removeBtn = removeReading
    ? renderReadingRemoveButton(book, 'author-flibusta-remove-reading')
    : removeWant ? renderWantRemoveButton(book, 'author-flibusta-remove-reading') : '';
  const actions = `<span class="author-flibusta-actions">${readBtn}${dl}${emailBtn}${removeBtn}</span>`;
  const deletedHtml = Number(book.deleted)
    ? `<span class="deleted-badge deleted-badge--inline" title="${escapeHtml(t('book.deletedHint'))}">${escapeHtml(t('book.deletedBadge'))}</span>`
    : '';
  return `<li class="author-flibusta-book" ${bookCardDataAttrs(book.id)}>
    ${batchCb}${noHtml}<a class="author-flibusta-title" href="${bookPagePath(book.id)}">${escapeHtml(book.title || '')}</a>
    ${deletedHtml}${authorHtml}${rating}${meta}${actions}
  </li>`;
}

function seriesNoSortKey(book) {
  const raw = String(book?.seriesNo ?? book?.seriesIndex ?? '').trim();
  const num = parseFloat(raw.replace(/[^\d.]/g, ''));
  return Number.isFinite(num) ? num : Number.POSITIVE_INFINITY;
}

/**
 * Flibusta-style author bibliography: series headings + numbered book rows.
 */
export function renderAuthorFlibustaList({
  series = [],
  standaloneBooks = [],
  authorName = '',
  user = null,
  batchSelect = false
} = {}) {
  const authorParam = authorName ? `?author=${encodeURIComponent(authorName)}` : '';
  const rowOpts = { user, batchSelect };
  const groupSelect = (ariaLabel) => (batchSelect
    ? `<label class="author-flibusta-series-batch" title="${escapeHtml(ariaLabel)}"><input type="checkbox" class="author-flibusta-series-cb" aria-label="${escapeHtml(ariaLabel)}"></label>`
    : '');
  const renderSeriesBlocks = (list) => list
    .filter((s) => Array.isArray(s.books) && s.books.length)
    .map((s) => {
      const href = `/facet/series/${encodeURIComponent(s.name)}${authorParam}`;
      const ordered = [...s.books].sort((a, b) =>
        seriesNoSortKey(a) - seriesNoSortKey(b)
        || String(a.title || '').localeCompare(String(b.title || ''), undefined, { numeric: true, sensitivity: 'base' })
      );
      const books = ordered.map((book) => renderAuthorFlibustaBookRow(book, { ...rowOpts, showSeriesNo: true })).join('');
      const selectLabel = tp('authorPage.selectSeries', { name: s.displayName || s.name });
      return `<section class="author-flibusta-group">
        <h3 class="author-flibusta-series-title">${groupSelect(selectLabel)}<a href="${escapeHtml(href)}">${escapeHtml(s.displayName || s.name)}</a></h3>
        <ul class="author-flibusta-books">${books}</ul>
      </section>`;
    })
    .join('');
  const { own, shared } = splitAuthorSeries(series);
  const seriesBlocks = renderSeriesBlocks(own);
  const sharedBlocks = renderSeriesBlocks(shared);
  const sharedSection = sharedBlocks
    ? `<h3 class="author-facet-shared-heading">${escapeHtml(t('authorPage.sharedSeries'))}</h3>${sharedBlocks}`
    : '';
  const standaloneBlock = standaloneBooks.length
    ? `<section class="author-flibusta-group">
        <h3 class="author-flibusta-series-title">${groupSelect(t('authorPage.selectOutsideSeries'))}<span>${escapeHtml(t('authorPage.outsideSeries'))}</span></h3>
        <ul class="author-flibusta-books">${standaloneBooks.map((book) => renderAuthorFlibustaBookRow(book, { ...rowOpts, showSeriesNo: false })).join('')}</ul>
      </section>`
    : '';
  if (!seriesBlocks && !standaloneBlock && !sharedBlocks) return '';
  return `<div class="author-flibusta-list">${seriesBlocks}${standaloneBlock}${sharedSection}</div>`;
}

/**
 * Flat Flibusta-style book list for catalog / search / novinki (title + author rows).
 */
export function renderBookFlibustaList(books = [], { user = null, batchSelect = false, removeReading = false, removeWant = false } = {}) {
  const uniqueItems = uniqueBooksById(books);
  if (!uniqueItems.length) return '';
  const rows = uniqueItems
    .map((book) => renderAuthorFlibustaBookRow(book, {
      user,
      showSeriesNo: false,
      batchSelect,
      removeReading,
      removeWant,
      showAuthor: true
    }))
    .join('');
  return `<div class="author-flibusta-list catalog-book-list">
    <section class="author-flibusta-group catalog-book-list-group">
      <ul class="author-flibusta-books catalog-book-list-ul">${rows}</ul>
    </section>
  </div>`;
}

/** Label of a facet row ({ name, displayName }); genre rows follow the UI language. */
export function facetItemLabel(item, path = '') {
  if (String(path).endsWith('/genres')) return localizeGenreLabel(item?.name, item?.displayName);
  return item?.displayName || item?.name || '';
}

export function renderFacetSummaryBlock(title, items = [], path = '') {
  if (!title || !items.length || !path) {
    return '';
  }

  return `
    <section class="facet-summary-block">
      <span class="facet-summary-label">${escapeHtml(title)}:</span>
      ${items.map((item) => `<a class="facet-summary-link" href="${path}/${encodeURIComponent(item.name)}">${escapeHtml(facetItemLabel(item, path))}</a>`).join('<span class="facet-summary-sep">,</span>')}
    </section>`;
}

export function renderStatsRibbon(stats) {
  if (!stats) {
    return '';
  }

  return `
    <div class="stats-ribbon">
      <div class="stats-chip"><strong>${countLabel('book', stats.totalBooks)}</strong></div>
      <div class="stats-chip"><strong>${countLabel('author', stats.totalAuthors)}</strong></div>
      <div class="stats-chip"><strong>${countLabel('series', stats.totalSeries)}</strong></div>
      <div class="stats-chip"><strong>${countLabel('genre', stats.totalGenres)}</strong></div>
      <div class="stats-chip"><strong>${countLabel('language', stats.totalLanguages)}</strong></div>
    </div>`;
}

export function renderFacetHero({ title, total, summary = {}, description = '' }) {
  return `
    <section class="facet-hero">
      <div>
        <div class="muted">${escapeHtml(t('stats.librarySection'))}</div>
        <h2>${escapeHtml(title)}</h2>
        ${description ? `<p>${escapeHtml(description)}</p>` : ''}
      </div>
      <div class="facet-hero-stats">
        <div class="stats-chip"><strong>${countLabel('book', total)}</strong></div>
        ${summary.relatedItems?.length ? `<div class="stats-chip"><span class="muted">${escapeHtml(t('stats.related'))}</span><strong>${formatLocaleInt(Number(summary.relatedItems.length || 0))}</strong></div>` : ''}
        ${summary.secondaryItems?.length ? `<div class="stats-chip"><span class="muted">${escapeHtml(t('stats.more'))}</span><strong>${formatLocaleInt(Number(summary.secondaryItems.length || 0))}</strong></div>` : ''}
      </div>
    </section>`;
}

export function renderSectionIntro(title, text, actions = []) {
  return `
    <section class="section-intro">
      <div>
        <h3>${escapeHtml(title)}</h3>
        <p>${escapeHtml(text)}</p>
      </div>
      ${actions.length ? `<div class="actions">${actions.map((action) => `<a class="button" href="${action.href}">${escapeHtml(action.label)}</a>`).join('')}</div>` : ''}
    </section>`;
}

export function renderBookMetaList(book, details) {
  const genreCodes = book.genres ? parseGenreCodes(book.genres) : [];
  const genreLinks = genreCodes.length
    ? genreCodes.map((code) => `<a href="/facet/genres/${encodeURIComponent(code)}">${escapeHtml(formatGenreLabel(code))}</a>`).join(', ')
    : escapeHtml(t('meta.genresNone'));
  return `
    <div class="detail-meta-list">
      <div class="detail-meta-item"><span class="muted">${escapeHtml(t('meta.language'))}</span><strong>${escapeHtml(formatLanguageLabel(book.lang || 'unknown'))}</strong></div>
      <div class="detail-meta-item"><span class="muted">${escapeHtml(t('meta.format'))}</span><strong>${escapeHtml(book.ext || 'fb2')}</strong></div>
      <div class="detail-meta-item"><span class="muted">${escapeHtml(t('meta.genres'))}</span><strong class="detail-meta-genres">${genreLinks}</strong></div>
    </div>`;
}

export function renderDiscoveryTiles(items = []) {
  return `
    <div class="discovery-grid">
      ${items.map((item) => `
        <a class="discovery-tile" href="${item.href}">
          <span class="muted">${escapeHtml(item.kicker || '')}</span>
          <strong>${escapeHtml(item.title)}</strong>
          <span>${escapeHtml(item.text || '')}</span>
        </a>
      `).join('')}
    </div>`;
}

export function renderMiniBookList(title, items = [], emptyText = null) {
  const empty = emptyText ?? t('mini.empty');
  const body = items.length
    ? items.map((item) => `
          <a class="table-row table-row-stack table-row-link compact-row" href="${bookPagePath(item.id)}">
            <div>
              <strong>${escapeHtml(item.title)}</strong><br>
              <span class="muted">${escapeHtml(formatAuthorLabel(item.authors))}</span>
            </div>
          </a>
        `).join('')
    : `<div class="empty-state empty-state-inline"><p>${escapeHtml(empty)}</p></div>`;
  return `
    <section class="kpi">
      <div class="section-title"><h2 style="font-size:18px;">${escapeHtml(title)}</h2></div>
      <div class="table-list compact-list">
        ${body}
      </div>
    </section>`;
}

export function renderHomeShelf({ title, href, items, type = 'books', facetBasePath = '', isAuthenticated = false, showBatch = false, batchSelect = false, user = null, readBookIds = null, listView = false, extraActions = '' } = {}) {
  const batchToolbar = showBatch && items.length && canDownloadInUi(user)
    ? renderBatchDownloadToolbar({ adhoc: true }, { user })
    : '';
  const withCheckboxes = Boolean(batchToolbar) || (batchSelect && canDownloadInUi(user));
  const body = type === 'books'
    ? (items.length
      ? (listView
        ? renderBookFlibustaList(items, { user, batchSelect: withCheckboxes })
        : renderBookGrid(items, { isAuthenticated, batchSelect: withCheckboxes, user, readBookIds }))
      : renderEmptyState({ title: t('home.shelfEmptyTitle'), text: t('home.shelfEmptyText') }))
    : renderEntityGrid(items, facetBasePath, t('home.entityEmpty'));
  const wrapped = batchToolbar ? `<div class="batch-select-scope">${batchToolbar}${body}</div>` : body;
  const viewAttr = type === 'books' && listView ? ' data-home-view="list"' : type === 'books' ? ' data-home-view="grid"' : '';
  return `
    <section class="library-shelf"${viewAttr}>
      <div class="section-title">
        <h2>${escapeHtml(title)}</h2>
        ${href || extraActions ? `<div class="actions">${extraActions}${href ? `<a class="shelf-link" href="${href}">${escapeHtml(t('home.showAll'))}</a>` : ''}</div>` : ''}
      </div>
      ${wrapped}
    </section>`;
}

export function renderSiteLogoImg(className = 'brand-logo') {
  const ui = getUiCustomization();
  if (ui.showLogo === false) return '';
  const fallback = bundledLogoUrl();
  const src = ui.logoUrl || fallback;
  return `<img src="${escapeHtml(src)}" alt="" class="${className}" data-img-error="fallback" data-fallback-src="${escapeHtml(fallback)}">`;
}

function renderBrandLogoImg(className = 'brand-logo') {
  return renderSiteLogoImg(className);
}

export function renderFaviconLinks() {
  const ui = getUiCustomization();
  const icon = ui.faviconUrl || bundledFaviconUrl();
  const apple = ui.faviconAppleUrl || bundledFaviconAppleUrl();
  const appTitle = siteTitleForDisplay();
  return `<link rel="icon" href="${escapeHtml(icon)}" type="image/png">
  <link rel="apple-touch-icon" href="${escapeHtml(apple)}">
  <meta name="mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-status-bar-style" content="default">
  <meta name="apple-mobile-web-app-title" content="${escapeHtml(appTitle)}">`;
}

/** Login has no app.js: keep its browser-chrome color in step with the boot-selected theme. */
function renderThemeColorSyncScript() {
  return `<script${cspNonceAttr()}>
    (() => {
      const meta = document.querySelector('meta[name="theme-color"]');
      if (!meta) return;
      const apply = () => {
        try {
          const styles = getComputedStyle(document.documentElement);
          const background = (styles.getPropertyValue('--bg-side') || styles.getPropertyValue('--bg')).trim();
          if (/^#[0-9a-f]{3,6}$/i.test(background)) meta.setAttribute('content', background);
        } catch { /* keep the static color */ }
      };
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', apply, { once: true });
      else apply();
      new MutationObserver(apply).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    })();
  </script>`;
}

/**
 * Delegated DOM handlers for declarative attributes (replaces inline on* handlers so CSP
 * can drop 'unsafe-inline' from script-src). Placed in <head> so capture-phase image
 * load/error listeners are active before any <img> renders.
 */
export function renderInlineDomBootScript() {
  return `<script${cspNonceAttr()}>!function(){document.addEventListener('error',function(e){var el=e.target;if(!el||el.tagName!=='IMG')return;var m=el.dataset&&el.dataset.imgError;if(!m)return;if(m==='remove'){el.remove();return;}if(m==='hide'){el.style.display='none';return;}if(m==='remove-parent-fallback'){var p=el.parentElement;el.remove();if(p)p.classList.add('is-fallback');return;}if(m==='fallback'||m==='fallback-parent'){if(el.dataset.fallback!=='1'&&el.dataset.fallbackSrc){el.dataset.fallback='1';el.src=el.dataset.fallbackSrc;}else if(m==='fallback-parent'&&el.parentElement){el.parentElement.style.display='none';}else{el.style.display='none';}}},true);document.addEventListener('load',function(e){var el=e.target;if(el&&el.tagName==='IMG'&&el.dataset&&el.dataset.imgLoadedClass){el.classList.add(el.dataset.imgLoadedClass);}},true);document.addEventListener('change',function(e){var el=e.target;if(!el||!el.dataset)return;if(el.dataset.autoSubmit==='1'&&el.form){el.form.submit();return;}if(el.dataset.fileToTextarea&&el.form){var f=el.files&&el.files[0],ta=el.form.elements[el.dataset.fileToTextarea];if(f&&ta)f.text().then(function(s){ta.value=s;});}});document.addEventListener('click',function(e){var back=e.target&&e.target.closest&&e.target.closest('[data-history-back]');if(back){e.preventDefault();if(window.history.length>1){window.history.back();}else{var h=back.getAttribute('href');if(h)window.location.href=h;}return;}var tog=e.target&&e.target.closest&&e.target.closest('[data-toggle-parent-open]');if(tog&&!e.target.closest('input,button,a,label,select,textarea')){var p=tog.parentElement;if(p)p.dataset.open=p.dataset.open==='1'?'':'1';}});}()</script>`;
}

function renderWebFontLinks() {
  const ui = getUiCustomization();
  const families = [];
  const activeWebfont = FONT_FAMILY_WEBFONT[ui.fontFamily];
  if (activeWebfont) {
    families.push(activeWebfont);
  }
  if (DISPLAY_FONT_WEBFONT && !families.includes(DISPLAY_FONT_WEBFONT)) {
    families.push(DISPLAY_FONT_WEBFONT);
  }
  const coverWebfont = COVER_TITLE_FONTS[ui.coverTitleFont]?.webfont;
  if (coverWebfont && !families.includes(coverWebfont)) families.push(coverWebfont);
  const manuscriptWebfont = COVER_TITLE_FONTS[ui.manuscriptFont]?.webfont;
  if (manuscriptWebfont && !families.includes(manuscriptWebfont)) families.push(manuscriptWebfont);
  return families.map((f) => `<link href="/fonts/${f}.css" rel="stylesheet">`).join('\n  ');
}

function renderUiFontFaceStyle() {
  const ui = getUiCustomization();
  if (ui.fontFamily !== 'custom' || !ui.customFontUrl || !ui.customFontFormat) return '';
  const name = String(ui.customFontName || 'Custom Font').replace(/["\\]/g, '').trim().slice(0, 64) || 'Custom Font';
  return `<style>@font-face{font-family:'${name}';src:url('${ui.customFontUrl}') format('${ui.customFontFormat}');font-display:swap;font-weight:400;font-style:normal;}</style>`;
}

function renderUiCustomizationStyle() {
  const ui = getUiCustomization();
  const vars = [...getThemeCssVars(), ...coverFallbackToCssVars(ui), ...manuscriptToCssVars(ui)];
  if (!vars.length) return '';
  return `<style>:root{${vars.join(';')}}</style>`;
}

function uiHtmlRootAttrs() {
  const ui = getUiCustomization();
  let attrs = '';
  if (hasUiThemeColorsConfigured()) attrs += ' data-ui-theme="1"';
  if (usesPanelGlass()) {
    attrs += ' data-ui-sliders="1"';
  }
  if (ui.hasBackground) attrs += ' data-ui-bg="1"';
  if (ui.hasHeader) {
    attrs += ' data-ui-header="1"';
    attrs += ` data-ui-header-fit="${ui.headerSize === 'cover' ? 'cover' : 'contain'}"`;
  }
  if (ui.showLogo === false) attrs += ' data-ui-logo="0"';
  if (ui.manuscriptWash === false) attrs += ' data-ui-manuscript="0"';
  if (ui.book3d === false) attrs += ' data-ui-book3d="0"';
  if (ui.pageTransitions === false) attrs += ' data-ui-transitions="0"';
  /* space-separated, so CSS can test each effect with [data-ui-decor~="…"] */
  if (ui.decor) attrs += ` data-ui-decor="${escapeHtml(String(ui.decor).split(',').join(' '))}"`;
  if (ui.coverDim === false) attrs += ' data-ui-cover-dim="0"';
  if (hasUiThemeShapeConfigured()) attrs += ' data-ui-shape="1"';
  if (hasUiThemeTypographyConfigured()) attrs += ' data-ui-typography="1"';
  const coverPair = coverFallbackPair();
  attrs += ` data-cover-fallback="${escapeHtml(coverPair.dark)}" data-cover-fallback-light="${escapeHtml(coverPair.light)}"`;
  return attrs;
}

function renderThemeBootScript() {
  return `<script${cspNonceAttr()}>
    (() => {
      try {
        const savedTheme = localStorage.getItem('theme-preference');
        const theme = savedTheme === 'light' || savedTheme === 'dark'
          ? savedTheme
          : (window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
        document.documentElement.dataset.theme = theme;
      } catch {
        document.documentElement.dataset.theme = 'dark';
      }
      /* Page transitions (CSS @view-transition, Chrome 126+): a cover flies from its card to the book page
         and back. Must be registered before the first render (pagereveal), hence here in <head>. Off with
         the admin switch (data-ui-transitions="0"), in E-Ink mode and with reduced motion (CSS). */
      const vtOff = () => document.documentElement.dataset.uiTransitions === '0' || document.documentElement.dataset.eink === '1';
      const pathOf = (url) => { try { return new URL(url, location.href).pathname; } catch { return ''; } };
      const coverFor = (path) => [...document.querySelectorAll('a.cover[href]')].find((a) => pathOf(a.href) === path);
      const clearNames = () => document.querySelectorAll('a.cover[style*="view-transition-name"]').forEach((a) => { a.style.viewTransitionName = ''; });
      window.addEventListener('pageswap', (e) => {
        if (!e.viewTransition) return;
        if (vtOff()) { e.viewTransition.skipTransition(); return; }
        clearNames();
        const to = pathOf(e.activation && e.activation.entry ? e.activation.entry.url : '');
        if (to.startsWith('/book/') && !location.pathname.startsWith('/book/')) {
          const a = coverFor(to);
          if (a) a.style.viewTransitionName = 'book-cover';
        }
      });
      window.addEventListener('pagereveal', (e) => {
        if (!e.viewTransition) return;
        if (vtOff()) { e.viewTransition.skipTransition(); return; }
        clearNames();
        const nav = window.navigation;
        const from = pathOf(nav && nav.activation && nav.activation.from ? nav.activation.from.url : '');
        if (from.startsWith('/book/') && !location.pathname.startsWith('/book/')) {
          const a = coverFor(from);
          if (a) {
            a.style.viewTransitionName = 'book-cover';
            e.viewTransition.finished.finally(() => { a.style.viewTransitionName = ''; });
          }
        }
      });
    })();
  </script>`;
}

/** Личные разделы («Моя библиотека»): пункты сайдбара и активность хаба в нижней навигации. */
const MY_LIBRARY_PATHS = [
  '/library/my', '/library/continue', '/library/want', '/library/following', '/library/rated', '/favorites', '/shelves',
  '/library/read', '/library/bookmarks', '/library/notes'
];

function renderBottomNav({ user = null, currentPath = '', isAdmin = false } = {}) {
  if (isAdmin) return '';
  const path = String(currentPath || '');
  const isAuthed = Boolean(user);
  const item = (href, label, active) =>
    `<a class="bottom-nav-item${active ? ' is-active' : ''}" href="${escapeHtml(href)}"><span>${escapeHtml(label)}</span></a>`;
  const homeActive = path === '/' || path === '';
  const catalogActive = path.startsWith('/catalog');
  const myActive = MY_LIBRARY_PATHS.some((p) => path === p || path.startsWith(`${p}/`) || path.startsWith(`${p}?`));
  const loginActive = path.startsWith('/login');
  return `
    <nav class="bottom-nav" aria-label="${escapeHtml(t('aria.sidebar'))}" data-bottom-nav>
      ${item('/', t('nav.bottomHome'), homeActive)}
      ${item('/catalog', t('nav.bottomCatalog'), catalogActive)}
      ${isAuthed
      ? item('/library/my', t('nav.bottomMyLibrary'), myActive) // the profile is the user chip in the top bar
      : item('/login', t('nav.bottomLogin'), loginActive)}
    </nav>`;
}

function renderLoginLogoBlock() {
  const ui = getUiCustomization();
  if (ui.showLogo === false || !ui.showLogoOnLogin) return '';
  const fallback = bundledLogoUrl();
  const src = ui.logoUrl || fallback;
  return `<div class="login-brand-logo"><img src="${escapeHtml(src)}" alt="" class="login-logo-img" data-img-error="fallback-parent" data-fallback-src="${escapeHtml(fallback)}"></div>`;
}

/** Sidebar QR: phone camera opens the Android app download page. */
function renderAppDownloadWidget() {
  const url = escapeHtml(APP_DOWNLOAD_URL);
  return `
    <div class="sidebar-app-download">
      <button type="button" class="sidebar-app-download-btn" data-app-download-open data-app-download-url="${url}" aria-label="${escapeHtml(t('profile.appDownload.label'))}: ${escapeHtml(t('profile.appDownload.sidebarAria'))}" title="${escapeHtml(t('profile.appDownload.title'))}">
        <span class="sidebar-app-download-qr" data-app-download-qr aria-hidden="true">${appDownloadQrSvg()}</span>
        <span class="sidebar-app-download-label">${escapeHtml(t('profile.appDownload.label'))}</span>
      </button>
    </div>`;
}

/**
 * Profile QR for one-time app sign-in (filled by public/app.js).
 */
export function renderAppPairWidget() {
  return `
    <div class="app-pair-panel" data-app-pair-root data-app-pair-variant="panel" data-app-pair-autoload="1">
      <strong>${escapeHtml(t('profile.appPair.title'))}</strong>
      <p class="muted app-pair-hint">${escapeHtml(t('profile.appPair.hint'))}</p>
      <p class="app-pair-app-link"><a href="${escapeHtml(APP_DOWNLOAD_URL)}" target="_blank" rel="noopener noreferrer">${escapeHtml(t('profile.appPair.appLink'))}</a></p>
      <div class="app-pair-body">
        <div class="app-pair-qr-wrap" data-app-pair-qr aria-hidden="true"></div>
        <div class="app-pair-meta">
          <div class="app-pair-meta-row"><span class="muted">${escapeHtml(t('profile.appPair.serverUrl'))}</span> <code data-app-pair-url></code></div>
          <div class="app-pair-meta-row"><span class="muted">${escapeHtml(t('profile.appPair.username'))}</span> <code data-app-pair-user></code></div>
          <p class="muted app-pair-expires" data-app-pair-expires></p>
          <p class="app-pair-error" data-app-pair-error hidden></p>
          <div class="actions">
            <button type="button" class="button" data-app-pair-refresh>${escapeHtml(t('profile.appPair.refresh'))}</button>
          </div>
        </div>
      </div>
    </div>`;
}

function renderUserSidebar({
  query = '',
  field = 'all',
  stats,
  user = null,
  currentPath = '/',
  canAccessAdmin = false,
  csrfToken = ''
}) {
  const appDownloadFooter = `<div class="sidebar-footer">${renderAppDownloadWidget()}</div>`;
  return `
    <aside class="sidebar sidebar-user" aria-label="${escapeHtml(t('aria.sidebar'))}">
      <div class="sidebar-user-scroll">
        <div class="brand">
          <a href="/" class="brand-home-link" title="${escapeHtml(t('nav.home'))}">
            ${renderBrandLogoImg()}
            <span class="brand-title">${escapeHtml(siteTitleForDisplay())}</span>
          </a>
        </div>
        ${renderSidebarNavigation(user, currentPath, stats)}
        ${renderChromeAccountTools({
    isAdmin: false,
    canAccessAdmin,
    isAuthenticated: Boolean(user),
    userLabel: user?.username || '',
    csrfToken,
    className: 'sidebar-tools'
  })}
      </div>
      ${appDownloadFooter}
    </aside>
    <div class="sidebar-overlay" data-sidebar-overlay></div>`;
}

function renderAdminSidebar(currentPath = '/admin', { user = null, csrfToken = '' } = {}) {
  const ver = getPackageVersion();
  const link = (href, label, exact = false) => {
    const active = exact ? currentPath === href : currentPath === href || currentPath.startsWith(`${href}/`);
    return `<a class="${active ? 'active' : ''}" href="${href}">${label}</a>`;
  };
  return `
    <aside class="sidebar sidebar-admin" aria-label="${escapeHtml(t('aria.sidebarAdmin'))}">
      <div class="sidebar-admin-scroll">
        <div class="brand">
          <a href="/" class="brand-home-link" title="${escapeHtml(t('nav.library'))}">
            ${renderBrandLogoImg()}
            <span class="brand-title">${escapeHtml(siteTitleForDisplay())}</span>
          </a>
          <p class="admin-sidebar-badge">${escapeHtml(t('admin.badge'))}</p>
        </div>
        <div class="sidenav-links">
          ${link('/admin', t('admin.nav.dashboard'), true)}
          ${link('/admin/sources', t('admin.nav.sources'))}
          ${link('/admin/duplicates', t('admin.nav.duplicates'))}
          ${link('/admin/content', t('admin.nav.content'))}
          ${link('/admin/conversion', t('admin.nav.conversion'))}
          <div class="sidenav-group-label">${escapeHtml(t('admin.nav.groupAccess'))}</div>
          ${link('/admin/users', t('admin.nav.users'))}
          ${link('/admin/smtp', t('admin.nav.smtp'))}
          ${link('/admin/telegram', t('admin.nav.telegram'))}
          <div class="sidenav-group-label">${escapeHtml(t('admin.nav.groupSite'))}</div>
          ${link('/admin/appearance', t('admin.nav.appearance'))}
          <div class="sidenav-group-label">${escapeHtml(t('admin.nav.groupSystem'))}</div>
          ${link('/admin/events', t('admin.nav.events'))}
          ${link('/admin/update', t('admin.nav.backup'))}
        </div>
      </div>
      <div class="admin-sidebar-footer">
        ${renderChromeAccountTools({
    isAdmin: true,
    canAccessAdmin: true,
    isAuthenticated: Boolean(user),
    userLabel: user?.username || '',
    csrfToken,
    className: 'sidebar-tools'
  })}
        <a href="https://github.com/Habsaec/inpx-library-server/releases" target="_blank" rel="noopener" class="admin-sidebar-version" data-operations-field="appVersion" style="text-decoration:none;color:inherit">v${escapeHtml(ver)}</a>
      </div>
    </aside>
    <div class="sidebar-overlay" data-sidebar-overlay></div>`;
}

/* Started books → percent; app.js adds the bar to cards, list rows and the book page. */
function renderReadProgressJson(user, isAdmin) {
  if (!user?.username || isAdmin) return '';
  let map = {};
  try {
    map = getInProgressBookMap(user.username);
  } catch {
    return '';
  }
  return Object.keys(map).length
    ? `<script type="application/json" id="ui-read-progress">${JSON.stringify(map).replace(/</g, '\\u003c')}</script>`
    : '';
}

/**
 * Admin previewing a theme set (cookie, Admin → Appearance → Наборы → «Посмотреть»): a bar on top of
 * every page with «Активировать сейчас» (show it to everyone) and «Закрыть». Only the admin sees the set.
 */
function renderThemeSetPreviewBanner(user, csrfToken = '') {
  const set = currentThemeSetPreview();
  if (!set) return '';
  const token = csrfToken || csrfTokenForSession(user.username, user.sessionGen || 0);
  return `<div class="theme-set-preview-bar" role="status">
    <span class="theme-set-preview-bar-text">${escapeHtml(tp('admin.ui.sets.previewBanner', { name: set.name }))}</span>
    <span class="theme-set-preview-bar-actions">
      <form method="post" action="/admin/settings/ui/sets/${escapeHtml(set.id)}/activate" data-confirm="${escapeHtml(t('admin.ui.sets.confirmActivate'))}">
        ${csrfHiddenField(token)}
        <button type="submit" class="button button-primary">${escapeHtml(t('admin.ui.sets.activate'))}</button>
      </form>
      <a class="button" href="/admin/settings/ui/sets/preview-stop">${escapeHtml(t('admin.ui.sets.previewClose'))}</a>
    </span>
  </div>`;
}

function renderSiteHeaderBanner(ui) {
  const light = ui.headerVariants.light || ui.headerUrl;
  const dark = ui.headerVariants.dark || ui.headerUrl;
  if (light === dark) {
    const img = `<img src="${escapeHtml(light)}" alt="">`;
    /* Bundled banner ships responsive WebP and an optimized PNG fallback; uploaded headers are WebP already. */
    const picture = ui.headerBundledSrcset && light === ui.headerUrl
      ? `<picture><source srcset="${escapeHtml(ui.headerBundledSrcset)}" sizes="(min-width: 1000px) 1240px, 100vw" type="image/webp">${img}</picture>`
      : img;
    return `<div class="site-header-banner" aria-hidden="true">${picture}</div>`;
  }
  const images = [[light, 'light'], [dark, 'dark']].filter(([url]) => url).map(([url, theme]) =>
    `<img src="${escapeHtml(url)}" data-header-theme="${theme}" alt="" loading="lazy">`).join('');
  return `<div class="site-header-banner" aria-hidden="true">${images}</div>`;
}

export function pageShell({ title, content, user, query = '', field = 'all', stats, flash = '', indexStatus, breadcrumbs = [], mode = 'user', currentPath = '', csrfToken = '', readBookIds = null }) {
  const isAdmin = mode === 'admin';
  const isAuthenticated = Boolean(user);
  const canAccessAdmin = user?.role === 'admin';
  const userLabel = user?.username || '';
  const htmlLang = getLocale() === 'en' ? 'en' : 'ru';
  const siteDisplay = siteTitleForDisplay();
  const pageUi = getUiCustomization();
  const topbarLogo = renderBrandLogoImg('topbar-brand-logo');
  return `<!doctype html>
<html lang="${htmlLang}"${uiHtmlRootAttrs()}>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  ${csrfToken ? `<meta name="csrf-token" content="${escapeHtml(csrfToken)}">` : ''}
  <title>${title !== siteDisplay ? escapeHtml(siteDisplay) + ' \u2014 ' + escapeHtml(title) : escapeHtml(title)}</title>
  ${renderThemeBootScript()}
  ${renderInlineDomBootScript()}
  ${renderFaviconLinks()}
  <link rel="manifest" href="${escapeHtml(bundledManifestUrl())}">
  <meta name="theme-color" content="#1a1a2e">
  ${renderWebFontLinks()}
  ${renderUiFontFaceStyle()}
  <link rel="stylesheet" href="/${CSS_ASSET_FILE}?v=${STATIC_ASSET_VERSION}">
  ${renderUiCustomizationStyle()}
  <style>
    .spinner{display:block;width:36px;height:36px;border:4px solid rgba(255,255,255,.15);border-top-color:var(--accent-hover,#a1671b);border-radius:50%;animation:spin .7s linear infinite;}
    html[data-theme="light"] .spinner{border-color:rgba(0,0,0,.12);border-top-color:var(--accent-hover,#a1671b);}
    @keyframes spin{to{transform:rotate(360deg);}}
    .nav-progress{position:fixed;top:0;left:0;height:3px;width:0;background:var(--accent-hover,#a1671b);z-index:99999;opacity:0;pointer-events:none;transition:opacity .15s;}
    .nav-progress.active{opacity:1;animation:nav-grow 12s cubic-bezier(.08,.4,.2,1) forwards;}
    @keyframes nav-grow{0%{width:0}15%{width:35%}40%{width:65%}65%{width:82%}100%{width:97%}}
  </style>
</head>
<body data-download-allowed="${canDownloadInUi(user) ? '1' : '0'}" data-batch-zip-max="${BATCH_ZIP_MAX}">
<div class="ui-decor" aria-hidden="true"></div>
  <div class="nav-progress" id="nav-progress"></div>
  <script${cspNonceAttr()}>!function(){var b=document.getElementById('nav-progress');if(!b)return;function done(){b.classList.remove('active')}done();window.addEventListener('pageshow',done);window.addEventListener('popstate',done);document.addEventListener('click',function(e){var a=e.target.closest('a[href]');if(!a)return;var h=a.getAttribute('href');if(!h||h.charAt(0)==='#'||a.target==='_blank'||e.ctrlKey||e.metaKey||e.shiftKey)return;b.classList.add('active')});document.addEventListener('submit',function(){b.classList.add('active')})}()</script>
  <script src="${clientI18nScriptUrl()}" defer></script>
  ${readBookIds && readBookIds.size ? `<script type="application/json" id="ui-read-ids">${JSON.stringify([...readBookIds])}</script>` : ''}
  ${renderReadProgressJson(user, isAdmin)}
  <a class="skip-to-content" href="#main-content">${escapeHtml(t('skipToContent'))}</a>
  <div class="shell">
    ${isAdmin
      ? renderAdminSidebar(currentPath, { user, csrfToken })
      : renderUserSidebar({ query, field, stats, user, currentPath, canAccessAdmin, csrfToken })}
    <div class="main-wrap">
      ${!isAdmin && pageUi.hasHeader ? renderSiteHeaderBanner(pageUi) : ''}
      <header class="topbar ${isAdmin ? 'topbar-admin' : ''}" data-topbar>
        <button class="sidebar-toggle" type="button" aria-label="${escapeHtml(t('sidebarOpen'))}" data-sidebar-toggle aria-expanded="false">☰</button>
        ${topbarLogo ? `<a href="${isAdmin ? '/admin' : '/'}" class="topbar-brand" title="${escapeHtml(isAdmin ? t('nav.library') : t('nav.home'))}" aria-label="${escapeHtml(isAdmin ? t('nav.library') : t('nav.home'))}">
          ${topbarLogo}
        </a>` : ''}
        ${isAdmin && title ? `<h1 class="topbar-page-title">${escapeHtml(title)}</h1>` : ''}
        ${!isAdmin ? `<div class="topbar-main">${renderTopbarSearch(query, field)}</div>` : ''}
        <div class="topbar-right">
          ${!isAdmin ? `<button type="button" class="topbar-search-toggle" data-topbar-search-toggle aria-label="${escapeHtml(t('topbar.searchToggle'))}" aria-expanded="false" aria-controls="global-search-input" title="${escapeHtml(t('topbar.searchToggle'))}">⌕</button>` : ''}
          ${isAuthenticated && userLabel ? `<a class="topbar-user-chip${String(currentPath || '').startsWith('/profile') ? ' is-active' : ''}" href="/profile"${String(currentPath || '').startsWith('/profile') ? ' aria-current="page"' : ''} title="${escapeHtml(userLabel)}" aria-label="${escapeHtml(`${Array.from(String(userLabel))[0]?.toUpperCase() || '?'} ${userLabel}`)}"><span class="topbar-user-initial" aria-hidden="true">${escapeHtml(Array.from(String(userLabel))[0]?.toUpperCase() || '?')}</span> <span class="topbar-user-name">${escapeHtml(userLabel)}</span></a>` : ''}
          ${renderChromeAccountTools({
        isAdmin,
        canAccessAdmin,
        isAuthenticated,
        userLabel,
        csrfToken,
        className: 'topbar-desktop-tools'
      })}
        </div>
      </header>
    ${isAdmin ? renderAdminIndexControls(indexStatus) : renderIndexStatus(indexStatus, stats)}
    ${flash ? renderAlert('success', flash) : ''}
    ${renderBreadcrumbs(breadcrumbs)}
    <div class="layout">
      <main id="main-content" class="panel">${canAccessAdmin ? renderThemeSetPreviewBanner(user, csrfToken) : ''}${content}</main>
    </div>
    </div>
  </div>
  ${!isAdmin ? renderBottomNav({ user, currentPath, isAdmin }) : ''}
  <button class="scroll-to-top" type="button" data-scroll-top aria-label="${escapeHtml(t('scrollTop'))}">↑</button>
  <script src="/book-ref.js?v=${STATIC_ASSET_VERSION}" defer></script>
  <script src="/${APP_ASSET_FILE}?v=${STATIC_ASSET_VERSION}" defer></script>
  <script src="/decor.js?v=${STATIC_ASSET_VERSION}" defer></script>
  <script${cspNonceAttr()}>
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }
  </script>
</body>
</html>`;
}

export function renderMaintenance({ user, stats, csrfToken = '' }) {
  const content = `
    <div class="empty-state" style="min-height:50vh;display:flex;flex-direction:column;align-items:center;justify-content:center">
      <div class="spinner" style="margin-bottom:24px"></div>
      <strong style="font-size:20px">${escapeHtml(t('maintenance.title'))}</strong>
      <span class="muted" style="margin-top:8px;max-width:440px;text-align:center">${escapeHtml(t('maintenance.text'))}</span>
    </div>
    <script${cspNonceAttr()}>setTimeout(function(){location.reload()},10000)</script>`;
  return pageShell({
    title: t('maintenance.title'),
    content,
    user,
    stats,
    csrfToken,
    currentPath: '/'
  });
}

export function renderLoginScreen({
  title,
  subtitle,
  action,
  error = '',
  successMessage = '',
  extraHtml = '',
  beforeFormHtml = '',
  hideForm = false,
  submitLabel,
  passwordAutocomplete = 'current-password',
  captchaHtml = '',
  headExtra = '',
  hidePasswordField = false,
  hideUsernameField = false,
  usernameLabel,
  usernameName = 'username',
  usernameType = 'text',
  usernameAutocomplete = 'username',
  hiddenFieldsHtml = '',
  extraFieldsHtml = '',
  confirmPasswordField = false,
  passwordLabel
}) {
  const submit = submitLabel || t('login.submit');
  const userLabel = usernameLabel || t('login.username');
  const passLabel = passwordLabel || t('login.password');
  const htmlLang = getLocale() === 'en' ? 'en' : 'ru';
  const siteDisplay = siteTitleForDisplay();
  const userFieldId = usernameName === 'username' ? 'username' : 'login-field-user';
  const formFields = hideForm ? '' : `<div class="vertical-form">
        ${hideUsernameField ? '' : `<div>
          <label for="${userFieldId}">${escapeHtml(userLabel)}</label>
          <input id="${userFieldId}" name="${escapeHtml(usernameName)}" type="${escapeHtml(usernameType)}" autocomplete="${escapeHtml(usernameAutocomplete)}">
        </div>`}
        ${hidePasswordField ? '' : `<div>
          <label for="password">${escapeHtml(passLabel)}</label>
          ${renderPasswordInput('password', passwordAutocomplete)}
        </div>`}
        ${confirmPasswordField ? `<div>
          <label for="confirmPassword">${escapeHtml(t('passwordReset.confirmPassword'))}</label>
          ${renderPasswordInput('confirmPassword', 'new-password')}
        </div>` : ''}
        ${extraFieldsHtml}
        ${hiddenFieldsHtml}
        ${captchaHtml}
        <button type="submit" class="button-primary">${escapeHtml(submit)}</button>
      </div>`;
  return `<!doctype html>
<html lang="${htmlLang}"${uiHtmlRootAttrs()}>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>${escapeHtml(siteDisplay)} \u2014 ${escapeHtml(title)}</title>
  ${renderThemeBootScript()}
  ${renderInlineDomBootScript()}
  ${renderFaviconLinks()}
  <link rel="manifest" href="${escapeHtml(bundledManifestUrl())}">
  <meta name="theme-color" content="#1a1a2e">
  ${renderWebFontLinks()}
  ${renderUiFontFaceStyle()}
  <link rel="stylesheet" href="/${CSS_ASSET_FILE}?v=${STATIC_ASSET_VERSION}">
  ${renderUiCustomizationStyle()}
  <style>
    .spinner{display:block;width:36px;height:36px;border:4px solid rgba(255,255,255,.15);border-top-color:var(--accent-hover,#a1671b);border-radius:50%;animation:spin .7s linear infinite;}
    html[data-theme="light"] .spinner{border-color:rgba(0,0,0,.12);border-top-color:var(--accent-hover,#a1671b);}
    @keyframes spin{to{transform:rotate(360deg);}}
  </style>
  ${renderThemeColorSyncScript()}
  ${headExtra}
</head>
<body>
  <main class="login-shell">
    <${hideForm ? 'div' : 'form'} class="login-card"${hideForm ? '' : ` method="post" action="${action}"`}>
      ${renderLoginLogoBlock()}
      <div class="brand" style="margin-bottom:20px;">
        <h1>${escapeHtml(title)}</h1>
        <p>${escapeHtml(subtitle)}</p>
      </div>
      ${error ? renderAlert('error', error) : ''}
      ${successMessage ? renderAlert('success', successMessage) : ''}
      ${beforeFormHtml}
      ${formFields}
      ${extraHtml}
      <div class="login-lang" aria-label="${escapeHtml(t('aria.langSwitch'))}">
        <a href="/set-lang?lang=ru" class="topbar-lang-link${getLocale() === 'ru' ? ' is-active' : ''}" hreflang="ru">${escapeHtml(t('nav.langRu'))}</a>
        <span class="muted">·</span>
        <a href="/set-lang?lang=en" class="topbar-lang-link${getLocale() === 'en' ? ' is-active' : ''}" hreflang="en">${escapeHtml(t('nav.langEn'))}</a>
      </div>
    </${hideForm ? 'div' : 'form'}>
  </main>
  ${formFields && (!hidePasswordField || confirmPasswordField) ? renderPasswordToggleScript() : ''}
  <script${cspNonceAttr()}>
    (function () {
      var root = document.documentElement;
      if (root.dataset.eink === '1' || root.dataset.uiManuscript === '0') return;
      var host = document.querySelector('.login-shell');
      if (!host || host.querySelector('.magic-manuscript')) return;
      var raw = getComputedStyle(root).getPropertyValue('--magic-manuscript').trim();
      var text = raw.length >= 2 && (raw.charAt(0) === '"' || raw.charAt(0) === "'") && raw.charAt(raw.length - 1) === raw.charAt(0) ? raw.slice(1, -1) : raw;
      text = text.replace(/\\\\([0-9a-fA-F]{1,6})\\s?/g, function (_, hex) { return String.fromCodePoint(parseInt(hex, 16)); });
      if (!text) return;
      var el = document.createElement('p');
      el.className = 'magic-manuscript';
      el.setAttribute('aria-hidden', 'true');
      el.dataset.passage = text;
      el.textContent = text;
      host.prepend(el);
      var paint = function () {
        if (!el.dataset.passage || el.clientHeight < 8) return;
        var style = getComputedStyle(el);
        var fontSize = parseFloat(style.fontSize) || 21;
        var lineHeight = parseFloat(style.lineHeight) || fontSize * 1.7;
        var cols = Math.max(1, parseInt(style.columnCount, 10) || 1);
        var lines = Math.ceil(el.clientHeight / lineHeight) + 2;
        var chars = Math.max(16, Math.floor((el.clientWidth / cols) / (fontSize * 0.42)));
        var copies = Math.min(40, Math.max(1, Math.ceil((lines * chars * cols) / text.length)));
        el.textContent = copies === 1 ? text : new Array(copies).fill(text).join(' ');
      };
      requestAnimationFrame(paint);
      if (document.fonts && document.fonts.ready) document.fonts.ready.then(paint);
    })();
  </script>
</body>
</html>`;
}

function renderPasswordToggleScript() {
  return `<script${cspNonceAttr()}>document.querySelectorAll('[data-password-toggle]').forEach(function(b){b.addEventListener('click',function(){var i=document.getElementById(b.getAttribute('aria-controls'));var show=i.type==='password';i.type=show?'text':'password';b.setAttribute('aria-pressed',String(show));b.setAttribute('aria-label',show?b.dataset.labelHide:b.dataset.labelShow);});});</script>`;
}

function renderPasswordInput(name, autocomplete) {
  const show = escapeHtml(t('login.showPassword'));
  const hide = escapeHtml(t('login.hidePassword'));
  return `<div class="password-field">
            <input id="${name}" type="password" name="${name}" autocomplete="${autocomplete}">
            <button type="button" class="password-toggle" data-password-toggle aria-controls="${name}" aria-pressed="false" aria-label="${show}" data-label-show="${show}" data-label-hide="${hide}"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/><path class="password-toggle-slash" d="M4 4l16 16"/></svg></button>
          </div>`;
}
