/**
 * Integration tests: template module split integrity.
 * Verifies that the barrel re-export in templates.js exposes every expected symbol,
 * and that each sub-module renders without throwing.
 */
import { test } from 'node:test';
import assert from 'node:assert';

// ── 1. Barrel completeness ──────────────────────────────────────────

test('templates.js barrel exports all expected symbols', async () => {
  const m = await import('../src/templates.js');
  const expected = [
    // shared state
    'setSiteName', 'getSiteName', 'setAllowAnonymousDownload',
    // auth
    'renderLogin', 'renderAdminLogin', 'renderRegister', 'renderForgotPassword', 'renderResetPassword',
    // library
    'renderHome', 'renderCatalog', 'renderSearchOverview', 'renderLibraryView', 'renderBook',
    'renderFavorites', 'renderBrowsePage', 'renderFacetBooks',
    'renderAuthorFacetPage', 'renderAuthorOutsideSeriesPage',
    'renderShelves', 'renderShelfDetail', 'renderReader', 'renderProfile',
    // admin
    'renderOperations', 'renderAdminUpdate', 'renderAdminUsers',
    'renderAdminEvents', 'renderAdminContent', 'renderAdminDuplicates',
    'renderAdminSources', 'renderAdminSmtp',
    'renderAdminAppearance', 'renderAdminAppearanceTheme',
    // opds
    'renderOpdsRoot', 'renderOpdsOpenSearch',
    'renderOpdsSectionFeed', 'renderOpdsBooksFeed', 'renderOpdsBookDetail'
  ];
  for (const name of expected) {
    assert.strictEqual(typeof m[name], 'function', `Missing export: ${name}`);
  }
});

test('browse pagination keeps the requested order', async () => {
  const { renderBrowsePage } = await import('../src/templates.js');
  const html = renderBrowsePage({
    title: 'Авторы',
    items: [],
    total: 100,
    page: 1,
    pageSize: 10,
    user: null,
    stats: {},
    query: '',
    path: '/authors',
    facetBasePath: '/facet/authors',
    sort: 'name',
    order: 'desc',
  });
  const links = [...html.matchAll(/<a class="page-link[^"]*"[^>]* href="([^"]+)"/g)];
  assert.ok(links.length > 0);
  for (const [, href] of links) {
    const url = new URL(href.replaceAll('&amp;', '&'), 'http://localhost');
    assert.deepEqual(url.searchParams.getAll('order'), ['desc']);
  }
});

test('server.js imports every template it passes to the routes', async () => {
  const fs = await import('node:fs');
  const source = fs.readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const importBlock = /import \{([^}]*)\} from '\.\/templates\.js';/.exec(source);
  assert.ok(importBlock, 'server.js imports from templates.js');
  const imported = new Set(importBlock[1].split(',').map((name) => name.trim()).filter(Boolean));
  const passed = new Set();
  for (const match of source.matchAll(/templates: \{([\s\S]*?)\}/g)) {
    for (const name of match[1].split(',').map((entry) => entry.trim()).filter(Boolean)) passed.add(name);
  }
  assert.ok(passed.size > 10, 'template maps were found');
  const missing = [...passed].filter((name) => !imported.has(name));
  assert.deepEqual(missing, [], `templates used but not imported: ${missing.join(', ')}`);
});

// ── 2. Shared helpers ───────────────────────────────────────────────

test('shared.js escapeHtml works correctly', async () => {
  const { escapeHtml } = await import('../src/templates/shared.js');
  assert.strictEqual(escapeHtml('<b>"&\'</b>'), '&lt;b&gt;&quot;&amp;&#39;&lt;/b&gt;');
  assert.strictEqual(escapeHtml(''), '');
  assert.strictEqual(escapeHtml(undefined), '');
  assert.strictEqual(escapeHtml('id\u0000suffix'), 'idsuffix');
});

test('shared alerts and empty states carry the admin semantics', async () => {
  const { renderAlert, renderEmptyState } = await import('../src/templates/shared.js');
  assert.match(renderAlert('error', 'broken'), /role="alert"/, 'errors interrupt the screen reader');
  assert.match(renderAlert('success', 'saved'), /aria-live="polite"/, 'success is announced politely');
  assert.match(renderEmptyState({ title: 'Empty', compact: true }), /empty-state--compact/, 'in-card empty state is compact');
  assert.doesNotMatch(renderEmptyState({ title: 'Empty' }), /empty-state--compact/, 'page-level empty state keeps the scene');
});

