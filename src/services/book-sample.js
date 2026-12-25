import fs from 'node:fs';
import path from 'node:path';
import { ZipArchive } from 'archiver';
import unzipper from 'unzipper';
import iconv from 'iconv-lite';
import { config } from '../config.js';
import { ARCHIVE_ENTRY_TOO_LARGE, readZipEntryBuffer, readZipEntryFromBuffer } from '../archives.js';
import { readBookBuffer } from '../fb2.js';
import { decodeXmlEntities, sanitizeOpfXml } from '../folder-sidecar-meta.js';
import { listSevenZipEntries, readSevenZipEntry } from '../seven-zip.js';
import { isServerBusyError, sampleLimiter } from './heavy-task-limiter.js';
import { collectCssRefs, collectMarkupRefs, countMarkupChars, sliceMarkup } from './sample-markup-slice.js';
import { t } from '../i18n.js';
import { promiseWithTimeout } from '../utils/async-timeout.js';
import { sampleFormat } from '../utils/book-format.js';
import { tempDirPath } from '../utils/temp-dir.js';

// Once we have 250,000 characters, the remaining chapters cannot change the cap.
const MAX_SAMPLE = 25_000;
const SAMPLE_PERCENT = 10;
const COUNT_LIMIT = MAX_SAMPLE * 100 / SAMPLE_PERCENT;
const MAX_TEXT_BYTES = 32 * 1024 * 1024;
const MAX_EPUB_ARCHIVE_BYTES = 100 * 1024 * 1024;
const MAX_EPUB_CHAPTER_BYTES = 8 * 1024 * 1024;
const MAX_EPUB_SPINE_ITEMS = 300;
const MAX_SINGLE_ASSET_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_ASSET_BYTES = 16 * 1024 * 1024;
const ZIP_OPEN_TIMEOUT_MS = 30_000;

const FB2_CONTENT_TYPE = 'application/xml; charset=utf-8';
const EPUB_CONTENT_TYPE = 'application/epub+zip';
const EPUB_SUBTITLE_STYLE = 'text-align:center;font-size:0.9em;font-style:italic;opacity:0.75;margin:0.25em 0 1.2em';
const EPUB_WRAPPER_TAGS = new Set(['div', 'section', 'article', 'main', 'header', 'hgroup']);
const EPUB_HEADING_TAGS = new Set(['h1', 'h2', 'h3']);
const EPUB_SKIP_EMPTY_TAGS = new Set(['br', 'hr', 'img', 'image', 'svg', 'style', 'link', 'meta', 'a', 'span']);
const EPUB_TITLE_CLASS_RE = /(?:^|\s)(?:(?:book|chapter)[-_])?title[\w-]*(?:\s|$)/i;

const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const SEVEN_ZIP_MAGIC = Buffer.from([0x37, 0x7a, 0xbc, 0xaf]);

const ENCODING_ALIASES = Object.freeze({
  utf8: 'utf8',
  windows1251: 'win1251',
  cp1251: 'win1251',
  win1251: 'win1251',
  koi8r: 'koi8-r',
  koi8u: 'koi8-u',
  utf16: 'utf16le',
  utf16le: 'utf16le',
  utf16be: 'utf16-be'
});

function isZipBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 4 && buf.subarray(0, 4).equals(ZIP_MAGIC);
}

function isSevenZipBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 4 && buf.subarray(0, 4).equals(SEVEN_ZIP_MAGIC);
}

function normalizeZipPath(name) {
  return String(name || '').replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
}

function isJunkZipPath(name) {
  const lower = normalizeZipPath(name).toLowerCase();
  return !lower || lower.startsWith('__macosx/') || lower === '.ds_store' || lower.endsWith('/.ds_store') || lower === 'thumbs.db';
}

function openZipBuffer(buffer) {
  return promiseWithTimeout(unzipper.Open.buffer(buffer), ZIP_OPEN_TIMEOUT_MS, 'sample zip open');
}

function stripBom(text) {
  return String(text || '').replace(/^\uFEFF/, '');
}

function normalizeEncodingName(raw) {
  const key = String(raw || '').trim().toLowerCase().replace(/[-_\s]/g, '');
  return ENCODING_ALIASES[key] || String(raw || '').trim().toLowerCase();
}

