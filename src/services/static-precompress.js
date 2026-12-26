/**
 * Precompressed JS/CSS from public/: each file is brotli- (q11) and gzip- (level 9)
 * compressed once, off the main thread, and kept in memory keyed by mtime/size.
 * Before this, compression gzipped app.js / styles.css (300+ KB) on every request.
 *
 * Until a file's compressed copy is ready the request falls through to express.static
 * (+ the on-the-fly compression middleware), so nothing waits for the first build.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, gzip, constants as zlibConstants } from 'node:zlib';

const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

const COMPRESSIBLE = /\.(js|mjs|css)$/i;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const NEVER = new Set(['sw.js']);
const DYNAMIC_BROTLI_HIGH_QUALITY_MAX_BYTES = 256 * 1024;

export const DEFAULT_WARM_STATIC_FILES = [
  'app.js', 'app.min.js', 'styles.css', 'styles.min.css',
  'admin.js', 'admin.min.js', 'admin.css', 'admin.min.css', 'book-ref.js',
  'reader.js', 'reader.min.js', 'reader.css', 'reader.min.css',
  'lite.css', 'lite.min.css', 'position-sync.js', 'tap-zones.js',
  'decor.js', 'decor.min.js'
];

/** path -> { mtimeMs, size, etag, lastModified, br, gz } (ready) */
const ready = new Map();
/** path -> Promise (being built) */
const building = new Map();

function appendVary(res, field) {
  if (typeof res.vary === 'function') {
    res.vary(field);
    return;
  }
  const existing = res.getHeader('Vary');
  if (!existing) {
    res.setHeader('Vary', field);
    return;
  }
  const parts = String(existing).split(',').map((s) => s.trim()).filter(Boolean);
  if (!parts.some((p) => p.toLowerCase() === field.toLowerCase())) {
    res.setHeader('Vary', [...parts, field].join(', '));
  }
}

function matchesIfNoneMatch(headerValue, etag) {
  if (!headerValue || !etag) return false;
  const raw = String(headerValue).trim();
  if (!raw) return false;
  if (raw === '*') return true;
  const stripWeak = (tag) => tag.trim().replace(/^W\//i, '');
  const target = stripWeak(etag);
  for (const part of raw.split(',')) {
    if (stripWeak(part) === target) return true;
  }
  return false;
}

function resolvePublicFile(publicDir, urlPath) {
  let rel;
  try {
    rel = decodeURIComponent(String(urlPath || ''));
  } catch {
    return null;
  }
  if (!COMPRESSIBLE.test(rel) || rel.includes('\0')) return null;
  const abs = path.resolve(publicDir, '.' + path.posix.normalize('/' + rel));
  const root = path.resolve(publicDir) + path.sep;
  if (!abs.startsWith(root)) return null;
  if (NEVER.has(path.basename(abs).toLowerCase())) return null;
  return abs;
}

async function compressTextVariants(data) {
  const [br, gz] = await Promise.all([
    brotliAsync(data, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: 11,
        [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: data.length
      }
    }),
    gzipAsync(data, { level: 9 })
  ]);
  return { br, gz };
}

async function build(abs, stat) {
  const data = await fs.promises.readFile(abs);
  const { br, gz } = await compressTextVariants(data);
  ready.set(abs, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    etag: `"${stat.size.toString(36)}-${Math.floor(stat.mtimeMs).toString(36)}"`,
    lastModified: stat.mtime.toUTCString(),
    br,
    gz
  });
}

function scheduleBuild(abs, stat) {
  if (building.has(abs)) return;
  const p = build(abs, stat)
    .catch((err) => console.warn(`[static] precompress failed for ${path.basename(abs)}: ${err.message}`))
    .finally(() => building.delete(abs));
  building.set(abs, p);
}

/**
 * Pick the preferred accepted coding from an `Accept-Encoding` header, honoring q-values.
 * q=0 is a refusal; `*` is the fallback weight; a tie keeps the order of `supported` (br first).
 */
export function pickAcceptedEncoding(acceptEncoding, supported = ['br', 'gzip']) {
  const raw = String(acceptEncoding || '').trim();
  if (!raw) return '';
  const weights = new Map();
  let wildcard = null;
  for (const part of raw.split(',')) {
    const [namePart, ...params] = part.split(';');
    const coding = String(namePart || '').trim().toLowerCase();
    if (!coding) continue;
    let q = 1;
    for (const param of params) {
      const match = /^\s*q\s*=\s*([0-9]*\.?[0-9]+)\s*$/i.exec(param);
      if (match) q = Number(match[1]);
    }
    if (!Number.isFinite(q) || q < 0) q = 0;
    if (q > 1) q = 1;
    if (coding === '*') wildcard = q;
    else weights.set(coding, q);
  }
  let best = '';
  let bestQ = 0;
  for (const coding of supported) {
    const q = weights.has(coding) ? weights.get(coding) : (wildcard ?? 0);
    if (q > bestQ) {
      best = coding;
      bestQ = q;
    }
  }
  return best;
}

