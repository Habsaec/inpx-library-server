import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { config } from '../src/config.js';
import { initDb } from '../src/db.js';
import { DEFAULT_WARM_STATIC_FILES } from '../src/services/static-precompress.js';
import {
  pageShell,
  renderLoginScreen,
  STATIC_ASSET_VERSION,
  APP_ASSET_FILE,
  CSS_ASSET_FILE,
  ADMIN_JS_ASSET_FILE,
  ADMIN_CSS_ASSET_FILE,
} from '../src/templates/shared.js';
import { renderHome, renderCatalog, renderBook } from '../src/templates/library.js';
import { renderOperations } from '../src/templates/admin.js';
import { renderSetup } from '../src/templates/admin/setup.js';

initDb();

const ROOT = path.resolve(config.publicDir, '..');

function readPublic(name) {
  return fs.readFileSync(path.join(config.publicDir, name), 'utf8');
}

function extractCssBlock(css, selectorPattern) {
  const re = new RegExp(`${selectorPattern}\\s*\\{([^}]*)\\}`, 'm');
  const m = css.match(re);
  return m ? m[1] : null;
}

test('admin JS/CSS bundles are split out and loaded ONLY on admin pages (including /admin/setup)', () => {
  const stats = { totalBooks: 1, totalAuthors: 1, totalSeries: 0, totalGenres: 0, totalLanguages: 1 };
  const adminUser = { username: 'admin', role: 'admin' };
  const regularUser = { username: 'reader', role: 'user' };

  const userPages = [
    ['home', renderHome({ user: regularUser, stats, indexStatus: {}, sections: {} })],
    ['catalog', renderCatalog({
      items: [], total: 0, page: 1, pageSize: 24, query: '', field: 'books', sort: 'title',
      user: regularUser, stats, indexStatus: {},
    })],
    ['book', renderBook({
      book: { id: 'p3-book', title: 'Phase 3 Book', authors: 'Author', ext: 'fb2', lang: 'ru' },
      details: {}, user: regularUser, stats, indexStatus: {},
    })],
    ['login', renderLoginScreen({ title: 'Login', subtitle: 'Sign in', action: '/login' })],
  ];

  for (const [name, html] of userPages) {
    assert.ok(!/\/admin(?:\.min)?\.js/.test(html), `${name} page must not load admin*.js`);
    assert.ok(!/\/admin(?:\.min)?\.css/.test(html), `${name} page must not load admin*.css`);
    assert.ok(html.includes(`/${CSS_ASSET_FILE}?v=${STATIC_ASSET_VERSION}`), `${name} page loads ${CSS_ASSET_FILE}`);
  }

  const adminOpsHtml = renderOperations({
    user: adminUser, stats, indexStatus: {}, operations: {}, csrfToken: 'tok',
  });
  const adminSetupHtml = renderSetup({
    step: 'welcome',
    pages: ['welcome', 'library', 'sources', 'summary'],
    mode: 'new',
    locale: 'ru',
    user: adminUser,
    stats,
    sources: [],
    indexStatus: {},
    portable: { schedule: { enabled: false }, backups: [] },
    csrfToken: 'tok',
  });

  for (const [name, html] of [['/admin', adminOpsHtml], ['/admin/setup', adminSetupHtml]]) {
    assert.ok(
      html.includes(`href="/${ADMIN_CSS_ASSET_FILE}?v=${STATIC_ASSET_VERSION}"`),
      `${name} must load ${ADMIN_CSS_ASSET_FILE} with STATIC_ASSET_VERSION`,
    );
    assert.ok(
      html.includes(`src="/${ADMIN_JS_ASSET_FILE}?v=${STATIC_ASSET_VERSION}"`),
      `${name} must load ${ADMIN_JS_ASSET_FILE} with STATIC_ASSET_VERSION`,
    );
    const appIdx = html.indexOf(`src="/${APP_ASSET_FILE}?v=${STATIC_ASSET_VERSION}"`);
    const adminIdx = html.indexOf(`src="/${ADMIN_JS_ASSET_FILE}?v=${STATIC_ASSET_VERSION}"`);
    assert.ok(appIdx > 0 && adminIdx > appIdx, `${name} must load admin JS after app JS`);
  }
});

