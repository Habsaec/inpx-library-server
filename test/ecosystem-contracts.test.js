/**
 * Whole-class ecosystem contract tests:
 *  1. Guest media & browseLimiter exemptions (`book-media.js`, `rate-limiter-browse.js`, all `/api/*` routes)
 *  2. External review route authentication (`fantlab.js`, `litres.js`, and guest flags in `/details`)
 *  3. Assembled frontend bundles and `public/sw.js` `CACHE_NAME` hash freshness
 *
 * Fast, deterministic, zero external I/O or server startup.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { bookRefUrlRewrite } from '../src/middleware/book-ref-rewrite.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { browseLimiter, BROWSE_MAX_HITS } from '../src/middleware/rate-limiter-browse.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROUTES_DIR = path.join(ROOT, 'src', 'routes');
const PUBLIC_DIR = path.join(ROOT, 'public');

test('browser book actions preserve nested archive IDs through DOM references and URL rewriting', () => {
  const client = { TextEncoder, TextDecoder, btoa, atob };
  vm.runInNewContext(fs.readFileSync(path.join(PUBLIC_DIR, 'book-ref.js'), 'utf8'), client);
  const paths = {
    apiBookPath: 'books', apiReadPath: 'read', apiBookmarkPath: 'bookmarks',
    apiBookShelvesPath: 'book-shelves', apiWantPath: 'want', apiRatingPath: 'rating',
    apiReadingHistoryPath: 'reading-history', apiSendToEreaderPath: 'send-to-ereader',
    apiSendToTelegramPath: 'send-to-telegram'
  };
  for (const id of ['s1:1', 's1:папка/a?#%2F+&', '3:82\0папка/a?#%2F+&.zip\0file\0fb2']) {
    const ref = Buffer.from(id).toString('base64url');
    const host = { dataset: { bookIdRef: ref } };
    assert.equal(client.resolveBookIdFromElement({ closest: () => host }), id);
    const segment = id.includes('\0') ? 'b64/' + ref : encodeURIComponent(id);
    assert.equal(client.apiShelfBookPath(42, id), '/api/shelves/42/books/' + segment);
    for (const [fn, prefix] of Object.entries(paths)) {
      const url = client[fn](id);
      assert.equal(url, `/api/${prefix}/${segment}`);
      const req = { url: url + '?a=1' };
      bookRefUrlRewrite(req, {}, () => {});
      assert.equal(req.url, `/api/${prefix}/${encodeURIComponent(id)}?a=1`);
    }
  }
});

const STRICT_AUTH_MIDDLEWARES = new Set([
  'requireAuth',
  'requireApiAuth',
  'requireWebAuth',
  'requireAdminApi',
  'requireAdminWeb'
]);

const REVIEW_AUTH_MIDDLEWARES = new Set([
  'requireApiAuth',
  'requireAuth',
  'requireAdminApi'
]);

const ROUTE_METHOD_RE = /\bapp\.(get|post|put|patch|delete|all)\s*\(/g;

function readUtf8(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

function normalizeLf(text) {
  return text.replace(/\r?\n/g, '\n');
}

/**
 * Strip JS comments while preserving string/template literals so comment mentions of
 * `allowGuestMedia` or middleware names never satisfy a contract check.
 */
