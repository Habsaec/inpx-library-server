import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { registerHooks } from 'node:module';
import express from 'express';
import cookieParser from 'cookie-parser';
import {
  initDb, db, createUser, addReaderAnnotation, setEreaderEmail, setSetting
} from '../src/db.js';
import { registerCollectionRoutes } from '../src/routes/collections.js';
import { registerNotesRoutes } from '../src/routes/notes.js';
import { registerProfileApiRoutes } from '../src/routes/profile-api.js';
import { registerAdminRoutes } from '../src/routes/admin.js';
import * as templates from '../src/templates.js';

function startApp(configure) {
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  app.use(cookieParser());
  configure(app);
  return new Promise((resolve) => {
    const server = http.createServer(app).listen(0, '127.0.0.1', () => {
      resolve({ server, base: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

test('collections routes: web, API, ordering, home pinning, and admin CRUD', async (t) => {
  initDb();
  if (!db.prepare('SELECT 1 FROM users WHERE username = ?').get('coladmin')) {
    createUser({ username: 'coladmin', password: 'ColAdmin1!', role: 'admin' });
  }

  const { server, base } = await startApp((app) => {
    app.use((req, _res, next) => {
      req.user = { username: 'coladmin', role: 'admin' };
      req.csrfToken = 'test-csrf';
      next();
    });
    registerCollectionRoutes(app, {
      getCachedStats: () => ({ totalBooks: 1, totalAuthors: 1, totalSeries: 0, totalGenres: 1, totalLanguages: 1 })
    });
  });
  t.after(() => server.close());

  // Import invalid JSON -> redirect with collectionsError
  const badImport = await fetch(`${base}/admin/collections/import`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ json: '{not-json' }),
    redirect: 'manual'
  });
  assert.equal(badImport.status, 302);
  assert.match(badImport.headers.get('location') || '', /collectionsError=/);

  // Import valid collection
  const payload = JSON.stringify({
    slug: 'test-top-books',
    title: 'Test Top Books',
    description: 'Smoke test collection',
    items: [
      { author: 'Test Author', title: 'Test Book', year: 2024 }
    ]
  });
  const okImport = await fetch(`${base}/admin/collections/import`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ json: payload }),
    redirect: 'manual'
  });
  assert.equal(okImport.status, 302);
  assert.match(okImport.headers.get('location') || '', /flash=/);

  // Web list and detail (200 + 404)
  const listPage = await fetch(`${base}/collections`);
  assert.equal(listPage.status, 200);
  assert.ok((await listPage.text()).includes('Test Top Books'));

  const detailPage = await fetch(`${base}/collections/test-top-books`);
  assert.equal(detailPage.status, 200);
  assert.ok((await detailPage.text()).includes('Test Book'));

  const missingPage = await fetch(`${base}/collections/does-not-exist-xyz`);
  assert.equal(missingPage.status, 404);

  // API list and detail (200 + 404)
  const apiList = await (await fetch(`${base}/api/collections`)).json();
  assert.ok(Array.isArray(apiList.items));
  assert.ok(apiList.items.some((c) => c.slug === 'test-top-books'));

  const apiDetail = await (await fetch(`${base}/api/collections/test-top-books`)).json();
  assert.equal(apiDetail.slug, 'test-top-books');
  assert.equal(apiDetail.items.length, 1);

  const apiMissing = await fetch(`${base}/api/collections/does-not-exist-xyz`);
  assert.equal(apiMissing.status, 404);

  // API pin to home (200 + 404)
  const pinRes = await fetch(`${base}/api/collections/test-top-books/home`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ on: true })
  });
  assert.equal(pinRes.status, 200);
  assert.deepEqual(await pinRes.json(), { ok: true, onHome: 1 });

  const pinMissing = await fetch(`${base}/api/collections/does-not-exist-xyz/home`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ on: true })
  });
  assert.equal(pinMissing.status, 404);

  // Web pin to home (safe redirect vs unsafe redirect fallback)
  const webPinSafe = await fetch(`${base}/collections/test-top-books/home`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ on: '0', next: '/collections/test-top-books' }),
    redirect: 'manual'
  });
  assert.equal(webPinSafe.status, 303);
  assert.equal(webPinSafe.headers.get('location'), '/collections/test-top-books');

  const webPinUnsafe = await fetch(`${base}/collections/test-top-books/home`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ on: '1', next: 'https://evil.example' }),
    redirect: 'manual'
  });
  assert.equal(webPinUnsafe.status, 303);
  assert.equal(webPinUnsafe.headers.get('location'), '/collections');

  // Reorder (JSON + form redirect)
  const orderJson = await fetch(`${base}/collections/order`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ order: 'test-top-books' })
  });
  assert.equal(orderJson.status, 200);
  assert.deepEqual(await orderJson.json(), { ok: true });

  const orderForm = await fetch(`${base}/collections/order`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ order: 'test-top-books' }),
    redirect: 'manual'
  });
  assert.equal(orderForm.status, 303);
  assert.equal(orderForm.headers.get('location'), '/collections');

  // Admin toggle, rematch, delete
  const row = db.prepare('SELECT id FROM collections WHERE slug = ?').get('test-top-books');
  assert.ok(row?.id);

  const toggleRes = await fetch(`${base}/admin/collections/${row.id}/toggle`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ enabled: '0' }),
    redirect: 'manual'
  });
  assert.equal(toggleRes.status, 302);

  const rematchRes = await fetch(`${base}/admin/collections/rematch`, {
    method: 'POST',
    redirect: 'manual'
  });
  assert.equal(rematchRes.status, 302);

  const deleteRes = await fetch(`${base}/admin/collections/${row.id}/delete`, {
    method: 'POST',
    redirect: 'manual'
  });
  assert.equal(deleteRes.status, 302);
  assert.equal(db.prepare('SELECT id FROM collections WHERE slug = ?').get('test-top-books'), undefined);
});

