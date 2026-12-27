import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import unzipper from 'unzipper';
import iconv from 'iconv-lite';
import { config } from './config.js';
import { db, getSourceById } from './db.js';
import { statSyncCached } from './utils/fs-probe.js';
import { getLibraryRoot, getSourceRoot, effectiveSourceFlibustaForBook } from './inpx.js';
import {
  readArchiveEntryBuffer,
  readZipEntryFromBuffer,
  openArchiveEntryStream,
  createByteLimitStream,
  archiveEntryTooLargeError,
  MAX_ARCHIVE_ENTRY_SIZE,
  isTransientArchiveError,
  ARCHIVE_ENTRY_NOT_FOUND
} from './archives.js';
import { isSevenZipPath } from './seven-zip.js';
import { detectImageMimeFromBuffer } from './services/cover.js';
import { coverRenderLimiter, createTaskLimiter, isServerBusyError } from './services/heavy-task-limiter.js';
import { getSharp } from './services/sharp-loader.js';
import {
  readFlibustaAnnotation,
  readFlibustaCover,
  mergeSidecarBinariesIntoFb2Xml,
  fb2SidecarMergeSignature,
  resolveLibraryArchiveFile,
  hasCoversArchives,
  hasImagesArchives
} from './flibusta-sidecar.js';
import { ensureEpubZipFromBookBuffer } from './epub-seven-zip.js';
import { mergedFb2CacheKey, readMergedFb2, storeMergedFb2, withMergedFb2Lock } from './fb2-sidecar-cache.js';
import {
  decodeXmlEntitiesOnce,
  normalizeCachedAnnotation,
  stripFlibustaMediaPlaceholders,
  unwrapEscapedMarkup
} from './html-sanitize.js';
import { isCalibreBook, readCalibreBookDetails } from './calibre.js';
import { isDocumentFormat } from './utils/book-format.js';
import { makeFolderBookId } from './folder-book-id.js';
import { decodeXmlBuffer as decodeFb2BufferToString, readFolderBookSidecarDetails, parseDjvuMetadata } from './folder-sidecar-meta.js';
import { detectFormatFromBuffer } from './format-sniff.js';

/** Кэш по корню источника: есть ли на диске covers|images (без обхода при каждой книге). */
const coverImageMediaRootCache = new Map();

function rootHasCoverOrImageMedia(root) {
  const key = path.resolve(String(root || ''));
  if (!key) return false;
  if (coverImageMediaRootCache.has(key)) return coverImageMediaRootCache.get(key);
  let v = false;
  try {
    v = hasCoversArchives(key) || hasImagesArchives(key);
  } catch {
    v = false;
  }
  coverImageMediaRootCache.set(key, v);
  return v;
}

/**
 * Пробовать обложку из Flibusta-sidecar (covers/images), если:
 * - effective flibusta в БД, или
 * - на диске у источника реально есть covers/ или images/ (флаг в БД мог быть 0).
 */
function shouldTryFlibustaCoverPaths(book) {
  if (!book?.archiveName) return false;
  if (bookHasFlibustaSidecar(book)) return true;
  const root = getSourceRoot(book.sourceId);
  return rootHasCoverOrImageMedia(root);
}

function decodeXml(value) {
  return decodeXmlEntitiesOnce(String(value)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(value = '') {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/* ---------- OverwriteFB2Info: in-memory <title-info> patching ---------- */

function escapeXmlValue(value) {
  return String(value ?? '')
    // XML 1.0 forbids most C0 controls even inside escaped text.
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function findXmlTagEnd(xml, from) {
  let quote = '';
  for (let i = from; i < xml.length; i += 1) {
    const ch = xml[i];
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

/**
 * Conservative well-formedness check (no external XML parser needed): balanced
 * tags, quoted attributes, comments/CDATA/PI/DOCTYPE skipped properly. It is
 * deliberately strict enough to reject broken FB2 before any string surgery.
 */
// Collect only direct children of the first description/title-info during validation.
function scanFb2Xml(xml, info) {
  let pending = null;
  let pos = 0;
  const stack = [];
  let sawRoot = false;
  const len = xml.length;
  while (pos < len) {
    const lt = xml.indexOf('<', pos);
    const text = lt < 0 ? xml.slice(pos) : xml.slice(pos, lt);
    if (text.trim() && !stack.length) return false;
    if (lt < 0) break;
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      if (end < 0) return false;
      pos = end + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      if (!stack.length) return false;
      const end = xml.indexOf(']]>', lt + 9);
      if (end < 0) return false;
      pos = end + 3;
      continue;
    }
    if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2);
      if (end < 0) return false;
      pos = end + 2;
      continue;
    }
    if (xml.startsWith('<!', lt)) {
      let depth = 0;
      let quote = '';
      let end = -1;
      for (let i = lt + 2; i < len; i += 1) {
        const ch = xml[i];
        if (quote) {
          if (ch === quote) quote = '';
          continue;
        }
        if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '[') depth += 1;
        else if (ch === ']') depth = Math.max(0, depth - 1);
        else if (ch === '>' && depth === 0) { end = i; break; }
      }
      if (end < 0) return false;
      pos = end + 1;
      continue;
    }
    const gt = findXmlTagEnd(xml, lt + 1);
    if (gt < 0) return false;
    const raw = xml.slice(lt + 1, gt).trim();
    if (!raw) return false;
    const closing = raw.startsWith('/');
    if (closing) {
      const name = raw.slice(1).trim();
      if (!/^[A-Za-z_][\w:.-]*$/.test(name) || stack.pop() !== name) return false;
    } else {
      const selfClosing = raw.endsWith('/');
      const body = (selfClosing ? raw.slice(0, -1) : raw).trim();
      const nameMatch = body.match(/^([A-Za-z_][\w:.-]*)/);
      if (!nameMatch) return false;
      const name = nameMatch[1];
      let rest = body.slice(name.length);
      for (;;) {
        rest = rest.replace(/^\s+/, '');
        if (!rest) break;
        const attr = rest.match(/^([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/);
        if (!attr) return false;
        rest = rest.slice(attr[0].length);
      }
      if (!stack.length) {
        if (sawRoot) return false; // second root element
        sawRoot = true;
      }
      if (!selfClosing) stack.push(name);
    }
    if (!closing && info.start == null && stack.length === 3 &&
        /^(?:.*:)?description$/i.test(stack[1]) && /^(?:.*:)?title-info$/i.test(stack[2])) {
      info.start = gt + 1;
      info.prefix = stack[2].slice(0, -'title-info'.length);
    } else if (info.start != null && info.end == null) {
      if (closing && stack.length === 2) info.end = lt;
      else if (!closing && !pending && (stack.length === 4 || (stack.length === 3 && raw.endsWith('/')))) {
        pending = { tag: raw.split(/[\s/]/, 1)[0].split(':').pop().toLowerCase(), start: lt };
      }
      if (pending && stack.length === 3) {
        info.children.push({ ...pending, end: gt + 1 });
        pending = null;
      }
    }
    pos = gt + 1;
  }
  return sawRoot && stack.length === 0;
}

function decodeFb2ForPatch(buffer) {
  const raw = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? '');
  let buf = raw;
  let bom = Buffer.alloc(0);
  if (raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) {
    bom = raw.subarray(0, 3);
    buf = raw.subarray(3);
  } else if (raw.length >= 2 && raw[0] === 0xff && raw[1] === 0xfe) {
    bom = raw.subarray(0, 2);
    buf = raw.subarray(2);
  } else if (raw.length >= 2 && raw[0] === 0xfe && raw[1] === 0xff) {
    bom = raw.subarray(0, 2);
    buf = raw.subarray(2);
  }
  const head = buf.subarray(0, 300).toString('latin1');
  const declared = (head.match(/encoding\s*=\s*["']([^"']+)["']/i)?.[1] || '').toLowerCase().replace(/[_\s]/g, '');
  let encoding = 'utf8';
  if (bom[0] === 0xff && bom[1] === 0xfe) encoding = 'utf16le';
  else if (bom[0] === 0xfe && bom[1] === 0xff) encoding = 'utf16be';
  else if (['windows-1251', 'cp1251', 'win-1251', 'win1251'].includes(declared)) encoding = 'win1251';
  else if (declared.startsWith('utf16')) encoding = 'utf8'; // handled by BOM only; keep conservative
  let text;
  if (encoding === 'utf16le') {
    try { text = new TextDecoder('utf-16le').decode(buf); } catch { encoding = 'utf8'; }
  } else if (encoding === 'utf16be') {
    try { text = new TextDecoder('utf-16be').decode(buf); } catch { encoding = 'utf8'; }
  }
  if (text === undefined) {
    text = buf.toString('utf8');
    if (encoding === 'utf8' && text.includes('\uFFFD')) {
      const cp = iconv.decode(buf, 'win1251');
      if (!cp.includes('\uFFFD')) { text = cp; encoding = 'win1251'; }
    } else if (encoding === 'win1251') {
      text = iconv.decode(buf, 'win1251');
    }
  }
  return {
    text,
    encoding,
    encode(nextText) {
      let out;
      if (encoding === 'win1251') out = iconv.encode(nextText, 'win1251');
      else if (encoding === 'utf16le') out = Buffer.from(nextText, 'utf16le');
      else if (encoding === 'utf16be') out = Buffer.from(nextText, 'utf16le').swap16();
      else out = Buffer.from(nextText, 'utf8');
      return bom.length ? Buffer.concat([bom, out]) : out;
    }
  };
}

function splitFb2AuthorXml(authorRaw) {
  const author = String(authorRaw || '').trim();
  if (!author) return '';
  const comma = author.split(',').map((part) => part.trim()).filter(Boolean);
  let last = '';
  let first = '';
  let middle = '';
  if (comma.length >= 2) {
    last = comma[0];
    first = comma[1];
    middle = comma.slice(2).join(' ');
  } else {
    const words = author.split(/\s+/).filter(Boolean);
    if (words.length >= 3) {
      last = words[0];
      first = words[1];
      middle = words.slice(2).join(' ');
    } else if (words.length === 2) {
      last = words[0];
      first = words[1];
    } else {
      last = words[0] || '';
    }
  }
  const parts = [];
  if (last) parts.push(`<last-name>${escapeXmlValue(last)}</last-name>`);
  if (first) parts.push(`<first-name>${escapeXmlValue(first)}</first-name>`);
  if (middle) parts.push(`<middle-name>${escapeXmlValue(middle)}</middle-name>`);
  if (!last && !first && !middle) return '';
  return `<author>${parts.join('')}</author>`;
}

const HTML_NAMED_ENTITIES = Object.freeze({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  shy: '',
  mdash: '\u2014',
  ndash: '\u2013',
  laquo: '\u00AB',
  raquo: '\u00BB',
  hellip: '\u2026',
  ldquo: '\u201C',
  rdquo: '\u201D',
  lsquo: '\u2018',
  rsquo: '\u2019',
  sbquo: '\u201A',
  bdquo: '\u201E',
  lsaquo: '\u2039',
  rsaquo: '\u203A',
  copy: '\u00A9',
  reg: '\u00AE',
  trade: '\u2122',
  sect: '\u00A7',
  para: '\u00B6',
  bull: '\u2022',
  middot: '\u00B7',
  deg: '\u00B0',
  times: '\u00D7',
  divide: '\u00F7',
  minus: '\u2212',
  plusmn: '\u00B1',
  numero: '\u2116'
});

function decodeHtmlAnnotationEntities(value) {
  return String(value || '').replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z][a-z0-9]+));/gi, (all, dec, hex, name) => {
    if (dec) {
      const code = Number(dec);
      if (code === 0x00AD) return '';
      return code > 0 && code < 0x110000 && !(code >= 0xD800 && code <= 0xDFFF)
        ? String.fromCodePoint(code) : all;
    }
    if (hex) {
      const code = parseInt(hex, 16);
      if (code === 0x00AD) return '';
      return code > 0 && code < 0x110000 && !(code >= 0xD800 && code <= 0xDFFF)
        ? String.fromCodePoint(code) : all;
    }
    const key = name.toLowerCase();
    return Object.prototype.hasOwnProperty.call(HTML_NAMED_ENTITIES, key)
      ? HTML_NAMED_ENTITIES[key] : all;
  });
}

