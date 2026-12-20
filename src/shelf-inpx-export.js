/**
 * Экспорт полки одним ZIP-пакетом: книги во внутренних books*.zip и валидный
 * INPX-архив со ссылками на них. Потоковый: книги добавляются по одной, метаданные
 * .inp пишутся во временный файл, в памяти не держатся ни книги, ни весь INPX.
 */
import fs from 'node:fs';
import { finished } from 'node:stream/promises';
import path from 'node:path';
import { ZipArchive } from 'archiver';
import iconv from 'iconv-lite';
import { config } from './config.js';
import { resolveDownload } from './conversion.js';
import { contentDispositionAttachment } from './download-filename.js';
import { normalizeBookId } from './inpx.js';
import { db, recordUserDownload } from './db.js';
import { invalidateRecommendationsCache } from './services/recommendations.js';

const INPX_STRUCTURE = 'AUTHOR;GENRE;TITLE;SERIES;SERNO;FILE;SIZE;LIBID;DEL;EXT;DATE;LANG;LIBRATE;KEYWORDS;FOLDER';
const WIN_RESERVED = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const DEFAULT_VOLUME_BYTES = 2 * 1024 * 1024 * 1024;

export function getInpxExportVolumeLimit() {
  const raw = Number(process.env.INPX_EXPORT_VOLUME_BYTES);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_VOLUME_BYTES;
}

export function sanitizeInpxExportSlug(value, fallback = 'shelf') {
  let slug = String(value || '').normalize('NFC')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1F\x7F<>:"/\\|?*]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '')
    .replace(/\.{2,}/g, '.');
  if (!slug) slug = fallback;
  if (WIN_RESERVED.test(slug)) slug = slug.replace(/^[^.]+/, '$&_');
  return Array.from(slug).slice(0, 100).join('') || fallback;
}

/** Расширение, под которым книга ляжет внутрь books*.zip и в поле EXT индекса. */
export function inpxExtensionForFormat(format, sourceExt = 'fb2') {
  const code = String(format || sourceExt || 'fb2').toLowerCase();
  if (code === 'fb2zip') return 'fbz';
  if (code === 'epub2' || code === 'epub3' || code === 'kepub' || code === 'kepub3') return 'epub';
  if (code === 'kfx') return 'kfx';
  return code.replace(/^\.+/, '') || 'fb2';
}

function cleanInpxField(value) {
  return String(value ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1F\x7F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function safeBaseName(value) {
  let name = String(value || '')
    .normalize('NFC')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1F\x7F<>:"|?*/\\]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '')
    .replace(/\.{2,}/g, '.')
    .replace(/^\.+/, '');
  if (!name) name = 'book';
  if (WIN_RESERVED.test(name)) name = name.replace(/^[^.]+/, '$&_');
  return Array.from(name).slice(0, 100).join('') || 'book';
}

function uniqueEntry(used, baseName, ext) {
  let candidate = `${baseName}.${ext}`;
  let n = 2;
  const key = (name) => name.toLowerCase();
  while (used.has(key(candidate))) {
    candidate = `${baseName} (${n}).${ext}`;
    n += 1;
  }
  used.add(key(candidate));
  return candidate;
}

function inpxLine(fields) {
  return `${fields.map(cleanInpxField).join('\u0004')}\r\n`;
}

async function writeChunk(stream, chunk) {
  if (stream.write(chunk)) return;
  await new Promise((resolve, reject) => {
    const onDrain = () => { cleanup(); resolve(); };
    const onError = (error) => { cleanup(); reject(error); };
    const cleanup = () => {
      stream.removeListener('drain', onDrain);
      stream.removeListener('error', onError);
    };
    stream.once('drain', onDrain);
    stream.once('error', onError);
  });
}

function waitForEntry(archive, entryName, timeoutMs = 120_000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => finish(new Error(`Timed out waiting for archive entry ${entryName}`)), timeoutMs);
    const onEntry = (entry) => {
      if (entry?.name === entryName) finish();
    };
    const onError = (error) => finish(error);
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      archive.removeListener('entry', onEntry);
      archive.removeListener('error', onError);
      if (error) reject(error);
      else resolve();
    };
    archive.on('entry', onEntry);
    archive.on('error', onError);
  });
}

