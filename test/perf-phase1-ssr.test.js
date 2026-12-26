import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { initDb, setSetting, setUserDownloadFormat, createUser, getUserByUsername } from '../src/db.js';
import {
  getUiCustomization,
  getThemeCssVars,
  coverFallbackToCssVars,
  bundledHeaderSrcset,
  saveUiSettings,
  invalidateUiCustomizationCache,
  saveUiAsset,
  removeUiAsset,
} from '../src/services/ui-customization.js';
import {
  createThemeSet,
  deleteThemeSet,
  runWithBaseAppearance,
  runWithThemeEdit,
  runWithThemeSetPreview,
  setManualThemeLook,
  updateThemeSetSettings,
} from '../src/services/theme-sets.js';
import {
  pageShell,
  renderCover,
  renderCoverFallbackImage,
  renderBookGrid,
  renderDownloadMenu,
  clearCardHtmlCache,
  getPackageVersion,
  STATIC_ASSET_VERSION,
  DECOR_ASSET_FILE,
} from '../src/templates/shared.js';
import { renderBook, renderCatalog, renderFacetBooks, renderHome } from '../src/templates/library.js';
import { config } from '../src/config.js';

initDb();

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function ensureUser(username) {
  if (!getUserByUsername(username)) {
    createUser({ username, password: 'SecretPassword123!' });
  }
  return { username, role: 'user' };
}

test('getUiCustomization caches by active theme context, invalidates, and bypasses edit/base contexts', () => {
  invalidateUiCustomizationCache();
  saveUiSettings({ decor: '', book3d: true });

  const first = getUiCustomization();
  const second = getUiCustomization();
  assert.equal(first, second, 'repeated calls in the same context reuse the cached object');

  // Admin-only properties are lazy getters, not eagerly evaluated on user pages
  const presetDesc = Object.getOwnPropertyDescriptor(first, 'activePreset');
  const darkContrastDesc = Object.getOwnPropertyDescriptor(first, 'contrastDark');
  const lightContrastDesc = Object.getOwnPropertyDescriptor(first, 'contrastLight');
  assert.equal(typeof presetDesc?.get, 'function', 'activePreset must be a lazy getter');
  assert.equal(typeof darkContrastDesc?.get, 'function', 'contrastDark must be a lazy getter');
  assert.equal(typeof lightContrastDesc?.get, 'function', 'contrastLight must be a lazy getter');
  assert.ok(typeof first.activePreset === 'string' || first.activePreset === null);
  assert.equal(typeof first.contrastDark.text, 'number');
  assert.equal(typeof first.contrastLight.text, 'number');

  // Cache invalidation picks up direct setting mutations
  setSetting('ui_book_3d', '0');
  assert.equal(getUiCustomization().book3d, true, 'cached value stays until invalidated');
  invalidateUiCustomizationCache();
  const afterInvalidation = getUiCustomization();
  assert.notEqual(afterInvalidation, first);
  assert.equal(afterInvalidation.book3d, false);

  // Base-appearance context bypasses cache
  const base1 = runWithBaseAppearance(() => getUiCustomization());
  const base2 = runWithBaseAppearance(() => getUiCustomization());
  assert.notEqual(base1, base2, 'base appearance context must bypass cache');

  // Preview and theme-edit contexts stay isolated
  const theme = createThemeSet({ name: 'PerfCacheTheme' });
  try {
    updateThemeSetSettings(theme.id, { ui_decor: 'snow' });
    const updatedTheme = { ...theme, settings: { ...theme.settings, ui_decor: 'snow' }, updatedAt: '2026-12-25T00:00:00Z' };
    const previewUi1 = runWithThemeSetPreview(updatedTheme, () => getUiCustomization());
    const previewUi2 = runWithThemeSetPreview(updatedTheme, () => getUiCustomization());
    assert.equal(previewUi1, previewUi2, 'preview context caches by preview set id');
    assert.equal(previewUi1.decor, 'snow');
    assert.equal(getUiCustomization().decor, '', 'main context is unaffected by preview');

    const edit1 = runWithThemeEdit(updatedTheme, () => getUiCustomization());
    const edit2 = runWithThemeEdit(updatedTheme, () => getUiCustomization());
    assert.notEqual(edit1, edit2, 'theme-edit context must bypass cache');

    // Scheduled / manual theme rollover switches cache key immediately
    setManualThemeLook(theme.id);
    assert.equal(getUiCustomization().decor, 'snow');
    setManualThemeLook('');
    assert.equal(getUiCustomization().decor, '');
  } finally {
    setManualThemeLook('');
    deleteThemeSet(theme.id);
    setSetting('ui_book_3d', '');
    invalidateUiCustomizationCache();
  }
});

