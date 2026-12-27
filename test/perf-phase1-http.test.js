import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { brotliCompressSync, brotliDecompressSync, gunzipSync, constants as zlibConstants } from 'node:zlib';
import { ZipArchive } from 'archiver';
import express from 'express';
import {
  initDb, db, getMeta, setMeta, isBookInActiveView, getActiveBooksProjectionFingerprint,
  createUser, deleteUser, blockUser, unblockUser, updateUser
} from '../src/db.js';
import { mintDeviceToken, revokeDeviceToken } from '../src/services/device-tokens.js';
import {
  attachSessionUser, requireApiAuth, clearSessionUserCache, getDeviceBearerCacheStats
} from '../src/middleware/auth.js';
import { bookRefUrlRewrite } from '../src/middleware/book-ref-rewrite.js';
import { encodeBookRef } from '../src/utils/book-ref.js';
import { registerBookMediaRoutes } from '../src/routes/library/book-media.js';
import {
  cacheGeneratedCoverThumb, computeBufferEtag, coverThumbCacheKey, setCachedCoverThumb, getCachedCoverThumb,
  setDiskCachedCoverThumb, getDiskCachedCoverThumb,
  clearCoverThumbMemoryCache, clearCoverThumbDiskCache, invalidateCoverThumbCaches
} from '../src/services/cover.js';
import { computeCoverTone, setCoverTone, deleteCoverTone } from '../src/services/cover-tones.js';
import { getSharp } from '../src/services/sharp-loader.js';
import { flibustaAuthorKeyCandidates } from '../src/flibusta-sidecar.js';
import {
  createPrecompressedI18nHandler,
  createCachedManifestHandler,
  createDynamicBrotliMiddleware,
  warmPrecompressedStatic,
  DEFAULT_WARM_STATIC_FILES
} from '../src/services/static-precompress.js';
import { getClientI18nScript } from '../src/i18n.js';
import { versionManifestIcons } from '../src/services/pwa-manifest.js';
import { bundledAssetUrl } from '../src/services/ui-customization.js';
import { config } from '../src/config.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function startServer(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        port,
        close: () => new Promise((done) => server.close(done))
      });
    });
  });
}

function rawHttpGet(port, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: reqPath, method: 'GET', headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks)
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function createZipFile(zipPath, entries) {
  fs.mkdirSync(path.dirname(zipPath), { recursive: true });
  await new Promise((resolve, reject) => {
    const output = fs.createWriteStream(zipPath);
    const archive = new ZipArchive({ zlib: { level: 0 } });
    output.on('close', resolve);
    archive.on('error', reject);
    archive.pipe(output);
    for (const { name, data } of entries) {
      archive.append(data, { name });
    }
    archive.finalize();
  });
}

