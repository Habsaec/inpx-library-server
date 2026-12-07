import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { initDb, db, createUser, addReaderAnnotation, rebuildBooksFtsFromContent } from '../src/db.js';
import { registerBrowseApiRoutes } from '../src/routes/browse-api.js';
import { registerNotesRoutes } from '../src/routes/notes.js';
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

test('global search includes personal notes count and GET /api/reader-notes returns matching highlights', async (t) => {
  initDb();
  if (!db.prepare('SELECT 1 FROM users WHERE username = ?').get('notesearcher')) {
    createUser({ username: 'notesearcher', password: 'Password1!', role: 'user' });
  }
  db.prepare(`
    INSERT OR REPLACE INTO sources (id, name, type, path, enabled)
    VALUES (992, 'notes-search-src', 'folder', '/tmp/notes-search-src', 1)
  `).run();
  db.prepare(`
    INSERT OR REPLACE INTO books (id, title, authors, title_search, authors_search, genres, ext, lang, archive_name, file_name, deleted, source_id)
    VALUES ('ns-book-1', 'Solaris', 'Stanislaw Lem', 'solaris', 'stanislaw lem', 'sf', 'fb2', 'en', '', 'solaris.fb2', 0, 992)
  `).run();
  rebuildBooksFtsFromContent();
  db.prepare('DELETE FROM reader_annotations WHERE username = ?').run('notesearcher');
  addReaderAnnotation(
    'notesearcher',
    'ns-book-1',
    'epubcfi(/6/2!/4/2)',
    'UniqueQuantumPhrase inside the ocean',
    'Memorable sci-fi quote',
    'yellow'
  );

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = { username: 'notesearcher', role: 'user' };
    req.csrfToken = 'tok';
    next();
  });
  registerBrowseApiRoutes(app);
  registerNotesRoutes(app, { batchEmailLocks: new Set() });
  registerLibraryRoutes(app, {
    getCachedStats: () => ({ totalBooks: 1 }),
    templates
  });

  const srv = await startTestServer(app);
  t.after(() => srv.close());

  const searchRes = await fetch(`${srv.baseUrl}/api/search?q=UniqueQuantumPhrase`);
  assert.equal(searchRes.status, 200);
  const searchJson = await searchRes.json();
  assert.equal(searchJson.notes?.total, 1);

  const notesApiRes = await fetch(`${srv.baseUrl}/api/reader-notes?q=UniqueQuantumPhrase`);
  assert.equal(notesApiRes.status, 200);
  const notesApiJson = await notesApiRes.json();
  assert.equal(notesApiJson.total, 1);
  assert.equal(notesApiJson.items[0].bookId, 'ns-book-1');
  assert.match(notesApiJson.items[0].text, /UniqueQuantumPhrase/);

  const catalogHtml = await (await fetch(`${srv.baseUrl}/catalog?q=UniqueQuantumPhrase`)).text();
  assert.match(catalogHtml, /\/library\/notes\?q=UniqueQuantumPhrase/);
});
