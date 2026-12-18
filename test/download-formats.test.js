import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getAvailableDownloadFormats,
  setDisabledDownloadFormats,
  isDownloadFormatEnabled,
  getConfiguredDownloadFormats
} from '../src/download-formats.js';
import { initDb, db } from '../src/db.js';
import { resolveDownload } from '../src/conversion.js';

test('getAvailableDownloadFormats respects disabled formats for fb2 books', () => {
  setDisabledDownloadFormats(['epub2', 'epub3']);
  const formats = getAvailableDownloadFormats({ ext: 'fb2' });
  assert.ok(formats.includes('fb2'));
  assert.ok(!formats.includes('epub2'));
  assert.ok(!formats.includes('epub3'));
  setDisabledDownloadFormats([]);
});

test('native non-fb2 formats stay available when unrelated formats are disabled', () => {
  setDisabledDownloadFormats(['epub2']);
  const formats = getAvailableDownloadFormats({ ext: 'pdf' });
  assert.deepStrictEqual(formats, ['pdf']);
  setDisabledDownloadFormats([]);
});

test('getConfiguredDownloadFormats always includes fb2', () => {
  const formats = getConfiguredDownloadFormats();
  assert.ok(formats.includes('fb2'));
});

test('isDownloadFormatEnabled ignores unknown format codes', () => {
  setDisabledDownloadFormats(['epub2']);
  assert.strictEqual(isDownloadFormatEnabled('pdf'), true);
  assert.strictEqual(isDownloadFormatEnabled('epub2'), false);
  setDisabledDownloadFormats([]);
});

test('fb2zip is offered for fb2 books without a converter and can be disabled', () => {
  setDisabledDownloadFormats([]);
  assert.ok(getAvailableDownloadFormats({ ext: 'fb2' }).includes('fb2zip'));
  assert.ok(getConfiguredDownloadFormats().includes('fb2zip'));
  assert.deepStrictEqual(getAvailableDownloadFormats({ ext: 'epub' }), ['epub']);
  setDisabledDownloadFormats(['fb2zip']);
  assert.ok(!getAvailableDownloadFormats({ ext: 'fb2' }).includes('fb2zip'));
  assert.ok(getAvailableDownloadFormats({ ext: 'fb2' }).includes('fb2'));
  setDisabledDownloadFormats([]);
});

test('ZIP batch limit is high enough for a full author or series', async () => {
  const { BATCH_DOWNLOAD_MAX, BATCH_ZIP_MAX } = await import('../src/constants.js');
  assert.ok(BATCH_ZIP_MAX >= 2000);
  assert.ok(BATCH_ZIP_MAX > BATCH_DOWNLOAD_MAX);
});

test('disabling the native FB2 format rejects delivery and falls back only to an enabled format', async (t) => {
  initDb();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'disabled-fb2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sample = '<?xml version="1.0"?><FictionBook><body><section><p>x</p></section></body></FictionBook>';
  fs.writeFileSync(path.join(dir, 'novel.fb2'), sample, 'utf8');
  db.exec('DELETE FROM sources WHERE id = 1');
  db.prepare("INSERT INTO sources (id, name, type, path, enabled) VALUES (1, 'disabled-fb2-src', 'folder', ?, 1)").run(dir);
  const book = {
    id: 's1:1', title: 'Disabled format', authors: 'Author', ext: 'fb2', fileName: 'novel',
    archiveName: '', size: sample.length, sourceId: 1
  };
  try {
    setDisabledDownloadFormats(['fb2']);
    const fallback = await resolveDownload(book, 'fb2');
    assert.equal(fallback.format, 'fb2zip', 'a disabled requested format must not fall back to the disabled source format');
    assert.equal(fallback.content.subarray(0, 2).toString('ascii'), 'PK');

    setDisabledDownloadFormats(getConfiguredDownloadFormats());
    await assert.rejects(() => resolveDownload(book, 'fb2'), (err) => err?.code === 'DOWNLOAD_FORMAT_DISABLED');
    await assert.rejects(() => resolveDownload(book, undefined), (err) => err?.code === 'DOWNLOAD_FORMAT_DISABLED');
  } finally {
    setDisabledDownloadFormats([]);
  }
});
