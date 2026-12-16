import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import { initDb, db, setMeta, setSetting } from '../src/db.js';
import { registerFantlabRoutes } from '../src/routes/fantlab.js';
import { registerLitresRoutes } from '../src/routes/litres.js';
import { csrfGuard } from '../src/middleware/auth.js';
import { csrfTokenForSession } from '../src/services/session.js';
import { stopQueryWorker } from '../src/services/query-pool.js';

function insertBook(id, title, authors) {
  db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search,
      genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
      ext, date, lang, keywords, lib_rate, source_id
    ) VALUES (?, ?, ?, 'sf', '', '', ?, '', '', 0, ?, '', '', '', '', ?, 'a.zip', 1000, ?, 0, 'fb2', '2026-11-01', 'ru', '', 0, 1)
  `).run(id, title, authors, title.toLowerCase(), title.toLowerCase(), `${id}.fb2`, id);
}

async function listen(app) {
  return new Promise((resolve) => {
    const listener = http.createServer(app).listen(0, '127.0.0.1', () => resolve(listener));
  });
}

test('review links require real auth/CSRF while anonymous GET stays readable and device sessions work', async (t) => {
  initDb();
  for (const table of ['fantlab_responses_cache', 'fantlab_book_links', 'litres_reviews_cache', 'litres_book_links', 'books']) {
    db.exec(`DELETE FROM ${table}`);
  }
  db.exec('DELETE FROM sources WHERE id = 1');
  db.prepare(`INSERT INTO sources (id, name, type, path, enabled) VALUES (1, 'src', 'folder', '/', 1)`).run();
  insertBook('a1', 'Test title', 'Test author');
  setSetting('allow_anonymous_browse', '1');
  setSetting('fantlab_enabled', '1');
  setSetting('litres_enabled', '1');

  const nativeFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/search-works.json')) return new Response(JSON.stringify({ matches: [] }), { status: 200 });
    if (u.includes('/search?')) return new Response(JSON.stringify({ payload: { data: [] } }), { status: 200 });
    return new Response('Not found', { status: 404 });
  };

  const anonApp = express();
  anonApp.use(express.json());
  anonApp.use(express.urlencoded({ extended: false }));
  registerFantlabRoutes(anonApp);
  registerLitresRoutes(anonApp);
  const anonServer = await listen(anonApp);
  t.after(() => {
    globalThis.fetch = nativeFetch;
    anonServer.close();
    stopQueryWorker();
  });
  const base = `http://127.0.0.1:${anonServer.address().port}`;
  const request = async (path, options = {}) => {
    const res = await nativeFetch(`${base}${path}`, options);
    let body = null;
    try { body = await res.json(); } catch { /* non-JSON */ }
    return { status: res.status, body };
  };

  // Anonymous browse can still read review data (auto-match finds nothing here).
  assert.equal((await request('/api/books/a1/fantlab')).status, 200);
  assert.equal((await request('/api/books/a1/litres')).status, 200);

  // A plain cross-site HTML form (urlencoded, no session) cannot link or unlink.
  const formHeaders = { 'Content-Type': 'application/x-www-form-urlencoded' };
  for (const source of ['fantlab', 'litres']) {
    const post = await request(`/api/books/a1/${source}/link`, {
      method: 'POST', headers: formHeaders, body: 'workId=500'
    });
    assert.equal(post.status, 401, `${source} anonymous form POST must be rejected`);
    const del = await request(`/api/books/a1/${source}/link`, { method: 'DELETE' });
    assert.equal(del.status, 401, `${source} anonymous DELETE must be rejected`);
  }

  // Existing device bearer tokens still authenticate mutation endpoints without a browser session.
  const admin = db.prepare("SELECT username FROM users WHERE role = 'admin' LIMIT 1").get();
  assert.ok(admin, 'test admin exists');
  const token = 'review-device-token';
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  setMeta(`device_token_hash:${tokenHash}`, `${admin.username}:review-test`);
  setMeta(`device_token:${admin.username}:review-test`, JSON.stringify({ tokenHash }));
  const bearer = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  for (const source of ['fantlab', 'litres']) {
    const deleted = await request(`/api/books/a1/${source}/link`, {
      method: 'DELETE', headers: bearer
    });
    assert.equal(deleted.status, 200, `${source} device bearer DELETE works`);
    const invalid = await request(`/api/books/a1/${source}/link`, {
      method: 'POST', headers: bearer, body: JSON.stringify({ workId: -1 })
    });
    assert.equal(invalid.status, 400, `${source} device bearer reaches validation`);
  }

  // Session-authenticated mutations still pass the global CSRF gate.
  const csrfApp = express();
  csrfApp.use(express.json());
  csrfApp.use(express.urlencoded({ extended: false }));
  csrfApp.use((req, _res, next) => {
    if (req.headers.cookie === 'mock-session=1') {
      req.user = { username: 'admin', role: 'admin', sessionGen: 0 };
      req.authMethod = 'session';
    }
    next();
  });
  csrfApp.use(csrfGuard);
  registerFantlabRoutes(csrfApp);
  registerLitresRoutes(csrfApp);
  const csrfServer = await listen(csrfApp);
  t.after(() => csrfServer.close());
  const csrfBase = `http://127.0.0.1:${csrfServer.address().port}`;
  const csrfToken = csrfTokenForSession('admin', 0);
  for (const source of ['fantlab', 'litres']) {
    const noToken = await nativeFetch(`${csrfBase}/api/books/a1/${source}/link`, {
      method: 'POST',
      headers: { Cookie: 'mock-session=1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ workId: -1 })
    });
    assert.equal(noToken.status, 403, `${source} session POST without CSRF token is rejected`);
    const withToken = await nativeFetch(`${csrfBase}/api/books/a1/${source}/link`, {
      method: 'POST',
      headers: { Cookie: 'mock-session=1', 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({ workId: -1 })
    });
    assert.equal(withToken.status, 400, `${source} session POST with CSRF token reaches validation`);
  }
});
