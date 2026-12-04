/**
 * Regression for the P0 EPUB path: repacking a 7z-packed EPUB used to write its temporary .7z into
 * the OS temp dir. On a host where the server runtime cannot write there (`runtime\node.exe` → EPERM
 * on %TEMP%) the whole reader endpoint answered 500. The repack must fall back to data/tmp instead.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { getSevenZipBinary } from '../src/seven-zip.js';
import { ensureEpubZipFromBookBuffer } from '../src/epub-seven-zip.js';
import { resetTempDirCache } from '../src/utils/temp-dir.js';

/** A Flibusta-style 7z archive: mimetype + OEBPS tree at the archive root. */
function buildSevenZipEpubFixture(workDir, bin) {
  const srcDir = path.join(workDir, 'book');
  fs.mkdirSync(path.join(srcDir, 'OEBPS'), { recursive: true });
  fs.writeFileSync(path.join(srcDir, 'mimetype'), 'application/epub+zip');
  fs.writeFileSync(path.join(srcDir, 'OEBPS', 'content.opf'), '<?xml version="1.0" encoding="utf-8"?><package/>');
  const sevenPath = path.join(workDir, 'book.7z');
  const res = spawnSync(bin, ['a', '-t7z', sevenPath, 'mimetype', 'OEBPS'], { cwd: srcDir, windowsHide: true });
  assert.equal(res.status, 0, String(res.stderr || res.stdout));
  return fs.readFileSync(sevenPath);
}

test('EPUB repack from a 7z buffer does not depend on a writable OS temp dir', async (t) => {
  let bin;
  try {
    bin = getSevenZipBinary();
  } catch {
    t.skip('7z binary is not available');
    return;
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-epub7z-src-'));
  try {
    const buffer = buildSevenZipEpubFixture(workDir, bin);
    /* A file path used as a directory fails on every platform — same effect as EPERM on %TEMP%. */
    const unusableTemp = path.join(workDir, 'not-a-directory');
    fs.writeFileSync(unusableTemp, '');

    resetTempDirCache();
    t.mock.method(os, 'tmpdir', () => unusableTemp);
    try {
      const out = await ensureEpubZipFromBookBuffer(buffer, {
        id: 's1:epub-temp-fallback',
        archiveName: '',
        fileName: '',
        size: '',
        date: ''
      }, '');
      assert.ok(Buffer.isBuffer(out) && out.length > 0, 'a repacked EPUB buffer is returned');
      assert.equal(out.subarray(0, 2).toString('latin1'), 'PK', 'the result is a ZIP (EPUB)');

      const unzipper = (await import('unzipper')).default || (await import('unzipper'));
      const epub = await unzipper.Open.buffer(out);
      const names = epub.files.map((file) => file.path);
      assert.ok(names.includes('mimetype'), `EPUB mimetype entry present (${names.join(', ')})`);
      assert.ok(names.includes('OEBPS/content.opf'), `EPUB content present (${names.join(', ')})`);
    } finally {
      resetTempDirCache();
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
