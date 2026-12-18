import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import cookieParser from 'cookie-parser';
import { initDb, db, createUser, getUserByUsername } from '../src/db.js';
import { verifyPassword } from '../src/auth.js';
import { registerLiteRoutes } from '../src/routes/lite.js';
import { attachSessionUser, csrfGuard } from '../src/middleware/auth.js';
import { createSessionValue } from '../src/services/session.js';

function csrfFrom(html) {
  const match = /name="_csrf" value="([0-9a-f]+)"/.exec(html);
  assert.ok(match, 'page must render a CSRF hidden field');
  return match[1];
}

test('an OIDC-provisioned lite user can set the first local password with a fresh CSRF token', async (t) => {
  initDb();
  const username = 'lite_oidc_password_user';
  createUser({ username, password: 'InitialLocal1!' });
  db.prepare('UPDATE users SET has_local_password = 0 WHERE username = ?').run(username);
  const app = express();
  app.use(cookieParser());
  app.use(express.urlencoded({ extended: false }));
  app.use(attachSessionUser);
  app.use(csrfGuard);
  registerLiteRoutes(app, { getCachedStats: () => ({}) });
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const user = getUserByUsername(username);
  const cookie = `session=${encodeURIComponent(createSessionValue(username, user.sessionGen || 0))}`;

  const settingsRes = await fetch(`${base}/lite/profile/settings`, { headers: { Cookie: cookie } });
  assert.equal(settingsRes.status, 200);
  const before = await settingsRes.text();
  assert.ok(!before.includes('name="currentPassword"'), 'the first-password form must not require currentPassword');
  assert.ok(before.includes('name="newPassword"'));
  const oldCsrf = csrfFrom(before);

  const res = await fetch(`${base}/lite/profile/password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
    body: new URLSearchParams({ _csrf: oldCsrf, currentPassword: '', newPassword: 'FirstLocalPass1!', confirmPassword: 'FirstLocalPass1!' }).toString()
  });
  assert.equal(res.status, 200);
  const after = getUserByUsername(username);
  assert.equal(Number(after.hasLocalPassword), 1);
  assert.equal(verifyPassword('FirstLocalPass1!', after.passwordHash), true);
  const page = await res.text();
  assert.ok(page.includes('name="currentPassword"'), 'after setting, the normal change-password form is shown');
  const freshCookie = (res.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(freshCookie.startsWith('session='), 'a new session cookie is issued after the password change');
  const freshCsrf = csrfFrom(page);
  assert.notEqual(freshCsrf, oldCsrf, 'the response must use the CSRF token bound to the new session_gen');

  const accountEmailBody = (csrf) => new URLSearchParams({ _csrf: csrf, accountEmail: 'oidc-lite@example.com' }).toString();
  const stale = await fetch(`${base}/lite/profile/account-email`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: freshCookie },
    body: accountEmailBody(oldCsrf)
  });
  assert.equal(stale.status, 403, 'the old-generation CSRF token must be rejected');
  const fresh = await fetch(`${base}/lite/profile/account-email`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: freshCookie },
    body: accountEmailBody(freshCsrf)
  });
  assert.equal(fresh.status, 200, 'the fresh CSRF token from the password-change response must work with the new cookie');
});
