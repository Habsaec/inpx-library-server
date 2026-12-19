/**
 * Определение реального формата книги по сигнатурам первых байт.
 *
 * `detectFormatFromBuffer(buf, fallbackExt)` — синхронный и не требует зависимостей:
 * для ZIP он читает центральный каталог (если буфер — целый архив) либо локальные
 * заголовки в переданном фрагменте. `detectFormatFromFile(path, fallbackExt)`
 * читает только первые 4 КБ, а для ZIP — центральный каталог через unzipper,
 * поэтому гигантские архивы не загружаются в память.
 *
 * Возвращаемые значения — нормализованные расширения в нижнем регистре:
 * pdf, djvu, epub, fb3, docx, odt, fbz (FB2.ZIP), cbz, zip, 7z, rar, gzip,
 * zstd, mobi, azw3, rtf, fb2; при неузнанной сигнатуре — fallbackExt.
 */
import fs from 'node:fs';
import zlib from 'node:zlib';
import unzipper from 'unzipper';

const PDF_MAGIC = Buffer.from('%PDF-', 'latin1');
const DJVU_AT_FORM = Buffer.from('AT&TFORM', 'latin1');
const DJVU_FORM = Buffer.from('FORM', 'latin1');
const DJVU_DJVU = Buffer.from('DJVU', 'latin1');
const DJVU_DJVM = Buffer.from('DJVM', 'latin1');
const ZIP_LOCAL = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const ZIP_EMPTY = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
const ZIP_CENTRAL = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
const ZIP_EOCD = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
const SEVEN_Z_MAGIC = Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]);
const RAR_MAGIC = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07]);
const GZIP_MAGIC = Buffer.from([0x1f, 0x8b]);
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const MOBI_MAGIC = Buffer.from('BOOKMOBI', 'latin1');
const RTF_MAGIC = Buffer.from('{\\rtf', 'latin1');
const EPUB_MIME = 'application/epub+zip';
const ODT_MIME = 'application/vnd.oasis.opendocument.text';
const IMAGE_EXT_RE = /\.(?:jpe?g|png|gif|webp|bmp|avif)$/i;
const AUXILIARY_ZIP_RE = /\.(?:opf|fbd|txt)$/i;

export function normalizeFormatExt(ext) {
  let value = String(ext ?? '').trim().toLowerCase();
  value = value.replace(/^\.+/, '');
  if (value === 'fb2.zip') value = 'fbz';
  return value;
}

function startsWith(buf, magic, offset = 0) {
  if (!buf || buf.length < offset + magic.length) return false;
  for (let i = 0; i < magic.length; i += 1) {
    if (buf[offset + i] !== magic[i]) return false;
  }
  return true;
}

function isDjvu(buf) {
  if (startsWith(buf, DJVU_AT_FORM) && buf.length >= 12) {
    if ((buf.length >= 16 && (startsWith(buf, DJVU_DJVU, 12) || startsWith(buf, DJVU_DJVM, 12)))
        || startsWith(buf, DJVU_DJVU, 8) || startsWith(buf, DJVU_DJVM, 8)) return true;
  }
  if (startsWith(buf, DJVU_FORM) && buf.length >= 12) {
    return startsWith(buf, DJVU_DJVU, 8) || startsWith(buf, DJVU_DJVM, 8);
  }
  return false;
}

/**
 * UTF-8 (с BOM), UTF-16 или Windows-1251: XML-пролог и `<FictionBook` состоят из
 * ASCII, а вот русский текст в windows-1251 нельзя декодировать как UTF-8.
 */
function decodeFb2Head(head) {
  if (head.length >= 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) {
    return head.subarray(3).toString('utf8');
  }
  if (head.length >= 2 && head[0] === 0xff && head[1] === 0xfe) {
    try { return new TextDecoder('utf-16le').decode(head.subarray(2)); } catch { /* ignore */ }
  }
  if (head.length >= 2 && head[0] === 0xfe && head[1] === 0xff) {
    try { return new TextDecoder('utf-16be').decode(head.subarray(2)); } catch { /* ignore */ }
  }
  const utf8 = head.toString('utf8');
  if (!utf8.includes('\uFFFD')) return utf8;
  try { return new TextDecoder('windows-1251').decode(head); } catch { return utf8; }
}