function htmlAnnotationToParagraphs(html) {
  let s = stripFlibustaMediaPlaceholders(unwrapEscapedMarkup(String(html || '')));
  s = s
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style)(?:\s(?:[^>"']|"[^"]*"|'[^']*')*)?>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<(?:br|hr|empty-line)(?:\s(?:[^>"']|"[^"]*"|'[^']*')*)?\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|blockquote|h[1-6]|tr|section|article|header|footer|pre|dd|dt|v|subtitle|title|epigraph|cite|stanza)\s*>/gi, '\n')
    .replace(/<(?:p|div|li|blockquote|h[1-6]|tr|section|article|header|footer|pre|dd|dt|v|subtitle|title|epigraph|cite|stanza)(?:\s(?:[^>"']|"[^"]*"|'[^']*')*)?>/gi, '\n')
    .replace(/<\/(?:td|th)\s*>/gi, ' ')
    .replace(/<\/?[a-zA-Z](?:[^>"']|"[^"]*"|'[^']*')*>/g, '');
  s = decodeHtmlAnnotationEntities(s);
  return s
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t\f\v\u00A0]+/g, ' ').trim())
    .filter(Boolean);
}

function formatFb2AnnotationXml(rawAnnotation, isHtml = false) {
  const paragraphs = isHtml
    ? htmlAnnotationToParagraphs(rawAnnotation)
    : String(rawAnnotation ?? '')
      .replace(/\r\n?/g, '\n')
      .split(/\n+/)
      .map((line) => line.trim())
      .filter(Boolean);
  if (!paragraphs.length) return '';
  return `<annotation>${paragraphs.map((p) => `<p>${escapeXmlValue(p)}</p>`).join('')}</annotation>`;
}

/**
 * OverwriteFB2Info: replace only the metadata fields present in bookMeta inside
 * `<description><title-info>`, preserving encoding (UTF-8 / Windows-1251 / UTF-16
 * BOM), the rest of the book (`body`, `binary`) and returning the original buffer
 * unchanged for malformed XML or a missing title-info. Never throws.
 * @param {Buffer} fb2Buffer
 * @param {object} bookMeta
 * @returns {Buffer}
 */
export function patchFb2TitleInfo(fb2Buffer, bookMeta) {
  const original = Buffer.isBuffer(fb2Buffer) ? fb2Buffer : Buffer.from(fb2Buffer ?? '');
  try {
    if (!original.length || !bookMeta || typeof bookMeta !== 'object') return original;
    const { text, encoding, encode } = decodeFb2ForPatch(original);
    const xml = text.replace(/^\uFEFF/, '');
    const info = { children: [] };
    if (!scanFb2Xml(xml, info) || info.end == null) return original;

    const has = (v) => Array.isArray(v) ? v.some((x) => String(x ?? '').trim()) : String(v ?? '').trim() !== '';
    const textValue = (v) => Array.isArray(v) ? v.map((x) => String(x ?? '').trim()).filter(Boolean).join(':') : String(v ?? '').trim();

    const replacements = [];
    if (has(bookMeta.title)) {
      replacements.push(['book-title', `<book-title>${escapeXmlValue(textValue(bookMeta.title))}</book-title>`]);
    }
    if (has(bookMeta.authors)) {
      const raw = textValue(bookMeta.authors);
      const authors = raw.split(':').map((a) => a.trim()).filter(Boolean)
        .map(splitFb2AuthorXml).filter(Boolean);
      if (authors.length) replacements.push(['author', authors.join('')]);
    }
    if (has(bookMeta.genres)) {
      const genres = [...new Set(textValue(bookMeta.genres).split(/[:,;]/).map((g) => g.trim()).filter(Boolean))];
      if (genres.length) {
        replacements.push(['genre', genres.map((g) => `<genre>${escapeXmlValue(g)}</genre>`).join('')]);
      }
    }
    if (has(bookMeta.series)) {
      const name = escapeXmlValue(textValue(bookMeta.series));
      const number = String(bookMeta.seriesNo ?? '').trim();
      replacements.push(['sequence', `<sequence name="${name}"${number ? ` number="${escapeXmlValue(number)}"` : ''}/>`]);
    }
    if (has(bookMeta.lang)) {
      replacements.push(['lang', `<lang>${escapeXmlValue(textValue(bookMeta.lang))}</lang>`]);
    }
    if (has(bookMeta.annotation)) {
      const annotationXml = formatFb2AnnotationXml(bookMeta.annotation, Boolean(bookMeta.annotationIsHtml));
      if (annotationXml) replacements.push(['annotation', annotationXml]);
    }
    if (!replacements.length) return original;
    const { prefix } = info;
    const updated = new Map();
    for (const [tag, value] of replacements) {
      // Only scan new metadata, never re-encode each character of the book body.
      const replacement = encoding !== 'win1251' ? value : value.replace(/[^\x00-\x7f]/gu, (ch) =>
        iconv.decode(iconv.encode(ch, 'win1251'), 'win1251') === ch ? ch : '&#' + ch.codePointAt(0) + ';');
      const qualified = prefix ? replacement.replace(/<(\/?)(?=[a-z])/gi, (_, slash) => '<' + slash + prefix) : replacement;
      updated.set(tag, qualified);
    }
    const parts = [];
    let cursor = 0;
    for (const child of info.children) {
      if (!updated.has(child.tag)) continue;
      parts.push(xml.slice(cursor, child.start), updated.get(child.tag));
      updated.set(child.tag, ''); // remove duplicates after the first replacement
      cursor = child.end;
    }
    parts.push(xml.slice(cursor, info.end));
    for (const value of updated.values()) if (value) parts.push('\n', value);
    parts.push(xml.slice(info.end));
    const next = parts.join('');
    if (next === xml) return original;
    return encode(next);
  } catch {
    return original;
  }
}

const DESC_CLOSE_RE = /<!--|<!\[CDATA\[|<\/(?:[\w.-]+:)?description\s*>/gi;
const BINARY_CLOSE_RE = /<\/binary\s*>/gi;
const FB2_DESCRIPTION_PREFIX_MAX_BYTES = 256 * 1024;
const NON_ASCII_COMPAT_ENCODING_RE = /^(?:utf-?16|utf-?32|ucs-?[24]|iso-?2022|ebcdic|ibm)/i;

function findDescriptionClose(text) {
  DESC_CLOSE_RE.lastIndex = 0;
  let match;
  while ((match = DESC_CLOSE_RE.exec(text))) {
    if (match[0].startsWith('</')) return match;
    const end = text.indexOf(match[0] === '<!--' ? '-->' : ']]>', DESC_CLOSE_RE.lastIndex);
    if (end < 0) return null;
    DESC_CLOSE_RE.lastIndex = end + 3;
  }
  return null;
}

/**
 * Slice decoded FB2 XML up to and including `</description>` (case-insensitive),
 * falling back to full `xml` when no closing tag is present.
 */
export function sliceFb2Description(xml) {
  const text = String(xml || '');
  const match = findDescriptionClose(text);
  if (match) return text.slice(0, match.index + match[0].length);
  return text;
}

/**
 * Locate `</description>` in a bounded prefix of a raw FB2 buffer and decode only
 * that prefix when safe. Returns `null` for UTF-16/UTF-32/non-ASCII-compatible
 * encodings or when `</description>` is not found in the prefix so the caller can
 * fall back cleanly to full `decodeFb2BufferToString(rawBuffer)`.
 */
export function decodeFb2DescriptionPrefix(rawBuffer, maxPrefixBytes = FB2_DESCRIPTION_PREFIX_MAX_BYTES) {
  const buf = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer ?? '');
  if (!buf.length) return '';
  // Guard explicitly against UTF-16 LE/BE and UTF-32 BOMs.
  if (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) {
    return null;
  }
  if (buf.length >= 4 && buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0xfe && buf[3] === 0xff) {
    return null;
  }
  const headLen = Math.min(buf.length, 300);
  const headBuf = buf.subarray(0, headLen);
  // Any NUL byte in the XML prolog indicates UTF-16/UTF-32 without BOM or non-ASCII-compatible bytes.
  if (headBuf.includes(0)) return null;
  const headStr = headBuf.toString('latin1');
  const declaredMatch = headStr.match(/encoding\s*=\s*["']\s*([^"'\s]+)/i);
  if (declaredMatch && NON_ASCII_COMPAT_ENCODING_RE.test(declaredMatch[1])) {
    return null;
  }

  const windowBuf = buf.length > maxPrefixBytes ? buf.subarray(0, maxPrefixBytes) : buf;
  // latin1 maps 1 byte -> 1 code unit, so regex match indices are exact byte offsets
  // and never trigger mid-character UTF-8 decoding errors.
  const latin1 = windowBuf.toString('latin1');
  const match = findDescriptionClose(latin1);
  if (!match) return null;
  const closeIdx = match.index;
  const closeLen = match[0].length;

  // Slice ends immediately after ASCII '>' (0x3E), guaranteeing a clean character boundary
  // with no mid-char UTF-8/multi-byte truncation.
  return decodeFb2BufferToString(buf.subarray(0, closeIdx + closeLen));
}

export function extractCover(xml, descXml = sliceFb2Description(xml)) {
  const coverPageMatch = descXml.match(/<coverpage[^>]*>([\s\S]*?)<\/coverpage>/i);
  if (!coverPageMatch) {
    return null;
  }

  const imageTagMatch = coverPageMatch[1].match(/<image\b[^>]*\b(?:l:href|xlink:href|href)\s*=\s*(['"])(.*?)\1/i);
  if (!imageTagMatch) {
    return null;
  }

  const rawCoverId = String(imageTagMatch[2] || '').trim().replace(/^#/, '');
  if (!rawCoverId) {
    return null;
  }

  const binaryTagMatch = xml.match(new RegExp(
    `<binary\\b[^>]*\\bid\\s*=\\s*(["'])${escapeRegExp(rawCoverId)}\\1[^>]*>`,
    'i'
  ));
  if (!binaryTagMatch || binaryTagMatch[0].endsWith('/>')) {
    return null;
  }

  const contentTypeMatch = binaryTagMatch[0].match(/content-type\s*=\s*(['"])([^'"]+)\1/i);
  const contentType = contentTypeMatch ? contentTypeMatch[2] : 'image/jpeg';

  const contentStart = binaryTagMatch.index + binaryTagMatch[0].length;
  BINARY_CLOSE_RE.lastIndex = contentStart;
  const closeIdx = BINARY_CLOSE_RE.exec(xml)?.index ?? -1;
  if (closeIdx === -1) {
    return null;
  }

  try {
    const data = Buffer.from(xml.slice(contentStart, closeIdx).replace(/\s+/g, ''), 'base64');
    if (!data.length) return null;
    return { contentType, data };
  } catch {
    return null;
  }
}

/** Fallback-обложка из файла рядом с книгой (для книг без archiveName). */
/**
 * Кандидаты пути отдельного файла: обычный `<file_name>.<ext>` и исходное имя
 * `<file_name>` (для книг папки с подменённым/отсутствующим расширением, где в
 * file_name сохранено физическое имя). Оба обязаны оставаться внутри root.
 */
function looseBookPathCandidates(root, book, extOverride = null) {
  const resolvedRoot = path.resolve(String(root || ''));
  const ext = extOverride || book?.ext || 'fb2';
  const fileName = String(book?.fileName || '');
  if (!resolvedRoot || !fileName) return [];
  // The folder index stores the whole physical name for sniffed/misnamed files.
  // Never substitute a sibling such as "book.fb2" for "book", even after deletion.
  const canonical = `${fileName}.${ext}`;
  const sourceType = book?.sourceId && getSourceById(book.sourceId)?.type;
  // Metabib stores the stem and extension separately, even for loose files.
  let names = sourceType === 'metabib' ? [canonical] : [canonical, fileName];
  if (!extOverride && book?.id && sourceType === 'folder') {
    // IDs may have been created before a Windows/Linux migration.
    const exact = makeFolderBookId(book.sourceId, fileName) === book.id ||
      (fileName.includes('/') && makeFolderBookId(book.sourceId, fileName.replaceAll('/', '\\')) === book.id);
    names = [exact ? fileName : canonical];
  }
  const out = [];
  for (const name of names) {
    const candidate = path.resolve(resolvedRoot, name);
    if ((candidate === resolvedRoot || candidate.startsWith(resolvedRoot + path.sep)) && !out.includes(candidate)) {
      out.push(candidate);
    }
  }
  return out;
}

function resolveLooseBookFilePathSync(root, book, extOverride = null) {
  const candidates = looseBookPathCandidates(root, book, extOverride);
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch { /* try next */ }
  }
  return candidates[0] || '';
}

/** Полный путь отдельного файла книги папочного источника (не запись архива, не Calibre, не INPX) или null. */
function looseFolderBookPath(book) {
  if (!book?.sourceId || book.archiveName || !book.fileName || isCalibreBook(book)) return null;
  const source = getSourceById(Number(book.sourceId));
  if (source?.type !== 'folder' || !source.path) return null;
  return resolveLooseBookFilePathSync(source.path, book) || null;
}

function findNearFileCover(book) {
  if (book.archiveName) return null;
  try {
    const sourceRoot = getSourceRoot(book.sourceId);
    const bookPath = resolveLooseBookFilePathSync(sourceRoot, book);
    if (!bookPath) return null;
    const dir = path.dirname(bookPath);
    const base = path.parse(bookPath).name;
    const exts = ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp'];
    const candidates = [
      ...exts.map((e) => path.join(dir, base + e)),
      ...exts.flatMap((e) => [
        path.join(dir, 'cover' + e),
        path.join(dir, 'folder' + e)
      ])
    ];
    for (const p of candidates) {
      try {
        const st = fs.statSync(p);
        if (!st.isFile() || st.size === 0 || st.size > 10 * 1024 * 1024) continue;
        const data = fs.readFileSync(p);
        const mime = detectImageMimeFromBuffer(data);
        if (mime) return { contentType: mime, data };
      } catch {
        /* ignore missing files */
      }
    }
  } catch {
    /* ignore */
  }
  return null;
}

const execFileAsync = promisify(execFile);
const COVER_RENDER_TIMEOUT_MS = 15_000;
const COVER_RENDER_TOOL_PROBE_TIMEOUT_MS = 3_000;
const COVER_RENDER_MAX_BYTES = 10 * 1024 * 1024;

let _coverRenderToolsPromise = null;
let _coverRenderToolsExpiresAt = 0;
const COVER_RENDER_TOOLS_CACHE_MS = 30_000;

async function probeBinary(cmd, args) {
  try {
    await execFileAsync(cmd, args, { timeout: COVER_RENDER_TOOL_PROBE_TIMEOUT_MS, windowsHide: true });
    return cmd;
  } catch (err) {
    // Non-zero exit (e.g. ddjvu --help) still proves the binary exists; ENOENT/EACCES means absent/unusable.
    if (err && err.code !== 'ENOENT' && err.code !== 'EACCES' && !err.killed) {
      return cmd;
    }
    return null;
  }
}

async function probeFirstBinary(candidates) {
  for (const [cmd, args] of candidates) {
    const found = await probeBinary(cmd, args);
    if (found) return found;
  }
  return null;
}

function listDirMatches(parentDir, prefix) {
  if (!parentDir) return [];
  try {
    const lowerPrefix = prefix.toLowerCase();
    return fs.readdirSync(parentDir)
      .filter((name) => name.toLowerCase().startsWith(lowerPrefix))
      .map((name) => path.join(parentDir, name));
  } catch {
    return [];
  }
}

function existingPaths(paths) {
  const out = [];
  for (const p of paths) {
    if (!p) continue;
    try {
      if (fs.existsSync(p)) out.push(p);
    } catch {
      /* ignore */
    }
  }
  return out;
}

function windowsToolCandidates(kind) {
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const localAppData = process.env.LOCALAPPDATA || '';
  const wingetLinks = localAppData ? path.join(localAppData, 'Microsoft', 'WinGet', 'Links') : '';
  const wingetPkgs = localAppData ? path.join(localAppData, 'Microsoft', 'WinGet', 'Packages') : '';
  const candidates = [];

  if (kind === 'pdftoppm') {
    if (wingetLinks) candidates.push(path.join(wingetLinks, 'pdftoppm.exe'));
    for (const dir of [...listDirMatches(pf, 'poppler'), ...listDirMatches(pf86, 'poppler')]) {
      candidates.push(path.join(dir, 'Library', 'bin', 'pdftoppm.exe'));
      candidates.push(path.join(dir, 'bin', 'pdftoppm.exe'));
    }
    for (const pkg of listDirMatches(wingetPkgs, 'oschwartz10612.Poppler')) {
      candidates.push(path.join(pkg, 'Library', 'bin', 'pdftoppm.exe'));
      for (const sub of listDirMatches(pkg, 'poppler')) {
        candidates.push(path.join(sub, 'Library', 'bin', 'pdftoppm.exe'));
        candidates.push(path.join(sub, 'bin', 'pdftoppm.exe'));
      }
    }
  } else if (kind === 'gs') {
    for (const gsDir of listDirMatches(path.join(pf, 'gs'), 'gs')) {
      candidates.push(path.join(gsDir, 'bin', 'gswin64c.exe'));
    }
    for (const gsDir of listDirMatches(path.join(pf86, 'gs'), 'gs')) {
      candidates.push(path.join(gsDir, 'bin', 'gswin32c.exe'));
    }
  } else if (kind === 'ddjvu') {
    if (wingetLinks) candidates.push(path.join(wingetLinks, 'ddjvu.exe'));
    candidates.push(path.join(pf, 'DjVuLibre', 'ddjvu.exe'));
    candidates.push(path.join(pf86, 'DjVuLibre', 'ddjvu.exe'));
    candidates.push(path.join(pf, 'DjVuZone', 'DjVuLibre', 'ddjvu.exe'));
    candidates.push(path.join(pf86, 'DjVuZone', 'DjVuLibre', 'ddjvu.exe'));
    for (const pkg of listDirMatches(wingetPkgs, 'DjVuLibre')) {
      candidates.push(path.join(pkg, 'ddjvu.exe'));
      for (const sub of listDirMatches(pkg, 'DjVuLibre')) {
        candidates.push(path.join(sub, 'ddjvu.exe'));
      }
    }
  }
  return existingPaths(candidates);
}

/** Detect available CLI tools for PDF/DJVU first-page cover rendering (short-lived cache). */
export function detectCoverRenderTools() {
  if (_coverRenderToolsExpiresAt && Date.now() >= _coverRenderToolsExpiresAt) {
    _coverRenderToolsPromise = null;
    _coverRenderToolsExpiresAt = 0;
  }
  if (!_coverRenderToolsPromise) {
    const isWin = process.platform === 'win32';
    const pdftoppmCandidates = [
      ['pdftoppm', ['-v']],
      ...(isWin ? windowsToolCandidates('pdftoppm').map((p) => [p, ['-v']]) : [])
    ];
    const gsCandidates = isWin
      ? [
          ['gswin64c', ['--version']],
          ['gswin32c', ['--version']],
          ['gs', ['--version']],
          ...windowsToolCandidates('gs').map((p) => [p, ['--version']])
        ]
      : [['gs', ['--version']]];
    const ddjvuCandidates = [
      ['ddjvu', ['--help']],
      ...(isWin ? windowsToolCandidates('ddjvu').map((p) => [p, ['--help']]) : [])
    ];
    _coverRenderToolsPromise = Promise.all([
      probeFirstBinary(pdftoppmCandidates),
      probeFirstBinary(gsCandidates),
      probeFirstBinary(ddjvuCandidates)
    ]).then(([pdftoppm, gs, ddjvu]) => ({ pdftoppm, gs, ddjvu }));
    _coverRenderToolsExpiresAt = Date.now() + COVER_RENDER_TOOLS_CACHE_MS;
  }
  return _coverRenderToolsPromise;
}

export function resetCoverRenderToolsCache() {
  _coverRenderToolsPromise = null;
  _coverRenderToolsExpiresAt = 0;
  djvuMetadataTool = null;
  failedCoverRenderCache.clear();
}

let djvuMetadataTool;
export function detectDjvuMetadataTool() {
  if (!djvuMetadataTool) {
    const candidates = ['djvused'];
    if (process.platform === 'win32') {
      for (const decoder of windowsToolCandidates('ddjvu')) {
        candidates.push(path.join(path.dirname(decoder), 'djvused.exe'));
      }
    }
    djvuMetadataTool = probeFirstBinary(candidates.map(cmd => [cmd, ['-h']]));
  }
  return djvuMetadataTool;
}

const djvuMetadataLimiter = createTaskLimiter({ name: 'djvu-meta', max: 2, maxQueue: 64, timeoutMs: 15000 });

export async function readDjvuMetadata(filePath) {
  try {
    const cmd = await detectDjvuMetadataTool();
    if (!cmd) return null;
    return await djvuMetadataLimiter.run(async () => {
      const { stdout } = await execFileAsync(cmd, ['-u', '-e', 'print-meta', path.resolve(filePath)],
        { windowsHide: true, timeout: 5000, maxBuffer: 256 * 1024 });
      return parseDjvuMetadata(stdout);
    });
  } catch (error) {
    if (isServerBusyError(error)) throw error;
    return null;
  }
}

/**
 * Render page 1 of a loose PDF or DJVU/DJV file into a JPEG buffer using external CLI tools.
 * The server may only have write access to its data directory.
 * Returns { contentType, data } or null when tools are unavailable or rendering fails.
 */
export async function renderDocumentFirstPageCover(filePath, ext, { toolsOverride } = {}) {
  const normExt = String(ext || '').toLowerCase().replace(/^\./, '');
  const isPdf = normExt === 'pdf';
  const isDjvu = normExt === 'djvu' || normExt === 'djv';
  if (!filePath || (!isPdf && !isDjvu)) return null;

  const tools = toolsOverride ?? await detectCoverRenderTools();
  if (isPdf && !tools?.pdftoppm && !tools?.gs) return null;
  if (isDjvu && !tools?.ddjvu) return null;

  try {
    return await coverRenderLimiter.run(async () => {
      await fs.promises.mkdir(config.conversionTempDir, { recursive: true });
      const tmpDir = await fs.promises.mkdtemp(path.join(config.conversionTempDir, 'inpx-cover-'));
      try {
        let data = null;
        if (isPdf) {
          const outPrefix = path.join(tmpDir, 'page');
          const outFile = `${outPrefix}.jpg`;
          if (tools.pdftoppm) {
            await execFileAsync(
              tools.pdftoppm,
              ['-jpeg', '-f', '1', '-l', '1', '-r', '100', '-singlefile', filePath, outPrefix],
              { timeout: COVER_RENDER_TIMEOUT_MS, windowsHide: true }
            );
          } else {
            await execFileAsync(
              tools.gs,
              [
                '-q', '-dSAFER', '-dBATCH', '-dNOPAUSE',
                '-sDEVICE=jpeg', '-dFirstPage=1', '-dLastPage=1', '-r100',
                `-sOutputFile=${outFile}`, '--', filePath
              ],
              { timeout: COVER_RENDER_TIMEOUT_MS, windowsHide: true }
            );
          }
          data = await fs.promises.readFile(outFile);
        } else if (isDjvu) {
          const sharp = await getSharp();
          if (!sharp) return null;
          const tifFile = path.join(tmpDir, 'page.tif');
          await execFileAsync(
            tools.ddjvu,
            ['-page=1', '-format=tiff', filePath, tifFile],
            { timeout: COVER_RENDER_TIMEOUT_MS, windowsHide: true }
          );
          const tifBuf = await fs.promises.readFile(tifFile);
          if (!tifBuf.length) return null;
          data = await sharp(tifBuf, { failOn: 'none' }).jpeg({ quality: 82 }).toBuffer();
        }
        if (!data || !data.length || data.length > COVER_RENDER_MAX_BYTES) return null;
        const mime = detectImageMimeFromBuffer(data);
        return mime ? { contentType: mime, data } : null;
      } finally {
        await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    });
  } catch (error) {
    // Queue saturation / timeout is transient: the caller must not turn it into a
    // 10-minute negative cache entry for this book.
    if (isServerBusyError(error)) throw error;
    return null;
  }
}

const failedCoverRenderCache = new Map();
const FAILED_COVER_RENDER_MAX = 512;

export async function tryRenderLooseDocumentCover(book, loosePath, bookExt, { toolsOverride } = {}) {
  if (!loosePath || (bookExt !== 'pdf' && bookExt !== 'djvu' && bookExt !== 'djv')) return null;
  const failTs = failedCoverRenderCache.get(book.id);
  if (failTs && Date.now() - failTs < FAILED_EXTRACT_TTL_MS) return null;
  let rendered;
  try {
    rendered = await renderDocumentFirstPageCover(loosePath, bookExt, { toolsOverride });
  } catch (error) {
    // Queue saturation / timeout is transient — do not poison the negative cache for 10 minutes.
    if (isServerBusyError(error)) return null;
    throw error;
  }
  if (rendered) {
    failedCoverRenderCache.delete(book.id);
    return rendered;
  }
  if (failedCoverRenderCache.size >= FAILED_COVER_RENDER_MAX && !failedCoverRenderCache.has(book.id)) {
    failedCoverRenderCache.delete(failedCoverRenderCache.keys().next().value);
  }
  failedCoverRenderCache.set(book.id, Date.now());
  return null;
}

/**
 * Flibusta range-archive fallback: archives like f.fb2-862059-866064.zip contain
 * books with numeric IDs in [start, end]. When the INPX-declared archive name
 * doesn't exist on disk (e.g. "usr-ru-ok-poetry.zip"), we scan for range archives
 * that may contain the book by its libId. A dump may keep them in a folder next to
 * the .inpx instead of the root, so immediate subdirectories are scanned as well.
 */
const _rangeArchiveCache = new Map();
const RANGE_CACHE_TTL = 120_000;
const RANGE_ARCHIVE_NAME_RE = /^(.+)-(\d+)-(\d+)\.(zip|7z)$/i;
/** Sidecar/service directories that can contain archives with the same range names (covers, images). */
const RANGE_ARCHIVE_SKIP_DIRS = new Set([
  'covers', 'images', 'etc', '.unwanted',
  'node_modules', '.git', 'data', 'runtime', 'tmp', 'cover-thumb-cache'
]);

function readRangeArchives(dir, into) {
  try {
    for (const f of fs.readdirSync(dir)) {
      // Match patterns like: f.fb2-862059-866064.zip, f.usr-862059-866064.zip
      const m = f.match(RANGE_ARCHIVE_NAME_RE);
      if (!m) continue;
      into.push({ file: path.join(dir, f), start: Number(m[2]), end: Number(m[3]) });
    }
  } catch { /* no access */ }
}

function scanRangeArchiveDirs(root) {
  const dirs = [root];
  try {
    for (const f of fs.readdirSync(root)) {
      if (f.startsWith('.')) continue;
      if (RANGE_ARCHIVE_SKIP_DIRS.has(f.toLowerCase())) continue;
      const abs = path.join(root, f);
      try { if (statSyncCached(abs)?.isDirectory()) dirs.push(abs); } catch { /* skip */ }
    }
  } catch { /* no access */ }
  return dirs;
}

function findRangeArchive(libraryRoot, book) {
  const libId = Number(book.libId || book.fileName || '');
  if (!Number.isFinite(libId) || libId <= 0) return null;

  const root = path.resolve(libraryRoot);
  const now = Date.now();
  let cached = _rangeArchiveCache.get(root);
  if (!cached || cached.expiresAt < now) {
    const entries = [];
    for (const dir of scanRangeArchiveDirs(root)) readRangeArchives(dir, entries);
    cached = { entries, expiresAt: now + RANGE_CACHE_TTL };
    _rangeArchiveCache.set(root, cached);
    // Limit cache size
    if (_rangeArchiveCache.size > 32) {
      const oldest = _rangeArchiveCache.keys().next().value;
      if (oldest !== undefined) _rangeArchiveCache.delete(oldest);
    }
  }

  for (const entry of cached.entries) {
    if (libId >= entry.start && libId <= entry.end) {
      if (!entry.file.startsWith(root + path.sep)) continue;
      if (!statSyncCached(entry.file)?.isFile()) continue;
      return entry.file;
    }
  }
  return null;
}

/** Книга лежит в .7z (в т.ч. INPX пишет .zip, а на диске — одноимённый .7z). */
export function bookUsesSevenZipArchive(book) {
  if (!book?.archiveName) return false;
  if (isSevenZipPath(book.archiveName)) return true;
  try {
    const root = book.sourceId ? getSourceRoot(book.sourceId) : getLibraryRoot();
    if (!root) return false;
    const resolved = resolveLibraryArchiveFile(root, book.archiveName);
    return resolved ? isSevenZipPath(resolved) : false;
  } catch {
    return false;
  }
}

/** The book's file (or its INPX archive) is gone from disk: an expected 404, not a server fault. */
export const BOOK_FILE_MISSING = 'BOOK_FILE_MISSING';

export function isBookFileMissingError(err) {
  return err?.code === BOOK_FILE_MISSING;
}

function bookFileMissingError(filePath, cause) {
  const error = new Error(`Book file not found on disk: ${filePath}`);
  error.code = BOOK_FILE_MISSING;
  if (cause) error.cause = cause;
  return error;
}

function resolveBookArchivePath(book) {
  const libraryRoot = book.sourceId ? getSourceRoot(book.sourceId) : getLibraryRoot();
  const resolvedRoot = path.resolve(libraryRoot);
  let archivePath =
    resolveLibraryArchiveFile(libraryRoot, book.archiveName) ||
    path.resolve(libraryRoot, book.archiveName);

  // Fallback: if the declared archive doesn't exist, try Flibusta range-based archives
  if (!fs.existsSync(archivePath)) {
    const rangePath = findRangeArchive(libraryRoot, book);
    if (rangePath) archivePath = rangePath;
  }

  if (!archivePath.startsWith(resolvedRoot + path.sep) && archivePath !== resolvedRoot) {
    throw new Error('Invalid archive path');
  }
  if (!fs.existsSync(archivePath)) throw bookFileMissingError(archivePath);
  return archivePath;
}

export async function readBookBuffer(book) {
  if (!book.archiveName) {
    return readDirectFile(book);
  }

  const archivePath = resolveBookArchivePath(book);
  const normalizedFileName = `${book.fileName}.${book.ext}`;
  try {
    return await readArchiveEntryBuffer(archivePath, normalizedFileName);
  } catch (err) {
    if (err?.code !== ARCHIVE_ENTRY_NOT_FOUND) throw err;
    // Libruks packs the book as <libid>.zip inside the range archive; the FB2 is inside that zip.
    const nested = await readNestedArchiveBookBuffer(archivePath, book);
    if (!nested) throw err;
    return nested;
  }
}

/**
 * True when an FB2 book may require Flibusta sidecar image merging (cannot be streamed raw).
 */
export function bookNeedsFb2SidecarDelivery(book) {
  const ext = String(book?.ext || 'fb2').toLowerCase();
  return ext === 'fb2' && shouldTryFlibustaCoverPaths(book);
}

/**
 * Open a direct Readable stream for an unmodified book (plain file or Store/Deflate ZIP entry).
 * Returns `{ stream, size }` or `null` when the book needs the buffered fallback (7z, PPMd/LZMA
 * ZIP entry, or nested `<libid>.zip` inside a range archive).
 */
export async function openBookStream(book, options = {}) {
  const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : MAX_ARCHIVE_ENTRY_SIZE;
  if (!book.archiveName) {
    const sourceRoot = getSourceRoot(book.sourceId);
    const candidates = looseBookPathCandidates(sourceRoot, book);
    if (!candidates.length) {
      throw new Error('Invalid file path');
    }
    let stat = null;
    let filePath = candidates[0];
    let lastError = null;
    for (const candidate of candidates) {
      try {
        stat = await fs.promises.stat(candidate);
        filePath = candidate;
        break;
      } catch (err) {
        if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') throw err;
        lastError = err;
      }
    }
    if (!stat) throw bookFileMissingError(filePath, lastError);
    if (stat.size > maxBytes) throw archiveEntryTooLargeError(maxBytes);
    const raw = fs.createReadStream(filePath);
    const stream = createByteLimitStream(raw, maxBytes);
    return { stream, size: stat.size };
  }

  const archivePath = resolveBookArchivePath(book);
  const normalizedFileName = `${book.fileName}.${book.ext}`;
  try {
    return await openArchiveEntryStream(archivePath, normalizedFileName, { maxBytes });
  } catch (err) {
    // Missing direct entry may still exist as a nested `<libid>.zip` (Libruks): fall back to buffered path.
    if (err?.code === ARCHIVE_ENTRY_NOT_FOUND) return null;
    throw err;
  }
}

/**
 * Book packed as `<libid>.zip` inside a range archive (Libruks), the FB2 lying inside that zip:
 * the buffer of the FB2, or null when the archive holds no such entry.
 */
async function readNestedArchiveBookBuffer(archivePath, book) {
  let nested;
  try {
    nested = await readArchiveEntryBuffer(archivePath, `${book.fileName}.zip`);
  } catch (err) {
    if (err?.code === ARCHIVE_ENTRY_NOT_FOUND) return null;
    throw err;
  }
  let dir;
  try {
    dir = await unzipper.Open.buffer(nested);
  } catch {
    return null;
  }
  const wanted = `${book.fileName}.${book.ext}`.toLowerCase();
  const files = (dir.files || []).filter((f) => f.type !== 'Directory');
  const alone = files.length === 1 && path.extname(files[0].path).toLowerCase() === `.${String(book.ext).toLowerCase()}`;
  const normPath = (p) => String(p || '').replace(/\\/g, '/').toLowerCase();
  const entry =
    files.find((f) => normPath(f.path) === wanted) ||
    files.find((f) => normPath(f.path).endsWith(`/${wanted}`)) ||
    (alone ? files[0] : null);
  if (!entry) return null;
  try {
    return await readZipEntryFromBuffer(nested, entry.path);
  } catch (err) {
    if (err?.code === ARCHIVE_ENTRY_NOT_FOUND) return null;
    if (isTransientArchiveError(err)) throw err;
    return null;
  }
}

async function readDirectFile(book) {
  const sourceRoot = getSourceRoot(book.sourceId);
  const candidates = looseBookPathCandidates(sourceRoot, book);
  if (!candidates.length) {
    throw new Error('Invalid file path');
  }
  const MAX_BOOK_SIZE = 100 * 1024 * 1024;
  let stat = null;
  let filePath = candidates[0];
  let lastError = null;
  for (const candidate of candidates) {
    try {
      stat = await fs.promises.stat(candidate);
      filePath = candidate;
      break;
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') throw err;
      lastError = err;
    }
  }
  if (!stat) throw bookFileMissingError(filePath, lastError);
  if (stat.size > MAX_BOOK_SIZE) {
    throw new Error(`Book file too large: ${(stat.size / 1024 / 1024).toFixed(1)} MB`);
  }
  return fs.promises.readFile(filePath);
}

/** Extract the first FB2 entry from a `.fbz` (ZIP with FB2 inside) without trusting its sizes. */
export async function readFbzFb2Buffer(buffer) {
  const directory = await unzipper.Open.buffer(buffer);
  const fb2Entry = (directory.files || []).find(
    (entry) => entry.type !== 'Directory' && String(entry.path || '').toLowerCase().endsWith('.fb2')
  );
  if (!fb2Entry) {
    const error = new Error('FBZ archive contains no .fb2 entry');
    error.code = 'FBZ_ENTRY_NOT_FOUND';
    throw error;
  }
  return readZipEntryFromBuffer(buffer, fb2Entry.path);
}

export async function readBookXml(book) {
  const buffer = await readBookBuffer(book);
  const declaredExt = String(book?.ext || '').toLowerCase().replace(/^\./, '').replace(/\.zip$/, '');
  const sniffed = detectFormatFromBuffer(buffer.subarray(0, 4096), declaredExt);
  const ext = sniffed === 'fbz' || sniffed === 'fb2' ? sniffed : declaredExt;
  if (ext === 'fbz') {
    return decodeFb2BufferToString(await readFbzFb2Buffer(buffer));
  }
  return decodeFb2BufferToString(buffer);
}

async function readBookDescriptionXml(book) {
  const buffer = await readBookBuffer(book);
  const declaredExt = String(book?.ext || '').toLowerCase().replace(/^\./, '').replace(/\.zip$/, '');
  const sniffed = detectFormatFromBuffer(buffer.subarray(0, 4096), declaredExt);
  const ext = sniffed === 'fbz' || sniffed === 'fb2' ? sniffed : declaredExt;
  const fb2Buf = ext === 'fbz' ? await readFbzFb2Buffer(buffer) : buffer;
  const prefixXml = decodeFb2DescriptionPrefix(fb2Buf);
  return prefixXml !== null ? prefixXml : decodeFb2BufferToString(fb2Buf);
}

/**
 * FB2 для выдачи в читалку / скачивание / конвертацию: для Flibusta sidecar вшивает обложку и иллюстрации из ZIP.
 */
export async function readBookBufferForDelivery(book) {
  const ext = String(book?.ext || 'fb2').toLowerCase();
  if (ext !== 'fb2' || !shouldTryFlibustaCoverPaths(book)) {
    let buffer = await readBookBuffer(book);
    if (ext === 'epub') {
      buffer = await ensureEpubZipFromBookBuffer(buffer, book, getSourceRoot(book.sourceId));
    }
    return buffer;
  }
  const root = getSourceRoot(book.sourceId);
  const key = mergedFb2CacheKey([
    book.id, book.archiveName, book.fileName, String(book.size ?? ''), String(book.date ?? ''),
    ...(await fb2SidecarMergeSignature(root, book))
  ]);
  return withMergedFb2Lock(key, async () => {
    const cached = await readMergedFb2(key);
    if (cached) return cached;
    const buffer = await readBookBuffer(book);
    const startedAt = Date.now();
    try {
      const xml = decodeFb2BufferToString(buffer);
      const merged = await mergeSidecarBinariesIntoFb2Xml(xml, book, root);
      const out = Buffer.from(merged, 'utf8');
      storeMergedFb2(key, out, Date.now() - startedAt);
      return out;
    } catch {
      return buffer;
    }
  });
}

/** Bump to re-read publish info of cached rows (lazily, on the next /publish-info request). */
export const BOOK_DETAILS_META_VERSION = 1;

function xmlSection(xml, tag) {
  const m = xml.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, 'i'));
  return m ? m[1] : '';
}

function firstYearIn(value) {
  const m = String(value || '').match(/\b(1[0-9]{3}|20[0-9]{2})\b/);
  if (!m) return null;
  const year = Number(m[1]);
  return year >= 1000 && year <= new Date().getFullYear() + 1 ? year : null;
}

/**
 * Year and ISBN of the edition from FB2 `<publish-info>`; without a publish year falls back to
 * `<title-info><date>` (when the work was written / first published). `<isbn>` often holds several
 * numbers or a prefix («ISBN 5-...») — the first ISBN-10/13 is kept.
 */
export function extractPublishInfo(xml) {
  const text = sliceFb2Description(xml);
  const publish = xmlSection(text, 'publish-info');
  let year = firstYearIn(decodeXml(xmlSection(publish, 'year')));
  const isbnRaw = decodeXml(xmlSection(publish, 'isbn')).replace(/<[^>]*>/g, ' ');
  const isbnMatch = isbnRaw.match(/(?:97[89][- ]?)?(?:[0-9][- ]?){9}[0-9Xx]/);
  const isbn = isbnMatch ? isbnMatch[0].replace(/\s+/g, '').replace(/-+$/, '').toUpperCase() : '';
  if (!year) {
    const titleInfo = xmlSection(text, 'title-info');
    const dateValue = titleInfo.match(/<date\b[^>]*\bvalue\s*=\s*["']([^"']*)["']/i);
    const dateText = titleInfo.match(/<date\b[^>]*>([\s\S]*?)<\/date>/i);
    year = firstYearIn(dateValue?.[1]) || firstYearIn(decodeXml(dateText?.[1] || ''));
  }
  return { publishYear: year || null, isbn };
}

async function extractBookDetails(book) {
  const xml = await readBookXml(book);
  const descXml = sliceFb2Description(xml);
  const annotationMatch = descXml.match(/<annotation[^>]*>([\s\S]*?)<\/annotation>/i);
  const titleMatch = descXml.match(/<book-title[^>]*>([\s\S]*?)<\/book-title>/i);
  let cover = extractCover(xml, descXml);
  if (!cover) cover = findNearFileCover(book);

  let title = titleMatch ? decodeXml(titleMatch[1]) : book.title;
  if (title.includes('\uFFFD')) title = book.title;
  let annotation = annotationMatch ? decodeXml(annotationMatch[1]) : '';
  if (annotation.includes('\uFFFD')) annotation = '';

  const bookExt = String(book?.ext || 'fb2').toLowerCase().replace(/^\./, '').replace(/\.zip$/, '');
  const isFb2 = bookExt === 'fb2' || bookExt === 'fbz';
  const { publishYear, isbn } = isFb2 ? extractPublishInfo(descXml) : { publishYear: null, isbn: '' };

  return { title, annotation, cover, publishYear, isbn };
}

/**
 * Для Flibusta sidecar обложку не храним в book_details_cache (как FLibrary — по запросу из архива).
 * При попадании в кэш без обложки подгружаем: ZIP → при отсутствии — из тела FB2.
 */
async function augmentFlibustaCoverIfMissing(cached, book) {
  if (cached.cover?.data?.length) return cached;
  const root = getSourceRoot(book.sourceId);
  try {
    const cov = await readFlibustaCover(root, book.archiveName, book);
    if (cov) return { ...cached, cover: cov };
  } catch {
    /* optional */
  }
  try {
    const xml = await readBookXml(book);
    const cover = extractCover(xml);
    if (cover) return { ...cached, cover };
  } catch {
    /* optional */
  }
  return cached;
}

let _stmtGetCachedDetails;
let _stmtGetStoredAnnotation;
let _stmtSaveCachedDetails;

export function getCachedBookDetails(bookId) {
  if (!_stmtGetCachedDetails) {
    _stmtGetCachedDetails = db.prepare(`
      SELECT title, annotation, annotation_is_html AS annotationIsHtml,
             annotation_resolved AS annotationResolved,
             cover_content_type AS contentType, cover_data AS data,
             publish_year AS publishYear, isbn, meta_version AS metaVersion
      FROM book_details_cache
      WHERE book_id = ?
    `);
  }
  const row = _stmtGetCachedDetails.get(bookId);

  if (!row) {
    return null;
  }

  const annotation = normalizeCachedAnnotation(row.annotation, row.annotationIsHtml);
  const hasAnnotation = String(annotation.annotation || '').trim() !== '';
  return {
    title: row.title || '',
    annotation: annotation.annotation,
    annotationIsHtml: annotation.annotationIsHtml,
    publishYear: Number(row.publishYear) || null,
    isbn: row.isbn || '',
    metaResolved: (Number(row.metaVersion) || 0) >= BOOK_DETAILS_META_VERSION,
    // A non-empty annotation is final by definition; an empty one only when the book itself was read.
    annotationResolved: hasAnnotation || Number(row.annotationResolved) === 1,
    cover: row.data ? { contentType: row.contentType, data: row.data } : null
  };
}

/** Аннотация и флаг HTML из book_details_cache (без чтения архива). */
export function getStoredBookAnnotationInfo(bookId) {
  if (!bookId) return { annotation: '', annotationIsHtml: false };
  try {
    if (!_stmtGetStoredAnnotation) {
      _stmtGetStoredAnnotation = db.prepare(
        `SELECT annotation, annotation_is_html AS annotationIsHtml FROM book_details_cache WHERE book_id = ?`
      );
    }
    const row = _stmtGetStoredAnnotation.get(bookId);
    if (!row?.annotation) return { annotation: '', annotationIsHtml: false };
    return normalizeCachedAnnotation(row.annotation, row.annotationIsHtml);
  } catch {
    return { annotation: '', annotationIsHtml: false };
  }
}

/** Аннотация из book_details_cache (для OPDS и пр. — без чтения архива). */
export function getStoredBookAnnotation(bookId) {
  return getStoredBookAnnotationInfo(bookId).annotation;
}

/** Обложка из book_details_cache без чтения архива (для быстрых ответов /cover). */
export function getStoredBookDetailsCover(book) {
  if (!book?.id) return null;
  try {
    const cached = getCachedBookDetails(book.id);
    const c = cached?.cover;
    if (c?.data && Buffer.isBuffer(c.data) && c.data.length) {
      return { contentType: c.contentType || 'application/octet-stream', data: c.data };
    }
  } catch {
    /* ignore */
  }
  return null;
}

/**
 * Writes a details row. Returns false when nothing worth caching was read.
 *
 * A card can be opened before the book file is on disk (the gate prefetches files in the
 * background, one at a time): the read fails and the annotation is empty. Such a row must NOT be
 * written — getCachedBookDetails would answer from it forever and the annotation would never
 * appear (real cases 3:302483, 3:240182, 3:505179, 3:385251). A row is written only when the read
 * settled the annotation (a non-empty one, or an empty one after the book itself was read) or when
 * it carries publish info; `annotation_resolved` records which of the two it is.
 */
function saveCachedBookDetails(bookId, details) {
  const annHtml = details.annotationIsHtml ? 1 : 0;
  const hasAnnotation = String(details.annotation || '').trim() !== '';
  const annotationResolved = hasAnnotation || details.annotationResolved === true;
  const worthSaving = annotationResolved || details.metaResolved === true;
  if (!worthSaving) return false;
  if (!_stmtSaveCachedDetails) {
    _stmtSaveCachedDetails = db.prepare(`
      INSERT INTO book_details_cache (
        book_id, title, annotation, annotation_is_html, annotation_resolved,
        cover_content_type, cover_data,
        publish_year, isbn, meta_version, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(book_id) DO UPDATE SET
        title = excluded.title,
        annotation = excluded.annotation,
        annotation_is_html = excluded.annotation_is_html,
        annotation_resolved = excluded.annotation_resolved,
        cover_content_type = excluded.cover_content_type,
        cover_data = excluded.cover_data,
        publish_year = excluded.publish_year,
        isbn = excluded.isbn,
        meta_version = excluded.meta_version,
        updated_at = CURRENT_TIMESTAMP
    `);
  }
  _stmtSaveCachedDetails.run(
    bookId,
    details.title || '',
    details.annotation || '',
    annHtml,
    annotationResolved ? 1 : 0,
    details.cover?.contentType || null,
    details.cover?.data || null,
    details.publishYear || null,
    details.isbn || '',
    // Only when the archive was actually parsed; otherwise /publish-info reads it later.
    details.metaResolved ? BOOK_DETAILS_META_VERSION : 0
  );
  return true;
}

let _stmtSavePublishInfo;
const publishInfoInFlight = new Map();

/**
 * Year + ISBN for the book page / apps. Cached rows answer without I/O; otherwise the FB2 is read
 * once (Flibusta SSR never opens the archive, rows cached before 2.13 have no publish info) and the
 * result — «nothing there» included — is stored, so the archive is not read again.
 */
export async function getBookPublishInfo(book, { allowRead } = {}) {
  const empty = { publishYear: null, isbn: '' };
  if (!book?.id) return empty;
  const cached = getCachedBookDetails(book.id);
  if (cached?.metaResolved) return { publishYear: cached.publishYear, isbn: cached.isbn };
  const pending = publishInfoInFlight.get(book.id);
  if (pending) return pending;
  if (isCalibreBook(book)) {
    if (allowRead && !allowRead()) return null;
    const details = await getOrExtractBookDetails(book, { skipCoverAugment: true });
    return details?.metaResolved ? { publishYear: details.publishYear || null, isbn: details.isbn || '' } : empty;
  }
  if (String(book.ext || 'fb2').toLowerCase() !== 'fb2') {
    // EPUB / PDF / CBZ папки: год и ISBN только из OPF / ComicInfo рядом (сохраняются один раз в кэше деталей).
    if (cached || !looseFolderBookPath(book)) return empty;
    if (allowRead && !allowRead()) return null;
    const details = await getOrExtractBookDetails(book, { skipCoverAugment: true });
    return details?.metaResolved ? { publishYear: details.publishYear || null, isbn: details.isbn || '' } : empty;
  }
  if (allowRead && !allowRead()) return null;
  const work = (async () => {
    let info = empty;
    try {
      const xml = await readBookDescriptionXml(book);
      info = extractPublishInfo(xml);
    } catch {
      return empty; // unreadable archive: do not mark resolved, a later request retries
    }
    try {
      if (!_stmtSavePublishInfo) {
        _stmtSavePublishInfo = db.prepare(`
          UPDATE book_details_cache
          SET publish_year = ?, isbn = ?, meta_version = ?, updated_at = CURRENT_TIMESTAMP
          WHERE book_id = ?
        `);
      }
      const res = _stmtSavePublishInfo.run(info.publishYear || null, info.isbn || '', BOOK_DETAILS_META_VERSION, book.id);
      if (!res.changes) {
        saveCachedBookDetails(book.id, {
          title: book.title || '', annotation: '', annotationIsHtml: false, cover: null,
          ...info, metaResolved: true
        });
      }
    } catch {
      /* cache is optional */
    }
    return info;
  })();
  publishInfoInFlight.set(book.id, work);
  try {
    return await work;
  } finally {
    publishInfoInFlight.delete(book.id);
  }
}

function bookHasFlibustaSidecar(book) {
  return effectiveSourceFlibustaForBook(book) === 1;
}

/**
 * The book's own bytes are on disk right now (cheap check, no unpacking).
 *
 * Used to decide whether an in-memory failure may still be served: a file that has appeared since
 * the failure (the gate finishes its download a few minutes later) must be read, not skipped.
 */
function bookFilePresent(book) {
  if (!book?.fileName) return false;
  try {
    if (book.archiveName) {
      const root = book.sourceId ? getSourceRoot(book.sourceId) : getLibraryRoot();
      return Boolean(resolveLibraryArchiveFile(root, book.archiveName, { fresh: true }));
    }
    const root = getSourceRoot(book.sourceId);
    return looseBookPathCandidates(root, book).some((candidate) => fs.existsSync(candidate));
  } catch {
    return false;
  }
}

const failedExtractCache = new Map();
const FAILED_EXTRACT_CACHE_MAX = 1024;
const FAILED_EXTRACT_TTL_MS = 600_000; // 10 минут: при постоянно битом архиве не пытаться перечитывать каждый запрос.

export async function getOrExtractBookDetails(book, { skipCoverAugment = false } = {}) {
  const cached = getCachedBookDetails(book.id);
  /*
   * A row that carries an empty annotation without `annotation_resolved` is not an answer: it was
   * written when the book could not be read (card opened before the gate downloaded the file), so
   * the annotation would stay empty forever. Re-read the book and replace the row; what the earlier
   * read did find (cover, publish info) is kept.
   */
  const unsettled = cached && !cached.annotationResolved ? cached : null;
  if (cached && !unsettled) {
    // Calibre: обложка (cover.jpg) уже в кэше или её нет (has_cover = 0) — не перебираем файлы рядом.
    if (!cached.cover && !book.archiveName && !isCalibreBook(book)) {
      const nearCover = findNearFileCover(book);
      if (nearCover) return { ...cached, cover: nearCover };
      if (!skipCoverAugment) {
        const loosePath = looseFolderBookPath(book);
        const cachedExt = String(book.ext || '').toLowerCase().replace(/^\./, '');
        // Zip comics carry their cover in the first page: the cheap invalidation path drops
        // book_details_cache.cover_data, so restore it from the still-fresh archive instead of
        // leaving the book without a cover until a full reindex.
        if (loosePath && (cachedExt === 'cbz' || cachedExt === 'cbr')) {
          const sidecar = await readFolderBookSidecarDetails(loosePath, book.ext).catch(() => null);
          if (sidecar?.cover?.data?.length) {
            try {
              db.prepare(`
                UPDATE book_details_cache
                SET cover_content_type = ?, cover_data = ?, updated_at = CURRENT_TIMESTAMP
                WHERE book_id = ?
              `).run(sidecar.cover.contentType || null, sidecar.cover.data, book.id);
            } catch {
              /* cache update is optional */
            }
            return { ...cached, cover: sidecar.cover };
          }
        }
        const rendered = await tryRenderLooseDocumentCover(book, loosePath, cachedExt);
        if (rendered) {
          try {
            db.prepare(`
              UPDATE book_details_cache
              SET cover_content_type = ?, cover_data = ?, updated_at = CURRENT_TIMESTAMP
              WHERE book_id = ?
            `).run(rendered.contentType, rendered.data, book.id);
          } catch {
            /* cache update is optional */
          }
          return { ...cached, cover: rendered };
        }
      }
    }
    if (!skipCoverAugment && shouldTryFlibustaCoverPaths(book)) {
      return augmentFlibustaCoverIfMissing(cached, book);
    }
    return cached;
  }

  const bookExt = String(book.ext || 'fb2').toLowerCase().replace(/^\./, '').replace(/\.zip$/, '');
  let details = {
    title: book.title || '',
    annotation: '',
    annotationIsHtml: false,
    annotationResolved: false,
    publishYear: null,
    isbn: '',
    metaResolved: false,
    cover: null
  };
  if (unsettled) {
    details.title = unsettled.title || details.title;
    details.publishYear = unsettled.publishYear || null;
    details.isbn = unsettled.isbn || '';
    details.metaResolved = Boolean(unsettled.metaResolved);
    details.cover = unsettled.cover || null;
  }

  // Calibre: аннотация, год, ISBN — из снимка metadata.db, обложка — cover.jpg; книга не распаковывается.
  if (isCalibreBook(book)) {
    const calibre = await readCalibreBookDetails(book).catch(() => null);
    if (calibre) {
      try {
        saveCachedBookDetails(book.id, calibre);
      } catch {
        /* кэш необязателен */
      }
      return calibre;
    }
  }

  // Отдельный файл папочного источника: OPF рядом важнее встроенного в книгу; у PDF / CBZ это
  // единственный источник аннотации, у CBZ обложка — первая страница (если рядом нет cover.jpg).
  const loosePath = looseFolderBookPath(book);
  if (loosePath) {
    const sidecar = await readFolderBookSidecarDetails(loosePath, book.ext).catch(() => null);
    if (sidecar) {
      if (sidecar.annotation) {
        details.annotation = sidecar.annotation;
        details.annotationIsHtml = sidecar.annotationIsHtml;
      }
      details.publishYear = sidecar.publishYear || null;
      details.isbn = sidecar.isbn || '';
      if (details.publishYear || details.isbn) details.metaResolved = true;
      if (sidecar.cover && !findNearFileCover(book)) details.cover = sidecar.cover;
    }
    if (!details.annotation && bookExt === 'djvu') {
      const metadata = await readDjvuMetadata(loosePath);
      if (metadata?.annotation) details.annotation = metadata.annotation;
    }
  }

  /*
   * Flibusta: prefer sidecar annotation/cover BEFORE unzipping the book archive.
   * Book page SSR uses skipCoverAugment and only needs annotation — opening fb2.zip
   * on NAS made /book/:id multi-second even when annotations.7z already had the text.
   */
  if (shouldTryFlibustaCoverPaths(book)) {
    const root = getSourceRoot(book.sourceId);
    try {
      const sideAnn = await readFlibustaAnnotation(root, book.archiveName, book.fileName);
      if (sideAnn.annotation) {
        details.annotation = sideAnn.annotation;
        details.annotationIsHtml = true;
      }
      // Reading proof: the shard of this book archive was actually extracted from etc/annotations.7z.
      if (sideAnn.resolved) details.annotationResolved = true;
    } catch {
      /* sidecar optional */
    }
    if (!skipCoverAugment) {
      try {
        const cov = await readFlibustaCover(root, book.archiveName, book);
        if (cov) details.cover = cov;
      } catch {
        /* optional */
      }
    }
  }

  /*
   * Book page / OPDS meta (skipCoverAugment): never unzip the book archive for Flibusta.
   * Annotation comes from etc/annotations.7z; cover is served later via /cover*.
   * Opening fb2.zip on NAS was the main delay when clicking a search result.
   * The «settled» flag is set ONLY at the sidecar read above (shard actually extracted) — a mirror
   * with covers/ but no etc/annotations.7z must stay unresolved instead of poisoning the row.
   */
  const flibustaSsrSkipArchive = skipCoverAugment && bookHasFlibustaSidecar(book);
  // PDF, DJVU, CBZ, TXT…: no FB2-style annotation or cover inside — never read the whole file for them
  // (a 100 MB PDF decoded as text on every book page). A cover next to a loose file still counts.
  const fb2Like = bookExt === 'fb2' || bookExt === 'fbz';
  const needArchiveExtract =
    !flibustaSsrSkipArchive &&
    fb2Like &&
    !isDocumentFormat(book.ext) &&
    (!String(details.annotation || '').trim() ||
      (!skipCoverAugment && !details.cover?.data?.length));

  // Back off only the failed book read. Covers and sidecars can become available independently.
  const failEntry = failedExtractCache.get(book.id);
  const skipFailedExtract = needArchiveExtract && failEntry &&
    Date.now() - failEntry.ts < FAILED_EXTRACT_TTL_MS &&
    (failEntry.filePresent || !bookFilePresent(book));
  if (needArchiveExtract && !skipFailedExtract) {
    failedExtractCache.delete(book.id);
    try {
      const extracted = await extractBookDetails(book);
      if (!String(details.annotation || '').trim() && extracted.annotation) {
        details.annotation = extracted.annotation;
        details.annotationIsHtml = false;
      }
      if (extracted.title) details.title = extracted.title;
      if (!details.cover?.data?.length && extracted.cover?.data?.length) {
        details.cover = extracted.cover;
      }
      details.publishYear = details.publishYear || extracted.publishYear || null;
      details.isbn = details.isbn || extracted.isbn || '';
      details.metaResolved = true;
      // The book itself was read: an empty annotation is the real answer, not a failed attempt.
      details.annotationResolved = true;
    } catch (error) {
      if (failedExtractCache.size >= FAILED_EXTRACT_CACHE_MAX && !failedExtractCache.has(book.id)) {
        failedExtractCache.delete(failedExtractCache.keys().next().value);
      }
      failedExtractCache.set(book.id, {
        ts: Date.now(),
        filePresent: !isBookFileMissingError(error) && bookFilePresent(book)
      });
    }
  }

  if (details.cover && !details.cover.data?.length) details.cover = null;

  if (!details.cover && !book.archiveName) {
    const nearCover = findNearFileCover(book);
    if (nearCover) details.cover = nearCover;
  }

  if (!skipCoverAugment && !details.cover && loosePath) {
    const rendered = await tryRenderLooseDocumentCover(book, loosePath, bookExt);
    if (rendered) details.cover = rendered;
  }

  if (!details.annotationIsHtml) details.annotationIsHtml = false;

  /*
   * A non-empty annotation is final by definition — the same rule `saveCachedBookDetails` writes
   * with annotation_resolved = 1 — so a caller must not see it as unsettled. Covers the OPF /
   * ComicInfo / Flibusta-shard sources that set `details.annotation` directly.
   */
  if (String(details.annotation || '').trim()) details.annotationResolved = true;

  /*
   * Document formats (PDF / DJVU / CBZ / TXT…) never yield an annotation from the book itself, only
   * from a sidecar OPF / ComicInfo / the PDF's own Info dict — all of those are read from the file
   * that has to be on disk. Once it is, «no annotation» is the final answer and may be cached; while
   * it is missing (the gate is still downloading) the answer is left unsettled so a later request
   * reads the file that has arrived.
   */
  if (isDocumentFormat(book.ext) && bookFilePresent(book)) details.annotationResolved = true;

  try {
    const persist = bookHasFlibustaSidecar(book)
      ? { ...details, cover: null }
      : details;
    saveCachedBookDetails(book.id, persist);
  } catch {
    /* кэш (BLOB) может отказать при ограничениях БД — страница книги не должна падать 500 */
  }
  return details;
}