test('notes routes: export, bulk recolor/delete, and send validation', async (t) => {
  initDb();
  if (!db.prepare('SELECT 1 FROM users WHERE username = ?').get('notesuser')) {
    createUser({ username: 'notesuser', password: 'NotesUser1!', role: 'user' });
  }
  db.prepare(`INSERT OR IGNORE INTO sources (id, name, type, path, enabled) VALUES (99, 'notes-src', 'folder', '/notes-lib', 1)`).run();
  db.prepare(`
    INSERT OR REPLACE INTO books (id, source_id, title, authors, ext, archive_name, file_name, size, deleted)
    VALUES ('notes-book-1', 99, 'Notes Book', 'Author One', 'fb2', '', 'notes.fb2', 100, 0)
  `).run();

  const batchEmailLocks = new Set();
  const { server, base } = await startApp((app) => {
    app.use((req, _res, next) => {
      req.user = { username: 'notesuser', role: 'user' };
      next();
    });
    registerNotesRoutes(app, { batchEmailLocks });
  });
  t.after(() => server.close());

  // Export validation: bad format -> 400, empty -> 404
  assert.equal((await fetch(`${base}/api/reader-notes/export?format=docx`)).status, 400);
  assert.equal((await fetch(`${base}/api/reader-notes/export?format=md`)).status, 404);

  // Create an annotation and export in md & html
  const annId = addReaderAnnotation('notesuser', 'notes-book-1', 'p:1', 'Memorable quote', 'My test note', 'yellow');
  assert.ok(annId);

  const mdExport = await fetch(`${base}/api/reader-notes/export?format=md&ids=${annId}`);
  assert.equal(mdExport.status, 200);
  assert.match(mdExport.headers.get('content-disposition') || '', /attachment;/);
  const mdText = await mdExport.text();
  assert.ok(mdText.includes('Memorable quote'));

  const htmlExport = await fetch(`${base}/api/reader-notes/export?format=html`);
  assert.equal(htmlExport.status, 200);
  assert.ok((await htmlExport.text()).includes('My test note'));

  // Send validation paths
  const sendBadFmt = await fetch(`${base}/api/reader-notes/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ format: 'pdf' })
  });
  assert.equal(sendBadFmt.status, 400);

  setEreaderEmail('notesuser', '');
  const sendNoEmail = await fetch(`${base}/api/reader-notes/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ format: 'html' })
  });
  assert.equal(sendNoEmail.status, 400);

  setEreaderEmail('notesuser', 'reader@example.com');
  setSetting('smtp_host', '');
  const sendNoSmtp = await fetch(`${base}/api/reader-notes/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ format: 'html' })
  });
  assert.equal(sendNoSmtp.status, 400);

  setSetting('smtp_host', 'smtp.example.com');
  batchEmailLocks.add('notesuser');
  const sendLocked = await fetch(`${base}/api/reader-notes/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ format: 'html' })
  });
  assert.equal(sendLocked.status, 429);
  batchEmailLocks.delete('notesuser');
  setSetting('smtp_host', '');

  // Bulk validation & mutations
  const bulkNoIds = await fetch(`${base}/api/reader-notes/bulk`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'delete', ids: [] })
  });
  assert.equal(bulkNoIds.status, 400);

  const bulkBadAction = await fetch(`${base}/api/reader-notes/bulk`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'archive', ids: [annId] })
  });
  assert.equal(bulkBadAction.status, 400);

  const bulkBadColor = await fetch(`${base}/api/reader-notes/bulk`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'color', color: 'neon-invalid', ids: [annId] })
  });
  assert.equal(bulkBadColor.status, 400);

  const bulkRecolor = await fetch(`${base}/api/reader-notes/bulk`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'color', color: 'green', ids: [annId] })
  });
  assert.equal(bulkRecolor.status, 200);
  assert.equal((await bulkRecolor.json()).updated, 1);

  const bulkDelete = await fetch(`${base}/api/reader-notes/bulk`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'delete', ids: [annId] })
  });
  assert.equal(bulkDelete.status, 200);
  assert.equal((await bulkDelete.json()).deleted, 1);
});

