/**
 * Маршруты скачивания книг: /download/:id, /download/batch (GET, POST).
 * Экспортирует batch-хелперы, используемые также e-reader модулем.
 */
import fs from 'node:fs';
import path from 'node:path';
import { ZipArchive } from 'archiver';
import { t, tp } from '../i18n.js';
import { ApiErrorCode, apiFail } from '../api-errors.js';
import { requireDownloadAuth, requireApiAuth } from '../middleware/auth.js';
import { BATCH_ZIP_MAX } from '../constants.js';
import { db, getVisibleShelfById, getVisibleShelfBooks, recordUserDownload } from '../db.js';
import { invalidateRecommendationsCache } from '../services/recommendations.js';
import { getBookById, getBooksByIds, normalizeBookId, getAllBookIdsByFacet } from '../inpx.js';
import { logSystemEvent } from '../services/system-events.js';
import { resolveDownload, resolveDownloadStream, getAvailableDownloadFormats } from '../conversion.js';
import { uniqueTemplateArchivePath } from '../download-formats.js';
import { contentDispositionAttachment } from '../download-filename.js';
import {
  rememberKosyncDocument,
  rememberKosyncDocumentHash,
  createPartialMd5Hasher,
  kosyncFormatFromFileName
} from '../kosync.js';
import { streamShelfInpxExport, shelfInpxExportHeaders } from '../shelf-inpx-export.js';
import { createSharedLockSet } from '../services/cluster-shared-state.js';

const batchDownloadLocks = createSharedLockSet('lock:batch-download', { ttlMs: 10 * 60 * 1000 });

export function normalizeBatchIdsParam(raw) {
  if (raw === undefined || raw === null) return null;
  const parts = Array.isArray(raw)
    ? raw.flatMap((x) => String(x).split(','))
    : String(raw).split(',');
  return parts.map((s) => s.trim()).filter(Boolean).map(String);
}

/** Unique requested ids after legacy U+FFFD → NUL canonicalization (keeps first spelling). */
export function normalizeAdhocBookRequestIds(rawIds) {
  const seen = new Set();
  const ids = [];
  for (const id of rawIds) {
    const sid = String(id).trim();
    if (!sid) continue;
    const canonical = normalizeBookId(sid);
    if (!canonical || seen.has(canonical)) continue;
    seen.add(canonical);
    ids.push(canonical);
  }
  return ids;
}

/** Порядок как в запросе; только существующие книги, без дубликатов, лимит BATCH_ZIP_MAX. */
export function resolveAdhocBookIdsFromClientList(rawIds) {
  const seen = new Set();
  const bookIds = [];
  for (const sid of normalizeAdhocBookRequestIds(rawIds)) {
    if (bookIds.length >= BATCH_ZIP_MAX) break;
    const book = getBookById(sid);
    if (!book || seen.has(book.id)) continue;
    seen.add(book.id);
    bookIds.push(book.id);
  }
  return bookIds;
}

export function resolveBatchScopeBookIds(req, source) {
  const facet = String(source.facet || '').trim();
  const value = String(source.value ?? '').trim();
  const shelfId = source.shelf ? Number(source.shelf) : 0;

  let bookIds = [];
  let archiveName = 'books';

  if (shelfId && req.user) {
    const shelf = getVisibleShelfById(shelfId, req.user.username);
    if (!shelf) {
      return { error: 404, code: ApiErrorCode.SHELF_NOT_FOUND, message: t('shelf.notFound') };
    }
    const shelfBooks = getVisibleShelfBooks(shelf.id, req.user.username);
    bookIds = shelfBooks.map((b) => b.id);
    archiveName = shelf.name;
  } else if (facet && value) {
    if (facet !== 'authors' && facet !== 'series') {
      return { error: 400, code: ApiErrorCode.BATCH_SCOPE_FACET_ONLY, message: t('api.batch.scopeFacetOnly') };
    }
    bookIds = getAllBookIdsByFacet(facet, value);
    archiveName = value;
  } else {
    return { error: 400, code: ApiErrorCode.BATCH_SCOPE_MISSING, message: t('api.batch.scopeMissingParams') };
  }

  if (!bookIds.length) {
    return { error: 404, code: ApiErrorCode.BATCH_BOOKS_NOT_FOUND, message: t('api.error.booksNotFound') };
  }

  return { bookIds, archiveName };
}

