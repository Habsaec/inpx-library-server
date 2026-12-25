/**
 * Smoke test of single-book and batch ZIP download routes in `src/routes/download.js`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { initDb, db, setSetting, createShelf, addBookToShelf } from '../src/db.js';
import { registerDownloadRoutes } from '../src/routes/download.js';
import { setDisabledDownloadFormats } from '../src/download-formats.js';

const AUTHOR_NAME = 'пелевин,виктор,олегович';
const AUTHOR_DISPLAY = 'Пелевин Виктор Олегович';
const SERIES_NAME = 'серия';
const SERIES_DISPLAY = 'Серия';

const SAMPLE_FB2 = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">
  <description><title-info><book-title>Тестовая книга</book-title></title-info></description>
  <body><section><p>Текст книги для скачивания.</p></section></body>
</FictionBook>`;

function insertBook(id, title, authors, series, fileName) {
  db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search,
      genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
      ext, date, lang, keywords, lib_rate, source_id
    ) VALUES (?, ?, ?, 'sf', ?, '1', ?, '', '', 1, ?, '', '', '', '', ?, '', 1000, ?, 0, 'fb2', '2026-11-01', 'ru', '', 0, 1)
  `).run(id, title, authors, series, title.toLowerCase(), title.toLowerCase(), fileName, id);
}

test('single and batch download routes stream files and handle validation errors', async (t) => {
  initDb();
  const booksDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-download-smoke-'));
  t.after(() => fs.rmSync(booksDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(booksDir, 'b1.fb2'), SAMPLE_FB2, 'utf8');
  fs.writeFileSync(path.join(booksDir, 'b2.fb2'), SAMPLE_FB2, 'utf8');

  for (const table of ['book_series', 'book_authors', 'books', 'authors', 'series_catalog']) {
    db.exec(`DELETE FROM ${table}`);
  }
  db.exec('DELETE FROM sources WHERE id = 1');
  db.prepare(`INSERT INTO sources (id, name, type, path, enabled) VALUES (1, 'src', 'folder', ?, 1)`).run(booksDir);
  db.prepare(`
    INSERT INTO authors (name, display_name, sort_name, search_name, book_count)
    VALUES (?, ?, 'пелевин виктор олегович', 'пелевин виктор олегович', 3)
  `).run(AUTHOR_NAME, AUTHOR_DISPLAY);
  db.prepare(`
    INSERT INTO series_catalog (name, display_name, sort_name, search_name, book_count)
    VALUES (?, ?, 'серия', 'серия', 1)
  `).run(SERIES_NAME, SERIES_DISPLAY);

  insertBook('s1:1', 'Первая книга', AUTHOR_DISPLAY, SERIES_DISPLAY, 'b1');
  insertBook('s1:2', 'Вторая книга', AUTHOR_DISPLAY, '', 'b2');
  insertBook('s1:3', 'Пропавший файл', AUTHOR_DISPLAY, '', 'missing-on-disk');
  insertBook('s1:4', 'Disabled PDF', AUTHOR_DISPLAY, '', 'missing.pdf');
  db.prepare("UPDATE books SET ext = 'pdf' WHERE id = 's1:4'").run();

  const authorId = db.prepare('SELECT id FROM authors').get().id;
  const seriesId = db.prepare('SELECT id FROM series_catalog').get().id;
  db.prepare('INSERT INTO book_authors (book_id, author_id) VALUES (?, ?), (?, ?), (?, ?)').run('s1:1', authorId, 's1:2', authorId, 's1:3', authorId);
  db.prepare('INSERT INTO book_series (book_id, series_id, series_no) VALUES (?, ?, ?)').run('s1:1', seriesId, '1');

  const shelfId = createShelf('admin', 'Подборка');
  addBookToShelf(shelfId, 's1:1');

  const app = express();
  app.use(express.json());
  let guest = true;
  app.use((req, res, next) => { req.user = guest ? null : { username: 'admin', role: 'admin' }; next(); });
  registerDownloadRoutes(app);
  app.use((err, req, res, _next) => {
    const status = err?.code === 'BOOK_FILE_MISSING' ? 404 : 500;
    res.status(status).send(err?.code || err?.message || 'error');
  });

  const server = await new Promise((resolve) => {
    const listener = http.createServer(app).listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  setSetting('allow_anonymous_download', '1');
  setSetting('allow_anonymous_opds', '1');
  setSetting('anonymous_samples_only', '1');
  for (const [url, method, status] of [
    ['/download/s1:1?format=fb2', 'GET', 302],
    ['/download/s1:1?opds=1', 'GET', 401],
    ['/download/batch?ids=s1:1', 'GET', 302],
    ['/download/batch?opds=1', 'POST', 401]
  ]) {
    const res = await fetch(base + url, { redirect: 'manual', method });
    assert.equal(res.status, status);
    assert.equal(res.headers.get('content-disposition'), null);
  }
  setSetting('anonymous_samples_only', '0');
  assert.equal((await fetch(base + '/download/s1:1?format=fb2')).status, 200);
  guest = false;
  setSetting('anonymous_samples_only', '1');

  // Single book download: FB2, FB2.ZIP, 404 unknown, 404 missing file on disk
  const fb2Res = await fetch(`${base}/download/s1:1?format=fb2`);
  assert.equal(fb2Res.status, 200);
  assert.match(fb2Res.headers.get('cache-control') || '', /no-store/);
  assert.match(fb2Res.headers.get('vary') || '', /Cookie/i);
  assert.match(fb2Res.headers.get('vary') || '', /Authorization/i);
  assert.match(fb2Res.headers.get('content-disposition') || '', /^attachment;/i);
  const fb2Text = await fb2Res.text();
  assert.ok(fb2Text.includes('Текст книги для скачивания.'));

  const fb2ZipRes = await fetch(`${base}/download/s1:1?format=fb2zip`);
  assert.equal(fb2ZipRes.status, 200);
  const fb2ZipBuf = Buffer.from(await fb2ZipRes.arrayBuffer());
  assert.equal(fb2ZipBuf.subarray(0, 2).toString('ascii'), 'PK');

  assert.equal((await fetch(`${base}/download/s1:999`)).status, 404);
  assert.equal((await fetch(`${base}/download/s1:3?format=fb2`)).status, 404);

  // Batch GET validation errors
  assert.equal((await fetch(`${base}/download/batch`)).status, 400);
  assert.equal((await fetch(`${base}/download/batch?facet=genres&value=sf`)).status, 400);
  assert.equal((await fetch(`${base}/download/batch?shelf=999999`)).status, 404);
  assert.equal((await fetch(`${base}/download/batch?ids=s1:999`)).status, 400);

  // Batch GET by ad-hoc ids (includes a missing-on-disk book -> _batch_report.txt appended)
  db.prepare('DELETE FROM user_downloads WHERE username = ?').run('admin');
  const batchIdsRes = await fetch(`${base}/download/batch?ids=s1:1,s1:3&format=fb2`);
  assert.equal(batchIdsRes.status, 200);
  assert.equal(batchIdsRes.headers.get('x-batch-requested'), '2');
  const batchIdsBuf = Buffer.from(await batchIdsRes.arrayBuffer());
  assert.equal(batchIdsBuf.subarray(0, 2).toString('ascii'), 'PK');
  assert.ok(batchIdsBuf.includes(Buffer.from('_batch_report.txt')), 'missing book produces _batch_report.txt');
  const batchDownloaded = db.prepare('SELECT book_id FROM user_downloads WHERE username = ? ORDER BY book_id').all('admin').map((r) => r.book_id);
  assert.deepEqual(batchDownloaded, ['s1:1'], 'batch ZIP records only successfully included books in download history');

  // One failing history row rolls back the whole batch history (no partial signal) and still delivers the ZIP.
  db.exec("CREATE TEMP TRIGGER fail_batch_history BEFORE INSERT ON user_downloads WHEN NEW.book_id = 's1:2' BEGIN SELECT RAISE(ABORT, 'forced history failure'); END");
  try {
    db.prepare('DELETE FROM user_downloads WHERE username = ?').run('admin');
    const batchPartialHistory = await fetch(`${base}/download/batch?ids=s1:1,s1:2&format=fb2`);
    assert.equal(batchPartialHistory.status, 200);
    await batchPartialHistory.arrayBuffer();
    const afterFailure = db.prepare('SELECT COUNT(*) AS n FROM user_downloads WHERE username = ?').get('admin').n;
    assert.equal(afterFailure, 0, 'a failed second insert must roll back the first batch history row');
  } finally {
    db.exec('DROP TRIGGER IF EXISTS fail_batch_history');
    db.prepare('DELETE FROM user_downloads WHERE username = ?').run('admin');
  }

  // Batch GET by shelf with perBookZip=1
  const batchShelfRes = await fetch(`${base}/download/batch?shelf=${shelfId}&format=fb2&perBookZip=1`);
  assert.equal(batchShelfRes.status, 200);
  const batchShelfBuf = Buffer.from(await batchShelfRes.arrayBuffer());
  assert.equal(batchShelfBuf.subarray(0, 2).toString('ascii'), 'PK');

  // Batch GET by series facet
  const batchSeriesRes = await fetch(`${base}/download/batch?facet=series&value=${encodeURIComponent(SERIES_NAME)}&format=fb2`);
  assert.equal(batchSeriesRes.status, 200);
  const batchSeriesBuf = Buffer.from(await batchSeriesRes.arrayBuffer());
  assert.equal(batchSeriesBuf.subarray(0, 2).toString('ascii'), 'PK');

  // Batch POST validation & happy paths
  const postJson = (body) => fetch(`${base}/download/batch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });

  assert.equal((await postJson({})).status, 400);
  assert.equal((await postJson({ ids: ['s1:999'] })).status, 400);
  assert.equal((await postJson({ facet: 'authors', value: AUTHOR_NAME, ids: [] })).status, 400);

  const postIdsRes = await postJson({ ids: ['s1:1', 's1:2'], format: 'fb2' });
  assert.equal(postIdsRes.status, 200);
  assert.equal(Buffer.from(await postIdsRes.arrayBuffer()).subarray(0, 2).toString('ascii'), 'PK');

  const postFacetRes = await postJson({ facet: 'authors', value: AUTHOR_NAME, format: 'fb2' });
  assert.equal(postFacetRes.status, 200);
  assert.equal(Buffer.from(await postFacetRes.arrayBuffer()).subarray(0, 2).toString('ascii'), 'PK');

  // A mixed batch with one book that has no enabled format must fail before any ZIP bytes are sent.
  setDisabledDownloadFormats(['pdf']);
  try {
    const mixed = await fetch(`${base}/download/batch?ids=s1:1,s1:4`);
    assert.equal(mixed.status, 400);
    assert.ok(!(mixed.headers.get('content-type') || '').includes('zip'), 'no partial ZIP must be sent');
    assert.ok((await mixed.text()).length > 0);
  } finally {
    setDisabledDownloadFormats([]);
  }
});
