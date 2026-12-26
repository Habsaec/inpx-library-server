/**
 * The service worker caches static assets and book covers. Page navigation belongs to the browser.
 */
// CACHE_NAME carries a content hash of the client bundles: `node scripts/build-assets.js`
// rewrites this line on every build, so a deploy invalidates the old cache automatically.
const CACHE_NAME = `inpx-v1-3695555b`;
const COVER_CACHE_NAME = 'inpx-covers-v1';
const MAX_COVER_CACHE_ENTRIES = 500;
const COVER_TRIM_EVERY = 25;
const COVER_TRIM_INTERVAL_MS = 30_000;
let coverPutsSinceTrim = 0;
let lastCoverTrimAt = null;
let coverTrimInFlight = null;

// Precache only production bundles and core entry assets on install (no raw + .min duplication
// and no double locale download). Dev raw bundles, locales, decor, and reader-shared modules are
// cached lazily on first fetch in RUNTIME_STATIC_ASSETS below.
const STATIC_ASSETS = [
  '/styles.min.css',
  '/app.min.js',
  '/book-ref.js',
  '/reader.css',
  '/reader.js',
  '/reader-shortcuts.js',
  '/position-sync.js',
  '/logo.png',
  '/favicon.png'
];
const RUNTIME_STATIC_ASSETS = [
  '/styles.css',
  '/app.js',
  '/admin.css',
  '/admin.min.css',
  '/admin.js',
  '/admin.min.js',
  '/decor.js',
  '/decor.min.js',
  '/reader.min.css',
  '/reader.min.js',
  '/lite.css',
  '/lite.min.css',
  '/reader-shared/position-revision.js',
  '/reader-shared/reader-position.js',
  '/reader-shared/suppression-counter.js',
  '/reader-shared/reader-tts.js',
  '/reader-shared/selection-lookup.js',
  '/reader-shared/fb2-rebucket.js',
  '/i18n/ru.js',
  '/i18n/en.js',
  '/favicon-192.png',
  '/favicon-512.png',
  '/book-fallback.png',
  '/book-fallback-light.png'
];
const STATIC_ASSET_SET = new Set([...STATIC_ASSETS, ...RUNTIME_STATIC_ASSETS]);

// `cache: 'reload'` — мимо HTTP-кэша браузера. Старые версии сервера отдавали
// JS/CSS с `immutable, max-age=365d`; обычный addAll брал оттуда протухший
// position-sync.js, и новый reader.js падал на импорте («Загрузка книги…» навечно).
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => Promise.allSettled(
        STATIC_ASSETS.map((asset) => cache.add(new Request(asset, { cache: 'reload' })))
      ))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(
      keys.filter((k) => k !== CACHE_NAME && k !== COVER_CACHE_NAME).map((k) => caches.delete(k))
    )).then(() => self.clients.claim())
  );
});

async function trimCache(cacheName, maxEntries) {
  const cache = await caches.open(cacheName);
  const keys = await cache.keys();
  if (keys.length > maxEntries) {
    // Delete oldest entries (first in list = oldest)
    for (let i = 0; i < keys.length - maxEntries; i++) {
      await cache.delete(keys[i]);
    }
  }
}

function maybeTrimCoverCache() {
  coverPutsSinceTrim += 1;
  const now = Date.now();
  if (coverTrimInFlight) return coverTrimInFlight;
  if (coverPutsSinceTrim < COVER_TRIM_EVERY && lastCoverTrimAt !== null && now - lastCoverTrimAt < COVER_TRIM_INTERVAL_MS) {
    return Promise.resolve();
  }
  coverPutsSinceTrim = 0;
  lastCoverTrimAt = now;
  coverTrimInFlight = trimCache(COVER_CACHE_NAME, MAX_COVER_CACHE_ENTRIES).finally(() => {
    coverTrimInFlight = null;
  });
  return coverTrimInFlight;
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  if (event.request.method !== 'GET' || event.request.mode === 'navigate') return;

  // Skip cross-origin requests (e.g. Google Fonts)
  if (url.origin !== self.location.origin) return;

  // Static assets: network-first (сервер отдаёт их с `no-cache` → дешёвый 304),
  // кэш SW — только офлайн-фолбэк. `cache: 'no-cache'` заставляет браузер
  // ревалидировать даже записи HTTP-кэша с устаревшим `immutable`, иначе
  // reader.js?v=new импортировал бы старый position-sync.js и не открывал книгу.
  if (STATIC_ASSET_SET.has(url.pathname)) {
    event.respondWith((async () => {
      try {
        // `?v=` = content hash (app/styles/reader/i18n): the URL changes with the file, so the
        // HTTP cache may answer. Unversioned modules (position-sync.js, reader-shared/*) revalidate.
        const cacheMode = url.searchParams.has('v') ? 'default' : 'no-cache';
        const resp = await fetch(new Request(event.request, { cache: cacheMode }));
        if (resp.ok) {
          const clone = resp.clone();
          const normalizedUrl = new URL(event.request.url);
          normalizedUrl.search = '';
          event.waitUntil(caches.open(CACHE_NAME).then((c) => c.put(new Request(normalizedUrl.href), clone)));
        }
        return resp;
      } catch {
        const cached = await caches.match(event.request, { ignoreSearch: true });
        return cached || Response.error();
      }
    })());
    return;
  }

  // Book covers only. /custom/ui/cover is the admin placeholder and must stay
  // network-fresh. Cover URLs are not versioned on edit/reindex yet (while the
  // server sets max-age=86400), so keep `cache: 'no-cache'` for safe conditional
  // ETag/304 revalidation; edited/reindexed covers never stick for 24h, and
  // ignoreSearch is never used so ?hd=1 stays distinct from the normal thumb.
  if (url.pathname.includes('/cover') && !url.pathname.startsWith('/custom/ui/')) {
    event.respondWith((async () => {
      try {
        const resp = await fetch(new Request(event.request, { cache: 'no-cache' }));
        const isImage = Boolean(resp.headers.get('content-type')?.startsWith('image/'));
        if (resp.ok && isImage) {
          const clone = resp.clone();
          event.waitUntil(caches.open(COVER_CACHE_NAME).then(async (c) => {
            await c.put(event.request, clone);
            await maybeTrimCoverCache();
          }));
          return resp;
        }
        if (resp.status === 404) {
          /* A timeout/generator error is also HTTP 404 but carries X-Cover-Transient: keep the
             last good thumbnail. A definitive missing cover evicts the cached entry. */
          if (resp.headers.get('x-cover-transient') === '1') {
            const transientCached = await caches.match(event.request, { cacheName: COVER_CACHE_NAME });
            if (transientCached) return transientCached;
            return resp;
          }
          event.waitUntil(caches.open(COVER_CACHE_NAME).then((c) => c.delete(event.request)));
          return resp;
        }
        /* Generator timeouts / 5xx / a non-image error page: keep showing the known cover
           while online if we have it; a fresh 404 for a book without a cover is unchanged. */
        if (!resp.ok || !isImage) {
          const cached = await caches.match(event.request, { cacheName: COVER_CACHE_NAME });
          if (cached) return cached;
        }
        return resp;
      } catch {
        const cached = await caches.match(event.request, { cacheName: COVER_CACHE_NAME });
        return cached || Response.error();
      }
    })());
  }
});