test('isBookInActiveView uses fresh active_book_ids projection and falls back to cached active_books', (t) => {
  initDb();
  const prevDirty = db.prepare('SELECT dirty FROM active_books_projection_state WHERE id = 1').get()?.dirty ?? 1;
  const prevFp = getMeta('active_books_projection_fp');
  const sourceId = 99101;
  const bookId = 'perf1c-proj-book';
  const syntheticProjId = 'perf1c-only-in-projection';

  db.prepare('INSERT OR REPLACE INTO sources (id, name, type, path, enabled) VALUES (?, ?, ?, ?, 1)')
    .run(sourceId, 'perf1c-src', 'folder', '/tmp/perf1c-src');
  db.prepare(`INSERT OR REPLACE INTO books (
      id, title, authors, file_name, archive_name, size, lib_id, deleted, ext, lang, source_id
    ) VALUES (?, 'Proj Book', 'Author', 'p.fb2', '', 10, ?, 0, 'fb2', 'en', ?)`)
    .run(bookId, bookId, sourceId);

  t.after(() => {
    db.prepare('DELETE FROM active_book_ids WHERE book_id IN (?, ?)').run(bookId, syntheticProjId);
    db.prepare('DELETE FROM books WHERE id = ?').run(bookId);
    db.prepare('DELETE FROM sources WHERE id = ?').run(sourceId);
    db.prepare('UPDATE active_books_projection_state SET dirty = ? WHERE id = 1').run(prevDirty);
    if (prevFp === null) db.prepare("DELETE FROM meta WHERE key = 'active_books_projection_fp'").run();
    else setMeta('active_books_projection_fp', prevFp);
  });

  // 1. Fresh projection path: probes active_book_ids directly
  setMeta('active_books_projection_fp', getActiveBooksProjectionFingerprint());
  db.prepare('UPDATE active_books_projection_state SET dirty = 0 WHERE id = 1').run();
  db.prepare('INSERT OR REPLACE INTO active_book_ids (book_id) VALUES (?)').run(bookId);
  db.prepare('INSERT OR REPLACE INTO active_book_ids (book_id) VALUES (?)').run(syntheticProjId);

  assert.equal(isBookInActiveView(bookId), true);
  assert.equal(isBookInActiveView(syntheticProjId), true, 'fresh projection reads active_book_ids');

  // Verify prepared statement caching: subsequent calls execute zero new db.prepare() calls
  const origPrepare = db.prepare.bind(db);
  let prepareCalls = 0;
  db.prepare = (...args) => {
    prepareCalls += 1;
    return origPrepare(...args);
  };
  try {
    assert.equal(isBookInActiveView(bookId), true);
    assert.equal(isBookInActiveView('perf1c-absent'), false);
    assert.equal(prepareCalls, 0, 'fresh projection path reuses cached prepared statements');
  } finally {
    db.prepare = origPrepare;
  }

  // 2. Dirty projection fallback: probes active_books view
  db.prepare('UPDATE active_books_projection_state SET dirty = 1 WHERE id = 1').run();
  assert.equal(isBookInActiveView(bookId), true, 'dirty fallback finds active book via active_books');
  assert.equal(isBookInActiveView(syntheticProjId), false, 'dirty fallback ignores stale active_book_ids row');

  // Verify fallback statement is also cached after first call
  prepareCalls = 0;
  db.prepare = (...args) => {
    prepareCalls += 1;
    return origPrepare(...args);
  };
  try {
    assert.equal(isBookInActiveView(bookId), true);
    assert.equal(prepareCalls, 0, 'dirty fallback path reuses cached prepared statement');
  } finally {
    db.prepare = origPrepare;
  }
});

