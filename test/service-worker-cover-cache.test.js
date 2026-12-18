import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

function makeCaches() {
  const stores = new Map();
  const store = (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    return stores.get(name);
  };
  const cacheObject = (name) => ({
    async put(request, response) {
      store(name).set(request.url, {
        body: await response.clone().text(),
        status: response.status,
        headers: Object.fromEntries(response.headers.entries())
      });
    },
    async keys() { return [...store(name).keys()].map((url) => new Request(url)); },
    async delete(request) { return store(name).delete(request.url || String(request)); },
    async match(request) {
      const rec = store(name).get(typeof request === 'string' ? request : request.url);
      return rec ? new Response(rec.body, { status: rec.status, headers: rec.headers }) : undefined;
    }
  });
  return {
    async open(name) { return cacheObject(name); },
    async keys() { return [...stores.keys()]; },
    async delete(name) { return stores.delete(name); },
    async match(request, { cacheName } = {}) {
      const url = typeof request === 'string' ? request : request.url;
      for (const name of cacheName ? [cacheName] : [...stores.keys()]) {
        const rec = store(name).get(url);
        if (rec) return new Response(rec.body, { status: rec.status, headers: rec.headers });
      }
      return undefined;
    }
  };
}

test('service worker covers are network-first, fall back to cache, and do not ignore ?hd=1', async () => {
  let networkBody = 'OLD';
  let networkFail = false;
  let networkStatus = 200;
  let responseHeaders = null;
  let fetchCalls = 0;
  const caches = makeCaches();
  const handlers = {};
  const self = {
    location: { origin: 'https://example.test' },
    clients: { claim: async () => {} },
    skipWaiting: async () => {},
    addEventListener(type, fn) { handlers[type] = fn; }
  };
  const context = vm.createContext({
    self, caches, Response, Request, URL, console,
    fetch: async () => {
      fetchCalls += 1;
      if (networkFail) throw new Error('offline');
      return new Response(networkBody, { status: networkStatus, headers: responseHeaders || { 'content-type': networkStatus === 200 ? 'image/jpeg' : 'text/plain' } });
    }
  });
  vm.runInContext(fs.readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8'), context);

  async function request(url) {
    const wait = [];
    const event = {
      request: new Request(url),
      responsePromise: null,
      respondWith(promise) { this.responsePromise = promise; },
      waitUntil(promise) { wait.push(promise); }
    };
    handlers.fetch(event);
    const response = await event.responsePromise;
    await Promise.all(wait);
    return response;
  }

  const base = 'https://example.test/api/books/b1/cover-thumb';
  assert.equal(await (await request(base)).text(), 'OLD');
  networkBody = 'NEW';
  assert.equal(await (await request(base)).text(), 'NEW', 'a changed server cover must win over the cached copy');
  assert.equal(fetchCalls, 2, 'network is consulted on every cover request');

  networkStatus = 503;
  networkBody = 'Service Unavailable';
  assert.equal(await (await request(base)).text(), 'NEW', 'an HTTP error falls back to the cached cover');
  networkStatus = 200;
  networkBody = 'NEW';

  networkFail = true;
  assert.equal(await (await request(base)).text(), 'NEW', 'offline fallback returns the cached cover');

  networkFail = false;
  networkBody = 'HD';
  assert.equal(await (await request(`${base}?hd=1`)).text(), 'HD', '?hd=1 is a distinct cache key, not the normal thumb');
  networkFail = true;
  assert.equal(await (await request(`${base}?hd=1`)).text(), 'HD');
  const missing = await request('https://example.test/api/books/b2/cover-thumb?hd=1');
  assert.notEqual(missing.status, 200, 'offline miss returns a network error instead of a non-HD alias');

  networkFail = false;
  networkStatus = 404;
  networkBody = 'cover timeout';
  responseHeaders = { 'content-type': 'text/plain', 'x-cover-transient': '1' };
  const transient = await request(base);
  assert.equal(transient.status, 200, 'a transient timeout 404 keeps the cached cover');
  assert.equal(await transient.text(), 'NEW');
  responseHeaders = null;
  networkStatus = 404;
  networkBody = 'not found';
  const gone = await request(base);
  assert.equal(gone.status, 404, 'a definitive 404 is propagated');
  networkFail = true;
  const afterGone = await request(base);
  assert.notEqual(afterGone.status, 200, 'a 404 removes the cached cover instead of resurrecting it');
});
