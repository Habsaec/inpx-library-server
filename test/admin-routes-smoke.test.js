/**
 * Smoke test of the admin panel pages.
 *
 * `src/routes/admin.js` was the least covered file in the repository (~6 % of lines): the panel
 * talks to nearly everything — settings, sources, users, duplicates, conversion, appearance —
 * and a broken query or template there answers 500 on a page only the owner sees. Every page
 * below is rendered by the REAL templates; the deps that server.js builds inline (an operations
 * snapshot, the repair/update hooks) are stubbed, because importing server.js would bind a port
 * and start the indexers.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { gzipSync } from 'node:zlib';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import cookieParser from 'cookie-parser';
import { initDb, db, createUser, getSetting, setSetting, setMeta } from '../src/db.js';
import { registerAdminRoutes } from '../src/routes/admin.js';
import { registerBrowseApiRoutes } from '../src/routes/browse-api.js';
import { registerHealthRoutes } from '../src/routes/health.js';
import { PORTABLE_BACKUP_FORMAT } from '../src/services/portable-backup.js';
import * as templates from '../src/templates.js';
import { stopQueryWorker } from '../src/services/query-pool.js';
import { getPublicUiSettingsJson } from '../src/services/ui-customization.js';

/* Shape copied from src/server.js (operationsState). */
function operationsState() {
  return {
    reindexRunning: false, repairRunning: false, ftsRebuildRunning: false, sidecarRunning: false,
    sourceDeleteRunning: false, dupCleanRunning: false, dupCleanProgress: null,
    lastReindexRequestedAt: null, lastFtsRebuildRequestedAt: null, lastSidecarRequestedAt: null,
    lastSourceDeleteRequestedAt: null, lastRestartRequestedAt: null, lastStopRequestedAt: null
  };
}

