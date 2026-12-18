import { config } from '../config.js';

/** HTTPS behind a trusted reverse proxy (`req.secure`/protocol already accounts for TRUST_PROXY). */
export function requestIsHttps(req) {
  return Boolean(req?.secure || req?.protocol === 'https');
}

/** Whether a cookie may carry Secure for this request (never on plain-HTTP LAN, the browser drops it). */
export function secureCookieForRequest(req) {
  return Boolean(config.sessionSecureCookie) && requestIsHttps(req);
}

/**
 * Shared session cookie options for every login path (password, OIDC, lite, register, change password).
 * `SESSION_MAX_AGE_MS=0` means no server-side limit: omit maxAge instead of passing 0, which Express
 * turns into `Max-Age=0; Expires=now` and the browser deletes the cookie immediately.
 */
export function sessionCookieOptions(req) {
  const options = {
    httpOnly: true,
    sameSite: 'lax',
    secure: secureCookieForRequest(req)
  };
  const maxAge = Number(config.sessionMaxAgeMs);
  if (maxAge > 0) options.maxAge = maxAge;
  return options;
}