/**
 * Стримит ZIP-пакет экспорта полки в HTTP-ответ (или любой writable stream).
 *
 * @param {{ id: number, name: string, slug?: string }} shelf
 * @param {object[]} books результат getVisibleShelfBooks / getBookById-подобные строки
 * @param {import('node:stream').Writable} output
 * @param {{ username?: string|null }} [options]
 * @returns {Promise<{ included: number, skippedMissing: number, skippedFailed: number, volumes: string[], skippedDetails: string[] }>}
 */
export async function streamShelfInpxExport(shelf, books, output, { username = null } = {}) {
  const slug = sanitizeInpxExportSlug(shelf?.slug || shelf?.name || `shelf-${shelf?.id || ''}`);
  const archiveName = `${slug}.inpx.zip`;
  const volumeLimit = getInpxExportVolumeLimit();
  // Keep the legacy encoding whenever the complete index can round-trip.
  const unicode = (books || []).some(book => {
    const row = inpxLine([book.authors, book.genres, book.title, book.series, book.seriesNo,
      book.fileName, book.libId || book.id, book.ext, book.date, book.lang, book.keywords]);
    return iconv.decode(iconv.encode(row, 'win1251'), 'win1251') !== row;
  });
  const skippedTitles = [];
  const noteSkip = book => {
    if (skippedTitles.length < 50) skippedTitles.push(cleanInpxField(book.title || book.id).slice(0, 300));
  };
  let tempDir = null;
  let inpStream = null;
  let outer = null;
  let inner = null;
  let failure;
  let indexZip;
  const abort = (error) => {
    if (failure) return;
    failure = error;
    inner?.destroy(error);
    indexZip?.destroy(error);
    outer?.destroy(error);
  };
  const skippedDetails = [];
  let skippedMissing = 0;
  let skippedFailed = 0;
  let included = 0;
  const volumes = [];
  const includedIds = new Set();
  try {
    await fs.promises.mkdir(config.conversionTempDir, { recursive: true });
    tempDir = await fs.promises.mkdtemp(path.join(config.conversionTempDir, 'inpx-zip-export-'));
    const inpPath = path.join(tempDir, 'shelf.inp');
    inpStream = fs.createWriteStream(inpPath);
    await new Promise((resolve, reject) => {
      inpStream.once('open', resolve);
      inpStream.once('error', reject);
    });

    outer = new ZipArchive({ store: true, forceZip64: true, forceLocalTime: true });
    outer.on('error', abort);
    inpStream.on('error', abort);
    const delivered = finished(output, { readable: false, cleanup: true }).catch(abort);
    outer.pipe(output);

    let volumeIndex = 0;
    let volumeBytes = 0;
    let volumeHasEntries = false;
    const usedNames = new Set();

    const startVolume = () => {
      volumeIndex += 1;
      const name = volumeIndex === 1 ? 'books.zip' : `books-${volumeIndex}.zip`;
      volumes.push(name);
      volumeBytes = 0;
      volumeHasEntries = false;
      usedNames.clear();
      const next = new ZipArchive({ store: true, forceLocalTime: true });
      next.on('error', abort);
      inner = next;
      outer.append(next, { name });
      return next;
    };

    const closeVolume = async () => {
      if (!inner) return;
      const current = inner;
      await current.finalize();
      inner = null;
      await new Promise((resolve) => setImmediate(resolve));
    };

    for (const book of books || []) {
      if (failure) throw failure;
      let download;
      try {
        download = await resolveDownload(book);
      } catch (error) {
        if (error?.code === 'SERVER_BUSY') throw error;
        noteSkip(book);
        if (error?.code === 'BOOK_FILE_MISSING') {
          skippedMissing += 1;
        } else {
          skippedFailed += 1;
        }
        if (skippedDetails.length < 50) {
          const msg = String(error?.message || 'failed').replace(/\s+/g, ' ').slice(0, 180);
          skippedDetails.push(`${book?.id}: ${msg}`);
        }
        continue;
      }
      if (failure) throw failure;
      const ext = inpxExtensionForFormat(download.format, book.ext);
      let size = 0;
      let entrySource = null;
      if (download.filePath) {
        try {
          const stat = await fs.promises.stat(download.filePath);
          size = stat.size;
        } catch {
          skippedFailed += 1;
          noteSkip(book);
          continue;
        }
        entrySource = { filePath: download.filePath };
      } else if (Buffer.isBuffer(download.content)) {
        size = download.content.length;
        entrySource = { content: download.content };
      } else {
        skippedFailed += 1;
        noteSkip(book);
        continue;
      }
      if (!inner) startVolume();
      if (volumeHasEntries && volumeBytes > 0 && volumeBytes + size > volumeLimit) {
        await closeVolume();
        startVolume();
      }
      const baseRaw = book.fileName || book.title || book.libId || book.id || 'book';
      const baseName = safeBaseName(baseRaw);
      const entryName = uniqueEntry(usedNames, baseName, ext);
      const entryDone = waitForEntry(inner, entryName);
      if (entrySource.filePath) inner.file(entrySource.filePath, { name: entryName });
      else inner.append(entrySource.content, { name: entryName });
      await entryDone;
      volumeBytes += size;
      volumeHasEntries = true;

      const fileWithoutExt = entryName.slice(0, entryName.length - ext.length - 1);
      const rawLibId = String(book.libId || book.id || fileWithoutExt || '')
        .replace(/\u0000/g, '');
      const fields = [
        book.authors || '',
        book.genres || '',
        book.title || '',
        book.series || '',
        book.seriesNo ?? '',
        fileWithoutExt,
        String(size),
        rawLibId,
        Number(book.deleted) ? '1' : '0',
        ext,
        book.date || '',
        book.lang || '',
        String(Number(book.libRate) || 0),
        book.keywords || '',
        volumes[volumes.length - 1]
      ];
      const line = inpxLine(fields);
      await writeChunk(inpStream, unicode
        ? Buffer.from((included ? '' : '\uFEFF') + line, 'utf8')
        : iconv.encode(line, 'win1251'));
      included += 1;
      includedIds.add(book.id);
    }
    if (failure) throw failure;
    if (!included) throw Object.assign(new Error('No books available'), { code: 'BATCH_NO_BOOKS' });
    await closeVolume();
    if (skippedTitles.length) {
      const report = ['Пропущено / Skipped: ' + (skippedMissing + skippedFailed), ...skippedTitles];
      if (skippedTitles.length < skippedMissing + skippedFailed) report.push('…');
      outer.append(Buffer.from(report.join('\r\n'), 'utf8'), { name: 'skipped.txt' });
    }
    await new Promise((resolve, reject) => {
      inpStream.end(() => resolve());
      inpStream.once('error', reject);
    });
    inpStream = null;

    // Внутренний .inpx: version.info, collection.info, structure.info, shelf.inp.
    const inpxArchive = new ZipArchive({ store: false, forceLocalTime: true });
    if (failure) throw failure;
    indexZip = inpxArchive;
    indexZip.on('error', abort);
    const inpxEntryName = `${slug}.inpx`;
    const inpxDone = waitForEntry(outer, inpxEntryName, 300_000);
    outer.append(inpxArchive, { name: inpxEntryName });
    inpxArchive.append(Buffer.from('1.0\n', 'utf8'), { name: 'version.info' });
    inpxArchive.append(Buffer.from(`${cleanInpxField(shelf?.name || slug)}\n`, 'utf8'), { name: 'collection.info' });
    inpxArchive.append(Buffer.from(`${INPX_STRUCTURE}\n`, 'ascii'), { name: 'structure.info' });
    inpxArchive.file(inpPath, { name: 'shelf.inp' });
    await Promise.all([inpxArchive.finalize(), inpxDone]);

    await outer.finalize();
    await delivered;
    if (failure) throw failure;
    if (username && includedIds.size) {
      try {
        db.transaction(() => {
          for (const id of includedIds) recordUserDownload(username, normalizeBookId(id));
        })();
        invalidateRecommendationsCache(username);
      } catch { /* history must not break an already sent archive */ }
    }
    return { included, skippedMissing, skippedFailed, volumes, skippedDetails, archiveName };
  } catch (error) {
    try { outer?.destroy(); } catch { /* ignore */ }
    throw error;
  } finally {
    try { if (inner) inner.destroy(); } catch { /* ignore */ }
    try { inpStream?.destroy(); } catch { /* ignore */ }
    if (tempDir) await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Заголовки ZIP-пакета экспорта (используются HTTP-маршрутом). */
export function shelfInpxExportHeaders(shelf) {
  const slug = sanitizeInpxExportSlug(shelf?.slug || shelf?.name || `shelf-${shelf?.id || ''}`);
  return {
    fileName: `${slug}.inpx.zip`,
    disposition: contentDispositionAttachment(`${slug}.inpx.zip`)
  };
}
