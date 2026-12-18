import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import { initDb, db, getSetting, setSetting } from '../src/db.js';
import { registerLibraryRoutes } from '../src/routes/library.js';
import * as templates from '../src/templates.js';
import { stopQueryWorker } from '../src/services/query-pool.js';
import { getSharp } from '../src/services/sharp-loader.js';
import {
  coverThumbCacheKey, clearCoverThumbMemoryCache, invalidateCoverThumbCaches,
  clearCoverThumbDiskCache, setDiskCachedCoverThumb, getDiskCachedCoverThumb,
  coverTelegramCacheKey, getCachedCoverThumb, setCachedCoverThumb
} from '../src/services/cover.js';

const BOOK_ID = 'cover-settings-book-1';
const SOURCE_ID = 72;

test('cover thumbnails honor COVER_MAX_WIDTH/HEIGHT/QUALITY and cached settings do not mask changes', async (t) => {
  const sharp = await getSharp();
  if (!sharp) { t.skip('sharp is not available'); return; }
  initDb();
  const prev = {
    width: getSetting('cover_max_width'), height: getSetting('cover_max_height'), quality: getSetting('cover_quality')
  };
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'cover-thumb-settings-'));
  const raw = Buffer.alloc(320 * 480 * 3);
  for (let i = 0; i < raw.length; i += 1) raw[i] = (i * 37 + Math.floor(i / 7) * 13) & 0xff;
  const coverJpeg = await sharp(raw, { raw: { width: 320, height: 480, channels: 3 } }).jpeg({ quality: 100 }).toBuffer();
  const coverB64 = coverJpeg.toString('base64');
  const fb2 = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink">
