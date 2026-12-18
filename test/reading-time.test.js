import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import {
  initDb, db, createUser, deleteUser,
  recordReadingTime, getReadingTimeSummary
} from '../src/db.js';
import { computeReadingStreaks, readingDay, localDayString } from '../src/db/reading-time.js';
import { registerReaderRoutes } from '../src/routes/reader.js';
import { registerProfileApiRoutes } from '../src/routes/profile-api.js';
import { renderProfile } from '../src/templates/library/profile.js';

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

test('computeReadingStreaks calculates current and longest streaks accurately', () => {
  assert.deepEqual(computeReadingStreaks([], '2026-12-08'), { currentStreakDays: 0, longestStreakDays: 0 });
  assert.deepEqual(computeReadingStreaks(['2026-12-08'], '2026-12-08'), { currentStreakDays: 1, longestStreakDays: 1 });
  assert.deepEqual(
    computeReadingStreaks(['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-06', '2026-12-07'], '2026-12-08'),
    { currentStreakDays: 2, longestStreakDays: 4 }
  );
  assert.deepEqual(
    computeReadingStreaks(['2026-12-01', '2026-12-02'], '2026-12-08'),
    { currentStreakDays: 0, longestStreakDays: 2 }
  );
});

test('invalid or oversized reading-time rows cannot break the profile (RangeError / >24 h per day)', async (t) => {
  initDb();
  if (!db.prepare('SELECT 1 FROM users WHERE username = ?').get('rt_corrupt')) {
    createUser({ username: 'rt_corrupt', password: 'Password1!', role: 'user' });
  }
  const today = localDayString();
  db.prepare('DELETE FROM reading_time_daily WHERE username = ?').run('rt_corrupt');
  const insert = db.prepare(`
    INSERT INTO reading_time_daily(username, book_id, day, seconds, updated_at)
    VALUES(?, ?, ?, ?, CURRENT_TIMESTAMP)
  `);

  // A heartbeat with a nonsense day must not create another impossible row.
  recordReadingTime('rt_corrupt', 'rt-corrupt-book', 60, '2026-99-99');
  assert.equal(
    db.prepare('SELECT COUNT(*) AS n FROM reading_time_daily WHERE username = ? AND day = ?').get('rt_corrupt', '2026-99-99').n,
    0
  );

  db.prepare('DELETE FROM reading_time_daily WHERE username = ? AND day = ?').run('rt_corrupt', today);
  insert.run('rt_corrupt', 'rt-corrupt-book', today, 200_000);
  insert.run('rt_corrupt', 'rt-corrupt-book', '2026-99-99', 500);
  insert.run('rt_corrupt', 'rt-corrupt-book', '2026-02-30', 500);

  const summary = getReadingTimeSummary('rt_corrupt', { today });
  assert.equal(summary.todaySeconds, 86_400, 'one calendar day is capped at 24 h');
  assert.equal(summary.totalSeconds, 86_400, 'impossible dates are ignored, not parsed');
  assert.equal(summary.activeDays, 1);
  // The cap is reflected in the reported delta: a heartbeat on a full day adds nothing.
  assert.equal(recordReadingTime('rt_corrupt', 'rt-corrupt-book', 600), 0);

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = { username: 'rt_corrupt', role: 'user' };
    next();
  });
  registerReaderRoutes(app);
  registerProfileApiRoutes(app);
  const srv = await startTestServer(app);
  t.after(() => srv.close());
  assert.equal((await fetch(`${srv.baseUrl}/api/reading-stats/time`)).status, 200);
  assert.equal((await fetch(`${srv.baseUrl}/api/profile`)).status, 200);
});

