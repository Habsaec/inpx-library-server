import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import {
  initDb,
  db,
  setSetting,
  createUser,
  getUserByUsername,
} from '../src/db.js';
import { recordReadingHistory } from '../src/inpx.js';
import { securityHeaders } from '../src/middleware/security-headers.js';
import { registerLibraryRoutes } from '../src/routes/library.js';
import { clearPageDataCache } from '../src/services/cache.js';
import { stopQueryWorker } from '../src/services/query-pool.js';
import { DEFAULT_WARM_STATIC_FILES } from '../src/services/static-precompress.js';
import {
  pageShell,
  STATIC_ASSET_VERSION,
  READER_JS_ASSET_FILE,
  READER_CSS_ASSET_FILE,
  LITE_CSS_ASSET_FILE,
} from '../src/templates/shared.js';
import { renderReader, renderHome } from '../src/templates/library.js';
import { litePageShell } from '../src/templates/lite.js';
import * as templates from '../src/templates.js';
import { config } from '../src/config.js';

initDb();

function startTestServer(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function assertAllInlineScriptsNonced(html, nonce, label) {
  const scriptTags = html.match(/<script\b[^>]*>/gi) || [];
  let inlineCount = 0;
  for (const tag of scriptTags) {
    if (/\bsrc\s*=/i.test(tag)) continue;
    if (/type\s*=\s*["']application\/json["']/i.test(tag)) continue;
    inlineCount += 1;
    assert.ok(
      tag.includes(`nonce="${nonce}"`),
      `${label}: inline script missing matching CSP nonce: ${tag}`,
    );
  }
  assert.ok(inlineCount > 0, `${label}: expected at least one nonced inline script`);
}

function ensureTestUser(username) {
  if (!getUserByUsername(username)) {
    createUser({ username, password: 'SecretPassword123!' });
  }
  return { username, role: 'user' };
}

function seedActiveBook(id, title, authors = 'Тестов Автор') {
  db.prepare(`
    INSERT OR IGNORE INTO sources (id, name, type, path, enabled)
    VALUES (99, 'Perf P2 Source', 'folder', '/tmp/perf-p2', 1)
  `).run();
  db.prepare(`
    INSERT OR REPLACE INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search,
      genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
      ext, date, lang, keywords, lib_rate, source_id
    ) VALUES (?, ?, ?, 'sf', '', '', ?, ?, '', 0, ?, ?, '', '', '', ?, 'a.zip', 12345, ?, 0, 'fb2', '2025-01-01', 'ru', '', 5, 99)
  `).run(id, title, authors, title.toLowerCase(), authors.toLowerCase(), title.toLowerCase(), authors.toLowerCase(), `${id}.fb2`, id);
}

/**
 * Minimal deterministic DOM tree with TreeWalker, Range, compareDocumentPosition,
 * and MutationObserver (including takeRecords) to test view.js `textAnchorFromRange`.
 */
function createMockDocument(spec, { withMutationObserver = true } = {}) {
  let walkCount = 0;
  let observerRecords = [];

  class MockNode {
    constructor(nodeType, nodeName) {
      this.nodeType = nodeType;
      this.nodeName = nodeName;
      this.parentNode = null;
      this.childNodes = [];
      this.ownerDocument = null;
      this.isConnected = true;
    }
    appendChild(child) {
      child.parentNode = this;
      child.ownerDocument = this.ownerDocument;
      this.childNodes.push(child);
      return child;
    }
    contains(target) {
      let cur = target;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    get textContent() {
      if (this.nodeType === 3) return this.nodeValue;
      return this.childNodes.map((c) => c.textContent).join('');
    }
  }

  class MockText extends MockNode {
    constructor(value) {
      super(3, '#text');
      this.nodeValue = String(value);
    }
  }

  class MockElement extends MockNode {
    constructor(tagName) {
      super(1, tagName.toUpperCase());
      this.tagName = tagName.toUpperCase();
    }
  }

  // Assign document-order positions on demand
  function preorderList(root) {
    const list = [];
    const visit = (n) => {
      list.push(n);
      for (const c of n.childNodes) visit(c);
    };
    visit(root);
    return list;
  }

  const doc = {
    nodeType: 9,
    body: null,
    documentElement: null,
    defaultView: {
      NodeFilter: { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 },
    },
    createTreeWalker(root, whatToShow) {
      walkCount += 1;
      const nodes = preorderList(root).filter((n) => (whatToShow === 4 ? n.nodeType === 3 : true));
      let idx = -1;
      return {
        nextNode() {
          idx += 1;
          return idx < nodes.length ? nodes[idx] : null;
        },
      };
    },
    createRange() {
      let endContainer = null;
      let endOffset = 0;
      return {
        selectNodeContents() {},
        setEnd(container, offset) {
          if (container.nodeType === 3) {
            if (offset < 0 || offset > container.nodeValue.length) throw new RangeError('IndexSizeError');
          } else if (offset < 0 || offset > container.childNodes.length) {
            throw new RangeError('IndexSizeError');
          }
          endContainer = container;
          endOffset = offset;
        },
        toString() {
          const out = [];
          let stopped = false;
          const walk = (node) => {
            if (stopped) return;
            if (node === endContainer && node.nodeType === 3) {
              out.push(node.nodeValue.slice(0, endOffset));
              stopped = true;
              return;
            }
            if (node.nodeType === 3) {
              out.push(node.nodeValue);
              return;
            }
            const limit = node === endContainer ? endOffset : node.childNodes.length;
            for (let i = 0; i < limit; i += 1) {
              walk(node.childNodes[i]);
              if (stopped) return;
            }
            if (node === endContainer) stopped = true;
          };
          walk(doc.body);
          return out.join('');
        },
      };
    },
  };

  if (withMutationObserver) {
    doc.defaultView.MutationObserver = class MockMutationObserver {
      constructor(cb) {
        this._cb = cb;
      }
      observe() {}
      disconnect() {}
      takeRecords() {
        const recs = observerRecords;
        observerRecords = [];
        return recs;
      }
    };
  }

  function buildNode(entry) {
    if (typeof entry === 'string') {
      const t = new MockText(entry);
      t.ownerDocument = doc;
      return t;
    }
    const el = new MockElement(entry.tag || 'p');
    el.ownerDocument = doc;
    for (const child of entry.children || []) {
      el.appendChild(buildNode(child));
    }
    return el;
  }

  const body = buildNode({ tag: 'body', children: spec });
  doc.body = body;
  doc.documentElement = body;

  // Wire compareDocumentPosition on all nodes
  function attachCompare(node) {
    node.compareDocumentPosition = function compareDocumentPosition(other) {
      if (this === other) return 0;
      const order = preorderList(doc.body);
      const a = order.indexOf(this);
      const b = order.indexOf(other);
      if (a < 0 || b < 0) return 1; // DISCONNECTED
      let mask = b < a ? 2 /* PRECEDING */ : 4 /* FOLLOWING */;
      if (this.contains(other)) mask |= 16 /* CONTAINED_BY */;
      if (other.contains(this)) mask |= 8 /* CONTAINS */;
      return mask;
    };
    for (const c of node.childNodes) attachCompare(c);
  }
  attachCompare(body);

  return {
    doc,
    body,
    getWalkCount: () => walkCount,
    pushMutationRecord: (rec = { type: 'characterData' }) => observerRecords.push(rec),
    refreshCompare: () => attachCompare(body),
  };
}

function referenceTextAnchorFromRange(doc, range) {
  if (!doc || !range) return null;
  const root = doc.body ?? doc.documentElement;
  if (!root?.contains(range.startContainer)) return null;
  const prefix = doc.createRange();
  prefix.selectNodeContents(root);
  try {
    prefix.setEnd(range.startContainer, range.startOffset);
  } catch {
    return null;
  }
  const text = String(root.textContent ?? '').replace(/\s+/g, ' ').trim();
  const collapsed = prefix.toString().replace(/\s+/g, ' ').replace(/^ /, '');
  const textOffset = Math.max(0, Math.min(text.length, collapsed.length));
  return {
    textOffset,
    textQuote: text.slice(textOffset, textOffset + 96),
    textSectionLength: text.length,
    sectionTextFraction: text.length ? textOffset / text.length : 0,
  };
}

test('reader.js / reader.min.js lazy-load reader-tts.js (no eager static import) and parallelize boot', () => {
  const readerRaw = fs.readFileSync(path.join(config.publicDir, 'reader.js'), 'utf8');
  const readerMin = fs.readFileSync(path.join(config.publicDir, 'reader.min.js'), 'utf8');

  // No static top-level import of reader-tts.js
  assert.doesNotMatch(
    readerRaw,
    /^\s*import\s+[^;]*\/reader-shared\/reader-tts\.js/m,
    'public/reader.js must not statically import /reader-shared/reader-tts.js',
  );
  assert.doesNotMatch(
    readerMin,
    /\bimport\s*\{[^}]*\}\s*from\s*["']\/reader-shared\/reader-tts\.js["']/,
    'public/reader.min.js must not statically import /reader-shared/reader-tts.js',
  );

  // Lazy dynamic import is present and wired to #btn-tts / #rsm-tts / TTS settings
  assert.match(readerRaw, /import\(\s*['"]\/reader-shared\/reader-tts\.js['"]\s*\)/);
  assert.match(readerMin, /import\(["']\/reader-shared\/reader-tts\.js["']\)/);
  assert.match(readerRaw, /ensureReaderTts\(\)/);
  assert.match(readerRaw, /\$\('btn-tts'\)\?\.addEventListener\('click'/);
  assert.match(readerRaw, /b\.id = 'rsm-tts'/);
  assert.match(readerRaw, /if \(name === 'tts'\) void ensureReaderTts\(\)/);

  // Parallel startup: boot kicks off loadBookmarks, loadAnnotations, and loadBook without serial awaits
  const bootSection = readerRaw.slice(readerRaw.lastIndexOf('(async () => {'));
  assert.doesNotMatch(bootSection, /await\s+loadBookmarks\(\)/, 'boot must not serially await loadBookmarks before loadBook');
  assert.doesNotMatch(bootSection, /await\s+loadAnnotations\(\)/, 'boot must not serially await loadAnnotations before loadBook');
  assert.match(bootSection, /const bookmarksPromise\s*=\s*loadBookmarks\(\)/);
  assert.match(bootSection, /const annotationsPromise\s*=\s*loadAnnotations\(\)/);
  assert.match(bootSection, /await loadBook\(\)/);

  // loadBook kicks off fetch(url) and loadSavedPosition() in parallel
  const loadBookSection = readerRaw.slice(
    readerRaw.indexOf('async function loadBook()'),
    readerRaw.indexOf('function onViewportResize()'),
  );
  const fetchPosIdx = loadBookSection.indexOf('const contentFetchPromise = fetch(url');
  const savedPosIdx = loadBookSection.indexOf('const savedPositionPromise = loadSavedPosition()');
  const awaitFetchIdx = loadBookSection.indexOf('const res = await contentFetchPromise');
  assert.ok(fetchPosIdx > 0 && savedPosIdx > 0 && awaitFetchIdx > 0);
  assert.ok(savedPosIdx < awaitFetchIdx, 'loadSavedPosition() must start before awaiting content fetch');
  assert.match(loadBookSection, /const saved = await savedPositionPromise;/);
});

test('foliate/view.js textAnchorFromRange matches reference output, caches per doc, and invalidates on DOM mutation', async () => {
  const prevHtmlElement = globalThis.HTMLElement;
  const prevNodeFilter = globalThis.NodeFilter;
  const prevCustomElements = globalThis.customElements;
  if (typeof globalThis.HTMLElement === 'undefined') {
    globalThis.HTMLElement = class MockHTMLElement {};
  }
  if (typeof globalThis.NodeFilter === 'undefined') {
    globalThis.NodeFilter = { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3 };
  }
  if (typeof globalThis.customElements === 'undefined') {
    globalThis.customElements = { get: () => undefined, define: () => {} };
  }
  let textAnchorFromRange;
  let normalizedSectionText;
  try {
    const mod = await import(`../public/foliate/view.js?t=${Date.now()}`);
    textAnchorFromRange = mod.textAnchorFromRange;
    normalizedSectionText = mod.normalizedSectionText;
  } finally {
    if (prevHtmlElement === undefined) delete globalThis.HTMLElement;
    else globalThis.HTMLElement = prevHtmlElement;
    if (prevNodeFilter === undefined) delete globalThis.NodeFilter;
    else globalThis.NodeFilter = prevNodeFilter;
    if (prevCustomElements === undefined) delete globalThis.customElements;
    else globalThis.customElements = prevCustomElements;
  }

  const mock = createMockDocument([
    { tag: 'p', children: ['  \n\t  Hello   world  '] },
    {
      tag: 'p',
      children: [
        '   second ',
        { tag: 'em', children: ['  italic\tphrase  '] },
        ' end.   ',
      ],
    },
    { tag: 'p', children: ['   '] },
    { tag: 'p', children: ['Последний абзац книги!'] },
  ]);

  assert.equal(
    normalizedSectionText(mock.doc),
    'Hello world second italic phrase end. Последний абзац книги!',
  );
  assert.equal(mock.getWalkCount(), 1, 'initial normalizedSectionText builds index once');

  // Collect every text node and verify 100% parity at every offset with 0 extra TreeWalker scans
  const p0 = mock.body.childNodes[0];
  const p1 = mock.body.childNodes[1];
  const em = p1.childNodes[1];
  const p3 = mock.body.childNodes[3];
  const textNodes = [
    p0.childNodes[0],
    p1.childNodes[0],
    em.childNodes[0],
    p1.childNodes[2],
    mock.body.childNodes[2].childNodes[0],
    p3.childNodes[0],
  ];

  for (const node of textNodes) {
    for (let off = 0; off <= node.nodeValue.length; off += 1) {
      const range = { startContainer: node, startOffset: off };
      assert.deepEqual(
        textAnchorFromRange(mock.doc, range),
        referenceTextAnchorFromRange(mock.doc, range),
        `parity mismatch for text node "${node.nodeValue}" @ ${off}`,
      );
    }
  }

  // Verify Element-container ranges (binary search path)
  const elementRanges = [
    { startContainer: mock.body, startOffset: 0 },
    { startContainer: mock.body, startOffset: 1 },
    { startContainer: mock.body, startOffset: 2 },
    { startContainer: mock.body, startOffset: 3 },
    { startContainer: mock.body, startOffset: 4 },
    { startContainer: p1, startOffset: 0 },
    { startContainer: p1, startOffset: 1 },
    { startContainer: p1, startOffset: 2 },
    { startContainer: p1, startOffset: 3 },
    { startContainer: em, startOffset: 0 },
    { startContainer: em, startOffset: 1 },
  ];
  for (const range of elementRanges) {
    assert.deepEqual(
      textAnchorFromRange(mock.doc, range),
      referenceTextAnchorFromRange(mock.doc, range),
      `parity mismatch for element ${range.startContainer.tagName} @ ${range.startOffset}`,
    );
  }

  // Still only 1 walk total for all ~100 anchor computations!
  assert.equal(mock.getWalkCount(), 1, 'cached textAnchorFromRange must not re-walk the DOM on page turns');

  // Out-of-bounds offset returns null
  assert.equal(textAnchorFromRange(mock.doc, { startContainer: p0.childNodes[0], startOffset: 999 }), null);

  // DOM mutation invalidates cache via MutationObserver.takeRecords()
  p0.childNodes[0].nodeValue = 'Changed intro ';
  mock.pushMutationRecord({ type: 'characterData' });
  const mutatedRange = { startContainer: p3.childNodes[0], startOffset: 5 };
  assert.deepEqual(
    textAnchorFromRange(mock.doc, mutatedRange),
    referenceTextAnchorFromRange(mock.doc, mutatedRange),
    'mutated DOM must recompute exact anchor',
  );
  assert.equal(mock.getWalkCount(), 2, 'mutation invalidates and rebuilds index once');

  // Fallback without MutationObserver detects text-length changes
  const noObsMock = createMockDocument([{ tag: 'p', children: ['Alpha beta'] }], { withMutationObserver: false });
  const t0 = noObsMock.body.childNodes[0].childNodes[0];
  assert.equal(textAnchorFromRange(noObsMock.doc, { startContainer: t0, startOffset: 6 }).textOffset, 6);
  assert.equal(noObsMock.getWalkCount(), 1);
  t0.nodeValue = 'Alpha gamma beta';
  const afterEdit = textAnchorFromRange(noObsMock.doc, { startContainer: t0, startOffset: 12 });
  assert.deepEqual(afterEdit, referenceTextAnchorFromRange(noObsMock.doc, { startContainer: t0, startOffset: 12 }));
  assert.equal(noObsMock.getWalkCount(), 2);

  // Unicode whitespace (NBSP \u00A0, BOM \uFEFF, thin space \u2009) matches JS /\s+/g + .trim()
  const unicodeMock = createMockDocument([
    { tag: 'p', children: ['\uFEFF\u00A0  Привет\u00A0\u2009мир \u00A0'] },
    { tag: 'p', children: ['\u00A0второй\u3000абзац\uFEFF\u00A0'] },
  ]);
  assert.equal(normalizedSectionText(unicodeMock.doc), 'Привет мир второй абзац');
  const uNodes = [
    unicodeMock.body.childNodes[0].childNodes[0],
    unicodeMock.body.childNodes[1].childNodes[0],
  ];
  for (const node of uNodes) {
    for (let off = 0; off <= node.nodeValue.length; off += 1) {
      const range = { startContainer: node, startOffset: off };
      assert.deepEqual(
        textAnchorFromRange(unicodeMock.doc, range),
        referenceTextAnchorFromRange(unicodeMock.doc, range),
        `Unicode whitespace parity mismatch @ ${off}`,
      );
    }
  }
});

test('additive reader.min.js, reader.min.css, lite.min.css are built, gitignored, precompressed, and served with CSP compliance', () => {
  const gitignore = fs.readFileSync(path.join(config.publicDir, '..', '.gitignore'), 'utf8');
  for (const rel of ['public/reader.min.js', 'public/reader.min.css', 'public/lite.min.css']) {
    assert.ok(gitignore.includes(rel), `.gitignore must include ${rel}`);
  }

  for (const name of ['reader.min.js', 'reader.min.css', 'lite.min.css']) {
    assert.ok(DEFAULT_WARM_STATIC_FILES.includes(name), `DEFAULT_WARM_STATIC_FILES must include ${name}`);
    const minPath = path.join(config.publicDir, name);
    const srcPath = path.join(config.publicDir, name.replace('.min.', '.'));
    assert.ok(fs.existsSync(minPath), `${name} must exist after build`);
    const minLen = fs.statSync(minPath).size;
    const srcLen = fs.statSync(srcPath).size;
    assert.ok(minLen > 0 && minLen < srcLen, `${name} (${minLen}B) must be smaller than source (${srcLen}B)`);
  }

  // Production defaults select fresh minified assets
  assert.equal(READER_JS_ASSET_FILE, 'reader.min.js');
  assert.equal(READER_CSS_ASSET_FILE, 'reader.min.css');
  assert.equal(LITE_CSS_ASSET_FILE, 'lite.min.css');

  const readerHtml = renderReader({
    book: { id: 'b-min', title: 'Min Book', authors: 'Author', ext: 'fb2' },
    details: { title: 'Min Book' },
    user: { username: 'alice', role: 'user' },
    csrfToken: 'tok',
  });
  assert.ok(readerHtml.includes(`href="/${READER_CSS_ASSET_FILE}?v=${STATIC_ASSET_VERSION}"`));
  assert.ok(readerHtml.includes(`src="/${READER_JS_ASSET_FILE}?v=${STATIC_ASSET_VERSION}"`));

  const liteHtml = litePageShell({
    title: 'Lite',
    content: '<p>Body</p>',
    backHref: '/lite/',
  });
  assert.ok(liteHtml.includes(`href="/${LITE_CSS_ASSET_FILE}?v=${STATIC_ASSET_VERSION}"`));
});

test('Home / SSR renders primary continue-reading hero for logged-in user and paints anonymous welcome hero immediately', async (t) => {
  setSetting('allow_anonymous_browse', '1');
  clearPageDataCache();

  const user = ensureTestUser('perf_p2_hero_user');
  seedActiveBook("perf-p2-O'Henry(1)", 'Первая книга героя', 'Иванов Иван');
  seedActiveBook('perf-p2-book-2', 'Вторая книга героя', 'Петров Пётр');
  recordReadingHistory(user.username, 'perf-p2-book-2');
  recordReadingHistory(user.username, "perf-p2-O'Henry(1)");
  db.prepare(`UPDATE reading_history SET last_opened_at = '2026-01-01 10:00:00' WHERE username = ? AND book_id = ?`)
    .run(user.username, 'perf-p2-book-2');
  db.prepare(`UPDATE reading_history SET last_opened_at = '2026-01-02 10:00:00' WHERE username = ? AND book_id = ?`)
    .run(user.username, "perf-p2-O'Henry(1)");
  db.prepare(`
    INSERT OR REPLACE INTO reading_positions (username, book_id, position, progress, fraction)
    VALUES (?, ?, ?, ?, ?)
  `).run(user.username, "perf-p2-O'Henry(1)", 'epubcfi(/6/2)', 42, 0.42);

  const app = express();
  app.use(securityHeaders);
  app.use((req, _res, next) => {
    if (req.headers['x-test-user'] === user.username) {
      req.user = user;
      req.csrfToken = 'test-csrf';
    }
    next();
  });
  registerLibraryRoutes(app, {
    getCachedStats: () => ({ totalBooks: 2, totalAuthors: 2, totalSeries: 0, totalGenres: 1, totalLanguages: 1 }),
    templates: Object.fromEntries([
      'renderHome', 'renderCatalog', 'renderLibraryView', 'renderBrowsePage', 'renderFacetBooks',
      'renderAuthorFacetPage', 'renderAuthorOutsideSeriesPage', 'renderBook', 'renderFavorites',
      'renderShelves', 'renderShelfDetail', 'renderReader', 'renderMyLibrary',
      'renderReaderBookmarksPage', 'renderReaderNotesPage',
    ].map((name) => [name, templates[name]])),
  });

  const srv = await startTestServer(app);
  t.after(async () => {
    await srv.close();
    stopQueryWorker();
  });

  // 1. Logged-in user with continue-reading history gets SSR continue-reading hero (no discarded portrait <img>)
  const authRes = await fetch(`${srv.baseUrl}/`, { headers: { 'x-test-user': user.username } });
  assert.equal(authRes.status, 200);
  const authCsp = authRes.headers.get('content-security-policy') || '';
  const authNonce = (authCsp.match(/'nonce-([A-Za-z0-9+/=]+)'/) || [])[1];
  assert.ok(authNonce);
  const authHtml = await authRes.text();
  assertAllInlineScriptsNonced(authHtml, authNonce, 'logged-in home');

  assert.match(authHtml, /class="premium-hero-card hero-carousel"/);
  assert.match(authHtml, /data-home-continue-ssr="1"/);
  assert.match(authHtml, /Первая книга героя/);
  assert.match(authHtml, /aria-valuenow="42"/);
  assert.match(authHtml, /class="cover-image hero-cover-image" loading="eager" decoding="async" fetchpriority="high"[^>]*data-img-loaded-class="is-loaded"/);
  assert.match(authHtml, /class="hero-cover-wash" style="[^"]*O%27Henry/);
  assert.match(authHtml, /data-hero-dots/);
  assert.doesNotMatch(authHtml, /welcome-hero-banner/, 'logged-in continue hero must not render discarded welcome banner');
  assert.doesNotMatch(authHtml, /\/api\/authors\/portrait/, 'logged-in continue hero must not emit discarded author portrait <img>');

  // Fallback renderHome with hasContinueData=true and no continueHero still omits discarded portrait <img>
  const fallbackHtml = renderHome({
    user,
    stats: { totalBooks: 1 },
    hasContinueData: true,
    continueHero: null,
  });
  assert.doesNotMatch(fallbackHtml, /\/api\/authors\/portrait/);

  // 2. Anonymous user (twice to exercise page:home:anon:<locale> cache) paints welcome hero immediately without .home-reveal
  const seenNonces = new Set();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const anonRes = await fetch(`${srv.baseUrl}/`);
    assert.equal(anonRes.status, 200);
    const anonCsp = anonRes.headers.get('content-security-policy') || '';
    const anonNonce = (anonCsp.match(/'nonce-([A-Za-z0-9+/=]+)'/) || [])[1];
    assert.ok(anonNonce && !seenNonces.has(anonNonce), 'anonymous home gets a fresh nonce on every response');
    seenNonces.add(anonNonce);
    const anonHtml = await anonRes.text();
    assertAllInlineScriptsNonced(anonHtml, anonNonce, `anon home #${attempt + 1}`);
    assert.match(anonHtml, /<section class="welcome-hero-banner">/);
    assert.doesNotMatch(anonHtml, /class="welcome-hero-banner home-reveal"/, 'welcome hero must not be JS-gated behind .home-reveal opacity:0');
  }

  // CSS does not hide .welcome-hero-banner at opacity: 0 / blur(6px)
  const stylesCss = fs.readFileSync(path.join(config.publicDir, 'styles.css'), 'utf8');
  assert.doesNotMatch(
    stylesCss,
    /\.welcome-hero-banner\.home-reveal\s+\.welcome-hero-quote\s*,[\s\S]{0,120}opacity:\s*0/,
    'styles.css must not hide welcome hero quote behind JS-gated opacity:0',
  );

  // Client hydration keeps SSR continue hero in-place when primary book matches
  const appJs = fs.readFileSync(path.join(config.publicDir, 'app.js'), 'utf8');
  assert.match(appJs, /mount\.dataset\.homeContinueSsr === '1'/);
  assert.match(appJs, /hydrateSsrContinueHeroChrome\(mount, items, total\)/);
});

test('pageShell emits nonced speculationrules prefetch with safe exclusions and keeps browseHtmlNoStore intact', async (t) => {
  const app = express();
  app.use(securityHeaders);
  app.get('/user', (req, res) => {
    res.type('html').send(pageShell({
      title: 'Catalog',
      content: '<p>Books</p>',
      user: { username: 'alice', role: 'user' },
      stats: { totalBooks: 10 },
      currentPath: '/catalog',
    }));
  });
  app.get('/admin', (req, res) => {
    res.type('html').send(pageShell({
      title: 'Admin',
      content: '<p>Admin</p>',
      user: { username: 'admin', role: 'admin' },
      stats: { totalBooks: 10 },
      mode: 'admin',
      currentPath: '/admin',
    }));
  });

  const srv = await startTestServer(app);
  t.after(() => srv.close());

  const res = await fetch(`${srv.baseUrl}/user`);
  assert.equal(res.status, 200);
  const csp = res.headers.get('content-security-policy') || '';
  const nonce = (csp.match(/'nonce-([A-Za-z0-9+/=]+)'/) || [])[1];
  assert.ok(nonce);
  const html = await res.text();
  assertAllInlineScriptsNonced(html, nonce, '/user');

  const specMatch = html.match(/<script type="speculationrules" nonce="([^"]+)">([\s\S]*?)<\/script>/);
  assert.ok(specMatch, 'user pageShell must emit a nonced <script type="speculationrules">');
  assert.equal(specMatch[1], nonce, 'speculationrules script nonce must match CSP header nonce');

  const rules = JSON.parse(specMatch[2]);
  assert.ok(Array.isArray(rules.prefetch) && rules.prefetch.length === 1);
  assert.equal(rules.prefetch[0].eagerness, 'moderate');
  const andClauses = rules.prefetch[0].where?.and || [];
  const orMatches = (andClauses.find((c) => Array.isArray(c.or))?.or || []).map((c) => c.href_matches);
  for (const allowed of ['/book/*', '/facet/*', '/catalog*', '/authors*', '/series*', '/shelves/*']) {
    assert.ok(orMatches.includes(allowed), `speculationrules must allow ${allowed}`);
  }
  const notHrefMatches = andClauses.map((c) => c.not?.href_matches).filter(Boolean);
  for (const excluded of ['/logout*', '/set-lang*', '/download/*', '/read/*', '/admin/*', '/api/*']) {
    assert.ok(notHrefMatches.includes(excluded), `speculationrules must exclude ${excluded}`);
  }
  const selectorExclusions = andClauses.map((c) => c.not?.selector_matches).filter(Boolean).join(' ');
  assert.ok(selectorExclusions.includes('nofollow'), 'speculationrules must exclude rel="nofollow"');
  assert.ok(selectorExclusions.includes('data-no-prefetch'), 'speculationrules must exclude [data-no-prefetch]');

  // Admin shell omits speculationrules
  const adminRes = await fetch(`${srv.baseUrl}/admin`);
  const adminHtml = await adminRes.text();
  assert.doesNotMatch(adminHtml, /type="speculationrules"/, 'admin pages should not emit speculationrules');

  // browseHtmlNoStore stays untouched with no-store
  const serverSource = fs.readFileSync(path.join(config.publicDir, '..', 'src', 'server.js'), 'utf8');
  assert.match(serverSource, /function browseHtmlNoStore[\s\S]{0,600}no-store/);
});
