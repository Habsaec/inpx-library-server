import test from 'node:test';
import assert from 'node:assert/strict';
import { uniqueNameInFolder, uniqueAttachmentName } from '../src/routes/download.js';

test('generated numeric filename suffixes are reserved and never collide with later natural names', () => {
  const used = new Map();
  const zipNames = ['Book.fb2', 'Book.fb2', 'Book (1).fb2', 'Book (1).fb2']
    .map((name) => uniqueNameInFolder(used, 'Author', name));
  assert.equal(zipNames[0], 'Book.fb2');
  assert.equal(zipNames[1], 'Book (1).fb2');
  assert.equal(new Set(zipNames).size, zipNames.length);

  const mailUsed = new Map();
  const mailNames = ['Book.epub', 'Book.epub', 'Book (1).epub']
    .map((name) => uniqueAttachmentName(mailUsed, name));
  assert.equal(mailNames[0], 'Book.epub');
  assert.equal(mailNames[1], 'Book (1).epub');
  assert.equal(new Set(mailNames).size, mailNames.length);
});