test('reading time API, profile integration, template rendering, and deleteUser cleanup', async (t) => {
  initDb();
  if (!db.prepare('SELECT 1 FROM users WHERE username = ?').get('rt_user')) {
    createUser({ username: 'rt_user', password: 'Password1!', role: 'user' });
  }
  db.prepare(`
    INSERT OR REPLACE INTO sources (id, name, type, path, enabled)
    VALUES (993, 'rt-src', 'folder', '/tmp/rt-src', 1)
  `).run();
  db.prepare(`
    INSERT OR REPLACE INTO books (id, title, authors, title_search, authors_search, genres, ext, lang, archive_name, file_name, deleted, source_id)
    VALUES ('rt-book-1', 'Time Book', 'Author T', 'time book', 'author t', 'sf', 'fb2', 'en', '', 't.fb2', 0, 993)
  `).run();
  db.prepare('DELETE FROM reading_time_daily WHERE username = ?').run('rt_user');

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = { username: 'rt_user', role: 'user' };
    next();
  });
  registerReaderRoutes(app);
  registerProfileApiRoutes(app);

  const srv = await startTestServer(app);
  t.after(() => srv.close());

  // Validation & 404 checks
  assert.equal((await fetch(`${srv.baseUrl}/api/books/missing-book/reading-time`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ seconds: 60 })
  })).status, 404);

  assert.equal((await fetch(`${srv.baseUrl}/api/books/rt-book-1/reading-time`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ seconds: 0 })
  })).status, 400);

  assert.equal((await fetch(`${srv.baseUrl}/api/books/rt-book-1/reading-time`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ seconds: 99999 })
  })).status, 400);

  // Valid heartbeat
  const postRes = await fetch(`${srv.baseUrl}/api/books/rt-book-1/reading-time`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ seconds: 120 })
  });
  assert.equal(postRes.status, 200);
  assert.deepEqual(await postRes.json(), { ok: true, addedSeconds: 120 });

  // Add yesterday directly (2 x 1800s = 3600s; single call clamps at 1800s) to test 2-day streak
  const yesterday = localDayString(new Date(Date.now() - 86_400_000));
  recordReadingTime('rt_user', 'rt-book-1', 1800, yesterday);
  recordReadingTime('rt_user', 'rt-book-1', 1800, yesterday);

  const statsRes = await fetch(`${srv.baseUrl}/api/reading-stats/time`);
  assert.equal(statsRes.status, 200);
  const stats = await statsRes.json();
  assert.equal(stats.totalSeconds, 3720);
  assert.equal(stats.todaySeconds, 120);
  assert.equal(stats.currentStreakDays, 2);
  assert.equal(stats.longestStreakDays, 2);

  // Included in /api/profile
  const profileRes = await fetch(`${srv.baseUrl}/api/profile`);
  assert.equal(profileRes.status, 200);
  const profileJson = await profileRes.json();
  assert.equal(profileJson.userStats.readingTime.totalSeconds, 3720);
  assert.equal(profileJson.userStats.readingTime.currentStreakDays, 2);

  // Web profile template renders reading time section
  const html = renderProfile({
    user: { username: 'rt_user', role: 'user' },
    stats: { totalBooks: 1 },
    indexStatus: {},
    userStats: profileJson.userStats
  });
  assert.match(html, /1h 2m|1 ч 2 мин/);

  const offset = new Date().getUTCHours() >= 12 ? 840 : -720;
  const headers = { 'x-utc-offset-minutes': String(offset) };
  const before = await (await fetch(srv.baseUrl + '/api/reading-stats/time', { headers })).json();
  await fetch(srv.baseUrl + '/api/books/rt-book-1/reading-time', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ seconds: 75, utcOffsetMinutes: offset })
  });
  const shifted = await (await fetch(srv.baseUrl + '/api/profile', { headers })).json();
  assert.equal(shifted.userStats.readingTime.todaySeconds, before.todaySeconds + 75);

  // deleteUser cleans reading_time_daily
  deleteUser('rt_user');
  const afterDelete = getReadingTimeSummary('rt_user');
  assert.equal(afterDelete.totalSeconds, 0);
});

test('device calendar handles midnight, fractional offsets and legacy requests', () => {
  const now = new Date('2026-12-31T21:15:00Z');
  assert.equal(readingDay({ body: { utcOffsetMinutes: 180 } }, now), '2027-01-01');
  assert.equal(readingDay({ cookies: { readingOffset: '345' } }, now), '2027-01-01');
  assert.equal(readingDay({ headers: { 'x-utc-offset-minutes': '-480' } }, new Date('2027-01-01T04:00Z')), '2026-12-31');
  for (const utcOffsetMinutes of [undefined, 841, -721, 4.5, {}, '2026-99-99']) {
    assert.equal(readingDay({ body: { utcOffsetMinutes } }, now), localDayString(now));
  }
});

test('reading time day cap applies across books of one user/day', () => {
  initDb();
  if (!db.prepare('SELECT 1 FROM users WHERE username = ?').get('rt_multi_cap')) {
    createUser({ username: 'rt_multi_cap', password: 'Password1!', role: 'user' });
  }
  db.prepare('DELETE FROM reading_time_daily WHERE username = ?').run('rt_multi_cap');
  const day = '2026-12-05';
  for (let i = 0; i < 48; i += 1) recordReadingTime('rt_multi_cap', 'rt-multi-a', 1800, day);
  assert.equal(getReadingTimeSummary('rt_multi_cap', { today: day }).todaySeconds, 86400);
  assert.equal(recordReadingTime('rt_multi_cap', 'rt-multi-b', 600, day), 0,
    'another book cannot add time after the user/day is already at 24 h');
  assert.equal(recordReadingTime('rt_multi_cap', 'rt-multi-c', 1800, day), 0);
  assert.equal(
    Number(db.prepare('SELECT COALESCE(SUM(seconds), 0) AS total FROM reading_time_daily WHERE username = ? AND day = ?').get('rt_multi_cap', day).total),
    86400,
    'extra book rows must not store hidden seconds past the shared day cap'
  );
  const day2 = '2026-12-06';
  for (let i = 0; i < 47; i += 1) recordReadingTime('rt_multi_cap', 'rt-multi-a', 1800, day2);
  assert.equal(recordReadingTime('rt_multi_cap', 'rt-multi-b', 1800, day2), 1800);
  assert.equal(recordReadingTime('rt_multi_cap', 'rt-multi-c', 1800, day2), 0,
    'remaining cap after the second book is zero');
  assert.equal(getReadingTimeSummary('rt_multi_cap', { today: day2 }).todaySeconds, 86400);
});