test('profile API routes: GET /api/profile and GET/POST /api/preferences', async (t) => {
  initDb();
  if (!db.prepare('SELECT 1 FROM users WHERE username = ?').get('profuser')) {
    createUser({ username: 'profuser', password: 'ProfUser1!', role: 'user' });
  }

  const { server, base } = await startApp((app) => {
    app.use((req, _res, next) => {
      req.user = { username: 'profuser', role: 'user' };
      next();
    });
    registerProfileApiRoutes(app);
  });
  t.after(() => server.close());

  const profileRes = await fetch(`${base}/api/profile`);
  assert.equal(profileRes.status, 200);
  const profile = await profileRes.json();
  assert.equal(profile.user.username, 'profuser');
  assert.ok(Array.isArray(profile.recentBooks));

  const prefsGet = await (await fetch(`${base}/api/preferences`)).json();
  assert.equal(typeof prefsGet.hideRead, 'boolean');

  const prefsPost = await fetch(`${base}/api/preferences`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hideRead: true, downloadFormat: 'epub', telegramDigest: true })
  });
  assert.equal(prefsPost.status, 200);
  const updated = await prefsPost.json();
  assert.equal(updated.hideRead, true);
  assert.equal(updated.downloadFormat, 'epub');
  assert.equal(updated.telegramDigest, true);
});

