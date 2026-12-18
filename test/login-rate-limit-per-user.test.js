import test from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import {
  clearLoginAttempts, isRateLimited, registerFailedLogin
} from '../src/services/rate-limiter.js';

test('a successful login for another account does not clear the per-username login lockout', () => {
  const req = { ip: '203.0.113.77' };
  clearLoginAttempts(req);
  clearLoginAttempts(req, 'admin');
  clearLoginAttempts(req, 'alice');
  try {
    for (let i = 0; i < config.loginMaxAttempts - 1; i += 1) registerFailedLogin(req, 'admin');
    assert.equal(isRateLimited(req, 'admin'), false);
    assert.equal(isRateLimited(req, 'alice'), false);
    clearLoginAttempts(req, 'alice'); // attacker logs into their own account successfully
    assert.equal(isRateLimited(req, 'admin'), false);
    registerFailedLogin(req, 'bob');
    assert.equal(isRateLimited(req, 'alice'), false,
      'a successful login clears the shared IP bucket so one typo does not immediately lock the IP');
    registerFailedLogin(req, 'admin');
    assert.equal(isRateLimited(req, 'admin'), true,
      'admin must be locked after the next failure, not reset by alice logging in');
  } finally {
    clearLoginAttempts(req);
    clearLoginAttempts(req, 'admin');
    clearLoginAttempts(req, 'alice');
  }
});

test('flooding username buckets cannot disable failure counting for admin', () => {
  const req = { ip: '203.0.113.88' };
  clearLoginAttempts(req);
  try {
    for (let i = 0; i < 10_500; i += 1) {
      registerFailedLogin(req, `flood-user-${i}`);
      if ((i + 1) % 9 === 0) clearLoginAttempts(req, 'attacker-own');
    }
    clearLoginAttempts(req, 'attacker-own'); // clears the IP bucket, like the attacker's own success
    for (let i = 0; i < config.loginMaxAttempts; i += 1) registerFailedLogin(req, 'admin');
    assert.equal(isRateLimited(req, 'admin'), true,
      'admin failures must still be counted after the username-bucket map is flooded');
  } finally {
    clearLoginAttempts(req);
    clearLoginAttempts(req, 'admin');
  }
});