function stripJsComments(source) {
  let out = '';
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch;
      out += ch;
      i++;
      while (i < n) {
        const c = source[i];
        out += c;
        if (c === '\\') {
          if (i + 1 < n) {
            out += source[i + 1];
            i += 2;
            continue;
          }
        }
        i++;
        if (c === quote) break;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < n && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function canStartRegex(prevChar, prevWord) {
  if (!prevChar) return true;
  if ('=(,[!&|?:;{}\n'.includes(prevChar)) return true;
  return prevWord === 'return' || prevWord === 'case' || prevWord === 'throw' || prevWord === 'typeof';
}

/**
 * Parse all `app.<verb>(pathArg, ...middlewares, handler)` calls from a route module.
 * Balances parentheses across strings, template literals, comments, and regex literals.
 */
function parseAppRoutes(source, relPath) {
  const routes = [];
  const n = source.length;
  ROUTE_METHOD_RE.lastIndex = 0;
  let match;

  while ((match = ROUTE_METHOD_RE.exec(source)) !== null) {
    const method = match[1].toUpperCase();
    const openParen = match.index + match[0].length - 1;
    const line = source.slice(0, match.index).split(/\r?\n/).length;

    let i = openParen + 1;
    let depth = 1;
    let braceDepth = 0;
    let bracketDepth = 0;
    let argStart = i;
    const args = [];
    let prevNonSpace = '(';
    let prevWord = '';

    while (i < n && depth > 0) {
      const ch = source[i];
      const next = source[i + 1];

      if (ch === '/' && next === '/') {
        while (i < n && source[i] !== '\n') i++;
        continue;
      }
      if (ch === '/' && next === '*') {
        i += 2;
        while (i < n && !(source[i] === '*' && source[i + 1] === '/')) i++;
        i += 2;
        continue;
      }
      if (ch === '\'' || ch === '"' || ch === '`') {
        const quote = ch;
        i++;
        while (i < n) {
          if (source[i] === '\\') {
            i += 2;
            continue;
          }
          if (source[i] === quote) {
            i++;
            break;
          }
          i++;
        }
        prevNonSpace = quote;
        prevWord = '';
        continue;
      }
      if (ch === '/' && canStartRegex(prevNonSpace, prevWord)) {
        i++;
        let inCharClass = false;
        while (i < n) {
          const c = source[i];
          if (c === '\\') {
            i += 2;
            continue;
          }
          if (c === '[') inCharClass = true;
          else if (c === ']') inCharClass = false;
          else if (c === '/' && !inCharClass) {
            i++;
            break;
          }
          i++;
        }
        prevNonSpace = '/';
        prevWord = '';
        continue;
      }

      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0) {
          args.push(source.slice(argStart, i).trim());
          break;
        }
      } else if (ch === '{') braceDepth++;
      else if (ch === '}') braceDepth--;
      else if (ch === '[') bracketDepth++;
      else if (ch === ']') bracketDepth--;
      else if (ch === ',' && depth === 1 && braceDepth === 0 && bracketDepth === 0) {
        args.push(source.slice(argStart, i).trim());
        argStart = i + 1;
      }

      if (/[A-Za-z0-9_$]/.test(ch)) {
        prevWord = /[A-Za-z0-9_$]/.test(prevNonSpace) ? prevWord + ch : ch;
        prevNonSpace = ch;
      } else if (!/\s/.test(ch)) {
        prevNonSpace = ch;
        prevWord = '';
      }
      i++;
    }

    assert.equal(depth, 0, `${relPath}:${line} unbalanced app.${method.toLowerCase()}(...) registration`);
    assert.ok(args.length >= 2, `${relPath}:${line} expected path + handler in app.${method.toLowerCase()}(...)`);

    const pathArg = args[0];
    const paths = [...pathArg.matchAll(/(['"`])([^'"`]+)\1/g)].map((m) => m[2]);
    const middlewares = args.slice(1, -1);
    const handler = args[args.length - 1];
    routes.push({
      file: relPath,
      line,
      method,
      pathArg,
      paths,
      middlewares,
      handler,
      handlerCode: stripJsComments(handler)
    });
  }

  return routes;
}

function listJsFiles(dir, relPrefix = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = relPrefix ? path.join(relPrefix, entry.name) : entry.name;
    if (entry.isDirectory()) {
      out.push(...listJsFiles(path.join(dir, entry.name), rel));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(rel);
    }
  }
  return out.sort();
}

function makeConcreteApiPath(routePath) {
  return routePath
    .replace(/:filename\b/g, 'sample.fb2')
    .replace(/:idx\b/g, '0')
    .replace(/:[A-Za-z0-9_]+/g, 'sample')
    .replace(/\*/g, 'sample');
}

function makeBrowseLimiterProbe(ip) {
  const run = (pathname) => {
    const res = {
      statusCode: 200,
      headers: {},
      set(k, v) { this.headers[k] = v; return this; },
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; }
    };
    let nextCalled = false;
    browseLimiter({ path: pathname, ip, headers: {}, get() { return undefined; } }, res, () => {
      nextCalled = true;
    });
    return { nextCalled, statusCode: res.statusCode };
  };

  // Drain the anonymous bucket for this IP so any subsequent path that still passes is exempt.
  for (let i = 0; i < BROWSE_MAX_HITS + 5; i++) {
    run('/catalog');
  }
  const sanity = run('/catalog');
  assert.equal(sanity.nextCalled, false, 'drained probe IP must be rate-limited on /catalog');
  assert.equal(sanity.statusCode, 429);

  return (pathname) => run(pathname).nextCalled;
}

function hasStrictAuth(middlewares) {
  return middlewares.some((mw) => {
    const clean = stripJsComments(mw).trim();
    return STRICT_AUTH_MIDDLEWARES.has(clean);
  });
}

function callsGuestMediaGuard(route) {
  return /\ballowGuestMedia\s*\(/.test(route.handlerCode) || /\ballowBookDetails\s*\(/.test(route.handlerCode);
}

test('contract: every GET route in book-media.js guards guest media/CPU cost or requires auth', () => {
  const relPath = path.join('src', 'routes', 'library', 'book-media.js');
  const source = readUtf8(relPath);
  const code = stripJsComments(source);

  // `allowBookDetails` is accepted as a wrapper only if it actually delegates to `allowGuestMedia`.
  const allowBookDetailsMatch = code.match(/export\s+function\s+allowBookDetails\s*\([^)]*\)\s*\{([\s\S]*?)\n\}/);
  assert.ok(allowBookDetailsMatch, 'allowBookDetails helper must exist in book-media.js');
  assert.match(allowBookDetailsMatch[1], /\ballowGuestMedia\s*\(/, 'allowBookDetails must delegate to allowGuestMedia');

  const routes = parseAppRoutes(source, relPath);
  const getRoutes = routes.filter((r) => r.method === 'GET');
  assert.ok(getRoutes.length >= 10, `expected >= 10 GET routes in book-media.js, found ${getRoutes.length}`);

  const isExemptFromBrowseLimiter = makeBrowseLimiterProbe('198.51.100.244');

  // Strictly non-media reader/content routes gated by requireReaderAccess + browseLimiter (NOT exempt).
  // Media endpoints (/cover, /cover-thumb, /details, /publish-info, /review, /illustrations,
  // /illustration/:idx, /author-photo, /api/authors/portrait) MUST NOT be allowlisted here.
  const NON_MEDIA_GET_ALLOWLIST = new Map([
    ['/api/books/:id/content', 'Book content stream — gated by requireReaderAccess, guestSamplesOnly check, and browseLimiter'],
    ['/api/books/:id/content/:filename', 'Book content/sample stream — gated by requireReaderAccess and browseLimiter']
  ]);

  const seenAllowlistPaths = new Set();
  const violations = [];

  for (const route of getRoutes) {
    if (callsGuestMediaGuard(route) || hasStrictAuth(route.middlewares)) continue;

    const allAllowlisted = route.paths.length > 0 && route.paths.every((p) => NON_MEDIA_GET_ALLOWLIST.has(p));
    if (!allAllowlisted) {
      violations.push(
        `${route.file}:${route.line} GET ${route.pathArg} — missing allowGuestMedia() or strict auth middleware`
      );
      continue;
    }

    for (const p of route.paths) {
      seenAllowlistPaths.add(p);
      if (!route.middlewares.includes('requireReaderAccess')) {
        violations.push(`${route.file}:${route.line} GET ${p} — allowlisted reader route must carry requireReaderAccess`);
      }
      if (isExemptFromBrowseLimiter(makeConcreteApiPath(p))) {
        violations.push(`${route.file}:${route.line} GET ${p} — allowlisted route without allowGuestMedia must not be exempt from browseLimiter`);
      }
    }
  }

  for (const route of routes.filter((r) => r.method !== 'GET')) {
    if (!callsGuestMediaGuard(route) && !hasStrictAuth(route.middlewares)) {
      violations.push(
        `${route.file}:${route.line} ${route.method} ${route.pathArg} — missing allowGuestMedia() or strict auth middleware`
      );
    }
  }

  assert.deepEqual(violations, [], 'book-media.js routes must enforce allowGuestMedia() or strict auth');
  assert.deepEqual(
    [...seenAllowlistPaths].sort(),
    [...NON_MEDIA_GET_ALLOWLIST.keys()].sort(),
    'stale entries in NON_MEDIA_GET_ALLOWLIST'
  );
});

test('contract: every /api/* route exempt from browseLimiter is guarded by allowGuestMedia or auth', () => {
  const isExemptFromBrowseLimiter = makeBrowseLimiterProbe('198.51.100.245');

  // Lightweight status/diagnostic API routes deliberately exempt from browseLimiter (no media/archive I/O).
  const EXEMPT_API_STATUS_ALLOWLIST = new Map([
    ['/api/index-status', 'Lightweight indexing progress poll (in-memory status only)']
  ]);

  const routeFiles = listJsFiles(ROUTES_DIR);
  const allApiRoutes = [];
  for (const rel of routeFiles) {
    const fullRel = path.join('src', 'routes', rel);
    const routes = parseAppRoutes(readUtf8(fullRel), fullRel);
    for (const route of routes) {
      for (const routePath of route.paths) {
        if (routePath.startsWith('/api/')) {
          allApiRoutes.push({ ...route, routePath });
        }
      }
    }
  }
  assert.ok(allApiRoutes.length >= 40, `expected >= 40 /api/* routes across src/routes, found ${allApiRoutes.length}`);

  const exemptApiRoutes = allApiRoutes.filter((r) => isExemptFromBrowseLimiter(makeConcreteApiPath(r.routePath)));
  assert.ok(exemptApiRoutes.length >= 4, 'expected at least /api/index-status, cover, cover-thumb, portrait to be exempt');

  const violations = [];
  for (const route of exemptApiRoutes) {
    if (EXEMPT_API_STATUS_ALLOWLIST.has(route.routePath)) continue;
    if (callsGuestMediaGuard(route) || hasStrictAuth(route.middlewares)) continue;
    violations.push(
      `${route.file}:${route.line} ${route.method} ${route.routePath} — exempt from browseLimiter without allowGuestMedia() or strict auth`
    );
  }
  assert.deepEqual(violations, [], 'every browseLimiter-exempt /api/* media route must call allowGuestMedia() or require auth');

  // Also verify every explicit `/api/...` path and `.endsWith(...)` pattern in rate-limiter-browse.js
  // maps to a real verified route (prevents orphaned or unguarded exemptions added only to the limiter).
  const limiterCode = stripJsComments(readUtf8(path.join('src', 'middleware', 'rate-limiter-browse.js')));
  const exemptApiLiterals = [...limiterCode.matchAll(/['"](\/api\/[^'"]+)['"]/g)].map((m) => m[1]);
  for (const literal of new Set(exemptApiLiterals)) {
    const matched = exemptApiRoutes.some((r) => r.routePath === literal);
    assert.ok(matched, `browseLimiter exempt path ${literal} has no matching verified /api/* route`);
  }
  const exemptSuffixes = [...limiterCode.matchAll(/\.endsWith\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]);
  for (const suffix of new Set(exemptSuffixes)) {
    const matched = exemptApiRoutes.some((r) => r.routePath.endsWith(suffix));
    assert.ok(matched, `browseLimiter exempt suffix ${suffix} has no matching verified /api/* route`);
  }
});

test('contract: all FantLab and LitRes routes require authentication and guest /details hides provider flags', () => {
  const reviewFiles = [
    path.join('src', 'routes', 'fantlab.js'),
    path.join('src', 'routes', 'litres.js')
  ];

  const violations = [];
  for (const relPath of reviewFiles) {
    const routes = parseAppRoutes(readUtf8(relPath), relPath);
    assert.ok(routes.length >= 3, `expected >= 3 routes (GET/POST/DELETE) in ${relPath}, found ${routes.length}`);

    for (const route of routes) {
      const authed = route.middlewares.some((mw) => REVIEW_AUTH_MIDDLEWARES.has(stripJsComments(mw).trim()));
      if (!authed) {
        violations.push(
          `${route.file}:${route.line} ${route.method} ${route.pathArg} — missing requireApiAuth/requireAuth (middlewares: [${route.middlewares.join(', ')}])`
        );
      }
    }
  }
  assert.deepEqual(violations, [], 'all external review routes (GET and mutations) must require authentication');

  // Guest /api/books/:id/details must keep fantlabEnabled and litresEnabled gated behind req.user.
  const mediaSource = readUtf8(path.join('src', 'routes', 'library', 'book-media.js'));
  const detailsRoute = parseAppRoutes(mediaSource, 'src/routes/library/book-media.js')
    .find((r) => r.method === 'GET' && r.paths.includes('/api/books/:id/details'));
  assert.ok(detailsRoute, 'GET /api/books/:id/details route must exist');
  assert.match(detailsRoute.handlerCode, /fantlabEnabled\s*:\s*Boolean\(req\.user\?\.username\)\s*&&/);
  assert.match(detailsRoute.handlerCode, /litresEnabled\s*:\s*Boolean\(req\.user\?\.username\)\s*&&/);
});

test('contract: all 5 assembled frontend bundles match their src/ partials (EOL-normalized)', () => {
  const bundles = [
    { out: 'public/app.js', dir: 'src/client', ext: '.js', minCount: 4 },
    { out: 'public/styles.css', dir: 'src/styles', ext: '.css', minCount: 4 },
    { out: 'public/admin.js', dir: 'src/client/admin', ext: '.js', minCount: 2 },
    { out: 'public/admin.css', dir: 'src/styles/admin', ext: '.css', minCount: 2 },
    { out: 'public/reader.js', dir: 'src/reader', ext: '.js', minCount: 4 }
  ];

  for (const { out, dir, ext, minCount } of bundles) {
    const partialsDir = path.join(ROOT, dir);
    const files = fs.readdirSync(partialsDir)
      .filter((name) => name.endsWith(ext))
      .sort();
    assert.ok(files.length >= minCount, `expected >= ${minCount} partials in ${dir}, found ${files.length}`);

    const assembled = files
      .map((name) => normalizeLf(fs.readFileSync(path.join(partialsDir, name), 'utf8')))
      .join('\n');
    const actual = normalizeLf(readUtf8(out));
    assert.equal(actual, assembled, `${out} is out of sync with ${dir}/*${ext} — run \`npm run build:assets\``);
  }
});

test('contract: public/sw.js CACHE_NAME matches scripts/build-assets.js hash computation', async () => {
  const buildScript = readUtf8(path.join('scripts', 'build-assets.js'));

  // Keep the list of hashed assets in lockstep with scripts/build-assets.js.
  const hashBlockStart = buildScript.indexOf('const hashInputs = [');
  const hashBlockEnd = buildScript.indexOf('].join(', hashBlockStart);
  assert.ok(hashBlockStart >= 0 && hashBlockEnd > hashBlockStart, 'could not locate hashInputs in scripts/build-assets.js');
  const hashBlock = buildScript.slice(hashBlockStart, hashBlockEnd);
  const buildHashFiles = [...hashBlock.matchAll(/readFileSync\(path\.join\(publicDir,\s*'([^']+)'\)/g)].map((m) => m[1]);

  const minBundles = [
    { src: 'app.js', min: 'app.min.js', ext: '.js', loader: 'js' },
    { src: 'styles.css', min: 'styles.min.css', ext: '.css', loader: 'css' },
    { src: 'admin.js', min: 'admin.min.js', ext: '.js', loader: 'js' },
    { src: 'admin.css', min: 'admin.min.css', ext: '.css', loader: 'css' },
    { src: 'decor.js', min: 'decor.min.js', ext: '.js', loader: 'js' },
    { src: 'reader.js', min: 'reader.min.js', ext: '.js', loader: 'js' },
    { src: 'reader.css', min: 'reader.min.css', ext: '.css', loader: 'css' },
    { src: 'lite.css', min: 'lite.min.css', ext: '.css', loader: 'css' }
  ];
  const plainPublicFiles = ['reader-shortcuts.js', 'position-sync.js'];

  assert.deepEqual(
    buildHashFiles,
    [...minBundles.map((b) => b.min), ...plainPublicFiles],
    'scripts/build-assets.js hashInputs file list changed — update this contract test to match'
  );
  assert.match(hashBlock, /\.\.\.readerSharedInputs/, 'scripts/build-assets.js hashInputs must include readerSharedInputs');

  // Minify in-memory with the exact same esbuild config as scripts/build-assets.js so this test
  // works identically on clean CI checkouts where gitignored `public/*.min.*` files do not exist.
  const common = {
    bundle: false,
    minify: true,
    legalComments: 'none',
    target: 'es2020',
    write: false
  };
  const minifiedTexts = await Promise.all(minBundles.map(async ({ src, ext, loader }) => {
    const result = await esbuild.build({
      entryPoints: [path.join(PUBLIC_DIR, src)],
      loader: { [ext]: loader },
      ...common
    });
    const out = result.outputFiles?.[0];
    assert.ok(out, `esbuild produced no output for public/${src}`);
    return out.text;
  }));

  const readerSharedDir = path.join(PUBLIC_DIR, 'reader-shared');
  const readerSharedTexts = fs.readdirSync(readerSharedDir)
    .filter((name) => name.endsWith('.js'))
    .sort()
    .map((name) => fs.readFileSync(path.join(readerSharedDir, name), 'utf8'));

  const hashInputs = [
    ...minifiedTexts,
    ...plainPublicFiles.map((name) => fs.readFileSync(path.join(PUBLIC_DIR, name), 'utf8')),
    ...readerSharedTexts
  ].join('\n');

  const expectedHash = crypto.createHash('md5').update(normalizeLf(hashInputs)).digest('hex').slice(0, 8);
  const swSource = readUtf8(path.join('public', 'sw.js'));
  const cacheMatch = swSource.match(/^const CACHE_NAME = `([^`]+)`;/m);
  assert.ok(cacheMatch, 'could not parse const CACHE_NAME = `...`; in public/sw.js');
  assert.equal(
    cacheMatch[1],
    `inpx-v1-${expectedHash}`,
    'public/sw.js CACHE_NAME is stale — run `npm run build:assets` and commit public/sw.js'
  );
});

test('contract: both HTML readers gate cold details before extraction', () => {
  for (const [file, route] of [['library/book-media.js', '/read/:id'], ['lite.js', '/lite/read/:id']]) {
    const rel = 'src/routes/' + file;
    const reader = parseAppRoutes(readUtf8(rel), rel).find(r => r.paths.includes(route));
    assert.ok(reader.middlewares.includes('requireReaderAccess'));
    const guard = reader.handlerCode.indexOf('allowBookDetails(');
    assert.ok(guard >= 0 && guard < reader.handlerCode.indexOf('getDetails('), route);
  }
});

test('catalog workers never retry SQL synchronously on the HTTP thread', () => {
  const dir = path.join(ROOT, 'src');
  for (const name of fs.readdirSync(dir).filter(n => /^inpx(-.*)?\.js$/.test(n))) {
    assert.doesNotMatch(fs.readFileSync(path.join(dir, name), 'utf8'), /fallback:\s*\([^)]*\)\s*=>\s*db\.prepare/, name);
  }
});

// SQLite can report SQLITE_FULL after the first RETURNING row, at SQLITE_DONE.
// better-sqlite3 .get() would then acknowledge a rolled-back write.
test('writes with RETURNING consume the statement to completion', () => {
  const src = path.join(ROOT, 'src');
  for (const file of fs.readdirSync(src, { recursive: true })) {
    if (!file.endsWith('.js')) continue;
    const code = fs.readFileSync(path.join(src, file), 'utf8');
    assert.doesNotMatch(code, /\bRETURNING\b[^`]*`\s*\)\s*\.get\(/i, file);
    for (const [, name] of code.matchAll(/(\w+)\s*\?\?=\s*db\.prepare\(`[^`]*\bRETURNING\b[^`]*`/gi)) {
      assert.ok(!code.includes(name + '.get('), file + ' ' + name);
    }
  }
});

test('direct FTS counts and pages use the same visibility source across query modes', async () => {
  const { buildFtsDirectSql } = await import('../src/inpx-search-fts.js');
  for (const projected of [false, true]) {
    for (const groupEditions of [false, true]) {
      for (const mode of ['exact', 'capped']) {
        const { totalSql, pageSql } = buildFtsDirectSql({
          projected, groupEditions, mode, countCap: 50, pageSize: 24, offset: 0,
          whereSql: 'books_fts MATCH ? AND b.lang = ?', whereParams: ['title', 'en'],
          needleKey: 'title', resolveBookAliasSort: () => 'b.id'
        });
        for (const sql of [totalSql, pageSql]) {
          assert.match(sql, projected ? /active_book_ids visible ON visible.book_id = b.id/ : /active_books b ON b.id = books_fts.id/);
          assert.match(sql, /books_fts MATCH [?] AND b.lang = [?]/);
        }
      }
    }
  }
});