test('admin settings and API endpoints: registration, access, schedule, covers, monitoring, site', async (t) => {
  initDb();
  if (!db.prepare('SELECT 1 FROM users WHERE username = ?').get('cfgadmin')) {
    createUser({ username: 'cfgadmin', password: 'CfgAdmin1!', role: 'admin' });
  }

  let siteNameSet = '';
  let anonDownloadSet = null;
  const noop = () => {};
  const { server, base } = await startApp((app) => {
    app.use((req, _res, next) => {
      req.user = { username: 'cfgadmin', role: 'admin' };
      req.csrfToken = 'csrf';
      next();
    });
    registerAdminRoutes(app, {
      operationsState: {
        reindexRunning: false, repairRunning: false, ftsRebuildRunning: false, sidecarRunning: false,
        sourceDeleteRunning: false, dupCleanRunning: false, dupCleanProgress: null,
        lastReindexRequestedAt: null, lastFtsRebuildRequestedAt: null, lastSidecarRequestedAt: null,
        lastSourceDeleteRequestedAt: null, lastRestartRequestedAt: null, lastStopRequestedAt: null
      },
      getOperationsSnapshot: () => ({
        db: { sizeBytes: 1024, sizeLabel: '1 KB' },
        inpx: { present: false },
        memory: { rssBytes: 1024 },
        queues: {}
      }),
      getServiceValidation: () => ({ checks: {}, ok: true }),
      getCachedStats: () => ({ totalBooks: 0, totalAuthors: 0, totalSeries: 0, totalGenres: 0, totalLanguages: 0 }),
      clearBookDetailsCache: () => 0,
      getDetailsFull: async () => null,
      buildPublicSettingsExport: () => ({ ok: true }),
      runRepairMetadata: () => false,
      bookFlibustaSidecarEffective: () => false,
      gracefulExit: noop,
      setAllowAnonymousDownload: (v) => { anonDownloadSet = v; },
      setSiteName: (v) => { siteNameSet = v; },
      restartTelegramBot: noop,
      isTelegramBotRunning: () => false,
      testAnnounceNewBooksInTelegram: async () => ({}),
      syncTelegramBotProfilePhoto: async () => ({}),
      templates: Object.fromEntries([
        'renderOperations', 'renderAdminUsers', 'renderAdminUpdate', 'renderAdminSmtp', 'renderAdminTelegram',
        'renderAdminEvents', 'renderAdminSources', 'renderAdminDuplicates', 'renderAdminContent',
        'renderAdminAppearance', 'renderAdminAppearanceTheme'
      ].map((name) => [name, templates[name]]))
    });
  });
  t.after(() => server.close());

  const postForm = (path, body) => fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body),
    redirect: 'manual'
  });

  // Registration & invite settings
  assert.equal((await postForm('/admin/settings/registration', { enabled: '1' })).status, 302);
  assert.equal((await postForm('/admin/settings/registration-invite', { requireInvite: '1', action: 'generate' })).status, 302);
  assert.equal((await postForm('/admin/settings/registration-invite', { requireInvite: '0' })).status, 302);

  // Anonymous access & reCAPTCHA
  assert.equal((await postForm('/admin/settings/anonymous-access', { allow_anonymous_browse: '1', allow_anonymous_download: '1' })).status, 302);
  assert.equal(anonDownloadSet, true);
  assert.equal((await postForm('/admin/settings/recaptcha', { siteKey: '', secretKey: '' })).status, 302);

  // Scan interval, schedule, folder watch, covers
  assert.equal((await postForm('/admin/settings/scan-interval', { intervalMin: '60' })).status, 302);
  assert.equal((await postForm('/admin/settings/scan-schedule', { mode: 'interval', intervalMin: '60' })).status, 302);
  const schedJson = await (await fetch(`${base}/api/admin/scan-schedule`)).json();
  assert.equal(typeof schedJson, 'object');
  assert.equal((await postForm('/admin/settings/folder-watch', { enabled: '0' })).status, 302);
  assert.equal((await postForm('/admin/settings/covers', { webpEnabled: '1' })).status, 302);

  // Site name & password reset settings
  assert.equal((await postForm('/admin/settings/site', { siteName: 'My Test Library' })).status, 302);
  assert.equal(siteNameSet, 'My Test Library');
  assert.equal((await postForm('/admin/settings/password-reset', { enabled: '0' })).status, 302);

  // Admin JSON APIs
  assert.equal((await fetch(`${base}/api/sources`)).status, 200);
  assert.equal((await fetch(`${base}/monitoring/snapshot`)).status, 200);
  assert.equal((await fetch(`${base}/api/operations`)).status, 200);
  assert.equal((await fetch(`${base}/api/admin/system-events`)).status, 200);
  assert.equal((await fetch(`${base}/api/admin/runtime-logs`)).status, 200);
});