test('admin pages render on a minimal install', async (t) => {
  initDb();
  for (const table of ['book_series', 'book_authors', 'books', 'authors', 'series_catalog']) db.exec(`DELETE FROM ${table}`);
  db.exec('DELETE FROM sources');
  db.prepare(`INSERT INTO sources (id, name, type, path, enabled) VALUES (1, 'src', 'folder', '/library', 1)`).run();
  setMeta('source_scan_report_1', JSON.stringify({
    scannedAt: '2026-01-02T00:00:00Z', lastSuccessAt: '2026-01-01T00:00:00Z',
    error: 'Missing <fixture> folder'
  }));
  if (!db.prepare('SELECT 1 FROM users WHERE username = ?').get('smokeadmin')) {
    createUser({ username: 'smokeadmin', password: 'SmokeAdmin1!', role: 'admin' });
  }

  const noop = () => {};
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use(cookieParser());
  /* `attachSessionUser` installs req.user in server.js; here a fixed admin plays that part. */
  app.use((req, res, next) => { req.user = { username: 'smokeadmin', role: 'admin' }; next(); });
  registerHealthRoutes(app, {});
  registerBrowseApiRoutes(app);
  registerAdminRoutes(app, {
    operationsState: operationsState(),
    getOperationsSnapshot: () => ({
      db: { sizeBytes: 0, sizeLabel: '0 B' },
      inpx: { present: false },
      memory: { rssBytes: 0 },
      queues: {}
    }),
    getServiceValidation: () => ({ checks: {}, ok: true }),
    getCachedStats: () => ({ totalBooks: 0, totalAuthors: 0, totalSeries: 0, totalGenres: 0, totalLanguages: 0 }),
    clearBookDetailsCache: () => 0,
    getDetailsFull: async () => null,
    buildPublicSettingsExport: () => ({}),
    runRepairMetadata: () => false,
    bookFlibustaSidecarEffective: () => false,
    gracefulExit: noop,
    setAllowAnonymousDownload: noop,
    setSiteName: noop,
    restartTelegramBot: noop,
    isTelegramBotRunning: () => false,
    testAnnounceNewBooksInTelegram: async () => ({}),
    syncTelegramBotProfilePhoto: async () => ({}),
    templates: Object.fromEntries([
      'renderOperations', 'renderAdminUsers', 'renderAdminUpdate', 'renderAdminSmtp', 'renderAdminTelegram',
      'renderAdminEvents', 'renderAdminSources', 'renderAdminDuplicates', 'renderAdminContent',
      'renderAdminAppearance'
    ].map((name) => [name, templates[name]]))
  });
  const server = await new Promise((resolve) => {
    const listener = http.createServer(app).listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => { server.close(); stopQueryWorker(); });
  const base = `http://127.0.0.1:${server.address().port}`;

  const pages = [
    '/admin',
    '/admin/users',
    '/admin/sources',
    '/admin/content',
    '/admin/duplicates',
    '/admin/appearance',
    '/admin/conversion',
    '/admin/smtp',
    '/admin/telegram',
    '/admin/events'
  ];
  for (const path of pages) {
    const res = await fetch(base + path, { redirect: 'manual' });
    const body = await res.text();
    if (res.status !== 200) {
      assert.fail(`${path} -> ${res.status} ${firstError(body)}`);
    }
    assert.ok(body.length > 200, `${path}: page looks empty (${body.length} bytes)`);
    assert.ok(!body.includes('Cannot read propert'), `${path}: leaked internals`);
  }

  const sources = await (await fetch(`${base}/admin/sources`)).text();
  assert.ok(sources.includes('/library'), 'the source row shows its path');
  assert.match(sources, /data-source-scan-report/);
  assert.match(sources, /Missing &lt;fixture&gt; folder/);

  const users = await (await fetch(`${base}/admin/users`)).text();
  assert.ok(users.includes('smokeadmin'), 'the user list shows the admin account');

  setSetting('ui_theme_sets', '');
  setSetting('ui_theme_schedule', '');
  setSetting('ui_theme_sets_schema', '2');
  const postSet = (action, fields = {}) => fetch(`${base}/admin/settings/ui/sets/${action}`, {
    method: 'POST', body: new URLSearchParams(fields), redirect: 'manual',
  });
  let appearance = await (await fetch(`${base}/admin/appearance`)).text();
  for (const mode of ['light', 'dark']) assert.match(appearance, new RegExp(`data-ui-asset="header-${mode}"`));
  assert.match(appearance, /data-admin-tab="effects"/, 'effects are their own tab');
  assert.match(appearance, /class="admin-subnav"/, 'the style tab lists its sections');
  assert.match(appearance, /id="ui-appearance-panels"/, 'panel glass has its own anchor');
  assert.match(appearance, /id="ui-appearance-typography"/, 'typography has its own anchor');
  assert.match(appearance, /class="admin-card ui-site-settings"/, 'site-wide content is separated from themes');
  assert.match(appearance, /data-ui-theme-picker/, 'the theme picker is a real control');
  assert.match(appearance, /data-ui-theme=""/, 'the editor starts on the main set');
  assert.equal((await postSet('create', { name: 'Season' })).status, 302);
  const [season] = JSON.parse(getSetting('ui_theme_sets'));
  assert.equal(season.name, 'Season');
  assert.ok(season.settings.ui_radius_preset !== undefined, 'a new set copies every appearance setting');
  assert.equal((await postSet(`${season.id}/update`, { name: 'Season', from: '01.01', to: '31.12' })).status, 302);
  const dated = JSON.parse(getSetting('ui_theme_sets')).find((set) => set.id === season.id);
  assert.equal(dated.from, '01-01');
  assert.equal(dated.to, '12-31');
  assert.equal((await postSet('schedule', { mode: 'calendar' })).status, 302);
  appearance = await (await fetch(`${base}/admin/appearance`)).text();
  assert.match(appearance, new RegExp(`/${season.id}/deactivate"`));
  assert.ok(appearance.includes('Season'), 'the set card shows its name');
  const calendarTheme = getPublicUiSettingsJson().themeVersion;

  /* Every tab edits the selected set: the accent lands in the set, the main set stays as it was. */
  const mainAccent = getSetting('ui_accent_dark');
  const editRes = await fetch(`${base}/admin/settings/ui`, {
    method: 'POST',
    body: new URLSearchParams({ theme: season.id, accentDark: '#123456' }),
    redirect: 'manual',
  });
  assert.equal(editRes.status, 302);
  const edited = JSON.parse(getSetting('ui_theme_sets')).find((set) => set.id === season.id);
  assert.equal(edited.settings.ui_accent_dark, '#123456', 'the save writes into the edited set');
  assert.equal(getSetting('ui_accent_dark'), mainAccent, 'the main set was not touched');
  assert.notEqual(getPublicUiSettingsJson().themeVersion, calendarTheme);
  const themeAppearance = await (await fetch(`${base}/admin/appearance?theme=${season.id}`)).text();
  assert.match(themeAppearance, new RegExp(`data-ui-theme="${season.id}"`));
  assert.ok(themeAppearance.includes('value="#123456"'), 'the editor shows the set colours');
  /* A stale theme id must not turn «Сохранить» into a main-look write. */
  const staleSave = await fetch(`${base}/admin/settings/ui`, {
    method: 'POST',
    body: new URLSearchParams({ theme: 'deadbeef', accentDark: '#ff0000' }),
    redirect: 'manual',
  });
  assert.equal(staleSave.status, 302);
  assert.equal(getSetting('ui_accent_dark'), mainAccent, 'a deleted theme target saves nothing');

  assert.equal((await postSet(`${season.id}/deactivate`)).status, 302);
  appearance = await (await fetch(`${base}/admin/appearance`)).text();
  assert.match(appearance, /\/sets\/resume"/);
  assert.match(appearance, new RegExp(`/${season.id}/activate"`));
  assert.equal(JSON.parse(getSetting('ui_theme_schedule')).manual, 'main');
  assert.equal((await postSet(`${season.id}/activate`)).status, 302);
  assert.equal(JSON.parse(getSetting('ui_theme_schedule')).manual, season.id);
  assert.equal((await postSet('resume')).status, 302);
  assert.equal(JSON.parse(getSetting('ui_theme_schedule')).manual, undefined);

  const header = JSON.stringify({ format: PORTABLE_BACKUP_FORMAT, version: 1 });
  const backupRows = Array.from({ length: 20_000 }, (_, i) =>
    JSON.stringify({ t: 'setting', r: { key: `restore-smoke-${i}`, value: 'restored' } }));
  const restore = (lines) => fetch(`${base}/api/operations/portable-restore`, {
    method: 'POST',
    headers: { 'content-type': 'application/gzip' },
    body: gzipSync([header, ...lines].join('\n'))
  });
  let finished = false;
  let samplesDuringRestore = 0;
  let slowestSampleMs = 0;
  const started = performance.now();
  const pending = restore(backupRows).finally(() => { finished = true; });
  try {
    while (!finished) {
      const sampleStart = performance.now();
      const responses = await Promise.all(['/health', '/api/catalog'].map((route) => fetch(base + route)));
      assert.ok(responses.every((response) => response.ok));
      await Promise.all(responses.map((response) => response.arrayBuffer()));
      if (!finished) {
        samplesDuringRestore += 1;
        slowestSampleMs = Math.max(slowestSampleMs, performance.now() - sampleStart);
      }
      await delay(20);
    }
    assert.ok(samplesDuringRestore > 0, 'health and catalog answer before the restore completes');
  } finally {
    assert.equal((await pending).status, 200);
  }
  t.diagnostic(`20,000-record portable restore completed in ${Math.round(performance.now() - started)} ms; ${samplesDuringRestore} HTTP samples, slowest ${Math.round(slowestSampleMs)} ms`);
  assert.equal(getSetting('restore-smoke-19999'), 'restored');
  assert.equal((await restore(['{'])).status, 400, 'worker preserves invalid backup response');
});

/** Express prints the error and the stack into the page; the test only needs the message. */
function firstError(body) {
  const match = /<pre>([\s\S]{0,400})<\/pre>/.exec(body);
  return match ? match[1].replace(/<[^>]+>/g, '').trim().slice(0, 300) : body.slice(0, 200);
}
