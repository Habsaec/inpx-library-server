/**
 * Regressions for guest media rate limits (portrait, series hero fallback, OPDS book detail,
 * zero-I/O publish-info) and X-Robots-Tag across HTML, API, static, OPDS, and Lite responses.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { initDb, db, setSetting } from '../src/db.js';
import { allowGuestMedia, GUEST_MEDIA_PER_MINUTE } from '../src/middleware/rate-limiter-browse.js';
import { registerLibraryRoutes, clearBookDetailsCache } from '../src/routes/library.js';
import { registerLiteRoutes } from '../src/routes/lite.js';
import { registerOpdsRoutes } from '../src/routes/opds.js';
import { registerOpdsV2Routes } from '../src/routes/opds-v2.js';
import { getCachedBookDetails } from '../src/fb2.js';
import * as templates from '../src/templates.js';
import { stopQueryWorker } from '../src/services/query-pool.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SAMPLE_FB2 = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">
  <description>
    <title-info>
      <genre>sf</genre>
      <author><first-name>Guest</first-name><last-name>Author</last-name></author>
      <book-title>Series First Book</book-title>
      <annotation><p>Extracted series hero annotation text.</p></annotation>
      <lang>en</lang>
    </title-info>
    <publish-info><year>2018</year></publish-info>
  </description>
  <body><section><p>Body text.</p></section></body>
</FictionBook>`;

function listenApp(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app).listen(0, '127.0.0.1', () => {
      resolve({ server, base: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

test('guest media limits guard series hero fallback, OPDS cold details, and never charge zero-I/O publish-info', async (t) => {
  initDb();
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'guest-protect-'));
  fs.writeFileSync(path.join(folder, 'series-first.fb2'), SAMPLE_FB2, 'utf8');
  fs.writeFileSync(path.join(folder, 'opds-cold.fb2'), SAMPLE_FB2, 'utf8');
  fs.writeFileSync(path.join(folder, 'opds-v2-cold.fb2'), SAMPLE_FB2, 'utf8');

  const sourceId = 881;
  const seriesBookId = 'gp-series-first';
  const archiveEpubId = 'gp-archive-epub';
  const opdsBookId = 'gp-opds-cold';
  const opdsV2BookId = 'gp-opds-v2-cold';
  const allIds = [seriesBookId, archiveEpubId, opdsBookId, opdsV2BookId];
  const seriesName = 'guest protection saga';

  db.prepare('DELETE FROM book_details_cache WHERE book_id IN (?, ?, ?, ?)').run(...allIds);
  db.prepare('DELETE FROM book_series WHERE book_id IN (?, ?, ?, ?)').run(...allIds);
  db.prepare('DELETE FROM series_catalog WHERE name = ?').run(seriesName);
  db.prepare('DELETE FROM books WHERE id IN (?, ?, ?, ?)').run(...allIds);
  db.prepare('DELETE FROM sources WHERE id = ?').run(sourceId);
  db.prepare(`INSERT INTO sources (id, name, type, path, enabled) VALUES (?, 'gp-src', 'folder', ?, 1)`).run(sourceId, folder);

  const insBook = db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort, series_sort, series_index,
      title_search, authors_search, series_search, genres_search, keywords_search,
      file_name, archive_name, size, lib_id, deleted, ext, date, lang, keywords, lib_rate, source_id
    ) VALUES (?, ?, 'Author,Guest', 'sf', ?, ?, ?, 'author guest', ?, ?,
      ?, 'author guest', ?, 'sf', '', ?, ?, 512, ?, 0, ?, '2026-01-01', 'en', '', 0, ?)
  `);
  insBook.run(seriesBookId, 'Series First Book', seriesName, '1', 'series first book', seriesName, 1, 'series first book', seriesName, 'series-first', '', 'gp1', 'fb2', sourceId);
  insBook.run(archiveEpubId, 'Archive EPUB Book', '', '', 'archive epub book', '', 0, 'archive epub book', '', 'arch-book.epub', 'pack.zip', 'gp2', 'epub', sourceId);
  insBook.run(opdsBookId, 'OPDS Cold Book', '', '', 'opds cold book', '', 0, 'opds cold book', '', 'opds-cold', '', 'gp3', 'fb2', sourceId);
  insBook.run(opdsV2BookId, 'OPDS V2 Cold Book', '', '', 'opds v2 cold book', '', 0, 'opds v2 cold book', '', 'opds-v2-cold', '', 'gp4', 'fb2', sourceId);

  const seriesId = Number(db.prepare(`
    INSERT INTO series_catalog (name, display_name, sort_name, search_name, book_count)
    VALUES (?, 'Guest Protection Saga', ?, ?, 1)
  `).run(seriesName, seriesName, seriesName).lastInsertRowid);
  db.prepare('INSERT INTO book_series (book_id, series_id, series_no) VALUES (?, ?, ?)').run(seriesBookId, seriesId, '1');

  const app = express();
  app.set('trust proxy', 'loopback');
  app.use(express.json());
  let reqUser = null;
  app.use((req, _res, next) => { req.user = reqUser; req.csrfToken = 'csrf'; next(); });
  registerLibraryRoutes(app, {
    getCachedStats: () => ({ totalBooks: 4, totalAuthors: 1, totalSeries: 1, totalGenres: 1, totalLanguages: 1 }),
    templates: Object.fromEntries([
      'renderHome', 'renderCatalog', 'renderLibraryView', 'renderBrowsePage', 'renderFacetBooks',
      'renderAuthorFacetPage', 'renderAuthorOutsideSeriesPage', 'renderBook', 'renderFavorites',
      'renderShelves', 'renderShelfDetail', 'renderReader', 'renderMyLibrary',
      'renderReaderBookmarksPage', 'renderReaderNotesPage'
    ].map((name) => [name, templates[name]]))
  });
  registerLiteRoutes(app, { getCachedStats: () => ({}) });
  registerOpdsRoutes(app, { baseUrl: (req) => `http://${req.headers.host}` });
  registerOpdsV2Routes(app, { baseUrl: (req) => `http://${req.headers.host}` });
  app.use((err, _req, res, _next) => res.status(500).send(String(err?.message || err)));

  const { server, base } = await listenApp(app);
  t.after(() => {
    server.close();
    stopQueryWorker();
    clearBookDetailsCache();
    db.prepare('DELETE FROM book_details_cache WHERE book_id IN (?, ?, ?, ?)').run(...allIds);
    db.prepare('DELETE FROM book_series WHERE book_id IN (?, ?, ?, ?)').run(...allIds);
    db.prepare('DELETE FROM series_catalog WHERE id = ?').run(seriesId);
    db.prepare('DELETE FROM books WHERE id IN (?, ?, ?, ?)').run(...allIds);
    db.prepare('DELETE FROM sources WHERE id = ?').run(sourceId);
    fs.rmSync(folder, { recursive: true, force: true });
  });

  setSetting('allow_anonymous_browse', '1');
  setSetting('allow_anonymous_opds', '1');
  clearBookDetailsCache();

  const ip = '198.51.100.77';
  const headers = { 'X-Forwarded-For': ip };
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);

  // Leave 1 token: zero-I/O archive non-FB2 /publish-info must succeed AND keep that 1 token intact.
  assert.equal(allowGuestMedia({ ip }, null, GUEST_MEDIA_PER_MINUTE - 1), true);
  const zeroIoRes = await fetch(`${base}/api/books/${archiveEpubId}/publish-info`, { headers });
  assert.equal(zeroIoRes.status, 200);
  assert.deepEqual(await zeroIoRes.json(), { publishYear: null, isbn: '' });

  // That last token must still be available (proving zero-I/O publish-info consumed 0 tokens).
  assert.equal(allowGuestMedia({ ip }, null, 1), true);

  setSetting('anonymous_samples_only', '0');
  for (const prefix of ['/read', '/lite/read']) {
    const response = await fetch(base + prefix + '/' + opdsBookId, { headers });
    assert.equal(response.status, 429, prefix);
    assert.ok(response.headers.has('retry-after'));
  }

  // Now budget is 0: archive non-FB2 /publish-info STILL returns 200 (never 429).
  const zeroIoExhausted = await fetch(`${base}/api/books/${archiveEpubId}/publish-info`, { headers });
  assert.equal(zeroIoExhausted.status, 200);
  assert.deepEqual(await zeroIoExhausted.json(), { publishYear: null, isbn: '' });

  // Exhausted guest on /facet/series/:value: renders 200 cleanly, skips cold getDetails(firstBook).
  const seriesRes = await fetch(`${base}/facet/series/${encodeURIComponent(seriesName)}`, { headers });
  assert.equal(seriesRes.status, 200);
  const seriesHtml = await seriesRes.text();
  assert.match(seriesHtml, /Guest Protection Saga/);
  assert.doesNotMatch(seriesHtml, /Extracted series hero annotation text/);
  assert.equal(getCachedBookDetails(seriesBookId), null, 'exhausted guest series view must not extract cold firstBook');

  // Exhausted guest on anonymous OPDS 1.2 & 2.0 book detail: valid XML/JSON, skips cold extraction.
  const opdsRes = await fetch(`${base}/opds/book?uid=${encodeURIComponent(opdsBookId)}`, { headers });
  assert.equal(opdsRes.status, 200);
  assert.match(opdsRes.headers.get('content-type') || '', /application\/atom\+xml/i);
  const opdsXml = await opdsRes.text();
  assert.match(opdsXml, /<entry\b/);
  assert.doesNotMatch(opdsXml, /Extracted series hero annotation text/);
  assert.equal(getCachedBookDetails(opdsBookId), null, 'exhausted guest OPDS 1.2 detail must not extract cold archive');

  const opdsV2Res = await fetch(`${base}/opds/v2/book/${encodeURIComponent(opdsV2BookId)}`, { headers });
  assert.equal(opdsV2Res.status, 200);
  assert.match(opdsV2Res.headers.get('content-type') || '', /application\/opds\+json/i);
  const opdsV2Json = await opdsV2Res.json();
  assert.equal(opdsV2Json?.metadata?.title, 'OPDS V2 Cold Book');
  assert.equal(Boolean(opdsV2Json?.metadata?.description), false);
  assert.equal(getCachedBookDetails(opdsV2BookId), null, 'exhausted guest OPDS 2.0 detail must not extract cold archive');

  // Authenticated OPDS bypasses guest budget and extracts cold details into book_details_cache.
  reqUser = { username: 'admin', role: 'admin' };
  const authOpdsRes = await fetch(`${base}/opds/book?uid=${encodeURIComponent(opdsBookId)}`, { headers });
  assert.equal(authOpdsRes.status, 200);
  assert.match(await authOpdsRes.text(), /Extracted series hero annotation text/);

  // Once cached in book_details_cache, even an exhausted guest gets the cached OPDS annotation.
  reqUser = null;
  const cachedOpdsRes = await fetch(`${base}/opds/book?uid=${encodeURIComponent(opdsBookId)}`, { headers });
  assert.equal(cachedOpdsRes.status, 200);
  assert.match(await cachedOpdsRes.text(), /Extracted series hero annotation text/);

  Date.now.mock.restore();
});

test('server sends X-Robots-Tag: noindex, nofollow on HTML, API, static, OPDS, and Lite responses', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-robots-tag-'));
  const port = await getFreePort();
  const child = spawn(process.execPath, ['--input-type=module', '--eval', `
    import { gracefulExit } from './src/server.js';
    process.stdin.once('end', () => gracefulExit(0));
    process.stdin.resume();
  `], {
    cwd: rootDir,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      DATA_DIR: dataDir,
      INPX_BOOTSTRAP_ADMIN_PASSWORD: 'TestAdminPassword123!',
      SCAN_INTERVAL_HOURS: '0',
      TELEGRAM_BOT_ENABLED: 'false'
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });

  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });

  t.after(async () => {
    if (child.exitCode === null) {
      // Windows kill() bypasses graceful shutdown and leaves SQLite open in children.
      child.stdin.end();
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
          resolve();
        }, 4000);
        child.once('close', () => { clearTimeout(timer); resolve(); });
      });
    }
    await fs.promises.rm(dataDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`server exited early (${child.exitCode}): ${stderr}`);
    }
    try {
      const res = await fetch(`${base}/health`);
      if (res.ok) {
        ready = true;
        break;
      }
    } catch {
      /* waiting for boot */
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.equal(ready, true, `server did not become ready on ${base}: ${stderr}`);

  if (process.platform === 'win32') {
    const sw = await fetch(base + '/SW.js', { headers: { 'Accept-Encoding': 'br' } });
    assert.equal(sw.status, 200);
    assert.match(sw.headers.get('cache-control'), /no-store/);
    await sw.arrayBuffer();
  }

  const paths = [
    '/login',                  // HTML
    '/',                       // HTML (redirect or home)
    '/health',                 // API
    '/api/index-status',       // API
    '/api/catalog',            // API (401/200)
    '/manifest.webmanifest',   // Static
    '/i18n/ru.js',             // Static
    '/sw.js',                  // Static
    '/styles.css',             // Static
    '/opds',                   // OPDS 1.2
    '/opds/v2',                // OPDS 2.0
    '/lite/login',             // Lite HTML
    '/lite/'                   // Lite
  ];

  for (const p of paths) {
    const res = await fetch(`${base}${p}`, { redirect: 'manual' });
    await res.arrayBuffer();
    assert.equal(
      res.headers.get('x-robots-tag'),
      'noindex, nofollow',
      `${p} (${res.status}) must send X-Robots-Tag: noindex, nofollow`
    );
  }
});