test('admin sub-modules: duplicates, communications, conversion/content, and log download', async (t) => {
  initDb();
  if (!db.prepare('SELECT 1 FROM users WHERE username = ?').get('subadmin')) {
    createUser({ username: 'subadmin', password: 'SubAdmin1!', role: 'admin' });
  }
  db.prepare(`INSERT OR IGNORE INTO sources (id, name, type, path, enabled) VALUES (98, 'dup-src', 'folder', '/dup-lib', 1)`).run();
  db.prepare(`
    INSERT OR REPLACE INTO books (id, source_id, title, authors, ext, archive_name, file_name, size, deleted)
    VALUES ('dup-book-1', 98, 'Dup Book', 'Dup Author', 'fb2', '', 'dup1.fb2', 120, 0)
  `).run();

  const noop = () => {};
  const { server, base } = await startApp((app) => {
    app.use((req, _res, next) => {
      req.user = { username: 'subadmin', role: 'admin' };
      req.csrfToken = 'csrf';
      next();
    });
    registerAdminRoutes(app, {
      operationsState: {
        reindexRunning: false, repairRunning: false, ftsRebuildRunning: false, sidecarRunning: false,
        sourceDeleteRunning: false, dupCleanRunning: false, dupCleanProgress: null,
        lastReindexRequestedAt: null, lastFtsRebuildRequestedAt: null, lastSidecarRequestedAt: null,
        lastSourceDeleteRequestedAt: null, lastRestartRequestedAt: null, lastStopRequestedAt: null
      },
      getOperationsSnapshot: () => ({
        db: { sizeBytes: 1024, sizeLabel: '1 KB' },
        inpx: { present: false },
        memory: { rssBytes: 1024 },
        queues: {}
      }),
      getServiceValidation: () => ({ checks: {}, ok: true }),
      getCachedStats: () => ({ totalBooks: 1, totalAuthors: 1, totalSeries: 0, totalGenres: 1, totalLanguages: 1 }),
      clearBookDetailsCache: () => 0,
      getDetailsFull: async () => null,
      buildPublicSettingsExport: () => ({ ok: true }),
      runRepairMetadata: () => false,
      bookFlibustaSidecarEffective: () => false,
      gracefulExit: noop,
      setAllowAnonymousDownload: noop,
      setSiteName: noop,
      restartTelegramBot: async () => {},
      isTelegramBotRunning: () => false,
      testAnnounceNewBooksInTelegram: async () => ({ sent: 1, totalChats: 1 }),
      syncTelegramBotProfilePhoto: async () => ({}),
      templates: Object.fromEntries([
        'renderOperations', 'renderAdminUsers', 'renderAdminUpdate', 'renderAdminSmtp', 'renderAdminTelegram',
        'renderAdminEvents', 'renderAdminSources', 'renderAdminDuplicates', 'renderAdminContent',
        'renderAdminAppearance', 'renderAdminAppearanceTheme'
      ].map((name) => [name, templates[name]]))
    });
  });
  t.after(() => server.close());

  const postForm = (path, body) => fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body),
    redirect: 'manual'
  });

  // Duplicates module
  assert.equal((await fetch(`${base}/api/admin/duplicates`)).status, 200);
  assert.equal((await fetch(`${base}/api/admin/duplicates/auto-clean/progress`)).status, 200);
  assert.equal((await fetch(`${base}/api/admin/duplicates/scan`, { method: 'POST' })).status, 200);
  assert.equal((await fetch(`${base}/api/admin/duplicates/delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({})
  })).status, 400);
  assert.equal((await fetch(`${base}/api/admin/duplicates/delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bookId: 'dup-book-1' })
  })).status, 200);
  assert.equal((await fetch(`${base}/api/admin/suppressed`)).status, 200);
  assert.equal((await fetch(`${base}/api/admin/duplicates/unsuppress`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({})
  })).status, 400);
  assert.equal((await fetch(`${base}/api/admin/duplicates/unsuppress`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bookId: 'dup-book-1' })
  })).status, 200);

  // Communications module (SMTP + Telegram)
  assert.equal((await postForm('/admin/smtp', { host: 'smtp.local', port: '587', user: 'u', from: 'a@b.c' })).status, 302);
  assert.equal((await postForm('/admin/telegram', { telegramApiUrl: 'not-a-url' })).status, 302);
  assert.equal((await postForm('/admin/telegram', { test: '1', token: '' })).status, 302);
  assert.equal((await postForm('/admin/telegram', { enabled: '0', allowedUsers: '' })).status, 302);
  assert.equal((await postForm('/admin/telegram/test-announce', { token: '' })).status, 302);
  assert.equal((await postForm('/admin/telegram/test-announce', { token: '123:test', newBooksAnnounceTemplate: 'New: {{count}}' })).status, 302);

  // Conversion & Content module
  const langRedir = await fetch(`${base}/admin/languages`, { redirect: 'manual' });
  assert.equal(langRedir.status, 302);
  assert.equal(langRedir.headers.get('location'), '/admin/content');
  assert.equal((await postForm('/admin/conversion', { reset: '1' })).status, 302);
  assert.equal((await postForm('/admin/conversion/delivery', { enabled_download_format: 'fb2', download_filename_style: 'author_title', fb2_webp_images: 'keep' })).status, 302);
  assert.equal((await fetch(`${base}/admin/conversion/vignette`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ data: '!!!not-base64!!!' })
  })).status, 400);
  assert.equal((await fetch(`${base}/admin/conversion/preview/missing-token/index.html`)).status, 404);
  assert.equal((await postForm('/admin/content', { show_deleted_books: '0' })).status, 302);

  // Monitoring log download
  const logDownload = await fetch(`${base}/api/admin/runtime-logs/download`);
  assert.equal(logDownload.status, 200);
  assert.match(logDownload.headers.get('content-disposition') || '', /attachment;/);

  // Monitoring SSE streams (read initial snapshot chunk and abort cleanly)
  for (const ssePath of ['/api/admin/system-events/stream', '/api/admin/runtime-logs/stream']) {
    const ac = new AbortController();
    const sseRes = await fetch(`${base}${ssePath}`, { signal: ac.signal });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type') || '', /text\/event-stream/);
    const reader = sseRes.body.getReader();
    const { value } = await reader.read();
    const text = new TextDecoder().decode(value);
    assert.match(text, /"type":"snapshot"/);
    ac.abort();
    await reader.cancel().catch(() => {});
  }

  // Duplicates auto-clean & unsuppress-all background endpoints
  const acRes = await fetch(`${base}/api/admin/duplicates/auto-clean`, { method: 'POST' });
  assert.equal(acRes.status, 200);
  assert.equal((await acRes.json()).started, true);
  for (let i = 0; i < 40; i += 1) {
    const p = await (await fetch(`${base}/api/admin/duplicates/auto-clean/progress`)).json();
    if (!p.running) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  const uaRes = await fetch(`${base}/api/admin/duplicates/unsuppress-all`, { method: 'POST' });
  assert.equal(uaRes.status, 200);
  assert.equal((await uaRes.json()).started, true);
  for (let i = 0; i < 40; i += 1) {
    const p = await (await fetch(`${base}/api/admin/duplicates/auto-clean/progress`)).json();
    if (!p.running) break;
    await new Promise((r) => setTimeout(r, 25));
  }
});

