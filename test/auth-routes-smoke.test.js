/**
 * Smoke test of the auth and profile routes registered by `src/routes/auth-routes.js`
 * with the REAL auth/profile templates and SQLite database.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import {
  initDb,
  db,
  createUser,
  setSetting, getMeta, deleteMeta,
  createPasswordResetToken,
  changePassword
} from '../src/db.js';
import { registerAuthRoutes } from '../src/routes/auth-routes.js';
import { mintDeviceToken } from '../src/services/device-tokens.js';
import { getUserContentLangs, setUserContentLangs } from '../src/user-content-langs.js';

const form = (obj) => new URLSearchParams(obj).toString();

test('auth and profile routes render templates and process forms', async (t) => {
  initDb();
  changePassword('admin', 'AdminPass123!');
  createUser({ username: 'alice', password: 'AlicePass123!' });
  createUser({ username: 'blockeduser', password: 'BlockedPass123!' });
  db.prepare('UPDATE users SET blocked = 1 WHERE username = ?').run('blockeduser');

  let currentUser = null;
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use((req, res, next) => {
    req.user = currentUser;
    req.csrfToken = 'test-csrf';
    next();
  });
  registerAuthRoutes(app, {
    getCachedStats: () => ({ totalBooks: 1, totalAuthors: 1, totalSeries: 0, totalGenres: 0, totalLanguages: 1 })
  });

  const server = await new Promise((resolve) => {
    const listener = http.createServer(app).listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  const postForm = (p, obj, headers = {}) => fetch(base + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
    body: form(obj),
    redirect: 'manual'
  });

  // Public auth GET pages
  for (const p of ['/login', '/login?reset=ok', '/login?oidc_error=OIDC_FAILED', '/admin/login', '/register', '/forgot-password', '/reset-password']) {
    const res = await fetch(base + p, { redirect: 'manual' });
    const body = await res.text();
    assert.equal(res.status, 200, `${p} -> ${res.status} ${body.slice(0, 300)}`);
    assert.ok(body.length > 150, `${p}: page looks empty`);
    assert.doesNotMatch(body, /Cannot read propert|is not a function|SQLITE_/i, `${p}: leaked internals`);
  }

  assert.equal(getMeta('admin_setup_pending'), '1');
  const admin = { username: 'admin', password: 'AdminPass123!' };
  for (const login of ['/login', '/admin/login']) {
    assert.equal((await postForm(login, admin)).headers.get('location'), '/admin/setup');
  }
  deleteMeta('admin_setup_pending');
  initDb();
  assert.equal((await postForm('/login', admin)).headers.get('location'), '/');
  assert.equal((await postForm('/admin/login', admin)).headers.get('location'), '/admin');

  // Login POST: invalid, blocked, valid
  assert.equal((await postForm('/login', { username: 'alice', password: 'wrong' })).status, 401);
  assert.equal((await postForm('/login', { username: 'blockeduser', password: 'BlockedPass123!' })).status, 403);
  const loginOk = await postForm('/login', { username: 'alice', password: 'AlicePass123!' });
  assert.equal(loginOk.status, 302);
  assert.equal(loginOk.headers.get('location'), '/');
  assert.ok((loginOk.headers.get('set-cookie') || '').includes('session='));

  // Admin login POST: non-admin rejected, admin accepted
  assert.equal((await postForm('/admin/login', { username: 'alice', password: 'AlicePass123!' })).status, 401);
  const adminOk = await postForm('/admin/login', { username: 'admin', password: 'AdminPass123!' });
  assert.equal(adminOk.status, 302);
  assert.equal(adminOk.headers.get('location'), '/admin');

  // Logout
  const logoutRes = await postForm('/logout', {});
  assert.equal(logoutRes.status, 302);
  assert.equal(logoutRes.headers.get('location'), '/');

  // Registration disabled -> enabled with invite -> success
  assert.equal((await postForm('/register', { username: 'bobby', password: 'BobPass123!' })).status, 200);
  setSetting('allow_registration', '1');
  setSetting('registration_invite_token', 'secret-invite');
  assert.equal((await postForm('/register', { username: 'bobby', password: 'BobPass123!', inviteToken: 'wrong' })).status, 403);
  const regOk = await postForm('/register', { username: 'bobby', password: 'BobPass123!', inviteToken: 'secret-invite' });
  assert.equal(regOk.status, 302);
  assert.equal(regOk.headers.get('location'), '/');
  assert.equal((await postForm('/register', { username: 'bobby', password: 'BobPass123!', inviteToken: 'secret-invite' })).status, 400);

  // Password reset token GET + POST
  const { token: resetToken } = createPasswordResetToken('bobby', 'bobby@example.com');
  assert.equal((await fetch(`${base}/reset-password?token=${encodeURIComponent(resetToken)}`)).status, 200);
  assert.equal((await postForm('/reset-password', { token: 'invalid', password: 'NewPass123!', confirmPassword: 'NewPass123!' })).status, 400);
  assert.equal((await postForm('/reset-password', { token: resetToken, password: 'NewPass123!', confirmPassword: 'OtherPass123!' })).status, 400);
  const resetOk = await postForm('/reset-password', { token: resetToken, password: 'NewPass123!', confirmPassword: 'NewPass123!' });
  assert.equal(resetOk.status, 302);
  assert.equal(resetOk.headers.get('location'), '/login?reset=ok');

  // Authenticated profile routes
  currentUser = { username: 'alice', role: 'user' };
  for (const p of ['/profile', '/profile?year=all', '/profile/settings', '/profile/settings?section=view']) {
    const res = await fetch(base + p, { redirect: 'manual' });
    const body = await res.text();
    assert.equal(res.status, 200, `${p} -> ${res.status} ${body.slice(0, 300)}`);
    assert.ok(body.length > 200, `${p}: page looks empty`);
  }

  const viewRedirect = await fetch(`${base}/profile/view?flash=ok`, { redirect: 'manual' });
  assert.equal(viewRedirect.status, 302);
  assert.equal(viewRedirect.headers.get('location'), '/profile/settings?section=view&flash=ok');

  // Profile forms
  assert.equal((await postForm('/profile/reading-goal', { year: '2026', goal: '24' })).status, 302);
  assert.equal((await postForm('/profile/email', { ereaderEmail: 'bad' })).status, 400);
  assert.equal((await postForm('/profile/email', { ereaderEmail: 'alice@kindle.com' })).status, 200);
  assert.equal((await postForm('/profile/account-email', { accountEmail: 'bad' })).status, 400);
  assert.equal((await postForm('/profile/account-email', { accountEmail: 'alice@example.com' })).status, 200);
  assert.equal((await postForm('/profile/kosync-password', {})).status, 200);
  assert.equal((await postForm('/profile/kosync-password/revoke', {})).status, 200);

  mintDeviceToken('alice', 'Test Phone');
  const accountPage = await fetch(`${base}/profile/settings?section=account`);
  assert.equal(accountPage.status, 200);
  assert.doesNotMatch(await accountPage.text(), /profile-device-list|profile\/devices|Test Phone/);

  setUserContentLangs('alice', ['zz']);
  const contentSettings = await fetch(`${base}/profile/settings?section=view`);
  const contentSettingsHtml = await contentSettings.text();
  assert.equal(contentSettings.status, 200);
  assert.match(contentSettingsHtml, /value="zz"[^>]*checked/, 'a saved absent language stays in the form');
  assert.equal((await postForm('/profile/content-langs', { contentLangs: 'ru,zz' })).status, 200);
  assert.ok(getUserContentLangs('alice').includes('zz'), 'submitting the checked absent language keeps it');
  assert.equal((await postForm('/profile/content-langs', { contentLangs: '' })).status, 200);
  assert.deepEqual(getUserContentLangs('alice'), [], 'unchecking the absent language clears it');
  setUserContentLangs('alice', []);
  assert.equal((await postForm('/profile/home-view', { view: 'list' })).status, 302);
  const catViewRes = await postForm('/profile/catalog-view', { view: 'list', next: '/catalog?q=test&view=grid' });
  assert.equal(catViewRes.status, 302);
  assert.equal(catViewRes.headers.get('location'), '/catalog?q=test');

  const layoutJson = await postForm('/profile/home-layout', { order: 'continue,novinki' }, { Accept: 'application/json' });
  assert.equal(layoutJson.status, 200);
  assert.deepEqual(await layoutJson.json(), { ok: true });
  assert.equal((await postForm('/profile/home-layout', { show: 'continue', move: 'continue:down' })).status, 200);
  assert.equal((await postForm('/profile/home-layout', { reset: '1' })).status, 200);

  assert.equal((await postForm('/profile/view', { homeView: 'grid', catalogView: 'grid', downloadFormat: 'fb2', hideRead: '1' })).status, 200);

  assert.equal((await postForm('/profile/password', {
    currentPassword: 'wrong', newPassword: 'AliceNew123!', confirmPassword: 'AliceNew123!'
  })).status, 400);
  assert.equal((await postForm('/profile/password', {
    currentPassword: 'AlicePass123!', newPassword: 'AliceNew123!', confirmPassword: 'Mismatch123!'
  })).status, 400);
  assert.equal((await postForm('/profile/password', {
    currentPassword: 'AlicePass123!', newPassword: 'AliceNew123!', confirmPassword: 'AliceNew123!'
  })).status, 200);

  assert.equal((await fetch(`${base}/profile/telegram/link`, { redirect: 'manual' })).status, 302);
  assert.equal((await postForm('/profile/telegram/digest', { digest: '1' })).status, 302);
  assert.equal((await postForm('/profile/telegram/unlink', {})).status, 302);
});
