/**
 * Unit and integration tests for streaming direct downloads (`openArchiveEntryStream`,
 * `createByteLimitStream`, `resolveDownloadStream`, `GET /download/:id`, and `createPartialMd5Hasher`).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { ZipArchive } from 'archiver';
import express from 'express';
import { initDb, db, setSetting } from '../src/db.js';
import { registerDownloadRoutes } from '../src/routes/download.js';
import {
  openArchiveEntryStream,
  createByteLimitStream,
  clearArchiveReadCaches,
  ARCHIVE_ENTRY_TOO_LARGE
} from '../src/archives.js';
import { resolveDownloadStream } from '../src/conversion.js';
import { downloadLimiter } from '../src/services/heavy-task-limiter.js';
import { partialMd5, createPartialMd5Hasher, getKosyncDocument } from '../src/kosync.js';

function createZipFile(zipPath, entries, { store = false } = {}) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(zipPath);
    const archive = new ZipArchive({ store, zlib: { level: 6 }, forceLocalTime: true });
    out.on('close', resolve);
    out.on('error', reject);
    archive.on('error', reject);
    archive.pipe(out);
    for (const { name, data } of entries) {
      archive.append(Buffer.isBuffer(data) ? data : Buffer.from(data), { name });
    }
    archive.finalize().catch(reject);
  });
}

async function waitForLimiterIdle(timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (downloadLimiter.stats().active > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function collectStream(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on('data', (chunk) => chunks.push(chunk));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

function insertBookRow({ id, title, fileName, archiveName = '', ext = 'fb2', size = 1000, sourceId = 1 }) {
  db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search,
      genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
      ext, date, lang, keywords, lib_rate, source_id
    ) VALUES (?, ?, 'Author Test', 'sf', '', '', ?, '', '', 0, ?, '', '', '', '', ?, ?, ?, ?, 0, ?, '2026-11-01', 'ru', '', 0, ?)
  `).run(id, title, title.toLowerCase(), title.toLowerCase(), fileName, archiveName, size, id, ext, sourceId);
}

test('createPartialMd5Hasher matches partialMd5 across sizes and arbitrary chunk splits', () => {
  for (const size of [0, 17, 1024, 2048, 5000, 25000, 70000]) {
    const buf = Buffer.alloc(size);
    for (let i = 0; i < size; i += 1) buf[i] = (i * 31 + 7) & 0xff;

    const hasher = createPartialMd5Hasher();
    let offset = 0;
    let step = 137;
    while (offset < buf.length) {
      const end = Math.min(buf.length, offset + step);
      hasher.update(buf.subarray(offset, end));
      offset = end;
      step = ((step * 3) % 997) + 19;
    }
    assert.equal(hasher.bytesRead, size);
    if (size === 0) {
      assert.equal(hasher.digest(), '');
    } else {
      assert.equal(hasher.digest(), partialMd5(buf));
    }
  }
});

test('createByteLimitStream aborts oversized streams and destroys source + extraStreams', async () => {
  let extraDestroyed = false;
  const extraStream = {
    destroyed: false,
    on() {},
    destroy() {
      this.destroyed = true;
      extraDestroyed = true;
    }
  };
  let pushed = 0;
  const source = new Readable({
    read() {
      if (pushed >= 10) {
        this.push(null);
        return;
      }
      pushed += 1;
      this.push(Buffer.alloc(1024, 0x41));
    }
  });

  const limited = createByteLimitStream(source, 2500, { extraStreams: [extraStream] });
  await assert.rejects(
    () => collectStream(limited),
    (err) => err?.code === ARCHIVE_ENTRY_TOO_LARGE
  );
  assert.equal(source.destroyed, true, 'source stream must be destroyed on byte limit');
  assert.equal(extraDestroyed, true, 'extra backing stream must be destroyed on byte limit');
});

test('openArchiveEntryStream enforces maxBytes on lying ZIP uncompressedSize and releases FD on abort', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-stream-zip-'));
  t.after(() => {
    clearArchiveReadCaches();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const payload = Buffer.alloc(16 * 1024, 0x61); // 16 KiB of 'a', compresses well
  const zipPath = path.join(tmpDir, 'lying.zip');
  await createZipFile(zipPath, [{ name: 'book.fb2', data: payload }], { store: false });

  // Patch central directory header uncompressedSize (offset +24 from PK\x01\x02) to lie (100 bytes).
  const rawZip = fs.readFileSync(zipPath);
  const cdSig = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
  const cdIdx = rawZip.indexOf(cdSig);
  assert.ok(cdIdx >= 0, 'central directory header found');
  rawZip.writeUInt32LE(100, cdIdx + 24);
  const lyingPath = path.join(tmpDir, 'lying-patched.zip');
  fs.writeFileSync(lyingPath, rawZip);

  const opened = await openArchiveEntryStream(lyingPath, 'book.fb2', { maxBytes: 4096 });
  assert.ok(opened, 'Deflate ZIP entry returns stream');
  await assert.rejects(
    () => collectStream(opened.stream),
    (err) => err?.code === ARCHIVE_ENTRY_TOO_LARGE
  );

  // Also test Store entry declared oversized rejects immediately before opening stream
  const storeZip = path.join(tmpDir, 'store.zip');
  await createZipFile(storeZip, [{ name: 'big.pdf', data: Buffer.alloc(4096, 0x25) }], { store: true });
  await assert.rejects(
    () => openArchiveEntryStream(storeZip, 'big.pdf', { maxBytes: 1024 }),
    (err) => err?.code === ARCHIVE_ENTRY_TOO_LARGE
  );

  // Destroying a ZIP entry stream early must release the underlying OS file handle (unlink succeeds on Windows)
  const abortZip = path.join(tmpDir, 'abort.zip');
  await createZipFile(abortZip, [{ name: 'large.bin', data: Buffer.alloc(256 * 1024, 0x42) }], { store: true });
  const abortOpened = await openArchiveEntryStream(abortZip, 'large.bin');
  assert.ok(abortOpened);
  await new Promise((resolve) => {
    abortOpened.stream.once('close', resolve);
    abortOpened.stream.destroy();
  });
  // Allow fs.ReadStream close event to complete
  await new Promise((resolve) => setTimeout(resolve, 30));
  clearArchiveReadCaches();
  fs.unlinkSync(abortZip);
  assert.equal(fs.existsSync(abortZip), false, 'archive file was unlinked cleanly with no leaked FD');
});

test('openArchiveEntryStream returns null for 7z and PPMd ZIP entries so caller falls back to buffered path', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-stream-fallback-'));
  t.after(() => {
    clearArchiveReadCaches();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. .7z path returns null immediately
  assert.equal(await openArchiveEntryStream(path.join(tmpDir, 'books.7z'), '1.fb2'), null);

  // 2. ZIP entry with compression method 98 (PPMd) returns null
  const zipPath = path.join(tmpDir, 'ppmd-fake.zip');
  await createZipFile(zipPath, [{ name: '1.fb2', data: Buffer.from('<FictionBook/>') }], { store: true });
  const raw = fs.readFileSync(zipPath);
  const cdIdx = raw.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  assert.ok(cdIdx >= 0);
  // Central directory compression method is UInt16LE at offset +10
  raw.writeUInt16LE(98, cdIdx + 10);
  const ppmdPath = path.join(tmpDir, 'ppmd.zip');
  fs.writeFileSync(ppmdPath, raw);

  assert.equal(await openArchiveEntryStream(ppmdPath, '1.fb2'), null);
});

test('streaming GET /download/:id serves byte-identical plain & ZIP files, headers, KOSync, limiter release and fallbacks', async (t) => {
  initDb();
  const booksDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-stream-route-'));
  t.after(() => {
    clearArchiveReadCaches();
    setSetting('overwrite_fb2_info', '0');
    setSetting('fb2_webp_images', 'keep');
    fs.rmSync(booksDir, { recursive: true, force: true });
  });

  const plainFb2 = Buffer.from(
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">' +
    '<description><title-info><book-title>Plain Stream Book</book-title></title-info></description>' +
    '<body><section><p>' + 'Тестовый текст для потокового скачивания. '.repeat(400) + '</p></section></body>' +
    '</FictionBook>',
    'utf8'
  );
  const zipFb2 = Buffer.from(
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">' +
    '<description><title-info><book-title>Zip Stream Book</book-title></title-info></description>' +
    '<body><section><p>' + 'Архивный текст для потокового скачивания. '.repeat(400) + '</p></section></body>' +
    '</FictionBook>',
    'utf8'
  );
  const largePdf = Buffer.alloc(512 * 1024);
  for (let i = 0; i < largePdf.length; i += 1) largePdf[i] = i & 0xff;

  fs.writeFileSync(path.join(booksDir, 'plain.fb2'), plainFb2);
  fs.writeFileSync(path.join(booksDir, 'large.pdf'), largePdf);
  await createZipFile(path.join(booksDir, 'archive.zip'), [{ name: 'zipped.fb2', data: zipFb2 }], { store: false });

  for (const table of ['book_series', 'book_authors', 'books', 'authors', 'series_catalog', 'user_downloads', 'kosync_documents']) {
    db.exec(`DELETE FROM ${table}`);
  }
  db.exec('DELETE FROM sources WHERE id = 1');
  db.prepare(`INSERT INTO sources (id, name, type, path, enabled) VALUES (1, 'src', 'folder', ?, 1)`).run(booksDir);

  insertBookRow({ id: 's1:plain', title: 'Plain Stream Book', fileName: 'plain', ext: 'fb2', size: plainFb2.length });
  insertBookRow({ id: 's1:zip', title: 'Zip Stream Book', fileName: 'zipped', archiveName: 'archive.zip', ext: 'fb2', size: zipFb2.length });
  insertBookRow({ id: 's1:pdf', title: 'Large PDF', fileName: 'large', ext: 'pdf', size: largePdf.length });

  const app = express();
  app.use((req, _res, next) => {
    req.user = { username: 'admin', role: 'admin' };
    next();
  });
  registerDownloadRoutes(app);
  app.use((err, _req, res, _next) => {
    const status = err?.code === 'BOOK_FILE_MISSING' ? 404 : 500;
    res.status(status).send(err?.code || err?.message || 'error');
  });

  const server = await new Promise((resolve) => {
    const listener = http.createServer(app).listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => server.close());
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  // 1. Direct plain file streaming: byte-identical, headers, Content-Length, KOSync hash, downloadLimiter released
  const plainRes = await fetch(`${base}/download/s1:plain?format=fb2`);
  assert.equal(plainRes.status, 200);
  assert.equal(plainRes.headers.get('content-length'), String(plainFb2.length));
  assert.match(plainRes.headers.get('content-disposition') || '', /^attachment;/i);
  assert.match(plainRes.headers.get('cache-control') || '', /no-store/);
  const plainBody = Buffer.from(await plainRes.arrayBuffer());
  assert.deepEqual(plainBody, plainFb2, 'plain file download must be byte-identical');
  await waitForLimiterIdle();
  assert.equal(downloadLimiter.stats().active, 0, 'downloadLimiter released after plain stream');
  assert.equal(getKosyncDocument(partialMd5(plainFb2))?.bookId, 's1:plain', 'KOSync hash recorded for streamed plain file');

  // 2. Direct ZIP entry streaming: byte-identical, headers, Content-Length, KOSync hash, downloadLimiter released
  const zipRes = await fetch(`${base}/download/s1:zip?format=fb2`);
  assert.equal(zipRes.status, 200);
  assert.equal(zipRes.headers.get('content-length'), String(zipFb2.length));
  assert.match(zipRes.headers.get('content-disposition') || '', /^attachment;/i);
  const zipBody = Buffer.from(await zipRes.arrayBuffer());
  assert.deepEqual(zipBody, zipFb2, 'ZIP entry download must be byte-identical');
  await waitForLimiterIdle();
  assert.equal(downloadLimiter.stats().active, 0, 'downloadLimiter released after ZIP stream');
  assert.equal(getKosyncDocument(partialMd5(zipFb2))?.bookId, 's1:zip', 'KOSync hash recorded for streamed ZIP entry');

  // 3. Direct native non-FB2 (PDF) streaming
  const pdfRes = await fetch(`${base}/download/s1:pdf`);
  assert.equal(pdfRes.status, 200);
  assert.equal(pdfRes.headers.get('content-length'), String(largePdf.length));
  assert.match(pdfRes.headers.get('content-type') || '', /application\/pdf/i);
  const pdfBody = Buffer.from(await pdfRes.arrayBuffer());
  assert.deepEqual(pdfBody, largePdf, 'PDF download must be byte-identical');
  await waitForLimiterIdle();
  assert.equal(downloadLimiter.stats().active, 0);

  // 4. resolveDownloadStream holds downloadLimiter slot until release() is called
  const plainBook = { id: 's1:plain', title: 'Plain Stream Book', fileName: 'plain', archiveName: '', ext: 'fb2', size: plainFb2.length, sourceId: 1 };
  const dl = await resolveDownloadStream(plainBook, 'fb2');
  assert.equal(dl.streamed, true);
  assert.ok(dl.stream);
  assert.equal(downloadLimiter.stats().active, 1, 'slot held while stream is open');
  dl.stream.destroy();
  dl.release();
  dl.release(); // idempotent
  assert.equal(downloadLimiter.stats().active, 0, 'slot released once');

  // 5. Fallback to buffered path for fb2zip and overwrite_fb2_info=1
  const dlZip = await resolveDownloadStream(plainBook, 'fb2zip');
  assert.equal(dlZip.streamed, false, 'fb2zip uses buffered path');
  assert.ok(Buffer.isBuffer(dlZip.content));
  assert.equal(dlZip.content.subarray(0, 2).toString('ascii'), 'PK');
  dlZip.release();
  assert.equal(downloadLimiter.stats().active, 0);

  setSetting('overwrite_fb2_info', '1');
  const dlPatched = await resolveDownloadStream(plainBook, 'fb2');
  assert.equal(dlPatched.streamed, false, 'overwrite_fb2_info uses buffered path');
  assert.ok(Buffer.isBuffer(dlPatched.content));
  dlPatched.release();
  setSetting('overwrite_fb2_info', '0');
  assert.equal(downloadLimiter.stats().active, 0);

  // 6. Client TCP abort mid-stream releases downloadLimiter slot cleanly
  await new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
      sock.write('GET /download/s1:pdf HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
    });
    sock.once('data', () => {
      // Immediately tear down TCP connection as soon as response headers/first bytes arrive
      sock.destroy();
      resolve();
    });
    sock.once('error', reject);
  });
  // Give the server socket close event a moment to propagate
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(downloadLimiter.stats().active, 0, 'downloadLimiter slot released after client abort');
});
