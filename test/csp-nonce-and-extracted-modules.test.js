import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { initDb } from '../src/db.js';
import { securityHeaders, getCspNonce, cspNonceAttr } from '../src/middleware/security-headers.js';
import { registerLiveLogsRoutes } from '../src/routes/live-logs.js';
import {
  getSystemMemoryLimitMB,
  getCpuCount,
  sampleProcessCpuPercent,
  sampleEventLoopLag,
  getDiskUsageForPath
} from '../src/services/server-metrics.js';
import {
  isPostIndexMaintenanceRunning,
  waitForPostIndexMaintenance,
  cancelPostIndexMaintenance,
  isBackfillEnabled
} from '../src/services/post-index-maintenance.js';
import { renderLoginScreen, pageShell, renderMaintenance } from '../src/templates/shared.js';
import { litePageShell } from '../src/templates/lite.js';
import { renderReader } from '../src/templates/library.js';

function startTestServer(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => server.close(r))
      });
    });
  });
}

function assertHtmlStrictCsp(html, nonce, label) {
  // Every executable inline <script> (without src and without type="application/json") must carry the request nonce
  const scriptTags = html.match(/<script\b[^>]*>/gi) || [];
  let inlineCount = 0;
  for (const tag of scriptTags) {
    if (/\bsrc\s*=/i.test(tag)) continue;
    if (/type\s*=\s*["']application\/json["']/i.test(tag)) continue;
    inlineCount++;
    assert.ok(
      tag.includes(`nonce="${nonce}"`),
      `${label}: inline script tag missing matching nonce: ${tag}`
    );
  }
  assert.ok(inlineCount > 0, `${label}: expected at least one nonced inline script`);
  const htmlWithoutScripts = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
  assert.doesNotMatch(
    htmlWithoutScripts,
    /\bon(click|change|submit|load|error|input|keydown|keyup)\s*=/i,
    `${label}: HTML markup must not contain inline on*= event handlers`
  );
}

test('cspNonceAttr and getCspNonce return empty strings outside an HTTP request', () => {
  assert.equal(getCspNonce(), '');
  assert.equal(cspNonceAttr(), '');
});

test('securityHeaders issues per-request CSP nonces without unsafe-inline and propagates across async templates', async (t) => {
  initDb();
  const app = express();
  app.use(securityHeaders);

  app.get('/login', async (req, res) => {
    await Promise.resolve();
    assert.equal(getCspNonce(), res.locals.cspNonce);
    res.type('html').send(renderLoginScreen({
      title: 'Login',
      subtitle: 'Sign in',
      action: '/login'
    }));
  });

  app.get('/shell', (req, res) => {
    res.type('html').send(pageShell({
      title: 'Home',
      content: '<p>Hello</p>',
      user: { username: 'alice', role: 'user' },
      stats: { totalBooks: 1 },
      csrfToken: 'tok'
    }));
  });

  app.get('/maintenance', (req, res) => {
    res.type('html').send(renderMaintenance({
      user: null,
      stats: { totalBooks: 0 }
    }));
  });

  app.get('/lite', (req, res) => {
    res.type('html').send(litePageShell({
      title: 'Lite',
      content: '<p>Lite body</p>',
      backHref: '/lite/'
    }));
  });

  app.get('/reader', (req, res) => {
    res.type('html').send(renderReader({
      book: { id: 'b1', title: 'Book', authors: 'Author', ext: 'fb2', series: 'dune', seriesDisplay: 'Dune' },
      details: { title: 'Book' },
      user: { username: 'alice', role: 'user' },
      csrfToken: 'tok',
      lite: true
    }));
  });

  registerLiveLogsRoutes(app, {
    requireAdminWeb: (req, res, next) => {
      if (req.headers['x-test-admin'] !== '1') return res.status(403).send('Forbidden');
      next();
    }
  });

  const srv = await startTestServer(app);
  t.after(() => srv.close());

  const seenNonces = new Set();
  for (const routePath of ['/login', '/shell', '/maintenance', '/lite', '/reader']) {
    const res = await fetch(`${srv.baseUrl}${routePath}`);
    assert.equal(res.status, 200, routePath);
    const csp = res.headers.get('content-security-policy') || '';
    const scriptSrc = csp.split(';').map((s) => s.trim()).find((s) => s.startsWith('script-src ')) || '';
    assert.ok(scriptSrc, `${routePath}: missing script-src directive`);
    assert.ok(!scriptSrc.includes("'unsafe-inline'"), `${routePath}: script-src must not include unsafe-inline`);
    const match = scriptSrc.match(/'nonce-([A-Za-z0-9+/=]+)'/);
    assert.ok(match, `${routePath}: script-src must include a nonce`);
    const nonce = match[1];
    assert.ok(!seenNonces.has(nonce), `${routePath}: nonce must be unique per request`);
    seenNonces.add(nonce);

    const html = await res.text();
    assertHtmlStrictCsp(html, nonce, routePath);
    if (routePath === '/reader') {
      assert.match(html, /id="finish-overlay"/);
      assert.match(html, /data-finish-star="5"/);
      assert.match(html, /id="finish-next-wrap"/);
      assert.match(html, /__READER_BOOK_SERIES="dune"/);
    }
  }

  // Live logs route: denied without admin, 200 + matching CSP nonce with admin
  const denied = await fetch(`${srv.baseUrl}/admin/live-logs`);
  assert.equal(denied.status, 403);

  const liveRes = await fetch(`${srv.baseUrl}/admin/live-logs`, {
    headers: { 'x-test-admin': '1' }
  });
  assert.equal(liveRes.status, 200);
  const liveCsp = liveRes.headers.get('content-security-policy') || '';
  const liveMatch = liveCsp.match(/'nonce-([A-Za-z0-9+/=]+)'/);
  assert.ok(liveMatch, 'live-logs CSP must include nonce');
  const liveHtml = await liveRes.text();
  assertHtmlStrictCsp(liveHtml, liveMatch[1], '/admin/live-logs');
  assert.match(liveHtml, /id="live-logs-i18n"/);
});

test('server-metrics helpers return sane system and disk telemetry', () => {
  const memMb = getSystemMemoryLimitMB();
  assert.equal(typeof memMb, 'number');
  assert.ok(memMb > 0);

  const cpus = getCpuCount();
  assert.equal(typeof cpus, 'number');
  assert.ok(cpus >= 1);

  const cpuPct = sampleProcessCpuPercent();
  assert.ok(cpuPct === null || typeof cpuPct === 'number' || typeof cpuPct === 'object');

  const lag = sampleEventLoopLag();
  assert.ok(lag && typeof lag === 'object');

  const disk = getDiskUsageForPath(process.cwd());
  if (disk !== null) {
    assert.equal(typeof disk.totalMB, 'number');
    assert.equal(typeof disk.freeMB, 'number');
    assert.ok(disk.totalMB >= disk.freeMB);
  }
});

test('post-index-maintenance helpers report idle state and backfill flag cleanly', async () => {
  assert.equal(isPostIndexMaintenanceRunning(), false);
  await waitForPostIndexMaintenance(100, 0);
  cancelPostIndexMaintenance();

  const prev = process.env.ENABLE_SEARCH_BACKFILL;
  try {
    process.env.ENABLE_SEARCH_BACKFILL = '1';
    assert.equal(isBackfillEnabled(), true);
    process.env.ENABLE_SEARCH_BACKFILL = '0';
    assert.equal(isBackfillEnabled(), false);
  } finally {
    if (prev === undefined) delete process.env.ENABLE_SEARCH_BACKFILL;
    else process.env.ENABLE_SEARCH_BACKFILL = prev;
  }
});
