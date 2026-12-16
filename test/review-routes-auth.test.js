import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import { initDb, db, setMeta, setSetting } from '../src/db.js';
import { registerFantlabRoutes } from '../src/routes/fantlab.js';
import { registerLitresRoutes } from '../src/routes/litres.js';
import { csrfGuard, canMutateReviewOnGet } from '../src/middleware/auth.js';
import { csrfTokenForSession } from '../src/services/session.js';
import {
  getFantlabLink,
  deleteFantlabLink,
  saveFantlabLink,
  saveCachedFantlabResponses
} from '../src/services/fantlab.js';
import {
  getLitresLink,
  deleteLitresLink,
  saveLitresLink,
  saveCachedLitresReviews
} from '../src/services/litres.js';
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

const REVIEW_STUB = {
  fantlab: { workId: 500, title: 'Тихий Дон' },
  litres: { workId: 125226, title: 'Тихий Дон' }
};

function reviewUpstreamFetch(calls) {
  return async (url) => {
    const u = String(url);
    if (calls) calls.push(u);
    if (u.includes('/search-works.json')) {
      return new Response(JSON.stringify({
        matches: [{
          work_id: REVIEW_STUB.fantlab.workId,
          rusname: REVIEW_STUB.fantlab.title,
          name: REVIEW_STUB.fantlab.title,
          all_autor_rusname: 'Михаил Шолохов',
          name_show_im: 'роман',
          year: 1940,
          rating: [9],
          markcount: 500
        }]
      }), { status: 200 });
    }
    if (u.endsWith(`/work/${REVIEW_STUB.fantlab.workId}`)) {
      return new Response(JSON.stringify({
        work_id: REVIEW_STUB.fantlab.workId,
        work_name: REVIEW_STUB.fantlab.title,
        work_name_orig: REVIEW_STUB.fantlab.title,
        work_type: 'роман',
        work_year: 1940,
        rating: { rating: '9.00', voters: 500 },
        authors: [{ id: 1, name: 'Михаил Шолохов' }]
      }), { status: 200 });
    }
    if (u.includes(`/work/${REVIEW_STUB.fantlab.workId}/responses`)) {
      const page = Number((u.match(/[?&]page=(\d+)/) || [])[1] || 1);
      return new Response(JSON.stringify({
        total_count: 30,
        items: [{
          response_id: page,
          user_name: 'reader',
          response_date: '01.01.2025',
          response_date_iso: '2025-01-01T10:00:00Z',
          mark: 10,
          response_votes: 1,
          response_text: `Отзыв ${page}`
        }]
      }), { status: 200 });
    }
    if (u.includes('/search?')) {
      return new Response(JSON.stringify({
        payload: {
          data: [{
            instance: {
              id: REVIEW_STUB.litres.workId,
              title: REVIEW_STUB.litres.title,
              url: '/book/test/tihiy-don-125226/',
              date_written_at: '1940-01-01',
              rating: { rated_avg: 4.8, rated_total_count: 500 },
              persons: [{ full_name: 'Михаил Шолохов', role: 'author' }]
            }
          }]
        }
      }), { status: 200 });
    }
    if (u.endsWith(`/arts/${REVIEW_STUB.litres.workId}`)) {
      return new Response(JSON.stringify({
        payload: {
          data: {
            id: REVIEW_STUB.litres.workId,
            title: REVIEW_STUB.litres.title,
            url: '/book/test/tihiy-don-125226/',
            date_written_at: '1940-01-01',
            rating: { rated_avg: 4.8, rated_total_count: 500 },
            persons: [{ full_name: 'Михаил Шолохов', role: 'author' }]
          }
        }
      }), { status: 200 });
    }
    if (u.includes(`/arts/${REVIEW_STUB.litres.workId}/reviews`)) {
      const offset = Number((u.match(/[?&]offset=(\d+)/) || [])[1] || 0);
      const page = Math.floor(offset / 15) + 1;
      return new Response(JSON.stringify({
        payload: {
          pagination: { next_page: null },
          data: [{
            id: page,
            user_display_name: 'reader',
            created_at: '2025-01-01T10:00:00Z',
            item_rating: 5,
            likes_rating: 1,
            text: `<p>Отзыв ${page}</p>`,
            is_removed_by_moderator: false
          }]
        }
      }), { status: 200 });
    }
    return new Response('Not found', { status: 404 });
  };
}

