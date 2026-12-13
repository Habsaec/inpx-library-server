/**
 * A deleted account must not hand its still-signed cookie to a re-created user with the same name.
 * `session_gen` starts at 0 for everyone; randomize it on creation so the old MAC stops matching.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { initDb, createUser, deleteUser, getUserByUsername } from '../src/db.js';
import { createSessionValue } from '../src/services/session.js';
import { getSessionUser, invalidateSessionUserCache } from '../src/middleware/auth.js';

initDb();

test('a session cookie from a deleted user cannot reopen a re-created account', () => {
  const username = `recreated_${Date.now().toString(36)}`;
  const password = 'ValidPass123!';
  createUser({ username, password });
  const first = getUserByUsername(username);
  assert.ok(first.sessionGen > 0, 'new accounts get a non-zero session generation');
  const oldCookie = createSessionValue(username, first.sessionGen);
  const req = { cookies: { session: oldCookie } };
  assert.equal(getSessionUser(req)?.username, username, 'the freshly issued cookie works');

  deleteUser(username);
  invalidateSessionUserCache(username);
  createUser({ username, password });
  const second = getUserByUsername(username);
  assert.notEqual(second.sessionGen, first.sessionGen);
  assert.equal(getSessionUser(req), null, 'the old cookie no longer authenticates');

  deleteUser(username);
  invalidateSessionUserCache(username);
});
