import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ZipArchive } from 'archiver';
import { listArchiveFiles, readArchiveEntryBuffer } from '../src/archives.js';

async function writeZip(filePath, entries) {
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(filePath);
    const zip = new ZipArchive();
    out.on('close', resolve);
    zip.on('error', reject);
    zip.pipe(out);
    for (const [name, content] of Object.entries(entries)) zip.append(content, { name });
    zip.finalize();
  });
}

test('a ZIP replaced at the same path within the directory-cache TTL is re-listed and re-read', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-cache-replace-'));
  const zipPath = path.join(dir, 'books.zip');
  try {
    await writeZip(zipPath, { 'old.fb2': '<FictionBook>OLD-BOOK-CONTENT</FictionBook>' });
    assert.deepEqual((await listArchiveFiles(zipPath)).map((e) => e.path), ['old.fb2']);
    assert.equal((await readArchiveEntryBuffer(zipPath, 'old.fb2')).toString('utf8'), '<FictionBook>OLD-BOOK-CONTENT</FictionBook>');

    await writeZip(zipPath, { 'new.fb2': '<FictionBook>NEW-BOOK-CONTENT-LONGER</FictionBook>' });
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(zipPath, future, future); // ensure a distinct mtime fingerprint even on coarse filesystems

    assert.deepEqual((await listArchiveFiles(zipPath)).map((e) => e.path), ['new.fb2'],
      'cached directory must be invalidated when the archive file changes');
    assert.equal((await readArchiveEntryBuffer(zipPath, 'new.fb2')).toString('utf8'), '<FictionBook>NEW-BOOK-CONTENT-LONGER</FictionBook>');
    await assert.rejects(() => readArchiveEntryBuffer(zipPath, 'old.fb2'), 'old entry must not be served from new bytes');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
