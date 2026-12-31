/**
 * Book-level routes of `src/routes/library.js` (details, publish info, batch details, review,
 * cover, cover thumb, illustrations, author photo / portrait, reader page, raw content, admin edit)
 * against a real FB2 file in a temporary folder source. Rendered with the REAL templates.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { ZipArchive } from 'archiver';
import unzipper from 'unzipper';
import express from 'express';
import iconv from 'iconv-lite';
import { initDb, db, setSetting } from '../src/db.js';
import { allowGuestMedia, GUEST_MEDIA_PER_MINUTE } from '../src/middleware/rate-limiter-browse.js';
import { registerLibraryRoutes } from '../src/routes/library.js';
import { coverAlt, renderCover } from '../src/templates/shared/helpers.js';
import * as templates from '../src/templates.js';
import { stopQueryWorker } from '../src/services/query-pool.js';

// 1×1 transparent PNG
const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

const FB2 = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink">
  <description>
    <title-info>
      <genre>sf</genre>
      <author><first-name>Route</first-name><last-name>Tester</last-name></author>
      <book-title>Route Book</book-title>
      <annotation><p>An annotation for the route test.</p></annotation>
      <coverpage><image l:href="#cover.png"/></coverpage>
      <lang>en</lang>
    </title-info>
    <publish-info><publisher>Test Press</publisher><year>2001</year></publish-info>
  </description>
  <body>
    <section><title><p>Chapter 1</p></title><p>Hello route world.</p><image l:href="#pic.png"/></section>
  </body>
  <binary id="cover.png" content-type="image/png">${PNG_1PX}</binary>
  <binary id="pic.png" content-type="image/png">${PNG_1PX}</binary>
</FictionBook>`;

const SOURCE_ID = 71;
const BOOK_ID = 'route-book-1';

async function buildSampleRouteEpub() {
  const archive = new ZipArchive();
  const chunks = [];
  archive.on('data', (chunk) => chunks.push(chunk));
  const done = new Promise((resolve, reject) => {
    archive.on('end', () => resolve(Buffer.concat(chunks)));
    archive.on('error', reject);
  });
  archive.append(Buffer.from('application/epub+zip', 'ascii'), { name: 'mimetype', store: true });
  archive.append('<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>', { name: 'META-INF/container.xml' });
  archive.append('<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Route EPUB</dc:title></metadata><manifest><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="ch2.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>', { name: 'OPS/content.opf' });
  archive.append('<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>EPUB <em>Start</em></h1><p>Opening paragraph.</p></body></html>', { name: 'OPS/ch1.xhtml' });
  archive.append('<html xmlns="http://www.w3.org/1999/xhtml"><body><p>' + 'q'.repeat(1000) + 'EPUB_SECRET</p></body></html>', { name: 'OPS/ch2.xhtml' });
  await archive.finalize();
  return done;
}

test('book-level library routes work against a real FB2 in a folder source', async (t) => {
  initDb();
  const anthology = { id: BOOK_ID, title: 'A & B', authors: 'Tester,Route,:Other,Writer,:' };
  assert.equal(coverAlt(anthology), 'Tester Route - A & B');
  assert.equal(coverAlt({ title: 'Title' }), 'Title');
  assert.match(renderCover(anthology), /alt="Tester Route - A &amp; B"/);
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'library-book-routes-'));
  const routeEpubBuf = await buildSampleRouteEpub();
  fs.writeFileSync(path.join(folder, 'route-book.fb2'), FB2, 'utf8');
  fs.writeFileSync(path.join(folder, 'route-pdf.pdf'), '%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF', 'utf8');
  fs.writeFileSync(path.join(folder, 'route-txt.txt'), 'Sample plain text book content '.repeat(30), 'utf8');
  fs.writeFileSync(path.join(folder, 'route-epub.epub'), routeEpubBuf);
  db.prepare('DELETE FROM books WHERE id IN (?, ?, ?, ?)').run(BOOK_ID, 'route-book-pdf', 'route-book-txt', 'route-book-epub');
  db.prepare('DELETE FROM sources WHERE id = ?').run(SOURCE_ID);
  db.prepare(`INSERT INTO sources (id, name, type, path, enabled) VALUES (?, 'route-src', 'folder', ?, 1)`).run(SOURCE_ID, folder);
  db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort, series_sort, series_index,
      title_search, authors_search, series_search, genres_search, keywords_search,
      file_name, archive_name, size, lib_id, deleted, ext, date, lang, keywords, lib_rate, source_id
    ) VALUES (?, 'Route Book', 'Tester,Route', 'sf', '', '', 'route book', 'tester route', '', 0,
      'route book', 'tester route', '', 'sf', '', 'route-book', '', ?, 'rb1', 0, 'fb2', '2026-11-01', 'en', '', 0, ?)
  `).run(BOOK_ID, Buffer.byteLength(FB2), SOURCE_ID);
  db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort, series_sort, series_index,
      title_search, authors_search, series_search, genres_search, keywords_search,
      file_name, archive_name, size, lib_id, deleted, ext, date, lang, keywords, lib_rate, source_id
    ) VALUES ('route-book-pdf', 'Route PDF', 'Tester,Route', 'sf', '', '', 'route pdf', 'tester route', '', 0,
      'route pdf', 'tester route', '', 'sf', '', 'route-pdf', '', 64, 'rb-pdf', 0, 'pdf', '2026-11-01', 'en', '', 0, ?)
  `).run(SOURCE_ID);
  db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort, series_sort, series_index,
      title_search, authors_search, series_search, genres_search, keywords_search,
      file_name, archive_name, size, lib_id, deleted, ext, date, lang, keywords, lib_rate, source_id
    ) VALUES ('route-book-txt', 'Route TXT', 'Tester,Route', 'sf', '', '', 'route txt', 'tester route', '', 0,
      'route txt', 'tester route', '', 'sf', '', 'route-txt', '', 1024, 'rb-txt', 0, 'txt', '2026-11-01', 'en', '', 0, ?)
  `).run(SOURCE_ID);
  db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort, series_sort, series_index,
      title_search, authors_search, series_search, genres_search, keywords_search,
      file_name, archive_name, size, lib_id, deleted, ext, date, lang, keywords, lib_rate, source_id
    ) VALUES ('route-book-epub', 'Route EPUB', 'Tester,Route', 'sf', '', '', 'route epub', 'tester route', '', 0,
      'route epub', 'tester route', '', 'sf', '', 'route-epub', '', ?, 'rb-epub', 0, 'epub', '2026-11-01', 'en', '', 0, ?)
  `).run(routeEpubBuf.length, SOURCE_ID);
  const scopedBookId = `${SOURCE_ID}:legacy\u0000main.inp\u0000book\u0000fb2`;
  const legacyScopedId = `${SOURCE_ID}:legacy\uFFFDmain.inp\uFFFDbook\uFFFDfb2`;
  db.prepare('DELETE FROM books WHERE id = ?').run(scopedBookId);
  db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort, series_sort, series_index,
      title_search, authors_search, series_search, genres_search, keywords_search,
      file_name, archive_name, size, lib_id, deleted, ext, date, lang, keywords, lib_rate, source_id
    ) VALUES (?, 'Route Book Legacy', 'Tester,Route', 'sf', '', '', 'route book legacy', 'tester route', '', 0,
      'route book legacy', 'tester route', '', 'sf', '', 'route-book', '', ?, 'rb-legacy', 0, 'fb2', '2026-11-01', 'en', '', 0, ?)
  `).run(scopedBookId, Buffer.byteLength(FB2), SOURCE_ID);

  const app = express();
  app.set('trust proxy', 'loopback');
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  let guest = true;
  app.use((req, _res, next) => { req.user = guest ? null : { username: 'admin', role: 'admin' }; req.csrfToken = 'csrf'; next(); });
  registerLibraryRoutes(app, {
    getCachedStats: () => ({ totalBooks: 1, totalAuthors: 1, totalSeries: 0, totalGenres: 1, totalLanguages: 1 }),
    templates: Object.fromEntries([
      'renderHome', 'renderCatalog', 'renderLibraryView', 'renderBrowsePage', 'renderFacetBooks',
      'renderAuthorFacetPage', 'renderAuthorOutsideSeriesPage', 'renderBook', 'renderFavorites',
      'renderShelves', 'renderShelfDetail', 'renderReader', 'renderMyLibrary',
      'renderReaderBookmarksPage', 'renderReaderNotesPage'
    ].map((name) => [name, templates[name]]))
  });
  // Errors forwarded with next(err) must not hang the request.
  app.use((err, _req, res, _next) => res.status(500).send(String(err?.message || err)));
  const server = await new Promise((resolve) => {
    const listener = http.createServer(app).listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => {
    server.close();
    stopQueryWorker();
    db.prepare('DELETE FROM books WHERE id IN (?, ?, ?, ?, ?)').run(BOOK_ID, 'route-book-pdf', 'route-book-txt', 'route-book-epub', scopedBookId);
    db.prepare('DELETE FROM sources WHERE id = ?').run(SOURCE_ID);
    fs.rmSync(folder, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const id = encodeURIComponent(BOOK_ID);

  const guestPage = () => fetch(base + '/book/' + id).then(r => r.text());
  const openReader = () => fetch(base + '/read/' + id, { redirect: 'manual' });
  setSetting('allow_anonymous_browse', '1');
  setSetting('fantlab_enabled', '1');
  setSetting('litres_enabled', '1');
  const ip = '192.0.2.207';
  const headers = { 'X-Forwarded-For': ip, 'Content-Type': 'application/json' };
  const batchRequest = () => fetch(base + '/api/books/details-batch', {
    method: 'POST', headers, body: JSON.stringify({ ids: [id, 'route-book-txt'] })
  });
  // Leave one token. A batch with two cold books must fail without a partial extraction.
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  function reserve(cost) {
    assert.equal(allowGuestMedia({ ip }, null, cost), true);
  }
  reserve(GUEST_MEDIA_PER_MINUTE - 1);
  const limited = await batchRequest();
  assert.equal(limited.status, 429);
  assert.equal((await limited.json()).code, 'RATE_LIMITED');
  assert.equal(limited.headers.get('retry-after'), '1');
  reserve(1);
  for (const reqPath of [
    '/book/' + id,
    '/api/books/' + id + '/publish-info',
    '/api/books/' + id + '/details',
    '/api/books/' + id + '/cover',
    '/api/books/' + id + '/cover-thumb',
    '/api/books/' + id + '/review',
    '/api/books/' + id + '/illustrations',
    '/api/books/' + id + '/illustration/0',
    '/api/books/' + id + '/author-photo',
    '/api/authors/portrait?name=Tester'
  ]) {
    const blocked = await fetch(base + reqPath, { headers });
    assert.equal(blocked.status, 429, reqPath);
    assert.ok(Number(blocked.headers.get('retry-after')) >= 1, `${reqPath}: Retry-After`);
    assert.match(blocked.headers.get('content-type'), reqPath.startsWith('/api/') ? /application\/json/ : /text\/plain/);
  }
  const guestDetails = await fetch(base + '/api/books/' + id + '/details');
  const flags = await guestDetails.json();
  assert.equal(flags.fantlabEnabled, false);
  assert.equal(flags.litresEnabled, false);
  const cachedPublish = await fetch(base + '/api/books/' + id + '/publish-info', { headers });
  assert.equal(cachedPublish.status, 200);
  assert.equal((await cachedPublish.json()).publishYear, 2001);
  assert.equal((await fetch(base + '/book/' + id, { headers })).status, 200);
  assert.equal((await fetch(base + '/api/books/' + id + '/cover-thumb')).status, 200);
  assert.equal((await fetch(base + '/api/books/' + id + '/cover-thumb', { headers })).status, 200);
  guest = false;
  assert.equal((await batchRequest()).status, 200);
  guest = true;
  const warmBatch = await batchRequest();
  assert.equal(warmBatch.status, 200);
  assert.ok((await warmBatch.json()).items[id]);
  Date.now.mock.restore();
  assert.ok((await guestPage()).includes('href="/read/' + id + '"'), 'legacy guest reading');
  assert.equal((await openReader()).status, 200);
  setSetting('allow_anonymous_read', '0');
  const preview = await guestPage();
  assert.doesNotMatch(preview, /data-fantlab-root/);
  assert.match(preview, /alt="Tester Route - Route Book"/);
  assert.match(preview, /An annotation for the route test/);
  assert.match(preview, /data-read-allowed="0"/);
  assert.doesNotMatch(preview, /href="\/read\//);
  const denied = await openReader();
  assert.equal(denied.status, 302);
  assert.equal(denied.headers.get('location'), '/login');
  for (const suffix of ['', '/book.fb2']) {
    const response = await fetch(base + '/api/books/' + id + '/content' + suffix);
    assert.equal(response.status, 401);
    assert.equal((await response.json()).code, 'UNAUTHORIZED');
  }
  setSetting('allow_anonymous_read', '1');
  assert.match(await guestPage(), /data-read-allowed="1"/);
  assert.equal((await fetch(base + '/api/books/' + id + '/content')).status, 200);
  setSetting('anonymous_samples_only', '1');
  const restrictedPage = await guestPage();
  assert.match(restrictedPage, /data-samples-only="1"/);
  assert.match(restrictedPage, /Читать фрагмент|Read sample/);
  assert.match(restrictedPage, /data-download-allowed="0"/);
  const sampleReaderHtml = await (await openReader()).text();
  assert.match(sampleReaderHtml, /__READER_SAMPLE=true/);
  assert.match(sampleReaderHtml, /id="toolbar-chapter">\((?:ознакомительный фрагмент|sample excerpt)\)<\/span>/);
  assert.match(sampleReaderHtml, /id="ft-chapter">\((?:ознакомительный фрагмент|sample excerpt)\)<\/span>/);
  assert.match(sampleReaderHtml, /End of sample\. Sign in to read the full book\.|Конец фрагмента\. Войдите, чтобы прочитать книгу целиком\./);
  // Non-sampleable format (PDF) shows Sign in CTA on book page and redirects /read to /login.
  const guestPdfBook = await fetch(base + '/book/route-book-pdf').then(r => r.text());
  assert.match(guestPdfBook, /href="\/login"/);
  assert.match(guestPdfBook, /Sample unavailable|Фрагмент недоступен/);
  assert.doesNotMatch(guestPdfBook, /href="\/read\/route-book-pdf"/);
  const guestPdfRead = await fetch(base + '/read/route-book-pdf', { redirect: 'manual' });
  assert.equal(guestPdfRead.status, 302);
  assert.equal(guestPdfRead.headers.get('location'), '/login');
  // TXT opens as a sample for guests, then redirects cleanly to /book/:id once logged in.
  const guestTxtRead = await fetch(base + '/read/route-book-txt', { redirect: 'manual' });
  assert.equal(guestTxtRead.status, 200);
  assert.match(await guestTxtRead.text(), /__READER_SAMPLE=true/);
  const contentUrl = base + '/api/books/' + id + '/content';
  for (const suffix of ['', '/book.fb2', '/sample.epub', '/other.epub?format=fb2&opds=1']) {
    assert.equal((await fetch(contentUrl + suffix)).status, 401);
  }
  const sampleUrl = contentUrl + '/sample.fb2';
  const sample = await fetch(sampleUrl);
  assert.equal(sample.status, 200);
  assert.match(sample.headers.get('cache-control'), /no-store/);
  assert.match(sample.headers.get('vary') || '', /Cookie/i);
  assert.match(sample.headers.get('vary') || '', /Authorization/i);
  const xml = await sample.text();
  assert.match(xml, /<book-title>Route Book<\/book-title>/);
  assert.match(xml, /<coverpage><image l:href="#cover\.png"\/><\/coverpage>/);
  assert.match(xml, /<binary id="cover\.png"/);
  assert.match(xml, /<title><p>Ch<\/p><\/title>\n<subtitle id="inpx-sample-subtitle">\((?:ознакомительный фрагмент|sample excerpt)\)<\/subtitle>/);
  assert.doesNotMatch(xml, /Hello route world|pic\.png/);
  assert.equal(await (await fetch(sampleUrl + '?offset=15', { headers: { Range: 'bytes=12-' } })).text(), xml);

  // EPUB guest sample serves native sample.epub and rejects wrong filenames with 401
  const guestEpubRead = await fetch(base + '/read/route-book-epub');
  assert.equal(guestEpubRead.status, 200);
  const guestEpubHtml = await guestEpubRead.text();
  assert.match(guestEpubHtml, /__READER_SAMPLE=true/);
  assert.match(guestEpubHtml, /__READER_BOOK_EXT="epub"/);
  const epubContentUrl = base + '/api/books/route-book-epub/content';
  for (const suffix of ['', '/sample.fb2', '/book.epub']) {
    assert.equal((await fetch(epubContentUrl + suffix)).status, 401);
  }
  const epubSampleRes = await fetch(epubContentUrl + '/sample.epub');
  assert.equal(epubSampleRes.status, 200);
  assert.match(epubSampleRes.headers.get('content-type') || '', /application\/epub\+zip/i);
  const epubSampleBuf = Buffer.from(await epubSampleRes.arrayBuffer());
  const epubDir = await unzipper.Open.buffer(epubSampleBuf);
  const epubFiles = new Map();
  for (const entry of epubDir.files) {
    if (entry.type !== 'Directory') epubFiles.set(entry.path, await entry.buffer());
  }
  assert.equal(epubFiles.get('mimetype')?.toString('ascii'), 'application/epub+zip');
  assert.match(
    epubFiles.get('OPS/ch1.xhtml')?.toString('utf8') || '',
    /<h1>EPUB <em>Start<\/em><\/h1>\n<p class="inpx-sample-subtitle" style="[^"]*">\((?:ознакомительный фрагмент|sample excerpt)\)<\/p>/
  );
  assert.doesNotMatch(epubFiles.get('OPS/ch2.xhtml')?.toString('utf8') || '', /EPUB_SECRET/);
  guest = false;
  assert.match(await (await fetch(contentUrl)).text(), /Hello route world/);
  assert.match(await (await openReader()).text(), /__READER_SAMPLE=false/);
  const authedTxtRead = await fetch(base + '/read/route-book-txt', { redirect: 'manual' });
  assert.equal(authedTxtRead.status, 302);
  assert.equal(authedTxtRead.headers.get('location'), '/book/route-book-txt');
  guest = true;
  setSetting('allow_anonymous_read', '0');
  assert.equal((await fetch(sampleUrl)).status, 401);
  setSetting('allow_anonymous_read', '1');
  setSetting('allow_anonymous_browse', '0');
  assert.equal((await fetch(sampleUrl)).status, 401);
  setSetting('allow_anonymous_browse', '1');
  setSetting('anonymous_samples_only', '0');
  assert.match(await (await fetch(contentUrl)).text(), /Hello route world/);
  setSetting('allow_anonymous_browse', '0');
  assert.equal((await openReader()).status, 302);
  setSetting('allow_anonymous_read', '0');
  guest = false;

  // Book page and reader page render with the real templates
  for (const page of [`/book/${id}`, `/read/${id}`]) {
    const res = await fetch(base + page, { redirect: 'manual' });
    const body = await res.text();
    assert.equal(res.status, 200, `${page} -> ${res.status} ${body.slice(0, 300)}`);
    assert.doesNotMatch(body, /Cannot read propert|is not a function|SQLITE_/i, `${page}: leaked internals`);
    if (page === `/book/${id}`) {
      assert.match(body, /data-fantlab-can-link="1"/);
    }
  }

  // Details parse the real FB2 (annotation)
  const details = await fetch(`${base}/api/books/${id}/details`);
  assert.equal(details.status, 200);
  const detailsBody = await details.json();
  assert.equal(detailsBody.fantlabEnabled, true);
  assert.equal(detailsBody.litresEnabled, true);

  const publish = await fetch(`${base}/api/books/${id}/publish-info`);
  assert.equal(publish.status, 200);

  const batch = await fetch(`${base}/api/books/details-batch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids: [BOOK_ID, 'missing-book-id'] })
  });
  assert.equal(batch.status, 200);
  const batchLegacy = await fetch(`${base}/api/books/details-batch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids: [legacyScopedId] })
  });
  assert.equal(batchLegacy.status, 200);
  const legacyItems = (await batchLegacy.json()).items;
  assert.match(String(legacyItems[legacyScopedId]?.annotation || ''), /An annotation for the route test/);
  assert.equal(legacyItems[legacyScopedId]?.coverAvailable, true);

  // Raw content streams the original file
  const content = await fetch(`${base}/api/books/${id}/content`);
  assert.equal(content.status, 200);
  assert.match(content.headers.get('content-type'), /application\/xml; charset=utf-8/i);
  assert.deepEqual(Buffer.from(await content.arrayBuffer()), Buffer.from(FB2));

  const fb2Path = path.join(folder, 'route-book.fb2');
  const russian = FB2.replace('Hello route world', 'Привет, мир');
  try {
    fs.writeFileSync(fb2Path, iconv.encode(russian.replace('utf-8', 'windows-1251'), 'windows-1251'));
    const legacy = await fetch(`${base}/api/books/${id}/content`);
    assert.equal(await legacy.text(), russian);
  } finally {
    fs.writeFileSync(fb2Path, FB2);
  }

  // Cover / thumb / illustrations / review / author photo / portrait answer without a server error
  for (const endpoint of [
    `/api/books/${id}/cover`,
    `/api/books/${id}/cover-thumb`,
    `/api/books/${id}/illustrations`,
    `/api/books/${id}/illustration/0`,
    `/api/books/${id}/illustration/999`,
    `/api/books/${id}/review`,
    `/api/books/${id}/author-photo`,
    `/api/authors/portrait?name=${encodeURIComponent('Tester,Route')}`
  ]) {
    const res = await fetch(base + endpoint);
    await res.arrayBuffer();
    assert.ok(res.status < 500, `${endpoint} -> ${res.status}`);
  }

  // Unknown book: 404 everywhere, never 500
  for (const endpoint of ['/book/nope-404', '/api/books/nope-404/details', '/api/books/nope-404/content', '/read/nope-404']) {
    const res = await fetch(base + endpoint, { redirect: 'manual' });
    await res.arrayBuffer();
    assert.ok(res.status === 404 || res.status === 302, `${endpoint} -> ${res.status}`);
  }

  const uploadCover = (data, title = 'Cover edit') => {
    const body = new FormData();
    body.set('title', title);
    body.append('authors', 'First');
    body.append('authors', 'Second');
    body.set('cover', new Blob([data], { type: 'image/png' }), 'cover.png');
    return fetch(base + '/book/' + id + '/edit', { method: 'POST', body, redirect: 'manual' });
  };
  guest = true;
  assert.ok([302, 401, 403].includes((await uploadCover('bad')).status));
  guest = false;
  const sharp = await (await import('../src/services/sharp-loader.js')).getSharp();
  if (sharp) {
    const covers = async (previous = []) => Promise.all(['cover', 'cover-thumb', 'cover-thumb?hd=1'].map(async (suffix, i) => {
      const response = await fetch(base + '/api/books/' + id + '/' + suffix, {
        headers: previous[i] ? { 'If-None-Match': previous[i] } : {}
      });
      assert.equal(response.status, 200, suffix);
      await response.arrayBuffer();
      return response.headers.get('etag');
    }));
    const original = await covers();
    let tags = original;
    for (const background of ['red', 'blue']) {
      const data = await sharp({ create: { width: 80, height: 120, channels: 3, background } }).png().toBuffer();
      assert.equal((await uploadCover(data)).status, 200);
      const delivered = await (await fetch(base + '/api/books/' + id + '/content')).text();
      assert.match(delivered, /<book-title>Cover edit<\/book-title>/);
      assert.match(delivered, /id="inpx-editor-cover.jpg"/);
      assert.equal(fs.readFileSync(path.join(folder, 'route-book.fb2'), 'utf8'), FB2);
      tags = await covers(tags);
      assert.match(await guestPage(), /data-cover-restore/);
      assert.match(await guestPage(), /value="First"[\s\S]*value="Second"/);
    }
    for (const bad of [Buffer.from('not an image'), Buffer.alloc(5 * 1024 * 1024 + 1)]) {
      assert.equal((await uploadCover(bad, 'Rejected title')).status, 400);
      assert.doesNotMatch(await guestPage(), /Rejected title/);
      assert.deepEqual(await covers(), tags);
    }
    const editMetadata = body => fetch(base + '/book/' + id + '/edit', {
      method: 'POST', body: new URLSearchParams({ title: 'Updated', ...body }), redirect: 'manual'
    });
    assert.equal((await editMetadata({})).status, 302);
    assert.deepEqual(await covers(), tags);
    assert.equal((await editMetadata({ resetCover: '1' })).status, 302);
    const reset = await (await fetch(base + '/api/books/' + id + '/content')).text();
    assert.match(reset, /<book-title>Updated<\/book-title>/);
    assert.doesNotMatch(reset, /inpx-editor-cover/);
    assert.deepEqual(await covers(tags), original);
    assert.doesNotMatch(await guestPage(), /data-cover-restore/);
  } else {
    assert.equal((await uploadCover('bad')).status, 503);
  }

  const editHelp = (await guestPage()).match(/<div class="book-edit-help">([\s\S]*?)<\/div>/)?.[1] || '';
  assert.doesNotMatch(await guestPage(), /book-edit-progress/);
  assert.doesNotMatch(editHelp, /\.bak/i);
  for (const term of ['ZIP', '7z', '48', 'EPUB', 'Telegram', 'Android']) assert.ok(editHelp.includes(term), term);
  const sourceFile = path.join(folder, 'route-book.fb2');
  const postFile = (editMode, title) => fetch(base + '/book/' + id + '/edit', {
    method: 'POST', body: new URLSearchParams({ title, editMode, confirmWrite: '1', lang: 'ru', authors: 'Tester,Route', genres: 'sf' }), redirect: 'manual'
  });
  assert.equal((await fetch(base + '/book/' + id + '/edit', {
    method: 'POST', body: new URLSearchParams({ title: 'Unconfirmed', editMode: 'file' }), redirect: 'manual'
  })).status, 400);
  const corrected = await postFile('copy', 'Draft & copy');
  assert.equal(corrected.status, 200);
  assert.match(corrected.headers.get('content-disposition'), /attachment/);
  assert.match(await corrected.text(), /Draft &amp; copy/);
  assert.equal(fs.readFileSync(sourceFile, 'utf8'), FB2);
  assert.doesNotMatch(await guestPage(), /Draft &amp; copy/);
  const entriesBeforeWrite = fs.readdirSync(folder).sort();
  const written = await postFile('file', 'On disk');
  assert.equal(written.status, 302);
  assert.match(await guestPage(), /On disk/);
  assert.match(fs.readFileSync(sourceFile, 'utf8'), /<book-title>On disk<\/book-title>/);
  assert.deepEqual(fs.readdirSync(folder).sort(), entriesBeforeWrite);
  async function backgroundEdit(title) {
    const body = new FormData();
    for (const [k,v] of Object.entries({ title, background: '1', editMode: 'file', confirmWrite: '1', authors: 'Tester,Route', lang: 'ru' })) body.set(k,v);
    const response = await fetch(base + '/book/' + id + '/edit', { method: 'POST', body });
    assert.equal(response.status, 202);
    const result = await response.json();
    assert.ok(result.job);
    // The writer is a separate Node process sharing CPU with the entire test suite.
    const deadline = performance.now() + 30_000;
    let status;
    do {
      const poll = await fetch(base + '/book-edit-status/' + result.job, { signal: AbortSignal.timeout(5000) });
      assert.equal(poll.status, 200);
      status = await poll.json();
      assert.equal(status.id, result.job);
      if (status.done) return status;
      await new Promise(resolve => setTimeout(resolve, 100));
    } while (performance.now() < deadline);
    assert.fail('background write did not finish: ' + JSON.stringify(status));
  }
  assert.equal((await backgroundEdit('Background title')).failed, false);
  assert.match(await guestPage(), /Background title/);
  assert.match(fs.readFileSync(sourceFile, 'utf8'), /Background title/);
  fs.writeFileSync(sourceFile, 'broken');
  assert.equal((await backgroundEdit('On disk')).failed, true);
  assert.match(await guestPage(), /data-state="error"/);
  assert.equal((await postFile('file', 'Must fail')).status, 400);
  assert.equal(fs.readFileSync(sourceFile, 'utf8'), 'broken');
  assert.deepEqual(fs.readdirSync(folder).sort(), entriesBeforeWrite);
  assert.match(await guestPage(), /Background title/);
  fs.writeFileSync(sourceFile, FB2);

  // Admin metadata edit redirects back to the book
  const edit = await fetch(`${base}/book/${id}/edit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams([
      ['authors', 'Иванов Иван'], ['originalAuthor', 'Иванов,Иван,'], ['authors', 'Автор Второй'],
      ['genres', 'sf_history'], ['genres', 'sf_action'], ['keywords', 'тест, сборник'],
      ['series', 'Первый цикл'], ['seriesNo', '3'], ['series', ''], ['seriesNo', '4'],
      ['series', 'Другой цикл'], ['seriesNo', '9'],
      ['title', 'Route Book Edited'], ['workTitles', ''], ['workTitles', 'Ночь: рассказ'],
      ['workTitles', 'Мир & <текст>'], ['workTitles', 'Третий'], ['workTitles', 'Четвёртый']
    ]),
    redirect: 'manual'
  });
  assert.equal(edit.status, 302);
  const edited = await guestPage();
  assert.match(edited, /class="book-detail-title">Route Book Edited<\/h1>/);
  assert.match(edited, /<details class="book-works">[\s\S]*Ночь: рассказ · Мир &amp; &lt;текст&gt; · Третий[\s\S]*Четвёртый/);
  assert.match(edited, /name="workTitles"[^>]+value="Ночь: рассказ"/);
  assert.ok(!edited.includes('Мир & <текст>'));
  for (const [field, values] of Object.entries({
    originalAuthor: ['Иванов,Иван', 'Автор Второй'], genres: ['sf_history', 'sf_action'],
    series: ['Первый цикл', 'Другой цикл'], seriesNo: ['3', '9'], keywords: ['тест, сборник']
  })) {
    for (const value of values) assert.match(edited, new RegExp(`name="${field}"[^>]*value="${value}"`));
  }

  // Personal pages around the book
  const yearRedir = await fetch(`${base}/library/year?year=2026`, { redirect: 'manual' });
  assert.equal(yearRedir.status, 302);
  assert.equal(yearRedir.headers.get('location'), '/profile?year=2026');
  for (const page of ['/library/bookmarks', '/library/notes']) {
    const res = await fetch(base + page, { redirect: 'manual' });
    await res.arrayBuffer();
    assert.equal(res.status, 200, `${page} -> ${res.status}`);
  }
});
