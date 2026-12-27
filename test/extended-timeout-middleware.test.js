import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { config } from '../src/config.js';
import {
  EXTENDED_TIMEOUT_ROUTES,
  extendedTimeout,
  registerExtendedTimeouts
} from '../src/middleware/extended-timeout.js';

function listen(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(done))
      });
    });
  });
}

test('extendedTimeout runs before download, batch and OPDS route handlers and sets req/res timeouts', async (t) => {
  const app = express();
  const seen = [];

  // Spy on req.setTimeout / res.setTimeout before registerExtendedTimeouts mounts
  app.use((req, res, next) => {
    const origReqTimeout = req.setTimeout.bind(req);
    const origResTimeout = res.setTimeout.bind(res);
    req._recordedTimeouts = [];
    res._recordedTimeouts = [];
    req.setTimeout = (ms, ...rest) => {
      req._recordedTimeouts.push(ms);
      return origReqTimeout(ms, ...rest);
    };
    res.setTimeout = (ms, ...rest) => {
      res._recordedTimeouts.push(ms);
      return origResTimeout(ms, ...rest);
    };
    next();
  });

  registerExtendedTimeouts(app);

  for (const { path: mountPath } of EXTENDED_TIMEOUT_ROUTES) {
    app.get(`${mountPath}/test-item`, (req, res) => {
      seen.push({
        path: mountPath,
        reqTimeouts: [...req._recordedTimeouts],
        resTimeouts: [...res._recordedTimeouts]
      });
      res.json({ ok: true, reqTimeouts: req._recordedTimeouts, resTimeouts: res._recordedTimeouts });
    });
  }

  app.get('/normal-route', (req, res) => {
    res.json({ ok: true, reqTimeouts: req._recordedTimeouts, resTimeouts: res._recordedTimeouts });
  });

  const srv = await listen(app);
  t.after(() => srv.close());

  for (const { path: mountPath, timeoutMs } of EXTENDED_TIMEOUT_ROUTES) {
    const res = await fetch(`${srv.baseUrl}${mountPath}/test-item`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.reqTimeouts, [timeoutMs], `${mountPath} sets req.setTimeout(${timeoutMs}) before handler`);
    assert.deepEqual(body.resTimeouts, [timeoutMs], `${mountPath} sets res.setTimeout(${timeoutMs}) before handler`);
  }

  const normalRes = await fetch(`${srv.baseUrl}/normal-route`);
  const normalBody = await normalRes.json();
  assert.deepEqual(normalBody.reqTimeouts, [], 'unrelated routes do not receive extended timeout');
  assert.deepEqual(normalBody.resTimeouts, [], 'unrelated routes do not receive extended timeout');
  assert.equal(seen.length, EXTENDED_TIMEOUT_ROUTES.length);
});

test('extendedTimeout middleware invokes req.setTimeout, res.setTimeout and next directly', () => {
  const calls = [];
  let nextCalled = false;
  const mw = extendedTimeout(123_456);
  mw(
    { setTimeout: (ms) => calls.push(['req', ms]) },
    { setTimeout: (ms) => calls.push(['res', ms]) },
    () => { nextCalled = true; }
  );
  assert.deepEqual(calls, [['req', 123_456], ['res', 123_456]]);
  assert.equal(nextCalled, true);
});

test('server.js mounts extendedTimeout before security, route registration and bootstrap()', () => {
  const src = fs.readFileSync(path.join(config.rootDir, 'src', 'server.js'), 'utf8');
  const idxStatic = src.indexOf('app.use(express.static(config.publicDir');
  const idxTimeouts = src.indexOf('registerExtendedTimeouts(app)');
  const idxSecurity = src.indexOf('app.use(securityHeaders)');
  const idxDownload = src.indexOf('registerDownloadRoutes(app)');
  const idxOpds = src.indexOf('registerOpdsRoutes(app');
  const idxOpdsV2 = src.indexOf('registerOpdsV2Routes(app');
  const idxUserApi = src.indexOf('registerUserApiRoutes(app');
  const idxBootstrap = src.indexOf('async function bootstrap()');

  assert.ok(idxTimeouts > 0, 'registerExtendedTimeouts(app) must be called in src/server.js');
  assert.ok(idxStatic < idxTimeouts, 'extended timeouts mount after public static assets');
  assert.ok(idxTimeouts < idxSecurity, 'extended timeouts mount before security/parsers/auth');
  assert.ok(idxTimeouts < idxDownload, 'extended timeouts mount before registerDownloadRoutes');
  assert.ok(idxTimeouts < idxOpds, 'extended timeouts mount before registerOpdsRoutes');
  assert.ok(idxTimeouts < idxOpdsV2, 'extended timeouts mount before registerOpdsV2Routes');
  assert.ok(idxTimeouts < idxUserApi, 'extended timeouts mount before registerUserApiRoutes');
  assert.ok(idxTimeouts < idxBootstrap, 'extended timeouts mount before bootstrap()');
  assert.equal(
    src.indexOf('function extendedTimeout', idxBootstrap),
    -1,
    'extendedTimeout must no longer be registered inside bootstrap() after app.listen()'
  );
});
