import test from 'node:test';
import assert from 'node:assert/strict';
import {
  initDb, db, createUser, setUserEreaderEmail, setUserAccountEmail,
  getEreaderEmail, getUserByResetEmail
} from '../src/db.js';

test('e-reader email is normalized and unique across account and e-reader fields', () => {
  initDb();
  const a = 'ereader_unique_a';
  const b = 'ereader_unique_b';
  createUser({ username: a, password: 'EreaderUnique1!' });
  createUser({ username: b, password: 'EreaderUnique1!' });

  setUserEreaderEmail(a, 'Shared@Example.com');
  assert.equal(getEreaderEmail(a), 'shared@example.com', 'stored normalized');
  assert.throws(() => setUserEreaderEmail(b, 'SHARED@example.com'), /Email already in use/);
  assert.throws(() => setUserAccountEmail(b, 'shared@example.com'), /Email already in use/,
    'account email cannot collide with another user e-reader email');

  setUserEreaderEmail(b, 'b-reader@example.com');
  assert.throws(() => setUserAccountEmail(a, 'b-reader@example.com'), /Email already in use/,
    'e-reader email cannot collide with another user account email');
  assert.throws(() => setUserEreaderEmail(b, 'not-an-email'), /Invalid email/);

  assert.equal(getUserByResetEmail('shared@example.com')?.username, a);
  // Legacy duplicate data bypassing the setter must be treated as ambiguous, not first-match.
  db.prepare('UPDATE users SET ereader_email = ? WHERE username = ?').run('shared@example.com', b);
  assert.equal(getUserByResetEmail('SHARED@example.com'), null);
  db.prepare('UPDATE users SET ereader_email = ? WHERE username = ?').run('b-reader@example.com', b);
  assert.equal(getUserByResetEmail('shared@example.com')?.username, a);
});
