/**
 * Поток-наблюдатель за одной папкой (fs.watch recursive).
 * На Linux рекурсивный fs.watch синхронно обходит всё дерево каталогов при старте — на большой
 * библиотеке это блокировало бы event loop сервера, поэтому наблюдение живёт в отдельном потоке.
 *
 * Сообщения в основной поток: { type: 'ready' } | { type: 'event' } (не чаще раза в секунду)
 * | { type: 'error', message, code }.
 * Файл же экспортирует isRelevantWatchName() — его импортирует основной поток (там побочных эффектов нет).
 */
import fs from 'node:fs';
import path from 'node:path';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';

const BOOK_EXTENSIONS = new Set([
  'fb2', 'fbz', 'epub', 'mobi', 'azw3', 'zip', '7z', 'pdf', 'djvu', 'djv', 'cbz', 'cbr', 'cb7', 'txt', 'rtf', 'docx', 'opf', 'fbd'
]);
const COVER_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp']);
/* Extensions that stay irrelevant when a missing path cannot be stat'ed (e.g. its deletion event). */
const IGNORED_MISSING_EXTENSIONS = new Set(['part', 'tmp', 'temp', 'crdownload', 'download', 'swp', 'swo', 'bak', 'lock', '~']);
/* Only exact routine companion names are noise: a directory like `Author.md` must still be
   recognized when it is moved out and only a missing rename event remains. */
const NON_BOOK_METADATA_BASENAMES = new Set(['thumbs.db', 'desktop.ini', 'readme.md', 'metadata.json', 'metadata.db', 'metadata.db-journal', '.ds_store']);
const COALESCE_MS = 1000;

const CALIBRE_DB_NAMES = new Set(['metadata.db', 'metadata.db-journal']);

/** Calibre-библиотека: каталог — только metadata.db (файлы книг и cover.jpg Calibre меняет вместе с ним). */
export function isRelevantCalibreWatchName(filename) {
  const name = String(filename ?? '').replace(/\\/g, '/').split('/').pop() || '';
  return CALIBRE_DB_NAMES.has(name.toLowerCase());
}

/** Событие интересно, если это книга/архив или каталог (имя без расширения). Временные .part/.tmp и картинки — нет. */
export function isRelevantWatchName(filename, { isDirectory = false, isMissing = false, eventType = 'rename' } = {}) {
  /* A child creation inside an existing author folder emits a directory `change` too (Windows);
     only rename events can mean a new/removed directory whose children need indexing. */
  if (isDirectory) return eventType === 'rename';
  const name = String(filename ?? '').replace(/\\/g, '/').split('/').pop() || '';
  if (!name) return true;
  const dot = name.lastIndexOf('.');
  if (dot < 0) return true;
  if (dot === 0) return false;
  const ext = name.slice(dot + 1).toLowerCase();
  if (BOOK_EXTENSIONS.has(ext)) return true;
  if (!isMissing || IGNORED_MISSING_EXTENSIONS.has(ext) || NON_BOOK_METADATA_BASENAMES.has(name.toLowerCase()) || name.endsWith('~')) return false;
  /* A removed/renamed dotted directory has no stat and an unknown "extension": treat it as a
     possible directory unless it is a known temp/metadata file (guarded above). */
  return true;
}

/** Картинка-обложка рядом с книгой в папочном источнике (для лёгкой инвалидации кэша обложек без переиндексации). */
export function isRelevantCoverWatchName(filename) {
  const name = String(filename ?? '').replace(/\\/g, '/').split('/').pop() || '';
  if (!name) return false;
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return false;
  return COVER_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}

if (!isMainThread && parentPort) {
  let pending = false;
  let coverPending = false;
  const pendingCoverFiles = new Set();
  const post = (message) => parentPort.postMessage(message);
  try {
    // Calibre: только корень (metadata.db), без рекурсивного обхода дерева.
    const calibre = Boolean(workerData.calibre);
    const relevant = calibre ? isRelevantCalibreWatchName : isRelevantWatchName;
    const watcher = fs.watch(workerData.path, { recursive: !calibre }, (_eventType, filename) => {
      const eventType = String(_eventType || '');
      let isDirectory = false;
      let isMissing = false;
      if (!calibre) {
        const rel = String(filename ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
        if (rel) {
          try {
            const stat = fs.statSync(path.join(workerData.path, rel), { throwIfNoEntry: false });
            isDirectory = Boolean(stat?.isDirectory());
            isMissing = !stat;
          } catch { isMissing = true; }
        }
        if (!isDirectory && isRelevantCoverWatchName(filename)) {
          if (rel) pendingCoverFiles.add(rel);
          if (!coverPending) {
            coverPending = true;
            setTimeout(() => {
              coverPending = false;
              const files = [...pendingCoverFiles];
              pendingCoverFiles.clear();
              if (files.length) post({ type: 'cover', files });
            }, COALESCE_MS);
          }
          return;
        }
      }
      if (!relevant(filename, { isDirectory, isMissing, eventType }) || pending) return;
      pending = true;
      setTimeout(() => {
        pending = false;
        post({ type: 'event' });
      }, COALESCE_MS);
    });
    watcher.on('error', (err) => post({ type: 'error', message: err.message, code: err.code || '' }));
    post({ type: 'ready' });
  } catch (err) {
    post({ type: 'error', message: err.message, code: err.code || '' });
  }
}