function looksLikeFb2(buf) {
  const head = buf.subarray(0, 4096);
  const decoded = decodeFb2Head(head);
  return /<(?:\w+:)?FictionBook\b/i.test(decoded);
}

function detectZipMimetypeFromBuffer(buf, entry, localEntries) {
  if (!entry) return '';
  // Центральный каталог даёт точное смещение и размеры; локальные заголовки — запасной путь.
  let dataOffset = entry.localOffset ?? entry.dataOffset;
  let method = entry.method;
  let compressedSize = entry.compressedSize;
  let uncompressedSize = entry.uncompressedSize;
  if (entry.localOffset !== undefined) {
    if (entry.localOffset + 30 > buf.length || !startsWith(buf, ZIP_LOCAL, entry.localOffset)) return '';
    const nameLen = buf.readUInt16LE(entry.localOffset + 26);
    const extraLen = buf.readUInt16LE(entry.localOffset + 28);
    dataOffset = entry.localOffset + 30 + nameLen + extraLen;
    if (dataOffset > buf.length) return '';
    if (!compressedSize) compressedSize = Math.max(0, buf.length - dataOffset);
    if (!uncompressedSize) uncompressedSize = Math.min(4096, buf.length - dataOffset);
  }
  if (!Number.isFinite(dataOffset) || dataOffset < 0) return '';
  const limit = 4096;
  try {
    if (method === 0) {
      const size = Math.min(Number(uncompressedSize) || limit, limit);
      return buf.subarray(dataOffset, Math.min(buf.length, dataOffset + size)).toString('utf8').trim();
    }
    if (method === 8) {
      const compressed = buf.subarray(dataOffset, Math.min(buf.length, dataOffset + Math.max(1, Math.min(compressedSize || limit, 64 * 1024))));
      const raw = zlib.inflateRawSync(compressed, { maxOutputLength: limit });
      return raw.subarray(0, limit).toString('utf8').trim();
    }
  } catch { /* повреждённый/неполный фрагмент */ }
  return '';
}

/** Разбор ZIP-буфера: центральный каталог, иначе последовательность локальных заголовков. */
function inspectZipBuffer(buf) {
  const entries = [];
  // 1. Центральный каталог (полный ZIP в памяти).
  const eocdAt = buf.lastIndexOf(ZIP_EOCD);
  if (eocdAt >= 0 && eocdAt + 22 <= buf.length) {
    try {
      const total = buf.readUInt16LE(eocdAt + 10);
      const cdSize = buf.readUInt32LE(eocdAt + 12);
      const cdOffset = buf.readUInt32LE(eocdAt + 16);
      if (cdOffset + cdSize <= buf.length && total > 0) {
        let pos = cdOffset;
        for (let i = 0; i < Math.min(total, 10000) && pos + 46 <= buf.length; i += 1) {
          if (!startsWith(buf, ZIP_CENTRAL, pos)) break;
          const flags = buf.readUInt16LE(pos + 8);
          const method = buf.readUInt16LE(pos + 10);
          const compressedSize = buf.readUInt32LE(pos + 20);
          const uncompressedSize = buf.readUInt32LE(pos + 24);
          const nameLen = buf.readUInt16LE(pos + 28);
          const extraLen = buf.readUInt16LE(pos + 30);
          const commentLen = buf.readUInt16LE(pos + 32);
          const localOffset = buf.readUInt32LE(pos + 42);
          if (pos + 46 + nameLen > buf.length) break;
          const nameBytes = buf.subarray(pos + 46, pos + 46 + nameLen);
          const name = flags & 0x800 ? nameBytes.toString('utf8') : nameBytes.toString('utf8');
          entries.push({ name, method, compressedSize, uncompressedSize, localOffset });
          pos += 46 + nameLen + extraLen + commentLen;
        }
      }
    } catch { entries.length = 0; }
  }
  if (entries.length) {
    const mimeEntry = entries.find((e) => normalizeZipName(e.name).toLowerCase() === 'mimetype');
    return { entries, mimetype: detectZipMimetypeFromBuffer(buf, mimeEntry, entries) };
  }
  // 2. Неполный фрагмент: сканируем локальные заголовки.
  let pos = buf.indexOf(ZIP_LOCAL);
  while (pos >= 0 && pos + 30 <= buf.length && entries.length < 10000) {
    try {
      const flags = buf.readUInt16LE(pos + 6);
      const method = buf.readUInt16LE(pos + 8);
      let compressedSize = buf.readUInt32LE(pos + 18);
      let uncompressedSize = buf.readUInt32LE(pos + 22);
      const nameLen = buf.readUInt16LE(pos + 26);
      const extraLen = buf.readUInt16LE(pos + 28);
      const dataOffset = pos + 30 + nameLen + extraLen;
      if (nameLen > 0 && dataOffset <= buf.length) {
        const name = buf.subarray(pos + 30, pos + 30 + nameLen).toString('utf8');
        if (!name.includes('\u0000') && !name.includes('\uFFFD')) {
          if ((flags & 0x08) || !compressedSize) {
            const next = buf.indexOf(ZIP_LOCAL, Math.max(dataOffset, pos + 30 + nameLen));
            const central = buf.indexOf(ZIP_CENTRAL, dataOffset);
            const end = next >= 0 && (central < 0 || next < central) ? next : central;
            if (!compressedSize) compressedSize = Math.max(0, (end >= 0 ? end : buf.length) - dataOffset);
            if (!uncompressedSize) uncompressedSize = Math.min(4096, compressedSize);
          }
          entries.push({ name, method, compressedSize, uncompressedSize, dataOffset });
        }
        pos = nextLocalHeaderStart(buf, dataOffset + compressedSize, pos + 30 + nameLen);
      } else {
        pos = buf.indexOf(ZIP_LOCAL, pos + 4);
      }
    } catch { break; }
  }
  const mimeEntry = entries.find((e) => normalizeZipName(e.name).toLowerCase() === 'mimetype');
  const mimetype = mimeEntry?.dataOffset !== undefined
    ? detectZipMimetypeFromBuffer(buf, mimeEntry, entries)
    : '';
  return { entries, mimetype };
}