/** Параметр «каждая книга в своём ZIP» из query (GET) или body (POST). */
function parsePerBookZip(req) {
  try {
    const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body.perBookZip : undefined;
    const q = req.query?.perBookZip;
    const v = b !== undefined && b !== null && b !== '' ? b : q;
    if (v === true || v === 1) return true;
    if (typeof v === 'string') return ['1', 'true', 'yes', 'on'].includes(v.trim().toLowerCase());
  } catch { /* */ }
  return false;
}

/** Один файл — один небольшой ZIP в памяти (для вложения в общий архив). */
function bufferSingleFileZip(content, entryName) {
  return new Promise((resolve, reject) => {
    const inner = new ZipArchive({ store: true, forceZip64: false, forceLocalTime: true });
    const chunks = [];
    inner.on('data', (chunk) => chunks.push(chunk));
    inner.on('end', () => resolve(Buffer.concat(chunks)));
    inner.on('error', reject);
    inner.append(content, { name: entryName });
    inner.finalize().catch(reject);
  });
}

function sanitizeZipEntryName(value, fallback = 'book.bin') {
  const raw = String(value || '').trim();
  const safe = (raw || fallback)
    .replace(/[\\/:*?"<>|\u0000-\u001F]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
  if (!safe) return fallback;
  const ext = /\.(fb2\.zip|kepub\.epub)$/i.exec(safe)?.[0] || path.extname(safe);
  const base = safe.slice(0, safe.length - ext.length) || 'book';
  const maxBase = 80;
  const clippedBase = base.slice(0, maxBase).trim() || 'book';
  const clippedExt = ext.slice(0, 20);
  return `${clippedBase}${clippedExt}`.trim();
}

const WIN_RESERVED_FOLDER = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

export function sanitizeZipFolderName(value, fallback = 'series') {
  const raw = String(value || '').trim();
  let safe = (raw || fallback)
    .replace(/[\\/:*?"<>|\u0000-\u001F]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
  if (!safe) safe = fallback;
  if (WIN_RESERVED_FOLDER.test(safe)) safe = `${safe}_`;
  return safe.slice(0, 80) || fallback;
}

/** Папка серии в ZIP: displayName / series, иначе «вне серий». */
export function zipSeriesFolderName(book) {
  const fromList = book?.seriesList?.[0];
  const name = String(fromList?.displayName || fromList?.name || book?.series || '').trim();
  if (name) return sanitizeZipFolderName(name, 'series');
  return sanitizeZipFolderName(t('authorPage.outsideSeries'), 'outside-series');
}

export function uniqueNameInFolder(used, folder, fileName) {
  const ext = path.extname(fileName);
  const base = fileName.slice(0, fileName.length - ext.length);
  let candidate = fileName;
  for (let n = 1; used.has(`${folder}/${candidate}`); n += 1) {
    candidate = `${base} (${n})${ext}`;
  }
  used.set(`${folder}/${candidate}`, 1);
  return candidate;
}

/** Flat attachment names (e-mail): reserve the actual suffixed candidate, not only its source. */
export function uniqueAttachmentName(used, fileName) {
  const ext = path.extname(fileName);
  const base = fileName.slice(0, fileName.length - ext.length);
  let candidate = fileName;
  for (let n = 1; used.has(candidate); n += 1) candidate = `${base} (${n})${ext}`;
  used.set(candidate, 1);
  return candidate;
}

async function streamBatchZipArchive(req, res, next, { bookIds, archiveName, format }) {
  const lockKey = req.user?.username || `anon:${req.ip}`;
  const startedAt = Date.now();
  let archive = null;
  try {
    if (bookIds.length > BATCH_ZIP_MAX) {
      return res.status(400).send(tp('api.batch.downloadMax', { max: BATCH_ZIP_MAX }));
    }

    if (batchDownloadLocks.has(lockKey)) {
      return res.status(429).send(t('api.batch.downloadInProgress'));
    }
    const booksMap = getBooksByIds(bookIds);
    /* Fail before any archive bytes are sent: if even one selected book has no enabled
       delivery format, stream-global failure would otherwise cut a partially written ZIP. */
    if (bookIds.some((id) => {
      const book = booksMap.get(id);
      return book && getAvailableDownloadFormats(book).length === 0;
    })) {
      return res.status(400).send(t('api.download.formatDisabled'));
    }
    if (!batchDownloadLocks.tryAcquire(lockKey)) {
      return res.status(429).send(t('api.batch.downloadInProgress'));
    }

    const perBookZip = parsePerBookZip(req);
    const usedNames = new Map();
    const usedOuterZipBase = new Map();
    const usedTemplatePaths = new Set();
    const usedOuterTemplatePaths = new Set();
    let includedCount = 0;
    const entryBookIds = new Map();
    const actualDownloadedIds = new Set();
    let skippedMissing = 0;
    let skippedFailed = 0;
    const skippedDetails = [];
    let totalResolveMs = 0;
    let totalReadMs = 0;
    let totalPackMs = 0;

    const safeName = String(archiveName || 'books').replace(/[\\/:*?"<>|]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 100) || 'books';
    const zipFileName = `${safeName}.zip`;

    res.setHeader('Cache-Control', 'private, no-store');
    res.vary('Cookie, Authorization');
    res.setHeader('Content-Disposition', contentDispositionAttachment(zipFileName));
    res.setHeader('X-Batch-Requested', String(bookIds.length));
    res.type('application/zip');

    archive = new ZipArchive({
      store: true,
      forceZip64: bookIds.length > 200,
      forceLocalTime: true
    });
    let archiveFinalized = false;
    archive.on('error', () => {
      archive.destroy();  // Explicitly destroy to prevent stream leak
      batchDownloadLocks.delete(lockKey);
      if (!res.headersSent) {
        res.status(500).send(t('api.batch.archiveError'));
      }
    });
    /* Back-pressure: a book is read / converted only while fewer than MAX_QUEUED_ENTRIES wait to be written.
       Without it the workers resolved every book at once and the buffers piled up in the archiver queue —
       hundreds of MB for a large selection on a slow client. A closed connection stops the workers. */
    const MAX_QUEUED_ENTRIES = 4;
    let queuedEntries = 0;
    let aborted = false;
    let slotWaiters = [];
    const wakeSlotWaiters = () => {
      const waiters = slotWaiters;
      slotWaiters = [];
      for (const wake of waiters) wake();
    };
    const waitForSlot = async () => {
      while (!aborted && queuedEntries >= MAX_QUEUED_ENTRIES) {
        await new Promise((resolve) => { slotWaiters.push(resolve); });
      }
    };
    const releaseSlot = () => {
      queuedEntries = Math.max(0, queuedEntries - 1);
      wakeSlotWaiters();
    };
    archive.on('entry', (entry) => {
      const id = entryBookIds.get(entry?.name);
      if (id !== undefined) actualDownloadedIds.add(id);
      releaseSlot();
    });
    // a file that vanished between resolve and read: archiver warns and never emits 'entry' for it
    archive.on('warning', releaseSlot);
    archive.on('error', () => {
      aborted = true;
      wakeSlotWaiters();
    });
    res.on('close', () => {
      if (!archiveFinalized) {
        aborted = true;
        archive.destroy();
      }
      wakeSlotWaiters();
      batchDownloadLocks.delete(lockKey);
    });
    archive.pipe(res);

    let cursor = 0;
    const normalizedFormat = String(format || '').toLowerCase();
    const isConversionBatch = normalizedFormat && normalizedFormat !== 'fb2' && normalizedFormat !== 'fb2zip';
    const defaultWorkers = isConversionBatch ? 4 : 12;
    const envWorkerRaw = isConversionBatch
      ? Number(process.env.BATCH_CONVERT_WORKERS || defaultWorkers)
      : Number(process.env.BATCH_DOWNLOAD_WORKERS || defaultWorkers);
    const envWorkers = Math.max(1, Math.min(20, envWorkerRaw || defaultWorkers));
    const workerCount = Math.max(1, Math.min(envWorkers, bookIds.length));
    const sourceExtStats = Object.create(null);
    let fatalError = null;
    const workers = Array.from({ length: workerCount }, async () => {
      for (;;) {
        if (fatalError || aborted) return;
        await waitForSlot();
        if (fatalError || aborted) return;
        const idx = cursor++;
        if (idx >= bookIds.length) return;
        queuedEntries += 1; // reserved until the archiver has written this book (or it is skipped)
        const bookId = bookIds[idx];
        let appended = false;
        try {
          const book = booksMap.get(bookId);
          if (!book) {
            skippedMissing++;
            if (skippedDetails.length < 50) skippedDetails.push(`${bookId}: missing`);
            releaseSlot();
            continue;
          }
          const sourceExt = String(book.ext || '').toLowerCase() || 'unknown';
          sourceExtStats[sourceExt] = (sourceExtStats[sourceExt] || 0) + 1;
          const tResolve = Date.now();
          const download = await resolveDownload(book, format || undefined);
          totalResolveMs += Date.now() - tResolve;
          if (aborted) return;
          if (fatalError) { releaseSlot(); return; }

          let folder;
          let fileName;
          let entryName;
          if (download.relativePath) {
            entryName = uniqueTemplateArchivePath(usedTemplatePaths, download.relativePath);
            const slash = entryName.lastIndexOf('/');
            folder = slash >= 0 ? entryName.slice(0, slash) : '';
            fileName = slash >= 0 ? entryName.slice(slash + 1) : entryName;
          } else {
            folder = zipSeriesFolderName(book);
            fileName = sanitizeZipEntryName(download.fileName, `book-${bookId}.${download.format || 'fb2'}`);
            fileName = uniqueNameInFolder(usedNames, folder, fileName);
            entryName = `${folder}/${fileName}`;
          }

          if (perBookZip && download.format !== 'fb2zip') {
            const tRead = Date.now();
            let content;
            if (download.filePath) {
              content = await fs.promises.readFile(download.filePath);
            } else {
              content = download.content;
            }
            totalReadMs += Date.now() - tRead;
            const tPack = Date.now();
            const innerBuf = await bufferSingleFileZip(content, fileName);
            totalPackMs += Date.now() - tPack;
            const ext = path.extname(fileName);
            const stem = fileName.slice(0, fileName.length - ext.length) || 'book';
            let outerEntryName;
            if (download.relativePath) {
              const candidate = `${folder ? `${folder}/` : ''}${sanitizeZipEntryName(`${stem}.zip`, `book-${bookId}.zip`)}`;
              outerEntryName = uniqueTemplateArchivePath(usedOuterTemplatePaths, candidate);
            } else {
              const outerName = uniqueNameInFolder(
                usedOuterZipBase,
                folder,
                sanitizeZipEntryName(`${stem}.zip`, `book-${bookId}.zip`)
              );
              outerEntryName = `${folder}/${outerName}`;
            }
            entryBookIds.set(outerEntryName, bookId);
            archive.append(innerBuf, { name: outerEntryName });
          } else if (download.filePath) {
            entryBookIds.set(entryName, bookId);
            archive.file(download.filePath, { name: entryName });
          } else {
            entryBookIds.set(entryName, bookId);
            archive.append(download.content, { name: entryName });
          }
          appended = true;
          includedCount++;
        } catch (error) {
          if (!appended) releaseSlot();
          if (error?.code === 'FB2CNG_NOT_CONFIGURED') {
            fatalError = error;
            cursor = bookIds.length;
            return;
          }
          if (error?.code === 'DOWNLOAD_FORMAT_DISABLED') {
            fatalError = error;
            cursor = bookIds.length;
            return;
          }
          skippedFailed++;
          if (skippedDetails.length < 50) {
            const message = String(error?.message || 'failed').replace(/\s+/g, ' ').slice(0, 180);
            skippedDetails.push(`${bookId}: ${message}`);
          }
        }
      }
    });
    await Promise.all(workers);
    if (aborted) return; // client gone or archive error: nothing left to send
    if (fatalError) {
      throw fatalError;
    }
    if (skippedMissing + skippedFailed > 0 || includedCount === 0) {
      const report = [
        `requested: ${bookIds.length}`,
        `included: ${includedCount}`,
        `skipped_missing: ${skippedMissing}`,
        `skipped_failed: ${skippedFailed}`,
        '',
        ...skippedDetails
      ].join('\n');
      archive.append(Buffer.from(report, 'utf8'), { name: '_batch_report.txt' });
    }

    await archive.finalize();
    archiveFinalized = true;
    if (req.user?.username && actualDownloadedIds.size) {
      const username = req.user.username;
      try {
        db.transaction(() => {
          for (const id of actualDownloadedIds) recordUserDownload(username, id);
        })();
      } catch { /* история скачиваний не должна ломать уже отправленный ZIP */ }
      try { invalidateRecommendationsCache(username); } catch { /* cache invalidation must not break response */ }
    }
    const elapsedMs = Date.now() - startedAt;
    if (String(process.env.DEBUG_BATCH || '') === '1') {
      logSystemEvent('info', 'operations', 'batch download timing', {
        user: req.user?.username || 'anon',
        requested: bookIds.length,
        included: includedCount,
        skipped: skippedMissing + skippedFailed,
        elapsedMs,
        resolveMs: totalResolveMs,
        resolveAvgMs: includedCount ? Math.round(totalResolveMs / includedCount) : 0,
        readMs: totalReadMs,
        packMs: totalPackMs,
        workers: workerCount,
        format: String(format || 'auto'),
        sourceExt: JSON.stringify(sourceExtStats),
        perBookZip
      });
    }
  } catch (error) {
    batchDownloadLocks.delete(lockKey);
    if (archive) {
      try { archive.unpipe(res); archive.destroy(); } catch {}
    }
    if (!res.headersSent) {
      res.removeHeader('Content-Disposition');
      res.type('text/plain; charset=utf-8');
    }
    if (error?.code === 'FB2CNG_NOT_CONFIGURED') {
      if (!res.headersSent) return res.status(503).send(t('api.email.err.converterMissing'));
      return res.end();
    }
    if (error?.code === 'DOWNLOAD_FORMAT_DISABLED') {
      if (!res.headersSent) return res.status(400).send(t('api.download.formatDisabled'));
      return res.end();
    }
    if (!res.headersSent) next(error);
    else res.end();
  }
}

/**
 * @param {import('express').Application} app
 */
export function registerDownloadRoutes(app) {
  app.get('/download/batch', requireDownloadAuth, async (req, res, next) => {
    try {
      const format = String(req.query.format || '').trim().toLowerCase();
      const q = req.query;
      const shelfId = q.shelf ? Number(q.shelf) : 0;
      const facet = String(q.facet || '').trim();
      const value = String(q.value ?? '').trim();
      const hasScope =
        (shelfId > 0 && req.user) || (facet && value && (facet === 'authors' || facet === 'series'));
      const requested = normalizeBatchIdsParam(q.ids);

      if (!hasScope && requested !== null && requested.length) {
        const bookIds = resolveAdhocBookIdsFromClientList(requested);
        if (!bookIds.length) {
          return res.status(400).send(t('api.batch.noMatchingBooks'));
        }
        await streamBatchZipArchive(req, res, next, { bookIds, archiveName: 'books', format });
        return;
      }

      const scope = resolveBatchScopeBookIds(req, q);
      if (scope.error) {
        return res.status(scope.error).send(scope.message);
      }
      let { bookIds, archiveName } = scope;
      if (requested !== null) {
        if (!requested.length) {
          return res.status(400).send(t('api.batch.noBookIds'));
        }
        bookIds = resolveAdhocBookIdsFromClientList(requested);
        if (!bookIds.length) {
          return res.status(400).send(t('api.batch.noMatchingBooksInList'));
        }
      }
      await streamBatchZipArchive(req, res, next, { bookIds, archiveName, format });
    } catch (error) {
      next(error);
    }
  });

  app.post('/download/batch', requireDownloadAuth, async (req, res, next) => {
    try {
      const format = String(req.body?.format || '').trim().toLowerCase();
      const body = req.body || {};
      const hasShelf = Number(body.shelf) > 0;
      const hasFacet =
        (body.facet === 'authors' || body.facet === 'series') && String(body.value ?? '').trim().length > 0;

      const rawIds = Array.isArray(body.ids)
        ? body.ids.map((x) => String(x).trim()).filter(Boolean)
        : normalizeBatchIdsParam(body.ids);

      if (!hasShelf && !hasFacet) {
        if (rawIds === null || !rawIds.length) {
          return res.status(400).send(t('api.batch.scopeMissingParams'));
        }
        const bookIds = resolveAdhocBookIdsFromClientList(rawIds);
        if (!bookIds.length) {
          return res.status(400).send(t('api.batch.noMatchingBooks'));
        }
        await streamBatchZipArchive(req, res, next, { bookIds, archiveName: 'books', format });
        return;
      }

      const scope = resolveBatchScopeBookIds(req, body);
      if (scope.error) {
        return res.status(scope.error).send(scope.message);
      }
      let { bookIds, archiveName } = scope;
      if (rawIds !== null) {
        if (!rawIds.length) {
          return res.status(400).send(t('api.batch.noBookIds'));
        }
        bookIds = resolveAdhocBookIdsFromClientList(rawIds);
        if (!bookIds.length) {
          return res.status(400).send(t('api.batch.noMatchingBooksInList'));
        }
      }
      await streamBatchZipArchive(req, res, next, { bookIds, archiveName, format });
    } catch (error) {
      next(error);
    }
  });

  app.get('/download/:id', requireDownloadAuth, async (req, res, next) => {
    let download = null;
    try {
      const book = getBookById(req.params.id);
      if (!book) {
        return res.status(404).send(t('book.notFound'));
      }

      download = await resolveDownloadStream(book, req.query.format);
      if (req.destroyed || res.destroyed || res.writableEnded) {
        if (download.stream && !download.stream.destroyed) download.stream.destroy();
        download.release?.();
        return;
      }

      res.setHeader('Cache-Control', 'private, no-store');
      res.vary('Cookie, Authorization');
      res.setHeader('Content-Disposition', contentDispositionAttachment(download.fileName));
      res.type(download.mimeType);
      if (req.user?.username) {
        try {
          recordUserDownload(req.user.username, book.id);
          invalidateRecommendationsCache(req.user.username);
        } catch { /* рекомендательный сигнал не должен ломать скачивание */ }
      }

      if (download.stream) {
        if (Number.isFinite(download.size) && download.size >= 0) {
          res.setHeader('Content-Length', String(download.size));
        }
        const kosyncHasher = req.user ? createPartialMd5Hasher() : null;
        const kosyncFormat = req.user ? kosyncFormatFromFileName(download.fileName) : '';
        const source = download.stream;
        let finishedCleanly = false;
        const abortStream = () => {
          if (!source.destroyed) source.destroy();
          download.release?.();
        };

        await new Promise((resolve, reject) => {
          let settled = false;
          const done = (err) => {
            if (settled) return;
            settled = true;
            req.off('aborted', onClientAbort);
            res.off('close', onResClose);
            res.off('finish', onResFinish);
            res.off('error', onResError);
            source.off('error', onSourceError);
            source.off('end', onSourceEnd);
            if (kosyncHasher) source.off('data', onData);
            download.release?.();
            if (err) reject(err);
            else resolve();
          };
          const onData = (chunk) => {
            kosyncHasher.update(chunk);
          };
          const onSourceEnd = () => {
            finishedCleanly = true;
            if (kosyncHasher) {
              rememberKosyncDocumentHash(book.id, kosyncHasher.digest(), kosyncFormat);
            }
          };
          const onClientAbort = () => {
            abortStream();
            done();
          };
          const onResClose = () => {
            if (!finishedCleanly || !res.writableFinished) {
              abortStream();
            }
            done();
          };
          const onResFinish = () => {
            done();
          };
          const onResError = (err) => {
            abortStream();
            done(err);
          };
          const onSourceError = (err) => {
            abortStream();
            if (!res.headersSent) {
              done(err);
              return;
            }
            try { res.destroy(err); } catch { /* ignore */ }
            done();
          };

          if (kosyncHasher) source.on('data', onData);
          source.once('end', onSourceEnd);
          source.once('error', onSourceError);
          req.once('aborted', onClientAbort);
          res.once('close', onResClose);
          res.once('finish', onResFinish);
          res.once('error', onResError);

          source.pipe(res);
        });
        return;
      }

      try {
        if (req.user) rememberKosyncDocument(book.id, download.content, kosyncFormatFromFileName(download.fileName));
        res.send(download.content);
      } finally {
        download.release?.();
      }
    } catch (error) {
      if (download) {
        if (download.stream && !download.stream.destroyed) {
          try { download.stream.destroy(); } catch { /* ignore */ }
        }
        download.release?.();
      }
      if (error?.code === 'FB2CNG_NOT_CONFIGURED') {
        if (!res.headersSent) return res.status(503).send(t('api.email.err.converterMissing'));
        return;
      }
      if (error?.code === 'DOWNLOAD_FORMAT_DISABLED') {
        if (!res.headersSent) return res.status(400).send(t('api.download.formatDisabled'));
        return;
      }
      if (!res.headersSent) next(error);
    }
  });

  /** Экспорт полки одним ZIP-пакетом: books*.zip + валидный <slug>.inpx. */
  app.get('/api/shelves/:id/export-inpx', requireApiAuth, async (req, res, next) => {
    try {
      const shelf = getVisibleShelfById(Number(req.params.id), req.user.username);
      if (!shelf) {
        return apiFail(res, 404, ApiErrorCode.SHELF_NOT_FOUND, t('shelf.notFound'));
      }
      const bookIds = getVisibleShelfBooks(shelf.id, req.user.username).map((book) => book.id);
      const booksMap = getBooksByIds(bookIds);
      const books = bookIds.map((id) => booksMap.get(id)).filter(Boolean);
      const headers = shelfInpxExportHeaders(shelf);
      res.setHeader('Content-Disposition', headers.disposition);
      res.setHeader('X-Export-Books-Requested', String(books.length));
      res.type('application/zip');
      await streamShelfInpxExport(shelf, books, res, { username: req.user.username });
    } catch (error) {
      if (!res.headersSent) {
        res.removeHeader('Content-Disposition');
        res.removeHeader('Content-Type');
        if (error.code === 'BATCH_NO_BOOKS') {
          const message = t('shelves.exportInpxEmpty');
          if (req.accepts(['json', 'html']) === 'html') return res.status(422).type('text').send(message);
          return apiFail(res, 422, ApiErrorCode.BATCH_NO_BOOKS, message);
        }
        return next(error);
      }
      try { res.destroy(error); } catch { /* client gone */ }
    }
  });
}
