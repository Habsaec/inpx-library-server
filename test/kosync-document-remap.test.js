import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { initDb } from '../src/db.js';
import {
  partialMd5, rememberKosyncDocument, getKosyncDocument, getKosyncDocumentBookId
} from '../src/kosync.js';

test('a re-downloaded KOSync document follows the book to its new id after reindex', () => {
  initDb();
  const buf = crypto.randomBytes(4096);
  const document = partialMd5(buf);
  rememberKosyncDocument('old-source:1', buf, 'fb2');
  assert.equal(getKosyncDocumentBookId(document), 'old-source:1');

  rememberKosyncDocument('new-source:1', buf, 'fb2');
  assert.equal(getKosyncDocumentBookId(document), 'new-source:1',
    'downloading the same file bytes again must repoint the document hash to the current book id');
  assert.equal(getKosyncDocument(document).format, 'fb2', 'the already known format is kept');

  // A format remembered as empty is still filled by a later download with a known format.
  const otherBuf = crypto.randomBytes(2048);
  const otherDoc = partialMd5(otherBuf);
  rememberKosyncDocument('first-book', otherBuf);
  rememberKosyncDocument('second-book', otherBuf, 'epub');
  assert.deepEqual(getKosyncDocument(otherDoc), { bookId: 'second-book', format: 'epub' });
});
