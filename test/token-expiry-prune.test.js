import test from 'node:test';
import assert from 'node:assert/strict';
import {
  initDb, db, createUser, deleteUser, setUserAccountEmail, createPasswordResetToken
} from '../src/db.js';

test('expired password-reset tokens stored as ISO timestamps are pruned', () => {
  initDb();
  const userA = 'expired_iso_token_a';
  const userB = 'expired_iso_token_b';
  for (const name of [userA, userB]) {
    try { deleteUser(name); } catch { /* absent */ }
    createUser({ username: name, password: 'TokenExpiry1!' });
  }
  try {
    setUserAccountEmail(userB, 'token-expiry-b@example.com');
    const expired = new Date(Date.now() - 60_000).toISOString();
    db.prepare('INSERT INTO password_reset_tokens(token, username, expires_at) VALUES(?, ?, ?)')
      .run('expired-iso-token-value', userA, expired);
    createPasswordResetToken(userB);
    assert.equal(
      db.prepare('SELECT COUNT(*) AS c FROM password_reset_tokens WHERE token = ?').get('expired-iso-token-value').c,
      0,
      'an ISO expiry in the past must be pruned by the next token creation'
    );
  } finally {
    try { deleteUser(userA); } catch { /* absent */ }
    try { deleteUser(userB); } catch { /* absent */ }
  }
});