test('getThemeCssVars and bundledHeaderSrcset are cached/memoized', () => {
  invalidateUiCustomizationCache();
  const vars1 = getThemeCssVars();
  const vars2 = getThemeCssVars();
  assert.deepEqual(vars1, vars2);
  assert.notEqual(vars1, vars2, 'returns a defensive copy so callers cannot mutate cached array');

  const srcset1 = bundledHeaderSrcset();
  const srcset2 = bundledHeaderSrcset();
  assert.equal(srcset1, srcset2);
});

test('covers emit data-img-loaded-class="is-loaded", eager first row, and boot script marks cached images', () => {
  const sampleBooks = Array.from({ length: 8 }, (_, i) => ({
    id: `lcp-book-${i + 1}`,
    title: `Book ${i + 1}`,
    authors: 'Author Test',
    ext: 'fb2',
    lang: 'ru',
    coverColor: '#223344',
  }));

  // renderCover default vs eager/fetchPriority
  const lazyCover = renderCover(sampleBooks[0]);
  assert.match(lazyCover, /class="cover-image"[^>]*loading="lazy"[^>]*data-img-loaded-class="is-loaded"/);
  const eagerCover = renderCover(sampleBooks[0], { eager: true, fetchPriority: 'high' });
  assert.match(eagerCover, /class="cover-image"[^>]*loading="eager"[^>]*fetchpriority="high"[^>]*data-img-loaded-class="is-loaded"/);

  // Book detail hero & series facet hero
  const bookHtml = renderBook({
    book: sampleBooks[0],
    details: {},
    user: null,
    stats: {},
    indexStatus: {},
  });
  assert.match(bookHtml, /class="cover-image"[^>]*loading="eager"[^>]*fetchpriority="high"[^>]*data-img-loaded-class="is-loaded"/);

  const seriesHtml = renderFacetBooks({
    title: 'Series Hero',
    items: sampleBooks,
    total: sampleBooks.length,
    page: 1,
    pageSize: 24,
    user: null,
    stats: {},
    facetPath: '/facet/series/test',
    indexStatus: {},
    sort: 'series',
    breadcrumbs: [{ label: 'Home', href: '/' }],
    facet: 'series',
    facetValue: 'test',
  });
  assert.match(seriesHtml, /series-facet-hero[\s\S]*?class="cover-image"[^>]*loading="eager"[^>]*fetchpriority="high"[^>]*data-img-loaded-class="is-loaded"/);

  // Catalog grid: first 2 have eager+high, 3..6 eager, 7..8 lazy
  clearCardHtmlCache();
  const catalogHtml = renderCatalog({
    items: sampleBooks,
    total: sampleBooks.length,
    page: 1,
    pageSize: 24,
    query: '',
    field: 'books',
    sort: 'title',
    user: null,
    stats: {},
    indexStatus: {},
  });
  const coverImgs = [...catalogHtml.matchAll(/<img class="cover-image"[^>]*>/g)].map((m) => m[0]);
  assert.equal(coverImgs.length, 8);
  for (let i = 0; i < 8; i += 1) {
    assert.ok(coverImgs[i].includes('data-img-loaded-class="is-loaded"'), `card ${i} has data-img-loaded-class`);
    if (i < 2) {
      assert.ok(coverImgs[i].includes('loading="eager"'), `card ${i} is eager`);
      assert.ok(coverImgs[i].includes('fetchpriority="high"'), `card ${i} has fetchpriority=high`);
    } else if (i < 6) {
      assert.ok(coverImgs[i].includes('loading="eager"'), `card ${i} is eager`);
      assert.ok(!coverImgs[i].includes('fetchpriority="high"'), `card ${i} omits fetchpriority=high`);
    } else {
      assert.ok(coverImgs[i].includes('loading="lazy"'), `card ${i} is lazy`);
    }
  }

  // Site header banner gets eager + fetchpriority="high"
  assert.match(catalogHtml, /site-header-banner[\s\S]*?<img[^>]*loading="eager"[^>]*fetchpriority="high"/);

  // Inline boot script immediately marks already-complete cached images on DOMContentLoaded
  const shellHtml = pageShell({ title: 'Boot', content: '<p>x</p>', user: null, stats: {} });
  const bootMatch = [...shellHtml.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)]
    .find(([, src]) => src.includes('data-img-loaded-class'));
  assert.ok(bootMatch, 'inline boot script must be present');

  const listeners = new Map();
  const completeImg = {
    complete: true,
    naturalWidth: 200,
    dataset: { imgLoadedClass: 'is-loaded' },
    added: [],
    classList: { add(c) { completeImg.added.push(c); } },
  };
  const brokenImg = {
    complete: true,
    naturalWidth: 0,
    dataset: { imgLoadedClass: 'is-loaded' },
    added: [],
    classList: { add(c) { brokenImg.added.push(c); } },
  };
  const fakeDoc = {
    readyState: 'loading',
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    querySelectorAll(sel) {
      return sel === 'img[data-img-loaded-class]' ? [completeImg, brokenImg] : [];
    },
  };
  vm.runInNewContext(bootMatch[1], { document: fakeDoc, window: { history: { length: 1 }, location: { href: '/' } } });
  for (const fn of listeners.get('DOMContentLoaded') || []) fn();
  assert.deepEqual(completeImg.added, ['is-loaded'], 'complete image with naturalWidth > 0 is marked loaded');
  assert.deepEqual(brokenImg.added, [], 'broken image with naturalWidth === 0 is not marked loaded');
});