test('shared breadcrumbs are a labelled navigation landmark', async () => {
  const { renderBreadcrumbs } = await import('../src/templates/shared.js');
  const html = renderBreadcrumbs([{ label: 'Home', href: '/' }, { label: 'Catalog' }]);
  assert.match(html, /<nav class="breadcrumbs" aria-label="/);
  assert.match(html, /href="\/">Home</);
});

test('shared.js setSiteName / getSiteName round-trip', async () => {
  const { setSiteName, getSiteName } = await import('../src/templates/shared.js');
  setSiteName('Test Library');
  assert.strictEqual(getSiteName(), 'Test Library');
  setSiteName('');
});

test('shared.js pageShell returns valid HTML document', async () => {
  const { pageShell } = await import('../src/templates/shared.js');
  const html = pageShell({
    title: 'Test',
    content: '<p>hello</p>',
    user: null,
    stats: { totalBooks: 0, totalAuthors: 0, totalSeries: 0, totalGenres: 0, totalLanguages: 1 },
    indexStatus: {}
  });
  assert.ok(html.includes('<!doctype html>'), 'Should start with doctype');
  assert.ok(html.includes('<p>hello</p>'), 'Should include content');
  assert.ok(html.includes('</html>'), 'Should close html tag');
});

// ── 3. Auth templates ───────────────────────────────────────────────

test('renderLogin returns HTML with login form', async () => {
  const { renderLogin } = await import('../src/templates/auth.js');
  const html = renderLogin();
  assert.ok(html.includes('<!doctype html>'));
  assert.ok(html.includes('action="/login"'));
});

test('automatic web theme tracks the browser, other tabs and history restores even without app.js', async () => {
  const { runInNewContext } = await import('node:vm');
  const { renderLogin } = await import('../src/templates/auth.js');
  const boot = [...renderLogin().matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)]
    .find(([, source]) => source.includes('theme-preference'))[1];
  const media = Object.assign(new EventTarget(), { matches: true });
  const window = Object.assign(new EventTarget(), { matchMedia: () => media });
  const root = { dataset: {} };
  const document = Object.assign(new EventTarget(), { documentElement: root });
  const localStorage = new Map();
  localStorage.getItem = (key) => localStorage.get(key) ?? null;
  runInNewContext(boot, { window, document, localStorage });
  assert.equal(root.dataset.theme, 'light');
  media.matches = false;
  media.dispatchEvent(new Event('change'));
  assert.equal(root.dataset.theme, 'dark');

  const key = 'theme-preference';
  localStorage.set(key, 'light');
  window.dispatchEvent(Object.assign(new Event('storage'), { key }));
  assert.equal(root.dataset.theme, 'light');
  media.dispatchEvent(new Event('change'));
  assert.equal(root.dataset.theme, 'light');
  localStorage.delete(key);
  window.dispatchEvent(Object.assign(new Event('storage'), { key }));
  assert.equal(root.dataset.theme, 'dark');
  media.matches = true;
  window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
  assert.equal(root.dataset.theme, 'light');
});

test('renderLogin omits the anonymous entry link when anonymous browse is off', async () => {
  const { renderLogin } = await import('../src/templates/auth.js');
  const html = renderLogin();
  assert.ok(!html.includes('href="/" class="login-footer-link"'),
    'login footer must not offer anonymous browse while it is disabled');
});

test('renderLogin shows the anonymous entry link when anonymous browse is on', async () => {
  const { renderLogin } = await import('../src/templates/auth.js');
  const html = renderLogin('', { browseCatalogEnabled: true });
  assert.ok(html.includes('href="/" class="login-footer-link"'),
    'login footer must offer anonymous browse when the setting is enabled');
});

test('renderLogin shows default logo when enabled and no custom logo uploaded', async () => {
  const { setSetting } = await import('../src/db.js');
  const { invalidateUiCustomizationCache, removeUiAsset } = await import('../src/services/ui-customization.js');
  const { renderLogin } = await import('../src/templates/auth.js');
  try { removeUiAsset('logo'); } catch { /* no custom logo uploaded */ }
  setSetting('ui_show_logo_login', '1');
  invalidateUiCustomizationCache();
  const html = renderLogin();
  assert.match(html, /class="login-brand-logo"/);
  assert.match(html, /class="login-logo-img"/);
  assert.match(html, /src="\/logo\.png\?v=[0-9a-f]{8}"/);
});

test('renderLogin hides logo block when showLogoOnLogin is disabled', async () => {
  const { setSetting } = await import('../src/db.js');
  const { invalidateUiCustomizationCache, saveUiSettings } = await import('../src/services/ui-customization.js');
  const { renderLogin } = await import('../src/templates/auth.js');
  saveUiSettings({ showLogoOnLogin: false });
  invalidateUiCustomizationCache();
  const html = renderLogin();
  assert.doesNotMatch(html, /class="login-brand-logo"/);
  setSetting('ui_show_logo_login', '1');
  invalidateUiCustomizationCache();
});

test('renderAdminLogin returns HTML', async () => {
  const { renderAdminLogin } = await import('../src/templates/auth.js');
  const html = renderAdminLogin();
  assert.ok(html.includes('action="/admin/login"'));
});

test('renderRegister with registration disabled', async () => {
  const { renderRegister } = await import('../src/templates/auth.js');
  const html = renderRegister({ registrationEnabled: false });
  assert.ok(html.includes('<!doctype html>'));
});

test('renderRegister shows invite field only when required', async () => {
  const { renderRegister } = await import('../src/templates/auth.js');
  const open = renderRegister({ registrationEnabled: true });
  assert.equal(open.includes('name="inviteToken"'), false);
  const invited = renderRegister({
    registrationEnabled: true,
    inviteRequired: true,
    inviteValue: 'abc-invite'
  });
  assert.ok(invited.includes('name="inviteToken"'));
  assert.ok(invited.includes('value="abc-invite"'));
});

test('renderForgotPassword returns HTML', async () => {
  const { renderForgotPassword } = await import('../src/templates/auth.js');
  const html = renderForgotPassword();
  assert.ok(html.includes('action="/forgot-password"'));
});

test('renderResetPassword returns HTML', async () => {
  const { renderResetPassword } = await import('../src/templates/auth.js');
  const html = renderResetPassword({ token: 'abc123' });
  assert.ok(html.includes('action="/reset-password"'));
  assert.ok(html.includes('value="abc123"'));
});

// ── 4. OPDS templates ───────────────────────────────────────────────

test('renderOpdsRoot returns valid XML', async () => {
  const { renderOpdsRoot } = await import('../src/templates/opds.js');
  const xml = renderOpdsRoot('http://localhost:3000');
  assert.ok(xml.startsWith('<?xml'));
  assert.ok(xml.includes('<feed'));
  assert.ok(xml.includes('/opds/author'));
});

test('renderOpdsOpenSearch returns OpenSearch XML', async () => {
  const { renderOpdsOpenSearch } = await import('../src/templates/opds.js');
  const xml = renderOpdsOpenSearch('http://localhost:3000');
  assert.ok(xml.includes('OpenSearchDescription'));
});

