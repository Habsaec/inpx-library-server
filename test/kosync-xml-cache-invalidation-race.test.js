import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initDb, db, createUser, addSource, getSourceById, getReadingPosition, deleteUser } from '../src/db.js';
import { indexFolder } from '../src/folder-indexer.js';
import { rememberKosyncDocument, partialMd5 } from '../src/kosync.js';
import {
  bridgeKosyncPositionToReader, clearKosyncXmlCache,
} from '../src/services/kosync-position-bridge.js';

const USER = 'audit_kosync_race_user';
const fb2 = (paras) => `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0"><description><title-info><book-title>KOSync Race</book-title></title-info></description>
<body><section>${paras.map((p) => `<p>${p}</p>`).join('')}</section></body></FictionBook>`;

test('KOSync XML cache invalidation wins over an in-flight old FB2 read', async () => {
  initDb();
  try { deleteUser(USER); } catch { /* absent */ }
  createUser({ username: USER, password: 'KosyncRace1!' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-kosync-race-'));
  const filePath = path.join(dir, 'book.fb2');
  const oldText = fb2(['Old alpha paragraph.', 'Old second paragraph.', 'Old third paragraph with old text.']);
  const newText = fb2(['Old alpha paragraph.', 'Old second paragraph.', 'New third paragraph with changed text.']);
  const source = addSource({ name: 'audit kosync race', type: 'folder', path: dir });
  try {
    fs.writeFileSync(filePath, oldText, 'utf8');
    await indexFolder(getSourceById(source.id), { incremental: false });
    const book = db.prepare('SELECT id FROM books WHERE source_id = ?').get(source.id);
    clearKosyncXmlCache();
    const buf = Buffer.from(oldText, 'utf8');
    rememberKosyncDocument(book.id, buf, 'fb2');
    const document = partialMd5(buf);

    const origReadFile = fs.promises.readFile;
    let releaseRead;
    const gate = new Promise((resolve) => { releaseRead = resolve; });
    let gated = false;
    fs.promises.readFile = async (...args) => {
      const data = await origReadFile.apply(fs.promises, args);
      if (!gated) { gated = true; await gate; }
      return data;
    };
    try {
      const pending = bridgeKosyncPositionToReader(USER, document, {
        progress: '/FictionBook/body/section[1]/p[2]/text().0', percentage: 0.25, deviceId: 'race',
      });
      while (!gated) await new Promise((resolve) => setImmediate(resolve));
      clearKosyncXmlCache();
      fs.writeFileSync(filePath, newText, 'utf8');
      releaseRead();
      await pending;
      fs.promises.readFile = origReadFile;

      await bridgeKosyncPositionToReader(USER, document, {
        progress: '/FictionBook/body/section[1]/p[3]/text().0', percentage: 0.5, deviceId: 'race',
      });
      const pos = getReadingPosition(USER, book.id);
      assert.match(String(pos.textQuote || ''), /New third paragraph/, 'the next bridge must use the rewritten text');
    } finally {
      fs.promises.readFile = origReadFile;
    }
  } finally {
    clearKosyncXmlCache();
    db.prepare('DELETE FROM reading_positions WHERE username = ?').run(USER);
    db.prepare('DELETE FROM books WHERE source_id = ?').run(source.id);
    db.prepare('DELETE FROM sources WHERE id = ?').run(source.id);
    deleteUser(USER);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
