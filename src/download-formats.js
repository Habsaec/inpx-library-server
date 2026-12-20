import { config } from './config.js';
import { db } from './db.js';
import { fb2cngSupports } from './fb2cng-options.js';
import path from 'node:path';
import { formatAuthorFileName } from './download-filename.js';

/** Formats fb2cng can produce from FB2 (when configured). */
export const FB2_CONVERTIBLE_FORMATS = ['epub2', 'epub3', 'kepub', 'kepub3', 'kfx', 'azw8', 'azw3', 'pdf', 'txt', 'md'];
/** Formats that need fbc >= 1.6 (older binaries: EPUB / KEPUB / KFX / AZW8 only). */
const FB2CNG_EXTENDED_FORMATS = new Set(['kepub3', 'pdf', 'txt', 'md']);
/** Native AZW3 (KF8) output appeared in fbc 2.0. */
const FB2CNG_AZW3_FORMATS = new Set(['azw3']);

/** FB2 packed into a single-entry ZIP (`.fb2.zip`); needs no converter. */
export const FB2_ZIP_FORMAT = 'fb2zip';

export const FORMAT_LABELS = {
  fb2: 'FB2',
  fb2zip: 'FB2.ZIP',
  epub2: 'EPUB',
  epub3: 'EPUB3',
  kepub: 'KEPUB',
  kepub3: 'KEPUB3',
  kfx: 'KFX',
  azw8: 'AZW8',
  azw3: 'AZW3',
  pdf: 'PDF',
  txt: 'TXT',
  md: 'Markdown'
};

export const DOWNLOAD_FORMATS = new Set(['fb2', FB2_ZIP_FORMAT, ...FB2_CONVERTIBLE_FORMATS]);

/** What the installed fbc can produce from FB2 (older binaries lack KEPUB3 / PDF / TXT / Markdown). */
export function getFb2cngConvertibleFormats() {
  if (!config.fb2cngPath) return [];
  const extended = fb2cngSupports('1.6.0');
  const azw3 = fb2cngSupports('2.0.0');
  return FB2_CONVERTIBLE_FORMATS.filter((f) => (extended || !FB2CNG_EXTENDED_FORMATS.has(f)) && (azw3 || !FB2CNG_AZW3_FORMATS.has(f)));
}

/** Formats shown in admin and used for batch ZIP (FB2 source). */
export function getConfiguredDownloadFormats() {
  return ['fb2', FB2_ZIP_FORMAT, ...getFb2cngConvertibleFormats()];
}

let disabledDownloadFormats = new Set();

/**
 * @param {string|string[]|Set<string>} formats Disabled format codes (comma string or list).
 */
export function setDisabledDownloadFormats(formats) {
  const raw = formats instanceof Set
    ? [...formats]
    : Array.isArray(formats)
      ? formats
      : String(formats || '').split(',');
  disabledDownloadFormats = new Set(
    raw.map((s) => String(s).trim().toLowerCase()).filter((f) => DOWNLOAD_FORMATS.has(f))
  );
}

export function getDisabledDownloadFormats() {
  return [...disabledDownloadFormats];
}

export function isDownloadFormatEnabled(format) {
  const code = String(format || '').trim().toLowerCase();
  if (!DOWNLOAD_FORMATS.has(code)) return true;
  return !disabledDownloadFormats.has(code);
}

/*
 * Stored extra files of a book (Calibre: every format besides the primary one, table book_files).
 * List pages call this per row, so the lookup is skipped while the table is empty (re-checked
 * every 30 s — a library without Calibre sources never queries it per book).
 */
let _stmtBookFiles = null;
let _stmtAnyBookFile = null;
let anyBookFilesCheckedAt = 0;
let anyBookFiles = false;

function hasAnyBookFiles() {
  const now = Date.now();
  if (now - anyBookFilesCheckedAt > 30_000) {
    anyBookFilesCheckedAt = now;
    try {
      _stmtAnyBookFile ??= db.prepare('SELECT 1 FROM book_files LIMIT 1');
      anyBookFiles = Boolean(_stmtAnyBookFile.get());
    } catch {
      anyBookFiles = false;
    }
  }
  return anyBookFiles;
}

/** Drop the 30 s memo (after an index pass wrote book_files, in tests). */
export function resetBookFilesProbe() {
  anyBookFilesCheckedAt = 0;
}

/**
 * @param {{ id?: string, ext?: string, archiveName?: string }} book
 * @returns {{ ext: string, fileName: string, size: number }[]}
 */
