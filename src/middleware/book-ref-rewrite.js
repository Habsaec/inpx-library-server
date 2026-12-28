import { decodeBookRef } from '../utils/book-ref.js';

const RE_BOOK = /^\/book\/b64\/([A-Za-z0-9_-]+)(\/edit)?$/;
const RE_READ = /^\/read\/b64\/([A-Za-z0-9_-]+)$/;
const RE_LITE_READ = /^\/lite\/read\/b64\/([A-Za-z0-9_-]+)$/;
const RE_LITE_BOOK = /^\/lite\/book\/b64\/([A-Za-z0-9_-]+)$/;
const RE_DOWNLOAD = /^\/download\/b64\/([A-Za-z0-9_-]+)$/;
const RE_API_BOOKS = /^\/api\/books\/b64\/([A-Za-z0-9_-]+)(\/.*)?$/;
const API_B64_PREFIX_PATTERNS = [];
for (const prefix of [
  '/api/read',
  '/api/bookmarks',
  '/api/book-shelves',
  '/api/want',
  '/api/rating',
  '/api/reading-history',
  '/api/send-to-ereader',
  '/api/send-to-telegram'
]) {
  API_B64_PREFIX_PATTERNS.push({
    prefix,
    re: new RegExp(`^${prefix.replace(/\//g, '\\/')}\\/b64\\/([A-Za-z0-9_-]+)$`)
  });
}

function rewritePath(path) {
  if (!path.includes('/b64/')) return null;

  let m = path.match(RE_BOOK);
  if (m) {
    const id = decodeBookRef(m[1]);
    return id ? `/book/${encodeURIComponent(id)}${m[2] || ''}` : null;
  }

  m = path.match(RE_READ);
  if (m) {
    const id = decodeBookRef(m[1]);
    return id ? `/read/${encodeURIComponent(id)}` : null;
  }

  m = path.match(RE_LITE_READ);
  if (m) {
    const id = decodeBookRef(m[1]);
    return id ? `/lite/read/${encodeURIComponent(id)}` : null;
  }

  m = path.match(RE_LITE_BOOK);
  if (m) {
    const id = decodeBookRef(m[1]);
    return id ? `/lite/book/${encodeURIComponent(id)}` : null;
  }

  m = path.match(RE_DOWNLOAD);
  if (m) {
    const id = decodeBookRef(m[1]);
    return id ? `/download/${encodeURIComponent(id)}` : null;
  }

  m = path.match(RE_API_BOOKS);
  if (m) {
    const id = decodeBookRef(m[1]);
    return id ? `/api/books/${encodeURIComponent(id)}${m[2] || ''}` : null;
  }

  for (const { prefix, re } of API_B64_PREFIX_PATTERNS) {
    m = path.match(re);
    if (m) {
      const id = decodeBookRef(m[1]);
      return id ? `${prefix}/${encodeURIComponent(id)}` : null;
    }
  }

  return null;
}

/** Переписывает /…/b64/<token> в обычные маршруты с percent-encoded id для Express. */
export function bookRefUrlRewrite(req, res, next) {
  const raw = req.url || '';
  if (!raw.includes('/b64/')) return next();
  const qIdx = raw.indexOf('?');
  const pathOnly = qIdx === -1 ? raw : raw.slice(0, qIdx);
  const query = qIdx === -1 ? '' : raw.slice(qIdx);
  const rewritten = rewritePath(pathOnly);
  if (rewritten) {
    req.url = rewritten + query;
  }
  next();
}