function pickEncoding(acceptEncoding) {
  const picked = pickAcceptedEncoding(acceptEncoding, ['br', 'gzip']);
  return picked === 'br' || picked === 'gzip' ? picked : '';
}

/** Start building compressed copies for files that every page loads (relative to publicDir). */
export function warmPrecompressedStatic(publicDir, relPaths = DEFAULT_WARM_STATIC_FILES) {
  for (const rel of relPaths) {
    const abs = resolvePublicFile(publicDir, '/' + rel);
    if (!abs) continue;
    fs.promises.stat(abs).then((stat) => {
      if (stat.isFile() && stat.size <= MAX_FILE_BYTES) scheduleBuild(abs, stat);
    }).catch(() => { /* missing optional asset */ });
  }
}

/**
 * @param {object} opts
 * @param {string} opts.publicDir
 * @param {(req) => string} opts.cacheControl  Cache-Control value for this request
 */
export function precompressedStatic({ publicDir, cacheControl }) {
  return function servePrecompressed(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const encoding = pickEncoding(req.headers['accept-encoding']);
    if (!encoding) return next();
    const abs = resolvePublicFile(publicDir, req.path);
    if (!abs) return next();
    let stat;
    try {
      stat = fs.statSync(abs);
    } catch {
      return next();
    }
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return next();
    const entry = ready.get(abs);
    if (!entry || entry.mtimeMs !== stat.mtimeMs || entry.size !== stat.size) {
      scheduleBuild(abs, stat);
      return next();
    }
    const body = encoding === 'br' ? entry.br : entry.gz;
    const etag = `${entry.etag.slice(0, -1)}-${encoding === 'br' ? 'br' : 'gz'}"`;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.type(path.extname(abs));
    res.setHeader('Cache-Control', cacheControl(req));
    appendVary(res, 'Accept-Encoding');
    res.setHeader('ETag', etag);
    res.setHeader('Last-Modified', entry.lastModified);
    if (matchesIfNoneMatch(req.headers['if-none-match'], etag)) {
      res.statusCode = 304;
      return res.end();
    }
    res.setHeader('Content-Encoding', encoding);
    res.setHeader('Content-Length', body.length);
    if (req.method === 'HEAD') return res.end();
    return res.end(body);
  };
}

/**
 * Precompressed handler for `/i18n/:locale.js` (ru/en): compresses each bundle once
 * off the main thread (br q11 + gzip 9) and serves from memory with ETag/304 & nosniff.
 */
export function createPrecompressedI18nHandler({
  getClientI18nScript,
  oneYearImmutable = 'public, max-age=31536000, immutable',
  warmLocales = ['ru', 'en']
}) {
  const entries = new Map();
  const pending = new Map();

  function ensureLocale(locale) {
    const asset = getClientI18nScript(locale);
    if (!asset) return null;
    const existing = entries.get(locale);
    if (existing && existing.version === asset.version) {
      return Promise.resolve(existing);
    }
    const inflight = pending.get(locale);
    if (inflight) return inflight;
    const raw = Buffer.from(asset.script, 'utf8');
    const job = compressTextVariants(raw)
      .then(({ br, gz }) => {
        const entry = { version: asset.version, raw, br, gz };
        entries.set(locale, entry);
        return entry;
      })
      .catch(() => ({ version: asset.version, raw, br: null, gz: null }))
      .finally(() => { pending.delete(locale); });
    pending.set(locale, job);
    return job;
  }

  for (const loc of warmLocales) {
    void ensureLocale(loc);
  }

  return async function servePrecompressedI18n(req, res) {
    const locale = String(req.params.locale || '');
    const asset = getClientI18nScript(locale);
    if (!asset) return res.status(404).end();

    let entry = entries.get(locale);
    if (!entry || entry.version !== asset.version) {
      entry = await ensureLocale(locale);
    }

    const encoding = pickEncoding(req.headers['accept-encoding']);
    let selectedEncoding = '';
    let body = entry.raw;
    if (encoding === 'br' && entry.br) {
      selectedEncoding = 'br';
      body = entry.br;
    } else if (encoding === 'gzip' && entry.gz) {
      selectedEncoding = 'gzip';
      body = entry.gz;
    }

    const suffix = selectedEncoding === 'br' ? '-br' : selectedEncoding === 'gzip' ? '-gz' : '';
    const etag = `"i18n-${entry.version}${suffix}"`;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.type('application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', String(req.query.v || '') === entry.version ? oneYearImmutable : 'no-cache');
    appendVary(res, 'Accept-Encoding');
    res.setHeader('ETag', etag);
    if (matchesIfNoneMatch(req.headers['if-none-match'], etag)) {
      return res.status(304).end();
    }
    if (selectedEncoding) {
      res.setHeader('Content-Encoding', selectedEncoding);
    }
    res.setHeader('Content-Length', body.length);
    if (req.method === 'HEAD') return res.end();
    return res.end(body);
  };
}