test('renderOpdsBooksFeed renders book entries', async () => {
  const { renderOpdsBooksFeed } = await import('../src/templates/opds.js');
  const xml = renderOpdsBooksFeed('http://localhost:3000', {
    id: 'test', title: 'Test', selfPath: '/opds/test',
    items: [{ id: '1', title: 'Book One', authors: 'Author A', ext: 'fb2', lang: 'ru' }]
  });
  assert.ok(xml.includes('Book One'));
  assert.ok(xml.includes('application/fb2+zip'));
});

// ── 5. Admin templates ──────────────────────────────────────────────

test('renderOperations returns admin page with dashboard', async () => {
  const { renderOperations } = await import('../src/templates/admin.js');
  const html = renderOperations({
    user: { username: 'admin', role: 'admin' },
    stats: { totalBooks: 10, totalAuthors: 5, totalSeries: 3, totalGenres: 2, totalLanguages: 1 },
    indexStatus: { totalArchives: 1 },
    operations: {},
    csrfToken: 'tok'
  });
  assert.ok(html.includes('<!doctype html>'));
  assert.ok(html.includes('data-operations-dashboard'));
});

test('renderOperations uses Docker memory for both headline and meter', async () => {
  const { renderOperations } = await import('../src/templates/admin.js');
  const html = renderOperations({
    user: { username: 'admin', role: 'admin' },
    stats: { totalBooks: 10, totalAuthors: 5, totalSeries: 3, totalGenres: 2, totalLanguages: 1 },
    indexStatus: { totalArchives: 1 },
    operations: { memoryMB: 998, containerMemoryMB: 256, systemMemoryMB: 1024 },
    csrfToken: 'tok'
  });
  assert.ok(html.includes('<!doctype html>'));
  assert.match(html, /data-operations-field="monitorMem">256/);
  assert.match(html, /data-operations-field="monitorMemBar" style="width:25.0%/);
});

test('renderAdminSmtp returns SMTP config page', async () => {
  const { renderAdminSmtp } = await import('../src/templates/admin.js');
  const html = renderAdminSmtp({
    user: { username: 'admin', role: 'admin' },
    stats: { totalBooks: 0, totalAuthors: 0, totalSeries: 0, totalGenres: 0, totalLanguages: 1 },
    indexStatus: {},
    smtp: {}
  });
  assert.ok(html.includes('action="/admin/smtp"'));
  assert.ok(html.includes('action="/admin/settings/password-reset"'));
});

test('conversion page «Downloads» card has formats, file name template and WebP; Content no longer does', async () => {
  const { renderAdminDeliveryCard, renderAdminContent } = await import('../src/templates/admin.js');
  const html = renderAdminDeliveryCard({
    disabledDownloadFormatSet: new Set(['fb2zip']),
    downloadFilenameStyle: 'title',
    fb2WebpMode: 'png',
    csrfToken: 'tok'
  });
  assert.ok(html.includes('action="/admin/conversion/delivery"'));
  assert.ok(html.includes('name="download_filename_style"'));
  assert.ok(html.includes('value="title" selected'));
  assert.ok(html.includes('value="translit-full"'));
  assert.ok(html.includes('value="png" selected'));
  assert.match(html, /name="enabled_download_format" value="fb2"\s+checked/);
  assert.match(html, /name="enabled_download_format" value="fb2zip"\s+>/);
  const content = renderAdminContent({
    user: { username: 'admin', role: 'admin' },
    stats: { totalBooks: 0, totalAuthors: 0, totalSeries: 0, totalGenres: 0, totalLanguages: 1 },
    indexStatus: {},
    languages: [],
    excludedLangSet: new Set(),
    genres: [],
    excludedGenreSet: new Set(),
    csrfToken: 'tok'
  });
  assert.ok(!content.includes('name="download_filename_style"'));
  assert.ok(!content.includes('name="enabled_download_format"'));
  assert.ok(!content.includes('name="fb2_webp_images"'));
  assert.ok(content.includes('href="/admin/conversion"'));
});

test('renderAdminSmtp includes password recovery settings', async () => {
  const { renderAdminSmtp } = await import('../src/templates/admin.js');
  const html = renderAdminSmtp({
    user: { username: 'admin', role: 'admin' },
    stats: { totalBooks: 0, totalAuthors: 0, totalSeries: 0, totalGenres: 0, totalLanguages: 1 },
    indexStatus: {},
    smtp: {},
    passwordResetEnabled: true,
    publicBaseUrl: 'https://books.example.com',
    csrfToken: 'tok'
  });
  assert.ok(html.includes('action="/admin/settings/password-reset"'));
  assert.ok(html.includes('https://books.example.com'));
});

test('renderAdminUsers includes registration invite form', async () => {
  const { renderAdminUsers } = await import('../src/templates/admin.js');
  const html = renderAdminUsers({
    user: { username: 'admin', role: 'admin' },
    stats: { totalBooks: 0, totalAuthors: 0, totalSeries: 0, totalGenres: 0, totalLanguages: 1 },
    indexStatus: {},
    users: [],
    registrationInviteToken: 'secret-invite',
    registrationInviteUrl: 'https://books.example.com/register?invite=secret-invite',
    csrfToken: 'tok'
  });
  assert.ok(html.includes('id="registration-invite-form"'));
  assert.ok(html.includes('data-ajax'));
  assert.ok(html.includes('action="/admin/settings/registration-invite"'));
  assert.ok(html.includes('value="secret-invite"'));
  assert.ok(html.includes('name="inviteAction" value="generate"'));
  assert.ok(html.includes('https://books.example.com/register?invite=secret-invite'));
  assert.ok(html.includes('data-copy-invite'));
  assert.ok(html.includes('data-copy-text="https://books.example.com/register?invite=secret-invite"'));
});

// ── 6. Library templates ────────────────────────────────────────────

test('renderHome returns home page HTML', async () => {
  const { renderHome } = await import('../src/templates/library.js');
  const html = renderHome({
    user: null,
    stats: { totalBooks: 100, totalAuthors: 50, totalSeries: 20, totalGenres: 10, totalLanguages: 2 },
    indexStatus: {},
    sections: {}
  });
  assert.ok(html.includes('<!doctype html>'));
  assert.ok(!html.includes('data-home-continue'));
  assert.ok(!html.includes('data-home-recommendations'));
  const withContinue = renderHome({
    user: { username: 'tester' },
    stats: { totalBooks: 100, totalAuthors: 50, totalSeries: 20, totalGenres: 10, totalLanguages: 2 },
    indexStatus: {},
    sections: {},
    hasContinueData: true
  });
  assert.ok(withContinue.includes('data-home-continue'));
  assert.ok(!withContinue.includes('data-home-continue-grid'));
  assert.ok(!withContinue.includes('data-home-continue-cta'));
  assert.ok(withContinue.includes('data-home-recommendations-grid'));
  assert.ok(withContinue.indexOf('data-home-continue') < withContinue.indexOf('data-home-recommendations'));
  assert.ok(withContinue.lastIndexOf('href="/library/recent"') < withContinue.indexOf('data-home-recommendations-grid'));
  assert.ok(html.includes('href="/?view=list"'));
  assert.ok(!html.includes('/profile/home-view'));
  const loggedIn = renderHome({ user: { username: 'tester' }, stats: {}, indexStatus: {}, sections: {}, csrfToken: 'tok', listView: true });
  assert.ok(loggedIn.includes('action="/profile/home-view"'));
  assert.ok(loggedIn.includes('name="view" value="grid"'));
  assert.ok(loggedIn.includes('name="_csrf" value="tok"'));
});

test('reading page cards and rows get a remove button only with removeReading', async () => {
  const { renderBookGrid, renderBookFlibustaList } = await import('../src/templates/shared.js');
  const book = { id: 'rr-1', title: 'T', authors: 'A', ext: 'fb2', lastOpenedAt: '2026-10-01 10:00:00', openCount: 3 };
  const plain = renderBookGrid([book]);
  assert.ok(!plain.includes('data-reading-remove'));
  const grid = renderBookGrid([book], { removeReading: true });
  assert.ok(grid.includes('data-reading-remove'));
  assert.ok(grid.includes('data-reading-last-opened="2026-10-01 10:00:00"'));
  assert.ok(grid.includes('data-reading-open-count="3"'));
  // the per-user card must not leak into the shared card cache
  assert.ok(!renderBookGrid([book]).includes('data-reading-remove'));
  assert.ok(renderBookFlibustaList([book], { removeReading: true }).includes('data-reading-remove'));
  assert.ok(!renderBookFlibustaList([book]).includes('data-reading-remove'));
});

test('renderBook returns book detail page', async () => {
  const { renderBook } = await import('../src/templates/library.js');
  const html = renderBook({
    book: { id: '42', title: 'Test Book', authors: 'Test Author', ext: 'fb2', lang: 'ru' },
    details: {},
    user: { username: 'tester' },
    stats: { totalBooks: 1, totalAuthors: 1, totalSeries: 0, totalGenres: 0, totalLanguages: 1 },
    indexStatus: {}
  });
  assert.ok(html.includes('Test Book'));
  assert.ok(html.includes('Test Author'));
  assert.match(html, /class="cover-image"[^>]*src="[^"]*\/cover-thumb"/, 'the book page paints the cached thumbnail first');
  assert.match(html, /data-full-cover-src="[^"]*\/cover"/, 'the full cover is upgraded in the background');
  const actionsStart = html.indexOf('class="actions actions-primary"');
  const actions = actionsStart >= 0 ? html.slice(actionsStart, actionsStart + 2500) : '';
  const readAt = actions.search(/class="button button-primary"[^>]*>(?:<svg[\s\S]*?<\/svg>)?[^<]*(Читать книгу|Read book)/);
  const downloadAt = actions.indexOf('download-menu-trigger');
  assert.ok(readAt >= 0 && downloadAt >= 0 && readAt < downloadAt, 'Read book should come before Download');
});

test('renderFacetBooks: genre page renders view tabs', async () => {
  const { renderFacetBooks } = await import('../src/templates/library.js');
  const html = renderFacetBooks({
    title: 'Жанр: Фэнтези',
    items: [], total: 0, page: 1, pageSize: 24,
    user: null, stats: {}, facetPath: '/facet/genres/sf_fantasy',
    indexStatus: {}, sort: 'recent', breadcrumbs: [{ label: 'Home', href: '/' }],
    facet: 'genres', facetValue: 'sf_fantasy'
  });
  assert.ok(html.includes('facet-view-tabs'), 'tab strip should be rendered');
  assert.ok(html.includes('view=authors'), 'authors tab href');
  assert.ok(html.includes('view=series'), 'series tab href');
});

test('renderFacetBooks: view=authors renders entity grid for genre', async () => {
  const { renderFacetBooks } = await import('../src/templates/library.js');
  const html = renderFacetBooks({
    title: 'Жанр: Фэнтези',
    items: [], total: 2, page: 1, pageSize: 50,
    user: null, stats: {}, facetPath: '/facet/genres/sf_fantasy',
    indexStatus: {}, sort: 'count', breadcrumbs: [{ label: 'Home', href: '/' }],
    facet: 'genres', facetValue: 'sf_fantasy',
    view: 'authors',
    entityItems: [
      { name: 'Толкиен', displayName: 'Толкиен', bookCount: 12 },
      { name: 'Сапковский', displayName: 'Сапковский', bookCount: 8 }
    ]
  });
  assert.ok(html.includes('/facet/authors/'), 'rows should link to author facet');
  assert.ok(html.includes('Толкиен'), 'first author should be listed');
});

test('renderFacetBooks: non-genre facets do not render view tabs', async () => {
  const { renderFacetBooks } = await import('../src/templates/library.js');
  const html = renderFacetBooks({
    title: 'Серия: Ведьмак',
    items: [], total: 0, page: 1, pageSize: 24,
    user: null, stats: {}, facetPath: '/facet/series/Ведьмак',
    indexStatus: {}, sort: 'recent', breadcrumbs: [{ label: 'Home', href: '/' }],
    facet: 'series', facetValue: 'Ведьмак'
  });
  assert.ok(!html.includes('facet-view-tabs'), 'series facet should not render tabs');
});

test('renderScopeDownloadMenu: author and series links omit the 20-book checkbox cap', async () => {
  const { renderScopeDownloadMenu, batchScopeDownloadPath } = await import('../src/templates/shared.js');
  const user = { username: 'tester' };
  const authorHtml = renderScopeDownloadMenu({ facet: 'authors', value: 'Толстой' }, { user });
  const seriesHtml = renderScopeDownloadMenu({ facet: 'series', value: 'Ведьмак' }, { user });
  assert.ok(authorHtml.includes('/download/batch?'));
  assert.ok(authorHtml.includes('facet=authors'));
  assert.ok(authorHtml.includes('data-scope-per-book-zip'));
  assert.ok(authorHtml.includes(encodeURIComponent('Толстой')));
  assert.ok(seriesHtml.includes('facet=series'));
  assert.ok(seriesHtml.includes(encodeURIComponent('Ведьмак')));
  assert.strictEqual(
    batchScopeDownloadPath({ facet: 'series', value: 'Ведьмак', format: 'fb2' }),
    '/download/batch?facet=series&value=%D0%92%D0%B5%D0%B4%D1%8C%D0%BC%D0%B0%D0%BA&format=fb2'
  );
  assert.strictEqual(renderScopeDownloadMenu({ facet: 'authors', value: 'X' }, { user: null }), '');
});

test('renderAuthorFacetPage: shows download-all for an author with books', async () => {
  const { renderAuthorFacetPage } = await import('../src/templates/library.js');
  const html = renderAuthorFacetPage({
    title: 'Автор: Тест',
    displayName: 'Тест',
    series: [{ name: 'Цикл', displayName: 'Цикл', bookCount: 3, books: [] }],
    standaloneBooks: [],
    total: 3,
    user: { username: 'tester' },
    stats: {},
    facetPath: '/facet/authors/Тест',
    indexStatus: {},
    sort: 'recent',
    breadcrumbs: [{ label: 'Home', href: '/' }],
    facetValue: 'Тест'
  });
  assert.ok(html.includes('/download/batch?'));
  assert.ok(html.includes('facet=authors'));
});

test('renderAuthorFacetPage: flibusta list is built only for the list view', async () => {
  const { renderAuthorFacetPage } = await import('../src/templates/library.js');
  /* The counter getter is read by renderAuthorFlibustaBookRow only, so it proves whether the flat
     list was built — the series view must not pay for rows it never renders (380–890 ms bug). */
  let flibustaReads = 0;
  const page = (view) => renderAuthorFacetPage({
    title: 'Автор: Тест',
    displayName: 'Тест',
    series: [{
      name: 'Цикл',
      displayName: 'Цикл',
      bookCount: 2,
      books: [
        { id: '101', title: 'Книга 1', ext: 'fb2', coverColor: '#123456', get libRate() { flibustaReads += 1; return 0; } },
        { id: '102', title: 'Книга 2', ext: 'fb2', coverColor: '#654321', get libRate() { flibustaReads += 1; return 0; } }
      ]
    }],
    standaloneBooks: [],
    total: 2,
    user: null,
    stats: {},
    facetPath: '/facet/authors/Тест',
    indexStatus: {},
    sort: 'series',
    view,
    breadcrumbs: [{ label: 'Home', href: '/' }],
    facetValue: 'Тест'
  });

  const seriesView = page('series');
  assert.equal(flibustaReads, 0, 'series view must not build the flat flibusta list');
  assert.ok(!seriesView.includes('author-flibusta-list'));
  assert.ok(seriesView.includes('author-facet-series-entity-list'));

  const listView = page('list');
  assert.ok(flibustaReads > 0, 'list view builds the flat flibusta list');
  assert.ok(listView.includes('class="author-flibusta-list"'));
});

test('default logo, favicons and web app manifest are linked with a content hash', async () => {
  const { renderFaviconLinks, renderSiteLogoImg } = await import('../src/templates/shared.js');
  const { renderAuthorFacetPage } = await import('../src/templates/library.js');
  const favicons = renderFaviconLinks();
  assert.match(favicons, /href="\/favicon\.png\?v=[0-9a-f]{8}"/);
  assert.match(favicons, /href="\/favicon-192\.png\?v=[0-9a-f]{8}"/);
  assert.match(renderSiteLogoImg(), /src="\/logo\.png\?v=[0-9a-f]{8}"/);
  const html = renderAuthorFacetPage({
    title: 'Автор: Тест',
    displayName: 'Тест',
    series: [],
    standaloneBooks: [],
    total: 0,
    user: null,
    stats: {},
    facetPath: '/facet/authors/Тест',
    indexStatus: {},
    sort: 'series',
    breadcrumbs: [{ label: 'Home', href: '/' }],
    facetValue: 'Тест'
  });
  assert.match(html, /rel="manifest" href="\/manifest\.webmanifest\?v=[0-9a-f]{8}"/);
});

test('renderFacetBooks: series page shows download-all when user can download', async () => {
  const { renderFacetBooks } = await import('../src/templates/library.js');
  const html = renderFacetBooks({
    title: 'Серия: Ведьмак',
    items: [{ id: '1', title: 'Книга', ext: 'fb2', authors: 'Автор' }],
    total: 25,
    page: 1,
    pageSize: 24,
    user: { username: 'tester' },
    stats: {},
    facetPath: '/facet/series/Ведьмак',
    indexStatus: {},
    sort: 'recent',
    breadcrumbs: [{ label: 'Home', href: '/' }],
    facet: 'series',
    facetValue: 'Ведьмак'
  });
  assert.ok(html.includes('/download/batch?'));
  assert.ok(html.includes('facet=series'));
});

test('renderReader returns standalone reader HTML', async () => {
  const { renderReader } = await import('../src/templates/library.js');
  const html = renderReader({
    book: { id: '42', ext: 'fb2' },
    details: { title: 'Reader Book' },
    user: null
  });
  assert.ok(html.includes('<!DOCTYPE html>'));
  assert.match(html, /\/reader(?:\.min)?\.js/);
  assert.ok(html.includes('__READER_BOOK_ID'));
});

test('renderReader lite mode sets e-ink attrs and lite boot', async () => {
  const { renderReader } = await import('../src/templates/library.js');
  const html = renderReader({
    book: { id: '42', ext: 'fb2' },
    details: { title: 'Lite Reader' },
    user: null,
    lite: true
  });
  assert.ok(html.includes('data-eink="1"'));
  assert.ok(html.includes('data-reader-theme="eink"'));
  assert.ok(html.includes('__READER_LITE=1'));
  assert.ok(html.includes('/lite/book/'));
  assert.ok(html.includes('history.back()'));
  assert.ok(!html.includes('data-set-theme'));
  /* /lite is always e-ink: no «Экран E-Ink» section */
  assert.ok(!html.includes('data-rs-open="eink"'));
});

test('renderReader: tile menu and sectioned settings sheet', async () => {
  const { renderReader } = await import('../src/templates/library.js');
  const html = renderReader({ book: { id: '42', ext: 'fb2' }, details: { title: 'Reader Book' }, user: { username: 'reader', role: 'user' } });
  for (const id of ['btn-toc', 'btn-search', 'btn-tts', 'btn-day-night', 'btn-fullscreen', 'btn-settings', 'btn-bookmark-add', 'rq-font-dec', 'rq-font-inc', 'panel-back', 'rs-root']) {
    assert.ok(html.includes(`id="${id}"`), id);
  }
  for (const page of ['text', 'look', 'page', 'controls', 'tts', 'eink']) {
    assert.ok(html.includes(`data-rs-open="${page}"`), page);
    assert.ok(html.includes(`data-rs-page="${page}"`), page);
  }
  assert.ok(html.includes('data-set-eink-mode="auto"'));
  assert.ok(html.includes('data-set-theme="eink"'));
  /* settings is no longer a tab of the navigation panel */
  assert.ok(!html.includes('data-tab="settings"'));
  /* the boot script applies «Режим E-Ink» before the first paint */
  assert.ok(html.includes('_d.dataset.eink'));

  /* An anonymous reader can read the book but has no account-backed bookmarks/notes UI. */
  const anon = renderReader({ book: { id: '42', ext: 'fb2' }, details: { title: 'Reader Book' }, user: null });
  assert.ok(!anon.includes('id="btn-bookmark-add"'));
  assert.ok(!anon.includes('data-quick-tab="bookmarks"'));
  assert.ok(!anon.includes('data-quick-tab="notes"'));
  assert.ok(!anon.includes('data-tab="bookmarks"'));
  assert.ok(!anon.includes('data-tab="notes"'));
  assert.ok(!anon.includes('id="rsm-note"'));
  assert.ok(anon.includes('window.__READER_AUTH=false'));
  assert.ok(anon.includes('reader-sr-only'), 'the reader keeps a document heading for assistive tech');
  assert.match(anon, /<header class="reader-toolbar/);
  assert.match(anon, /<footer class="reader-footer/);
  assert.match(anon, /<main id="reader-body">/);
  assert.match(anon, /id="ft-seek"[^>]*aria-label="/, 'the reading-position range has a name');
});

test('renderLiteHome shows logo in header and admin subtitle in hero', async () => {
  const { setSiteName } = await import('../src/templates/shared.js');
  const { renderLiteHome } = await import('../src/templates/lite.js');
  setSiteName('My Library');
  const html = renderLiteHome({
    stats: { totalBooks: 1, totalAuthors: 2, totalSeries: 3, totalGenres: 4 },
    user: null,
    homeSubtitle: 'Custom home tagline'
  });
  assert.ok(html.includes('lite-header-logo'));
  assert.ok(!html.includes('lite-header-title'));
  assert.ok(html.includes('Custom home tagline'));
  assert.ok(html.includes('My Library'));
  assert.ok(html.includes('lite-hero-subtitle'));
});

// ── 7. Route modules importable ─────────────────────────────────────

test('all route modules can be imported', async () => {
  const modules = [
    '../src/routes/admin.js',
    '../src/routes/auth-routes.js',
    '../src/routes/download.js',
    '../src/routes/library.js',
    '../src/routes/lite.js',
    '../src/routes/opds.js',
    '../src/routes/reader.js',
    '../src/routes/user-api.js'
  ];
  for (const mod of modules) {
    const m = await import(mod);
    assert.ok(m, `Module ${mod} should be importable`);
  }
});

test('renderAuthorFacetSeriesList: shared series go below own series and outside-series row', async () => {
  const { renderAuthorFacetSeriesList } = await import('../src/templates/shared.js');
  const html = renderAuthorFacetSeriesList(
    [
      { name: 'shared s', displayName: 'Shared S', bookCount: 1, authorSeries: false },
      { name: 'own s', displayName: 'Own S', bookCount: 2, authorSeries: true }
    ],
    { href: '/outside', label: 'OUTSIDE', bookCount: 3 }
  );
  const own = html.indexOf('Own S');
  const outside = html.indexOf('OUTSIDE');
  const heading = html.indexOf('author-facet-shared-heading');
  const shared = html.indexOf('Shared S');
  assert.ok(own > -1 && own < outside && outside < heading && heading < shared);
});

// ── 8. UX / a11y regressions ────────────────────────────────────────

test('list rating stars get an accessible name and hidden glyphs', async () => {
  const { runWithLocaleLang } = await import('../src/i18n.js');
  const { renderBookFlibustaList } = await import('../src/templates/shared.js');
  const html = runWithLocaleLang('ru', () => renderBookFlibustaList([
    { id: 'ux-1', title: 'T', authors: 'A', authorsList: ['A'], ext: 'fb2', libRate: 3 }
  ]));
  assert.match(html, /class="author-flibusta-rating"[^>]*role="img"/, 'rating is exposed as an image role');
  assert.match(html, /role="img"[^>]*aria-label="Рейтинг: 3 из 5"/, 'rating has a readable label');
  assert.match(html, /<span class="author-flibusta-rating"[^>]*><span aria-hidden="true">/, 'star glyphs are hidden from AT');
});

test('catalog genre search input has an aria-label', async () => {
  const { runWithLocaleLang } = await import('../src/i18n.js');
  const { renderCatalog } = await import('../src/templates/library.js');
  const html = runWithLocaleLang('en', () => renderCatalog({
    items: [], total: 0, page: 1, pageSize: 20, query: '', field: 'books', sort: 'title',
    user: null, stats: {}, indexStatus: {}
  }));
  assert.match(html, /class="catalog-genre-search"[^>]*aria-label="Search genres"/);
  assert.match(html, /placeholder="Find genre…"/);
});

test('profile year-review top lists use h2, not h3', async () => {
  const { renderYearReviewBody } = await import('../src/templates/library.js');
  const html = renderYearReviewBody({ total: 3, year: 2026, topAuthors: [{ name: 'A', count: 2 }] });
  assert.match(html, /<section class="year-top"><h2>/);
  assert.ok(!/<section class="year-top"><h3>/.test(html));
});

test('mobile card-view tables keep inline-hidden rows hidden (sources edit row)', async () => {
  const fs = await import('node:fs');
  const css = fs.readFileSync(new URL('../public/admin.css', import.meta.url), 'utf8');
  assert.match(
    css,
    /\.sources-table tr\.source-edit-row\[style\*="display:none"\],\s*\.sources-table tr\.source-edit-row\[style\*="display: none"\]\s*\{\s*display:\s*none !important;/,
    'the card-view display:block!important is overridden for the inline-hidden edit row (both inline serializations)'
  );
});

test('dashboard shows automatic cache sizing and falls back to lastIndexedAt', async () => {
  const { runWithLocaleLang } = await import('../src/i18n.js');
  const { renderOperations } = await import('../src/templates/admin.js');
  const html = runWithLocaleLang('ru', () => renderOperations({
    user: { username: 'admin', role: 'admin' },
    stats: { totalBooks: 10, totalAuthors: 5, totalSeries: 3, totalGenres: 2, totalLanguages: 1 },
    indexStatus: {},
    operations: { lastIndexedAt: '2026-12-03T20:46:00.000Z' },
    csrfToken: 'tok'
  }));
  assert.match(html, /автоматически подбирает размер кэша/);
  assert.doesNotMatch(html, /db-memory|db-cache-mb|db-mmap-mb/);
  assert.ok(!html.includes('Нет данных о последней индексации'), 'the dashboard uses the persisted scan date');
  assert.match(html, /data-operations-field="statsLastIndex"[^>]*>Последняя индексация: [^<]*2026/);
});

test('dashboard chip prefers the source scan date over a stale meta indexed_at', async () => {
  const { runWithLocaleLang } = await import('../src/i18n.js');
  const { renderOperations } = await import('../src/templates/admin.js');
  const html = runWithLocaleLang('ru', () => renderOperations({
    user: { username: 'admin', role: 'admin' },
    stats: { totalBooks: 10, totalAuthors: 5, totalSeries: 3, totalGenres: 2, totalLanguages: 1 },
    indexStatus: {},
    operations: {
      /* meta indexed_at переживает рестарт, но отстаёт от инкрементальных сканов */
      lastIndexedAt: '2026-09-07T00:00:00.000Z',
      sources: [
        { id: 1, lastIndexedAt: '2026-10-01T10:00:00.000Z', scanReport: { lastSuccessAt: '2026-12-03T21:46:00+03:00' } }
      ]
    },
    csrfToken: 'tok'
  }));
  const chip = html.match(/data-operations-field="statsLastIndex"[^>]*>([^<]*)</);
  assert.ok(chip, 'the dashboard renders the last-index chip');
  assert.match(chip[1], /Последняя индексация: /);
  assert.match(chip[1], /дек/, 'the source scan date wins over the stale meta date');
  assert.ok(!/сент|окт/.test(chip[1]), 'a stale meta/source date is not shown');
});

test('dashboard chip falls back to a source lastIndexedAt when scanReport is absent', async () => {
  const { runWithLocaleLang } = await import('../src/i18n.js');
  const { renderOperations } = await import('../src/templates/admin.js');
  const html = runWithLocaleLang('en', () => renderOperations({
    user: { username: 'admin', role: 'admin' },
    stats: { totalBooks: 10, totalAuthors: 5, totalSeries: 3, totalGenres: 2, totalLanguages: 1 },
    indexStatus: {},
    operations: {
      lastIndexedAt: '',
      sources: [{ id: 1, lastIndexedAt: '2026-12-03T21:46:00+03:00' }]
    },
    csrfToken: 'tok'
  }));
  const chip = html.match(/data-operations-field="statsLastIndex"[^>]*>([^<]*)</);
  assert.ok(chip, 'the dashboard renders the last-index chip');
  assert.match(chip[1], /Last indexed: /);
  assert.ok(!chip[1].includes('No data'), 'a source date is used instead of "No data"');
});

// ── 9. Admin live logs / events wording / lite round-3 ─────────────

test('live-logs page is localized, has an h1 and all i18n keys exist in ru/en bundles', async () => {
  const fs = await import('node:fs');
  const serverSource = fs.readFileSync(new URL('../src/routes/live-logs.js', import.meta.url), 'utf8');
  assert.match(serverSource, /const title = t\('admin\.liveLogs\.title'\)/, 'page title uses i18n');
  assert.match(serverSource, /<h1 class="ll-title">\$\{title\}<\/h1>/, 'the page has an h1');
  assert.match(serverSource, /t\('admin\.liveLogs\.pause'\)/, 'bar labels use i18n');
  assert.match(serverSource, /live-logs-i18n/, 'client-side strings are passed through i18n JSON');
  assert.match(serverSource, /llFmt = \(tpl, vars\) => Object\.keys\(vars\)\.reduce/, 'the inline {{var}} formatter avoids template-literal-unsafe regex escapes');
  assert.ok(!serverSource.includes('\\w+'), 'no escaped regex survives in the inline template literal');
  const { LOCALE_BUNDLES } = await import('../src/locale-bundles.js');
  const keys = [
    'admin.liveLogs.title', 'admin.liveLogs.back', 'admin.liveLogs.download', 'admin.liveLogs.level',
    'admin.liveLogs.levelAll', 'admin.liveLogs.levelFilterAria', 'admin.liveLogs.source', 'admin.liveLogs.message',
    'admin.liveLogs.filterPlaceholder', 'admin.liveLogs.pause', 'admin.liveLogs.resume', 'admin.liveLogs.clear',
    'admin.liveLogs.connecting', 'admin.liveLogs.live', 'admin.liveLogs.snapshot', 'admin.liveLogs.reconnecting',
    'admin.liveLogs.lines', 'admin.liveLogs.filtered', 'admin.liveLogs.snapshotFailed', 'admin.liveLogs.context'
  ];
  for (const loc of ['ru', 'en']) {
    for (const key of keys) {
      assert.ok(LOCALE_BUNDLES[loc][key], `${loc} bundle misses ${key}`);
    }
  }
});

test('admin events: retain button warns about deletion and live-logs link announces the new tab', async () => {
  const { runWithLocaleLang } = await import('../src/i18n.js');
  const { renderAdminEvents } = await import('../src/templates/admin.js');
  const html = runWithLocaleLang('ru', () => renderAdminEvents({
    user: { username: 'admin', role: 'admin' },
    stats: {}, indexStatus: {}, events: [], total: 0, categories: [], filters: {},
    retainCount: 200, csrfToken: 'tok'
  }));
  assert.ok(html.includes('Оставить последние 200'), 'the retain button says what it keeps');
  assert.match(html, /data-retain-count="200"/, 'the client confirm gets the retention count');
  const live = html.match(/<a class="button" href="\/admin\/live-logs"[^>]*>/);
  assert.ok(live, 'live logs link is rendered');
  assert.match(live[0], /title="[^"]*откроется в новой вкладке/);
  assert.match(live[0], /aria-label="[^"]*откроется в новой вкладке/);
  const { LOCALE_BUNDLES } = await import('../src/locale-bundles.js');
  assert.ok(LOCALE_BUNDLES.ru['admin.events.retainConfirm'].includes('{{n}}'), 'confirm interpolates the count');
  assert.ok(LOCALE_BUNDLES.en['admin.events.retainConfirm'].includes('{{n}}'));
  assert.ok(LOCALE_BUNDLES.ru['admin.events.retain'].includes('{{n}}'));
});

test('lite catalog hides the pager when there is nothing to paginate', async () => {
  const { runWithLocaleLang } = await import('../src/i18n.js');
  const { renderLiteCatalog } = await import('../src/templates/lite.js');
  const base = { total: 0, page: 1, pageSize: 24, field: 'books', sort: 'title', user: null };
  const empty = runWithLocaleLang('ru', () => renderLiteCatalog({ ...base, items: [], query: '' }));
  assert.match(empty, /lite-hint/, 'the empty catalog keeps the search hint');
  assert.ok(!/class="pagination/.test(empty), 'no pager when the list is empty');
  /* Live regression: the default page (no q) shows a hint, but searchCatalog still returns page
     items under the hood — the pager must follow the rendered list, not the raw items array. */
  const defaultPage = runWithLocaleLang('ru', () => renderLiteCatalog({
    ...base, total: 622733, items: [{ id: '1', title: 'Книга', authors: 'Автор', ext: 'fb2' }], query: ''
  }));
  assert.match(defaultPage, /lite-hint/, 'the default page keeps the hint');
  assert.ok(!/class="pagination/.test(defaultPage), 'no pager on the default hint page');
  const withQuery = runWithLocaleLang('ru', () => renderLiteCatalog({
    ...base, items: [{ id: '1', title: 'Книга', authors: 'Автор', ext: 'fb2' }], total: 1000, query: 'книга'
  }));
  assert.match(withQuery, /class="pagination/, 'the pager stays for non-empty search results');
});

test('lite book page has a single h1 and a non-heading detail title', async () => {
  const { renderLiteBook } = await import('../src/templates/lite.js');
  const html = renderLiteBook({
    book: { id: '12:1', title: 'Тестовая книга', authors: 'Автор', ext: 'fb2', lang: 'ru' },
    details: {}, user: { username: 'u' }, csrfToken: 'tok'
  });
  assert.strictEqual((html.match(/<h1\b/g) || []).length, 1, 'exactly one h1 on the page');
  assert.match(html, /<div class="lite-book-detail-title">Тестовая книга<\/div>/);
  assert.ok(!/<h2 class="lite-book-detail-title">/.test(html), 'the detail title is no longer a heading');
});
