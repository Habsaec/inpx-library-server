import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  initDb, db, createUser, addSource, getSourceById, getReadingPosition
} from '../src/db.js';
import { indexFolder } from '../src/folder-indexer.js';
import { rememberKosyncDocument, partialMd5 } from '../src/kosync.js';
import { bridgeKosyncPositionToReader, clearKosyncXmlCache } from '../src/services/kosync-position-bridge.js';

const USER = 'kosync_reindex_user';

function fb2(paras) {
  return `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0"><description><title-info><book-title>KOSync Reindex</book-title></title-info></description>
<body><section>${paras.map((p) => `<p>${p}</p>`).join('')}</section></body></FictionBook>`;
}

test('KOSync FB2 cache is cleared after folder reindex so new xpointer resolves against new text', async () => {
  initDb();
  if (!db.prepare('SELECT 1 FROM users WHERE username = ?').get(USER)) createUser({ username: USER, password: 'KosyncReindex1!' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kosync-reindex-'));
  const filePath = path.join(dir, 'book.fb2');
  const oldText = fb2(['Old alpha paragraph.', 'Old second paragraph.', 'Old third paragraph with old text.']);
  const newText = fb2(['Old alpha paragraph.', 'Old second paragraph.', 'New third paragraph with changed text.']);
  const source = addSource({ name: 'KOSync reindex', type: 'folder', path: dir });
  try {
    fs.writeFileSync(filePath, oldText, 'utf8');
    await indexFolder(getSourceById(source.id), { incremental: false });
    const beforeBook = db.prepare('SELECT id FROM books WHERE source_id = ?').get(source.id);
    assert.ok(beforeBook, 'folder book indexed');
    clearKosyncXmlCache();
    rememberKosyncDocument(beforeBook.id, Buffer.from(oldText, 'utf8'), 'fb2');
    const document = partialMd5(Buffer.from(oldText, 'utf8'));
    const first = await bridgeKosyncPositionToReader(USER, document, {
      progress: '/FictionBook/body/section[1]/p[2]/text().0', percentage: 0.25, deviceId: 'kobo-reindex'
    });
    assert.equal(first, 'saved');
    assert.match(getReadingPosition(USER, beforeBook.id).textQuote || '', /Old second paragraph/);

    fs.writeFileSync(filePath, newText, 'utf8');
    const future = new Date(Date.now() + 3000);
    fs.utimesSync(filePath, future, future);
    await indexFolder(getSourceById(source.id), { incremental: true });
    const afterBook = db.prepare('SELECT id FROM books WHERE source_id = ?').get(source.id);
    assert.equal(afterBook?.id, beforeBook.id, 'the folder reindex keeps the same book id');

    const second = await bridgeKosyncPositionToReader(USER, document, {
      progress: '/FictionBook/body/section[1]/p[3]/text().0', percentage: 0.5, deviceId: 'kobo-reindex'
    });
    assert.equal(second, 'saved');
    assert.match(getReadingPosition(USER, beforeBook.id).textQuote || '', /New third paragraph/,
      'after reindex the xpointer must resolve against the rewritten FB2, not the cached old body');
  } finally {
    db.prepare('DELETE FROM books WHERE source_id = ?').run(source.id);
    db.prepare('DELETE FROM sources WHERE id = ?').run(source.id);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