function nextLocalHeaderStart(buf, preferred, minimum) {
  if (preferred >= minimum && preferred + 4 <= buf.length && startsWith(buf, ZIP_LOCAL, preferred)) return preferred;
  return buf.indexOf(ZIP_LOCAL, minimum);
}

function normalizeZipName(name) {
  return String(name || '').replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/^\/+/, '');
}

function isJunkZipName(name) {
  const lower = name.toLowerCase();
  return lower.startsWith('__macosx/') || lower === '.ds_store' || lower.endsWith('/.ds_store')
    || lower === 'thumbs.db';
}

/** Классификация ZIP по списку имён и содержимому `mimetype` (если его удалось прочитать). */
export function classifyZipEntries(entries, mimetype = '') {
  const names = (Array.isArray(entries) ? entries : [])
    .map((entry) => normalizeZipName(typeof entry === 'string' ? entry : entry?.name))
    .filter((name) => name && !name.endsWith('/') && !isJunkZipName(name));
  if (!names.length) return 'zip';
  const lower = names.map((name) => name.toLowerCase());
  const lowerSet = new Set(lower);
  const mime = String(mimetype || '').trim().toLowerCase();

  if (mime === EPUB_MIME) return 'epub';
  if (lowerSet.has('mimetype') && lowerSet.has('meta-inf/container.xml')
      && names.some((name) => /\.opf$/i.test(name))) return 'epub';

  const hasContentTypes = lowerSet.has('[content_types].xml');
  const looksDocx = lower.some((name) => name.startsWith('word/') || name === 'word/document.xml');
  const looksOdt = mime === ODT_MIME
    || (lowerSet.has('content.xml') && lowerSet.has('styles.xml') && lowerSet.has('meta.xml'));
  if (looksDocx) return 'docx';
  if (looksOdt) return 'odt';
  if (lower.some((name) => name.startsWith('fb3/')) || names.some((name) => /\.fb3$/i.test(name))
      || hasContentTypes) return 'fb3';

  const fb2Names = names.filter((name) => /\.fb2$/i.test(name));
  if (fb2Names.length === 1 && names.length === 1) return 'fbz';

  const imageNames = names.filter((name) => IMAGE_EXT_RE.test(name));
  if (imageNames.length > 0 && lower.every((name, i) => IMAGE_EXT_RE.test(names[i])
      || name === 'comicinfo.xml')) return 'cbz';

  // Пустой/неинформативный список с сигнатурой ZIP остаётся обычным ZIP.
  if (names.every((name) => AUXILIARY_ZIP_RE.test(name))) return 'zip';
  return 'zip';
}

