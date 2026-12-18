import test from 'node:test';
import assert from 'node:assert/strict';
import { initDb, db, getMeta, setMeta, setUserTelegramDigest } from '../src/db.js';
import { markLibraryDedupProjectionStale } from '../src/inpx.js';
import { runTelegramDigest, digestWeekKey } from '../src/services/telegram-digest.js';

test('a failed Telegram digest is retried instead of being marked delivered for the week', async () => {
  initDb();
  const user = 'digest-retry-user';
  const chatId = '778899';
  db.prepare("INSERT OR IGNORE INTO users(username, password_hash, role, telegram_id) VALUES(?, 'x', 'user', ?)").run(user, chatId);
  setUserTelegramDigest(user, true);
  const sourceId = Number(db.prepare("INSERT INTO sources(name, type, path, enabled) VALUES('digest-retry-src', 'folder', 'digest-retry-path', 1)").run().lastInsertRowid);
  const authorId = Number(db.prepare("INSERT INTO authors(name, display_name, sort_name, search_name, book_count) VALUES('retry,author', 'Retry Author', 'retry author', 'retry author', 1)").run().lastInsertRowid);
  db.prepare(`
    INSERT INTO books(id, title, authors, lib_id, archive_name, file_name, ext, deleted, source_id,
      title_sort, author_sort, date, lang, created_at)
    VALUES('digest-retry-book', 'Digest retry book', 'Retry,Author', 'digest-retry-lib', 'a.zip', 'digest-retry.fb2',
      'fb2', 0, ?, 'digest retry book', 'retry author', '2099-01-01', 'ru', '2099-01-02 10:00:00')
  `).run(sourceId);
  db.prepare('INSERT OR IGNORE INTO book_authors(book_id, author_id) VALUES(?, ?)').run('digest-retry-book', authorId);
  db.prepare('INSERT OR IGNORE INTO favorite_authors(username, author_id) VALUES(?, ?)').run(user, authorId);
  markLibraryDedupProjectionStale();

  const now = new Date(2026, 9, 26, 11, 0, 0); // Monday, digest hour
  const stateKey = `telegram_digest_sent:${user}`;
  let failedHeaderAttempts = 0;
  const failingSend = {
    sendText: async () => { failedHeaderAttempts += 1; throw new Error('telegram unreachable'); },
    sendCard: async () => {}
  };
  const failed = await runTelegramDigest({ now, send: failingSend });
  assert.ok(failedHeaderAttempts >= 1, 'the header send was attempted');
  const failedState = JSON.parse(getMeta(stateKey));
  assert.equal(failedState.complete, false, 'a failed digest must not be recorded as delivered for the week');
  assert.equal(failedState.headerSent, false);
  assert.equal(failedState.attempts, 1, 'header failures are persisted so the retry cap can engage');

  const sent = [];
  const goodSend = {
    sendText: async (chat, html) => { sent.push(['text', chat, html]); },
    sendCard: async (chat, bookId) => { sent.push(['card', chat, bookId]); }
  };
  const retried = await runTelegramDigest({ now, send: goodSend });
  assert.ok(retried.users >= 1);
  assert.ok(sent.some(([kind, chat, id]) => kind === 'card' && chat === chatId && id === 'digest-retry-book'),
    'the next hourly tick retries and sends the digest');
  const state = JSON.parse(getMeta(stateKey));
  assert.equal(state.week, digestWeekKey(now));

  sent.length = 0;
  await runTelegramDigest({ now, send: goodSend });
  assert.equal(sent.filter(([, chat]) => chat === chatId).length, 0, 'after a successful send the same week is skipped');
});

