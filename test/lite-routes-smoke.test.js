/**
 * Smoke test of the lightweight e-ink pages registered by `src/routes/lite.js`
 * with the REAL `src/templates/lite.js` and `src/templates/library.js` templates.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { initDb, db, setSetting, createUser, createShelf, addBookToShelf } from '../src/db.js';
import { registerLiteRoutes } from '../src/routes/lite.js';
import { renderLiteBrowsePage, renderLiteCatalog } from '../src/templates/lite.js';
import { stopQueryWorker } from '../src/services/query-pool.js';

const AUTHOR_NAME = 'пелевин,виктор,олегович';
const AUTHOR_DISPLAY = 'Пелевин Виктор Олегович';
const SERIES_NAME = 'серия';
const SERIES_DISPLAY = 'Серия';
const GENRE_NAME = 'sf';

const SAMPLE_FB2 = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">
  <description><title-info>
    <book-title>Книга в серии</book-title>
    <annotation><p>Короткое описание тестовой книги.</p></annotation>
  </title-info></description>
  <body><section><p>Текст книги.</p></section></body>
</FictionBook>`;

function insertBook(id, title, authors, series = '', seriesNo = '1', fileName = `${id}.fb2`) {
  db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search,
      genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
      ext, date, lang, keywords, lib_rate, source_id
    ) VALUES (?, ?, ?, 'sf', ?, ?, ?, '', '', 1, ?, '', '', '', '', ?, '', 1000, ?, 0, 'fb2', '2026-11-01', 'ru', '', 0, 1)
  `).run(id, title, authors, series, seriesNo, title.toLowerCase(), title.toLowerCase(), fileName, id);
}

test('lite e-ink routes render pages and handle login/profile forms', async (t) => {
  initDb();
  const booksDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-lite-smoke-'));
  t.after(() => fs.rmSync(booksDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(booksDir, 'book1.fb2'), SAMPLE_FB2, 'utf8');
  fs.writeFileSync(path.join(booksDir, 'book2.fb2'), SAMPLE_FB2, 'utf8');
  fs.writeFileSync(path.join(booksDir, 'book3.pdf'), '%PDF-1.4\n%%EOF', 'utf8');
  fs.writeFileSync(path.join(booksDir, 'book4.txt'), 'Lite plain text sample content '.repeat(30), 'utf8');

  for (const table of ['book_series', 'book_authors', 'book_genres', 'books', 'authors', 'series_catalog', 'genres_catalog']) {
    db.exec(`DELETE FROM ${table}`);
  }
  db.exec('DELETE FROM sources WHERE id = 1');
  db.prepare(`INSERT INTO sources (id, name, type, path, enabled) VALUES (1, 'src', 'folder', ?, 1)`).run(booksDir);
  db.prepare(`
    INSERT INTO authors (name, display_name, sort_name, search_name, book_count)
    VALUES (?, ?, 'пелевин виктор олегович', 'пелевин виктор олегович', 2)
  `).run(AUTHOR_NAME, AUTHOR_DISPLAY);
  db.prepare(`
    INSERT INTO series_catalog (name, display_name, sort_name, search_name, book_count)
    VALUES (?, ?, 'серия', 'серия', 1)
  `).run(SERIES_NAME, SERIES_DISPLAY);
  db.prepare(`
    INSERT INTO genres_catalog (name, display_name, book_count)
    VALUES (?, 'Научная фантастика', 2)
  `).run(GENRE_NAME);

  insertBook('s1:1', 'Книга в серии', AUTHOR_DISPLAY, SERIES_DISPLAY, '1', 'book1');
  insertBook('s1:2', 'Книга вне серий', AUTHOR_DISPLAY, '', '1', 'book2');
  const authorId = db.prepare('SELECT id FROM authors').get().id;
  const seriesId = db.prepare('SELECT id FROM series_catalog').get().id;
  const genreId = db.prepare('SELECT id FROM genres_catalog').get().id;
  db.prepare('INSERT INTO book_authors (book_id, author_id) VALUES (?, ?), (?, ?)').run('s1:1', authorId, 's1:2', authorId);
  db.prepare('INSERT INTO book_series (book_id, series_id, series_no) VALUES (?, ?, ?)').run('s1:1', seriesId, '1');
  db.prepare('INSERT INTO book_genres (book_id, genre_id) VALUES (?, ?), (?, ?)').run('s1:1', genreId, 's1:2', genreId);

  createUser({ username: 'litereader', password: 'Password123!' });
  const shelfId = createShelf('litereader', 'Любимые');
  addBookToShelf(shelfId, 's1:1');

  let currentUser = { username: 'litereader', role: 'user' };
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use((req, res, next) => {
    req.user = currentUser;
    req.csrfToken = 'test-csrf';
    next();
  });
  registerLiteRoutes(app, {
    getCachedStats: () => ({ totalBooks: 2, totalAuthors: 1, totalSeries: 1, totalGenres: 1, totalLanguages: 1 })
  });

  const server = await new Promise((resolve) => {
    const listener = http.createServer(app).listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => { server.close(); stopQueryWorker(); });
  const base = `http://127.0.0.1:${server.address().port}`;

  setSetting('series_description:' + SERIES_NAME, 'A <custom> series');
  const seriesPage = await fetch(base + '/lite/facet/series/' + encodeURIComponent(SERIES_NAME));
  assert.match(await seriesPage.text(), /A &lt;custom&gt; series/);
  const pages = [
    '/lite',
    '/lite/',
    '/lite/catalog',
    `/lite/catalog?q=${encodeURIComponent('книга')}`,
    '/lite/catalog?field=authors',
    '/lite/catalog?field=series',
    '/lite/library/recent',
    '/lite/authors',
    '/lite/series',
    '/lite/genres',
    `/lite/genres?q=${encodeURIComponent('фантаст')}`,
    `/lite/facet/authors/${encodeURIComponent(AUTHOR_NAME)}`,
    `/lite/facet/series/${encodeURIComponent(SERIES_NAME)}`,
    `/lite/facet/genres/${encodeURIComponent(GENRE_NAME)}`,
    '/lite/profile',
    '/lite/profile/activity',
    '/lite/profile/favorites',
    '/lite/profile/favorites?view=series',
    '/lite/profile/favorites?view=authors',
    '/lite/profile/shelves',
    `/lite/profile/shelf/${shelfId}`,
    '/lite/profile/read',
    '/lite/profile/settings',
    '/lite/book/s1:1',
    '/lite/read/s1:1'
  ];

  for (const p of pages) {
    const res = await fetch(base + p, { redirect: 'manual' });
    const body = await res.text();
    assert.equal(res.status, 200, `${p} -> ${res.status} ${body.slice(0, 300)}`);
    assert.ok(body.length > 200, `${p}: page looks empty (${body.length} bytes)`);
    assert.doesNotMatch(body, /Cannot read propert|is not a function|SQLITE_/i, `${p}: leaked internals`);
  }

  // Missing entities return 404
  assert.equal((await fetch(`${base}/lite/book/s1:999`)).status, 404);
  assert.equal((await fetch(`${base}/lite/read/s1:999`)).status, 404);
  assert.equal((await fetch(`${base}/lite/profile/shelf/999999`)).status, 404);

  // Authenticated GET /lite/login redirects to /lite/
  const loggedInLogin = await fetch(`${base}/lite/login`, { redirect: 'manual' });
  assert.equal(loggedInLogin.status, 302);
  assert.equal(loggedInLogin.headers.get('location'), '/lite/');

  // Profile POST forms
  const form = (obj) => new URLSearchParams(obj).toString();
  const postForm = (p, obj) => fetch(base + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form(obj),
    redirect: 'manual'
  });

  assert.equal((await postForm('/lite/profile/email', { ereaderEmail: 'not-an-email' })).status, 400);
  assert.equal((await postForm('/lite/profile/email', { ereaderEmail: 'reader@kindle.com' })).status, 200);
  assert.equal((await postForm('/lite/profile/account-email', { accountEmail: 'bad' })).status, 400);
  assert.equal((await postForm('/lite/profile/account-email', { accountEmail: 'lite@example.com' })).status, 200);
  assert.equal((await postForm('/lite/profile/password', {
    currentPassword: 'wrong', newPassword: 'NewPassword123!', confirmPassword: 'NewPassword123!'
  })).status, 400);
  assert.equal((await postForm('/lite/profile/password', {
    currentPassword: 'Password123!', newPassword: 'NewPassword123!', confirmPassword: 'OtherPassword123!'
  })).status, 400);
  const pwdOk = await postForm('/lite/profile/password', {
    currentPassword: 'Password123!', newPassword: 'NewPassword123!', confirmPassword: 'NewPassword123!'
  });
  assert.equal(pwdOk.status, 200);

  // Unauthenticated flows: /lite/login, /lite/profile redirect, login POST, logout POST
  currentUser = null;
  setSetting('allow_anonymous_browse', '1');
  setSetting('allow_anonymous_read', '0');
  const guestBook = () => fetch(base + '/lite/book/s1:1').then(r => r.text());
  assert.doesNotMatch(await guestBook(), /lite-read-btn/);
  const denied = await fetch(base + '/lite/read/s1:1', { redirect: 'manual' });
  assert.equal(denied.status, 302);
  assert.equal(denied.headers.get('location'), '/lite/login');
  setSetting('allow_anonymous_read', '1');
  assert.match(await guestBook(), /lite-read-btn/);
  assert.equal((await fetch(base + '/lite/read/s1:1')).status, 200);
  setSetting('anonymous_samples_only', '1');
  assert.match(await guestBook(), /Читать фрагмент|Read sample/);
  const readerRes = await fetch(base + '/lite/read/s1:1');
  assert.match(readerRes.headers.get('cache-control') || '', /no-store/);
  const reader = await readerRes.text();
  assert.match(reader, /__READER_SAMPLE=true/);
  assert.match(reader, /href="\/lite\/login"/);
  // Non-sampleable PDF shows Sign in CTA on Lite book page; TXT and EPUB open samples for guests.
  insertBook('s1:pdf', 'PDF книга', AUTHOR_DISPLAY, '', '', 'book3');
  insertBook('s1:txt', 'TXT книга', AUTHOR_DISPLAY, '', '', 'book4');
  insertBook('s1:epub', 'EPUB книга', AUTHOR_DISPLAY, '', '', 'book5');
  db.prepare("UPDATE books SET ext = 'pdf' WHERE id = 's1:pdf'").run();
  db.prepare("UPDATE books SET ext = 'txt' WHERE id = 's1:txt'").run();
  db.prepare("UPDATE books SET ext = 'epub' WHERE id = 's1:epub'").run();
  const guestPdfLite = await fetch(base + '/lite/book/s1:pdf').then(r => r.text());
  assert.match(guestPdfLite, /href="\/lite\/login"/);
  assert.match(guestPdfLite, /Sample unavailable|Фрагмент недоступен/);
  assert.doesNotMatch(guestPdfLite, /lite-read-btn/);
  const guestPdfLiteRead = await fetch(base + '/lite/read/s1:pdf', { redirect: 'manual' });
  assert.equal(guestPdfLiteRead.status, 302);
  assert.equal(guestPdfLiteRead.headers.get('location'), '/lite/login');
  const guestTxtLiteRead = await fetch(base + '/lite/read/s1:txt', { redirect: 'manual' });
  assert.equal(guestTxtLiteRead.status, 200);
  const guestTxtLiteHtml = await guestTxtLiteRead.text();
  assert.match(guestTxtLiteHtml, /__READER_SAMPLE=true/);
  assert.match(guestTxtLiteHtml, /__READER_BOOK_EXT="fb2"/);
  const guestEpubLiteRead = await fetch(base + '/lite/read/s1:epub', { redirect: 'manual' });
  assert.equal(guestEpubLiteRead.status, 200);
  const guestEpubLiteHtml = await guestEpubLiteRead.text();
  assert.match(guestEpubLiteHtml, /__READER_SAMPLE=true/);
  assert.match(guestEpubLiteHtml, /__READER_BOOK_EXT="epub"/);
  currentUser = { username: 'litereader', role: 'user' };
  const authedTxtLiteRead = await fetch(base + '/lite/read/s1:txt', { redirect: 'manual' });
  assert.equal(authedTxtLiteRead.status, 302);
  assert.equal(authedTxtLiteRead.headers.get('location'), '/lite/book/s1%3Atxt');
  currentUser = null;
  db.prepare("DELETE FROM books WHERE id IN ('s1:pdf', 's1:txt', 's1:epub')").run();
  setSetting('anonymous_samples_only', '0');
  setSetting('allow_anonymous_browse', '0');
  const anonLoginPage = await fetch(`${base}/lite/login`);
  assert.equal(anonLoginPage.status, 200);
  const anonProfile = await fetch(`${base}/lite/profile`, { redirect: 'manual' });
  assert.equal(anonProfile.status, 302);
  assert.equal(anonProfile.headers.get('location'), '/lite/login');

  assert.equal((await postForm('/lite/login', { username: 'litereader', password: 'wrong' })).status, 401);
  const loginOk = await postForm('/lite/login', { username: 'litereader', password: 'NewPassword123!' });
  assert.equal(loginOk.status, 302);
  assert.equal(loginOk.headers.get('location'), '/lite/');
  assert.ok((loginOk.headers.get('set-cookie') || '').includes('session='));

  const logoutRes = await postForm('/lite/logout', {});
  assert.equal(logoutRes.status, 302);
  assert.equal(logoutRes.headers.get('location'), '/lite/login');
});

test('lite pagination keeps exactly one q in every page link', () => {
  const catalog = renderLiteCatalog({
    items: [{ id: 's1:1', title: 'Книга', authors: 'Автор' }],
    total: 100,
    page: 1,
    pageSize: 10,
    query: 'а',
    field: 'books',
    sort: 'title',
    user: null,
  });
  const browse = renderLiteBrowsePage({
    title: 'Авторы',
    items: [{ name: 'Автор', bookCount: 2 }],
    total: 100,
    page: 1,
    pageSize: 10,
    query: 'а',
    path: '/lite/authors',
    sort: 'name',
    user: null,
  });
  for (const html of [catalog, browse]) {
    const hrefs = [...html.matchAll(/<a class="page-link[^"]*"[^>]* href="([^"]+)"/g)].map((m) => m[1].replaceAll('&amp;', '&'));
    assert.ok(hrefs.length > 0, 'pager rendered');
    for (const href of hrefs) {
      assert.deepEqual(new URL(href, 'http://localhost').searchParams.getAll('q'), ['а'], `one q in ${href}`);
    }
  }
});
