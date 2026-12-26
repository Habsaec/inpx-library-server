/**
 * Token-bucket per-IP rate limiter для просмотра каталога / API.
 * Защищает от спам-запросов поиском и каталогом, которые блокируют event loop.
 *
 * Обложки и портреты не расходуют общий лимит — иначе сетка книг + live-поиск Android
 * легко упираются в 429 при нормальном использовании.
 */
import { t } from '../i18n.js';
import { apiFail, ApiErrorCode } from '../api-errors.js';
import { getClientKey } from '../services/rate-limiter.js';
import {
  BROWSE_WINDOW_MS,
  BROWSE_MAX_HITS_DEFAULT,
  BROWSE_MAX_HITS_AUTH_DEFAULT,
  BROWSE_MAX_TRACKED,
  BROWSE_PRUNE_INTERVAL_MS
} from '../constants.js';

const envLimit = Number(process.env.BROWSE_RATE_LIMIT);
const envAuthLimit = Number(process.env.BROWSE_RATE_LIMIT_AUTH);
export const BROWSE_MAX_HITS = Number.isFinite(envLimit) && envLimit > 0 ? Math.floor(envLimit) : BROWSE_MAX_HITS_DEFAULT;
export const BROWSE_MAX_HITS_AUTH = Number.isFinite(envAuthLimit) && envAuthLimit > 0
  ? Math.floor(envAuthLimit)
  : BROWSE_MAX_HITS_AUTH_DEFAULT;
const STALE_RECORD_MS = BROWSE_WINDOW_MS * 2;

// Separate from navigation so a cold grid cannot exhaust the catalog allowance.
const guestMedia = new Map();
export const GUEST_MEDIA_PER_MINUTE = 240; // allow one full 200-book details batch
const hits = new Map(); // ip -> { tokens: number, lastRefillAt: number, lastSeenAt: number, maxHits: number }

const EXEMPT_PATHS = new Set(['/health', '/health/perf', '/ready', '/api/index-status']);

/* Browser assets (bundles, styles, i18n scripts, images, fonts, manifest, service worker) are
   fetched by every page load; counting them drained the token bucket of a normal reader. Only
   catalog/search work is protected here, matches the comment at the top of the file. */
const STATIC_ASSET_RE = /\.(?:js|mjs|css|map|png|jpe?g|webp|avif|gif|svg|ico|woff2?|ttf|otf|eot|webmanifest)$/i;

function isStaticAssetPath(pathname = '') {
  return STATIC_ASSET_RE.test(String(pathname || ''));
}

function isExemptPath(pathname = '') {
  const path = String(pathname || '');
  if (EXEMPT_PATHS.has(path)) return true;
  if (isStaticAssetPath(path)) return true;
  if (path === '/api/authors/portrait') return true;
  // /api/books/:id/cover|cover-thumb and b64 variants
  if (path.endsWith('/cover') || path.endsWith('/cover-thumb')) return true;
  return false;
}

function isAuthenticatedRequest(req) {
  /* `attachSessionUser` (src/server.js) runs before this middleware, so cookies, Basic Auth,
     and Device Bearer tokens already resolved to `req.user` here. Never trust an unverified
     raw Authorization header. */
  return Boolean(req.user?.username);
}

function maxHitsFor(req) {
  return isAuthenticatedRequest(req) ? BROWSE_MAX_HITS_AUTH : BROWSE_MAX_HITS;
}

function pruneOldHits(records) {
  const now = Date.now();
  for (const [key, record] of records) {
    if (now - record.lastSeenAt > STALE_RECORD_MS) records.delete(key);
  }
}

function refillTokens(record, now, maxHits) {
  const elapsedMs = Math.max(0, now - record.lastRefillAt);
  if (elapsedMs <= 0) return;
  const rate = maxHits / BROWSE_WINDOW_MS;
  record.tokens = Math.min(maxHits, record.tokens + elapsedMs * rate);
  record.lastRefillAt = now;
  record.maxHits = maxHits;
}

// Чистка каждые 2 минуты
setInterval(() => {
  pruneOldHits(hits);
  pruneOldHits(guestMedia);
}, BROWSE_PRUNE_INTERVAL_MS).unref();

function takeTokens(hits, key, maxHits, cost) {
  const now = Date.now();
  let record = hits.get(key);
  if (!record) {
    if (hits.size >= BROWSE_MAX_TRACKED) pruneOldHits(hits);
    if (hits.size >= BROWSE_MAX_TRACKED) {
      const oldest = hits.keys().next().value;
      if (oldest !== undefined) hits.delete(oldest);
    }
    record = { tokens: maxHits, lastRefillAt: now, lastSeenAt: now, maxHits };
    hits.set(key, record);
  }

  refillTokens(record, now, maxHits);
  record.lastSeenAt = now;

  if (record.tokens < cost) {
    return Math.max(1, Math.ceil((cost - record.tokens) * BROWSE_WINDOW_MS / maxHits / 1000));
  }
  record.tokens -= cost;
  return 0;
}

export function allowGuestMedia(req, res, cost = 1) {
  if (!cost || isAuthenticatedRequest(req)) return true;
  const wait = takeTokens(guestMedia, getClientKey(req), GUEST_MEDIA_PER_MINUTE, cost);
  if (!wait) return true;
  res.set('Retry-After', String(wait));
  res.set('Cache-Control', 'private, no-store');
  const message = t('errors.guestMediaLimit');
  if (req.path?.startsWith('/api/')) apiFail(res, 429, ApiErrorCode.RATE_LIMITED, message);
  else res.status(429).type('text').send(message);
  return false;
}

export function browseLimiter(req, res, next) {
  if (isExemptPath(req.path)) return next();
  const wait = takeTokens(hits, getClientKey(req), maxHitsFor(req), 1);
  if (wait) {
    res.set('Retry-After', String(wait));
    return res.status(429).json({ error: 'Слишком много запросов. Попробуйте через минуту.' });
  }
  next();
}