test('admin operations & sources API: backups, exports, reindex controls, cache, and path checks', async (t) => {
  initDb();
  if (!db.prepare('SELECT 1 FROM users WHERE username = ?').get('opsadmin')) {
    createUser({ username: 'opsadmin', password: 'OpsAdmin1!', role: 'admin' });
  }
  db.prepare(`INSERT OR IGNORE INTO sources (id, name, type, path, enabled) VALUES (97, 'ops-src', 'folder', '/ops-lib', 1)`).run();

  const noop = () => {};
  const { server, base } = await startApp((app) => {
    app.use((req, _res, next) => {
      req.user = { username: 'opsadmin', role: 'admin' };
      req.csrfToken = 'csrf';
      next();
    });
    registerAdminRoutes(app, {
      operationsState: {
        reindexRunning: false, repairRunning: false, ftsRebuildRunning: false, sidecarRunning: false,
        sourceDeleteRunning: false, dupCleanRunning: false, dupCleanProgress: null,
        lastReindexRequestedAt: null, lastFtsRebuildRequestedAt: null, lastSidecarRequestedAt: null,
        lastSourceDeleteRequestedAt: null, lastRestartRequestedAt: null, lastStopRequestedAt: null
      },
      getOperationsSnapshot: () => ({
        db: { sizeBytes: 1024, sizeLabel: '1 KB' },
        inpx: { present: false },
        memory: { rssBytes: 1024 },
        queues: {}
      }),
      getServiceValidation: () => ({ checks: {}, ok: true }),
      getCachedStats: () => ({ totalBooks: 1, totalAuthors: 1, totalSeries: 0, totalGenres: 1, totalLanguages: 1 }),
      clearBookDetailsCache: () => 3,
      getDetailsFull: async () => null,
      buildPublicSettingsExport: () => ({ version: 'test', ok: true }),
      runRepairMetadata: () => true,
      bookFlibustaSidecarEffective: () => false,
      gracefulExit: noop,
      setAllowAnonymousDownload: noop,
      setSiteName: noop,
      restartTelegramBot: async () => {},
      isTelegramBotRunning: () => false,
      testAnnounceNewBooksInTelegram: async () => ({}),
      syncTelegramBotProfilePhoto: async () => ({}),
      templates: Object.fromEntries([
        'renderOperations', 'renderAdminUsers', 'renderAdminUpdate', 'renderAdminSmtp', 'renderAdminTelegram',
        'renderAdminEvents', 'renderAdminSources', 'renderAdminDuplicates', 'renderAdminContent',
        'renderAdminAppearance', 'renderAdminAppearanceTheme'
      ].map((name) => [name, templates[name]]))
    });
  });
  t.after(() => server.close());

  // Portable backup list, schedule, password, missing download/delete
  const listRes = await fetch(`${base}/api/operations/portable-backups`);
  assert.equal(listRes.status, 200);
  assert.equal((await listRes.json()).ok, true);

  const schedRes = await fetch(`${base}/api/operations/portable-backup-schedule`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, keep: 5 })
  });
  assert.equal(schedRes.status, 200);

  const shortPwd = await fetch(`${base}/api/operations/portable-backup-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: '123' })
  });
  assert.equal(shortPwd.status, 400);

  const validPwd = await fetch(`${base}/api/operations/portable-backup-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'LongSecureBackupPassword123!' })
  });
  assert.equal(validPwd.status, 200);
  assert.equal((await validPwd.json()).hasPassword, true);

  const clearPwd = await fetch(`${base}/api/operations/portable-backup-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clear: true })
  });
  assert.equal(clearPwd.status, 200);
  assert.equal((await clearPwd.json()).hasPassword, false);

  assert.equal((await fetch(`${base}/api/operations/portable-backups/nonexistent.jsonl.gz`)).status, 404);
  assert.equal((await fetch(`${base}/api/operations/portable-backups/nonexistent.jsonl.gz`, { method: 'DELETE' })).status, 404);

  // Create, download, and delete a real stored portable backup + stream live portable-backup
  const liveBackup = await fetch(`${base}/api/operations/portable-backup`);
  assert.equal(liveBackup.status, 200);
  assert.ok((await liveBackup.arrayBuffer()).byteLength > 20);

  const createdBackupRes = await fetch(`${base}/api/operations/portable-backups`, { method: 'POST' });
  assert.equal(createdBackupRes.status, 200);
  const createdBackup = await createdBackupRes.json();
  assert.equal(createdBackup.ok, true);
  assert.ok(createdBackup.name);
  const dlBackup = await fetch(`${base}/api/operations/portable-backups/${encodeURIComponent(createdBackup.name)}`);
  assert.equal(dlBackup.status, 200);
  assert.ok((await dlBackup.arrayBuffer()).byteLength > 20);
  const delBackup = await fetch(`${base}/api/operations/portable-backups/${encodeURIComponent(createdBackup.name)}`, { method: 'DELETE' });
  assert.equal(delBackup.status, 200);

  // Clear system events form route
  const clearEv = await fetch(`${base}/admin/events/clear`, { method: 'POST', redirect: 'manual' });
  assert.equal(clearEv.status, 302);

  // Admin users CRUD (create, update, block, unblock, delete)
  const postForm = (p, body) => fetch(`${base}${p}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body),
    redirect: 'manual'
  });
  assert.equal((await postForm('/admin/users/create', { username: 'routeusr1', password: 'RouteUser1!', role: 'user' })).status, 302);
  assert.equal((await postForm('/admin/users/update', { username: 'routeusr1', role: 'user', email: 'routeusr1@example.test' })).status, 302);
  assert.equal((await postForm('/admin/users/block', { username: 'routeusr1', blocked: '1' })).status, 302);
  assert.equal((await postForm('/admin/users/block', { username: 'routeusr1', blocked: '0' })).status, 302);
  assert.equal((await postForm('/admin/users/delete', { username: 'routeusr1' })).status, 302);

  // Admin appearance pages, theme set controls, preview & reset APIs
  assert.equal((await fetch(`${base}/admin/appearance`)).status, 200);
  assert.equal((await fetch(`${base}/admin/appearance/theme`)).status, 200);
  assert.equal((await postForm('/admin/settings/ui', { ui_theme_preset: 'default' })).status, 302);
  assert.equal((await postForm('/admin/settings/ui/sets/schedule', { enabled: '0' })).status, 302);
  assert.equal((await postForm('/admin/settings/ui/sets/resume', {})).status, 302);
  assert.equal((await postForm('/admin/settings/ui/sets/main', {})).status, 302);
  assert.equal((await fetch(`${base}/admin/settings/ui/sets/preview-stop`, { redirect: 'manual' })).status, 302);
  assert.equal((await postForm('/admin/settings/ui/reset/colors', {})).status, 302);

  const uiPreview = await fetch(`${base}/api/admin/ui/preview`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ui_theme_preset: 'default' })
  });
  assert.equal(uiPreview.status, 200);
  assert.equal((await fetch(`${base}/api/admin/ui/reset/colors`, { method: 'POST' })).status, 200);
  assert.equal((await fetch(`${base}/api/admin/ui/reset/no-such-section`, { method: 'POST' })).status, 404);
  assert.equal((await fetch(`${base}/api/admin/ui/remove`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: 'invalid' })
  })).status, 400);
  assert.equal((await fetch(`${base}/api/admin/ui/refresh-bg-palette`, { method: 'POST' })).status, 400);

  // Users export/import & settings export
  const usersExp = await fetch(`${base}/api/operations/users-export`);
  assert.equal(usersExp.status, 200);
  assert.match(usersExp.headers.get('content-disposition') || '', /inpx-users-/);

  const badUsersImp = await fetch(`${base}/api/operations/users-import`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bad: true })
  });
  assert.equal(badUsersImp.status, 400);

  const settingsJson = await fetch(`${base}/api/operations/settings-export`);
  assert.equal(settingsJson.status, 200);
  assert.equal((await settingsJson.json()).ok, true);

  const settingsDl = await fetch(`${base}/api/operations/settings-export?download=1`);
  assert.equal(settingsDl.status, 200);
  assert.match(settingsDl.headers.get('content-disposition') || '', /inpx-library-settings-/);

  // Reindex controls (idle) + repair + cache-clear + events-retain + update-log
  for (const ep of ['reindex-pause', 'reindex-resume', 'reindex-stop', 'reindex-toggle-pause']) {
    const r = await fetch(`${base}/api/operations/${ep}`, { method: 'POST' });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).skipped, true);
  }
  assert.equal((await (await fetch(`${base}/api/operations/repair`, { method: 'POST' })).json()).started, true);
  assert.equal((await (await fetch(`${base}/api/operations/cache-clear`, { method: 'POST' })).json()).deleted, 3);
  assert.equal((await fetch(`${base}/api/operations/events-retain`, { method: 'POST' })).status, 200);
  assert.equal((await fetch(`${base}/api/operations/update-log`)).status, 200);

  // Sources API endpoints
  assert.equal((await (await fetch(`${base}/api/admin/sources/delete-progress`)).json()).running, false);
  assert.equal((await fetch(`${base}/api/admin/sources/999999/check-path`)).status, 404);
  assert.equal((await fetch(`${base}/api/admin/sources/97/check-path`)).status, 200);
  assert.equal((await fetch(`${base}/api/admin/sources/97/edit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '' })
  })).status, 400);
  assert.equal((await fetch(`${base}/api/admin/sources/97/edit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: '/definitely-missing-path-xyz-999' })
  })).status, 400);

  // Add, rename, update, and progressively delete a temporary source via real routes
  assert.equal((await fetch(`${base}/admin/sources/add`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ name: '', path: '' })
  })).status, 400);

  const addedRes = await fetch(`${base}/admin/sources/add`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ name: 'Temp Route Source', type: 'folder', path: '/tmp-route-src-999', folder_series: '1' })
  });
  assert.equal(addedRes.status, 200);
  const addedBody = await addedRes.json();
  assert.equal(addedBody.ok, true);
  const newSrcId = addedBody.source.id;

  const editOk = await fetch(`${base}/api/admin/sources/${newSrcId}/edit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Renamed Route Source' })
  });
  assert.equal(editOk.status, 200);
  assert.equal((await editOk.json()).source.name, 'Renamed Route Source');

  const updateRes = await fetch(`${base}/admin/sources/${newSrcId}/update`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ enabled: '0', folder_series_form: '1', folder_series: '0' }),
    redirect: 'manual'
  });
  assert.equal(updateRes.status, 302);

  assert.equal((await fetch(`${base}/api/admin/sources/999999/delete`, { method: 'POST' })).status, 404);
  const serverHook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === './server.js' && context.parentURL === new URL('../src/db.js', import.meta.url).href) {
        return { url: 'data:text/javascript,export async function waitForPostIndexMaintenance() {}', shortCircuit: true };
      }
      return next(specifier, context);
    }
  });
  t.after(() => serverHook.deregister());
  const delRes = await fetch(`${base}/api/admin/sources/${newSrcId}/delete`, { method: 'POST' });
  assert.equal(delRes.status, 200);
  assert.equal((await delRes.json()).started, true);
  for (let i = 0; i < 60; i += 1) {
    const prog = await (await fetch(`${base}/api/admin/sources/delete-progress`)).json();
    if (!prog.running) break;
    await new Promise((r) => setTimeout(r, 25));
  }
});
