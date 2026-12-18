import test from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { sessionCookieOptions, secureCookieForRequest } from '../src/services/session-cookie.js';
import { oidcFlowCookieOptions } from '../src/services/oidc.js';

test('session cookie options honor SESSION_MAX_AGE_MS=0 and HTTP/HTTPS Secure rules', () => {
  const oldMaxAge = config.sessionMaxAgeMs;
  const oldSecure = config.sessionSecureCookie;
  try {
    config.sessionMaxAgeMs = 0;
    config.sessionSecureCookie = true;
    const http = { secure: false, protocol: 'http' };
    const https = { secure: true, protocol: 'https' };
    const unlimited = sessionCookieOptions(http);
    assert.equal(Object.hasOwn(unlimited, 'maxAge'), false, 'maxAge must be omitted, not passed as 0 (Express would emit Max-Age=0)');
    assert.equal(unlimited.secure, false, 'a Secure cookie must not be set over plain HTTP');
    assert.equal(sessionCookieOptions(https).secure, true);
    assert.equal(secureCookieForRequest(http), false);
    assert.equal(oidcFlowCookieOptions(http).secure, false, 'the OIDC flow cookie must also survive plain HTTP');
    assert.equal(oidcFlowCookieOptions(https).secure, true);

    config.sessionMaxAgeMs = 1234;
    assert.equal(sessionCookieOptions(http).maxAge, 1234);
  } finally {
    config.sessionMaxAgeMs = oldMaxAge;
    config.sessionSecureCookie = oldSecure;
  }
});