test('a failed digest card leaves the week undelivered so the next tick retries', async () => {
  const user = 'digest-card-retry-user';
  const chatId = '778900';
  db.prepare("INSERT OR IGNORE INTO users(username, password_hash, role, telegram_id) VALUES(?, 'x', 'user', ?)").run(user, chatId);
  setUserTelegramDigest(user, true);
  const authorId = db.prepare("SELECT id FROM authors WHERE name = 'retry,author'").get().id;
  db.prepare('INSERT OR IGNORE INTO favorite_authors(username, author_id) VALUES(?, ?)').run(user, authorId);
  db.prepare(`
    INSERT INTO books(id, title, authors, lib_id, archive_name, file_name, ext, deleted, source_id,
      title_sort, author_sort, date, lang, created_at)
    VALUES('digest-retry-book-2', 'Digest retry book 2', 'Retry,Author', 'digest-retry-lib-2', 'a.zip',
      'digest-retry-2.fb2', 'fb2', 0, (SELECT source_id FROM books WHERE id = 'digest-retry-book'),
      'digest retry book 2', 'retry author', '2099-01-01', 'ru', '2099-01-03 10:00:00')
  `).run();
  db.prepare('INSERT OR IGNORE INTO book_authors(book_id, author_id) VALUES(?, ?)').run('digest-retry-book-2', authorId);
  const now = new Date(2026, 9, 26, 11, 0, 0);
  const stateKey = `telegram_digest_sent:${user}`;
  let cardAttempts = 0;
  const failingSend = {
    sendText: async () => {},
    sendCard: async () => { cardAttempts += 1; if (cardAttempts === 1) throw new Error('telegram card failed'); }
  };
  await runTelegramDigest({ now, send: failingSend });
  assert.equal(cardAttempts, 2, 'a failed card must not skip the following cards');
  const partial = JSON.parse(getMeta(stateKey));
  assert.equal(partial.week, digestWeekKey(now));
  assert.equal(partial.complete, false, 'a card failure must not mark the week delivered');
  assert.equal(partial.headerSent, true);
  assert.deepEqual(partial.deliveredIds, ['digest-retry-book'],
    'the successfully delivered card is remembered so a retry does not duplicate it');
  assert.deepEqual(partial.pendingIds, ['digest-retry-book-2', 'digest-retry-book'],
    'the first tick freezes its selected card list for retries');

  // A newer matching book arrives before the retry: the frozen pending list must still deliver
  // the previously failed card rather than lose it when the top-10 window shifts.
  db.prepare(`
    INSERT INTO books(id, title, authors, lib_id, archive_name, file_name, ext, deleted, source_id,
      title_sort, author_sort, date, lang, created_at)
    VALUES('digest-retry-book-3', 'Digest retry book 3', 'Retry,Author', 'digest-retry-lib-3', 'a.zip',
      'digest-retry-3.fb2', 'fb2', 0, (SELECT source_id FROM books WHERE id = 'digest-retry-book'),
      'digest retry book 3', 'retry author', '2099-01-01', 'ru', '2099-01-04 10:00:00')
  `).run();
  db.prepare('INSERT OR IGNORE INTO book_authors(book_id, author_id) VALUES(?, ?)').run('digest-retry-book-3', authorId);

  const sent = [];
  const goodSend = {
    sendText: async (chat, html) => { sent.push(['text', chat, html]); },
    sendCard: async (chat, bookId) => { sent.push(['card', chat, bookId]); }
  };
  await runTelegramDigest({ now, send: goodSend });
  assert.deepEqual(sent.filter(([kind]) => kind === 'card'), [['card', chatId, 'digest-retry-book-2']],
    'the retry sends only the failed card, not the already delivered one');
  assert.equal(sent.filter(([kind]) => kind === 'text').length, 0, 'the header is not sent twice on retry');
  const complete = JSON.parse(getMeta(stateKey));
  assert.equal(complete.week, digestWeekKey(now));
  assert.notEqual(complete.complete, false);
  sent.length = 0;
  await runTelegramDigest({ now, send: goodSend });
  assert.equal(sent.length, 0, 'the completed week is skipped');

  setMeta(stateKey, JSON.stringify({
    week: digestWeekKey(now), since: '2098-12-26', complete: false, attempts: 5,
    headerSent: true, moreSent: false, deliveredIds: ['digest-retry-book'], coveredSince: '2098-12-26'
  }));
  sent.length = 0;
  await runTelegramDigest({ now, send: goodSend });
  assert.equal(sent.length, 0, 'a permanently failing digest is capped instead of retried every hour');
  const capped = JSON.parse(getMeta(stateKey));
  assert.equal(capped.complete, true);
  assert.equal(capped.capped, true);
  assert.equal(capped.since, '2098-12-26', 'cap must use the snapshot coveredSince, not a newer book date');

  // An incomplete digest from the previous week is resumed next Monday instead of restarting
  // the whole list and duplicating already delivered cards.
  const nextMonday = new Date(2026, 10, 2, 11, 0, 0);
  setMeta(stateKey, JSON.stringify({
    week: digestWeekKey(now), since: '2098-12-26', complete: false, attempts: 1,
    headerSent: true, moreSent: false, deliveredIds: ['digest-retry-book'],
    pendingIds: ['digest-retry-book-2', 'digest-retry-book'], moreCount: 0,
    coveredSince: '2099-01-04 10:00:00'
  }));
  sent.length = 0;
  await runTelegramDigest({ now: nextMonday, send: goodSend });
  assert.deepEqual(sent.filter(([kind, chat]) => kind === 'card' && chat === chatId),
    [['card', chatId, 'digest-retry-book-2']],
    'week rollover resumes only the frozen pending card and skips the previously delivered one');
  const rolled = JSON.parse(getMeta(stateKey));
  assert.equal(rolled.week, digestWeekKey(nextMonday));
  assert.notEqual(rolled.complete, false);
  assert.equal(rolled.since, '2099-01-04 10:00:00');

  // A cap reached while retrying last week's partial must close that old week, not swallow the new week.
  const nextMonday2 = new Date(2026, 10, 9, 11, 0, 0);
  setMeta(stateKey, JSON.stringify({
    week: digestWeekKey(nextMonday), since: '2098-12-26', complete: false, attempts: 5,
    headerSent: true, moreSent: false, deliveredIds: ['digest-retry-book'],
    pendingIds: ['digest-retry-book-2'], moreCount: 0, coveredSince: '2099-01-04 10:00:00'
  }));
  await runTelegramDigest({ now: nextMonday2, send: goodSend });
  const oldWeekCapped = JSON.parse(getMeta(stateKey));
  assert.equal(oldWeekCapped.week, digestWeekKey(nextMonday),
    'capping a previous-week retry must keep the old week key so the new week can send');
});
