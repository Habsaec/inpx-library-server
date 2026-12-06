/**
 * Unit tests for `src/conversion.js`: format resolution, native/extra-file passthrough,
 * FB2.ZIP packaging, and error branches (BOOK_FILE_MISSING, FB2CNG_NOT_CONFIGURED).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from '../src/config.js';
import { initDb, db } from '../src/db.js';
import { resolveDownload, convertForPreview, getFormatMimeType } from '../src/conversion.js';

const SAMPLE_FB2 = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">
  <description><title-info><book-title>Тест конвертации</book-title></title-info></description>
  <body><section><p>Абзац текста.</p></section></body>
</FictionBook>`;

test('resolveDownload handles fb2, fb2zip, native formats, extra files and error branches', async (t) => {
  initDb();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-conv-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.writeFileSync(path.join(dir, 'novel.fb2'), SAMPLE_FB2, 'utf8');
  fs.writeFileSync(path.join(dir, 'manual.pdf'), Buffer.from('%PDF-1.4\n%test\n'));
  fs.writeFileSync(path.join(dir, 'novel.pdf'), Buffer.from('%PDF-1.4\n%extra\n'));

  db.exec('DELETE FROM sources WHERE id = 1');
  db.prepare(`INSERT INTO sources (id, name, type, path, enabled) VALUES (1, 'conv-src', 'folder', ?, 1)`).run(dir);
  db.prepare(`INSERT OR REPLACE INTO book_files (book_id, ext, file_name, size) VALUES ('s1:1', 'pdf', 'novel', 16)`).run();

  const fb2Book = {
    id: 's1:1',
    title: 'Тест конвертации',
    authors: 'Автор',
    ext: 'fb2',
    fileName: 'novel',
    archiveName: '',
    size: SAMPLE_FB2.length,
    sourceId: 1
  };

  // 1. Plain FB2 and skipFb2DeliveryProcessing
  const fb2 = await resolveDownload(fb2Book, 'fb2');
  assert.equal(fb2.format, 'fb2');
  assert.equal(fb2.mimeType, getFormatMimeType('fb2'));
  assert.ok(Buffer.isBuffer(fb2.content) && fb2.content.toString('utf8').includes('Абзац текста.'));

  const fb2Raw = await resolveDownload(fb2Book, 'fb2', { skipFb2DeliveryProcessing: true });
  assert.equal(fb2Raw.format, 'fb2');
  assert.ok(fb2Raw.content.toString('utf8').includes('Абзац текста.'));

  // 2. FB2.ZIP wraps the FB2 into a valid ZIP archive
  const fb2Zip = await resolveDownload(fb2Book, 'fb2zip');
  assert.equal(fb2Zip.format, 'fb2zip');
  assert.equal(fb2Zip.mimeType, getFormatMimeType('fb2zip'));
  assert.equal(fb2Zip.content.subarray(0, 2).toString('ascii'), 'PK');

  // 3. Extra stored format (Calibre-style PDF alongside FB2) served as-is without converter
  const extraPdf = await resolveDownload(fb2Book, 'pdf');
  assert.equal(extraPdf.format, 'pdf');
  assert.equal(extraPdf.content.toString('ascii'), '%PDF-1.4\n%extra\n');

  // 4. Native non-FB2 format (PDF) served as-is
  const pdfBook = {
    id: 's1:2',
    title: 'Руководство',
    authors: 'Автор',
    ext: 'pdf',
    fileName: 'manual',
    archiveName: '',
    size: 16,
    sourceId: 1
  };
  const pdf = await resolveDownload(pdfBook, 'pdf');
  assert.equal(pdf.format, 'pdf');
  assert.equal(pdf.mimeType, getFormatMimeType('pdf'));
  assert.ok(pdf.content.toString('ascii').startsWith('%PDF-1.4'));

  // 5. Missing book file on disk throws BOOK_FILE_MISSING
  const missingBook = { ...fb2Book, id: 's1:3', fileName: 'does-not-exist', extraFiles: [] };
  await assert.rejects(() => resolveDownload(missingBook, 'fb2'), (err) => err?.code === 'BOOK_FILE_MISSING');

  // 6. Without fb2cngPath: resolveDownload falls back to native fb2, convertForPreview throws FB2CNG_NOT_CONFIGURED
  const prevPath = config.fb2cngPath;
  config.fb2cngPath = '';
  try {
    const fallback = await resolveDownload({ ...fb2Book }, 'epub2');
    assert.equal(fallback.format, 'fb2');
    await assert.rejects(
      () => convertForPreview({ buffer: Buffer.from(SAMPLE_FB2), format: 'epub2' }),
      (err) => err?.code === 'ENOENT' || err?.code === 'FB2CNG_NOT_CONFIGURED'
    );
  } finally {
    config.fb2cngPath = prevPath;
  }
});
