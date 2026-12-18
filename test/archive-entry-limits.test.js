import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { spawnSync } from 'node:child_process';
import zlib from 'node:zlib';
import { ZipArchive } from 'archiver';
import { initDb, db, addSource } from '../src/db.js';
import {
  ARCHIVE_ENTRY_TOO_LARGE,
  isTransientArchiveError,
  readArchiveEntryBuffer,
  readZipEntryFromBuffer
} from '../src/archives.js';
import { readBookBuffer } from '../src/fb2.js';
import { getSevenZipBinary } from '../src/seven-zip.js';
import { serverBusyError } from '../src/services/heavy-task-limiter.js';

initDb();

/** Minimal ZIP builder: lets a test lie in the `uncompressedSize` header field. */
function buildStoredZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const method = entry.method ?? 0;
    const data = entry.data;
    const body = method === 8 ? zlib.deflateRawSync(data) : data;
    const declaredSize = entry.uncompressedSize ?? data.length;
    const crc = zlib.crc32(data) >>> 0;
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(declaredSize, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    localParts.push(local, body);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(declaredSize, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centralParts.push(central);
    offset += local.length + body.length;
  }
  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function buildArchive(entries) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const sink = new Writable({
      write(chunk, _enc, cb) { chunks.push(chunk); cb(); }
    });
    const zip = new ZipArchive({ zlib: { level: 6 } });
    zip.on('error', reject);
    sink.on('finish', () => resolve(Buffer.concat(chunks)));
    zip.pipe(sink);
    for (const { name, data } of entries) zip.append(data, { name });
    zip.finalize();
  });
}

test('streamed entry limit ignores a lying ZIP header', async () => {
  const payload = Buffer.alloc(4096, 0x41);
  const nested = buildStoredZip([
    { name: '65.fb2', data: payload, method: 8, uncompressedSize: 1 }
  ]);
  await assert.rejects(
    readZipEntryFromBuffer(nested, '65.fb2', { maxBytes: 1024 }),
    (error) => error?.code === ARCHIVE_ENTRY_TOO_LARGE
  );
});

test('in-memory ZIP entry lookup normalizes Windows backslash names', async () => {
  const payload = Buffer.from('<FictionBook><body>backslash entry</body></FictionBook>');
  // Some Windows-made ZIPs store the entry name with '\' although the ZIP spec uses '/'.
  const nested = buildStoredZip([{ name: 'sub\\book.fb2', data: payload }]);
  const buffer = await readZipEntryFromBuffer(nested, 'sub/book.fb2');
  assert.deepEqual(buffer, payload);
});

test('transient archive failures are not classifiable as a missing ZIP entry', () => {
  assert.equal(isTransientArchiveError(serverBusyError('queue is full')), true);
  assert.equal(isTransientArchiveError(new Error('7z: таймаут извлечения (1 с)')), true);
  assert.equal(isTransientArchiveError(new Error('7z entry too large (>100 MB)')), true);
  assert.equal(isTransientArchiveError(new Error('Book file not found in archive: 1.fb2')), false);
  assert.equal(isTransientArchiveError(new Error('Book file not found in archive: timeout.fb2')), false);
  assert.equal(isTransientArchiveError(new Error('Book file not found in archive: too large stories.fb2')), false);
});

test('a BZIP2-compressed nested ZIP entry is read through the 7z fallback', async (t) => {
  let bin;
  try {
    bin = getSevenZipBinary();
  } catch {
    t.skip('7z binary is not available');
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nested-bzip2-'));
  let source;
  try {
    const fb2 = '<?xml version="1.0"?><FictionBook><description><title-info><book-title>Bzip nested</book-title></title-info></description><body><section><p>ok</p></section></body></FictionBook>';
    fs.writeFileSync(path.join(dir, '123.fb2'), fb2);
    const innerPath = path.join(dir, 'inner-123.zip');
    const created = spawnSync(
      bin,
      ['a', '-tzip', '-mm=BZip2', innerPath, path.join(dir, '123.fb2')],
      { windowsHide: true }
    );
    assert.equal(created.status, 0, String(created.stderr || created.stdout));
    const inner = fs.readFileSync(innerPath);
    fs.rmSync(innerPath, { force: true });
    fs.rmSync(path.join(dir, '123.fb2'), { force: true });

    fs.writeFileSync(
      path.join(dir, 'f.fb2-100-200.zip'),
      await buildArchive([{ name: '123.zip', data: inner }])
    );
    source = addSource({ name: 'Nested BZIP2', type: 'folder', path: dir, fastScan: true });
    const buffer = await readBookBuffer({
      sourceId: source.id,
      archiveName: 'online.zip',
      fileName: '123',
      ext: 'fb2'
    });
    assert.match(buffer.toString('utf8'), /Bzip nested/);
  } finally {
    if (source) db.prepare('DELETE FROM sources WHERE id = ?').run(source.id);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readArchiveEntryBuffer enforces the streamed limit for direct ZIP entries too', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zip-lie-direct-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const zipPath = path.join(dir, 'lie.zip');
  fs.writeFileSync(
    zipPath,
    buildStoredZip([{ name: 'a.fb2', data: Buffer.alloc(4096, 0x42), method: 8, uncompressedSize: 1 }])
  );
  await assert.rejects(
    readArchiveEntryBuffer(zipPath, 'a.fb2', { maxBytes: 1024 }),
    (error) => error?.code === ARCHIVE_ENTRY_TOO_LARGE
  );
});
