import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { initDb, db, createUser, setSetting } from '../src/db.js';
import {
  esc,
  telegramConflictLogIntervalMs,
  isTelegramChatGoneError,
  parseStartLinkToken,
  parsePersonalCommand,
  parseUserQuery,
  fmtBook,
  plainAnnotation,
  bookCaption
} from '../src/services/telegram/formatting.js';
import {
  touchTelegramChat,
  resolveAnnounceBaseUrl,
  resolveNewBooksAnnounceTemplate,
  buildNewBooksAnnounceMessage,
  dispatchNewBooksAnnounce
} from '../src/services/telegram/announcements.js';
import { registerLibraryRoutes } from '../src/routes/library.js';
import * as templates from '../src/templates.js';

function startTestServer(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => server.close(r))
      });
    });
  });
}

test('telegram/formatting helpers cover all command, query, escaping, and caption branches', () => {
  assert.equal(esc('<a>&"b"'), '&lt;a&gt;&amp;"b"');
  assert.equal(esc(null), '');

  assert.equal(telegramConflictLogIntervalMs(1), 60_000);
  assert.equal(telegramConflictLogIntervalMs(3), 60_000);
  assert.equal(telegramConflictLogIntervalMs(4), 10 * 60_000);

  assert.equal(isTelegramChatGoneError('Bad Request: chat not found'), true);
  assert.equal(isTelegramChatGoneError('Forbidden: bot was blocked by the user'), true);
  assert.equal(isTelegramChatGoneError('Forbidden: user is deactivated'), true);
  assert.equal(isTelegramChatGoneError('Forbidden: group chat was deactivated'), true);
  assert.equal(isTelegramChatGoneError('Forbidden: bot was kicked from the group chat'), true);
  assert.equal(isTelegramChatGoneError('Too Many Requests'), false);
  assert.equal(isTelegramChatGoneError(), false);

  assert.equal(parseStartLinkToken('/start'), null);
  assert.equal(parseStartLinkToken('/help'), null);
  assert.equal(parseStartLinkToken('/start hello'), null);
  assert.equal(parseStartLinkToken('/start link_abc123'), 'abc123');

  assert.deepEqual(parsePersonalCommand('/shelves'), { kind: 'shelves' });
  assert.deepEqual(parsePersonalCommand('/полки@mybot'), { kind: 'shelves' });
  assert.deepEqual(parsePersonalCommand('/favorites'), { kind: 'favorites' });
  assert.deepEqual(parsePersonalCommand('/fav_books'), { kind: 'favorites-section', section: 'books' });
  assert.deepEqual(parsePersonalCommand('/fav_authors'), { kind: 'favorites-section', section: 'authors' });
  assert.deepEqual(parsePersonalCommand('/fav_series'), { kind: 'favorites-section', section: 'series' });
  assert.deepEqual(parsePersonalCommand('/want'), { kind: 'want' });
  assert.deepEqual(parsePersonalCommand('/following'), { kind: 'following' });
  assert.deepEqual(parsePersonalCommand('/recs'), { kind: 'recommended' });
  assert.equal(parsePersonalCommand('/unknown'), null);
  assert.equal(parsePersonalCommand(''), null);

  assert.deepEqual(parseUserQuery('/search Толстой'), {
    kind: 'books',
    query: 'Толстой',
    emptyHint: 'Введите запрос. Например:\n<code>/search Толстой война мир</code>'
  });
  assert.equal(parseUserQuery('/book').query, '');
  assert.equal(parseUserQuery('/author@bot Лем').kind, 'authors');
  assert.equal(parseUserQuery('/series Дюна').kind, 'series');
  assert.equal(parseUserQuery('/help'), null);
  assert.deepEqual(parseUserQuery('Солярис'), { kind: 'smart', query: 'Солярис', emptyHint: '' });

  const fullBook = {
    title: 'Dune <1>',
    authorsList: ['Frank Herbert'],
    series: 'Chronicles',
    seriesNo: 1,
    date: '1965-08-01',
    lang: 'en',
    ext: 'fb2'
  };
  const formatted = fmtBook(fullBook);
  assert.match(formatted, /Dune &lt;1&gt;/);
  assert.match(formatted, /Chronicles #1/);
  assert.match(formatted, /\(1965\)/);
  assert.match(formatted, /EN/);
  assert.match(formatted, /FB2/);

  const minimalBook = { title: 'Untitled' };
  assert.match(fmtBook(minimalBook), /Untitled/);
  assert.match(fmtBook(minimalBook), /—/);

  assert.equal(plainAnnotation('', false), '');
  assert.equal(plainAnnotation('<p>Hello <b>world</b></p>', true), 'Hello world');
  assert.equal(plainAnnotation('  Plain   text  ', false), 'Plain text');

  const shortCap = bookCaption(minimalBook, 'Short desc', false);
  assert.match(shortCap, /Short desc/);
  const longText = 'A'.repeat(1500);
  const longCap = bookCaption(fullBook, longText, false);
  assert.ok(longCap.length <= 1024);
  assert.ok(longCap.endsWith('…'));
});

test('telegram/announcements handles chat touch, base URL resolution, and skip guards', async () => {
  initDb();
  touchTelegramChat(null);
  touchTelegramChat({ id: 99001, type: 'private', first_name: 'Ivan', last_name: 'Petrov' });
  touchTelegramChat({ id: 99002, type: 'group', title: 'Book Club' });

  setSetting('public_base_url', 'https://books.example.test/');
  assert.equal(resolveAnnounceBaseUrl(), 'https://books.example.test');
  assert.ok(resolveNewBooksAnnounceTemplate().length > 0);
  assert.ok(buildNewBooksAnnounceMessage(5).length > 0);

  const emptyRes = await dispatchNewBooksAnnounce({ count: 0 });
  assert.deepEqual(emptyRes, { sent: 0, skipped: true, reason: 'empty' });

  setSetting('telegram_enabled', '0');
  const disabledRes = await dispatchNewBooksAnnounce({ count: 3, test: false });
  assert.deepEqual(disabledRes, { sent: 0, skipped: true, reason: 'disabled' });

  const noTokenRes = await dispatchNewBooksAnnounce({ count: 3, test: true, token: '' });
  assert.equal(noTokenRes.skipped, true);
});

test('library personal and book-media routes handle 404 and edge branches cleanly', async (t) => {
  initDb();
  if (!db.prepare('SELECT 1 FROM users WHERE username = ?').get('branchuser')) {
    createUser({ username: 'branchuser', password: 'BranchUser1!', role: 'admin' });
  }

  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  app.use((req, res, next) => {
    req.user = { username: 'branchuser', role: 'admin' };
    req.csrfToken = 'test-csrf';
    next();
  });

  registerLibraryRoutes(app, {
    getCachedStats: () => ({ totalBooks: 0, authorsCount: 0, seriesCount: 0, genresCount: 0 }),
    templates
  });

  const srv = await startTestServer(app);
  t.after(() => srv.close());

  for (const notFoundPath of [
    '/book/missing-book-id',
    '/shelves/999999',
    '/read/missing-book-id',
    '/api/books/missing-book-id/details',
    '/api/books/missing-book-id/publish-info',
    '/api/books/missing-book-id/review',
    '/api/books/missing-book-id/cover',
    '/api/books/missing-book-id/cover-thumb',
    '/api/books/missing-book-id/illustration/0',
    '/api/books/missing-book-id/author-photo',
    '/api/books/missing-book-id/content'
  ]) {
    const res = await fetch(`${srv.baseUrl}${notFoundPath}`);
    assert.equal(res.status, 404, `${notFoundPath} should return 404`);
  }

  const illusRes = await fetch(`${srv.baseUrl}/api/books/missing-book-id/illustrations`);
  assert.equal(illusRes.status, 200);
  const illusJson = await illusRes.json();
  assert.ok(Array.isArray(illusJson.items) && illusJson.items.length === 0);

  const badPortrait = await fetch(`${srv.baseUrl}/api/authors/portrait`);
  assert.ok([400, 404].includes(badPortrait.status));

  const missingPortrait = await fetch(`${srv.baseUrl}/api/authors/portrait?name=NobodyUnknownAuthor999`);
  assert.equal(missingPortrait.status, 404);

  const batchEmpty = await fetch(`${srv.baseUrl}/api/books/details-batch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ids: [] })
  });
  assert.equal(batchEmpty.status, 400);

  const batchMissing = await fetch(`${srv.baseUrl}/api/books/details-batch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ids: ['missing-1'] })
  });
  assert.equal(batchMissing.status, 200);
  const batchJson = await batchMissing.json();
  assert.ok(batchJson && typeof batchJson === 'object');

  const editMissing = await fetch(`${srv.baseUrl}/book/missing-book-id/edit`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'title=Test'
  });
  assert.equal(editMissing.status, 404);

  const yearRedirect = await fetch(`${srv.baseUrl}/library/year`, { redirect: 'manual' });
  assert.equal(yearRedirect.status, 302);
});
