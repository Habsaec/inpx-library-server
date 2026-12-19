import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { config } from '../src/config.js';
import { initDb, createUser, deleteUser } from '../src/db.js';
import { requireApiAuth } from '../src/middleware/auth.js';
import { clearLoginAttempts, isRateLimited } from '../src/services/rate-limiter.js';

test('failed Basic-auth passwords count toward the target username bucket, not only the IP', async (t) => {
  initDb();
  const user = 'basic-rate-limit-user';
  const password = 'BasicRatePass1!';
  try { deleteUser(user); } catch { /* absent */ }
  createUser({ username: user, password, role: 'user' });
  const prevMax = config.loginMaxAttempts;
  config.loginMaxAttempts = 2;
  const ip = '203.0.113.7';
  clearLoginAttempts({ ip }, user);
  clearLoginAttempts({ ip }, 'attacker-other-account');
  const app = express();
  app.set('trust proxy', true);
  app.get('/api/probe', requireApiAuth, (_req, res) => res.json({ ok: true }));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => {
    config.loginMaxAttempts = prevMax;
    clearLoginAttempts({ ip }, user);
    clearLoginAttempts({ ip }, 'attacker-other-account');
    server.close();
    try { deleteUser(user); } catch { /* absent */ }
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const basic = (name, pass) => `Basic ${Buffer.from(`${name}:${pass}`).toString('base64')}`;
  const hit = async (name, pass) => fetch(`${base}/api/probe`, {
    headers: { Authorization: basic(name, pass), 'X-Forwarded-For': ip },
  });

  assert.equal((await hit(user, 'wrong-one')).status, 401);
  // The attacker's own successful login clears their bucket and the shared IP bucket,
  // but must not clear the per-user bucket for the victim account.
  clearLoginAttempts({ ip }, 'attacker-other-account');
  assert.equal(isRateLimited({ ip }, user), false);
  assert.equal((await hit(user, 'wrong-two')).status, 401);
  assert.equal(isRateLimited({ ip }, user), true);
  assert.equal((await hit(user, password)).status, 401, 'correct password must not bypass the exhausted username bucket');
});
