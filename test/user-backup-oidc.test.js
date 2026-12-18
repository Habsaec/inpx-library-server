import test from 'node:test';
import assert from 'node:assert/strict';
import {
  initDb, db, createUser, deleteUser, getUserByUsername,
  createOidcUser, getOauthUser, linkOauthUser, resolveOrProvisionOidcUser
} from '../src/db.js';
import { exportUsersBackup, importUsersBackup } from '../src/services/user-backup.js';

test('users backup exports and restores OIDC provider links without stealing existing identities', () => {
  initDb();
  const OIDC_USER = 'oidc_backup_probe';
  const EMAIL = 'oidc-backup-probe@example.com';
  const SUB = 'sub-backup-probe-1';
  const user = createOidcUser({ preferredUsername: OIDC_USER, email: EMAIL, displayName: 'OIDC Probe', providerUserId: SUB });
  assert.equal(user.username, OIDC_USER);
  assert.equal(Number(user.hasLocalPassword), 0);

  const payload = exportUsersBackup();
  const row = payload.users.find((item) => item.username === OIDC_USER);
  assert.ok(row, 'OIDC user is exported');
  assert.equal(row.oauthLinks.length, 1);
  assert.equal(row.oauthLinks[0].providerUserId, SUB);
  assert.equal(row.oauthLinks[0].email, EMAIL);
  assert.equal(row.oauthLinks[0].displayName, 'OIDC Probe');

  deleteUser(OIDC_USER);
  assert.equal(getOauthUser(row.oauthLinks[0].provider, SUB), undefined);
  const summary = importUsersBackup(payload);
  assert.ok(summary.created >= 1);
  assert.equal(summary.oauthLinks, 1);
  const restoredLink = getOauthUser(row.oauthLinks[0].provider, SUB);
  assert.equal(restoredLink?.username, OIDC_USER);
  const resolved = resolveOrProvisionOidcUser({ sub: SUB, email: EMAIL, email_verified: true });
  assert.equal(resolved.username, OIDC_USER);
  assert.equal(Number(resolved.hasLocalPassword), 0);

  // An identity already linked to another account must never be reassigned by an import.
  deleteUser(OIDC_USER);
  const owner = 'oidc_backup_identity_owner';
  createUser({ username: owner, password: 'IdentityOwner1!' });
  linkOauthUser({ provider: row.oauthLinks[0].provider, providerUserId: SUB, username: owner, email: '', displayName: '' });
  const second = importUsersBackup(payload);
  assert.ok(second.created >= 1);
  assert.equal(second.oauthLinks, 0);
  assert.equal(getOauthUser(row.oauthLinks[0].provider, SUB)?.username, owner);
  assert.equal(getUserByUsername(OIDC_USER)?.username, OIDC_USER);
  assert.ok(db.prepare('SELECT 1 FROM users WHERE username = ?').get(owner));
});

test('importing a backup never attaches new OAuth identities to an already existing account', () => {
  initDb();
  const existing = 'existing_local_admin';
  createUser({ username: existing, password: 'ExistingAdmin1!', role: 'admin' });
  assert.equal(getOauthUser('oidc', 'attacker-sub-existing'), undefined);
  const summary = importUsersBackup({
    version: 1,
    users: [{
      username: existing,
      passwordHash: 'not-used',
      role: 'user',
      oauthLinks: [{ provider: 'oidc', providerUserId: 'attacker-sub-existing', email: 'attacker@example.com' }]
    }]
  });
  assert.equal(summary.skipped, 1);
  assert.equal(summary.oauthLinks, 0);
  assert.equal(getOauthUser('oidc', 'attacker-sub-existing'), undefined,
    'a backup must not bind an OIDC identity to an existing local account');
});