test('minified admin assets exist, are precompressed, cached at runtime by SW, and gitignored', () => {
  assert.equal(ADMIN_JS_ASSET_FILE, 'admin.min.js');
  assert.equal(ADMIN_CSS_ASSET_FILE, 'admin.min.css');

  const rawAppJs = readPublic('app.js');
  const minAppJs = readPublic('app.min.js');
  const rawAdminJs = readPublic('admin.js');
  const minAdminJs = readPublic('admin.min.js');
  const rawStylesCss = readPublic('styles.css');
  const minStylesCss = readPublic('styles.min.css');
  const rawAdminCss = readPublic('admin.css');
  const minAdminCss = readPublic('admin.min.css');

  assert.ok(minAdminJs.length > 0 && minAdminJs.length < rawAdminJs.length);
  assert.ok(minAdminCss.length > 0 && minAdminCss.length < rawAdminCss.length);
  assert.ok(minAppJs.length > 0 && minAppJs.length < rawAppJs.length);
  assert.ok(minStylesCss.length > 0 && minStylesCss.length < rawStylesCss.length);

  // Admin-only modules stay out of user bundles and inside admin bundles
  assert.ok(!rawAppJs.includes('function initSetupWizard('), 'setup wizard moved out of app.js');
  assert.ok(rawAdminJs.includes('function initSetupWizard('), 'setup wizard lives in admin.js');
  assert.ok(!rawAppJs.includes('function initAdminHelp('), 'admin help moved out of app.js');
  assert.ok(rawAdminJs.includes('function initAdminHelp('), 'admin help lives in admin.js');
  assert.ok(!rawAppJs.includes('function attachUiAppearanceUpload('), 'appearance editor moved out of app.js');
  assert.ok(rawAdminJs.includes('function attachUiAppearanceUpload('), 'appearance editor lives in admin.js');

  assert.ok(!rawStylesCss.includes('.admin-help-workspace'), 'admin help CSS moved out of styles.css');
  assert.ok(rawAdminCss.includes('.admin-help-workspace'), 'admin help CSS lives in admin.css');
  assert.ok(!rawStylesCss.includes('.setup-panel'), 'setup wizard CSS moved out of styles.css');
  assert.match(rawAdminCss, /\.monitor-grid\s*\{[^}]*repeat\(2,[^]*@media \(max-width: 768px\)[^]*\.monitor-grid\s*\{\s*grid-template-columns: 1fr;/);
  assert.ok(rawAdminCss.includes('.setup-panel'), 'setup wizard CSS lives in admin.css');

  // Shared user-facing utilities remain in user bundles
  assert.ok(rawStylesCss.includes('.theme-set-preview-bar'), 'theme-set preview bar stays in styles.css');
  assert.ok(rawStylesCss.includes('.admin-checkbox-label'), 'shared checkbox label stays in styles.css for profile');
  assert.ok(rawStylesCss.includes('.admin-inline-form'), 'shared inline form stays in styles.css for profile/shelves');
  assert.ok(rawAppJs.includes('function initSortableLists('), 'sortable lists stay in app.js for profile/shelves');
  assert.ok(rawAppJs.includes('function attachNotesPage('), 'user notes page stays in app.js');

  // Precompression & Service Worker & .gitignore
  const server = fs.readFileSync(path.join(ROOT, 'src', 'server.js'), 'utf8');
  assert.match(server, /warmPrecompressedStatic\(config\.publicDir\)/, 'server warms the full default asset list');
  for (const file of ['admin.js', 'admin.min.js', 'admin.css', 'admin.min.css']) {
    assert.ok(DEFAULT_WARM_STATIC_FILES.includes(file), `static-precompress warms ${file}`);
  }

  const sw = readPublic('sw.js');
  const precacheBlock = sw.slice(sw.indexOf('const STATIC_ASSETS = ['), sw.indexOf('];', sw.indexOf('const STATIC_ASSETS = [')));
  const runtimeBlock = sw.slice(sw.indexOf('const RUNTIME_STATIC_ASSETS = ['), sw.indexOf('];', sw.indexOf('const RUNTIME_STATIC_ASSETS = [')));
  assert.ok(!precacheBlock.includes('/admin.'), 'SW must not precache admin bundles on regular user install');
  assert.ok(runtimeBlock.includes("'/admin.min.js'") && runtimeBlock.includes("'/admin.min.css'"), 'SW caches admin bundles at runtime');

  const gitignore = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  assert.match(gitignore, /^public\/admin\.min\.js$/m);
  assert.match(gitignore, /^public\/admin\.min\.css$/m);
});

test('app.min.js and admin.min.js execute together in a DOM VM without ReferenceError', () => {
  const noop = () => {};
  const fakeClassList = { add: noop, remove: noop, toggle: noop, contains: () => false };
  const fakeEl = {
    dataset: {},
    style: { setProperty: noop, removeProperty: noop },
    classList: fakeClassList,
    addEventListener: noop,
    removeEventListener: noop,
    querySelector: () => null,
    querySelectorAll: () => [],
    getAttribute: () => '',
    setAttribute: noop,
    hasAttribute: () => false,
    closest: () => null,
    prepend: noop,
    append: noop,
    remove: noop,
  };
  const fakeDoc = {
    readyState: 'complete',
    documentElement: { ...fakeEl, lang: 'ru', dataset: { theme: 'dark', uiManuscript: '0' } },
    body: { ...fakeEl, dataset: {} },
    cookie: '',
    addEventListener: noop,
    removeEventListener: noop,
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
    createElement: () => ({ ...fakeEl }),
    fonts: { ready: Promise.resolve() },
  };
  const ctx = {
    document: fakeDoc,
    addEventListener: noop,
    removeEventListener: noop,
    location: { pathname: '/admin', search: '', hash: '', href: 'http://localhost/admin', origin: 'http://localhost' },
    history: { replaceState: noop, pushState: noop, length: 1 },
    navigator: { clipboard: { writeText: async () => {} } },
    localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
    sessionStorage: { getItem: () => null, setItem: noop, removeItem: noop },
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: noop,
    setTimeout: () => 0,
    clearTimeout: noop,
    setInterval: () => 0,
    clearInterval: noop,
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    IntersectionObserver: class { observe() {} disconnect() {} },
    CSS: { escape: (s) => String(s) },
    URL,
    URLSearchParams,
    Date,
    Math,
    JSON,
    Map,
    Set,
    WeakMap,
    WeakSet,
    Promise,
    Error,
    RegExp,
    Array,
    Object,
    String,
    Number,
    Boolean,
    console,
    fetch: async () => ({ ok: true, json: async () => ({}), text: async () => '' }),
  };
  ctx.window = ctx;
  ctx.globalThis = ctx;
  const vmCtx = vm.createContext(ctx);
  vm.runInContext(readPublic('book-ref.js'), vmCtx);
  vm.runInContext(readPublic('app.min.js'), vmCtx);
  vm.runInContext(readPublic('admin.min.js'), vmCtx);

  assert.equal(typeof vmCtx.escapeHtml, 'function');
  assert.equal(typeof vmCtx.initSetupWizard, 'function');
  assert.equal(typeof vmCtx.initAdminHelp, 'function');
  assert.equal(typeof vmCtx.attachUiAppearanceUpload, 'function');
});

test('CSS containment safety: content-visibility: auto ONLY on popover-free .table-row lists, NEVER on .card / .library-shelf / .author-flibusta-book', () => {
  const stylesCss = readPublic('styles.css');
  const adminCss = readPublic('admin.css');
  const allCss = `${stylesCss}\n${adminCss}`;

  // Every occurrence of content-visibility must belong to a .table-row rule
  const ruleRe = /([^{}]+)\{([^{}]*content-visibility\s*:\s*auto[^{}]*)\}/g;
  const matches = [...allCss.matchAll(ruleRe)];
  assert.ok(matches.length >= 2, 'expected content-visibility: auto on popover-free .table-row rules');

  for (const [, selector, body] of matches) {
    assert.match(selector, /\.table-row\b/, `content-visibility: auto must only target .table-row, found: ${selector.trim()}`);
    assert.doesNotMatch(selector, /\.(?:card|library-shelf|author-flibusta-book)\b/, `forbidden selector: ${selector.trim()}`);
    assert.match(body, /contain-intrinsic-size\s*:\s*auto\s+72px/, `expected contain-intrinsic-size: auto 72px on ${selector.trim()}`);
  }
});

test('@property --spot preserves inherits: true for pseudo-element pointer spotlights', () => {
  const stylesCss = readPublic('styles.css');
  const block = extractCssBlock(stylesCss, '@property\\s+--spot');
  assert.ok(block, '@property --spot must exist in public/styles.css');
  assert.match(block, /inherits\s*:\s*true\s*;/, '@property --spot MUST keep inherits: true');
});

test('body:has(...) rules are replaced by SSR body classes in layout.js', () => {
  const stylesCss = readPublic('styles.css');
  const adminCss = readPublic('admin.css');
  assert.doesNotMatch(stylesCss, /body:has\(/, 'styles.css must not contain body:has(...)');
  assert.doesNotMatch(adminCss, /body:has\(/, 'admin.css must not contain body:has(...)');

  assert.match(stylesCss, /body\.has-shell\s*\{/);
  assert.match(stylesCss, /body\.has-bottom-nav\s+\.batch-fab/);
  assert.match(stylesCss, /body\.has-bottom-nav\s+\.shell/);
  assert.match(stylesCss, /body\.has-compact-header\s+\.site-header-banner/);

  const homeHtml = pageShell({ title: 'Home', content: '<section class="home"></section>', user: null, stats: {} });
  assert.match(homeHtml, /<body class="has-shell has-bottom-nav"/);

  const catalogHtml = pageShell({ title: 'Catalog', content: '<div class="catalog-page-intro"></div>', user: null, stats: {} });
  assert.match(catalogHtml, /<body class="has-shell has-bottom-nav has-compact-header"/);

  const bookHtml = pageShell({ title: 'Book', content: '<div class="book-detail-shell"></div>', user: null, stats: {} });
  assert.match(bookHtml, /<body class="has-shell has-bottom-nav has-compact-header"/);

  const adminHtml = pageShell({ title: 'Admin', content: '<div class="admin-card"></div>', user: { username: 'a', role: 'admin' }, stats: {}, mode: 'admin' });
  assert.match(adminHtml, /<body class="has-shell"/);
  assert.ok(!adminHtml.includes('has-bottom-nav'), 'admin pages omit bottom-nav class');

  const loginHtml = renderLoginScreen({ title: 'Login', subtitle: 'Sub', action: '/login' });
  assert.ok(!loginHtml.includes('has-shell'), 'login page has no .shell');
  assert.ok(!loginHtml.includes('has-bottom-nav'), 'login page has no .bottom-nav');
});

test('.magic-manuscript is bounded with contain: strict and no .main-wrap ResizeObserver churn', () => {
  const stylesCss = readPublic('styles.css');
  const block = extractCssBlock(stylesCss, '^\\.magic-manuscript');
  assert.ok(block, '.magic-manuscript rule must exist');
  assert.match(block, /contain\s*:\s*strict\s*;/);
  assert.match(block, /height\s*:\s*min\([^)]*100vh[^)]*\)/);
  assert.doesNotMatch(block, /inset\s*:\s*0\s+0\s+4%\s+0/);

  const coreJs = fs.readFileSync(path.join(ROOT, 'src', 'client', '01-core-and-hero.js'), 'utf8');
  const mountStart = coreJs.indexOf('function mountManuscriptWash(');
  const mountEnd = coreJs.indexOf('function initHomeWelcomeReveal(', mountStart);
  assert.ok(mountStart > 0 && mountEnd > mountStart);
  const mountBody = coreJs.slice(mountStart, mountEnd);
  assert.doesNotMatch(mountBody, /ResizeObserver/, 'mountManuscriptWash must not attach ResizeObserver to .main-wrap');

  const fillStart = coreJs.indexOf('function fillManuscript(');
  const fillEnd = coreJs.indexOf('function decodeCssManuscript(', fillStart);
  const fillBody = coreJs.slice(fillStart, fillEnd);
  assert.doesNotMatch(fillBody, /Math\.min\(80\b/, 'fillManuscript must not repeat 80 copies');
  assert.match(fillBody, /Math\.min\(16\b/, 'fillManuscript caps copies to bounded viewport area');
});

test('viewport-sized .main-wrap::after backdrop and scaled half-res cover wash blur', () => {
  const stylesCss = readPublic('styles.css');

  const veilBlock = extractCssBlock(stylesCss, 'html\\[data-ui-bg="1"\\]\\s+\\.main-wrap::after');
  assert.ok(veilBlock, 'html[data-ui-bg="1"] .main-wrap::after rule must exist');
  assert.match(veilBlock, /position\s*:\s*fixed\s*;/);
  assert.match(veilBlock, /var\(--sidenav-w\)/);

  const detailWash = extractCssBlock(stylesCss, '^\\.book-detail-shell::before');
  assert.ok(detailWash, '.book-detail-shell::before rule must exist');
  assert.match(detailWash, /filter\s*:\s*blur\(32px\)\s+saturate\(1\.6\)/);
  assert.match(detailWash, /transform\s*:\s*scale\(2\)/);
  assert.doesNotMatch(detailWash, /blur\(64px\)/);

  const heroWash = extractCssBlock(stylesCss, '^\\.hero-cover-wash');
  assert.ok(heroWash, '.hero-cover-wash rule must exist');
  assert.match(heroWash, /filter\s*:\s*blur\(32px\)\s+saturate\(1\.6\)/);
  assert.match(heroWash, /transform\s*:\s*scale\(2\)/);
  assert.doesNotMatch(heroWash, /blur\(64px\)/);
});

function parseCssRules(css) {
  const s = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [];
  let i = 0;
  let order = 0;
  function splitSelectors(header) {
    const out = [];
    let depth = 0;
    let cur = '';
    for (let k = 0; k < header.length; k++) {
      const ch = header[k];
      if (ch === '(' || ch === '[') depth++;
      else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
      if (ch === ',' && depth === 0) {
        if (cur.trim()) out.push(cur.trim().replace(/\s+/g, ' '));
        cur = '';
      } else {
        cur += ch;
      }
    }
    if (cur.trim()) out.push(cur.trim().replace(/\s+/g, ' '));
    return out;
  }
  function walk(media) {
    while (i < s.length) {
      while (i < s.length && /\s/.test(s[i])) i++;
      if (i >= s.length || s[i] === '}') {
        i++;
        return;
      }
      const start = i;
      while (i < s.length && s[i] !== '{' && s[i] !== '}' && s[i] !== ';') i++;
      if (i >= s.length) break;
      if (s[i] === ';') {
        i++;
        continue;
      }
      if (s[i] === '}') {
        i++;
        return;
      }
      const header = s.slice(start, i).trim();
      i++;
      if (header.startsWith('@media') || header.startsWith('@supports') || header.startsWith('@layer')) {
        walk(media ? `${media} && ${header}` : header);
      } else if (header.startsWith('@')) {
        let depth = 1;
        while (i < s.length && depth > 0) {
          if (s[i] === '{') depth++;
          else if (s[i] === '}') depth--;
          i++;
        }
      } else {
        const bodyStart = i;
        let depth = 1;
        while (i < s.length && depth > 0) {
          if (s[i] === '{') depth++;
          else if (s[i] === '}') depth--;
          i++;
        }
        const body = s.slice(bodyStart, i - 1).trim();
        for (const selector of splitSelectors(header)) {
          rules.push({ order: order++, media: media || 'base', selector, body });
        }
      }
    }
  }
  walk('');
  return rules;
}

test('admin responsive CSS in styles.css is never shadowed by equal-specificity base rules in admin.css', () => {
  const stylesRules = parseCssRules(readPublic('styles.css'));
  const adminRules = parseCssRules(readPublic('admin.css'));

  const adminBaseSelectors = new Set(
    adminRules.filter((r) => r.media === 'base').map((r) => r.selector),
  );

  // 1. Because layout.js loads admin.min.css AFTER styles.min.css, any @media rule in
  //    styles.css whose selector also appears as a base rule in admin.css is shadowed.
  const shadowed = stylesRules
    .filter((r) => r.media !== 'base' && adminBaseSelectors.has(r.selector))
    .map((r) => `${r.media} :: ${r.selector}`);
  assert.deepEqual(
    shadowed,
    [],
    `Found @media rules in public/styles.css shadowed by base rules in public/admin.css:\n${shadowed.join('\n')}`,
  );

  // 2. Shared user+admin utilities (.admin-checkbox-label, .admin-inline-form) must
  //    keep their base rules only in styles.css, never duplicated in admin.css.
  for (const sharedSel of ['.admin-checkbox-label', 'label.admin-checkbox-label', '.admin-inline-form']) {
    assert.ok(
      stylesRules.some((r) => r.media === 'base' && r.selector === sharedSel),
      `expected shared base rule ${sharedSel} in public/styles.css`,
    );
    assert.ok(
      !adminBaseSelectors.has(sharedSel),
      `shared selector ${sharedSel} must not be duplicated as a base rule in public/admin.css`,
    );
  }

  // 3. Moved admin responsive rules must live in public/admin.css AFTER their base rules
  //    and in exact breakpoint order (<= 768px before <= 480px).
  const expectedMediaAfterBase = [
    ['.admin-card', '@media (max-width: 768px)', '@media (max-width: 480px)'],
    ['.admin-card-collapsible > summary', '@media (max-width: 768px)', '@media (max-width: 480px)'],
    ['.admin-card-collapsible-body', '@media (max-width: 768px)', '@media (max-width: 480px)'],
    ['.admin-status-bar', '@media (max-width: 768px)', '@media (max-width: 480px)'],
    ['.admin-status-bar .admin-chip', '@media (max-width: 768px)', '@media (max-width: 480px)'],
    ['.admin-user-row-summary', '@media (max-width: 768px)', '@media (max-width: 480px)'],
    ['.admin-card-title', null, '@media (max-width: 480px)'],
    ['.admin-card-subtitle', null, '@media (max-width: 480px)'],
    ['.admin-divider', null, '@media (max-width: 480px)'],
    ['.admin-section-label', null, '@media (max-width: 480px)'],
    ['.acg-table', '@media (max-width: 768px)', null],
  ];

  for (const [selector, tabletMedia, phoneMedia] of expectedMediaAfterBase) {
    const baseOrders = adminRules
      .filter((r) => r.media === 'base' && r.selector === selector)
      .map((r) => r.order);
    assert.ok(baseOrders.length > 0, `expected base rule for ${selector} in public/admin.css`);
    const lastBase = Math.max(...baseOrders);

    let tabletOrder = null;
    if (tabletMedia) {
      const matches = adminRules
        .filter((r) => r.media === tabletMedia && r.selector === selector)
        .map((r) => r.order);
      assert.ok(matches.length > 0, `expected ${tabletMedia} rule for ${selector} in public/admin.css`);
      tabletOrder = Math.max(...matches);
      assert.ok(tabletOrder > lastBase, `${selector} ${tabletMedia} must follow its base rule in public/admin.css`);
    }
    if (phoneMedia) {
      const matches = adminRules
        .filter((r) => r.media === phoneMedia && r.selector === selector)
        .map((r) => r.order);
      assert.ok(matches.length > 0, `expected ${phoneMedia} rule for ${selector} in public/admin.css`);
      const phoneOrder = Math.max(...matches);
      assert.ok(phoneOrder > lastBase, `${selector} ${phoneMedia} must follow its base rule in public/admin.css`);
      if (tabletOrder !== null) {
        assert.ok(phoneOrder > tabletOrder, `${selector} ${phoneMedia} must follow ${tabletMedia} in public/admin.css`);
      }
    }
  }
});
