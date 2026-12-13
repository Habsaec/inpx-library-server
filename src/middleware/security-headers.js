import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';

const cspNonceStore = new AsyncLocalStorage();
const CSP_NONCE_PLACEHOLDER = '__INPX_CSP_NONCE__';

/**
 * Returns the per-request CSP nonce (base64) for the current async execution context,
 * or an empty string when called outside an HTTP request (e.g. unit tests).
 */
export function getCspNonce() {
  return cspNonceStore.getStore() || '';
}

/**
 * Returns ` nonce="<value>"` when inside a request with a CSP nonce, or `""` otherwise.
 */
export function cspNonceAttr() {
  const nonce = getCspNonce();
  return nonce ? ` nonce="${nonce}"` : '';
}

/**
 * Renders HTML into a request-independent cache string using a nonce placeholder,
 * which `injectCspNonce` later replaces with the active request's nonce.
 */
export function renderWithCspNoncePlaceholder(fn) {
  return cspNonceStore.run(CSP_NONCE_PLACEHOLDER, fn);
}

/**
 * Substitutes the cached nonce placeholder with the current request's CSP nonce attribute.
 */
export function injectCspNonce(html) {
  return String(html || '').replaceAll(` nonce="${CSP_NONCE_PLACEHOLDER}"`, cspNonceAttr());
}

/**
 * Security headers middleware.
 * Sets CSP (with per-request script nonce, no 'unsafe-inline' for scripts),
 * X-Content-Type-Options, X-Frame-Options, etc.
 */
export function securityHeaders(req, res, next) {
  const nonce = crypto.randomBytes(16).toString('base64');
  res.locals.cspNonce = nonce;
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('X-Frame-Options', 'SAMEORIGIN');
  res.set('X-XSS-Protection', '0');
  res.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.set(
    'Content-Security-Policy',
    "default-src 'self'; " +
    `script-src 'self' 'nonce-${nonce}' https://www.google.com https://www.gstatic.com; ` +
    // blob: — foliate-js serves EPUB stylesheets and embedded fonts as blob URLs
    "style-src 'self' 'unsafe-inline' blob:; " +
    "img-src 'self' data: blob:; " +
    "media-src 'self' blob:; " +
    "frame-src 'self' blob: https://www.google.com; " +
    "connect-src 'self'; " +
    "font-src 'self' data: blob:; " +
    "object-src 'none'; " +
    "base-uri 'self'; " +
    "form-action 'self'"
  );
  cspNonceStore.run(nonce, next);
}