function detectPrimitive(buf, fallback) {
  if (startsWith(buf, PDF_MAGIC)) return 'pdf';
  if (isDjvu(buf)) return 'djvu';
  if (startsWith(buf, SEVEN_Z_MAGIC)) return '7z';
  if (startsWith(buf, RAR_MAGIC)) return 'rar';
  if (startsWith(buf, GZIP_MAGIC)) return 'gzip';
  if (startsWith(buf, ZSTD_MAGIC)) return 'zstd';
  if (buf.length >= 68 && startsWith(buf, MOBI_MAGIC, 60)) {
    return fallback === 'azw3' || fallback === 'azw' ? fallback : 'mobi';
  }
  if (startsWith(buf, RTF_MAGIC)) return 'rtf';
  if (looksLikeFb2(buf)) return 'fb2';
  return '';
}

/**
 * Определить формат по буферу (обычно первые 512–4096 байт; для полного ZIP можно
 * передать весь архив — тогда используются имена из центрального каталога).
 * @param {Buffer|Uint8Array} input
 * @param {string} [fallbackExt]
 * @returns {string}
 */
export function detectFormatFromBuffer(input, fallbackExt = '') {
  const fallback = normalizeFormatExt(fallbackExt);
  if (!input || !input.length) return fallback;
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (startsWith(buf, ZIP_LOCAL) || startsWith(buf, ZIP_EMPTY)) {
    const { entries, mimetype } = inspectZipBuffer(buf);
    if (!entries.length) return buf.length >= 4 ? 'zip' : fallback;
    return classifyZipEntries(entries, mimetype);
  }
  const primitive = detectPrimitive(buf, fallback);
  if (primitive) return primitive;
  return fallback;
}

/**
 * Асинхронная проверка файла: читает первые 4 КБ, а ZIP-контейнеры разбирает по
 * центральному каталогу (без распаковки книги).
 */
export async function detectFormatFromFile(filePath, fallbackExt = '') {
  const fallback = normalizeFormatExt(fallbackExt);
  let fh;
  try {
    fh = await fs.promises.open(filePath, 'r');
    const head = Buffer.alloc(4096);
    const { bytesRead } = await fh.read(head, 0, head.length, 0);
    const buf = head.subarray(0, bytesRead);
    if (startsWith(buf, ZIP_LOCAL) || startsWith(buf, ZIP_EMPTY)) {
      try {
        const directory = await unzipper.Open.file(filePath);
        const files = (directory.files || []).filter((f) => f.type !== 'Directory');
        const names = files.map((f) => normalizeZipName(f.path));
        const mimeEntry = files.find((f) => normalizeZipName(f.path).toLowerCase() === 'mimetype');
        let mimetype = '';
        if (mimeEntry && Number(mimeEntry.uncompressedSize || 0) <= 4096) {
          try { mimetype = (await mimeEntry.buffer()).toString('utf8').slice(0, 4096).trim(); } catch { /* ignore */ }
        }
        return classifyZipEntries(names, mimetype);
      } catch {
        return detectFormatFromBuffer(buf, fallback);
      }
    }
    const primitive = detectPrimitive(buf, fallback);
    if (primitive) return primitive;
    return fallback;
  } catch {
    return fallback;
  } finally {
    await fh?.close().catch(() => {});
  }
}

/** Прочитать не больше `bytes` из начала файла (для проверок без загрузки книги целиком). */
export async function readFileHead(filePath, bytes = 4096) {
  let fh;
  try {
    fh = await fs.promises.open(filePath, 'r');
    const buf = Buffer.alloc(Math.max(1, bytes));
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead);
  } catch {
    return Buffer.alloc(0);
  } finally {
    await fh?.close().catch(() => {});
  }
}