<description><title-info><book-title>Cover Settings</book-title><coverpage><image l:href="#cover.jpg"/></coverpage></title-info></description>
<body><section><p>Cover settings text.</p></section></body>
<binary id="cover.jpg" content-type="image/jpeg">${coverB64}</binary>
</FictionBook>`;
  fs.writeFileSync(path.join(folder, 'cover-settings.fb2'), fb2, 'utf8');
  db.prepare('DELETE FROM books WHERE id = ?').run(BOOK_ID);
  db.prepare('DELETE FROM sources WHERE id = ?').run(SOURCE_ID);
  db.prepare("INSERT INTO sources (id, name, type, path, enabled) VALUES (?, 'cover-settings', 'folder', ?, 1)").run(SOURCE_ID, folder);
  db.prepare(`INSERT INTO books (id, title, authors, genres, series, series_no, title_sort, author_sort, series_sort, series_index,
    title_search, authors_search, series_search, genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
    ext, date, lang, keywords, lib_rate, source_id)
    VALUES (?, 'Cover Settings', 'Tester,Route', '', '', '', 'cover settings', 'tester route', '', 0,
    'cover settings', 'tester route', '', '', '', 'cover-settings', '', ?, 'cs1', 0, 'fb2', '2026-11-01', 'en', '', 0, ?)`)
    .run(BOOK_ID, Buffer.byteLength(fb2), SOURCE_ID);

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { username: 'admin', role: 'admin' }; req.csrfToken = 'csrf'; next(); });
  registerLibraryRoutes(app, {
    getCachedStats: () => ({ totalBooks: 1, totalAuthors: 1, totalSeries: 0, totalGenres: 0, totalLanguages: 1 }),
    templates: Object.fromEntries([
      'renderHome', 'renderCatalog', 'renderLibraryView', 'renderBrowsePage', 'renderFacetBooks',
      'renderAuthorFacetPage', 'renderAuthorOutsideSeriesPage', 'renderBook', 'renderFavorites',
      'renderShelves', 'renderShelfDetail', 'renderReader', 'renderMyLibrary',
      'renderReaderBookmarksPage', 'renderReaderNotesPage'
    ].map((name) => [name, templates[name]]))
  });
  app.use((err, _req, res, _next) => res.status(500).send(String(err?.message || err)));
  const server = await new Promise((resolve) => {
    const listener = http.createServer(app).listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => {
    server.close();
    stopQueryWorker();
    db.prepare('DELETE FROM books WHERE id = ?').run(BOOK_ID);
    db.prepare('DELETE FROM sources WHERE id = ?').run(SOURCE_ID);
    fs.rmSync(folder, { recursive: true, force: true });
    for (const [key, value] of [['cover_max_width', prev.width], ['cover_max_height', prev.height], ['cover_quality', prev.quality]]) {
      if (value === undefined || value === null) db.prepare('DELETE FROM settings WHERE key = ?').run(key);
      else setSetting(key, String(value));
    }
    clearCoverThumbMemoryCache();
    invalidateCoverThumbCaches(BOOK_ID);
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    setSetting('cover_max_width', '220');
    setSetting('cover_max_height', '320');
    setSetting('cover_quality', '90');
    clearCoverThumbMemoryCache();
    invalidateCoverThumbCaches(BOOK_ID);
    await new Promise((r) => setTimeout(r, 30));
    const big = await fetch(`${base}/api/books/${encodeURIComponent(BOOK_ID)}/cover-thumb`);
    assert.equal(big.status, 200);
    const bigMeta = await sharp(Buffer.from(await big.arrayBuffer())).metadata();
    assert.ok(bigMeta.width <= 220 && bigMeta.height <= 320);
    assert.equal(bigMeta.height, 320, '220x320 settings resize the 320x480 cover to height 320');

    setSetting('cover_max_width', '100');
    setSetting('cover_max_height', '150');
    await new Promise((r) => setTimeout(r, 30));
    const small = await fetch(`${base}/api/books/${encodeURIComponent(BOOK_ID)}/cover-thumb`);
    assert.equal(small.status, 200);
    const smallBuf = Buffer.from(await small.arrayBuffer());
    const smallMeta = await sharp(smallBuf).metadata();
    assert.equal(smallMeta.width, 100, 'changing cover dimensions invalidates the old cached thumbnail');
    assert.equal(smallMeta.height, 150);

    invalidateCoverThumbCaches(BOOK_ID);
    await new Promise((r) => setTimeout(r, 30));
    setSetting('cover_quality', '1');
    const q1Res = await fetch(`${base}/api/books/${encodeURIComponent(BOOK_ID)}/cover-thumb`);
    assert.equal(q1Res.status, 200);
    const q1 = Buffer.from(await q1Res.arrayBuffer());

    invalidateCoverThumbCaches(BOOK_ID);
    await new Promise((r) => setTimeout(r, 30));
    setSetting('cover_quality', '100');
    const q100Res = await fetch(`${base}/api/books/${encodeURIComponent(BOOK_ID)}/cover-thumb`);
    assert.equal(q100Res.status, 200);
    const q100 = Buffer.from(await q100Res.arrayBuffer());
    assert.ok(q100.length > q1.length, 'COVER_QUALITY affects the generated WebP bytes');
  } finally {
    clearCoverThumbMemoryCache();
    invalidateCoverThumbCaches(BOOK_ID);
  }
});

test('clearCoverThumbDiskCache forgets created directory memo so later disk writes still cache', async () => {
  initDb();
  const key = 'cover-dir-memo-test-key';
  const poll = async (want) => {
    for (let i = 0; i < 100; i += 1) {
      const hit = await getDiskCachedCoverThumb(key);
      if (Boolean(hit) === want) return hit;
      await new Promise((r) => setTimeout(r, 10));
    }
    return null;
  };
  await clearCoverThumbDiskCache();
  setDiskCachedCoverThumb(key, 'image/webp', Buffer.from('first-write'));
  assert.ok(await poll(true), 'first disk write creates the cached directory');
  await clearCoverThumbDiskCache();
  setDiskCachedCoverThumb(key, 'image/webp', Buffer.from('second-write'));
  assert.ok(await poll(true), 'a write after clearing the whole disk cache still works');
  await clearCoverThumbDiskCache();
});

test('Telegram full-size cover cache uses a separate key from web thumbnails and is invalidated', () => {
  initDb();
  const bookId = 'cover-tg-separate-key';
  const webKey = coverThumbCacheKey(bookId);
  const tgKey = coverTelegramCacheKey(bookId);
  assert.notEqual(tgKey, webKey, 'Telegram must not read or overwrite resized web thumbnails');
  setCachedCoverThumb(tgKey, 'image/webp', Buffer.from('full-size-cover'));
  assert.equal(getCachedCoverThumb(webKey), null);
  assert.equal(getCachedCoverThumb(tgKey)?.data.toString(), 'full-size-cover');
  invalidateCoverThumbCaches(bookId);
  assert.equal(getCachedCoverThumb(tgKey), null, 'book invalidation also drops the Telegram cover cache');
});
