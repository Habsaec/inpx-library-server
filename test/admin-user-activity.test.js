import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import cookieParser from 'cookie-parser';
import Database from 'better-sqlite3';
import {
  initDb, db, createUser, getUserByUsername, listUsers,
  recordUserLogin, getAdminUserActivity, getUserActivityLog, recordUserActivity,
  flushUserActivityLog, setUserActivityAsyncMode,
  recordUserDownload, deleteUser, upsertReadingHistoryEntry
} from '../src/db.js';
import {
  recordReadingHistory, toggleReadBook, removeReadBookIfPresent, addReadBooksIfMissing
} from '../src/inpx.js';
import { registerAuthRoutes } from '../src/routes/auth-routes.js';
import { renderAdminUsers } from '../src/templates/admin.js';
import { MIGRATIONS } from '../src/services/migrations.js';

test('successful password login records last_login_at', async (t) => {
  initDb();
  const username = 'stats_login_user';
  createUser({ username, password: 'StatsLogin1!' });
  assert.equal(getUserByUsername(username).lastLoginAt ?? null, null);

  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use(cookieParser());
  registerAuthRoutes(app, { getCachedStats: () => ({}) });
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const res = await fetch(`${base}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username, password: 'StatsLogin1!' }).toString()
  });
  assert.equal(res.status, 302);
  assert.match(String(getUserByUsername(username).lastLoginAt || ''), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  const log = getUserActivityLog(username);
  assert.equal(log.total, 1);
  assert.equal(log.items[0].action, 'login');
  assert.equal(log.items[0].details?.method, 'web');
});

test('admin user activity shows sign-in and active reading, read and downloaded books', () => {
  initDb();
  const username = 'activity_user';
  createUser({ username, password: 'ActivityUser1!' });
  db.prepare(`INSERT INTO sources (id, name, type, path, enabled) VALUES (4949, 'activity-src', 'folder', '/activity-src', 1)`).run();
  const insertBook = db.prepare(`
    INSERT INTO books (id, title, authors, title_sort, author_sort, deleted, ext, source_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, 4949)
  `);
  insertBook.run('stats-reading', 'Читаемая книга', 'Иванов Иван', 'читаемая книга', 'иванов иван', 0, 'fb2');
  insertBook.run('stats-done', 'Прочитанная книга', 'Петров Пётр', 'прочитанная книга', 'петров пётр', 0, 'fb2');
  insertBook.run('stats-downloaded', 'Скачанная книга', 'Сидоров Сидор', 'скачанная книга', 'сидоров сидор', 0, 'epub');
  insertBook.run('stats-xss', '<img src=x onerror=alert(1)>', 'Опасный Автор', 'xss', 'опасный автор', 0, 'fb2');
  insertBook.run('stats-hidden', 'Скрытая книга', 'Скрытый Автор', 'скрытая книга', 'скрытый автор', 1, 'fb2');

  db.prepare(`
    INSERT INTO reading_history (username, book_id, last_opened_at, open_count)
    VALUES (?, ?, ?, ?)
  `).run(username, 'stats-reading', '2026-01-01 10:00:00', 3);
  db.prepare(`INSERT INTO reading_history (username, book_id, last_opened_at, open_count) VALUES (?, ?, ?, 1)`).run(username, 'stats-done', '2026-01-01 09:00:00');
  db.prepare(`INSERT INTO reading_history (username, book_id) VALUES (?, ?)`).run(username, 'stats-hidden');
  db.prepare(`INSERT INTO reading_positions (username, book_id, progress) VALUES (?, ?, ?)`).run(username, 'stats-reading', 42);
  db.prepare(`INSERT INTO read_books (username, book_id, created_at) VALUES (?, ?, ?)`).run(username, 'stats-done', '2026-01-02 03:04:05');
  db.prepare(`INSERT INTO read_books (username, book_id, created_at) VALUES (?, ?, ?)`).run(username, 'stats-xss', '2026-01-04 00:00:00');
  db.prepare(`INSERT INTO read_books (username, book_id, created_at) VALUES (?, ?, ?)`).run(username, 'stats-hidden', '2026-01-04 00:00:00');
  db.prepare(`INSERT INTO user_downloads (username, book_id, downloaded_at) VALUES (?, ?, ?)`).run(username, 'stats-downloaded', '2026-01-03 04:05:06');
  db.prepare(`INSERT INTO user_downloads (username, book_id, downloaded_at) VALUES (?, ?, ?)`).run(username, 'stats-hidden', '2026-01-03 04:05:06');

  assert.equal(recordUserLogin(username), true);
  assert.equal(recordUserLogin('missing-user'), false);
  const row = listUsers().find((account) => account.username === username);
  assert.ok(row.lastLoginAt, 'lastLoginAt reaches the users list');
  assert.equal(row.readingNowCount, 1, 'a finished book is not counted as reading now');
  assert.equal(row.readBooksCount, 2, 'only active read books count');
  assert.equal(row.downloadedCount, 1, 'only active downloaded books count');
  assert.equal(row.readingCount, 3, 'the legacy raw history counter is unchanged');

  const detail = getAdminUserActivity(username, 50);
  assert.ok(detail);
  assert.equal(detail.user.username, username);
  assert.equal(detail.user.lastLoginAt, row.lastLoginAt);
  assert.equal(detail.stats.readingCount, 1);
  assert.equal(detail.stats.readBooksCount, 2);
  assert.equal(detail.stats.downloadedCount, 1);
  assert.deepEqual(detail.reading.map((book) => book.id), ['stats-reading']);
  assert.equal(detail.reading[0].readProgress, 42);
  assert.equal(detail.reading[0].openCount, 3);
  assert.deepEqual(detail.read.map((book) => book.id), ['stats-xss', 'stats-done']);
  assert.deepEqual(detail.downloaded.map((book) => book.id), ['stats-downloaded']);
  assert.equal(detail.downloaded[0].format, 'epub');
  assert.equal(getAdminUserActivity('missing-user'), null);

  const limited = getAdminUserActivity(username, 1);
  assert.equal(limited.read.length, 1);
  assert.equal(limited.read[0].id, 'stats-xss');
  assert.equal(limited.stats.readBooksCount, 2, 'counts still describe the whole list');

  const usersList = listUsers();
  const baseArgs = {
    user: { username: 'admin', role: 'admin' },
    stats: {},
    indexStatus: {},
    users: usersList,
    selectedUsername: username,
    selectedActivityDetail: detail,
    selectedActivityLog: getUserActivityLog(username),
    csrfToken: 'test-token'
  };
  const activityHtml = renderAdminUsers({ ...baseArgs, explicitSelected: true, selectedSection: 'activity' });
  assert.match(activityHtml, /data-admin-tab="users"/);
  assert.match(activityHtml, /data-admin-tab="access"/);
  assert.match(activityHtml, /data-admin-tab="sso"/);
  assert.doesNotMatch(activityHtml, /data-admin-tab="stats"/);
  assert.ok(activityHtml.includes('admin-users-pane is-user-selected'));
  assert.ok(activityHtml.includes('admin-mobile-back-bar'));
  assert.ok(activityHtml.includes('data-admin-user-jump'));
  assert.ok(activityHtml.includes('data-admin-user-activity="activity_user"'));
  assert.ok(activityHtml.includes('admin-split-workspace'));
  assert.ok(activityHtml.includes('admin-user-list-item is-active'));
  assert.ok(activityHtml.includes('admin-user-activity-log-activity_user'));
  assert.ok(activityHtml.includes('data-user-activity-log'));
  const loginIso = row.lastLoginAt.replace(' ', 'T') + '.000Z';
  assert.ok(activityHtml.includes('<time data-admin-local="datetime" datetime="' + loginIso + '">'));
  assert.match(activityHtml, /class="admin-user-activity-row admin-events-row">\s*<span class="muted"><time data-admin-local="datetime" datetime="[^"]+Z">/);
  assert.ok(activityHtml.includes('admin-events-scroll'));

  const readingHtml = renderAdminUsers({ ...baseArgs, selectedSection: 'books', selectedBookTab: 'reading' });
  assert.ok(readingHtml.includes('admin-book-list'));
  assert.ok(readingHtml.includes('Читаемая книга'));
  assert.match(readingHtml, /class="admin-book-row-meta admin-activity-meta muted">[^<]*<time data-admin-local="datetime" datetime="[^"]+Z">/);

  const readHtml = renderAdminUsers({ ...baseArgs, selectedSection: 'books', selectedBookTab: 'read' });
  assert.ok(readHtml.includes('Прочитанная книга'));
  assert.ok(readHtml.includes('&lt;img src=x onerror=alert(1)&gt;'), 'book titles are escaped');
  assert.ok(!readHtml.includes('<img src=x onerror=alert(1)>'));

  const downloadedHtml = renderAdminUsers({ ...baseArgs, selectedSection: 'books', selectedBookTab: 'downloaded' });
  assert.ok(downloadedHtml.includes('Скачанная книга'));
});

test('user actions are written to a bounded, paginated activity journal', () => {
  initDb();
  const username = 'activity_log_user';
  createUser({ username, password: 'ActivityLog1!' });
  db.prepare(`INSERT INTO sources (id, name, type, path, enabled) VALUES (4950, 'activity-log-src', 'folder', '/activity-log-src', 1)`).run();
  const insertBook = db.prepare(`
    INSERT INTO books (id, title, authors, title_sort, author_sort, deleted, ext, source_id)
    VALUES (?, ?, ?, ?, ?, 0, 'fb2', 4950)
  `);
  insertBook.run('log-a', 'Книга А', 'Автор А', 'книга а', 'автор а');
  insertBook.run('log-b', 'Книга Б', 'Автор Б', 'книга б', 'автор б');

  recordReadingHistory(username, 'log-a');
  recordReadingHistory(username, 'log-a');
  upsertReadingHistoryEntry(username, 'log-b', '2026-01-01T00:00:00Z');
  upsertReadingHistoryEntry(username, 'log-b', '2026-01-01T00:01:00Z');
  recordUserDownload(username, 'log-a');
  recordUserDownload(username, 'log-b');
  toggleReadBook(username, 'log-b');
  removeReadBookIfPresent(username, 'log-b');
  addReadBooksIfMissing(username, ['log-a']);

  const all = getUserActivityLog(username, { page: 1, pageSize: 50 });
  assert.equal(all.total, 7, 'repeat history touches do not duplicate the first-open event');
  assert.deepEqual(all.items.map((event) => event.action), [
    'read_book', 'unread_book', 'read_book', 'download_book', 'download_book', 'open_book', 'open_book'
  ]);
  assert.equal(all.items[0].bookTitle, 'Книга А');
  assert.equal(all.items[0].bookId, 'log-a');
  assert.equal(all.items[6].bookId, 'log-a');

  const secondPage = getUserActivityLog(username, { page: 2, pageSize: 3 });
  assert.equal(secondPage.total, 7);
  assert.equal(secondPage.pages, 3);
  assert.equal(secondPage.page, 2);
  assert.equal(secondPage.items.length, 3);
  assert.equal(secondPage.items[0].action, 'download_book');
  assert.equal(secondPage.items[0].bookTitle, 'Книга Б');
  assert.equal(secondPage.items[2].action, 'open_book');
  assert.equal(secondPage.items[2].bookId, 'log-b');
  const clamped = getUserActivityLog(username, { page: 99, pageSize: 3 });
  assert.equal(clamped.page, 3);
  assert.equal(clamped.items.length, 1);
  assert.equal(clamped.items[0].action, 'open_book');

  const pagedHtml = renderAdminUsers({
    user: { username: 'admin', role: 'admin' },
    stats: {},
    indexStatus: {},
    users: listUsers(),
    selectedUsername: username,
    selectedSection: 'activity',
    selectedActivityDetail: getAdminUserActivity(username, 50),
    selectedActivityLog: getUserActivityLog(username, { page: 1, pageSize: 3 }),
    csrfToken: 'test-token'
  });
  assert.ok(pagedHtml.includes('data-admin-user-activity="activity_log_user"'));
  assert.ok(pagedHtml.includes('data-user-activity-log'));
  assert.ok(pagedHtml.includes('admin-events-row'));
  assert.ok(pagedHtml.includes('Книга А'));
  assert.ok(pagedHtml.includes('statsLogPage=2'));
});

test('activity journal is capped per user and removed with the account', () => {
  initDb();
  const username = 'activity_limit_user';
  createUser({ username, password: 'ActivityLimit1!' });
  for (let i = 0; i < 505; i++) {
    recordUserActivity(username, 'open_book', { title: `Событие ${i}` });
  }
  const bounded = getUserActivityLog(username, { pageSize: 20 });
  assert.equal(bounded.total, 500);
  assert.equal(bounded.items.length, 20);
  assert.equal(bounded.items[0].bookTitle, 'Событие 504');
  assert.equal(bounded.items[0].bookId, null);
  deleteUser(username);
  assert.equal(getUserActivityLog(username).total, 0);
});

test('deleted user queued activity is not resurrected after flush and account recreation', async () => {
  initDb();
  const alice = 'activity_resurrect_alice';
  const bob = 'activity_resurrect_bob';
  try { deleteUser(alice); } catch { /* ignore */ }
  try { deleteUser(bob); } catch { /* ignore */ }

  createUser({ username: alice, password: 'AlicePass1!' });
  createUser({ username: bob, password: 'BobPass1!' });

  setUserActivityAsyncMode(true);
  try {
    // Queue activity for both users without flushing yet.
    recordUserActivity(alice, 'open_book', { title: 'Alice Secret Book' });
    recordUserActivity(bob, 'open_book', { title: 'Bob Book' });

    // Delete alice before the batch flushes, then recreate alice before/around flush.
    deleteUser(alice);
    createUser({ username: alice, password: 'AliceNew1!' });

    await flushUserActivityLog();

    assert.equal(getUserActivityLog(alice).total, 0, 'recreated user must not inherit queued activity from deleted user');
    const bobLog = getUserActivityLog(bob);
    assert.equal(bobLog.total, 1, 'other users queued activity must still flush');
    assert.equal(bobLog.items[0].bookTitle, 'Bob Book');
  } finally {
    setUserActivityAsyncMode(false);
    try { deleteUser(alice); } catch { /* ignore */ }
    try { deleteUser(bob); } catch { /* ignore */ }
  }
});

test('migration v11 seeds last_login_at from retained successful sign-in events', () => {
  const memory = new Database(':memory:');
  memory.exec(`
    CREATE TABLE users (username TEXT PRIMARY KEY, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE system_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      level TEXT NOT NULL,
      category TEXT NOT NULL,
      message TEXT NOT NULL,
      details TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);
  const insertUser = memory.prepare('INSERT INTO users (username) VALUES (?)');
  insertUser.run('alice');
  insertUser.run('bob');
  insertUser.run('charlie');
  insertUser.run('dave');
  memory.exec("UPDATE users SET created_at='2025-01-01'");
  memory.exec("UPDATE users SET created_at='2026-03-01' WHERE username='charlie'");
  const insertEvent = memory.prepare(`
    INSERT INTO system_events (level, category, message, details, created_at)
    VALUES ('info', 'auth', ?, ?, ?)
  `);
  insertEvent.run('login successful', JSON.stringify({ username: 'alice' }), '2026-01-02 03:04:05');
  insertEvent.run('login failed', JSON.stringify({ username: 'alice' }), '2026-01-03 03:04:05');
  insertEvent.run('admin login successful', JSON.stringify({ username: 'alice' }), '2026-01-04 03:04:05');
  insertEvent.run('lite login successful', JSON.stringify({ username: 'bob' }), '2026-02-03 04:05:06');
  insertEvent.run('user registered', JSON.stringify({ username: 'dave' }), '2026-02-05 05:06:07');
  insertEvent.run('admin login successful', 'not-json', '2026-02-04 04:05:06');

  insertEvent.run('login successful', JSON.stringify({ username: 'charlie' }), '2026-02-01');
  const migration = MIGRATIONS.find((item) => item.version === 11);
  assert.ok(migration, 'migration v11 exists');
  migration.up(memory);
  const lastLogin = (name) => memory.prepare('SELECT last_login_at FROM users WHERE username = ?').get(name).last_login_at;
  assert.equal(lastLogin('alice'), '2026-01-04 03:04:05', 'latest successful sign-in wins, failures do not count');
  assert.equal(lastLogin('bob'), '2026-02-03 04:05:06');
  assert.equal(lastLogin('charlie'), null);
  memory.exec("UPDATE users SET last_login_at='2026-02-01' WHERE username='charlie'");
  MIGRATIONS.find(item => item.version === 12).up(memory);
  assert.equal(lastLogin('charlie'), null);
  assert.equal(lastLogin('alice'), '2026-01-04 03:04:05');
  assert.equal(lastLogin('dave'), '2026-02-05 05:06:07');
  memory.close();
});

test('one Basic device token request records one Android login', async t => {
  const { registerUserApiRoutes } = await import('../src/routes/user-api.js');
  const { attachSessionUser } = await import('../src/middleware/auth.js');
  initDb();
  const app = express();
  app.use(cookieParser(), attachSessionUser);
  registerUserApiRoutes(app, { batchEmailLocks: new Set() });
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const headers = { Authorization: 'Basic ' + Buffer.from('admin:admin').toString('base64') };
  app.get(['/health', '/api/profile'], (req, res) => res.sendStatus(req.user ? 200 : 401));
  assert.equal((await fetch(base + '/health', { headers })).status, 200);
  assert.equal((await fetch(base + '/api/profile', {
    headers: { ...headers, 'X-INPX-Connection-Test': '1' }
  })).status, 200);
  const response = await fetch(base + '/api/auth/device', {
    method: 'POST', headers
  });
  assert.equal(response.status, 200);
  assert.deepEqual(getUserActivityLog('admin').items.filter(e => e.action === 'login').map(e => e.details.method), ['device']);
});

test('queued and retried activity cannot follow a reused username across connections', async () => {
  initDb();
  const { createUserActivityStore } = await import('../src/db/user-activity-log.js');
  const peer = new Database(db.name, { timeout: 5 });
  const store = createUserActivityStore({ db: peer, registerQueue: false });
  store.setAsyncMode(true);
  const username = 'activity_peer';
  const create = () => createUser({ username, password: 'StatsLogin1!' });
  try {
    create();
    for (const retry of [false, true]) {
      store.recordUserActivity(username, 'download', { title: 'old' });
      let pending;
      if (retry) {
        db.exec('BEGIN IMMEDIATE');
        try { pending = store.flushUserActivityLog(); } finally { db.exec('ROLLBACK'); }
      }
      deleteUser(username);
      create();
      await (pending ?? store.flushUserActivityLog());
      assert.equal(getUserActivityLog(username).total, 0);
    }
    store.recordUserActivity(username, 'login');
    await store.flushUserActivityLog();
    assert.equal(getUserActivityLog(username).total, 1);
  } finally { store.disposeQueue(); peer.close(); deleteUser(username); }
});
