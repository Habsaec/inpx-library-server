import fs from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { constants, lstatSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { limit, transform } from './book-transform.js';
import { db } from '../db.js';
import { runBackground } from './background-process.js';
import { revision, beginSwap, finishSwap, forgetSwap, hashFile, invalidateSwapCaches, recoverBookSwaps } from './book-swap.js';
import { resolveBookArchivePath, looseFolderBookPath, readBookBufferForDelivery } from '../fb2.js';
import { getSourceRoot, getBookById } from '../inpx.js';
import { getCoverOverride } from './cover.js';
import { createTaskLimiter, serverBusyError } from './heavy-task-limiter.js';
export const recoverBookFileSwaps = () => recoverBookSwaps(checkFile);

// Rewriting a large archive can take minutes. Keep ordinary downloads independent.
const deliveries = createTaskLimiter({ name: 'edited-download', max: 1, maxQueue: 4, timeoutMs: 30000 });
const edits = createTaskLimiter({ name: 'book-edit', max: 1, maxQueue: 3, timeoutMs: 3600000 });

export function canWriteBook(book) {
  return ['fb2', 'epub'].includes(book.ext) &&
    (book.archiveName ? /\.(zip|7z)$/i.test(book.archiveName) :
      path.extname(looseFolderBookPath(book) || '').toLowerCase() === '.' + book.ext);
}

async function checkFile(book, file) {
  const root = path.resolve(getSourceRoot(book.sourceId));
  const rel = path.relative(root, file);
  if (!rel || rel.split(path.sep).includes('..') || path.isAbsolute(rel) ||
      path.relative(await fs.realpath(root), await fs.realpath(file)) !== rel) throw Error('Unsafe path');
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.nlink !== 1 || (!book.archiveName && stat.size > limit)) throw Error('Unsafe file');
  if (!(stat.mode & 0o222)) throw Object.assign(Error('Read-only file'), { code: 'EACCES' });
  await fs.access(file, constants.W_OK);
  return stat;
}

export function applySavedBookEdits(data, ext, fields) {
  return deliveries.run(() => transform(data, ext, fields));
}

// Share progress across HTTP workers. A stale writer loses permission to rename.
const pendingWrites = new Map();
const lease = 120000;
const day = 86400000;

export function bookWriteStatus(actor, { id, bookId }) {
  const row = db.prepare(`SELECT id, stage, done, touched, (SELECT title FROM books WHERE id = book_file_writes.book_id) AS title FROM book_file_writes
    WHERE actor = ? AND ${id ? 'id' : 'book_id'} = ? AND touched > ? ORDER BY touched DESC LIMIT 1`)
    .get(actor, id || bookId, Date.now() - day);
  if (!row) return null;
  const expired = !row.done && row.touched < Date.now() - lease;
  return { id: row.id, title: row.title || '', stage: expired ? 'disconnected' : row.stage, done: expired || Boolean(row.done) };
}

function checkWriteSlot(bookId, id) {
  const active = db.prepare('SELECT id FROM book_file_writes WHERE book_id = ? AND done = 0 AND touched >= ?')
    .get(bookId, Date.now() - lease);
  if (active?.id !== id) throw Object.assign(Error('Book edit in progress'), { code: 'EDIT_IN_PROGRESS' });
}

export function startBookWrite(book, fields, actor) {
  const id = randomUUID();
  if (!canWriteBook(book) || book.size > limit) throw Error('Unsupported book');
  const snapshot = db.transaction(() => {
    checkWriteSlot(book.id);
    if (pendingWrites.has(book.id)) throw Object.assign(Error('Book edit in progress'), { code: 'EDIT_IN_PROGRESS' });
    const { queued, maxQueue } = edits.stats();
    if (queued >= maxQueue) throw serverBusyError('Book write queue full');
    db.prepare('DELETE FROM book_file_writes WHERE touched < ?').run(Date.now() - day);
    if (!getBookById(book.id)) throw Error('Missing book');
    db.prepare("INSERT INTO book_file_writes(id, book_id, actor, stage, touched) VALUES (?, ?, ?, 'waiting', ?)")
      .run(id, book.id, actor, Date.now());
    // Freeze the cover too, even if a newer catalog edit arrives while queued.
    // Metadata stays pending until file staging and swap succeed (no DB-before-disk divergence).
    return {
      revision: revision(book.id),
      fields: fields.coverOverride === undefined ? { ...fields, coverOverride: getCoverOverride(book.id) ?? null } : fields
    };
  }).immediate();
  function report(stage, done = false) {
    const now = Date.now();
    const result = db.prepare('UPDATE book_file_writes SET stage = coalesce(?, stage), done = ?, touched = ? WHERE id = ? AND done = 0 AND touched >= ?')
      .run(stage, Number(done), now, id, now - lease);
    if (!result.changes) throw Error('Expired write');
  }
  const heartbeat = setInterval(() => {
    try { report(null); } catch { /* Recheck lease before replacing the file. */ }
  }, 30000);
  const task = editBookFile(book, snapshot.fields, true, report, id, snapshot.revision).catch(error => {
    const denied = ['EACCES', 'EPERM', 'EROFS'].includes(error.code);
    try {
      report(denied ? 'denied' : error.code === 'ENOSPC' ? 'diskFull' : 'fileError', true);
    } catch { /* Lease already expired or write already finalized. */ }
    throw error;
  }).finally(() => clearInterval(heartbeat));
  return { id, task };
}