export function getBookExtraFiles(book) {
  if (!book?.id || book.archiveName || !hasAnyBookFiles()) return [];
  try {
    _stmtBookFiles ??= db.prepare('SELECT ext, file_name AS fileName, size FROM book_files WHERE book_id = ? ORDER BY ext');
    const primary = String(book.ext || '').toLowerCase();
    return _stmtBookFiles.all(String(book.id)).filter((f) => f.ext !== primary);
  } catch {
    return [];
  }
}

/** MIME types of stored extra files in OPDS acquisition links. */
const STORED_FILE_MIME = {
  epub: 'application/epub+zip',
  fb2: 'application/x-fictionbook+xml',
  mobi: 'application/x-mobipocket-ebook',
  azw3: 'application/x-mobipocket-ebook',
  azw: 'application/vnd.amazon.ebook',
  pdf: 'application/pdf',
  djvu: 'image/vnd.djvu',
  cbz: 'application/vnd.comicbook+zip',
  cbr: 'application/vnd.comicbook-rar',
  txt: 'text/plain',
  rtf: 'application/rtf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
};

/**
 * OPDS acquisition entries for a book's stored extra files: { format, mime, label } (one link per
 * format, `/download/:id?format=<ext>`); disabled formats are left out like everywhere else.
 */
export function getBookExtraAcquisitions(book) {
  return getBookExtraFiles(book)
    .filter((f) => isDownloadFormatEnabled(f.ext))
    .map((f) => ({
      format: f.ext,
      mime: STORED_FILE_MIME[f.ext] || 'application/octet-stream',
      label: FORMAT_LABELS[f.ext] || f.ext.toUpperCase()
    }));
}

/** A stored extra file of the book for this format code, or null (then the format is a conversion). */
export function getBookExtraFile(book, format) {
  const code = String(format || '').toLowerCase();
  return getBookExtraFiles(book).find((f) => f.ext === code) || null;
}

/* ---------- Гибкие шаблоны имён/путей при экспорте ---------- */

export const MAX_DOWNLOAD_TEMPLATE_SEGMENT_LENGTH = 120;
export const MAX_DOWNLOAD_TEMPLATE_LENGTH = 500;
const WIN_RESERVED_TEMPLATE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const TEMPLATE_PLACEHOLDER_RE = /%([A-Za-z]+)(\d+)?%/g;

export function normalizeDownloadFilenameTemplate(value) {
  return String(value ?? '').trim().slice(0, MAX_DOWNLOAD_TEMPLATE_LENGTH);
}

function templateYear(book) {
  if (book?.year !== undefined && book?.year !== null && String(book.year).trim()) {
    return String(book.year).trim();
  }
  if (book?.publishYear !== undefined && book?.publishYear !== null && String(book.publishYear).trim()) {
    return String(book.publishYear).trim();
  }
  const m = String(book?.date ?? '').match(/\b(1[0-9]{3}|20[0-9]{2})\b/);
  return m ? m[1] : '';
}

function templateAuthor(book) {
  const raw = Array.isArray(book?.authors) ? book.authors.join(':') : String(book?.authors ?? '');
  return formatAuthorFileName(raw);
}

function templateValue(book, name, width, options) {
  const key = String(name || '').toLowerCase();
  let value = '';
  switch (key) {
    case 'author': value = templateAuthor(book); break;
    case 'title': value = String(book?.title ?? ''); break;
    case 'series': value = String(book?.series ?? ''); break;
    case 'seriesno': {
      value = String(book?.seriesNo ?? book?.series_no ?? '').trim();
      const padWidth = Number.parseInt(width || '', 10);
      if (value && Number.isFinite(padWidth) && padWidth > 0) {
        const sign = value.startsWith('-') ? '-' : '';
        const digits = sign ? value.slice(1) : value;
        value = `${sign}${digits.padStart(Math.min(20, padWidth), '0')}`;
      }
      break;
    }
    case 'year': value = templateYear(book); break;
    case 'lang': value = String(book?.lang ?? book?.language ?? ''); break;
    case 'id': value = String(book?.id ?? book?.bookId ?? ''); break;
    case 'ext': value = String(options?.ext ?? book?.ext ?? '').replace(/^\.+/, ''); break;
    default: return null; // unknown placeholder: leave literal
  }
  // A placeholder value is data, never path structure: separators and control characters
  // are neutralized before substitution so a title like "../../etc/passwd" cannot escape.
  value = String(value ?? '').normalize('NFC').replace(/[\\/]+/g, '_')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1F\x7F]/g, ' ').trim();
  return value;
}

