/**
 * Shelf payload limits: a 100 KB JSON body must not store a 5 000-char name or "[object Object]".
 * POST/PUT /api/shelves answer 400 with a meaningful message; valid names still work.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createUser, db, initDb, SHELF_NAME_MAX_LENGTH, SHELF_DESCRIPTION_MAX_LENGTH } from '../src/db.js';
import { registerUserApiRoutes } from '../src/routes/user-api.js';

const USERNAME = 'shelf_limits_user';
const PASSWORD = 'ShelfLimits1';
const auth = `Basic ${Buffer.from(`${USERNAME}:${PASSWORD}`).toString('base64')}`;

describe('shelf name/description validation', () => {
  let server;
  let baseUrl = '';
  /* A second apiFail() after the 400 response throws ERR_HTTP_HEADERS_SENT, which Express reports
     as an app error (the real server logs it as `unhandled request error`). The test error handler
     records those: a validation 400 must not reach it. */
  const appErrors = [];

  before(async () => {
    initDb();
    if (!db.prepare('SELECT 1 FROM users WHERE username = ?').get(USERNAME)) {
      createUser({ username: USERNAME, password: PASSWORD });
    }
    db.prepare('DELETE FROM shelves WHERE username = ?').run(USERNAME);

    const app = express();
    app.use(express.json());
    registerUserApiRoutes(app, { batchEmailLocks: new Set() });
    app.use((error, req, res, next) => {
      appErrors.push(error.message);
      if (res.headersSent) {
        res.end();
        return;
      }
      void next;
      res.status(500).json({ ok: false, error: error.message });
    });
    server = await new Promise((resolve) => {
      const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  async function createShelfRequest(body) {
    const response = await fetch(`${baseUrl}/api/shelves`, {
      method: 'POST',
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }

  it('rejects a name longer than the limit with 400 and a message', async () => {
    const before = appErrors.length;
    const res = await createShelfRequest({ name: 'L'.repeat(SHELF_NAME_MAX_LENGTH + 300) });
    assert.equal(res.status, 400);
    assert.equal(res.body.code, 'VALIDATION');
    assert.match(res.body.error, /name|назван|длин|long/i);
    assert.equal(appErrors.length, before, `no second response/error, got: ${appErrors.slice(before).join('; ')}`);
  });

  it('rejects a non-string name instead of storing "[object Object]"', async () => {
    const before = appErrors.length;
    const res = await createShelfRequest({ name: { evil: true } });
    assert.equal(res.status, 400);
    assert.equal(res.body.code, 'VALIDATION');
    assert.match(res.body.error, /string|строк/i);
    assert.equal(appErrors.length, before, `no second response/error, got: ${appErrors.slice(before).join('; ')}`);
  });

  it('rejects an oversized description', async () => {
    const before = appErrors.length;
    const res = await createShelfRequest({ name: 'Big description shelf', description: 'D'.repeat(SHELF_DESCRIPTION_MAX_LENGTH + 100) });
    assert.equal(res.status, 400);
    assert.equal(res.body.code, 'VALIDATION');
    assert.match(res.body.error, /description|описан|длин|long/i);
    assert.equal(appErrors.length, before, `no second response/error, got: ${appErrors.slice(before).join('; ')}`);
  });

  it('rejects a non-string description', async () => {
    const res = await createShelfRequest({ name: 'Bad description shelf', description: [1, 2, 3] });
    assert.equal(res.status, 400);
    assert.equal(res.body.code, 'VALIDATION');
  });

  it('accepts a normal shelf and enforces the same limits on PUT', async () => {
    const created = await createShelfRequest({ name: 'Valid shelf', description: 'fine' });
    assert.equal(created.status, 200);
    assert.ok(created.body.id);

    const longName = await fetch(`${baseUrl}/api/shelves/${created.body.id}`, {
      method: 'PUT',
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'L'.repeat(SHELF_NAME_MAX_LENGTH + 1), description: 'fine' }),
    });
    assert.equal(longName.status, 400);
    const longNameBody = await longName.json();
    assert.equal(longNameBody.code, 'VALIDATION');

    const objectName = await fetch(`${baseUrl}/api/shelves/${created.body.id}`, {
      method: 'PUT',
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: JSON.stringify({ name: { evil: true } }),
    });
    assert.equal(objectName.status, 400);

    const renamed = await fetch(`${baseUrl}/api/shelves/${created.body.id}`, {
      method: 'PUT',
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Renamed shelf', description: 'still fine' }),
    });
    assert.equal(renamed.status, 200);
  });
});