test('cover fallback uses CSS custom properties instead of dual eager <img> tags', async () => {
  invalidateUiCustomizationCache();
  assert.equal(renderCoverFallbackImage(), '');

  const book = { id: 'fb-1', title: 'Fallback Book', authors: 'Author', ext: 'fb2', lang: 'ru', coverColor: '#112233' };
  const coverHtml = renderCover(book);
  assert.ok(coverHtml.includes('class="cover-fallback"'));
  assert.ok(!coverHtml.includes('cover-fallback-image'), 'no fallback <img> tags emitted in SSR cover');

  const homeHtml = renderHome({ user: null, stats: {}, indexStatus: {}, sections: { newest: [book] } });
  assert.ok(!homeHtml.includes('cover-fallback-image'), 'home SSR emits zero cover-fallback-image <img> tags');
  assert.match(homeHtml, /--cover-fallback-img-dark:url\("\/book-fallback\.png\?v=[0-9a-f]{8}"\)/);
  assert.match(homeHtml, /--cover-fallback-img-light:url\("\/book-fallback-light\.png\?v=[0-9a-f]{8}"\)/);

  // Built CSS wires .cover-fallback::before to both variables
  const css = fs.readFileSync(path.join(config.publicDir, 'styles.css'), 'utf8');
  assert.match(css, /\.cover-fallback::before\s*\{[^}]*--cover-fallback-img-dark/);
  assert.match(css, /html\[data-theme="light"\]\s+\.cover-fallback::before\s*\{[^}]*--cover-fallback-img-light/);

  // Custom uploaded fallback applies to both dark & light vars
  await saveUiAsset('cover', TINY_PNG);
  try {
    const vars = coverFallbackToCssVars(getUiCustomization());
    const darkVar = vars.find((v) => v.startsWith('--cover-fallback-img-dark:'));
    const lightVar = vars.find((v) => v.startsWith('--cover-fallback-img-light:'));
    assert.match(darkVar, /^--cover-fallback-img-dark:url\("\/custom\/ui\/cover\?v=\d+&s=main"\)$/);
    assert.equal(lightVar.replace('--cover-fallback-img-light:', ''), darkVar.replace('--cover-fallback-img-dark:', ''));
  } finally {
    removeUiAsset('cover');
  }
});

