import { closeSync, createReadStream, fsyncSync, lstatSync, openSync, renameSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { db } from '../db.js';
import { getBookById, updateBookMetadata } from '../inpx.js';
import { resolveBookArchivePath, looseFolderBookPath } from '../fb2.js';
import { invalidateArchiveReadCache } from '../archives.js';
import { clearKosyncXmlCache } from './kosync-position-bridge.js';
import { clearPageDataCache } from './cache.js';
import { invalidateCoverThumbCaches } from './cover.js';
import { clearCardHtmlCache } from '../templates/shared.js';
import { invalidateBookDetails } from '../routes/library/book-media.js';
import { broadcastBookEdited } from './cluster-ipc.js';

const IGNORABLE_DIR_FSYNC_CODES = new Set(['EPERM', 'EINVAL', 'EISDIR', 'EBADF', 'ENOTSUP', 'ENOSYS', 'EACCES']);
const IGNORABLE_FILE_FSYNC_CODES = new Set(['EPERM', 'EINVAL', 'EBADF', 'ENOTSUP', 'ENOSYS', 'EACCES']);

function identity(stat) {
  // ctime changes on rename. Compare the staged inode, not just its length.
  if (!stat.isFile() || stat.nlink !== 1) throw Error('Unsafe staged book');
  return JSON.stringify([stat.dev, stat.ino, stat.size, stat.mtimeMs]);
}

export function hashFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function fsyncFileBestEffort(filePath) {
  if (!filePath) return;
  let fd;
  try {
    fd = openSync(filePath, 'r+');
    fsyncSync(fd);
  } catch (err) {
    if (!IGNORABLE_FILE_FSYNC_CODES.has(err?.code)) throw err;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export function fsyncDirBestEffort(dirPath) {
  if (!dirPath) return;
  let fd;
  try {
    fd = openSync(dirPath, 'r');
    fsyncSync(fd);
  } catch (err) {
    if (!IGNORABLE_DIR_FSYNC_CODES.has(err?.code)) {
      console.warn('[book-swap] parent dir fsync warning:', err.code || err.message);
    }
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function serializePendingFields(fields) {
  if (!fields) return null;
  return {
    ...fields,
    coverOverride: Buffer.isBuffer(fields.coverOverride)
      ? fields.coverOverride.toString('base64')
      : fields.coverOverride
  };
}

function deserializePendingFields(fields) {
  if (!fields) return null;
  const copy = { ...fields };
  if (typeof copy.coverOverride === 'string') {
    copy.coverOverride = Buffer.from(copy.coverOverride, 'base64');
  }
  return copy;
}

function isSafeSwapTmpPath(tmpPath, file) {
  if (typeof tmpPath !== 'string' || !tmpPath || typeof file !== 'string' || !file) return false;
  const resolvedTmp = path.resolve(tmpPath);
  const resolvedFile = path.resolve(file);
  if (resolvedTmp === resolvedFile || (process.platform === 'win32' &&
      resolvedTmp.toLowerCase() === resolvedFile.toLowerCase())) return false;
  return path.dirname(resolvedTmp) === path.dirname(resolvedFile) && path.basename(resolvedTmp).endsWith('.tmp');
}

async function removeStagedFile(tmpPath, file, stagedIdentity, stagedHash) {
  if (!isSafeSwapTmpPath(tmpPath, file) || !stagedIdentity) return;
  try {
    if (identity(await fs.lstat(tmpPath)) !== stagedIdentity) return;
    if (stagedHash && await hashFile(tmpPath) !== stagedHash) return;
    if (identity(lstatSync(tmpPath)) === stagedIdentity) await fs.unlink(tmpPath);
  } catch { /* Missing, replaced or inaccessible. Never guess ownership. */ }
}

export function revision(id) {
  const row = db.prepare(`SELECT b.*, o.fields AS overrides, c.revision AS coverRevision, w.titles AS workTitles FROM books b
    LEFT JOIN book_cover_overrides c ON c.book_id = b.id
    LEFT JOIN book_works w ON w.book_id = b.id
    LEFT JOIN book_metadata_overrides o ON o.book_id = b.id
    WHERE b.id = ? AND b.deleted = 0`).get(id);
  if (!row) throw Error('Missing book');
  return createHash('sha256').update(JSON.stringify(row)).digest('hex');
}

// Commit independently before the filesystem change. Store the full id inside JSON
// because INPX keys can contain embedded NULs.
export function beginSwap(bookId, file, staged, size, fields, jobId, { tmpPath = null, stagedHash = null } = {}) {
  const token = randomUUID();
  const stagedIdentity = identity(staged);
  const pendingFields = serializePendingFields(fields);
  const intent = {
    bookId,
    file,
    tmpPath: tmpPath || null,
    staged: stagedIdentity,
    stagedIdentity,
    stagedHash: stagedHash || null,
    size,
    jobId: jobId || null,
    revision: revision(bookId),
    pendingFields,
    fields: pendingFields,
    state: 'staged'
  };
  db.prepare('INSERT INTO book_swaps(token, intent, created) VALUES (?, ?, ?)')
    .run(token, JSON.stringify(intent), Date.now());
  return token;
}

export function forgetSwap(token) {
  return db.prepare('DELETE FROM book_swaps WHERE token = ?').run(token).changes;
}

function commitSwapDbState({ bookId, size, token, pendingFields = null, jobId = null }) {
  if (!forgetSwap(token)) throw Error('Book replacement superseded');
  if (pendingFields) {
    const deserialized = deserializePendingFields(pendingFields);
    if (!updateBookMetadata(bookId, deserialized)) throw Error('Book edit failed');
  }
  db.prepare('UPDATE books SET size = ? WHERE id = ?').run(size, bookId);
  db.prepare('DELETE FROM book_details_cache WHERE book_id = ?').run(bookId);
  if (jobId) {
    db.prepare("UPDATE book_file_writes SET stage = 'written', done = 1, touched = ? WHERE id = ? AND book_id = ?")
      .run(Date.now(), jobId, bookId);
  }
}

/**
 * Atomically complete a staged book file swap:
 * 1. Ensure `tmpPath` is fsync'd before swap.
 * 2. Persist `book_swaps` (`state='swapping'`) in a short IMMEDIATE tx (after optional pre-rename checks).
 * 3. Execute `renameSync(tmpPath, file)` OUTSIDE any SQLite transaction, followed by best-effort `fsync(parentDir)`.
 * 4. Execute one short SQLite IMMEDIATE tx applying pending metadata + `books.size` + `book_file_writes` completion + `DELETE FROM book_swaps`.
 */
export function finishSwap(arg1, legacySize, legacyToken) {
  if (typeof arg1 !== 'object' || arg1 === null) {
    commitSwapDbState({ bookId: arg1, size: legacySize, token: legacyToken });
    return;
  }
  const {
    token,
    bookId: optBookId,
    file: optFile,
    tmpPath: optTmpPath,
    size: optSize,
    pendingFields: optPendingFields,
    jobId: optJobId,
    validateBeforeRename = null,
    onRenamed = null
  } = arg1;

  let resolvedIntent = null;
  // 1. Ensure staged tmp file is flushed to disk before swap.
  if (optTmpPath) fsyncFileBestEffort(optTmpPath);

  // 2. Validate pre-rename invariants and mark intent state='swapping'.
  db.transaction(() => {
    if (typeof validateBeforeRename === 'function') validateBeforeRename();
    const row = db.prepare('SELECT intent FROM book_swaps WHERE token = ?').get(token);
    if (!row) throw Error('Book replacement superseded');
    const parsed = JSON.parse(row.intent);
    // A book lease does not cover other members of the same archive.
    // Claim the physical target inside this IMMEDIATE transaction, through commit or recovery.
    const key = name => process.platform === 'win32' ? path.resolve(name).toLowerCase() : path.resolve(name);
    if (optBookId && optBookId !== parsed.bookId) throw Error('Changed book id');
    if (optTmpPath && parsed.tmpPath && optTmpPath !== parsed.tmpPath) throw Error('Changed staging path');
    if (optFile && optFile !== parsed.file) throw Error('Changed book path');
    for (const other of db.prepare('SELECT intent FROM book_swaps WHERE token <> ?').iterate(token)) {
      const active = JSON.parse(other.intent);
      if (active.state === 'swapping' && key(active.file) === key(parsed.file)) {
        throw Object.assign(Error('Book edit in progress'), { code: 'EDIT_IN_PROGRESS' });
      }
    }
    if (revision(parsed.bookId) !== parsed.revision) throw Error('Book changed');
    parsed.state = 'swapping';
    db.prepare('UPDATE book_swaps SET intent = ? WHERE token = ?').run(JSON.stringify(parsed), token);
    resolvedIntent = parsed;
  }).immediate();

  const bookId = optBookId ?? resolvedIntent.bookId;
  const file = optFile ?? resolvedIntent.file;
  const tmpPath = optTmpPath ?? resolvedIntent.tmpPath;
  const size = optSize ?? resolvedIntent.size;
  const jobId = optJobId !== undefined ? optJobId : (resolvedIntent.jobId ?? null);
  const pendingFields = optPendingFields !== undefined
    ? optPendingFields
    : (resolvedIntent.pendingFields !== undefined ? resolvedIntent.pendingFields : (resolvedIntent.fields ?? null));

  if (!optTmpPath && tmpPath) fsyncFileBestEffort(tmpPath);

  // 3. Perform filesystem rename OUTSIDE SQLite write lock, then best-effort parent dir fsync.
  if (tmpPath && file) {
    if (identity(lstatSync(tmpPath)) !== resolvedIntent.stagedIdentity) throw Error('Changed staging file');
    renameSync(tmpPath, file);
    if (typeof onRenamed === 'function') onRenamed();
    fsyncDirBestEffort(path.dirname(file));
  }

  // 4. Commit DB metadata, size, write-status, and remove book_swaps row in one short IMMEDIATE tx.
  db.transaction(() => {
    // A newer catalog edit wins even in the rename-to-commit window.
    const fields = revision(bookId) === resolvedIntent.revision ? pendingFields : null;
    commitSwapDbState({ bookId, size, token, pendingFields: fields, jobId });
  }).immediate();
}

export function invalidateSwapCaches(book, file, { broadcast = false } = {}) {
  if (book?.archiveName && file) invalidateArchiveReadCache(file);
  clearKosyncXmlCache();
  if (book?.id) {
    invalidateBookDetails(book.id);
    invalidateCoverThumbCaches(book.id).catch(() => {});
  }
  clearPageDataCache();
  clearCardHtmlCache();
  if (broadcast && book?.id) {
    try { broadcastBookEdited({ bookId: book.id, file: file || '' }); } catch { /* peers refresh lazily */ }
  }
}

// Multiple HTTP workers may start together. Never replay a rename, delete a live book file,
// or apply old metadata to a newer catalog entry.
export async function recoverBookSwaps(checkFile, { leaseMs = 120000 } = {}) {
  let recovered = 0;
  for (const { token } of db.prepare('SELECT token FROM book_swaps').all()) {
    try {
      const row = db.prepare('SELECT intent, created FROM book_swaps WHERE token = ?').get(token);
      if (!row) continue;
      const parsed = JSON.parse(row.intent);
      const { bookId, file, tmpPath = null, size, jobId = null, revision: expected } = parsed;
      const stagedIdentity = parsed.stagedIdentity || parsed.staged || null;
      const stagedHash = parsed.stagedHash || null;
      const pendingFields = parsed.pendingFields !== undefined ? parsed.pendingFields : (parsed.fields ?? null);

      const book = getBookById(bookId);
      const resolve = book?.archiveName ? resolveBookArchivePath : looseFolderBookPath;
      if (!book || resolve(book) !== file) throw Error('Changed book path');

      const fileStat = await checkFile(book, file);
      const currentIdentity = identity(fileStat);
      const matchedByIdentity = Boolean(stagedIdentity && currentIdentity === stagedIdentity);
      let matchedByHash = false;
      if (!matchedByIdentity && stagedHash) {
        try {
          matchedByHash = (await hashFile(file)) === stagedHash;
        } catch {
          matchedByHash = false;
        }
      }

      if (!matchedByIdentity && !matchedByHash) {
        // Another worker may still be between staging and rename.
        if (Date.now() - row.created > leaseMs) {
          await removeStagedFile(tmpPath, file, stagedIdentity, stagedHash);
          if (forgetSwap(token)) {
            console.warn('[book-swap] Unconfirmed replacement, catalog unchanged', token);
          }
        }
        continue;
      }

      const applied = db.transaction(() => {
        if (!db.prepare('SELECT 1 FROM book_swaps WHERE token = ?').get(token)) return false;
        if (resolve(getBookById(bookId)) !== file) {
          throw Error('Changed book or file');
        }
        const liveStat = lstatSync(file);
        if (matchedByIdentity) {
          if (identity(liveStat) !== stagedIdentity) throw Error('Changed book or file');
        } else if (liveStat.size !== fileStat.size || liveStat.mtimeMs !== fileStat.mtimeMs) {
          throw Error('Changed book or file');
        }
        const fields = revision(bookId) === expected ? pendingFields : null;
        commitSwapDbState({ bookId, size, token, pendingFields: fields, jobId });
        return true;
      }).immediate();

      if (applied) {
        await removeStagedFile(tmpPath, file, stagedIdentity, stagedHash);
        if (book.archiveName) invalidateArchiveReadCache(file);
        clearKosyncXmlCache();
        invalidateBookDetails(book.id);
        clearPageDataCache();
        clearCardHtmlCache();
        await invalidateCoverThumbCaches(book.id).catch(() => {});
        try { broadcastBookEdited({ bookId: book.id, file }); } catch { /* peers refresh lazily */ }
        recovered++;
      }
    } catch (error) {
      console.warn('[book-swap] Reconciliation pending', token, error.code || error.message);
    }
  }
  return recovered;
}