/**
 * In-memory cached `/manifest.webmanifest` with icon cache-busting, ETag/304, no-cache and nosniff.
 */
export function createCachedManifestHandler({ publicDir, versionManifestIcons, bundledAssetUrl }) {
  const manifestPath = path.join(publicDir, 'manifest.webmanifest');
  let cached = null;

  function loadManifest() {
    if (cached) return cached;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const body = Buffer.from(JSON.stringify(versionManifestIcons(manifest, bundledAssetUrl)), 'utf8');
    const hash = crypto.createHash('sha1').update(body).digest('base64url').slice(0, 16);
    cached = { body, etag: `"manifest-${hash}"` };
    return cached;
  }

  return function serveCachedManifest(req, res) {
    try {
      const { body, etag } = loadManifest();
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.type('application/manifest+json');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('ETag', etag);
      if (matchesIfNoneMatch(req.headers['if-none-match'], etag)) {
        return res.status(304).end();
      }
      res.setHeader('Content-Length', body.length);
      if (req.method === 'HEAD') return res.end();
      return res.end(body);
    } catch {
      return res.status(500).end();
    }
  };
}

function brotliCompressible(ct) {
  if (!ct) return false;
  if (ct.includes('event-stream')) return false;
  return /text|json|xml|javascript|css|svg|html|atom|font/i.test(ct);
}

/**
 * Dynamic Brotli middleware: quality 4 + text mode for payloads <= 256 KB,
 * quality 1 for larger payloads (protects NAS/RPi CPU on multi-MB FB2),
 * and appends `Accept-Encoding` via `res.vary()` without clobbering existing `Vary` values.
 */
export function createDynamicBrotliMiddleware({
  threshold = 1024,
  highQualityMaxBytes = DYNAMIC_BROTLI_HIGH_QUALITY_MAX_BYTES
} = {}) {
  return function brotli(req, res, next) {
    if (pickAcceptedEncoding(req.headers['accept-encoding'], ['br', 'gzip']) !== 'br') return next();

    const _end = res.end;
    res.end = function brotliEnd(chunk, encoding, cb) {
      if (typeof chunk === 'function') { cb = chunk; chunk = null; encoding = undefined; }
      if (typeof encoding === 'function') { cb = encoding; encoding = undefined; }

      const ce = res.getHeader('content-encoding');
      const ct = String(res.getHeader('content-type') || '');
      if (ce || res.headersSent || !brotliCompressible(ct)) {
        return _end.call(res, chunk, encoding, cb);
      }

      let body = chunk;
      if (body != null && !Buffer.isBuffer(body)) {
        body = Buffer.from(String(body), encoding || 'utf8');
      }
      if (!body || body.length < threshold) {
        return _end.call(res, chunk, encoding, cb);
      }

      const params = body.length <= highQualityMaxBytes
        ? {
            [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
            [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
            [zlibConstants.BROTLI_PARAM_SIZE_HINT]: body.length
          }
        : {
            [zlibConstants.BROTLI_PARAM_QUALITY]: 1,
            [zlibConstants.BROTLI_PARAM_SIZE_HINT]: body.length
          };

      brotliCompress(body, { params }, (err, compressed) => {
        if (err || !compressed || compressed.length >= body.length) {
          return _end.call(res, body, cb);
        }
        res._brotliApplied = true;
        res.setHeader('Content-Encoding', 'br');
        appendVary(res, 'Accept-Encoding');
        res.removeHeader('Content-Length');
        res.setHeader('Content-Length', compressed.length);
        _end.call(res, compressed, cb);
      });
    };
    next();
  };
}
