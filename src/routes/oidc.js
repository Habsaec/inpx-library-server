import { getMeta } from '../db.js';
/**
 * OIDC routes: /auth/oidc/start, /auth/oidc/callback
 */
import { createSessionValue } from '../services/session.js';
import {
  beginOidcLogin,
  completeOidcLogin,
  getOidcFlowCookieName,
  oidcFlowCookieOptions,
  parseOidcFlowCookie,
  isOidcConfigured,
  resolveOidcRedirectUri,
  safeOidcReturnTo
} from '../services/oidc.js';
import { sessionCookieOptions } from '../services/session-cookie.js';
import {
  getOidcSettings,
  resolveOrProvisionOidcUser,
  recordUserLogin
} from '../db.js';
import { invalidateSessionUserCache } from '../middleware/auth.js';
import { logSystemEvent } from '../services/system-events.js';
import { getClientKey } from '../services/rate-limiter.js';
import { asyncHandler } from '../utils/async-handler.js';

function oidcErrorRedirect(code) {
  const key = String(code || 'OIDC_FAILED');
  return `/login?oidc_error=${encodeURIComponent(key)}`;
}

function mapOidcError(err) {
  const msg = String(err?.message || err || '');
  if (msg === 'OIDC_NOT_CONFIGURED') return 'OIDC_NOT_CONFIGURED';
  if (msg === 'OIDC_EMAIL_EXISTS') return 'OIDC_EMAIL_EXISTS';
  if (msg === 'OIDC_EMAIL_UNVERIFIED') return 'OIDC_EMAIL_UNVERIFIED';
  if (msg === 'OIDC_USER_BLOCKED') return 'OIDC_USER_BLOCKED';
  if (msg === 'OIDC_MISSING_SUB' || msg === 'OIDC_FLOW_INVALID') return 'OIDC_FAILED';
  if (msg === 'OIDC_LINK_ORPHAN') return 'OIDC_FAILED';
  if (msg === 'EMAIL_EXISTS') return 'OIDC_EMAIL_EXISTS';
  return 'OIDC_FAILED';
}

function issueSession(req, res, user) {
  res.cookie('session', createSessionValue(user.username, user.sessionGen || 0), sessionCookieOptions(req));
}

/**
 * @param {import('express').Application} app
 */
export function registerOidcRoutes(app) {
  app.get('/auth/oidc/start', asyncHandler(async (req, res) => {
    try {
      const settings = getOidcSettings();
      if (!isOidcConfigured(settings)) {
        return res.redirect(oidcErrorRedirect('OIDC_NOT_CONFIGURED'));
      }
      const returnTo = safeOidcReturnTo(req.query.returnTo || '/');
      const { authorizationUrl, flowCookie } = await beginOidcLogin(req, { returnTo });
      res.cookie(getOidcFlowCookieName(), flowCookie, oidcFlowCookieOptions(req));
      return res.redirect(authorizationUrl);
    } catch (err) {
      logSystemEvent('error', 'auth', 'oidc start failed', {
        client: getClientKey(req),
        reason: mapOidcError(err)
      });
      return res.redirect(oidcErrorRedirect(mapOidcError(err)));
    }
  }));

  app.get('/auth/oidc/callback', asyncHandler(async (req, res) => {
    const clearFlow = () => {
      res.clearCookie(getOidcFlowCookieName(), { path: '/' });
    };
    try {
      const settings = getOidcSettings();
      if (!isOidcConfigured(settings)) {
        clearFlow();
        return res.redirect(oidcErrorRedirect('OIDC_NOT_CONFIGURED'));
      }
      if (req.query.error) {
        clearFlow();
        logSystemEvent('warn', 'auth', 'oidc provider error', {
          client: getClientKey(req),
          error: String(req.query.error || '')
        });
        return res.redirect(oidcErrorRedirect('OIDC_FAILED'));
      }

      const flow = parseOidcFlowCookie(req.cookies?.[getOidcFlowCookieName()]);
      if (!flow) {
        clearFlow();
        return res.redirect(oidcErrorRedirect('OIDC_FAILED'));
      }

      const currentUrl = new URL(resolveOidcRedirectUri(req, settings));
      currentUrl.search = new URL(req.originalUrl || req.url, 'http://local').search;

      const { claims } = await completeOidcLogin(req, currentUrl, flow);
      const user = resolveOrProvisionOidcUser(claims, {
        adminClaim: settings.adminClaim,
        adminValue: settings.adminValue,
        usernameClaim: settings.usernameClaim,
        requireEmailVerified: settings.requireEmailVerified
      });

      clearFlow();
      invalidateSessionUserCache(user.username);
      recordUserLogin(user.username, 'oidc');
      issueSession(req, res, user);
      logSystemEvent('info', 'auth', 'oidc login successful', {
        client: getClientKey(req),
        username: user.username,
        role: user.role
      });
      return res.redirect(user.role === 'admin' && getMeta('admin_setup_pending') === '1' ? '/admin/setup' : safeOidcReturnTo(flow.returnTo));
    } catch (err) {
      clearFlow();
      const code = mapOidcError(err);
      logSystemEvent('warn', 'auth', 'oidc callback failed', {
        client: getClientKey(req),
        reason: code
      });
      return res.redirect(oidcErrorRedirect(code));
    }
  }));
}
