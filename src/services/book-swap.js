import { lstatSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { db } from '../db.js';
import { getBookById, updateBookMetadata } from '../inpx.js';
import { resolveBookArchivePath, looseFolderBookPath } from '../fb2.js';
import { invalidateArchiveReadCache } from '../archives.js';
import { clearKosyncXmlCache } from './kosync-position-bridge.js';

function identity(stat) {
  // ctime changes on rename. Compare the staged inode, not just its length.
  if (!stat.isFile() || stat.nlink !== 1) throw Error('Unsafe staged book');
  return JSON.stringify([stat.dev, stat.ino, stat.size, stat.mtimeMs]);
}

function revision(id) {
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
export function beginSwap(bookId, file, staged, size, fields, jobId) {
  const token = randomUUID();
  const intent = { bookId, file, staged: identity(staged), size, jobId,
    revision: revision(bookId), fields: jobId ? null : { ...fields, coverOverride: fields.coverOverride?.toString('base64') ?? fields.coverOverride } };
  db.prepare('INSERT INTO book_swaps(token, intent, created) VALUES (?, ?, ?)')
    .run(token, JSON.stringify(intent), Date.now());
  return token;
}

export function forgetSwap(token) {
  return db.prepare('DELETE FROM book_swaps WHERE token = ?').run(token).changes;
}

export function finishSwap(bookId, size, token) {
  if (!forgetSwap(token)) throw Error('Book replacement superseded');
  db.prepare('UPDATE books SET size = ? WHERE id = ?').run(size, bookId);
  db.prepare('DELETE FROM book_details_cache WHERE book_id = ?').run(bookId);
}

export function invalidateSwapCaches(book, file) {
  if (book.archiveName) invalidateArchiveReadCache(file);
  clearKosyncXmlCache();
}

// Multiple HTTP workers may start together. Never replay a rename, delete a file,
// or apply old metadata to a newer catalog entry.
export async function recoverBookSwaps(checkFile) {
  let recovered = 0;
  for (const { token } of db.prepare('SELECT token FROM book_swaps').all()) {
    try {
      const row = db.prepare('SELECT intent, created FROM book_swaps WHERE token = ?').get(token);
      if (!row) continue;
      const { bookId, file, staged, size, jobId, fields, revision: expected } = JSON.parse(row.intent);
      const book = getBookById(bookId);
      const resolve = book?.archiveName ? resolveBookArchivePath : looseFolderBookPath;
      if (!book || resolve(book) !== file) throw Error('Changed book path');
      if (identity(await checkFile(book, file)) !== staged) {
        // Another worker may still be between staging and rename.
        if (Date.now() - row.created > 120000 && forgetSwap(token)) {
          console.warn('[book-swap] Unconfirmed replacement, catalog unchanged', token);
        }
        continue;
      }
      const applied = db.transaction(() => {
        if (!db.prepare('SELECT 1 FROM book_swaps WHERE token = ?').get(token)) return false;
        if (revision(bookId) !== expected || resolve(getBookById(bookId)) !== file ||
            identity(lstatSync(file)) !== staged) throw Error('Changed book or file');
        if (jobId) {
          db.prepare("UPDATE book_file_writes SET stage = 'written', done = 1, touched = ? WHERE id = ? AND book_id = ?")
            .run(Date.now(), jobId, bookId);
        } else {
          if (typeof fields.coverOverride === 'string') fields.coverOverride = Buffer.from(fields.coverOverride, 'base64');
          if (!updateBookMetadata(bookId, fields)) throw Error('Book edit failed');
        }
        finishSwap(bookId, size, token);
        return true;
      }).immediate();
      if (applied) {
        invalidateSwapCaches(book, file);
        recovered++;
      }
    } catch (error) {
      console.warn('[book-swap] Reconciliation pending', token, error.code || error.message);
    }
  }
  return recovered;
}
