import { after, before, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { initDb, createUser, db, getUserStats } from '../src/db.js';
import { registerReaderRoutes } from '../src/routes/reader.js';
import { registerNotesRoutes } from '../src/routes/notes.js';

const USER = 'local_notes_global_user';
const PASSWORD = 'LocalNotes1!';
const LOCAL_ID = `local:${'c'.repeat(64)}`;
const auth = `Basic ${Buffer.from(`${USER}:${PASSWORD}`).toString('base64')}`;

let server;
let baseUrl;

async function api(method, path, body) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      authorization: auth,
      ...(body === undefined ? {} : { 'content-type': 'application/json' })
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* export body is markdown/html */ }
  return { status: response.status, body: json, text };
}

before(async () => {
  initDb();
  if (!db.prepare('SELECT 1 FROM users WHERE username = ?').get(USER)) {
    createUser({ username: USER, password: PASSWORD });
  }
  const app = express();
  app.use(express.json());
  registerReaderRoutes(app);
  registerNotesRoutes(app, { batchEmailLocks: new Set() });
  server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
});

it('local reader bookmarks and annotations appear in global lists, notes and export', async () => {
  const bookmark = await api('POST', `/api/books/${encodeURIComponent(LOCAL_ID)}/bookmarks`, {
    position: 'local-bm-pos', title: 'local bookmark'
  });
  assert.equal(bookmark.status, 200);
  const annotation = await api('POST', `/api/books/${encodeURIComponent(LOCAL_ID)}/annotations`, {
    cfi: '/local/cfi/1', text: 'local quote', note: 'local note text', color: 'yellow'
  });
  assert.equal(annotation.status, 200);

  const bookmarks = await api('GET', '/api/reader-bookmarks?pageSize=100');
  assert.equal(bookmarks.status, 200);
  const bookmarkRow = bookmarks.body.items.find((row) => row.bookId === LOCAL_ID);
  assert.ok(bookmarkRow, 'local-id bookmark is listed globally');
  assert.equal(bookmarkRow.bookTitle, LOCAL_ID, 'local book title falls back to its id');
  assert.ok(bookmarks.body.total >= 1);

  const annotations = await api('GET', '/api/reader-annotations?pageSize=100');
  assert.equal(annotations.status, 200);
  const annotationRow = annotations.body.items.find((row) => row.bookId === LOCAL_ID);
  assert.ok(annotationRow, 'local-id annotation is listed globally');
  assert.equal(annotationRow.bookTitle, LOCAL_ID);
  assert.equal(annotationRow.note, 'local note text');
  assert.ok(annotations.body.total >= 1);

  const notes = await api('GET', '/api/reader-notes?pageSize=100');
  assert.equal(notes.status, 200);
  const noteRow = notes.body.items.find((row) => row.bookId === LOCAL_ID && row.note === 'local note text');
  assert.ok(noteRow);
  assert.equal(noteRow.bookTitle, LOCAL_ID, 'notes list falls back to the local id for bookTitle');
  assert.ok(notes.body.total >= 1);

  const stats = getUserStats(USER);
  assert.ok(stats.readerBookmarksCount >= 1, 'profile reader bookmark badge counts local rows');
  assert.ok(stats.readerAnnotationsCount >= 1, 'profile reader annotation badge counts local rows');

  const exported = await api('GET', '/api/reader-notes/export?format=md');
  assert.equal(exported.status, 200, 'notes export no longer answers 404 for local-id notes');
  assert.match(exported.text, /local note text/);
  assert.match(exported.text, /local quote/);
});