function decodeMarkupBuffer(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw ?? '');
  if (!buf.length) return '';
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return stripBom(buf.subarray(3).toString('utf8'));
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return stripBom(iconv.decode(buf.subarray(2), 'utf16le'));
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return stripBom(iconv.decode(buf.subarray(2), 'utf16-be'));
  }
  const head = buf.subarray(0, 2048).toString('latin1');
  const xmlEnc = head.match(/<\?xml\b[^>]*\bencoding\s*=\s*["']\s*([^"'\s]+)/i)?.[1];
  const metaCharset = head.match(/<meta\b[^>]*\bcharset\s*=\s*["']?\s*([^"'\s;/>]+)/i)?.[1];
  const declared = xmlEnc || metaCharset || '';
  if (declared) {
    const encoding = normalizeEncodingName(declared);
    if (encoding && encoding !== 'utf8' && encoding !== 'utf-8' && iconv.encodingExists(encoding)) {
      try { return stripBom(iconv.decode(buf, encoding)); } catch { /* fall through */ }
    }
  }
  const utf8 = stripBom(buf.toString('utf8'));
  if (!declared && utf8.includes('\uFFFD')) {
    return stripBom(iconv.decode(buf, 'win1251'));
  }
  return utf8;
}

function decodeTxtBuffer(buf) {
  if (!Buffer.isBuffer(buf) || !buf.length) return null;
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    const rest = buf.subarray(3);
    if (rest.includes(0)) return null;
    return stripBom(rest.toString('utf8'));
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return stripBom(iconv.decode(buf.subarray(2), 'utf16le'));
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return stripBom(iconv.decode(buf.subarray(2), 'utf16-be'));
  }
  if (buf.includes(0)) return null;
  const utf8 = stripBom(buf.toString('utf8'));
  return utf8.includes('\uFFFD') ? stripBom(iconv.decode(buf, 'win1251')) : utf8;
}

function attr(tag, key) {
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return decodeXmlEntities(new RegExp('\\s' + escapedKey + '\\s*=\\s*(["\'])([\\s\\S]*?)\\1', 'i').exec(tag)?.[2]);
}

function escapeText(value) {
  return sanitizeOpfXml(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttr(value) {
  return escapeText(value).replace(/"/g, '&quot;');
}

function stripCommentsPreserveCdata(xml) {
  return String(xml || '').replace(/<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->/g, (m) => (m.startsWith('<!--') ? '' : m));
}

function stripScripts(markup) {
  return String(markup || '')
    .replace(/<(?:[\w.-]+:)?script(?:\s[^>]*)?\/>/gi, '')
    .replace(/<((?:[\w.-]+:)?script)(?:\s[^>]*)?>[\s\S]*?<\/\1\s*>/gi, '');
}

function rewriteHeadCharsetToUtf8(head) {
  return String(head || '')
    .replace(/(<\?xml\b[^>]*\bencoding\s*=\s*)(["'])[^"']*\2/gi, (_, prefix, quote) => `${prefix}${quote}utf-8${quote}`)
    .replace(/(<meta\b(?:[^>"']|"[^"]*"|'[^']*')*?\scharset\s*=\s*)(["']?)[^"'\s;/>]+\2/gi, (_, prefix, quote) => `${prefix}${quote || '"'}utf-8${quote || '"'}`)
    .replace(/(<meta\b(?:[^>"']|"[^"]*"|'[^']*')*?\scontent\s*=\s*)(["'])((?:(?!\2)[\s\S])*?;\s*charset\s*=\s*)[^"'\s;]+/gi, (_, prefix, quote, mid) => `${prefix}${quote}${mid}utf-8`);
}

function ensureSelfClosingTag(tag) {
  const trimmed = String(tag || '').trim();
  if (!trimmed.endsWith('>') || trimmed.endsWith('/>')) return trimmed;
  return `${trimmed.slice(0, -1).trimEnd()}/>`;
}

function findTagEndQuoted(src, start) {
  let quote = 0;
  for (let i = start + 1; i < src.length; i++) {
    const c = src.charCodeAt(i);
    if (quote) {
      if (c === quote) quote = 0;
    } else if (c === 34 || c === 39) {
      quote = c;
    } else if (c === 62) {
      return i;
    }
  }
  return -1;
}

function parseSimpleTag(src, start, tagEnd) {
  let i = start + 1;
  const isClosing = src.charCodeAt(i) === 47;
  if (isClosing) i++;
  const nameStart = i;
  while (i < tagEnd && /[A-Za-z0-9_.:-]/.test(src[i])) i++;
  const rawName = src.slice(nameStart, i);
  const colon = rawName.indexOf(':');
  const localName = (colon >= 0 ? rawName.slice(colon + 1) : rawName).toLowerCase();
  let isSelfClosing = false;
  if (!isClosing) {
    let k = tagEnd - 1;
    while (k > i && /\s/.test(src[k])) k--;
    isSelfClosing = src.charCodeAt(k) === 47;
  }
  return { raw: src.slice(start, tagEnd + 1), rawName, localName, isClosing, isSelfClosing, end: tagEnd + 1 };
}

function findMatchingCloseTag(src, openEnd, targetLocal) {
  let pos = openEnd;
  let depth = 1;
  while (pos < src.length) {
    const lt = src.indexOf('<', pos);
    if (lt < 0) return null;
    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4);
      pos = end >= 0 ? end + 3 : src.length;
      continue;
    }
    if (src.startsWith('<![CDATA[', lt)) {
      const end = src.indexOf(']]>', lt + 9);
      pos = end >= 0 ? end + 3 : src.length;
      continue;
    }
    if (src.startsWith('<?', lt)) {
      const end = src.indexOf('?>', lt + 2);
      pos = end >= 0 ? end + 2 : src.length;
      continue;
    }
    const tagEnd = findTagEndQuoted(src, lt);
    if (tagEnd < 0) return null;
    const tag = parseSimpleTag(src, lt, tagEnd);
    if (tag.localName === targetLocal) {
      if (!tag.isClosing && !tag.isSelfClosing) {
        depth++;
      } else if (tag.isClosing) {
        depth--;
        if (depth === 0) {
          return { contentEnd: lt, closeEnd: tag.end };
        }
      }
    }
    pos = tag.end;
  }
  return null;
}

function hasXmlId(xml, id) {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`\\b(?:xml:)?id\\s*=\\s*["']${escaped}["']`, 'i').test(xml);
}

function insertFb2SampleSubtitle(bodyInner, subtitleText) {
  const src = String(bodyInner || '');
  const text = escapeText(subtitleText);
  if (!text) return src;
  const subIdAttr = hasXmlId(src, 'inpx-sample-subtitle') ? '' : ' id="inpx-sample-subtitle"';
  const wrapIdAttr = hasXmlId(src, 'inpx-sample-subtitle-wrap') ? '' : ' id="inpx-sample-subtitle-wrap"';
  const subtitleEl = `<subtitle${subIdAttr}>(${text})</subtitle>`;
  const wrappedEl = `<section${wrapIdAttr}>${subtitleEl}</section>`;

  let pos = 0;
  let sectionDepth = 0;
  let firstSectionOpenEnd = -1;
  let topFallbackPos = 0;

  while (pos < src.length) {
    while (pos < src.length && /\s/.test(src[pos])) pos++;
    if (pos >= src.length) break;
    if (src.startsWith('<!--', pos)) {
      const end = src.indexOf('-->', pos + 4);
      pos = end >= 0 ? end + 3 : src.length;
      if (sectionDepth === 0) topFallbackPos = pos;
      continue;
    }
    if (src.startsWith('<?', pos)) {
      const end = src.indexOf('?>', pos + 2);
      pos = end >= 0 ? end + 2 : src.length;
      if (sectionDepth === 0) topFallbackPos = pos;
      continue;
    }
    if (src[pos] !== '<' || src.startsWith('<![CDATA[', pos)) break;

    const tagEnd = findTagEndQuoted(src, pos);
    if (tagEnd < 0) break;
    const tag = parseSimpleTag(src, pos, tagEnd);

    if (tag.isClosing) break;

    if (tag.localName === 'image' || tag.localName === 'empty-line') {
      if (tag.isSelfClosing) {
        pos = tag.end;
      } else {
        const closed = findMatchingCloseTag(src, tag.end, tag.localName);
        if (!closed) break;
        pos = closed.closeEnd;
      }
      if (sectionDepth === 0) topFallbackPos = pos;
      continue;
    }

    if (tag.localName === 'section') {
      if (tag.isSelfClosing) {
        pos = tag.end;
        continue;
      }
      if (sectionDepth === 0 && firstSectionOpenEnd === -1) {
        firstSectionOpenEnd = tag.end;
      }
      sectionDepth++;
      pos = tag.end;
      continue;
    }

    if (tag.localName === 'title') {
      if (tag.isSelfClosing) {
        pos = tag.end;
        continue;
      }
      const closed = findMatchingCloseTag(src, tag.end, 'title');
      if (!closed) break;
      const titleInner = src.slice(tag.end, closed.contentEnd);
      if (countMarkupChars(titleInner) > 0) {
        const insertion = sectionDepth > 0 ? `\n${subtitleEl}` : `\n${wrappedEl}`;
        return src.slice(0, closed.closeEnd) + insertion + src.slice(closed.closeEnd);
      }
      pos = closed.closeEnd;
      continue;
    }

    break;
  }

  if (firstSectionOpenEnd !== -1) {
    return src.slice(0, firstSectionOpenEnd) + `\n${subtitleEl}` + src.slice(firstSectionOpenEnd);
  }
  return src.slice(0, topFallbackPos) + `${wrappedEl}\n` + src.slice(topFallbackPos);
}

function insertEpubSampleSubtitle(bodyInner, subtitleText) {
  const src = String(bodyInner || '');
  const text = escapeText(subtitleText);
  if (!text) return src;
  const subtitleHtml = `<p class="inpx-sample-subtitle" style="${EPUB_SUBTITLE_STYLE}">(${text})</p>`;

  let pos = 0;
  let topFallbackPos = 0;
  let depth = 0;

  while (pos < src.length) {
    while (pos < src.length && /\s/.test(src[pos])) pos++;
    if (pos >= src.length) break;
    if (src.startsWith('<!--', pos)) {
      const end = src.indexOf('-->', pos + 4);
      pos = end >= 0 ? end + 3 : src.length;
      if (depth === 0) topFallbackPos = pos;
      continue;
    }
    if (src.startsWith('<?', pos)) {
      const end = src.indexOf('?>', pos + 2);
      pos = end >= 0 ? end + 2 : src.length;
      if (depth === 0) topFallbackPos = pos;
      continue;
    }
    if (src[pos] !== '<' || src.startsWith('<![CDATA[', pos)) break;

    const tagEnd = findTagEndQuoted(src, pos);
    if (tagEnd < 0) break;
    const tag = parseSimpleTag(src, pos, tagEnd);

    if (tag.isClosing) {
      if (depth > 0) {
        depth--;
        pos = tag.end;
        continue;
      }
      break;
    }

    if (EPUB_HEADING_TAGS.has(tag.localName)) {
      if (tag.isSelfClosing) {
        pos = tag.end;
        continue;
      }
      const closed = findMatchingCloseTag(src, tag.end, tag.localName);
      if (!closed) break;
      if (countMarkupChars(src.slice(tag.end, closed.contentEnd)) > 0) {
        return src.slice(0, closed.closeEnd) + `\n${subtitleHtml}` + src.slice(closed.closeEnd);
      }
      pos = closed.closeEnd;
      continue;
    }

    if (tag.localName === 'div' && !tag.isSelfClosing && EPUB_TITLE_CLASS_RE.test(attr(tag.raw, 'class'))) {
      const closed = findMatchingCloseTag(src, tag.end, 'div');
      if (closed) {
        const divInner = src.slice(tag.end, closed.contentEnd);
        if (!/<(?:[\w.-]+:)?h[1-3]\b/i.test(divInner)) {
          const titleChars = countMarkupChars(divInner, { maxCount: 301 });
          if (titleChars > 0 && titleChars <= 300) {
            return src.slice(0, closed.closeEnd) + `\n${subtitleHtml}` + src.slice(closed.closeEnd);
          }
        }
      }
      depth++;
      pos = tag.end;
      continue;
    }

    if (EPUB_WRAPPER_TAGS.has(tag.localName)) {
      if (tag.isSelfClosing) {
        pos = tag.end;
        continue;
      }
      depth++;
      pos = tag.end;
      continue;
    }

    if (EPUB_SKIP_EMPTY_TAGS.has(tag.localName)) {
      if (tag.isSelfClosing || tag.localName === 'br' || tag.localName === 'hr' || tag.localName === 'img' || tag.localName === 'link' || tag.localName === 'meta') {
        pos = tag.end;
        if (depth === 0) topFallbackPos = pos;
        continue;
      }
      const closed = findMatchingCloseTag(src, tag.end, tag.localName);
      if (!closed) break;
      if (tag.localName === 'style' || tag.localName === 'svg' || countMarkupChars(src.slice(tag.end, closed.contentEnd)) === 0) {
        pos = closed.closeEnd;
        if (depth === 0) topFallbackPos = pos;
        continue;
      }
      break;
    }

    break;
  }

  return src.slice(0, topFallbackPos) + `${subtitleHtml}\n` + src.slice(topFallbackPos);
}

function buildZipLookup(directory) {
  const exact = new Map();
  const lower = new Map();
  for (const entry of directory.files || []) {
    if (!entry || entry.type === 'Directory') continue;
    const norm = normalizeZipPath(entry.path);
    if (!norm || isJunkZipPath(norm)) continue;
    if (!exact.has(norm)) exact.set(norm, entry);
    const key = norm.toLowerCase();
    if (!lower.has(key)) lower.set(key, entry);
  }
  return {
    get(name) {
      const norm = normalizeZipPath(name);
      return exact.get(norm) || lower.get(norm.toLowerCase()) || null;
    },
    entries() {
      return [...exact.values()];
    }
  };
}

function safeDecodeHref(rawHref) {
  const clean = String(rawHref || '').split('#')[0].split('?')[0].trim();
  try {
    return decodeURIComponent(clean);
  } catch {
    return clean;
  }
}

function resolveRelativePath(baseDir, rawHref) {
  const decoded = safeDecodeHref(rawHref);
  if (!decoded || /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|\/\/)/.test(decoded)) return null;
  const joined = baseDir && baseDir !== '.' ? path.posix.join(baseDir, decoded) : decoded;
  const normalized = path.posix.normalize(joined);
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) return null;
  return normalizeZipPath(normalized);
}

function matchesFragmentId(id, fragmentIds) {
  if (!id || !fragmentIds.size) return false;
  if (fragmentIds.has(id)) return true;
  try {
    const decoded = decodeURIComponent(id);
    if (decoded !== id && fragmentIds.has(decoded)) return true;
  } catch { /* ignore */ }
  return false;
}

// --- Plain FB2 wrapper (used for TXT and malformed FB2 fallback) ---

function buildPlainFb2Sample(book, labels, rawText) {
  let length = 0;
  const prefix = [];
  const part = sanitizeOpfXml(rawText).replace(/[^\S\n]+/g, ' ').replace(/ ?\n[ \n]*/g, '\n').trim();
  if (!part) return null;
  for (const char of part) {
    if (length <= MAX_SAMPLE) prefix.push(char);
    if (++length === COUNT_LIMIT) break;
  }
  const limit = Math.min(MAX_SAMPLE, Math.floor(length * SAMPLE_PERCENT / 100));
  if (!limit) return null;
  let start = prefix.slice(0, limit).join('').trimEnd();
  const boundary = Math.max(start.lastIndexOf(' '), start.lastIndexOf('\n'));
  if (boundary > start.length * 0.8 && !/\s/.test(prefix[limit])) start = start.slice(0, boundary).trimEnd();

  const bookTitle = String(book.title || '').trim() || labels.noTitle;
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">
<description><title-info><book-title>${escapeText(bookTitle)}</book-title><lang>${escapeText(book.lang || 'und')}</lang></title-info></description>
<body><section id="inpx-sample-txt"><title><p>${escapeText(bookTitle)}</p></title>
<subtitle>(${escapeText(labels.subtitle)})</subtitle>
${start.split('\n').map(line => '<p>' + escapeText(line) + '</p>').join('\n')}
<empty-line/><p id="inpx-sample-end"><emphasis>${escapeText(labels.footer)}</emphasis></p>
</section></body></FictionBook>`;

  return {
    buffer: Buffer.from(xml, 'utf8'),
    ext: 'fb2',
    filename: 'sample.fb2',
    contentType: FB2_CONTENT_TYPE
  };
}

// --- Native FB2 slicing ---

async function readFb2XmlForSample(buffer) {
  let xmlBuf = buffer;
  if (isZipBuffer(buffer)) {
    const directory = await openZipBuffer(buffer);
    const lookup = buildZipLookup(directory);
    const fb2Entry = lookup.entries().find(e => normalizeZipPath(e.path).toLowerCase().endsWith('.fb2'));
    if (!fb2Entry) return null;
    try {
      xmlBuf = await readZipEntryFromBuffer(buffer, fb2Entry.path, { maxBytes: MAX_TEXT_BYTES });
    } catch (err) {
      if (err?.code === ARCHIVE_ENTRY_TOO_LARGE) return null;
      throw err;
    }
  }
  if (!xmlBuf || xmlBuf.length > MAX_TEXT_BYTES) return null;
  return decodeMarkupBuffer(xmlBuf);
}

function normalizeFictionBookTag(rawOpenTag) {
  const cleaned = sanitizeOpfXml(rawOpenTag);
  const nameMatch = /^<((?:[\w.-]+:)?FictionBook)\b/i.exec(cleaned);
  const tagName = nameMatch ? nameMatch[1] : 'FictionBook';
  let attrs = cleaned.slice(nameMatch ? nameMatch[0].length : 0, cleaned.endsWith('>') ? -1 : undefined);
  if (attrs.endsWith('/')) attrs = attrs.slice(0, -1);
  if (!/\bxmlns\s*=/i.test(attrs)) {
    attrs += ' xmlns="http://www.gribuser.ru/xml/fictionbook/2.0"';
  }
  if (!/\bxmlns:l\s*=/i.test(attrs)) {
    attrs += ' xmlns:l="http://www.w3.org/1999/xlink"';
  }
  return { openTag: `<${tagName}${attrs}>`, closeTag: `</${tagName}>` };
}

function extractSectionsById(bodyInner, wantedIds) {
  if (!bodyInner || !wantedIds.size) return [];
  const tokenRe = /<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->|<(\/)?(?:[\w.-]+:)?section(\b[^>]*?)(\/)?>/gi;
  const sections = [];
  let depth = 0;
  let captureDepth = -1;
  let captureStart = -1;

  let m;
  while ((m = tokenRe.exec(bodyInner)) !== null) {
    if (m[0].startsWith('<!--') || m[0].startsWith('<![CDATA[')) continue;
    const isClosing = Boolean(m[1]);
    const attrs = m[2] || '';
    const isSelfClosing = Boolean(m[3]);
    if (!isClosing) {
      if (isSelfClosing) continue;
      if (captureDepth === -1) {
        const tagStub = `<s${attrs}>`;
        const id = (attr(tagStub, 'id') || attr(tagStub, 'xml:id') || '').trim();
        if (matchesFragmentId(id, wantedIds)) {
          captureDepth = depth;
          captureStart = m.index;
        }
      }
      depth++;
    } else {
      if (depth > 0) depth--;
      if (captureDepth !== -1 && depth === captureDepth) {
        sections.push(bodyInner.slice(captureStart, m.index + m[0].length));
        captureDepth = -1;
        captureStart = -1;
      }
    }
  }
  return sections;
}

function sliceNativeFb2(xml, book, labels) {
  const cleaned = stripCommentsPreserveCdata(xml);
  const fbOpenMatch = /<(?:[\w.-]+:)?FictionBook(?:\s[^>]*)?(?<!\/)>/i.exec(cleaned);

  const bodyRe = /<((?:[\w.-]+:)?body)(\b[^>]*)(?<!\/)>([\s\S]*?)<\/\1\s*>/gi;
  const mainBodies = [];
  const noteBodies = [];
  for (const m of cleaned.matchAll(bodyRe)) {
    const tagName = m[1];
    const attrs = m[2] || '';
    const inner = m[3] || '';
    const bodyName = attr('<b' + attrs + '>', 'name').trim().toLowerCase();
    const entry = {
      openTag: sanitizeOpfXml(`<${tagName}${attrs}>`),
      closeTag: `</${tagName}>`,
      inner,
      chars: 0
    };
    if (bodyName === 'notes' || bodyName === 'comments') {
      noteBodies.push(entry);
    } else {
      mainBodies.push(entry);
    }
  }
  if (!mainBodies.length) return null;

  // Malformed FB2 without a <FictionBook> root tag: fall back gracefully to the plain wrapper.
  if (!fbOpenMatch) {
    const plain = mainBodies
      .map(b => b.inner
        .replace(/<(?:[\w.-]+:)?(?:script|style|svg|binary)(?:\s[^>]*)?\/>/gi, '')
        .replace(/<((?:[\w.-]+:)?(?:script|style|svg|binary))(?:\s[^>]*)?>[\s\S]*?<\/\1\s*>/gi, '')
        .replace(/<(?:(?:[\w.-]+:)?(?:br|empty-line)\b[^>]*|\/(?:[\w.-]+:)?(?:p|v|section|title|subtitle)\s*)>/gi, '\n')
        .replace(/<[^>]*>/g, ''))
      .join('\n');
    return buildPlainFb2Sample(book, labels, decodeXmlEntities(plain));
  }

  let totalChars = 0;
  for (const b of mainBodies) {
    if (totalChars >= COUNT_LIMIT) break;
    const c = countMarkupChars(b.inner, { maxCount: COUNT_LIMIT - totalChars });
    b.chars = c;
    totalChars += c;
  }
  const limit = Math.min(MAX_SAMPLE, Math.floor(totalChars * SAMPLE_PERCENT / 100));
  if (!limit) return null;

  const { openTag: fbOpenTag, closeTag: fbCloseTag } = normalizeFictionBookTag(fbOpenMatch[0]);

  const bookTitle = String(book.title || '').trim() || labels.noTitle;
  const descMatch = /<((?:[\w.-]+:)?description)(?:\s[^>]*)?>[\s\S]*?<\/\1\s*>/i.exec(cleaned);
  const descriptionXml = descMatch
    ? stripScripts(sanitizeOpfXml(descMatch[0]))
    : `<description><title-info><book-title>${escapeText(bookTitle)}</book-title><lang>${escapeText(book.lang || 'und')}</lang></title-info></description>`;

  let remaining = limit;
  const slicedMainBodies = [];
  for (const b of mainBodies) {
    if (remaining <= 0) break;
    const res = sliceMarkup(b.inner, remaining, { htmlVoidTags: false });
    remaining -= res.chars;
    const inner = sanitizeOpfXml(res.markup);
    if (inner.trim() || res.chars > 0) {
      slicedMainBodies.push({ openTag: b.openTag, closeTag: b.closeTag, inner });
    }
    if (res.truncated || remaining <= 0) break;
  }
  if (!slicedMainBodies.length) return null;

  slicedMainBodies[0].inner = insertFb2SampleSubtitle(slicedMainBodies[0].inner, labels.subtitle);

  const endNotice = `<section id="inpx-sample-end"><empty-line/><p><emphasis>${escapeText(labels.footer)}</emphasis></p></section>`;
  slicedMainBodies[slicedMainBodies.length - 1].inner += '\n' + endNotice;

  const coverFragmentIds = collectMarkupRefs(descriptionXml).fragmentIds;
  const fragmentIds = new Set(coverFragmentIds);
  for (const b of slicedMainBodies) {
    for (const id of collectMarkupRefs(b.inner).fragmentIds) fragmentIds.add(id);
  }

  // Extract ONLY referenced note/comment sections (and transitively collect refs from kept notes).
  const keptNoteBodies = [];
  if (noteBodies.length && fragmentIds.size) {
    const matchedByBody = noteBodies.map(() => []);
    for (let pass = 0; pass < 2; pass++) {
      let addedRef = false;
      for (let i = 0; i < noteBodies.length; i++) {
        const secs = extractSectionsById(noteBodies[i].inner, fragmentIds);
        matchedByBody[i] = secs;
        for (const sec of secs) {
          for (const id of collectMarkupRefs(sec).fragmentIds) {
            if (!fragmentIds.has(id)) {
              fragmentIds.add(id);
              addedRef = true;
            }
          }
        }
      }
      if (!addedRef) break;
    }
    for (let i = 0; i < noteBodies.length; i++) {
      const secs = matchedByBody[i];
      if (!secs.length) continue;
      const bodyContent = secs.map(s => stripScripts(sanitizeOpfXml(s))).join('\n');
      keptNoteBodies.push(`${noteBodies[i].openTag}\n${bodyContent}\n${noteBodies[i].closeTag}`);
    }
  }

  // Filter <binary> elements: keep ONLY referenced ids, prioritizing cover ids first.
  const keptBinaries = [];
  if (fragmentIds.size) {
    const binaryRe = /<((?:[\w.-]+:)?binary)(\b[^>]*)>([\s\S]*?)<\/\1\s*>/gi;
    const coverBins = [];
    const otherBins = [];
    const seenBinIds = new Set();
    for (const m of cleaned.matchAll(binaryRe)) {
      const attrs = m[2] || '';
      const id = attr('<b' + attrs + '>', 'id').trim();
      if (!id || seenBinIds.has(id) || !matchesFragmentId(id, fragmentIds)) continue;
      seenBinIds.add(id);
      const rawBin = sanitizeOpfXml(m[0]);
      if (matchesFragmentId(id, coverFragmentIds)) coverBins.push(rawBin);
      else otherBins.push(rawBin);
    }
    let totalBinBytes = 0;
    for (const rawBin of [...coverBins, ...otherBins]) {
      const bytes = Buffer.byteLength(rawBin, 'utf8');
      if (bytes > MAX_SINGLE_ASSET_BYTES || totalBinBytes + bytes > MAX_TOTAL_ASSET_BYTES) continue;
      totalBinBytes += bytes;
      keptBinaries.push(rawBin);
    }
  }

  const outXml = [
    '<?xml version="1.0" encoding="utf-8"?>',
    fbOpenTag,
    descriptionXml,
    ...slicedMainBodies.map(b => `${b.openTag}\n${b.inner}\n${b.closeTag}`),
    ...keptNoteBodies,
    ...keptBinaries,
    fbCloseTag
  ].join('\n');

  return {
    buffer: Buffer.from(outXml, 'utf8'),
    ext: 'fb2',
    filename: 'sample.fb2',
    contentType: FB2_CONTENT_TYPE
  };
}

// --- Native EPUB slicing ---

function splitHtmlBody(html) {
  const src = String(html || '');
  const tokenRe = /<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->|<(\/)?(?:[\w.-]+:)?body(\b[^>]*?)(\/)?>/gi;
  let openStart = -1;
  let openEnd = -1;
  let closeStart = -1;
  let closeEnd = -1;
  let m;
  while ((m = tokenRe.exec(src)) !== null) {
    if (m[0].startsWith('<!--') || m[0].startsWith('<![CDATA[')) continue;
    const isClosing = Boolean(m[1]);
    const isSelfClosing = Boolean(m[3]);
    if (!isClosing && !isSelfClosing && openStart === -1) {
      openStart = m.index;
      openEnd = m.index + m[0].length;
    } else if (isClosing && openStart !== -1) {
      closeStart = m.index;
      closeEnd = m.index + m[0].length;
      break;
    }
  }
  if (openStart === -1 || closeStart === -1) return null;
  return {
    before: src.slice(0, openStart),
    openTag: src.slice(openStart, openEnd),
    inner: src.slice(openEnd, closeStart),
    closeTag: src.slice(closeStart, closeEnd),
    after: src.slice(closeEnd)
  };
}

function isHtmlAssetPath(resolvedPath, mediaType = '') {
  if (/html/i.test(mediaType)) return true;
  return /\.(?:xhtml|xht|html|htm)$/i.test(resolvedPath || '');
}

function pruneNcxXml(ncxXml, ncxDir, keptChapterPaths) {
  const cleaned = stripCommentsPreserveCdata(ncxXml);
  const navMapRe = /<((?:[\w.-]+:)?navMap)(\b[^>]*)>([\s\S]*?)<\/\1\s*>/i;
  const navMapMatch = navMapRe.exec(cleaned);
  if (!navMapMatch) return null;

  const navMapInner = navMapMatch[3];
  const tokenRe = /<(\/)?((?:[\w.-]+:)?navPoint)(\b[^>]*?)(\/)?>/gi;

  // Build balanced tree of navPoints inside <navMap>
  const root = { children: [], prefix: '', suffix: '' };
  const stack = [root];
  let cursor = 0;
  let m;
  while ((m = tokenRe.exec(navMapInner)) !== null) {
    const top = stack[stack.length - 1];
    const between = navMapInner.slice(cursor, m.index);
    if (between) {
      if (top.children.length === 0) top.prefix += between;
      else top.children[top.children.length - 1].after += between;
    }
    const isClosing = Boolean(m[1]);
    const isSelfClosing = Boolean(m[4]);
    if (!isClosing) {
      const node = {
        openTag: m[0],
        closeTag: isSelfClosing ? '' : `</${m[2]}>`,
        prefix: '',
        children: [],
        after: ''
      };
      top.children.push(node);
      if (!isSelfClosing) stack.push(node);
    } else if (stack.length > 1) {
      const finished = stack.pop();
      finished.closeTag = m[0];
    }
    cursor = m.index + m[0].length;
  }
  const tail = navMapInner.slice(cursor);
  if (tail) {
    const top = stack[stack.length - 1];
    if (top.children.length === 0) top.prefix += tail;
    else top.children[top.children.length - 1].after += tail;
  }

  function extractContentSrc(fragment) {
    const cMatch = /<(?:[\w.-]+:)?content\b[^>]*>/i.exec(fragment);
    return cMatch ? attr(cMatch[0], 'src') : '';
  }

  function replaceContentSrc(fragment, newSrc) {
    return fragment.replace(
      /(<(?:[\w.-]+:)?content\b[^>]*\bsrc\s*=\s*)(["'])[^"']*\2/i,
      (_, prefix) => `${prefix}"${escapeAttr(newSrc)}"`
    );
  }

  function pruneNode(node) {
    const keptChildren = [];
    for (const child of node.children) {
      const pruned = pruneNode(child);
      if (pruned) keptChildren.push(pruned);
    }
    const rawSrc = extractContentSrc(node.prefix);
    const resolved = rawSrc ? resolveRelativePath(ncxDir, rawSrc) : null;
    const ownKept = Boolean(resolved && keptChapterPaths.has(resolved.toLowerCase()));
    if (ownKept) {
      return { ...node, children: keptChildren, effectiveSrc: rawSrc };
    }
    if (keptChildren.length > 0) {
      const fallbackSrc = keptChildren[0].effectiveSrc || '';
      const updatedPrefix = fallbackSrc ? replaceContentSrc(node.prefix, fallbackSrc) : node.prefix;
      return { ...node, prefix: updatedPrefix, children: keptChildren, effectiveSrc: fallbackSrc };
    }
    return null;
  }

  function serializeNode(node) {
    return `${node.openTag}${node.prefix}${node.children.map(serializeNode).join('')}${node.closeTag}`;
  }

  const keptTop = [];
  for (const child of root.children) {
    const pruned = pruneNode(child);
    if (pruned) keptTop.push(pruned);
  }
  if (!keptTop.length) return null;

  let out = cleaned.replace(
    navMapRe,
    (_, tagName, attrs) => `<${tagName}${attrs}>\n${keptTop.map(serializeNode).join('\n')}\n</${tagName}>`
  );
  // Drop <pageList> and <navList> so no dropped chapter paths or page titles leak.
  out = out
    .replace(/<((?:[\w.-]+:)?(?:pageList|navList))(?:\s[^>]*)?>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/(<\?xml\b[^>]*\bencoding\s*=\s*)(["'])[^"']*\2/gi, '$1"utf-8"');
  return sanitizeOpfXml(out);
}

function pruneListElement(listHtml, navDir, keptChapterPaths) {
  const openMatch = /^<((?:[\w.-]+:)?(?:ol|ul))(\b[^>]*)>/i.exec(listHtml);
  const closeMatch = /<\/(?:[\w.-]+:)?(?:ol|ul)\s*>$/i.exec(listHtml);
  if (!openMatch || !closeMatch) return '';
  const openTag = openMatch[0];
  const closeTag = closeMatch[0];
  const inner = listHtml.slice(openTag.length, listHtml.length - closeTag.length);

  // Extract top-level <li>...</li> elements inside this list
  const tokenRe = /<(\/)?((?:[\w.-]+:)?li)(\b[^>]*?)(\/)?>/gi;
  const items = [];
  let depth = 0;
  let itemStart = -1;
  let m;
  while ((m = tokenRe.exec(inner)) !== null) {
    const isClosing = Boolean(m[1]);
    const isSelfClosing = Boolean(m[4]);
    if (!isClosing) {
      if (isSelfClosing) continue;
      if (depth === 0) itemStart = m.index;
      depth++;
    } else if (depth > 0) {
      depth--;
      if (depth === 0 && itemStart !== -1) {
        items.push(inner.slice(itemStart, m.index + m[0].length));
        itemStart = -1;
      }
    }
  }

  const keptItems = [];
  for (const liHtml of items) {
    const pruned = pruneLiElement(liHtml, navDir, keptChapterPaths);
    if (pruned) keptItems.push(pruned);
  }
  if (!keptItems.length) return '';
  return `${openTag}\n${keptItems.join('\n')}\n${closeTag}`;
}

function pruneLiElement(liHtml, navDir, keptChapterPaths) {
  const openMatch = /^<((?:[\w.-]+:)?li)(\b[^>]*)>/i.exec(liHtml);
  const closeMatch = /<\/(?:[\w.-]+:)?li\s*>$/i.exec(liHtml);
  if (!openMatch || !closeMatch) return null;
  const openTag = openMatch[0];
  const closeTag = closeMatch[0];
  const inner = liHtml.slice(openTag.length, liHtml.length - closeTag.length);

  // Split inner into non-list header part + balanced direct child <ol>/<ul> blocks
  const listTokenRe = /<(\/)?((?:[\w.-]+:)?(?:ol|ul))(\b[^>]*?)(\/)?>/gi;
  let depth = 0;
  let listStart = -1;
  let cursor = 0;
  const headParts = [];
  const childLists = [];
  let m;
  while ((m = listTokenRe.exec(inner)) !== null) {
    const isClosing = Boolean(m[1]);
    const isSelfClosing = Boolean(m[4]);
    if (!isClosing) {
      if (isSelfClosing) continue;
      if (depth === 0) {
        headParts.push(inner.slice(cursor, m.index));
        listStart = m.index;
      }
      depth++;
    } else if (depth > 0) {
      depth--;
      if (depth === 0 && listStart !== -1) {
        childLists.push(inner.slice(listStart, m.index + m[0].length));
        cursor = m.index + m[0].length;
        listStart = -1;
      }
    }
  }
  headParts.push(inner.slice(cursor));
  const headHtml = headParts.join('');

  const prunedLists = childLists
    .map(l => pruneListElement(l, navDir, keptChapterPaths))
    .filter(Boolean);

  const anchorRe = /<((?:[\w.-]+:)?a)(\b[^>]*)>([\s\S]*?)<\/\1\s*>/i;
  const anchorMatch = anchorRe.exec(headHtml);
  let ownKept = false;
  if (anchorMatch) {
    const href = attr(`<a${anchorMatch[2]}>`, 'href');
    const resolved = href ? resolveRelativePath(navDir, href) : null;
    ownKept = Boolean(resolved && keptChapterPaths.has(resolved.toLowerCase()));
  }

  if (ownKept) {
    return `${openTag}${headHtml}${prunedLists.join('\n')}${closeTag}`;
  }
  if (prunedLists.length > 0) {
    // Convert dropped parent link into a <span> label (valid EPUB3 nav) while preserving kept children.
    const safeHead = anchorMatch
      ? headHtml.replace(anchorRe, '<span>$3</span>')
      : headHtml;
    return `${openTag}${safeHead}\n${prunedLists.join('\n')}${closeTag}`;
  }
  return null;
}

function pruneEpub3NavHtml(navHtml, navDir, keptChapterPaths) {
  const cleaned = rewriteHeadCharsetToUtf8(stripScripts(stripCommentsPreserveCdata(navHtml)));
  const navRe = /<((?:[\w.-]+:)?nav)(\b[^>]*)>([\s\S]*?)<\/\1\s*>/gi;
  const out = cleaned.replace(navRe, (whole, tagName, attrs, inner) => {
    // Replace top-level <ol>/<ul> inside <nav>
    const listTokenRe = /<(\/)?((?:[\w.-]+:)?(?:ol|ul))(\b[^>]*?)(\/)?>/gi;
    let depth = 0;
    let listStart = -1;
    let cursor = 0;
    let result = '';
    let hasKeptList = false;
    let m;
    while ((m = listTokenRe.exec(inner)) !== null) {
      const isClosing = Boolean(m[1]);
      const isSelfClosing = Boolean(m[4]);
      if (!isClosing) {
        if (isSelfClosing) continue;
        if (depth === 0) {
          result += inner.slice(cursor, m.index);
          listStart = m.index;
        }
        depth++;
      } else if (depth > 0) {
        depth--;
        if (depth === 0 && listStart !== -1) {
          const pruned = pruneListElement(inner.slice(listStart, m.index + m[0].length), navDir, keptChapterPaths);
          if (pruned) {
            result += pruned;
            hasKeptList = true;
          }
          cursor = m.index + m[0].length;
          listStart = -1;
        }
      }
    }
    result += inner.slice(cursor);
    const navType = attr(`<n${attrs}>`, 'epub:type').toLowerCase();
    if (!hasKeptList) {
      if (/\btoc\b/.test(navType)) return `<${tagName}${attrs}><ol></ol></${tagName}>`;
      return '';
    }
    return `<${tagName}${attrs}>${result}</${tagName}>`;
  });
  return sanitizeOpfXml(out);
}

function rewriteOpf(opfXml, opfDir, keptItemIds, keptItemrefTags, keptChapterPaths, keptNcxId) {
  let out = stripCommentsPreserveCdata(opfXml);
  if (/<\?xml\b/i.test(out)) {
    out = out.replace(/(<\?xml\b[^>]*\bencoding\s*=\s*)(["'])[^"']*\2/gi, '$1"utf-8"');
  } else {
    out = '<?xml version="1.0" encoding="utf-8"?>\n' + out;
  }

  out = out.replace(/<((?:[\w.-]+:)?manifest)(\b[^>]*)>([\s\S]*?)<\/\1\s*>/i, (_, tagName, attrs, inner) => {
    const keptItems = [];
    for (const [itemTag] of inner.matchAll(/<(?:[\w.-]+:)?item\b[^>]*>/gi)) {
      const id = attr(itemTag, 'id');
      if (id && keptItemIds.has(id)) keptItems.push(ensureSelfClosingTag(itemTag));
    }
    return `<${tagName}${attrs}>\n${keptItems.join('\n')}\n</${tagName}>`;
  });

  out = out.replace(/<((?:[\w.-]+:)?spine)(\b[^>]*)>[\s\S]*?<\/\1\s*>/i, (_, tagName, attrs) => {
    let spineAttrs = attrs;
    const tocId = attr('<s' + attrs + '>', 'toc');
    if (tocId && tocId !== keptNcxId) {
      spineAttrs = spineAttrs.replace(/\s+toc\s*=\s*(["'])[\s\S]*?\1/i, '');
    }
    return `<${tagName}${spineAttrs}>\n${keptItemrefTags.map(ensureSelfClosingTag).join('\n')}\n</${tagName}>`;
  });

  out = out.replace(/<((?:[\w.-]+:)?guide)(\b[^>]*)>([\s\S]*?)<\/\1\s*>/i, (_, tagName, attrs, inner) => {
    const keptRefs = [];
    for (const [refTag] of inner.matchAll(/<(?:[\w.-]+:)?reference\b[^>]*>/gi)) {
      const resolved = resolveRelativePath(opfDir, attr(refTag, 'href'));
      if (resolved && keptChapterPaths.has(resolved.toLowerCase())) {
        keptRefs.push(ensureSelfClosingTag(refTag));
      }
    }
    if (!keptRefs.length) return '';
    return `<${tagName}${attrs}>\n${keptRefs.join('\n')}\n</${tagName}>`;
  });

  return sanitizeOpfXml(out);
}

function buildEpubZip(entries) {
  return new Promise((resolve, reject) => {
    const archive = new ZipArchive({ zlib: { level: 6 } });
    const chunks = [];
    archive.on('data', (chunk) => chunks.push(chunk));
    archive.on('end', () => resolve(Buffer.concat(chunks)));
    archive.on('error', reject);
    // Entry #1 MUST be uncompressed `mimetype` per the EPUB OCF specification.
    archive.append(Buffer.from('application/epub+zip', 'ascii'), { name: 'mimetype', store: true });
    const seen = new Set(['mimetype']);
    for (const { name, data } of entries) {
      const norm = normalizeZipPath(name);
      if (!norm || seen.has(norm.toLowerCase())) continue;
      seen.add(norm.toLowerCase());
      archive.append(Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8'), { name: norm });
    }
    archive.finalize().catch(reject);
  });
}

async function sliceEpubArchive(readRawEntry, labels) {
  const containerBytes = await readRawEntry('META-INF/container.xml', 128 * 1024);
  if (!containerBytes) return null;
  const container = stripCommentsPreserveCdata(decodeMarkupBuffer(containerBytes));
  const opfPath = normalizeZipPath(attr(/<(?:[\w.-]+:)?rootfile\b[^>]*>/i.exec(container)?.[0] || '', 'full-path'));
  if (!opfPath) return null;

  const opfBytes = await readRawEntry(opfPath, 2 * 1024 * 1024);
  if (!opfBytes) return null;
  const opfRaw = decodeMarkupBuffer(opfBytes);
  const opfClean = stripCommentsPreserveCdata(opfRaw);
  const opfDir = path.posix.dirname(opfPath);

  const manifestById = new Map();
  const manifestByPath = new Map();
  let ncxItem = null;
  let navItem = null;
  const coverPaths = [];

  for (const [tag] of opfClean.matchAll(/<(?:[\w.-]+:)?item\b[^>]*>/gi)) {
    const id = attr(tag, 'id');
    const href = attr(tag, 'href');
    const mediaType = attr(tag, 'media-type');
    const properties = attr(tag, 'properties');
    const resolvedPath = resolveRelativePath(opfDir, href);
    if (!id || !resolvedPath) continue;
    const item = { id, href, resolvedPath, mediaType, properties, rawTag: tag };
    manifestById.set(id, item);
    const key = resolvedPath.toLowerCase();
    if (!manifestByPath.has(key)) manifestByPath.set(key, item);
    if (!ncxItem && /application\/x-dtbncx\+xml/i.test(mediaType)) ncxItem = item;
    if (!navItem && /\bnav\b/i.test(properties)) navItem = item;
    if (/\bcover-image\b/i.test(properties) && !isHtmlAssetPath(resolvedPath, mediaType)) {
      coverPaths.push(resolvedPath);
    }
  }

  // Check <meta name="cover" content="..."/> in OPF metadata
  for (const [metaTag] of opfClean.matchAll(/<(?:[\w.-]+:)?meta\b[^>]*>/gi)) {
    if (attr(metaTag, 'name').trim().toLowerCase() !== 'cover') continue;
    const content = attr(metaTag, 'content').trim();
    if (!content) continue;
    const byId = manifestById.get(content);
    if (byId && !isHtmlAssetPath(byId.resolvedPath, byId.mediaType)) {
      coverPaths.push(byId.resolvedPath);
    } else {
      const resolved = resolveRelativePath(opfDir, content);
      if (resolved && !isHtmlAssetPath(resolved)) coverPaths.push(resolved);
    }
  }

  const spineTagMatch = /<(?:[\w.-]+:)?spine\b[^>]*>/i.exec(opfClean);
  const spineTocId = spineTagMatch ? attr(spineTagMatch[0], 'toc') : '';
  if (spineTocId && manifestById.has(spineTocId)) {
    ncxItem = manifestById.get(spineTocId);
  }

  // Pass 1: walk <spine> in reading order, count chars up to COUNT_LIMIT,
  // and cache chapters that start before MAX_SAMPLE so Pass 2 does not re-read them.
  let textBudget = MAX_TEXT_BYTES;
  let totalChars = 0;
  const seenSpinePaths = new Set();
  const cachedChapters = [];

  for (const [itemrefTag] of opfClean.matchAll(/<(?:[\w.-]+:)?itemref\b[^>]*>/gi)) {
    if (totalChars >= COUNT_LIMIT || textBudget <= 0) break;
    if (attr(itemrefTag, 'linear').toLowerCase() === 'no') continue;
    const idref = attr(itemrefTag, 'idref');
    const item = manifestById.get(idref);
    if (!item || !/html/i.test(item.mediaType) || /\bnav\b/i.test(item.properties)) continue;
    const lowerPath = item.resolvedPath.toLowerCase();
    if (seenSpinePaths.has(lowerPath)) continue;
    if (seenSpinePaths.size >= MAX_EPUB_SPINE_ITEMS) break;
    seenSpinePaths.add(lowerPath);

    const cap = Math.min(MAX_EPUB_CHAPTER_BYTES, textBudget);
    const bytes = await readRawEntry(item.resolvedPath, cap);
    if (!bytes) continue;
    textBudget -= bytes.length;

    const html = decodeMarkupBuffer(bytes);
    const bodySplit = splitHtmlBody(html);
    if (!bodySplit) continue;

    const startChars = totalChars;
    const chars = countMarkupChars(bodySplit.inner, { maxCount: COUNT_LIMIT - totalChars });
    totalChars += chars;

    if (startChars < MAX_SAMPLE) {
      cachedChapters.push({ itemrefTag, item, bodySplit, chars });
    }
  }

  const limit = Math.min(MAX_SAMPLE, Math.floor(totalChars * SAMPLE_PERCENT / 100));
  if (!limit) return null;

  // Pass 2: slice kept spine chapters up to `limit`
  let used = 0;
  const keptChapters = [];
  for (const ch of cachedChapters) {
    if (used >= limit) break;
    if (ch.chars === 0) {
      const cleaned = sliceMarkup(ch.bodySplit.inner, Infinity, { htmlVoidTags: true, selfCloseVoidTags: true });
      keptChapters.push({ ...ch, slicedBody: cleaned.markup });
      continue;
    }
    if (used + ch.chars <= limit) {
      const cleaned = sliceMarkup(ch.bodySplit.inner, Infinity, { htmlVoidTags: true, selfCloseVoidTags: true });
      used += ch.chars;
      keptChapters.push({ ...ch, slicedBody: cleaned.markup });
    } else {
      const remaining = limit - used;
      const sliced = sliceMarkup(ch.bodySplit.inner, remaining, { htmlVoidTags: true, selfCloseVoidTags: true });
      used += sliced.chars;
      keptChapters.push({ ...ch, slicedBody: sliced.markup });
      break;
    }
  }
  if (!keptChapters.length) return null;

  const subtitleChapter = keptChapters.find(ch => ch.chars > 0) || keptChapters[0];
  subtitleChapter.slicedBody = insertEpubSampleSubtitle(subtitleChapter.slicedBody, labels.subtitle);

  const endNoticeHtml = `<p class="inpx-sample-end" style="margin-top:2em;text-align:center;font-style:italic;opacity:0.85">${escapeText(labels.footer)}</p>`;
  keptChapters[keptChapters.length - 1].slicedBody += '\n' + endNoticeHtml;

  const keptChapterPaths = new Set();
  const keptItemIds = new Set();
  const keptItemrefTags = [];
  const chapterOutputs = [];
  const assetQueue = [];

  for (const ch of keptChapters) {
    const safeBefore = rewriteHeadCharsetToUtf8(stripScripts(ch.bodySplit.before));
    const safeAfter = stripScripts(ch.bodySplit.after);
    const fullXhtml = sanitizeOpfXml(
      `${safeBefore}${ch.bodySplit.openTag}${ch.slicedBody}${ch.bodySplit.closeTag}${safeAfter}`
    );
    keptChapterPaths.add(ch.item.resolvedPath.toLowerCase());
    keptItemIds.add(ch.item.id);
    keptItemrefTags.push(ch.itemrefTag);
    chapterOutputs.push({ name: ch.item.resolvedPath, data: fullXhtml });

    const chapterDir = path.posix.dirname(ch.item.resolvedPath);
    const { assetRefs } = collectMarkupRefs(fullXhtml);
    for (const ref of assetRefs) {
      const resolved = resolveRelativePath(chapterDir, ref);
      if (resolved) assetQueue.push(resolved);
    }
  }

  // Collect cover + referenced CSS/font/image assets (zero dropped-chapter assets)
  const visitedAssets = new Set();
  const includedAssets = new Map();
  let totalAssetBytes = 0;

  // Prioritize cover image(s) before inline chapter assets
  const queue = [...coverPaths, ...assetQueue];
  while (queue.length > 0) {
    const candidate = queue.shift();
    const key = candidate.toLowerCase();
    if (visitedAssets.has(key) || keptChapterPaths.has(key)) continue;
    visitedAssets.add(key);

    const manifestItem = manifestByPath.get(key);
    const mediaType = manifestItem?.mediaType || '';
    if (isHtmlAssetPath(candidate, mediaType)) continue;
    if (ncxItem && key === ncxItem.resolvedPath.toLowerCase()) continue;
    if (navItem && key === navItem.resolvedPath.toLowerCase()) continue;

    const remainingAssetBudget = MAX_TOTAL_ASSET_BYTES - totalAssetBytes;
    if (remainingAssetBudget <= 0) continue;
    const cap = Math.min(MAX_SINGLE_ASSET_BYTES, remainingAssetBudget);
    const targetPath = manifestItem ? manifestItem.resolvedPath : candidate;
    const bytes = await readRawEntry(targetPath, cap);
    if (!bytes || bytes.length > cap) continue;

    totalAssetBytes += bytes.length;
    includedAssets.set(targetPath, bytes);
    if (manifestItem) keptItemIds.add(manifestItem.id);

    if (/text\/css/i.test(mediaType) || /\.css$/i.test(targetPath)) {
      const cssText = decodeMarkupBuffer(bytes);
      const cssDir = path.posix.dirname(targetPath);
      for (const ref of collectCssRefs(cssText)) {
        const resolved = resolveRelativePath(cssDir, ref);
        if (resolved && !visitedAssets.has(resolved.toLowerCase())) {
          queue.push(resolved);
        }
      }
    }
  }

  // Prune NCX and EPUB3 Nav TOCs
  const extraEntries = [];
  let keptNcxId = '';
  if (ncxItem) {
    const ncxBytes = await readRawEntry(ncxItem.resolvedPath, 2 * 1024 * 1024);
    if (ncxBytes) {
      const prunedNcx = pruneNcxXml(decodeMarkupBuffer(ncxBytes), path.posix.dirname(ncxItem.resolvedPath), keptChapterPaths);
      if (prunedNcx) {
        keptItemIds.add(ncxItem.id);
        keptNcxId = ncxItem.id;
        extraEntries.push({ name: ncxItem.resolvedPath, data: prunedNcx });
      }
    }
  }

  if (navItem && !keptChapterPaths.has(navItem.resolvedPath.toLowerCase())) {
    const navBytes = await readRawEntry(navItem.resolvedPath, 2 * 1024 * 1024);
    if (navBytes) {
      const prunedNav = pruneEpub3NavHtml(decodeMarkupBuffer(navBytes), path.posix.dirname(navItem.resolvedPath), keptChapterPaths);
      keptItemIds.add(navItem.id);
      extraEntries.push({ name: navItem.resolvedPath, data: prunedNav });
    }
  }

  const containerOut = `<?xml version="1.0" encoding="utf-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="${escapeAttr(opfPath)}" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`;

  const opfOut = rewriteOpf(opfRaw, opfDir, keptItemIds, keptItemrefTags, keptChapterPaths, keptNcxId);

  const zipEntries = [
    { name: 'META-INF/container.xml', data: containerOut },
    { name: opfPath, data: opfOut },
    ...extraEntries,
    ...chapterOutputs,
    ...[...includedAssets.entries()].map(([name, data]) => ({ name, data }))
  ];

  const epubBuf = await buildEpubZip(zipEntries);
  return {
    buffer: epubBuf,
    ext: 'epub',
    filename: 'sample.epub',
    contentType: EPUB_CONTENT_TYPE
  };
}

async function readEpubSevenZipSample(buffer, labels) {
  const tmpDir = await fs.promises.mkdtemp(path.join(tempDirPath(), 'job-'));
  const tmpPath = path.join(tmpDir, 'book.7z');
  try {
    await fs.promises.writeFile(tmpPath, buffer);
    const listed = await listSevenZipEntries(tmpPath, config.sevenZipPath);
    const exact = new Map();
    const lower = new Map();
    for (const entry of listed || []) {
      const rawPath = String(entry?.path || '');
      if (!rawPath || rawPath.endsWith('/') || rawPath.endsWith('\\')) continue;
      const norm = normalizeZipPath(rawPath);
      if (!norm || isJunkZipPath(norm)) continue;
      if (!exact.has(norm)) exact.set(norm, entry);
      const key = norm.toLowerCase();
      if (!lower.has(key)) lower.set(key, entry);
    }
    const findEntry = (p) => {
      const norm = normalizeZipPath(p);
      return exact.get(norm) || lower.get(norm.toLowerCase()) || null;
    };
    let containerEntry = findEntry('META-INF/container.xml');
    if (!containerEntry) {
      containerEntry = [...exact.values()].find(e => normalizeZipPath(e.path).toLowerCase().endsWith('/meta-inf/container.xml'));
    }
    if (!containerEntry) return null;
    const containerNorm = normalizeZipPath(containerEntry.path);
    const rootPrefix = containerNorm.slice(0, containerNorm.length - 'META-INF/container.xml'.length);
    const resolveInRoot = (relPath) => rootPrefix ? path.posix.join(rootPrefix, normalizeZipPath(relPath)) : normalizeZipPath(relPath);

    async function readRawEntry(relPath, maxBytes) {
      const entry = findEntry(resolveInRoot(relPath));
      if (!entry) return null;
      if (maxBytes <= 0 || (Number(entry.uncompressedSize) || 0) > maxBytes) return null;
      try {
        const data = await readSevenZipEntry(tmpPath, entry.path, config.sevenZipPath);
        if (!data || data.length > maxBytes) return null;
        return data;
      } catch (err) {
        if (isServerBusyError(err)) throw err;
        return null;
      }
    }
    return await sliceEpubArchive(readRawEntry, labels);
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function readEpubZipSample(buffer, labels, depth = 0) {
  const directory = await openZipBuffer(buffer);
  const lookup = buildZipLookup(directory);

  let containerEntry = lookup.get('META-INF/container.xml');
  if (!containerEntry && depth === 0) {
    const innerEpub = lookup.entries().find(e => normalizeZipPath(e.path).toLowerCase().endsWith('.epub'));
    if (innerEpub) {
      let innerBuf;
      try {
        innerBuf = await readZipEntryFromBuffer(buffer, innerEpub.path, { maxBytes: MAX_EPUB_ARCHIVE_BYTES });
      } catch (err) {
        if (err?.code === ARCHIVE_ENTRY_TOO_LARGE) return null;
        throw err;
      }
      if (isZipBuffer(innerBuf)) return readEpubZipSample(innerBuf, labels, 1);
      if (isSevenZipBuffer(innerBuf)) return readEpubSevenZipSample(innerBuf, labels);
      return null;
    }
  }
  if (!containerEntry) {
    containerEntry = lookup.entries().find(e => normalizeZipPath(e.path).toLowerCase().endsWith('/meta-inf/container.xml'));
  }
  if (!containerEntry) return null;

  const containerNorm = normalizeZipPath(containerEntry.path);
  const rootPrefix = containerNorm.slice(0, containerNorm.length - 'META-INF/container.xml'.length);
  const resolveInRoot = (relPath) => rootPrefix ? path.posix.join(rootPrefix, normalizeZipPath(relPath)) : normalizeZipPath(relPath);

  async function readRawEntry(relPath, maxBytes) {
    const entry = lookup.get(resolveInRoot(relPath));
    if (!entry || maxBytes <= 0) return null;
    try {
      return await readZipEntryBuffer(entry, { maxBytes });
    } catch {
      return null;
    }
  }

  return await sliceEpubArchive(readRawEntry, labels);
}

// --- TXT reading ---

async function readTxtForSample(buffer) {
  let txtBuf = buffer;
  if (isZipBuffer(buffer)) {
    const directory = await openZipBuffer(buffer);
    const lookup = buildZipLookup(directory);
    const txtEntry = lookup.entries().find(e => normalizeZipPath(e.path).toLowerCase().endsWith('.txt'));
    if (!txtEntry) return null;
    try {
      txtBuf = await readZipEntryFromBuffer(buffer, txtEntry.path, { maxBytes: MAX_TEXT_BYTES });
    } catch (err) {
      if (err?.code === ARCHIVE_ENTRY_TOO_LARGE) return null;
      throw err;
    }
  }
  if (!txtBuf || txtBuf.length > MAX_TEXT_BYTES) return null;
  return decodeTxtBuffer(txtBuf);
}

async function makeBookSample(book, labels) {
  const format = sampleFormat(book.ext);
  if (!format) return null;
  const maxRawBytes = format === 'epub' ? MAX_EPUB_ARCHIVE_BYTES : MAX_TEXT_BYTES;
  if (Number(book.size) > maxRawBytes) return null;

  const buffer = await readBookBuffer(book);
  if (!buffer?.length || buffer.length > maxRawBytes) return null;

  if (format === 'fb2') {
    const xml = await readFb2XmlForSample(buffer);
    if (!xml) return null;
    return sliceNativeFb2(xml, book, labels);
  }
  if (format === 'epub') {
    if (isZipBuffer(buffer)) return readEpubZipSample(buffer, labels);
    if (isSevenZipBuffer(buffer)) return readEpubSevenZipSample(buffer, labels);
    return null;
  }
  const text = await readTxtForSample(buffer);
  if (text == null) return null;
  return buildPlainFb2Sample(book, labels, text);
}

export function readBookSample(book) {
  // Capture localized labels in the caller's AsyncLocalStorage context before queuing.
  const labels = {
    noTitle: t('opds.noTitle'),
    subtitle: t('book.sampleSubtitle'),
    footer: t('book.sampleEnd')
  };
  return sampleLimiter.run(() => makeBookSample(book, labels));
}
