import fs from 'node:fs/promises';
import { constants, renameSync, lstatSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { db } from '../db.js';
import { editArchive } from './book-archive-edit.js';
import { invalidateArchiveReadCache } from '../archives.js';
import { resolveBookArchivePath, looseFolderBookPath, readBookBufferForDelivery } from '../fb2.js';
import { getSourceRoot, getBookById, updateBookMetadata } from '../inpx.js';
import { getCoverOverride } from './cover.js';
import { createTaskLimiter } from './heavy-task-limiter.js';
import { clearKosyncXmlCache } from './kosync-position-bridge.js';

const limit = 48 * 1024 * 1024;
// Rewriting a large archive can take minutes. Keep ordinary downloads independent.
const deliveries = createTaskLimiter({ name: 'edited-download', max: 1, maxQueue: 4, timeoutMs: 30000 });
const edits = createTaskLimiter({ name: 'book-edit', max: 1, maxQueue: 3, timeoutMs: 30000 });

export function canWriteBook(book) {
  return ['fb2', 'epub'].includes(book.ext) &&
    (book.archiveName ? /\.(zip|7z)$/i.test(book.archiveName) :
      path.extname(looseFolderBookPath(book) || '').toLowerCase() === '.' + book.ext);
}

async function transform(data, ext, fields) {
  if (!data.length || data.length > limit) throw Error('Invalid size');
  const worker = new Worker(new URL('./book-edit-worker.js', import.meta.url), {
    workerData: { job: 'edit-book', data, ext, fields },
    resourceLimits: { maxOldGenerationSizeMb: 384 }
  });
  let timer;
  try {
    const result = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(Error('Edit timeout')), 60000);
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', () => reject(Error('Worker exited')));
    });
    if (!result.length || result.length > limit) throw Error('Invalid output size');
    return Buffer.from(result.buffer, result.byteOffset, result.byteLength);
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}

async function writeNew(name, bytes, mode) {
  const file = await fs.open(name, 'wx', 0o600);
  try {
    await file.writeFile(bytes);
    if (mode) await file.chmod(mode & 0o777);
    await file.sync();
  } finally {
    await file.close();
  }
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

export function editBookFile(book, fields, write) {
  return edits.run(async () => {
    if (!['fb2', 'epub'].includes(book.ext) || book.size > limit) throw Error('Unsupported book');
    const { coverOverride, ...meta } = fields;
    meta.cover = coverOverride === undefined ? getCoverOverride(book.id) : coverOverride;
    if (!write) return transform(await readBookBufferForDelivery(book), book.ext, meta);
    if (!canWriteBook(book)) throw Error('Unsupported source');
    const resolve = book.archiveName ? resolveBookArchivePath : looseFolderBookPath;
    const file = resolve(book);
    const before = await checkFile(book, file);
    const convert = data => transform(data, book.ext, meta);
    const suffix = Date.now() + '-' + randomUUID();
    const backup = file + '.' + suffix + '.bak';
    const tmp = path.join(path.dirname(file), '.' + suffix + '.tmp');
    try {
      let size;
      if (book.archiveName) {
        size = await editArchive(file, tmp, book, convert, limit);
        const handle = await fs.open(tmp, 'r+');
        try {
          await handle.chmod(before.mode & 0o777);
          await handle.sync();
        } finally { await handle.close(); }
      } else {
        const bytes = await convert(await fs.readFile(file));
        size = bytes.length;
        await writeNew(tmp, bytes, before.mode);
      }
      await fs.copyFile(file, backup, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      const saved = await fs.open(backup, 'r+');
      try { await saved.sync(); } finally { await saved.close(); }
      await checkFile(book, file);
      // Serialize the final checks and rename with catalog writers. A failed rename rolls back SQL.
      db.transaction(() => {
        const current = getBookById(book.id);
        const now = lstatSync(file);
        if (!current || current.fileName !== book.fileName || current.ext !== book.ext || resolve(current) !== file || now.ino !== before.ino ||
            now.dev !== before.dev || now.ctimeMs !== before.ctimeMs || now.size !== before.size ||
            !updateBookMetadata(book.id, fields)) throw Error('Book changed');
        db.prepare('UPDATE books SET size = ? WHERE id = ?').run(size, book.id);
        db.prepare('DELETE FROM book_details_cache WHERE book_id = ?').run(book.id);
        renameSync(tmp, file);
      }).immediate();
      if (book.archiveName) invalidateArchiveReadCache(file);
      clearKosyncXmlCache();
      return path.basename(backup);
    } finally {
      await fs.unlink(tmp).catch(() => {});
    }
  });
}
