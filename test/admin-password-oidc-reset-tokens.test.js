import test from 'node:test';
import assert from 'node:assert/strict';
import {
  initDb, db, createUser, createOidcUser, getUserByUsername, changePassword, updateUser,
  createPasswordResetToken, validatePasswordResetToken, upsertUser,
  revokeOtherPasswordResetTokens, deletePasswordResetToken
} from '../src/db.js';
import { verifyPassword } from '../src/auth.js';

test('admin updateUser setting a password for an OIDC account enables local password flags and revokes reset tokens', () => {
  initDb();
  const username = 'oidc_adminreset_probe';
  createOidcUser({ preferredUsername: username, email: 'oidc-adminreset@example.com', providerUserId: 'sub-adminreset-1' });
  assert.equal(Number(getUserByUsername(username).hasLocalPassword), 0);
  const reset = createPasswordResetToken(username, 'oidc-adminreset@example.com');
  assert.ok(validatePasswordResetToken(reset.token), 'token exists before admin reset');

  updateUser({ username, password: 'AdminSetPass1!', role: 'user' });
  const after = getUserByUsername(username);
  assert.equal(Number(after.hasLocalPassword), 1, 'admin-set password must flip has_local_password');
  assert.equal(validatePasswordResetToken(reset.token), null, 'admin password reset must revoke old reset tokens');
});

test('changePassword revokes outstanding password reset tokens for that user only', () => {
  initDb();
  const victim = 'reset_token_victim';
  const other = 'reset_token_other';
  createUser({ username: victim, password: 'OldPassword1!' });
  createUser({ username: other, password: 'OtherPassword1!' });
  const victimToken = createPasswordResetToken(victim, 'victim@example.com');
  const otherToken = createPasswordResetToken(other, 'other@example.com');
  assert.ok(validatePasswordResetToken(victimToken.token));
  changePassword(victim, 'NewPassword1!');
  assert.equal(validatePasswordResetToken(victimToken.token), null, 'pre-change reset link must stop working');
  assert.ok(validatePasswordResetToken(otherToken.token), 'another user token is left alone');
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM password_reset_tokens WHERE username = ?').get(victim).c, 0);
});

test('upsertUser password reset bumps session generation, enables local password and revokes reset tokens', () => {
  initDb();
  const username = 'upsert_reset_probe';
  createUser({ username, password: 'OldUpsertPass1!' });
  const before = getUserByUsername(username);
  assert.equal(Number(before.hasLocalPassword), 1);
  const reset = createPasswordResetToken(username, 'upsert-reset@example.com');
  upsertUser({ username, password: 'NewUpsertPass1!', role: 'user' });
  const after = getUserByUsername(username);
  assert.notEqual(after.sessionGen, before.sessionGen, 'CLI password reset must invalidate old sessions');
  assert.equal(verifyPassword('NewUpsertPass1!', after.passwordHash), true);
  assert.equal(Number(after.hasLocalPassword), 1);
  assert.equal(validatePasswordResetToken(reset.token), null, 'old reset links must be revoked');
});

test('a replacement reset link revokes the old one only after confirmed delivery', () => {
  initDb();
  const username = 'reset_link_delivery_user';
  createUser({ username, password: 'ResetLinkPass1!' });
  const first = createPasswordResetToken(username, 'reset-link-delivery@example.com');
  const second = createPasswordResetToken(username, 'reset-link-delivery@example.com');
  assert.ok(validatePasswordResetToken(first.token), 'undelivered replacement must not destroy the old link');
  assert.ok(validatePasswordResetToken(second.token));
  revokeOtherPasswordResetTokens(username, second.token);
  assert.equal(validatePasswordResetToken(first.token), null, 'confirmed delivery revokes older links');
  assert.ok(validatePasswordResetToken(second.token));
  deletePasswordResetToken(second.token);
  assert.equal(validatePasswordResetToken(second.token), null);
});
