/**
 * Smoke test of the user API routes registered by `src/routes/user-api.js`
 * (bookmarks, want-to-read, ratings, read marks, shelves, favorites, import, emails,
 * device tokens, QR pairing, and delivery error branches).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import vm from 'node:vm';
import { bookRefUrlRewrite } from '../src/middleware/book-ref-rewrite.js';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import nodemailer from 'nodemailer';
import { renderHome } from '../src/templates/library/home.js';
import { renderShelfDetail } from '../src/templates/library/shelves.js';
import { renderReaderBookmarksPage, renderYearReviewBody } from '../src/templates/library/profile.js';
import { initDb, db, setSmtpSettings, getUserYearReview, getUserStats } from '../src/db.js';
import { registerUserApiRoutes } from '../src/routes/user-api.js';
import { setDisabledDownloadFormats } from '../src/download-formats.js';
import { stopQueryWorker } from '../src/services/query-pool.js';

const AUTHOR_NAME = 'пелевин,виктор,олегович';
const AUTHOR_DISPLAY = 'Пелевин Виктор Олегович';
const SERIES_NAME = 'серия';
const SERIES_DISPLAY = 'Серия';

function insertBook(id, title, authors, series = '', seriesNo = '1') {
  db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search,
      genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
      ext, date, lang, keywords, lib_rate, source_id
    ) VALUES (?, ?, ?, 'sf', ?, ?, ?, '', '', ?, ?, '', '', '', '', ?, 'a.zip', 1000, ?, 0, 'fb2', '2026-11-01', 'ru', '', 0, 1)
  `).run(id, title, authors, series, seriesNo, title.toLowerCase(), Number(seriesNo) || 0, title.toLowerCase(), id, id);
}

test('user-api mutation, shelf, favorites, pairing and validation routes work end-to-end', async (t) => {
  initDb();
  for (const table of ['book_series', 'book_authors', 'books', 'authors', 'series_catalog']) {
    db.exec(`DELETE FROM ${table}`);
  }
  db.exec('DELETE FROM sources WHERE id = 1');
  db.prepare(`INSERT INTO sources (id, name, type, path, enabled) VALUES (1, 'src', 'folder', '/', 1)`).run();
  db.prepare(`
    INSERT INTO authors (name, display_name, sort_name, search_name, book_count)
    VALUES (?, ?, 'пелевин виктор олегович', 'пелевин виктор олегович', 2)
  `).run(AUTHOR_NAME, AUTHOR_DISPLAY);
  db.prepare(`
    INSERT INTO series_catalog (name, display_name, sort_name, search_name, book_count)
    VALUES (?, ?, 'серия', 'серия', 2)
  `).run(SERIES_NAME, SERIES_DISPLAY);
  insertBook('s1:1', 'Том первый', AUTHOR_DISPLAY, SERIES_DISPLAY, '1');
  insertBook('s1:2', 'Том второй', AUTHOR_DISPLAY, SERIES_DISPLAY, '2');
  const authorId = db.prepare('SELECT id FROM authors').get().id;
  const seriesId = db.prepare('SELECT id FROM series_catalog').get().id;
  db.prepare('INSERT INTO book_authors (book_id, author_id) VALUES (?, ?), (?, ?)').run('s1:1', authorId, 's1:2', authorId);
  db.prepare('INSERT INTO book_series (book_id, series_id, series_no) VALUES (?, ?, ?), (?, ?, ?)').run('s1:1', seriesId, '1', 's1:2', seriesId, '2');

  const app = express();
  app.use(express.json());
  app.use(bookRefUrlRewrite);
  registerUserApiRoutes(app, { batchEmailLocks: new Set() });

  const server = await new Promise((resolve) => {
    const listener = http.createServer(app).listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => { server.close(); stopQueryWorker(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const auth = { Authorization: `Basic ${Buffer.from('admin:admin').toString('base64')}` };

  const reqJson = (method, p, body, headers = auth) => fetch(base + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });

  // Bookmarks toggle & batch
  const bmOn = await reqJson('POST', '/api/bookmarks/s1:1', {});
  assert.equal(bmOn.status, 200);
  assert.equal((await bmOn.json()).bookmarked, true);
  assert.equal((await reqJson('POST', '/api/bookmarks/batch', { ids: ['s1:1', 's1:2'] })).status, 200);
  assert.equal((await reqJson('POST', '/api/bookmarks/batch', { ids: [] })).status, 400);

  // Want-to-read single & series
  assert.equal((await reqJson('POST', '/api/want/s1:1', {})).status, 200);
  assert.equal((await reqJson('DELETE', '/api/want/s1:1')).status, 200);
  assert.equal((await reqJson('POST', '/api/want/series', { name: SERIES_NAME })).status, 200);

  // Ratings get/set/invalid/delete
  assert.equal((await reqJson('GET', '/api/rating/s1:1')).status, 200);
  assert.equal((await reqJson('POST', '/api/rating/s1:1', { rating: 99 })).status, 400);
  const rateOk = await reqJson('POST', '/api/rating/s1:1', { rating: 5 });
  assert.equal(rateOk.status, 200);
  assert.equal((await rateOk.json()).rating, 5);
  assert.equal((await reqJson('DELETE', '/api/rating/s1:1')).status, 200);

  // Read status single, batch, series-read-up-to
  assert.equal((await reqJson('POST', '/api/read/s1:1', {})).status, 200);
  assert.equal((await reqJson('DELETE', '/api/read/s1:1')).status, 200);
  assert.equal((await reqJson('POST', '/api/read/batch', { ids: ['s1:1', 's1:2'], read: true })).status, 200);
  assert.equal((await reqJson('POST', '/api/read/batch', { ids: ['s1:2'], read: false })).status, 200);
  assert.equal((await reqJson('POST', '/api/series-read-up-to', { name: SERIES_NAME, upTo: 2 })).status, 200);

  // Reading goal & CSV import
  assert.equal((await reqJson('POST', '/api/reading-goal', { year: 2026, goal: 12 })).status, 200);
  assert.equal((await reqJson('POST', '/api/import/reading', { csv: '' })).status, 400);
  const importRes = await reqJson('POST', '/api/import/reading', {
    csv: 'Title,Author,Exclusive Shelf,My Rating\nТом первый,Пелевин Виктор Олегович,read,5\n'
  });
  assert.equal(importRes.status, 200);

  // Favorites & excluded authors
  assert.equal((await reqJson('POST', '/api/favorites/authors', { name: AUTHOR_NAME })).status, 200);
  assert.equal((await reqJson('POST', '/api/favorites/series', { name: SERIES_NAME })).status, 200);
  assert.equal((await reqJson('POST', '/api/recommendations/excluded-authors', { name: AUTHOR_NAME })).status, 200);
  assert.equal((await reqJson('GET', '/api/recommendations/excluded-authors')).status, 200);

  // Shelves CRUD + books + b64 delete + batch-add
  const createdShelfRes = await reqJson('POST', '/api/shelves', { name: 'API Полка', description: 'Описание' });
  assert.equal(createdShelfRes.status, 200);
  const createdShelf = await createdShelfRes.json();
  const shelfId = createdShelf.id;
  assert.ok(shelfId, 'created shelf returns an id');

  assert.equal((await reqJson('PUT', `/api/shelves/${shelfId}`, { name: 'API Полка 2', description: 'Новое' })).status, 200);
  assert.equal((await reqJson('POST', `/api/shelves/${shelfId}/home`, { on: true })).status, 200);
  assert.equal((await reqJson('POST', `/api/shelves/${shelfId}/books`, { bookId: 's1:1' })).status, 200);
  assert.equal((await reqJson('GET', `/api/shelves/${shelfId}/books`)).status, 200);
  assert.equal((await reqJson('GET', '/api/book-shelves/s1:1')).status, 200);
  // Exercise the actual picker URL with a nested INPX archive and NUL separators.
  const bookId = '3:82\0flibusta/f.fb2-396347-399579.zip\0' + '397134\0fb2';
  insertBook(bookId, 'Архив', AUTHOR_DISPLAY);
  let pickerUrl;
  const browser = vm.createContext({ TextEncoder, TextDecoder, btoa, atob });
  vm.runInContext(fs.readFileSync(new URL('../public/book-ref.js', import.meta.url), 'utf8'), browser);
  const picker = vm.runInNewContext(
    fs.readFileSync(new URL('../src/client/05-modals-and-delivery.js', import.meta.url), 'utf8') + '\nopenAddToShelfPicker',
    {
      ...browser,
      fetch(url) { pickerUrl = url; return { ok: false }; },
      uiT: key => key, showToast() {}
    }
  );
  await picker([bookId]);
  const ref = Buffer.from(bookId).toString('base64url');
  assert.equal(pickerUrl, '/api/book-shelves/b64/' + ref);
  const ctx = { user: { username: 'admin', role: 'admin' }, stats: {}, indexStatus: {} };
  const book = { id: bookId, title: 'Архив', ext: 'fb2', downloadFormats: [] };
  const pages = [
    [renderHome({ ...ctx, hasContinueData: true, continueHero: { book, total: 1 } }), /<section [^>]*data-home-continue-ssr[^>]*>/],
    [renderReaderBookmarksPage({ ...ctx, items: [{ id: 7, bookId, position: '123', bookTitle: book.title }], total: 1 }), /<div [^>]*data-profile-bookmark[^>]*>/],
    [renderShelfDetail({ ...ctx, shelf: createdShelf, books: [book] }), /<article class="card"[^>]*>/]
  ];
  for (const [html, pattern] of pages) {
    const tag = html.match(pattern)?.[0] || '';
    assert.ok(tag.includes(`data-book-id-ref="${ref}"`), tag);
  }
  const membership = async () => {
    const response = await reqJson('GET', pickerUrl);
    assert.equal(response.status, 200, pickerUrl);
    return (await response.json()).find(s => s.id === shelfId).hasBook;
  };
  assert.equal(await membership(), 0);
  assert.equal((await reqJson('POST', `/api/shelves/${shelfId}/books`, { bookId })).status, 200);
  assert.equal(await membership(), 1);
  const removeUrl = browser.apiShelfBookPath(shelfId, bookId);
  assert.equal(removeUrl, `/api/shelves/${shelfId}/books/b64/${ref}`);
  assert.equal((await reqJson('DELETE', removeUrl)).status, 200);
  assert.equal(await membership(), 0);
  const b64Ref = Buffer.from('s1:1', 'utf8').toString('base64url');
  assert.equal((await reqJson('DELETE', `/api/shelves/${shelfId}/books/b64/${b64Ref}`)).status, 200);
  assert.equal((await reqJson('POST', `/api/shelves/${shelfId}/books`, { bookId: 's1:2' })).status, 200);
  assert.equal((await reqJson('DELETE', `/api/shelves/${shelfId}/books/s1:2`)).status, 200);
  assert.equal((await reqJson('POST', '/api/shelves/batch-add-books', { shelfIds: [shelfId], bookIds: ['s1:1', 's1:2'] })).status, 200);
  assert.equal((await reqJson('DELETE', `/api/shelves/${shelfId}`)).status, 200);

  // Delivery error branches before e-reader email is set (EREADER_EMAIL_MISSING -> 400)
  assert.equal((await reqJson('POST', '/api/send-to-ereader/s1:1', {})).status, 400);
  assert.equal((await reqJson('POST', '/api/send-to-ereader/batch', { ids: ['s1:1'] })).status, 400);
  assert.equal((await reqJson('POST', '/api/send-to-telegram/s1:1', {})).status, 400);
  assert.equal((await reqJson('POST', '/api/send-to-telegram/batch', { ids: ['s1:1'] })).status, 400);

  // Emails
  assert.equal((await reqJson('POST', '/api/ereader-email', { email: 'bad' })).status, 400);
  assert.equal((await reqJson('POST', '/api/ereader-email', { email: 'reader@kindle.com' })).status, 200);
  assert.equal((await reqJson('POST', '/api/account-email', { email: 'bad' })).status, 400);
  assert.equal((await reqJson('POST', '/api/account-email', { email: 'admin@example.com' })).status, 200);

  // After e-reader email is set, SMTP_NOT_CONFIGURED -> 400 on batch, BOOK_NOT_FOUND -> 404 on unknown id
  assert.equal((await reqJson('POST', '/api/send-to-ereader/batch', { ids: ['s1:1'] })).status, 400);
  assert.equal((await reqJson('POST', '/api/send-to-ereader/s1:999', {})).status, 404);

  // Device tokens & QR pairing
  const devRes = await reqJson('POST', '/api/auth/device', { deviceName: 'Pixel Smoke' });
  assert.equal(devRes.status, 200);
  const devJson = await devRes.json();
  assert.ok(devJson.token && devJson.tokenId);

  const listDevRes = await reqJson('GET', '/api/auth/devices');
  assert.equal(listDevRes.status, 200);
  const listDevJson = await listDevRes.json();
  assert.deepEqual(listDevJson, { ok: true, limit: 0, devices: [] });

  assert.equal((await reqJson('DELETE', `/api/auth/device/${encodeURIComponent(devJson.tokenId)}`)).status, 200);

  const pairRes = await reqJson('POST', '/api/auth/pairing', {});
  assert.equal(pairRes.status, 200);
  const pairJson = await pairRes.json();
  assert.ok(pairJson.code, 'pairing returns a one-time code');

  assert.equal((await reqJson('POST', '/api/auth/pairing/redeem', { code: 'invalid-code' }, {})).status, 400);
  const redeemRes = await reqJson('POST', '/api/auth/pairing/redeem', { code: pairJson.code, deviceName: 'Paired Phone' }, {});
  assert.equal(redeemRes.status, 200);
  assert.ok((await redeemRes.json()).deviceToken, 'redeem issues a device token');

  // Use real book resolution and a local transport stub. Never contact an SMTP server.
  const root = fs.mkdtempSync(path.join(process.env.DATA_DIR, 'mail-'));
  db.prepare('UPDATE sources SET path = ? WHERE id = 1').run(root);
  db.exec("UPDATE books SET archive_name = '', file_name = 'first', ext = 'txt' WHERE id = 's1:1'");
  fs.writeFileSync(path.join(root, 'first.txt'), 'first volume');
  setSmtpSettings({ host: 'smtp.invalid', port: 587, from: 'test@example.org' });
  let fail = true;
  const sentMails = [];
  t.mock.method(nodemailer, 'createTransport', () => ({
    close() {},
    async sendMail(mail) {
      assert.equal(mail.attachments.length, 1);
      const attachment = mail.attachments[0];
      const spoolPath = attachment?.path || '';
      sentMails.push({
        mail,
        spoolPath,
        spoolPresent: Boolean(spoolPath) && fs.existsSync(spoolPath),
        spoolText: spoolPath && fs.existsSync(spoolPath) ? fs.readFileSync(spoolPath, 'utf8') : ''
      });
      if (fail) throw new Error('test rejection');
    }
  }));
  const options = async () => (await reqJson('GET', '/api/ereader-email?bookId=s1%3A1')).json();
  assert.equal((await options()).configured, true);
  assert.ok((await options()).formats.includes('txt'));
  const send = () => reqJson('POST', '/api/send-to-ereader/s1:1', { format: 'txt' });
  assert.ok((await send()).status >= 400);
  assert.equal((await options()).sentAt, null);
  fail = false;
  sentMails.length = 0;
  const batch = await (await reqJson('POST', '/api/send-to-ereader/batch', { ids: ['s1:1', 's1:2'], format: 'txt' })).json();
  assert.equal(batch.attached, 1, JSON.stringify(batch));
  assert.equal(batch.skipped, 1);
  assert.deepEqual(batch.sentIds, ['s1:1']);
  const sentBatch = sentMails[0];
  assert.ok(sentBatch?.spoolPath, 'the batch content attachment is spooled to a temp file path');
  assert.equal(sentBatch.mail.attachments[0].content, undefined, 'the book Buffer is not kept in the mail attachments');
  assert.equal(sentBatch.spoolPresent, true, 'the temp file exists while nodemailer is sending');
  assert.equal(sentBatch.spoolText, 'first volume');
  for (let i = 0; i < 100 && fs.existsSync(sentBatch.spoolPath); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(fs.existsSync(sentBatch.spoolPath), false, 'the temp attachment is removed after the send');
  sentMails.length = 0;
  setDisabledDownloadFormats(['epub2']);
  try {
    const fallbackBatch = await (await reqJson('POST', '/api/send-to-ereader/batch', { ids: ['s1:1'] })).json();
    assert.equal(fallbackBatch.attached, 1, JSON.stringify(fallbackBatch));
    const fallbackMail = sentMails[0];
    assert.match(fallbackMail.mail.text, /\bTXT\b/i, 'mail body reports the actual fallback format');
    assert.doesNotMatch(fallbackMail.mail.text, /EPUB2/i, 'mail body must not report the unavailable requested format');
    assert.match(fallbackMail.mail.attachments[0].filename, /\.txt$/i);
  } finally {
    setDisabledDownloadFormats([]);
  }
  assert.ok((await options()).sentAt);
  assert.equal((await send()).status, 200);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS n FROM user_downloads WHERE username = ? AND book_id = ?').get('admin', 's1:1').n,
    0,
    'a send must not be recorded as a download'
  );
  db.prepare('DELETE FROM user_downloads WHERE username = ?').run('admin');
  db.prepare('INSERT OR REPLACE INTO user_downloads (username, book_id, downloaded_at) VALUES (?, ?, ?)')
    .run('admin', 's1:2', '2026-12-02 10:00:00');
  const review = await (await reqJson('GET', '/api/reading-stats/year?year=all')).json();
  assert.equal(review.sent.count, 1);
  assert.equal(review.sent.items[0].id, 's1:1');
  assert.equal(review.downloaded.count, 1);
  assert.equal(review.downloaded.items[0].id, 's1:2');
  assert.equal(getUserStats('admin').sentCount, 1);
  assert.equal(getUserStats('admin').downloadedCount, 1);
  assert.match(review.sent.items[0].series, /1/);
  const old = db.prepare(`INSERT INTO ereader_sends VALUES ('admin', ?, '2020', ?, 'test', 'series', 'txt', '2020-12-01T10:00:00Z')`);
  old.run('s1:1', 'previous title');
  for (let i = 0; i < 31; i++) old.run('old' + i, 'Volume ' + i);
  const all = getUserYearReview('admin', 'all');
  assert.equal(all.sent.count, 32);
  const page = await (await reqJson('GET', '/api/reading-stats/year?year=all&sentOnly=1&sentPage=2')).json();
  assert.deepEqual(Object.keys(page), ['sent']);
  const downloadedPage = await (await reqJson('GET', '/api/reading-stats/year?year=all&downloadedOnly=1&downloadedPage=1')).json();
  assert.deepEqual(Object.keys(downloadedPage), ['downloaded']);
  assert.equal(downloadedPage.downloaded.items[0].id, 's1:2');
  assert.equal(page.sent.items.length, 2);
  assert.equal(all.sent.items.length, 30);
  assert.equal(all.sent.items[0].title, 'Том первый');
  assert.ok(all.years.includes(2020));
  assert.equal(getUserYearReview('admin', 2020, 2).sent.items.length, 2);
  assert.equal(getUserYearReview('another-user', 'all').sent.count, 0);
  assert.match(renderYearReviewBody({ ...review, total: 0 }), /id="sent-books"/);
  assert.match(renderYearReviewBody({ ...review, total: 0 }), /id="downloaded-books"/);
});