/** Evaluate one `[...]` block against the actual book: omit it if any known placeholder is empty. */
function resolveTemplateBlocks(template, book, options) {
  let out = String(template || '');
  for (let pass = 0; pass < 16; pass += 1) {
    const next = out.replace(/\[([^\[\]]*)\]/g, (whole, inner) => {
      let hasKnown = false;
      let hasEmpty = false;
      for (const m of inner.matchAll(TEMPLATE_PLACEHOLDER_RE)) {
        const value = templateValue(book, m[1], m[2], options);
        if (value === null) continue;
        hasKnown = true;
        if (value === '') hasEmpty = true;
      }
      if (hasEmpty) return '';
      return hasKnown ? inner : inner; // literal-only blocks are kept (just drop brackets)
    });
    if (next === out) break;
    out = next;
  }
  return out;
}

/** Санитизация одного сегмента пути: без .., абсолютных путей, управляющих и запрещённых Windows символов. */
export function sanitizeTemplateSegment(raw, { fallback = '' } = {}) {
  let segment = String(raw ?? '').normalize('NFC')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1F\x7F<>:"|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '')
    .replace(/\.{2,}/g, '.')
    .replace(/^\.+/, '');
  if (!segment || segment === '.' || segment === '..') return fallback;
  if (WIN_RESERVED_TEMPLATE.test(segment)) segment = segment.replace(/^[^.]+/, '$&_');
  if (segment.length > MAX_DOWNLOAD_TEMPLATE_SEGMENT_LENGTH) {
    const ext = path.posix.extname(segment);
    const keepExt = ext && ext.length <= 20 ? ext : '';
    const base = keepExt ? segment.slice(0, segment.length - keepExt.length) : segment;
    segment = `${base.slice(0, MAX_DOWNLOAD_TEMPLATE_SEGMENT_LENGTH - keepExt.length).replace(/[\uD800-\uDBFF]$/, '')}${keepExt}`
      .replace(/[. ]+$/g, '');
  }
  return segment;
}

/**
 * Отрендерить путь по шаблону. Возвращает относительный POSIX-путь из
 * санитизированных сегментов; `[...]` опускается, если хоть одно поле внутри пусто.
 * @param {string} template
 * @param {object} book
 * @param {{ ext?: string }} [options]
 */
export function renderDownloadTemplate(template, book, options = {}) {
  if (!template || !String(template).trim()) return '';
  let rendered = resolveTemplateBlocks(String(template), book || {}, options);
  rendered = rendered.replace(TEMPLATE_PLACEHOLDER_RE, (whole, name, width) => {
    const value = templateValue(book || {}, name, width, options);
    return value === null ? whole : value;
  });
  rendered = rendered.replace(/\\/g, '/');
  const segments = [];
  for (const raw of rendered.split('/')) {
    const segment = sanitizeTemplateSegment(raw);
    if (segment) segments.push(segment);
  }
  return segments.join('/');
}

/**
 * Зарезервировать путь в ZIP с дедупликацией коллизий `(2)`, `(3)`, …
 * `used` может быть Set (или Map) с уже занятыми путями (ключи без ведущего `/`).
 */
export function uniqueTemplateArchivePath(used, relativePath) {
  const normalized = String(relativePath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const slash = normalized.lastIndexOf('/');
  const dir = slash >= 0 ? normalized.slice(0, slash) : '';
  const fileName = slash >= 0 ? normalized.slice(slash + 1) : normalized;
  const ext = path.posix.extname(fileName);
  const base = ext ? fileName.slice(0, fileName.length - ext.length) : fileName;
  const key = (name) => (dir ? `${dir}/${name}` : name);
  let candidate = fileName;
  let n = 2;
  while (used.has(key(candidate)) || used.has(key(candidate).toLowerCase())) {
    candidate = `${base} (${n})${ext}`;
    n += 1;
  }
  const full = key(candidate);
  // Windows treats differently cased ZIP paths as the same destination.
  if (typeof used.add === 'function') used.add(full.toLowerCase());
  else if (typeof used.set === 'function') used.set(full.toLowerCase(), 1);
  return full;
}

function getBookNativeDownloadFormats(book) {
  const sourceFormat = String(book?.ext || 'fb2').toLowerCase();
  const base = sourceFormat === 'fb2' ? getConfiguredDownloadFormats() : [sourceFormat];
  const extras = getBookExtraFiles(book).map((f) => f.ext).filter((ext) => !base.includes(ext));
  return extras.length ? [...base, ...extras] : base;
}

/**
 * @param {{ ext?: string }} book
 * @returns {string[]}
 */
export function getAvailableDownloadFormats(book) {
  return getBookNativeDownloadFormats(book).filter(isDownloadFormatEnabled);
}