test('cover-thumb supports precomputed ETag/304, disk 304 without readFile, and cold coalescing', async (t) => {
  initDb();
  const sharp = await getSharp();
  assert.ok(sharp, 'sharp must be available for cover tests');
  const samplePng = await sharp({
    create: { width: 120, height: 180, channels: 3, background: { r: 40, g: 120, b: 190 } }
  }).png().toBuffer();

  const sourceId = 99102;
  const cachedBookId = 'perf1c-cached-thumb';
  const coldBookId = 'perf1c-cold-coalesce';

  db.prepare('INSERT OR REPLACE INTO sources (id, name, type, path, enabled) VALUES (?, ?, ?, ?, 1)')
    .run(sourceId, 'perf1c-cover-src', 'folder', '/tmp/perf1c-cover-src');
  for (const id of [cachedBookId, coldBookId]) {
    db.prepare(`INSERT OR REPLACE INTO books (
        id, title, authors, file_name, archive_name, size, lib_id, deleted, ext, lang, source_id
      ) VALUES (?, ?, 'Tester', ?, '', 100, ?, 0, 'fb2', 'en', ?)`)
      .run(id, `Book ${id}`, `${id}.fb2`, id, sourceId);
  }
  db.prepare(`INSERT OR REPLACE INTO book_details_cache (
      book_id, title, annotation, annotation_is_html, annotation_resolved, cover_content_type, cover_data
    ) VALUES (?, 'Cold Book', '', 0, 1, 'image/png', ?)`)
    .run(coldBookId, samplePng);

  const app = express();
  app.use((req, _res, next) => { req.user = { username: 'admin', role: 'admin' }; next(); });
  registerBookMediaRoutes(app, { renderReader: () => '', resolveAuthorNameLoose: () => null });
  const srv = await startServer(app);

  t.after(async () => {
    await srv.close();
    invalidateCoverThumbCaches(cachedBookId);
    invalidateCoverThumbCaches(coldBookId);
    deleteCoverTone(coldBookId);
    db.prepare('DELETE FROM book_details_cache WHERE book_id IN (?, ?)').run(cachedBookId, coldBookId);
    db.prepare('DELETE FROM books WHERE id IN (?, ?)').run(cachedBookId, coldBookId);
    db.prepare('DELETE FROM sources WHERE id = ?').run(sourceId);
    clearCoverThumbMemoryCache();
    await clearCoverThumbDiskCache();
  });

  // 1. Memory cache hit stores precomputed ETag and returns 304 on If-None-Match
  const key = coverThumbCacheKey(cachedBookId);
  const fakeThumb = Buffer.from('webp-thumb-bytes-for-etag');
  setCachedCoverThumb(key, 'image/webp', fakeThumb);
  const memItem = getCachedCoverThumb(key);
  assert.ok(memItem?.etag, 'memory cache entry holds precomputed etag');

  let res = await fetch(`${srv.baseUrl}/api/books/${cachedBookId}/cover-thumb`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('etag'), memItem.etag);
  assert.equal(res.headers.get('cache-control'), 'private, max-age=86400');
  await res.arrayBuffer();

  res = await fetch(`${srv.baseUrl}/api/books/${cachedBookId}/cover-thumb`, {
    headers: { 'if-none-match': memItem.etag }
  });
  assert.equal(res.status, 304, 'memory cache hit short-circuits matching If-None-Match to 304');

  // 2. Disk cache hit returns content-based weak ETag and 304 WITHOUT calling fs.promises.readFile()
  clearCoverThumbMemoryCache();
  setDiskCachedCoverThumb(key, 'image/webp', fakeThumb);
  for (let i = 0; i < 100; i += 1) {
    if ((await getDiskCachedCoverThumb(key))?.data?.length) break;
    await sleep(10);
  }

  res = await fetch(`${srv.baseUrl}/api/books/${cachedBookId}/cover-thumb?hd=0`);
  assert.equal(res.status, 200);
  const diskEtag = res.headers.get('etag') || '';
  assert.equal(diskEtag, computeBufferEtag(fakeThumb), 'disk hit emits content-based weak ETag');
  await res.arrayBuffer();

  clearCoverThumbMemoryCache();
  const origOpen = fs.promises.open;
  let diskReadCalls = 0;
  let footerBytes = 0;
  const opened = t.mock.method(fs.promises, 'open', async (...args) => {
    const file = await origOpen(...args);
    const read = file.read.bind(file);
    const readFile = file.readFile.bind(file);
    file.readFile = (...params) => { diskReadCalls++; return readFile(...params); };
    file.read = async (...params) => {
      const result = await read(...params);
      footerBytes += result.bytesRead;
      return result;
    };
    return file;
  });
  try {
    res = await fetch(`${srv.baseUrl}/api/books/${cachedBookId}/cover-thumb`, {
      headers: { 'if-none-match': diskEtag }
    });
    assert.equal(res.status, 304, 'disk cache hit returns 304 on matching content-based ETag');
    assert.equal(diskReadCalls, 0, 'disk 304 must not read the full thumbnail');
    assert.equal(footerBytes, 24);
  } finally {
    opened.mock.restore();
  }

  // 3. Cold cover-thumb coalescing: concurrent requests share one Sharp generation pass
  clearCoverThumbMemoryCache();
  await clearCoverThumbDiskCache();
  // Pre-seed tone so background scheduleCoverTone doesn't invoke sharp concurrently with this assertion.
  setCoverTone(coldBookId, '#2878be', '');
  const origToBuffer = sharp.prototype.toBuffer;
  let sharpEncodeCalls = 0;
  sharp.prototype.toBuffer = async function wrappedToBuffer(...args) {
    sharpEncodeCalls += 1;
    await sleep(30);
    return origToBuffer.apply(this, args);
  };
  try {
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => fetch(`${srv.baseUrl}/api/books/${coldBookId}/cover-thumb`))
    );
    const bodies = await Promise.all(responses.map((r) => r.arrayBuffer()));
    const etags = responses.map((r) => r.headers.get('etag'));
    for (let i = 0; i < responses.length; i += 1) {
      assert.equal(responses[i].status, 200);
      assert.ok(bodies[i].byteLength > 0);
      assert.equal(etags[i], etags[0], 'all coalesced responses share identical ETag');
    }
    assert.equal(sharpEncodeCalls, 1, 'concurrent cold cover-thumb requests coalesce to one Sharp encode');
    for (const suffix of ['', '?hd=1']) {
      const url = srv.baseUrl + '/api/books/' + coldBookId + '/cover-thumb' + suffix;
      const firstTag = suffix ? (await fetch(url)).headers.get('etag') : etags[0];
      assert.equal(firstTag, (await getDiskCachedCoverThumb(coverThumbCacheKey(coldBookId, !!suffix))).etag);
      const again = await fetch(url, { headers: { 'if-none-match': firstTag } });
      assert.equal(again.status, 304);
    }
  } finally {
    sharp.prototype.toBuffer = origToBuffer;
  }
});