export function editBookFile(book, fields, write, report = () => {}, jobId, queuedRevision) {
  const pending = pendingWrites.get(book.id);
  if (write && pending) {
    if (isDeepStrictEqual(fields, pending.fields)) {
      report('waiting');
      return pending.task;
    }
    return Promise.reject(Object.assign(Error('Book edit in progress'), { code: 'EDIT_IN_PROGRESS' }));
  }
  let initialRevision;
  try { initialRevision = write ? queuedRevision ?? revision(book.id) : null; }
  catch (error) { return Promise.reject(error); }
  const task = (write ? edits : deliveries).run(async () => {
    if (!['fb2', 'epub'].includes(book.ext) || book.size > limit) throw Error('Unsupported book');
    const { coverOverride, ...meta } = fields;
    meta.cover = coverOverride === undefined ? getCoverOverride(book.id) : coverOverride;
    if (!write) return transform(await readBookBufferForDelivery(book), book.ext, meta);
    if (jobId) report('preparing');
    if (!canWriteBook(book)) throw Error('Unsupported source');
    const resolve = book.archiveName ? resolveBookArchivePath : looseFolderBookPath;
    const file = resolve(book);
    const before = await checkFile(book, file);
    const suffix = Date.now() + '-' + randomUUID();
    const tmp = path.join(path.dirname(file), '.' + suffix + '.tmp');
    let token, stagedStat, replaced = false;
    try {
      const size = await runBackground(new URL('./book-write-process.js', import.meta.url), {
        file, tmp, mode: before.mode, meta,
        book: { ext: book.ext, fileName: book.fileName, archiveName: book.archiveName }
      }, stage => report(stage));
      stagedStat = await fs.lstat(tmp);
      report('saving');
      await checkFile(book, file);
      const stagedHash = await hashFile(tmp);
      if (revision(book.id) !== initialRevision) throw Error('Book changed');
      token = beginSwap(book.id, file, stagedStat, size, fields, jobId, { tmpPath: tmp, stagedHash });
      finishSwap({
        token,
        bookId: book.id,
        file,
        tmpPath: tmp,
        size,
        pendingFields: fields,
        jobId,
        validateBeforeRename: () => {
          checkWriteSlot(book.id, jobId);
          if (revision(book.id) !== initialRevision) throw Error('Book changed');
          const current = getBookById(book.id);
          const now = lstatSync(file);
          if (!current || current.fileName !== book.fileName || current.ext !== book.ext || resolve(current) !== file ||
              now.ino !== before.ino || now.dev !== before.dev || now.ctimeMs !== before.ctimeMs || now.size !== before.size) {
            throw Error('Book changed');
          }
        },
        onRenamed: () => {
          replaced = true;
        }
      });
      invalidateSwapCaches(book, file);
    } catch (error) {
      if (token && !replaced) forgetSwap(token);
      throw error;
    } finally {
      if (!replaced && stagedStat) {
        const live = await fs.lstat(tmp).catch(() => null);
        if (live && live.dev === stagedStat.dev && live.ino === stagedStat.ino &&
            live.size === stagedStat.size && live.ctimeMs === stagedStat.ctimeMs) {
          await fs.unlink(tmp).catch(() => {});
        }
      }
    }
  });
  if (!write) return task;
  const result = task.finally(() => pendingWrites.delete(book.id));
  pendingWrites.set(book.id, { fields, task: result });
  return result;
}