function reviewLinkRow(source, bookId) {
  return source === 'fantlab' ? getFantlabLink(bookId) : getLitresLink(bookId);
}

function reviewCacheCount(source) {
  const table = source === 'fantlab' ? 'fantlab_responses_cache' : 'litres_reviews_cache';
  return Number(db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c);
}

function countDetailCalls(calls, from = 0) {
  return calls.slice(from).filter((u) => /\/work\/\d+/.test(u) || /\/arts\/\d+/.test(u)).length;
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

test('canMutateReviewOnGet follows device, Basic fetch-site and session CSRF rules', () => {
  const fakeReq = ({ user = null, authMethod = null, headers = {} } = {}) => ({
    user,
    authMethod,
    get: (name) => headers[String(name).toLowerCase()]
  });
  assert.equal(canMutateReviewOnGet(fakeReq()), false);
  assert.equal(
    canMutateReviewOnGet(fakeReq({ headers: { 'x-csrf-token': csrfTokenForSession('admin', 0) } })),
    false,
    'anonymous callers cannot authorize a GET with a stray CSRF header'
  );
  assert.equal(
    canMutateReviewOnGet(fakeReq({ user: { username: 'admin', sessionGen: 0 }, authMethod: 'device', headers: { 'sec-fetch-site': 'cross-site' } })),
    true
  );
  const basicUser = { username: 'admin', sessionGen: 0 };
  assert.equal(canMutateReviewOnGet(fakeReq({ user: basicUser, authMethod: 'basic' })), true);
  assert.equal(canMutateReviewOnGet(fakeReq({ user: basicUser, authMethod: 'basic', headers: { 'sec-fetch-site': 'same-origin' } })), true);
  assert.equal(canMutateReviewOnGet(fakeReq({ user: basicUser, authMethod: 'basic', headers: { 'sec-fetch-site': 'none' } })), true);
  assert.equal(canMutateReviewOnGet(fakeReq({ user: basicUser, authMethod: 'basic', headers: { 'sec-fetch-site': 'cross-site' } })), false);
  assert.equal(canMutateReviewOnGet(fakeReq({ user: basicUser, authMethod: 'basic', headers: { 'sec-fetch-site': 'same-site' } })), false);

  const sessionUser = { username: 'admin', sessionGen: 2 };
  assert.equal(canMutateReviewOnGet(fakeReq({ user: sessionUser, authMethod: 'session' })), false);
  assert.equal(
    canMutateReviewOnGet(fakeReq({
      user: sessionUser,
      authMethod: 'session',
      headers: { 'x-csrf-token': csrfTokenForSession('admin', 2) }
    })),
    true
  );
  assert.equal(
    canMutateReviewOnGet(fakeReq({
      user: sessionUser,
      authMethod: 'session',
      headers: { 'x-csrf-token': csrfTokenForSession('admin', 1) }
    })),
    false,
    'token from another session generation is rejected'
  );
});

test('review GETs auto-link/refresh only with mutation permission; anonymous and tokenless sessions stay read-only', async (t) => {
  initDb();
  for (const table of ['fantlab_responses_cache', 'fantlab_book_links', 'litres_reviews_cache', 'litres_book_links', 'books']) {
    db.exec(`DELETE FROM ${table}`);
  }
  db.exec('DELETE FROM sources WHERE id = 1');
  db.prepare(`INSERT INTO sources (id, name, type, path, enabled) VALUES (1, 'src', 'folder', '/', 1)`).run();
  for (const id of [
    'g_anon', 'g_session', 'g_session_bad', 'g_session_ok',
    'g_device', 'g_basic', 'g_basic_same', 'g_basic_cross'
  ]) {
    insertBook(id, 'Тихий Дон', 'Шолохов Михаил');
  }
  setSetting('allow_anonymous_browse', '1');
  setSetting('fantlab_enabled', '1');
  setSetting('litres_enabled', '1');

  const calls = [];
  const nativeFetch = globalThis.fetch;
  globalThis.fetch = reviewUpstreamFetch(calls);

  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  app.use((req, _res, next) => {
    if (String(req.headers.cookie || '').includes('mock-session=1')) {
      req.user = { username: 'admin', role: 'admin', sessionGen: 0 };
      req.authMethod = 'session';
    }
    next();
  });
  registerFantlabRoutes(app);
  registerLitresRoutes(app);
  const server = await listen(app);
  t.after(() => {
    globalThis.fetch = nativeFetch;
    server.close();
    stopQueryWorker();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = async (path, options = {}) => {
    const res = await nativeFetch(`${base}${path}`, options);
    let body = null;
    try { body = await res.json(); } catch { /* non-JSON */ }
    return { status: res.status, body };
  };

  const csrfToken = csrfTokenForSession('admin', 0);
  const sessionCookie = { Cookie: 'mock-session=1' };
  const sessionCsrf = { Cookie: 'mock-session=1', 'X-CSRF-Token': csrfToken };
  const admin = db.prepare("SELECT username FROM users WHERE role = 'admin' LIMIT 1").get();
  assert.ok(admin, 'test admin exists');
  const deviceToken = 'review-get-device-token';
  const tokenHash = crypto.createHash('sha256').update(deviceToken).digest('hex');
  setMeta(`device_token_hash:${tokenHash}`, `${admin.username}:review-get-test`);
  setMeta(`device_token:${admin.username}:review-get-test`, JSON.stringify({ tokenHash }));
  const bearer = { Authorization: `Bearer ${deviceToken}` };
  const basic = { Authorization: `Basic ${Buffer.from(`${admin.username}:admin`).toString('base64')}` };

  for (const source of ['fantlab', 'litres']) {
    const workId = REVIEW_STUB[source].workId;

    // Anonymous GET with one exact candidate must not mutate: candidates, no link, no cache.
    let mark = calls.length;
    const anon = await request(`/api/books/g_anon/${source}?auto=1&refresh=1`);
    assert.equal(anon.status, 200, `${source} anonymous GET stays readable`);
    assert.equal(anon.body.status, 'candidates', `${source} anonymous GET returns candidates instead of linking`);
    assert.equal(anon.body.candidates[0].workId, workId);
    assert.equal(reviewLinkRow(source, 'g_anon'), null);
    assert.equal(reviewCacheCount(source), 0);
    assert.equal(countDetailCalls(calls, mark), 0, `${source} anonymous GET did not fetch the work/art`);

    // Session without CSRF token cannot auto-link even when auto=1 is requested.
    mark = calls.length;
    const noToken = await request(`/api/books/g_session/${source}?auto=1&refresh=1`, { headers: sessionCookie });
    assert.equal(noToken.status, 200);
    assert.equal(noToken.body.status, 'candidates');
    assert.equal(reviewLinkRow(source, 'g_session'), null);
    assert.equal(reviewCacheCount(source), 0);
    assert.equal(countDetailCalls(calls, mark), 0);

    // A token for another session generation is not valid for this session.
    mark = calls.length;
    const badToken = await request(`/api/books/g_session_bad/${source}`, {
      headers: { Cookie: 'mock-session=1', 'X-CSRF-Token': csrfTokenForSession('admin', 7) }
    });
    assert.equal(badToken.status, 200);
    assert.equal(badToken.body.status, 'candidates');
    assert.equal(reviewLinkRow(source, 'g_session_bad'), null);
    assert.equal(countDetailCalls(calls, mark), 0);

    // Session + valid CSRF token keeps the seamless web auto-link.
    const withToken = await request(`/api/books/g_session_ok/${source}`, { headers: sessionCsrf });
    assert.equal(withToken.status, 200);
    assert.equal(withToken.body.status, 'linked', `${source} session+CSRF GET auto-links`);
    assert.equal(withToken.body.work.workId, workId);
    assert.ok(reviewLinkRow(source, 'g_session_ok'));
    assert.equal(reviewCacheCount(source), 1);

    // Device bearer is always allowed, even with a cross-site fetch site header.
    const device = await request(`/api/books/g_device/${source}`, {
      headers: { ...bearer, 'Sec-Fetch-Site': 'cross-site' }
    });
    assert.equal(device.status, 200);
    assert.equal(device.body.status, 'linked', `${source} device GET auto-links`);
    assert.equal(device.body.work.workId, workId);
    assert.ok(reviewLinkRow(source, 'g_device'));

    // Basic app requests without Sec-Fetch-Site and same-origin browser requests work.
    const basicApp = await request(`/api/books/g_basic/${source}`, { headers: basic });
    assert.equal(basicApp.status, 200);
    assert.equal(basicApp.body.status, 'linked', `${source} Basic app GET auto-links`);
    assert.ok(reviewLinkRow(source, 'g_basic'));
    const basicSame = await request(`/api/books/g_basic_same/${source}`, {
      headers: { ...basic, 'Sec-Fetch-Site': 'same-origin' }
    });
    assert.equal(basicSame.status, 200);
    assert.equal(basicSame.body.status, 'linked');
    assert.ok(reviewLinkRow(source, 'g_basic_same'));

    // Cross-site Basic navigation with a remembered password stays read-only.
    mark = calls.length;
    const basicCross = await request(`/api/books/g_basic_cross/${source}`, {
      headers: { ...basic, 'Sec-Fetch-Site': 'cross-site' }
    });
    assert.equal(basicCross.status, 200);
    assert.equal(basicCross.body.status, 'candidates');
    assert.equal(reviewLinkRow(source, 'g_basic_cross'), null);
    assert.equal(countDetailCalls(calls, mark), 0);

    // An unprivileged refresh=1 must not clear the page cache or call upstream.
    const cacheTable = source === 'fantlab' ? 'fantlab_responses_cache' : 'litres_reviews_cache';
    const workColumn = source === 'fantlab' ? 'work_id' : 'art_id';
    if (source === 'fantlab') saveCachedFantlabResponses(workId, 'rating', 2, 30, [], 'page2-marker');
    else saveCachedLitresReviews(workId, 'rating', 2, false, [], 'page2-marker');
    const cacheBefore = db.prepare(
      `SELECT ${workColumn} AS work_id, sort, page, fetched_at FROM ${cacheTable} ORDER BY page`
    ).all();
    assert.equal(cacheBefore.length, 2);
    mark = calls.length;
    const refreshDenied = await request(`/api/books/g_session_ok/${source}?refresh=1&page=1`, {
      headers: sessionCookie
    });
    assert.equal(refreshDenied.status, 200);
    assert.equal(refreshDenied.body.status, 'linked');
    assert.equal(refreshDenied.body.work.workId, workId);
    assert.equal(countDetailCalls(calls, mark), 0, `${source} unprivileged refresh did not call upstream`);
    const cacheAfter = db.prepare(
      `SELECT ${workColumn} AS work_id, sort, page, fetched_at FROM ${cacheTable} ORDER BY page`
    ).all();
    assert.deepEqual(cacheAfter, cacheBefore, `${source} unprivileged refresh leaves cache unchanged`);

    // Authorized refresh still works and invalidates older cached pages.
    mark = calls.length;
    const refreshAllowed = await request(`/api/books/g_session_ok/${source}?refresh=1&page=1`, {
      headers: sessionCsrf
    });
    assert.equal(refreshAllowed.status, 200);
    assert.equal(refreshAllowed.body.status, 'linked');
    assert.ok(countDetailCalls(calls, mark) >= 2);
    assert.equal(
      Number(db.prepare(`SELECT COUNT(*) AS c FROM ${cacheTable} WHERE page = 2`).get().c),
      0,
      `${source} authorized refresh clears older cached pages`
    );
  }
});

test('review link race conflicts map to 409 and deleted-book manual links return 404 without orphans', async (t) => {
  initDb();
  for (const table of ['fantlab_responses_cache', 'fantlab_book_links', 'litres_reviews_cache', 'litres_book_links', 'books']) {
    db.exec(`DELETE FROM ${table}`);
  }
  db.exec('DELETE FROM sources WHERE id = 1');
  db.prepare(`INSERT INTO sources (id, name, type, path, enabled) VALUES (1, 'src', 'folder', '/', 1)`).run();
  setSetting('fantlab_enabled', '1');
  setSetting('litres_enabled', '1');

  const calls = [];
  const nativeFetch = globalThis.fetch;
  const stubFetch = reviewUpstreamFetch(calls);
  let activeGate = null;
  globalThis.fetch = async (url) => {
    if (activeGate) {
      if (!activeGate.announced) {
        activeGate.announced = true;
        activeGate.markStarted();
      }
      await activeGate.gate;
    }
    return stubFetch(url);
  };

  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  app.use((req, _res, next) => {
    if (String(req.headers.cookie || '').includes('mock-session=1')) {
      req.user = { username: 'admin', role: 'admin', sessionGen: 0 };
      req.authMethod = 'session';
    }
    next();
  });
  registerFantlabRoutes(app);
  registerLitresRoutes(app);
  const server = await listen(app);
  t.after(() => {
    globalThis.fetch = nativeFetch;
    server.close();
    stopQueryWorker();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = async (path, options = {}) => {
    const res = await nativeFetch(`${base}${path}`, options);
    let body = null;
    try { body = await res.json(); } catch { /* non-JSON */ }
    return { status: res.status, body };
  };
  const sessionCsrf = {
    Cookie: 'mock-session=1',
    'X-CSRF-Token': csrfTokenForSession('admin', 0)
  };
  const makeGate = () => {
    let release;
    let markStarted;
    const gate = new Promise((resolve) => { release = resolve; });
    const started = new Promise((resolve) => { markStarted = resolve; });
    return { gate, started, release, markStarted, announced: false };
  };

  for (const source of ['fantlab', 'litres']) {
    const workId = REVIEW_STUB[source].workId;
    const conflictId = `r_conflict_${source}`;
    insertBook(conflictId, 'Тихий Дон', 'Шолохов Михаил');
    if (source === 'fantlab') {
      saveFantlabLink(conflictId, {
        workId, name: 'Тихий Дон', nameOrig: 'Тихий Дон', type: 'роман', year: 1940,
        author: 'Михаил Шолохов', rating: 9, voters: 500
      }, 30, '2026-01-01T00:00:00.000Z');
    } else {
      saveLitresLink(conflictId, {
        workId, name: 'Тихий Дон', author: 'Михаил Шолохов', year: 1940,
        url: 'https://www.litres.ru/book/test/tihiy-don-125226/', rating: 4.8, voters: 500
      }, '2026-01-01T00:00:00.000Z');
    }

    // An authorized refresh races an unlink: the route rejects with 409 JSON and no link/cache write.
    const refreshGate = makeGate();
    activeGate = refreshGate;
    const refreshPromise = request(`/api/books/${conflictId}/${source}?refresh=1`, { headers: sessionCsrf });
    await refreshGate.started;
    if (source === 'fantlab') deleteFantlabLink(conflictId);
    else deleteLitresLink(conflictId);
    refreshGate.release();
    const refreshResponse = await refreshPromise;
    activeGate = null;
    assert.equal(refreshResponse.status, 409, `${source} refresh conflict is HTTP 409`);
    assert.equal(refreshResponse.body.ok, false);
    assert.equal(refreshResponse.body.code, 'CONFLICT');
    assert.equal(reviewLinkRow(source, conflictId), null);
    assert.equal(reviewCacheCount(source), 0);

    // A manual link racing book deletion must not create an orphan binding or cache row.
    const deletedId = `r_deleted_${source}`;
    insertBook(deletedId, 'Тихий Дон', 'Шолохов Михаил');
    const linkGate = makeGate();
    activeGate = linkGate;
    const linkPromise = request(`/api/books/${deletedId}/${source}/link`, {
      method: 'POST',
      headers: { ...sessionCsrf, 'Content-Type': 'application/json' },
      body: JSON.stringify({ workId })
    });
    await linkGate.started;
    db.prepare('DELETE FROM books WHERE id = ?').run(deletedId);
    linkGate.release();
    const linkResponse = await linkPromise;
    activeGate = null;
    assert.ok([404, 409].includes(linkResponse.status), `${source} deleted-book manual link is 404/409`);
    assert.equal(linkResponse.body.ok, false);
    assert.ok(['BOOK_NOT_FOUND', 'CONFLICT'].includes(linkResponse.body.code));
    assert.equal(reviewLinkRow(source, deletedId), null);
    assert.equal(reviewCacheCount(source), 0);

    // A later manual POST for the already absent book is rejected before any upstream call.
    const afterDelete = await request(`/api/books/${deletedId}/${source}/link`, {
      method: 'POST',
      headers: { ...sessionCsrf, 'Content-Type': 'application/json' },
      body: JSON.stringify({ workId })
    });
    assert.equal(afterDelete.status, 404);
    assert.equal(afterDelete.body.code, 'BOOK_NOT_FOUND');
    assert.equal(reviewLinkRow(source, deletedId), null);
  }
});