test('portrait, author-photo, and illustration routes send private max-age=86400 and ETag/304', async (t) => {
  initDb();
  const sharp = await getSharp();
  const imgPng = await sharp({
    create: { width: 48, height: 48, channels: 3, background: { r: 70, g: 130, b: 180 } }
  }).png().toBuffer();

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-perf1c-media-'));
  const sourceId = 99103;
  const bookId = 'perf1c-media-book';
  const authorName = 'Perf1c PortraitAuthor';
  const authorKey = flibustaAuthorKeyCandidates(authorName)[0];
  const archiveName = 'media-pack.zip';

  await createZipFile(path.join(tmpRoot, 'etc', 'authors', 'pictures', 'portraits.zip'), [
    { name: `${authorKey}.png`, data: imgPng }
  ]);
  await createZipFile(path.join(tmpRoot, 'images', archiveName), [
    { name: `${bookId}/0.png`, data: imgPng }
  ]);

  db.prepare('INSERT OR REPLACE INTO sources (id, name, type, path, enabled, flibusta_sidecar) VALUES (?, ?, ?, ?, 1, 1)')
    .run(sourceId, 'perf1c-media-src', 'folder', tmpRoot);
  db.prepare(`INSERT OR REPLACE INTO books (
      id, title, authors, file_name, archive_name, size, lib_id, deleted, ext, lang, source_id
    ) VALUES (?, 'Media Book', ?, 'm.fb2', ?, 100, ?, 0, 'fb2', 'en', ?)`)
    .run(bookId, authorName, archiveName, bookId, sourceId);
  db.prepare('INSERT OR IGNORE INTO authors (name, sort_name, book_count) VALUES (?, ?, 1)')
    .run(authorName, authorName.toLowerCase());
  const authorId = db.prepare('SELECT id FROM authors WHERE name = ?').get(authorName).id;
  db.prepare('INSERT OR IGNORE INTO book_authors (book_id, author_id) VALUES (?, ?)').run(bookId, authorId);
  db.prepare('INSERT OR REPLACE INTO flibusta_author_portrait (author_key, zip_name, entry_path) VALUES (?, ?, ?)')
    .run(authorKey, 'portraits.zip', `${authorKey}.png`);

  const app = express();
  app.use((req, _res, next) => { req.user = { username: 'admin', role: 'admin' }; next(); });
  registerBookMediaRoutes(app, { renderReader: () => '', resolveAuthorNameLoose: () => null });
  const srv = await startServer(app);

  t.after(async () => {
    await srv.close();
    db.prepare('DELETE FROM flibusta_author_portrait WHERE author_key = ?').run(authorKey);
    db.prepare('DELETE FROM book_authors WHERE book_id = ?').run(bookId);
    db.prepare('DELETE FROM authors WHERE id = ?').run(authorId);
    db.prepare('DELETE FROM books WHERE id = ?').run(bookId);
    db.prepare('DELETE FROM sources WHERE id = ?').run(sourceId);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const urls = [
    `/api/authors/portrait?name=${encodeURIComponent(authorName)}`,
    `/api/books/${bookId}/author-photo`,
    `/api/books/${bookId}/illustration/0`
  ];
  for (const u of urls) {
    const res1 = await fetch(`${srv.baseUrl}${u}`);
    assert.equal(res1.status, 200, `${u} returns 200`);
    assert.equal(res1.headers.get('cache-control'), 'private, max-age=86400', `${u} sets 24h private cache`);
    const etag = res1.headers.get('etag');
    assert.ok(etag, `${u} sets ETag`);
    const body = Buffer.from(await res1.arrayBuffer());
    assert.ok(body.length > 0);

    const res2 = await fetch(`${srv.baseUrl}${u}`, { headers: { 'if-none-match': etag } });
    assert.equal(res2.status, 304, `${u} returns 304 on matching If-None-Match`);
  }
});

test('computeCoverTone decodes once and preserves vivid color, neutral fallback, and WebP LQIP quality', async () => {
  const sharp = await getSharp();
  assert.ok(sharp);

  const vividRed = await sharp({
    create: { width: 200, height: 300, channels: 3, background: { r: 210, g: 35, b: 30 } }
  }).webp({ quality: 80 }).toBuffer();
  const neutralGray = await sharp({
    create: { width: 200, height: 300, channels: 3, background: { r: 120, g: 120, b: 120 } }
  }).greyscale().png().toBuffer();
  const rgbaTeal = await sharp({
    create: { width: 200, height: 300, channels: 4, background: { r: 20, g: 150, b: 160, alpha: 0.9 } }
  }).png().toBuffer();

  const tRed = await computeCoverTone(vividRed);
  assert.ok(tRed, 'vivid red tone computed');
  assert.match(tRed.color, /^#[0-9a-f]{6}$/);
  assert.ok(parseInt(tRed.color.slice(1, 3), 16) > 160, `red channel stays dominant: ${tRed.color}`);
  assert.ok(tRed.lqip.startsWith('data:image/webp;base64,'), 'LQIP is a WebP data URI');
  assert.ok(tRed.lqip.length <= 600);

  const tGray = await computeCoverTone(neutralGray);
  assert.ok(tGray, 'grayscale tone computed');
  assert.equal(tGray.color, '#787878');
  assert.ok(tGray.lqip.startsWith('data:image/webp;base64,'));

  const tTeal = await computeCoverTone(rgbaTeal);
  assert.ok(tTeal, 'RGBA teal tone computed');
  assert.match(tTeal.color, /^#[0-9a-f]{6}$/);
  assert.ok(parseInt(tTeal.color.slice(3, 5), 16) > 120);
  assert.ok(tTeal.lqip.startsWith('data:image/webp;base64,'));
});

test('dynamic Brotli middleware uses quality 4 for <=256KB, preserves Vary, and honors br;q=0', async (t) => {
  const app = express();
  app.use(createDynamicBrotliMiddleware());

  const smallPayload = fs.readFileSync(path.join(config.rootDir, 'src', 'locales', 'ru.js'), 'utf8').slice(0, 50_000);
  const largePayload = smallPayload.repeat(7); // ~350 KB (> 256 KB)

  app.get('/small', (req, res) => {
    res.vary('Cookie, Authorization, Accept-Language');
    res.type('text/html; charset=utf-8').send(smallPayload);
  });
  app.get('/large', (req, res) => {
    res.vary('Cookie, Authorization, Accept-Language');
    res.type('application/xml; charset=utf-8').send(largePayload);
  });

  const srv = await startServer(app);
  t.after(() => srv.close());

  // Small payload: compressed with q4 + text mode, strictly smaller than q1, and Vary preserved
  const smallRes = await rawHttpGet(srv.port, '/small', { 'Accept-Encoding': 'gzip, br' });
  assert.equal(smallRes.status, 200);
  assert.equal(smallRes.headers['content-encoding'], 'br');
  const varyTokens = String(smallRes.headers.vary || '').toLowerCase().split(',').map((s) => s.trim());
  for (const required of ['cookie', 'authorization', 'accept-language', 'accept-encoding']) {
    assert.ok(varyTokens.includes(required), `Vary preserves ${required}: got "${smallRes.headers.vary}"`);
  }
  const smallRawBuf = Buffer.from(smallPayload, 'utf8');
  const q1Size = brotliCompressSync(smallRawBuf, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 1 } }).length;
  assert.ok(smallRes.body.length < q1Size, `q4 text (${smallRes.body.length} B) beats q1 (${q1Size} B)`);
  assert.equal(brotliDecompressSync(smallRes.body).toString('utf8'), smallPayload);

  // Large payload (> 256 KB): still compressed with br (q1 fast path) and preserves Vary
  const largeRes = await rawHttpGet(srv.port, '/large', { 'Accept-Encoding': 'br' });
  assert.equal(largeRes.status, 200);
  assert.equal(largeRes.headers['content-encoding'], 'br');
  assert.ok(String(largeRes.headers.vary || '').toLowerCase().includes('cookie'));
  assert.ok(String(largeRes.headers.vary || '').toLowerCase().includes('accept-encoding'));
  assert.equal(brotliDecompressSync(largeRes.body).toString('utf8'), largePayload);

  // Refused br (br;q=0): no Brotli applied
  const refusedRes = await rawHttpGet(srv.port, '/small', { 'Accept-Encoding': 'gzip, br;q=0' });
  assert.equal(refusedRes.status, 200);
  assert.equal(refusedRes.headers['content-encoding'], undefined);
  assert.equal(refusedRes.body.toString('utf8'), smallPayload);
});

test('precompressed /i18n/*.js serves cached br/gzip with nosniff, ETag/304, and Vary', async (t) => {
  const app = express();
  app.get('/i18n/:locale.js', createPrecompressedI18nHandler({
    getClientI18nScript,
    oneYearImmutable: 'public, max-age=31536000, immutable'
  }));
  const srv = await startServer(app);
  t.after(() => srv.close());

  const ruAsset = getClientI18nScript('ru');
  const brRes = await rawHttpGet(srv.port, `/i18n/ru.js?v=${ruAsset.version}`, { 'Accept-Encoding': 'br, gzip' });
  assert.equal(brRes.status, 200);
  assert.equal(brRes.headers['content-encoding'], 'br');
  assert.equal(brRes.headers['x-content-type-options'], 'nosniff');
  assert.equal(brRes.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.match(String(brRes.headers.vary || ''), /accept-encoding/i);
  assert.ok(brRes.headers.etag);
  assert.equal(brotliDecompressSync(brRes.body).toString('utf8'), ruAsset.script);

  const notMod = await rawHttpGet(srv.port, `/i18n/ru.js?v=${ruAsset.version}`, {
    'Accept-Encoding': 'br, gzip',
    'If-None-Match': brRes.headers.etag
  });
  assert.equal(notMod.status, 304);

  const enAsset = getClientI18nScript('en');
  const gzRes = await rawHttpGet(srv.port, '/i18n/en.js', { 'Accept-Encoding': 'gzip, br;q=0' });
  assert.equal(gzRes.status, 200);
  assert.equal(gzRes.headers['content-encoding'], 'gzip');
  assert.equal(gzRes.headers['cache-control'], 'no-cache');
  assert.equal(gunzipSync(gzRes.body).toString('utf8'), enAsset.script);

  const unknownRes = await rawHttpGet(srv.port, '/i18n/de.js', { 'Accept-Encoding': 'br' });
  assert.equal(unknownRes.status, 404);
});

test('cached /manifest.webmanifest versions icons, sets no-cache + nosniff + ETag/304, and reads file once', async (t) => {
  const app = express();
  app.get('/manifest.webmanifest', createCachedManifestHandler({
    publicDir: config.publicDir,
    versionManifestIcons,
    bundledAssetUrl
  }));
  const srv = await startServer(app);
  t.after(() => srv.close());

  const res1 = await fetch(`${srv.baseUrl}/manifest.webmanifest`);
  assert.equal(res1.status, 200);
  assert.equal(res1.headers.get('cache-control'), 'no-cache');
  assert.equal(res1.headers.get('x-content-type-options'), 'nosniff');
  const etag = res1.headers.get('etag');
  assert.ok(etag, 'manifest includes ETag');
  const json = await res1.json();
  assert.ok(Array.isArray(json.icons) && json.icons.length > 0);
  assert.match(json.icons[0].src, /\?v=/, 'manifest icon URLs remain cache-busted');

  const origReadFileSync = fs.readFileSync;
  let readSyncCalls = 0;
  fs.readFileSync = (...args) => {
    readSyncCalls += 1;
    return origReadFileSync.apply(fs, args);
  };
  try {
    const res2 = await fetch(`${srv.baseUrl}/manifest.webmanifest`, {
      headers: { 'if-none-match': etag }
    });
    assert.equal(res2.status, 304);
    assert.equal(readSyncCalls, 0, 'cached manifest does not hit fs.readFileSync after warm');
  } finally {
    fs.readFileSync = origReadFileSync;
  }
});

test('warmPrecompressedStatic includes decor assets and tolerates missing optional files', () => {
  assert.ok(DEFAULT_WARM_STATIC_FILES.includes('decor.js'));
  assert.ok(DEFAULT_WARM_STATIC_FILES.includes('decor.min.js'));
  assert.doesNotThrow(() => warmPrecompressedStatic(config.publicDir, ['decor.js', 'decor.min.js', 'does-not-exist.min.js']));
});

test('bookRefUrlRewrite rewrites b64 API and page routes with hoisted patterns', () => {
  const rawId = 'archive/book\u000042';
  const tok = encodeBookRef(rawId);
  const encoded = encodeURIComponent(rawId);

  const cases = [
    [`/api/read/b64/${tok}`, `/api/read/${encoded}`],
    [`/api/send-to-telegram/b64/${tok}?foo=1`, `/api/send-to-telegram/${encoded}?foo=1`],
    [`/book/b64/${tok}/edit`, `/book/${encoded}/edit`],
    ['/styles.min.css?v=123', '/styles.min.css?v=123']
  ];
  for (const [input, expected] of cases) {
    const req = { url: input };
    let called = false;
    bookRefUrlRewrite(req, {}, () => { called = true; });
    assert.equal(called, true);
    assert.equal(req.url, expected);
  }
});

test('tryDeviceBearerAuth caches valid tokens and immediately invalidates on revoke, block, role change, and delete', async (t) => {
  initDb();
  clearSessionUserCache();

  const username = `perf1c_bearer_${crypto.randomBytes(4).toString('hex')}`;
  createUser({ username, password: 'ValidPass1!' });

  const app = express();
  app.use((req, _res, next) => { req.cookies = {}; next(); });
  app.use(attachSessionUser);
  app.get('/api/whoami', requireApiAuth, (req, res) => {
    res.json({ ok: true, username: req.user.username, role: req.user.role, authMethod: req.authMethod });
  });
  const srv = await startServer(app);

  t.after(async () => {
    await srv.close();
    try { deleteUser(username); } catch { /* already deleted */ }
    clearSessionUserCache();
  });

  // 1. Mint token, authenticate twice -> cached
  const tok1 = mintDeviceToken(username, 'Pixel');
  let res = await fetch(`${srv.baseUrl}/api/whoami`, {
    headers: { authorization: `Bearer ${tok1.token}` }
  });
  assert.equal(res.status, 200);
  let body = await res.json();
  assert.equal(body.username, username);
  assert.equal(body.role, 'user');
  assert.equal(body.authMethod, 'device');
  assert.ok(getDeviceBearerCacheStats().entries >= 1, 'device bearer token cached');

  res = await fetch(`${srv.baseUrl}/api/whoami`, {
    headers: { authorization: `Bearer ${tok1.token}` }
  });
  assert.equal(res.status, 200);
  await res.json();

  // 2. Revoke token -> immediately rejected (401)
  assert.equal(revokeDeviceToken(username, tok1.tokenId), true);
  res = await fetch(`${srv.baseUrl}/api/whoami`, {
    headers: { authorization: `Bearer ${tok1.token}` }
  });
  assert.equal(res.status, 401, 'revoked device token is rejected immediately');
  await res.json();

  // 3. Block user -> immediately rejected (401); unblock -> accepted again
  const tok2 = mintDeviceToken(username, 'Tablet');
  res = await fetch(`${srv.baseUrl}/api/whoami`, {
    headers: { authorization: `Bearer ${tok2.token}` }
  });
  assert.equal(res.status, 200);
  await res.json();

  blockUser(username);
  res = await fetch(`${srv.baseUrl}/api/whoami`, {
    headers: { authorization: `Bearer ${tok2.token}` }
  });
  assert.equal(res.status, 401, 'blocked user bearer token is rejected immediately');
  await res.json();

  unblockUser(username);
  res = await fetch(`${srv.baseUrl}/api/whoami`, {
    headers: { authorization: `Bearer ${tok2.token}` }
  });
  assert.equal(res.status, 200, 'unblocked user bearer token works immediately');
  await res.json();

  // 4. Role change -> immediately reflected without waiting for TTL
  updateUser({ username, role: 'admin' });
  res = await fetch(`${srv.baseUrl}/api/whoami`, {
    headers: { authorization: `Bearer ${tok2.token}` }
  });
  assert.equal(res.status, 200);
  body = await res.json();
  assert.equal(body.role, 'admin', 'role change invalidates cached user immediately');

  // 5. Delete user -> immediately rejected (401)
  deleteUser(username);
  res = await fetch(`${srv.baseUrl}/api/whoami`, {
    headers: { authorization: `Bearer ${tok2.token}` }
  });
  assert.equal(res.status, 401, 'deleted user bearer token is rejected immediately');
  await res.json();
});

test('server.js mounts public static routes before auth/parsers/CSRF/rate-limit while keeping /custom/ui after themeSetPreviewMiddleware', () => {
  const src = fs.readFileSync(path.join(config.rootDir, 'src', 'server.js'), 'utf8');
  const idxI18n = src.indexOf("app.get('/i18n/:locale.js'");
  const idxManifest = src.indexOf("app.get('/manifest.webmanifest'");
  const idxPrecomp = src.indexOf('app.use(precompressedStatic(');
  const idxStatic = src.indexOf('app.use(express.static(config.publicDir');
  const idxSecurity = src.indexOf('app.use(securityHeaders)');
  const idxCookie = src.indexOf('app.use(cookieParser())');
  const idxAuth = src.indexOf('app.use(attachSessionUser)');
  const idxPreview = src.indexOf('app.use(themeSetPreviewMiddleware)');
  const idxCsrf = src.indexOf('app.use(csrfGuard)');
  const idxLimiter = src.indexOf('app.use(browseLimiter)');
  const idxCustomUi = src.indexOf("app.get('/custom/ui/:asset'");

  assert.ok(idxI18n > 0 && idxManifest > 0 && idxPrecomp > 0 && idxStatic > 0);
  assert.ok(idxStatic < idxSecurity, 'public static routes mounted before securityHeaders');
  assert.ok(idxSecurity < idxCookie && idxCookie < idxAuth && idxAuth < idxPreview);
  assert.ok(idxPreview < idxCsrf && idxCsrf < idxLimiter);
  assert.ok(idxPreview < idxCustomUi, '/custom/ui/:asset stays after themeSetPreviewMiddleware');
});

test('equal-size thumbnail replacement never validates different bytes', async () => {
  const key = coverThumbCacheKey('same-size');
  const first = await cacheGeneratedCoverThumb(key, 'image/webp', Buffer.from('old'), false);
  const bytes = Buffer.from('new');
  const next = await cacheGeneratedCoverThumb(key, 'image/webp', bytes, false);
  const hit = await getDiskCachedCoverThumb(key, { ifNoneMatch: first });
  assert.deepEqual(hit.data, bytes);
  assert.equal(hit.etag, next);
  assert.equal(next, computeBufferEtag(bytes));
});

test('concurrent thumbnail publications keep validators paired with their own bytes', async () => {
  const key = coverThumbCacheKey('competing-writes');
  const buffers = [Buffer.alloc(50000, 1), Buffer.alloc(9000, 2)];
  const tags = await Promise.all(buffers.map(data => cacheGeneratedCoverThumb(key, 'image/webp', data, false)));
  assert.deepEqual(tags, buffers.map(computeBufferEtag));
  const disk = await getDiskCachedCoverThumb(key);
  const memory = getCachedCoverThumb(key);
  assert.equal(disk.etag, memory.etag);
  assert.ok(disk.data.equals(memory.data));
  assert.ok(disk.data.equals(buffers[1]));
});

test('legacy raw disk thumbnail keeps its bytes and receives a content ETag', async () => {
  const { config } = await import('../src/config.js');
  const key = coverThumbCacheKey('legacy-raw');
  const hash = crypto.createHash('sha1').update(key).digest('hex');
  const dir = path.join(config.dataDir, 'cover-thumb-cache', hash.slice(0, 2));
  fs.mkdirSync(dir, { recursive: true });
  const bytes = Buffer.alloc(80, 77);
  fs.writeFileSync(path.join(dir, hash + '.webp'), bytes);
  const hit = await getDiskCachedCoverThumb(key, { ifNoneMatch: 'W/"80-1234"' });
  assert.deepEqual(hit.data, bytes);
  assert.equal(hit.etag, computeBufferEtag(bytes));
  assert.ok((await getDiskCachedCoverThumb(key, { ifNoneMatch: hit.etag })).notModified);
});
