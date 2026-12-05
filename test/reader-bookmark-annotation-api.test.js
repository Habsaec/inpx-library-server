/**
 * Reader bookmarks / annotations mutating API:
 *  - a retried POST (same position / cfi) is idempotent — one row, the same id;
 *  - DELETE / PATCH on a missing or foreign row answers 404 (used to answer 200 on anything);
 *  - a garbage `lastOpenedAt` never reaches the reading history.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createUser, db, initDb, addReaderBookmark, addReaderAnnotation } from '../src/db.js';
import { registerReaderRoutes } from '../src/routes/reader.js';
import { getReadingHistory } from '../src/inpx.js';

const USER = 'reader_mut_user';
const OTHER = 'reader_mut_other';
const PASSWORD = 'ReaderMut1';
const BOOK = 'reader-mutations-book';
const OTHER_BOOK = 'reader-mutations-book-2';

const authFor = (username) => `Basic ${Buffer.from(`${username}:${PASSWORD}`).toString('base64')}`;

describe('reader bookmarks and annotations mutations', () => {
  let server;
  let baseUrl = '';

  before(async () => {
    initDb();
    for (const id of [BOOK, OTHER_BOOK]) {
      db.prepare(`
        INSERT OR IGNORE INTO books (id, title, authors, genres, file_name, archive_name, ext)
        VALUES (?, ?, '', '', ?, '', 'fb2')
      `).run(id, id, `${id}.fb2`);
    }
    for (const username of [USER, OTHER]) {
      if (!db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) {
        createUser({ username, password: PASSWORD });
      }
    }
    db.prepare('DELETE FROM reader_bookmarks WHERE username IN (?, ?)').run(USER, OTHER);
    db.prepare('DELETE FROM reader_annotations WHERE username IN (?, ?)').run(USER, OTHER);
    db.prepare('DELETE FROM reading_history WHERE username = ?').run(USER);

    const app = express();
    app.use(express.json());
    registerReaderRoutes(app);
    app.use((error, req, res, next) => {
      void next;
      res.status(500).json({ ok: false, error: error.message });
    });
    server = await new Promise((resolve) => {
      const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  async function api(method, path, body = undefined, username = USER) {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        authorization: authFor(username),
        ...(body === undefined ? {} : { 'content-type': 'application/json' })
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-JSON */ }
    return { status: response.status, body: json, text };
  }

  it('a retried bookmark POST with the same position is idempotent', async () => {
    const first = await api('POST', `/api/books/${BOOK}/bookmarks`, { position: 'audit-pos-1', title: 'one' });
    const second = await api('POST', `/api/books/${BOOK}/bookmarks`, { position: 'audit-pos-1', title: 'one' });
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(first.body.id, second.body.id, 'the same bookmark id comes back');
    const list = await api('GET', `/api/books/${BOOK}/bookmarks`);
    const rows = list.body.filter((row) => row.position === 'audit-pos-1');
    assert.equal(rows.length, 1, 'one row, not two');
  });

  it('a retried annotation POST with the same cfi is idempotent', async () => {
    const cfi = '/9/2!/4/2:0';
    const first = await api('POST', `/api/books/${BOOK}/annotations`, { cfi, text: 'dup', color: 'yellow' });
    const second = await api('POST', `/api/books/${BOOK}/annotations`, { cfi, text: 'dup', color: 'yellow' });
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(first.body.id, second.body.id, 'the same annotation id comes back');
    const list = await api('GET', `/api/books/${BOOK}/annotations`);
    assert.equal(list.body.filter((row) => row.cfi === cfi).length, 1, 'one row, not two');
  });

  it('DELETE / PATCH on a missing bookmark or annotation answers 404', async () => {
    const missing = 999999999;
    const cases = [
      ['DELETE', `/api/books/${BOOK}/bookmarks/${missing}`],
      ['DELETE', `/api/reader-bookmarks/${missing}`],
      ['PATCH', `/api/books/${BOOK}/annotations/${missing}`, { note: 'ghost' }],
      ['DELETE', `/api/books/${BOOK}/annotations/${missing}`],
    ];
    for (const [method, path, body] of cases) {
      const res = await api(method, path, body);
      assert.equal(res.status, 404, `${method} ${path} -> ${res.status}`);
      assert.equal(res.body?.ok, false);
    }
  });

  it('a foreign bookmark/annotation cannot be deleted or patched (404, data unchanged)', async () => {
    const foreignBmId = addReaderBookmark('reader_mut_other', OTHER_BOOK, 'foreign-pos', 'foreign');
    const foreignAid = addReaderAnnotation('reader_mut_other', OTHER_BOOK, '/foreign/cfi', 'text', 'note', 'yellow');
    const delBm = await api('DELETE', `/api/books/${OTHER_BOOK}/bookmarks/${foreignBmId}`);
    const delAn = await api('DELETE', `/api/books/${OTHER_BOOK}/annotations/${foreignAid}`);
    const patchAn = await api('PATCH', `/api/books/${OTHER_BOOK}/annotations/${foreignAid}`, { note: 'hijacked' });
    assert.equal(delBm.status, 404);
    assert.equal(delAn.status, 404);
    assert.equal(patchAn.status, 404);
    assert.ok(db.prepare('SELECT 1 FROM reader_bookmarks WHERE id = ?').get(foreignBmId), 'foreign bookmark kept');
    const kept = db.prepare('SELECT note FROM reader_annotations WHERE id = ?').get(foreignAid);
    assert.ok(kept, 'foreign annotation kept');
    assert.equal(kept.note, 'note', 'foreign annotation not modified');
  });

  it('own existing bookmark/annotation delete answers 200 and removes the row', async () => {
    const bmId = addReaderBookmark(USER, BOOK, 'own-pos', 'own');
    const aid = addReaderAnnotation(USER, BOOK, '/own/cfi', 'text', '', 'yellow');
    assert.equal((await api('DELETE', `/api/books/${BOOK}/bookmarks/${bmId}`)).status, 200);
    assert.equal((await api('DELETE', `/api/books/${BOOK}/annotations/${aid}`)).status, 200);
    assert.equal(db.prepare('SELECT 1 FROM reader_bookmarks WHERE id = ?').get(bmId), undefined);
    assert.equal(db.prepare('SELECT 1 FROM reader_annotations WHERE id = ?').get(aid), undefined);
  });

  it('a bookmark or annotation is only modified through the path for its own book', async () => {
    const bmId = addReaderBookmark(USER, BOOK, 'book-scoped-pos', 'kept title');
    const aid = addReaderAnnotation(USER, BOOK, '/book/scoped/cfi', 'text', 'kept note', 'yellow');
    for (const [resource, id, patch] of [
      ['bookmarks', bmId, { title: 'changed title' }],
      ['annotations', aid, { note: 'changed note' }],
    ]) {
      const wrongPath = `/api/books/${OTHER_BOOK}/${resource}/${id}`;
      assert.equal((await api('PATCH', wrongPath, patch)).status, 404);
      assert.equal((await api('DELETE', wrongPath)).status, 404);
    }
    assert.equal(db.prepare('SELECT title FROM reader_bookmarks WHERE id = ?').get(bmId)?.title, 'kept title');
    assert.equal(db.prepare('SELECT note FROM reader_annotations WHERE id = ?').get(aid)?.note, 'kept note');
  });

  it('a garbage lastOpenedAt does not reach the reading history', async () => {
    const garbage = await api('POST', `/api/reading-history/${BOOK}`, { lastOpenedAt: 'zzz-garbage', openCount: 3 });
    assert.equal(garbage.status, 200);
    const row = db.prepare('SELECT last_opened_at AS lastOpenedAt FROM reading_history WHERE username = ? AND book_id = ?').get(USER, BOOK);
    assert.ok(row, 'history row exists');
    assert.notEqual(row.lastOpenedAt, 'zzz-garbage');
    assert.match(row.lastOpenedAt, /^\d{4}-\d{2}-\d{2} /, 'stored value is a UTC SQL timestamp');

    const iso = '2026-01-02T03:04:05.000Z';
    const valid = await api('POST', `/api/reading-history/${BOOK}`, { lastOpenedAt: iso, openCount: 3 });
    assert.equal(valid.status, 200);
    assert.equal(
      db.prepare('SELECT last_opened_at AS lastOpenedAt FROM reading_history WHERE username = ? AND book_id = ?').get(USER, BOOK).lastOpenedAt,
      '2026-01-02 03:04:05',
      'a valid ISO timestamp keeps the same moment in UTC'
    );

    /* The profile undo posts back the row exactly as SQLite returned it (`YYYY-MM-DD HH:MM:SS`, UTC). */
    const sqliteUtc = '2026-02-03 04:05:06';
    const restored = await api('POST', `/api/reading-history/${BOOK}`, { lastOpenedAt: sqliteUtc, openCount: 7 });
    assert.equal(restored.status, 200);
    assert.equal(
      db.prepare('SELECT last_opened_at AS lastOpenedAt FROM reading_history WHERE username = ? AND book_id = ?').get(USER, BOOK).lastOpenedAt,
      sqliteUtc,
      'a SQLite UTC timestamp keeps its moment instead of becoming today'
    );

    await api('DELETE', `/api/reading-history/${BOOK}`);
    db.prepare(`INSERT INTO reading_history (username, book_id, last_opened_at)
      VALUES (?, ?, '2026-02-03 20:00:00')`).run(USER, OTHER_BOOK);
    await api('POST', `/api/reading-history/${BOOK}`, { lastOpenedAt: '2026-02-03T11:05:06.123+07:00', openCount: 7 });
    assert.deepEqual(getReadingHistory(USER).map((book) => [book.id, book.lastOpenedAt]), [
      [OTHER_BOOK, '2026-02-03 20:00:00'],
      [BOOK, '2026-02-03 04:05:06.123'],
    ]);
  });
});
