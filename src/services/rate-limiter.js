/**
 * In-memory rate limiter for login attempts.
 * Tracks attempts per client IP with configurable window and max attempts.
 */
import crypto from 'node:crypto';
import { config } from '../config.js';

const loginAttempts = new Map();
const loginUserAttempts = new Map();
const MAX_USER_LOGIN_BUCKETS = 4096;
const passwordResetAttempts = new Map();
const pairingRedeemAttempts = new Map();
const MAX_TRACKED_CLIENTS = 10_000;

/** Extract a client identifier from the request.
 *  When trust-proxy is off, req.ip is the raw socket address.
 *  X-Forwarded-For is NOT used as fallback — it is trivially spoofable. */
export function getClientKey(req) {
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function getUserLoginKey(req, username = '') {
  const user = String(username || '').trim();
  if (!user) return '';
  const hash = crypto.createHash('sha256').update(user).digest('hex').slice(0, 32);
  return `${getClientKey(req)}\u0000user:${hash}`;
}

function getLoginAttemptState(key) {
  const now = Date.now();
  const existing = loginAttempts.get(key);
  if (!existing || now - existing.firstAttemptAt > config.loginWindowMs) {
    const fresh = { count: 0, firstAttemptAt: now };
    loginAttempts.set(key, fresh);
    return fresh;
  }
  return existing;
}

export function isRateLimited(req, username = '') {
  const isLimited = (map, key) => {
    const state = map.get(key);
    return Boolean(state && Date.now() - state.firstAttemptAt <= config.loginWindowMs && state.count >= config.loginMaxAttempts);
  };
  if (isLimited(loginAttempts, getClientKey(req))) return true;
  const userKey = getUserLoginKey(req, username);
  return Boolean(userKey && isLimited(loginUserAttempts, userKey));
}

export function registerFailedLogin(req, username = '') {
  // The IP counter is always recorded, even when the user-bucket map is full.
  if (loginAttempts.size > MAX_TRACKED_CLIENTS) {
    pruneExpiredEntries();
    if (loginAttempts.size > MAX_TRACKED_CLIENTS) {
      const oldest = loginAttempts.keys().next().value;
      if (oldest !== undefined) loginAttempts.delete(oldest);
    }
  }
  const ipState = getLoginAttemptState(getClientKey(req));
  ipState.count += 1;
  loginAttempts.set(getClientKey(req), ipState);
  const userKey = getUserLoginKey(req, username);
  if (userKey) {
    if (!loginUserAttempts.has(userKey) && loginUserAttempts.size >= MAX_USER_LOGIN_BUCKETS) {
      pruneExpiredEntries();
      if (loginUserAttempts.size >= MAX_USER_LOGIN_BUCKETS) {
        const oldest = loginUserAttempts.keys().next().value;
        if (oldest !== undefined) loginUserAttempts.delete(oldest);
      }
    }
    const userState = getAttemptState(loginUserAttempts, userKey);
    userState.count += 1;
    loginUserAttempts.set(userKey, userState);
  }
}

export function clearLoginAttempts(req, username = '') {
  loginAttempts.delete(getClientKey(req));
  const userKey = getUserLoginKey(req, username);
  if (userKey) loginUserAttempts.delete(userKey);
}

function getAttemptState(map, key) {
  const now = Date.now();
  const existing = map.get(key);
  if (!existing || now - existing.firstAttemptAt > config.loginWindowMs) {
    const fresh = { count: 0, firstAttemptAt: now };
    map.set(key, fresh);
    return fresh;
  }
  return existing;
}

function registerAttempt(map, key) {
  if (map.size > MAX_TRACKED_CLIENTS) {
    pruneExpiredEntries();
    if (map.size > MAX_TRACKED_CLIENTS) return;
  }
  const state = getAttemptState(map, key);
  state.count += 1;
  map.set(key, state);
}

export function isPasswordResetRateLimited(req) {
  const state = passwordResetAttempts.get(getClientKey(req));
  if (!state || Date.now() - state.firstAttemptAt > config.loginWindowMs) return false;
  return state.count >= config.loginMaxAttempts;
}

export function registerPasswordResetAttempt(req) {
  registerAttempt(passwordResetAttempts, getClientKey(req));
}

export function isPairingRedeemRateLimited(req) {
  const state = pairingRedeemAttempts.get(getClientKey(req));
  if (!state || Date.now() - state.firstAttemptAt > config.loginWindowMs) return false;
  return state.count >= config.loginMaxAttempts;
}

export function registerPairingRedeemAttempt(req) {
  registerAttempt(pairingRedeemAttempts, getClientKey(req));
}

/** Remove expired entries. Called periodically and on overflow. */
export function pruneExpiredEntries() {
  const now = Date.now();
  for (const [key, state] of loginAttempts) {
    if (now - state.firstAttemptAt > config.loginWindowMs) {
      loginAttempts.delete(key);
    }
  }
  for (const [key, state] of loginUserAttempts) {
    if (now - state.firstAttemptAt > config.loginWindowMs) loginUserAttempts.delete(key);
  }
  for (const [key, state] of passwordResetAttempts) {
    if (now - state.firstAttemptAt > config.loginWindowMs) {
      passwordResetAttempts.delete(key);
    }
  }
  for (const [key, state] of pairingRedeemAttempts) {
    if (now - state.firstAttemptAt > config.loginWindowMs) {
      pairingRedeemAttempts.delete(key);
    }
  }
}
