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
import { initDb, db, createUser, getSetting, setSetting, setMeta, getMeta, claimFtsRebuild } from '../src/db.js';
import { registerAdminRoutes } from '../src/routes/admin.js';
import { resolveHelpSectionForPath } from '../src/help/admin-help-schema.js';
import { registerLiveLogsRoutes } from '../src/routes/live-logs.js';
import { requireAdminWeb } from '../src/middleware/auth.js';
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
  setMeta('folder_attention_1', JSON.stringify({
    updatedAt: '2026-01-02T00:00:00Z',
    total: 3,
    truncated: true,
    items: [
      { path: 'sub/<bad>.opf', reason: 'broken_opf' },
      { path: 'raw/001.pdf', reason: 'unparseable_name' }
    ]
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
  registerLiveLogsRoutes(app, { requireAdminWeb });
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
    restartTelegramBot: async () => {},
    isTelegramBotRunning: () => false,
    testAnnounceNewBooksInTelegram: async () => ({}),
    syncTelegramBotProfilePhoto: async () => ({}),
    templates: Object.fromEntries([
      'renderOperations', 'renderAdminUsers', 'renderAdminUpdate', 'renderAdminSmtp', 'renderAdminTelegram',
      'renderAdminEvents', 'renderAdminSources', 'renderAdminDuplicates', 'renderAdminContent',
      'renderAdminAppearance', 'renderAdminAppearanceTheme', 'renderAdminHelp'
    ].map((name) => [name, templates[name]]))
  });
  const server = await new Promise((resolve) => {
    const listener = http.createServer(app).listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => { server.close(); stopQueryWorker(); });
  const base = `http://127.0.0.1:${server.address().port}`;

  const setupPage = async step => {
    const res = await fetch(base + '/admin/setup');
    const page = await res.text();
    assert.equal(res.status, 200, page.slice(0, 400));
    assert.ok(page.includes('data-setup="' + step + '"'), step);
    return page;
  };
  const advance = async (step, values = {}) => {
    const res = await fetch(base + '/admin/setup', {
      method: 'POST', redirect: 'manual', body: new URLSearchParams({ step, action:'next', ...values })
    });
    assert.equal(res.status, 303);
    return res.headers.get('location');
  };
  await setupPage('welcome');
  await advance('welcome', { mode: 'full', start: 'restore' });
  assert.match(await setupPage('restore'), /data-portable-restore/);
  await advance('restore');
  assert.match(await setupPage('library'), /action="\/profile\/password"/);
  const inline = async (path, values, status = 200) => {
    const res = await fetch(base + path, {
      method: 'POST', redirect: 'manual', headers: { 'X-Setup-Form': '1' }, body: new URLSearchParams(values)
    });
    assert.equal(res.status, status, path);
    assert.equal((await res.json()).ok, status === 200);
  };
  await advance('library', { name: 'Home', locale: 'ru' });
  assert.equal(getSetting('site_name'), 'Home');
  await advance('library', { name: 'Stale', locale: 'en' });
  assert.equal(getSetting('site_name'), 'Home');
  assert.match(await setupPage('sources'), /data-setup-picker/);
  const folders = path => fetch(base + '/admin/setup/folders', {method:'POST', body:new URLSearchParams({path})});
  assert.equal((await folders('../')).status, 400);
  assert.equal((await folders(process.env.DATA_DIR)).status, 200);
  const probe = await fetch(base + '/api/sources/probe', {
    method: 'POST', body: new URLSearchParams({ path: process.env.DATA_DIR })
  });
  assert.equal((await probe.json()).exists, true);
  await advance('sources');
  assert.match(await setupPage('catalog'), /data-scan-schedule-form/);
  setSetting('fantlab_enabled', '1');
  const filters = { filtersOnly: '1' };
  const catalog = await setupPage('catalog');
  for (const key of ['listedLanguages', 'listedGenres']) {
    filters[key] = catalog.match(new RegExp('name="' + key + '" value="([^"]*)"'))?.[1] || '';
  }
  await inline('/admin/content', { ...filters, listedGenres: 'stale' }, 400);
  await inline('/admin/content', filters);
  assert.equal(getSetting('fantlab_enabled'), '1');
  setSetting('fantlab_enabled', '0');
  await advance('catalog');
  assert.match(await setupPage('access'), /action="\/admin\/users\/create"/);
  const account = { username: 'wizarduser', password: 'TestPass123!', role: 'user' };
  await inline('/admin/users/create', account);
  await inline('/admin/users/create', account, 400);
  await advance('access', {access:'family'});
  assert.equal(getSetting('allow_registration'), '1');
  assert.ok(getSetting('registration_invite_token'));
  assert.equal(getSetting('allow_anonymous_read'), '0');
  assert.equal(getSetting('allow_anonymous_download'), '0');
  const extras = await setupPage('extras');
  assert.match(extras, /data-app-pair-autoload="0"/);
  for (const path of ['/admin/smtp', '/admin/telegram', '/profile/email', '/profile/kosync-password']) {
    assert.ok(extras.includes('action="' + path + '"'), path);
  }
  setSetting('telegram_welcome_message', 'Keep this greeting');
  await inline('/admin/telegram', { connectionOnly: '1' });
  assert.equal(getSetting('telegram_welcome_message'), 'Keep this greeting');
  await inline('/admin/telegram', { connectionOnly: '1', test: '1' }, 400);
  await inline('/admin/smtp', { host: 'smtp.example.org', port: '587' });
  await advance('extras');
  assert.match(await setupPage('backup'), /data-portable-store/);
  await advance('backup', { action: 'pause' });
  assert.equal(getMeta('admin_setup_pending'), '0');
  await setupPage('backup');
  await advance('backup');
  assert.match(await setupPage('summary'), /data-setup-invite/);
  assert.equal(await advance('summary', {action:'finish',target:'app'}), '/profile/settings');
  await setupPage('welcome');
  await advance('welcome');
  await advance('library', {name:'Home', locale:'ru'});
  await advance('sources');
  await setupPage('access');
  await advance('access', {access:'keep'});
  assert.equal(getSetting('allow_registration'), '1');
  await setupPage('backup');
  await advance('backup');
  assert.equal(await advance('summary', {action:'finish',target:'home'}), '/');
  setSetting('registration_invite_token', '');
  setSetting('allow_registration', '0');
  setSetting('site_name', '');
  setSetting('default_locale', 'auto');

  const rebuild = () => fetch(base + '/api/operations/fts-rebuild', { method: 'POST' });
  const held = claimFtsRebuild();
  assert.ok(held);
  try {
    assert.equal((await rebuild()).status, 409);
  } finally { held.release(); }
  assert.equal((await rebuild()).status, 200);
  for (let i = 0; i < 100 && getMeta('fts_rebuild_owner'); i++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(getMeta('fts_rebuild_owner'), null);
  assert.equal(getMeta('books_fts_dirty'), '0');

  const inspectorTargets = new Map([
    ['/admin/users', 'help-sub-users'],
    ['/admin/users?section=activity', 'help-sub-users-activity'],
    ['/admin/users?section=books', 'help-opt-user-books-reading'],
    ['/admin/users?section=books&bookTab=read', 'help-opt-user-books-read'],
    ['/admin/users?section=books&bookTab=downloaded', 'help-opt-user-books-downloaded']
  ]);
  const pages = [
    '/admin',
    ...inspectorTargets.keys(),
    '/admin/sources',
    '/admin/content',
    '/admin/duplicates',
    '/admin/appearance',
    '/admin/appearance/theme',
    '/admin/conversion',
    '/admin/smtp',
    '/admin/telegram',
    '/admin/events',
    '/admin/live-logs',
    '/admin/update',
    '/admin/help'
  ];
  const contextLinks = new Map();
  for (const path of pages) {
    const res = await fetch(base + path, { redirect: 'manual' });
    const body = await res.text();
    if (res.status !== 200) {
      assert.fail(`${path} -> ${res.status} ${firstError(body)}`);
    }
    assert.ok(body.length > 200, `${path}: page looks empty (${body.length} bytes)`);
    assert.ok(!body.includes('Cannot read propert'), `${path}: leaked internals`);
    if (path !== '/admin/help') {
      const expectedSection = resolveHelpSectionForPath(path);
      if (path !== '/admin/live-logs') {
        assert.ok(body.includes(`class="topbar-help-btn" href="/admin/help?section=${expectedSection}"`), path);
      }
      if (inspectorTargets.has(path)) {
        const header = body.split('class="admin-inspector-header"')[1]?.split('<nav')[0];
        assert.ok(header?.includes(`href="/admin/help?section=users#${inspectorTargets.get(path)}"`), path);
      }
      for (const [link] of body.matchAll(/<a class="(?:admin-context-help|topbar-help-btn)"[^>]*>/g)) {
        assert.match(link, /target="_blank" rel="noopener noreferrer"/, path);
      }
      const links = [...body.matchAll(/class="admin-context-help" href="\/admin\/help\?section=([\w-]+)#(help-(?:opt|sub)-[\w-]+)"/g)];
      assert.ok(links.length, `${path}: no contextual help`);
      for (const [, section, target] of links) {
        assert.equal(section, expectedSection, `${path}: unexpected chapter for ${target}`);
        contextLinks.set(target, section);
      }
    }
  }

  const diagnostics = await fetch(`${base}/admin/diagnostics/download`);
  assert.equal(diagnostics.status, 200);
  assert.match(await diagnostics.text(), /^Sources: 1$/m);
  const sources = await (await fetch(`${base}/admin/sources`)).text();
  assert.ok(sources.includes('/library'), 'the source row shows its path');
  assert.match(sources, /data-source-scan-report/);
  assert.match(sources, /Missing &lt;fixture&gt; folder/);
  assert.match(sources, /data-source-attention/);
  assert.match(sources, /sub\/&lt;bad&gt;\.opf/);
  assert.match(sources, /raw\/001\.pdf/);
  assert.match(sources, /data-cover-tools-section/);

  const users = await (await fetch(`${base}/admin/users`)).text();
  assert.ok(users.includes('smokeadmin'), 'the user list shows the admin account');
  assert.match(users, /class="admin-page-intro"/, 'admin pages start with a one-line intro');
  assert.match(users, /data-admin-tab="users"/, 'the users page has the users tab');
  assert.match(users, /data-admin-tab="access"/, 'the users page has the access tab');
  assert.match(users, /data-admin-tab="sso"/, 'the users page has the SSO tab');
  assert.match(users, /class="admin-users-pane" data-admin-users-pane/, 'bare /admin/users renders mobile list mode without is-user-selected');
  assert.match(users, /class="admin-split-workspace"/, 'the users tab renders the master-detail workspace');
  assert.match(users, /data-admin-user-activity="smokeadmin"/, 'the first user inspector still renders for desktop');

  const eventsPage = await (await fetch(`${base}/admin/events`)).text();
  assert.doesNotMatch(eventsPage, /data-admin-perf/);
  const dashboardPage = await (await fetch(`${base}/admin`)).text();
  assert.match(dashboardPage, /class="monitor-foot"[\s\S]*?data-admin-perf[\s\S]*?class="admin-layout-2col"/);
  for (const key of ['lag', 'sql', 'wait', 'ram']) assert.ok(dashboardPage.includes(`data-chart="${key}"`));
  assert.match(eventsPage, /admin-utility-strip/, 'events page renders compact diagnostics utility strip');
  assert.match(eventsPage, /admin-toolbar admin-events-bar/, 'events page renders unified toolbar');

  /* A failed create redirects with the error attached to the username field, not only a flash. */
  const badCreate = await fetch(`${base}/admin/users/create`, {
    method: 'POST', body: new URLSearchParams({ username: '' }), redirect: 'manual',
  });
  assert.equal(badCreate.status, 302);
  const badLocation = badCreate.headers.get('location') || '';
  assert.match(badLocation, /field=username/);
  const userErrorPage = await (await fetch(base + badLocation)).text();
  assert.match(userErrorPage, /id="admin-new-user-card" open/, 'create error reopens the new-user disclosure');
  assert.match(userErrorPage, /class="admin-field-error"/, 'the error is rendered under the field');
  assert.match(userErrorPage, /aria-invalid="true"/, 'the invalid input is marked for assistive tech');

  const contentPage = await (await fetch(`${base}/admin/content`)).text();
  assert.match(contentPage, /data-admin-tab="catalog"/, 'content page groups catalog and collections in tabs');
  const conversionPage = await (await fetch(`${base}/admin/conversion`)).text();
  assert.match(conversionPage, /data-admin-tab="delivery"/, 'conversion page groups download and converter in tabs');
  assert.match(conversionPage, /class="topbar-help-btn"[^>]*href="\/admin\/help\?section=conversion"/, 'admin pages render contextual help link');

  const helpPage = await (await fetch(`${base}/admin/help`)).text();
  assert.equal(contextLinks.get('help-opt-anonymous-access'), 'users');
  assert.equal(contextLinks.get('help-opt-collections-import'), 'content');
  assert.equal(contextLinks.get('help-sub-smtp-server'), 'smtp');
  assert.equal(contextLinks.get('help-sub-templates'), 'telegram');
  assert.equal(contextLinks.get('help-opt-dup-scan'), 'duplicates');
  for (const [target, section] of contextLinks) {
    const chapter = helpPage.split(`id="help-sec-${section}"`)[1]?.split('</article>')[0];
    assert.ok(chapter?.includes(`id="${target}"`), `Missing ${target} in ${section}`);
    assert.equal(helpPage.split(`id="${target}"`).length, 2, `Ambiguous help target: ${target}`);
  }
  assert.match(helpPage, /data-admin-help-root/, 'help page renders interactive workspace root');
  assert.match(helpPage, /id="admin-help-search"/, 'help page renders search input');
  assert.match(helpPage, /id="admin-help-mobile-jump"/, 'help page renders mobile jump selector');
  assert.match(helpPage, /class="admin-help-results-bar" data-help-results-bar hidden/, 'results bar is hidden during normal single-chapter reading');
  assert.match(helpPage, /<section class="admin-help-subsection"/, 'subsections render as flat editorial sections');
  assert.match(helpPage, /class="admin-help-item"/, 'options render as clean vertical editorial items');
  assert.match(helpPage, /class="admin-help-lead-note"/, 'chapters render calm editorial lead notes');
  assert.match(helpPage, /class="admin-help-jump-link"[^>]*data-help-section-link="/, 'overview tasks render inline chapter jump links');
  assert.match(helpPage, /class="admin-help-shot admin-help-shot--dark"[^>]*src="\/help\/overview-(?:ru|en)-dark\.webp\?v=/, 'help page renders dark WebP screenshots with cache-busting version');
  assert.match(helpPage, /class="admin-help-shot admin-help-shot--light"[^>]*src="\/help\/overview-(?:ru|en)-light\.webp\?v=/, 'help page renders light WebP screenshots with cache-busting version');
  assert.match(helpPage, /<dialog class="admin-help-lightbox" id="admin-help-lightbox"/, 'help page renders native screenshot lightbox dialog');
  assert.doesNotMatch(helpPage, /class="admin-help-svg"|class="admin-help-diagram"/, 'legacy inline SVG diagrams are removed');
  assert.doesNotMatch(helpPage, /admin-help-options-header/, 'legacy 3-column options table header is removed');
  assert.doesNotMatch(helpPage, /data-help-expand-all|data-help-collapse-all/, 'expand/collapse-all buttons are removed');
  assert.doesNotMatch(helpPage, /admin-help-toc-dot|admin-help-filter-count/, 'cryptic TOC dots and noisy filter counters are removed');
  assert.doesNotMatch(helpPage, /class="topbar-help-btn"/, 'help page does not show redundant self-help topbar button');
  assert.doesNotMatch(helpPage.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ''), /\bon(click|change|submit|input|keydown|keyup)\s*=/i, 'help page has no inline event handlers');

  const helpConversionRes = await fetch(`${base}/admin/help?section=conversion`);
  assert.equal(helpConversionRes.status, 200);
  const helpConversion = await helpConversionRes.text();
  assert.match(helpConversion, /data-active-section="conversion"/, 'help route honors ?section=conversion');
  assert.match(helpConversion, /id="help-sec-conversion"/, 'help page renders conversion chapter');
  assert.match(helpConversion, /class="admin-help-figure admin-help-figure--sub"/, 'tabbed chapters render per-subsection screenshots');
  assert.match(helpConversion, /src="\/help\/conversion-converter-(?:ru|en)-dark\.webp\?v=/, 'conversion chapter includes converter tab screenshot');

  const helpThemeEditorRes = await fetch(`${base}/admin/help?section=theme-editor`);
  assert.equal(helpThemeEditorRes.status, 200);
  const helpThemeEditor = await helpThemeEditorRes.text();
  assert.match(helpThemeEditor, /data-active-section="theme-editor"/, 'help route honors ?section=theme-editor');
  assert.match(helpThemeEditor, /id="help-sec-theme-editor"/, 'help page renders theme-editor chapter');
  assert.match(helpThemeEditor, /src="\/help\/appearance-theme-style-(?:ru|en)-dark\.webp\?v=/, 'theme-editor chapter includes style tab screenshot');
  assert.match(helpThemeEditor, /src="\/help\/appearance-theme-effects-(?:ru|en)-light\.webp\?v=/, 'theme-editor chapter includes effects tab screenshot');

  const helpLiveLogsRes = await fetch(`${base}/admin/help?section=live-logs`);
  assert.equal(helpLiveLogsRes.status, 200);
  const helpLiveLogs = await helpLiveLogsRes.text();
  assert.match(helpLiveLogs, /data-active-section="live-logs"/, 'help route honors ?section=live-logs');
  assert.match(helpLiveLogs, /id="help-sec-live-logs"/, 'help page renders live-logs chapter');
  assert.match(helpLiveLogs, /class="admin-help-shot admin-help-shot--light"[^>]*src="\/help\/live-logs-(?:ru|en)-dark\.webp\?v=/, 'dark-only live-logs screenshot reuses -dark.webp for light theme');

  const helpAllRes = await fetch(`${base}/admin/help?section=all`);
  assert.equal(helpAllRes.status, 200);
  const helpAll = await helpAllRes.text();
  assert.match(helpAll, /class="admin-help-results-bar" data-help-results-bar>/, 'results bar is visible when viewing all sections');

  setSetting('ui_theme_sets', '');
  setSetting('ui_theme_schedule', '');
  setSetting('ui_theme_sets_schema', '2');
  const postSet = (action, fields = {}) => fetch(`${base}/admin/settings/ui/sets/${action}`, {
    method: 'POST', body: new URLSearchParams(fields), redirect: 'manual',
  });
  const pageHtml = async (path) => (await fetch(base + path)).text();

  /* Page 1: the theme list — themes/schedule and site content tabs, no editor tabs. */
  let list = await pageHtml('/admin/appearance');
  assert.match(list, /class="admin-card admin-card--form ui-site-settings-form"/, 'site-wide content has its own form');
  assert.match(list, /action="\/admin\/settings\/site"/, 'the site form is independent of a theme');
  assert.match(list, /id="themes"/, 'the list has its theme cards section');
  assert.match(list, /href="\/admin\/appearance\/theme#theme"/, 'the main set opens in the editor');
  assert.match(list, /data-admin-tab="themes"/, 'the management page has a themes tab');
  assert.match(list, /data-admin-tab="site"/, 'the management page has a site settings tab');
  assert.ok(!/data-admin-tab="effects"/.test(list), 'the management page does not render theme editor tabs');

  /* Page 2: the editor of the main look — tabs and theme asset controls, no site form. */
  let editor = await pageHtml('/admin/appearance/theme');
  for (const mode of ['light', 'dark']) assert.match(editor, new RegExp(`data-ui-asset="header-${mode}"`));
  assert.match(editor, /data-admin-tab="effects"/, 'effects are their own tab');
  assert.match(editor, /data-ui-theme=""/, 'the editor starts on the main set');
  assert.match(editor, /href="\/admin\/appearance#themes"/, 'the editor links back to the list');
  assert.match(editor, /class="topbar-help-btn"[^>]*href="\/admin\/help\?section=theme-editor"/, 'theme editor contextual help links directly to theme-editor chapter');
  assert.ok(!/ui-site-settings-form/.test(editor), 'site content is not part of the theme editor');

  /* Creating from the list opens the editor of the new set. */
  const createRes = await postSet('create', {});
  assert.equal(createRes.status, 302);
  const [season] = JSON.parse(getSetting('ui_theme_sets'));
  assert.ok(season.name, 'the new set has a default name');
  assert.ok(season.settings.ui_radius_preset !== undefined, 'a new set copies every appearance setting');
  assert.ok((createRes.headers.get('location') || '').includes(`/admin/appearance/theme?theme=${season.id}`));

  assert.equal((await postSet(`${season.id}/update`, { name: 'Season', from: '01.01', to: '31.12' })).status, 302);
  const dated = JSON.parse(getSetting('ui_theme_sets')).find((set) => set.id === season.id);
  assert.equal(dated.from, '01-01');
  assert.equal(dated.to, '12-31');

  editor = await pageHtml(`/admin/appearance/theme?theme=${season.id}`);
  assert.match(editor, new RegExp(`data-ui-theme="${season.id}"`));
  assert.ok(editor.includes('Season'), 'the editor shows the set name');
  assert.match(editor, /data-ui-save-label/, 'the save bar states whether there are changes');
  assert.match(editor, /reset-base/, 'a set can be reset to the main look');

  assert.equal((await postSet('schedule', { mode: 'calendar' })).status, 302);
  list = await pageHtml('/admin/appearance');
  assert.equal((list.match(/action="\/admin\/settings\/ui\/sets\/main"/g) || []).length, 1);
  assert.doesNotMatch(list, new RegExp(`/${season.id}/deactivate"`));
  assert.ok(list.includes('Season'), 'the set card shows its name');
  const calendarTheme = getPublicUiSettingsJson().themeVersion;

  /* Every tab edits the selected set: the accent lands in the set, the main set stays as it was. */
  const mainAccent = getSetting('ui_accent_dark');
  const editRes = await fetch(`${base}/admin/settings/ui`, {
    method: 'POST',
    body: new URLSearchParams({ theme: season.id, accentDark: '#123456' }),
    redirect: 'manual',
  });
  assert.equal(editRes.status, 302);
  assert.ok((editRes.headers.get('location') || '').includes(`/admin/appearance/theme?theme=${season.id}`));
  const edited = JSON.parse(getSetting('ui_theme_sets')).find((set) => set.id === season.id);
  assert.equal(edited.settings.ui_accent_dark, '#123456', 'the save writes into the edited set');
  assert.equal(getSetting('ui_accent_dark'), mainAccent, 'the main set was not touched');
  assert.notEqual(getPublicUiSettingsJson().themeVersion, calendarTheme);
  editor = await pageHtml(`/admin/appearance/theme?theme=${season.id}`);
  assert.ok(editor.includes('value="#123456"'), 'the editor shows the set colours');

  /* A stale theme id must not turn «Сохранить» into a main-look write. */
  const staleEditor = await fetch(`${base}/admin/appearance/theme?theme=deadbeef`, { redirect: 'manual' });
  assert.equal(staleEditor.status, 302);
  assert.match(staleEditor.headers.get('location') ?? '', /^\/admin\/appearance\?flash=.+#themes$/);
  assert.match(await pageHtml(staleEditor.headers.get('location')), /class="alert alert-error"/);
  const staleSave = await fetch(`${base}/admin/settings/ui`, {
    method: 'POST',
    body: new URLSearchParams({ theme: 'deadbeef', accentDark: '#ff0000' }),
    redirect: 'manual',
  });
  assert.equal(staleSave.status, 302);
  assert.ok((staleSave.headers.get('location') || '').startsWith('/admin/appearance'));
  assert.equal(getSetting('ui_accent_dark'), mainAccent, 'a deleted theme target saves nothing');

  /* Site-wide content saves on its own form. */
  const siteRes = await fetch(`${base}/admin/settings/site`, {
    method: 'POST',
    body: new URLSearchParams({ siteName: 'Smoke Library', homeSubtitle: 'Smoke subtitle', homeNewestCount: '7', showProjectLogo: '1' }),
    redirect: 'manual',
  });
  assert.equal(siteRes.status, 302);
  assert.equal(getSetting('site_name'), 'Smoke Library');
  assert.equal(getSetting('home_subtitle'), 'Smoke subtitle');
  assert.equal(getSetting('home_newest_count'), '7');
  assert.equal(getSetting('ui_show_project_logo'), '1');
  assert.match(await pageHtml('/admin/appearance'), /name="showProjectLogo" value="1" checked/);

  /* Resetting a set copies the main look back into it, keeping its name. */
  assert.equal((await postSet(`${season.id}/reset-base`)).status, 302);
  const reset = JSON.parse(getSetting('ui_theme_sets')).find((set) => set.id === season.id);
  assert.equal(reset.name, 'Season');
  assert.equal(reset.settings.ui_accent_dark, getSetting('ui_accent_dark'), 'the set takes the main values');

  assert.equal((await postSet(`${season.id}/deactivate`)).status, 302);
  list = await pageHtml('/admin/appearance');
  assert.match(list, /\/sets\/resume"/);
  assert.match(list, new RegExp(`/${season.id}/activate"`));
  assert.equal(JSON.parse(getSetting('ui_theme_schedule')).manual, 'main');
  assert.equal((await postSet(`${season.id}/activate`)).status, 302);
  assert.equal(JSON.parse(getSetting('ui_theme_schedule')).manual, season.id);
  list = await pageHtml('/admin/appearance');
  assert.equal((list.match(/action="\/admin\/settings\/ui\/sets\/main"/g) || []).length, 1);
  assert.match(list, /\/sets\/resume"/);
  assert.equal((await postSet('main')).status, 302);
  assert.equal(JSON.parse(getSetting('ui_theme_schedule')).manual, 'main');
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

  /* Admin settings & user lifecycle POST routes: verify 302 redirects without 500s. */
  const postAdmin = (route, fields = {}) => fetch(`${base}${route}`, {
    method: 'POST',
    body: new URLSearchParams(fields),
    redirect: 'manual',
  });
  const guestAccess = '/admin/settings/anonymous-access';
  for (const enabled of [true, false]) {
    const fields = [['allow_anonymous_browse', '1'], ['allow_anonymous_read', '0']];
    fields.push(['anonymous_samples_only', '0']);
    if (enabled) fields.push(['allow_anonymous_read', '1'], ['anonymous_samples_only', '1']);
    assert.equal((await postAdmin(guestAccess, fields)).status, 302);
    assert.equal(getSetting('allow_anonymous_read'), enabled ? '1' : '0');
    assert.equal(getSetting('allow_anonymous_download'), '0');
    const page = await (await fetch(base + '/admin/users')).text();
    assert.equal(getSetting('anonymous_samples_only'), enabled ? '1' : '0');
    assert.equal(/<input type="checkbox" name="anonymous_samples_only"[^>]*checked/.test(page), enabled);
    const checkbox = page.match(/<input type="checkbox" name="allow_anonymous_read"[^>]*>/);
    assert.ok(checkbox);
    assert.equal(checkbox[0].includes('checked'), enabled);
  }
  const settingsPosts = [
    ['/admin/settings/registration', { allowRegistration: '0' }],
    ['/admin/settings/registration-invite', { action: 'generate' }],
    ['/admin/settings/registration-invite', { action: 'clear' }],
    ['/admin/settings/anonymous-access', { allowAnonymousBrowse: '0', allowAnonymousDownload: '0' }],
    ['/admin/settings/recaptcha', { siteKey: '', secretKey: '' }],
    ['/admin/settings/scan-interval', { scanIntervalHours: '0' }],
    ['/admin/settings/scan-schedule', { scanScheduleEnabled: '0' }],
    ['/admin/settings/folder-watch', { folderWatch: '0' }],
    ['/admin/settings/covers', { coverCacheMode: 'auto' }],
    ['/admin/settings/db-memory', { cacheMb: '37', mmapMb: '0' }],
    ['/admin/settings/oidc', { oidcEnabled: '0' }],
    ['/admin/settings/password-reset', { passwordResetEnabled: '0' }],
    ['/admin/settings/site', { siteName: 'Smoke Library', homeSubtitle: 'Test' }],
    ['/admin/settings/site-name', { siteName: 'Smoke Library' }],
    ['/admin/events/clear', { keepLast: '100' }],
  ];
  for (const [route, fields] of settingsPosts) {
    const res = await postAdmin(route, fields);
    assert.equal(res.status, 302, `${route} -> ${res.status}`);
  }
  assert.equal(getSetting('db_cache_mb'), '37');
  assert.equal(getSetting('db_mmap_mb'), '0');
  await postAdmin('/admin/settings/db-memory', { cacheMb: '8', mmapMb: '-1' });
  assert.equal(getSetting('db_cache_mb'), '37');
  assert.equal(getSetting('db_mmap_mb'), '0');
  await postAdmin('/admin/settings/db-memory', { action: 'recommended' });
  assert.ok(Number(getSetting('db_cache_mb')) >= 8);
  await postAdmin('/admin/settings/db-memory', { action: 'reset' });
  assert.equal(getSetting('db_cache_mb'), '');
  assert.equal(getSetting('db_mmap_mb'), '');
  /* Password reset: an unparseable public URL is a localized flash, never a 500 or a saved value. */
  const badReset = await postAdmin('/admin/settings/password-reset', {
    enabled: '1', publicBaseUrl: 'not a url'
  });
  assert.equal(badReset.status, 302);
  assert.ok((badReset.headers.get('location') || '').startsWith('/admin/smtp?flash='), 'invalid URL -> flash');
  assert.equal(getSetting('password_reset_enabled'), '0', 'invalid URL must not enable password reset');
  const goodReset = await postAdmin('/admin/settings/password-reset', {
    enabled: '1', publicBaseUrl: 'https://books.example.com'
  });
  assert.equal(goodReset.status, 302);
  assert.equal(getSetting('password_reset_enabled'), '1');
  assert.equal(getSetting('public_base_url'), 'https://books.example.com');
  await postAdmin('/admin/settings/password-reset', { enabled: '0' });
  assert.equal((await fetch(`${base}/admin/languages`, { redirect: 'manual' })).status, 302);

  assert.equal((await postAdmin('/admin/users/create', {
    username: 'smokemember', password: 'SmokeMember1!', role: 'user'
  })).status, 302);
  const activityPage = await (await fetch(`${base}/admin/users?selected=smokemember&section=activity`)).text();
  assert.match(activityPage, /class="admin-users-pane is-user-selected"/, 'explicit ?selected= enters mobile detail mode');
  assert.match(activityPage, /class="admin-mobile-back-bar"/, 'mobile detail mode renders back-to-list bar');
  assert.match(activityPage, /class="button button-sm admin-mobile-back-btn" href="\/admin\/users"/, 'back-to-list link returns to list view');
  assert.match(activityPage, /data-admin-user-jump/, 'mobile detail mode renders quick user switcher when multiple users exist');
  assert.match(activityPage, /data-admin-user-activity="smokemember"/, 'selected user inspector matches requested user');
  assert.match(activityPage, /admin-user-activity-log-smokemember/, 'activity sub-tab renders the user action journal');
  const openedActivityPage = await (await fetch(`${base}/admin/users?statsLogUser=smokemember`)).text();
  assert.match(openedActivityPage, /class="admin-users-pane is-user-selected"/,
    'legacy statsLogUser link enters mobile detail mode');
  assert.match(openedActivityPage, /data-admin-user-activity="smokemember"/,
    'legacy statsLogUser link selects that user in the inspector');
  assert.match(openedActivityPage, /admin-user-activity-log-smokemember/,
    'legacy statsLogUser link defaults to the activity log sub-tab');
  const booksPage = await (await fetch(`${base}/admin/users?selected=smokemember&section=books&bookTab=read`)).text();
  assert.match(booksPage, /class="admin-segmented"/, 'books sub-tab renders segmented switcher');
  const filteredUsers = await (await fetch(`${base}/admin/users?q=smokemember&role=user&status=active`)).text();
  assert.match(filteredUsers, /data-admin-user-activity="smokemember"/, 'filter narrows directory to matching user');
  assert.doesNotMatch(filteredUsers, /selected=smokeadmin/, 'filter excludes non-matching admin from sidebar list');
  assert.equal((await postAdmin('/admin/users/update', {
    username: 'smokemember', role: 'user', allowTelegramBot: '1', allowEreaderEmail: '1'
  })).status, 302);
  assert.equal((await postAdmin('/admin/users/block', { username: 'smokemember', blocked: '1' })).status, 302);
  assert.equal((await postAdmin('/admin/users/delete', { username: 'smokemember' })).status, 302);

  const badSourceRes = await fetch(`${base}/admin/sources/add`, {
    method: 'POST',
    headers: { accept: 'application/json' },
    body: new URLSearchParams({ name: '', path: '' })
  });
  assert.equal(badSourceRes.status, 400);
  const badSourceJson = await badSourceRes.json();
  assert.equal(badSourceJson.ok, false);

  const addSourceRes = await fetch(`${base}/admin/sources/add`, {
    method: 'POST',
    headers: { accept: 'application/json' },
    body: new URLSearchParams({ name: 'SmokeFolder', type: 'folder', path: '/library-smoke', folder_series: '1' })
  });
  assert.equal(addSourceRes.status, 200);
  const addedSource = await addSourceRes.json();
  assert.equal(addedSource.ok, true);
  assert.equal(addedSource.source.name, 'SmokeFolder');

  const updateSourceRes = await postAdmin(`/admin/sources/${addedSource.source.id}/update`, {
    name: 'SmokeFolderUpdated',
    folder_series_form: '1',
    folder_series: '1'
  });
  assert.equal(updateSourceRes.status, 302);
  db.prepare('DELETE FROM sources WHERE id = ?').run(addedSource.source.id);

  /* Leave the isolated DB in a neutral state for later files of the same process. */
  setSetting('ui_theme_sets', '');
  setSetting('ui_theme_schedule', '');
  setSetting('ui_show_logo', '');
  setSetting('ui_accent_dark', '');
});

/** Express prints the error and the stack into the page; the test only needs the message. */
function firstError(body) {
  const match = /<pre>([\s\S]{0,400})<\/pre>/.exec(body);
  return match ? match[1].replace(/<[^>]+>/g, '').trim().slice(0, 300) : body.slice(0, 200);
}
