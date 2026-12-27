import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import cookieParser from 'cookie-parser';

import {
  initDb,
  getSetting,
  setSetting,
  createUser,
  upsertUser,
  updateUser,
  changePassword,
  deleteUser,
  createPasswordResetToken,
  completePasswordReset
} from '../src/db.js';
import { runWithLocaleLang, translateKnownErrorMessage } from '../src/i18n.js';
import { registerAdminRoutes } from '../src/routes/admin.js';
import * as templates from '../src/templates.js';

initDb();

const USER_A = 'pwpolicy_user_a';
const USER_B = 'pwpolicy_user_b';
const ADMIN_U = 'pwpolicy_admin_u';

function cleanup() {
  setSetting('relaxed_user_passwords', '0');
  for (const name of [USER_A, USER_B, ADMIN_U]) {
    try { deleteUser(name); } catch { /* ignore */ }
  }
}

test('strict password policy applies by default for regular users', () => {
  cleanup();
  try {
    assert.throws(() => createUser({ username: USER_A, password: 'abcd' }), /не менее 8 символов/);
    assert.throws(() => createUser({ username: USER_A, password: 'abcdefgh' }), /заглавную букву/);
    assert.throws(() => createUser({ username: USER_A, password: 'Abcdefgh' }), /одну цифру/);

    const created = createUser({ username: USER_A, password: 'UserPass1' });
    assert.equal(created.username, USER_A);
  } finally {
    cleanup();
  }
});

test('relaxed_user_passwords allows 4+ ASCII passwords for regular users across all user flows', () => {
  cleanup();
  try {
    setSetting('relaxed_user_passwords', '1');

    // Too short (< 4) and non-ASCII are still rejected.
    assert.throws(() => createUser({ username: USER_A, password: 'abc' }), /не менее 4 символов/);
    assert.throws(() => createUser({ username: USER_A, password: 'пароль' }), /латинские буквы/);

    // 4+ ASCII without case/digit requirements succeeds on self-registration.
    const created = createUser({ username: USER_A, password: 'pass' });
    assert.equal(created.username, USER_A);

    // Profile password change succeeds with 4-char digits/symbols.
    assert.doesNotThrow(() => changePassword(USER_A, '1234'));
    assert.doesNotThrow(() => changePassword(USER_A, '!!!!'));

    // Password reset succeeds with relaxed password for regular user.
    const { token } = createPasswordResetToken(USER_A, 'usera@example.com');
    const resetRes = completePasswordReset(token, 'abcd');
    assert.equal(resetRes?.username, USER_A);

    // Admin upsertUser / updateUser for role=user allow relaxed passwords.
    const upserted = upsertUser({ username: USER_B, password: 'test', role: 'user' });
    assert.equal(upserted.username, USER_B);
    assert.doesNotThrow(() => updateUser({ username: USER_B, password: '9999', role: 'user' }));
  } finally {
    cleanup();
  }
});

test('admin accounts always enforce strict password rules even when relaxed_user_passwords=1', () => {
  cleanup();
  try {
    setSetting('relaxed_user_passwords', '1');

    assert.throws(() => upsertUser({ username: ADMIN_U, password: 'pass', role: 'admin' }), /не менее 8 символов/);
    assert.throws(() => upsertUser({ username: ADMIN_U, password: 'adminpass', role: 'admin' }), /заглавную букву/);

    const admin = upsertUser({ username: ADMIN_U, password: 'AdminPass1', role: 'admin' });
    assert.equal(admin.role, 'admin');

    assert.throws(() => changePassword(ADMIN_U, 'pass'), /не менее 8 символов/);
    assert.throws(() => updateUser({ username: ADMIN_U, password: 'pass', role: 'admin' }), /не менее 8 символов/);

    const { token } = createPasswordResetToken(ADMIN_U, 'admin@example.com');
    assert.throws(() => completePasswordReset(token, 'pass'), /не менее 8 символов/);
  } finally {
    cleanup();
  }
});

test('known error translation handles relaxed min-length error in ru and en', () => {
  const ruMsg = runWithLocaleLang('ru', () => translateKnownErrorMessage('Пароль должен быть не менее 4 символов'));
  const enMsg = runWithLocaleLang('en', () => translateKnownErrorMessage('Пароль должен быть не менее 4 символов'));
  assert.equal(ruMsg, 'Пароль должен быть не менее 4 символов');
  assert.equal(enMsg, 'Password must be at least 4 characters');
});

test('POST /admin/settings/password-policy toggles relaxed_user_passwords and renders on /admin/users', async () => {
  cleanup();
  const noop = () => {};
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use(cookieParser());
  app.use((req, res, next) => { req.user = { username: 'smokeadmin', role: 'admin' }; next(); });
  registerAdminRoutes(app, {
    operationsState: {
      reindexRunning: false, repairRunning: false, ftsRebuildRunning: false, sidecarRunning: false,
      sourceDeleteRunning: false, dupCleanRunning: false, dupCleanProgress: null,
      lastReindexRequestedAt: null, lastFtsRebuildRequestedAt: null, lastSidecarRequestedAt: null,
      lastSourceDeleteRequestedAt: null, lastRestartRequestedAt: null, lastStopRequestedAt: null
    },
    getOperationsSnapshot: () => ({
      db: { sizeBytes: 0, sizeLabel: '0 B' },
      inpx: { present: false },
      memory: { rssBytes: 0 },
      queues: {}
    }),
    getServiceValidation: () => ({ checks: {}, ok: true }),
    getCachedStats: () => ({ totalBooks: 0, totalAuthors: 0, totalSeries: 0, totalGenres: 0, totalLanguages: 0 }),
    clearBookDetailsCache: () => 0,
    getDetailsFull: async () => null,
    buildPublicSettingsExport: () => ({}),
    runRepairMetadata: () => false,
    bookFlibustaSidecarEffective: () => false,
    gracefulExit: noop,
    setAllowAnonymousDownload: noop,
    setSiteName: noop,
    restartTelegramBot: async () => {},
    isTelegramBotRunning: () => false,
    templates
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const resEnable = await fetch(`${base}/admin/settings/password-policy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'enabled=1',
      redirect: 'manual'
    });
    assert.equal(resEnable.status, 302);
    assert.equal(getSetting('relaxed_user_passwords'), '1');

    const page = await fetch(`${base}/admin/users`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /\/admin\/settings\/password-policy/);

    const resDisable = await fetch(`${base}/admin/settings/password-policy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'enabled=0',
      redirect: 'manual'
    });
    assert.equal(resDisable.status, 302);
    assert.equal(getSetting('relaxed_user_passwords'), '0');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    cleanup();
  }
});
