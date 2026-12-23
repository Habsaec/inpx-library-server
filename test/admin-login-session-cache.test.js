import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import cookieParser from 'cookie-parser';
import { initDb, getUserByUsername, changePassword } from '../src/db.js';
import { createSessionValue } from '../src/services/session.js';
import { getSessionUser } from '../src/middleware/auth.js';
import { registerAuthRoutes } from '../src/routes/auth-routes.js';

test('/admin/login invalidates the cached session user before issuing a fresh cookie', async (t) => {
  initDb();
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use(cookieParser());
  registerAuthRoutes(app, { getCachedStats: () => ({}) });
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  const before = getUserByUsername('admin');
  assert.ok(before, 'bootstrap admin exists');
  const oldCookie = createSessionValue('admin', before.sessionGen || 0);
  assert.equal(getSessionUser({ cookies: { session: oldCookie } })?.username, 'admin', 'session user cache warmed');

  // Like scripts/reset-admin.js or another cluster worker: DB session_gen changes without this cache.
  changePassword('admin', 'NewAdminPass1!');
  const afterDb = getUserByUsername('admin');
  assert.notEqual(afterDb.sessionGen, before.sessionGen, 'password change bumped session_gen');

  const loginRes = await fetch(`${base}/admin/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: 'admin', password: 'NewAdminPass1!' }).toString()
  });
  assert.equal(loginRes.status, 302);
  assert.equal(loginRes.headers.get('location'), '/admin/setup');
  const setCookie = loginRes.headers.get('set-cookie') || '';
  const newCookie = /(?:^|;\s*)session=([^;]+)/.exec(setCookie)?.[1] || '';
  assert.ok(newCookie, 'a fresh session cookie was issued');

  assert.equal(
    getSessionUser({ cookies: { session: decodeURIComponent(newCookie) } })?.username,
    'admin',
    'fresh admin cookie is accepted immediately, without waiting for the 20 s cache TTL'
  );
  assert.equal(
    getSessionUser({ cookies: { session: oldCookie } }),
    null,
    'stale cached session row was dropped, so the previous-generation cookie is rejected'
  );
});
