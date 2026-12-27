/**
 * Route-level extended socket/request/response timeouts for long-running streaming,
 * download, batch archive and OPDS endpoints.
 *
 * Must be mounted BEFORE route registration so Express applies it before handlers run
 * (otherwise the global httpServer.requestTimeout of 30 s cuts off long transfers).
 */

export const EXTENDED_TIMEOUT_ROUTES = Object.freeze([
  { path: '/api/book/download', timeoutMs: 300_000 }, // 5 min for downloads
  { path: '/download', timeoutMs: 300_000 },
  { path: '/api/batch', timeoutMs: 300_000 },
  { path: '/opds', timeoutMs: 120_000 } // 2 min for OPDS
]);

/**
 * Express middleware that raises request and response timeouts to `ms`.
 * @param {number} ms
 */
export function extendedTimeout(ms) {
  return (req, res, next) => {
    if (typeof req.setTimeout === 'function') req.setTimeout(ms);
    if (typeof res.setTimeout === 'function') res.setTimeout(ms);
    next();
  };
}

/**
 * Mount all extended-timeout prefixes on `app`.
 * @param {import('express').Application} app
 */
export function registerExtendedTimeouts(app) {
  for (const { path: mountPath, timeoutMs } of EXTENDED_TIMEOUT_ROUTES) {
    app.use(mountPath, extendedTimeout(timeoutMs));
  }
}