test('_cardHtmlCache varies by user preferred download format and getPackageVersion is cached', () => {
  clearCardHtmlCache();
  const userFb2 = ensureUser('perf_pref_fb2');
  const userEpub = ensureUser('perf_pref_epub');
  setUserDownloadFormat(userFb2.username, 'fb2');
  setUserDownloadFormat(userEpub.username, 'epub2');

  const book = { id: 'pref-1', title: 'Format Book', authors: 'Author', ext: 'fb2', lang: 'ru', coverColor: '#112233' };
  const fb2Grid = renderBookGrid([book], { user: userFb2 });
  const epubGrid = renderBookGrid([book], { user: userEpub });

  // FB2 book offers at least fb2 + fb2zip (or epub2 when converter enabled); verify cache keys don't collide
  // and preferred format matches user preference when available in menu.
  assert.match(fb2Grid, /format=fb2/);
  setUserDownloadFormat(userFb2.username, 'fb2zip');
  const fb2ZipGrid = renderBookGrid([book], { user: userFb2 });
  assert.match(fb2ZipGrid, /download-split-main" href="[^"]*format=fb2zip"/, 'fb2zip preference produces split button for fb2zip');
  assert.match(fb2Grid, /download-split-main" href="[^"]*format=fb2"/, 'fb2 preference produced split button for fb2');
  assert.notEqual(fb2Grid, fb2ZipGrid, '_cardHtmlCache must not serve stale preferred download format');

  // Direct renderDownloadMenu honors explicit preferredFormat override
  const direct = renderDownloadMenu(book, { compact: true, user: userEpub, preferredFormat: 'fb2zip' });
  assert.match(direct, /download-split-main" href="[^"]*format=fb2zip"/);

  // getPackageVersion matches package.json and stays stable
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(getPackageVersion(), String(pkg.version));
  assert.equal(getPackageVersion(), String(pkg.version));
});

test('webfont CSS links are versioned with ?v=STATIC_ASSET_VERSION and decor script is conditional & minified', () => {
  invalidateUiCustomizationCache();
  saveUiSettings({ decor: '' });

  // User page without decor omits decor script, versions /fonts/*.css
  const userHtml = pageShell({ title: 'User', content: '<p>hi</p>', user: { username: 'u', role: 'user' }, stats: {} });
  const fontLinks = [...userHtml.matchAll(/<link href="(\/fonts\/[^"]+)" rel="stylesheet">/g)].map((m) => m[1]);
  assert.ok(fontLinks.length > 0, 'at least one webfont CSS link should be emitted');
  for (const href of fontLinks) {
    assert.ok(href.endsWith(`?v=${STATIC_ASSET_VERSION}`), `font CSS link must carry ?v=${STATIC_ASSET_VERSION}: ${href}`);
  }
  assert.ok(!/\/decor(?:\.min)?\.js/.test(userHtml), 'decor script must be omitted on user pages when ui.decor is empty');

  // Admin page always loads decor script (for live preview)
  const adminHtml = pageShell({ title: 'Admin', content: '<p>hi</p>', user: { username: 'a', role: 'admin' }, stats: {}, mode: 'admin' });
  assert.ok(adminHtml.includes(`src="/${DECOR_ASSET_FILE}?v=${STATIC_ASSET_VERSION}"`), 'admin page includes decor script');

  // User page WITH decor loads decor script
  saveUiSettings({ decor: 'snow' });
  const snowHtml = pageShell({ title: 'Snow', content: '<p>hi</p>', user: { username: 'u', role: 'user' }, stats: {} });
  assert.ok(snowHtml.includes(`src="/${DECOR_ASSET_FILE}?v=${STATIC_ASSET_VERSION}"`), 'user page with active decor includes decor script');
  saveUiSettings({ decor: '' });

  // Built decor.min.js exists and is smaller than decor.js; LEAF_SHAPES is lazy
  const rawDecor = fs.readFileSync(path.join(config.publicDir, 'decor.js'), 'utf8');
  const minDecor = fs.readFileSync(path.join(config.publicDir, 'decor.min.js'), 'utf8');
  assert.ok(minDecor.length > 0 && minDecor.length < rawDecor.length, 'decor.min.js must exist and be smaller than decor.js');
  assert.doesNotMatch(rawDecor, /const LEAF_SHAPES\s*=/, 'LEAF_SHAPES must be lazily computed, not eagerly at module boot');
});

test('service worker precaches only prod bundles and throttles cover trimCache', async () => {
  const swSource = fs.readFileSync(path.join(config.publicDir, 'sw.js'), 'utf8');
  const block = swSource.slice(
    swSource.indexOf('const STATIC_ASSETS = ['),
    swSource.indexOf('];', swSource.indexOf('const STATIC_ASSETS = [')),
  );
  const precached = [...block.matchAll(/'(\/[^']+)'/g)].map((m) => m[1]);

  for (const ext of ['css', 'js']) {
    assert.ok(precached.includes('/reader.min.' + ext));
    assert.ok(!precached.includes('/reader.' + ext));
  }
  // Prod minified bundles precached; no raw+min duplication and no double locale download
  assert.ok(precached.includes('/styles.min.css'));
  assert.ok(precached.includes('/app.min.js'));
  assert.ok(!precached.includes('/styles.css'), 'raw styles.css should not be precached alongside styles.min.css');
  assert.ok(!precached.includes('/app.js'), 'raw app.js should not be precached alongside app.min.js');
  assert.ok(!precached.includes('/i18n/ru.js'), 'i18n bundles should cache at runtime, not precache both locales');
  assert.ok(!precached.includes('/i18n/en.js'), 'i18n bundles should cache at runtime, not precache both locales');
  assert.ok(!precached.includes('/decor.js'), 'decor.js should not be precached on install');

  // Verify trimCache throttling in VM
  let keysCalls = 0;
  const stores = new Map();
  const getStore = (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    return stores.get(name);
  };
  const caches = {
    async open(name) {
      return {
        async put(req, res) {
          getStore(name).set(req.url, { body: await res.clone().text(), status: res.status });
        },
        async keys() {
          keysCalls += 1;
          return [...getStore(name).keys()].map((u) => new Request(u));
        },
        async delete(req) { return getStore(name).delete(req.url || String(req)); },
      };
    },
    async keys() { return [...stores.keys()]; },
    async delete(name) { return stores.delete(name); },
    async match() { return undefined; },
  };
  const handlers = {};
  const self = {
    location: { origin: 'https://example.test' },
    clients: { claim: async () => {} },
    skipWaiting: async () => {},
    addEventListener(type, fn) { handlers[type] = fn; },
  };
  const context = vm.createContext({
    self,
    caches,
    Response,
    Request,
    URL,
    console,
    Date,
    fetch: async () => new Response('IMG', { status: 200, headers: { 'content-type': 'image/webp' } }),
  });
  vm.runInContext(swSource, context);

  async function fetchCover(i) {
    const wait = [];
    const event = {
      request: new Request(`https://example.test/api/books/b${i}/cover-thumb`),
      responsePromise: null,
      respondWith(p) { this.responsePromise = p; },
      waitUntil(p) { wait.push(p); },
    };
    handlers.fetch(event);
    await event.responsePromise;
    await Promise.all(wait);
  }

  for (let i = 0; i < 10; i += 1) await fetchCover(i);
  assert.equal(keysCalls, 1, 'first write after startup checks the persistent cache once');

  for (let i = 10; i < 26; i += 1) await fetchCover(i);
  assert.equal(keysCalls, 2, 'next scan follows 25 more writes');
});
