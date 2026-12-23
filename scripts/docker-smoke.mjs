import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

const [mode, base] = process.argv.slice(2);
assert.ok(['seed', 'check'].includes(mode) && base, 'Usage: node docker-smoke.mjs <seed|check> <base-url>');
const title = process.env.SMOKE_BOOK_TITLE || 'Docker smoke fixture';

async function until(probe, label) {
  const deadline = Date.now() + 180_000;
  let lastError;
  do {
    try {
      const value = await probe();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(500);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label}`, { cause: lastError });
}

function request(path, options) {
  return fetch(base + path, { redirect: 'manual', signal: AbortSignal.timeout(5000), ...options });
}

await until(async () => (await request('/health')).ok, 'HTTP health');
const login = await request('/login', {
  method: 'POST',
  body: new URLSearchParams({ username: 'admin', password: process.env.SMOKE_ADMIN_PASSWORD || '' })
});
assert.equal(login.status, 302, 'fresh-install admin login');
assert.equal(login.headers.get('location'), mode === 'seed' ? '/admin/setup' : '/', 'initial setup prompt persists across container recreation');
const cookie = login.headers.getSetCookie().find((value) => value.startsWith('session='))?.split(';')[0];
assert.ok(cookie, 'session cookie issued');
const authenticated = { cookie, 'accept-language': 'en' };
const page = await request('/admin/sources', { headers: authenticated });
assert.equal(page.status, 200, 'admin sources page');

if (mode === 'seed') {
  const csrf = (await page.text()).match(/name="csrf-token" content="([^"]+)"/)?.[1];
  assert.ok(csrf, 'admin page CSRF token');
  const headers = { ...authenticated, accept: 'application/json', 'x-csrf-token': csrf };
  const wizard = await request('/admin/setup', { headers: authenticated });
  assert.equal(wizard.status, 200);
  assert.match(await wizard.text(), /data-setup="welcome"/);
  const paused = await request('/admin/setup', {
    method: 'POST', headers, body: new URLSearchParams({ step: 'welcome', action: 'pause' })
  });
  assert.equal(paused.status, 303);
  const added = await request('/admin/sources/add', {
    method: 'POST', headers,
    body: new URLSearchParams({ name: title, path: process.env.SMOKE_BOOKS_PATH || '/smoke-books', type: 'folder' })
  });
  assert.equal(added.status, 200, 'add fixture source');
  const { source } = await added.json();
  const reindex = await request(`/admin/sources/${source.id}/reindex`, {
    method: 'POST', headers, body: new URLSearchParams({ mode: 'full' })
  });
  assert.equal(reindex.status, 200, 'start fixture index');
}

await until(async () => {
  const res = await request('/api/catalog', { headers: authenticated });
  if (!res.ok) return false;
  const catalog = await res.json();
  return catalog.total > 0 && catalog.items.some((book) => book.title === title);
}, 'fixture book in the catalog');
await until(async () => {
  const res = await request('/api/index-status', { headers: authenticated });
  if (!res.ok) return false;
  const status = await res.json();
  assert.ok(!status.error, 'fixture index succeeded');
  return !status.active && status.ready;
}, 'fixture index completion');
assert.equal((await request('/ready')).status, 200, 'folder-only library ready without an INPX file');
console.log(`Docker smoke ${mode} passed`);
