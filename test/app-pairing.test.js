import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import express from 'express';
import { createUser, db, getMeta, initDb } from '../src/db.js';
import { registerUserApiRoutes } from '../src/routes/user-api.js';

const USERNAME = 'pairing_user';
const PASSWORD = 'PairingPass1!';

describe('app pairing API', () => {
  let server;
  let baseUrl;

  before(async () => {
    initDb();
    if (!db.prepare('SELECT 1 FROM users WHERE username = ?').get(USERNAME)) {
      createUser({ username: USERNAME, password: PASSWORD });
    }
    db.prepare('DELETE FROM app_pairing_tokens WHERE username = ?').run(USERNAME);
    db.prepare("DELETE FROM meta WHERE substr(key, 1, 13) = 'device_token:'").run();
    db.prepare("DELETE FROM meta WHERE substr(key, 1, 18) = 'device_token_hash:'").run();

    const app = express();
    app.use(express.json());
    registerUserApiRoutes(app, { batchEmailLocks: new Map() });
    app.use((error, req, res, next) => {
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

  function authHeader() {
    return `Basic ${Buffer.from(`${USERNAME}:${PASSWORD}`).toString('base64')}`;
  }

  it('creates a pairing payload and redeems it once into a device token', async () => {
    const createRes = await fetch(`${baseUrl}/api/auth/pairing`, {
      method: 'POST',
      headers: {
        authorization: authHeader(),
        'content-type': 'application/json',
        host: 'library.test:3000',
      },
      body: '{}',
    });
    assert.equal(createRes.status, 200);
    const created = await createRes.json();
    assert.equal(created.ok, true);
    assert.equal(created.username, USERNAME);
    assert.ok(created.code);
    assert.ok(created.expiresAt);
    assert.ok(created.payload);
    assert.ok(String(created.svg).includes('<svg'));
    const payload = JSON.parse(created.payload);
    assert.equal(payload.type, 'inpx-pair');
    assert.equal(payload.v, 1);
    assert.equal(payload.code, created.code);
    assert.equal(payload.user, USERNAME);

    const redeemRes = await fetch(`${baseUrl}/api/auth/pairing/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: created.code, deviceName: 'Test Phone' }),
    });
    assert.equal(redeemRes.status, 200);
    const redeemed = await redeemRes.json();
    assert.equal(redeemed.ok, true);
    assert.equal(redeemed.username, USERNAME);
    assert.ok(redeemed.deviceToken);
    assert.ok(redeemed.deviceTokenId);
    assert.equal(redeemed.deviceName, 'Test Phone');

    const probe = await fetch(`${baseUrl}/api/auth/pairing`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${redeemed.deviceToken}`,
        'content-type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(probe.status, 200);
    const probeBody = await probe.json();
    assert.equal(probeBody.ok, true);

    const second = await fetch(`${baseUrl}/api/auth/pairing/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: created.code }),
    });
    assert.equal(second.status, 400);
    const secondBody = await second.json();
    assert.equal(secondBody.code, 'PAIRING_INVALID');
  });

  it('rejects invalid pairing codes', async () => {
    const res = await fetch(`${baseUrl}/api/auth/pairing/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'not-a-real-code' }),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.code, 'PAIRING_INVALID');
  });

  it('limits device tokens per user and hard-deletes both meta keys on revoke', async () => {
    db.prepare("DELETE FROM meta WHERE substr(key, 1, 13) = 'device_token:'").run();
    db.prepare("DELETE FROM meta WHERE substr(key, 1, 18) = 'device_token_hash:'").run();

    const minted = [];
    for (let i = 0; i < 10; i += 1) {
      const res = await fetch(`${baseUrl}/api/auth/device`, {
        method: 'POST',
        headers: { authorization: authHeader(), 'content-type': 'application/json' },
        body: JSON.stringify({ deviceName: `phone-${i}` }),
      });
      assert.equal(res.status, 200, `device ${i} -> ${res.status}`);
      minted.push(await res.json());
    }
    const overLimit = await fetch(`${baseUrl}/api/auth/device`, {
      method: 'POST',
      headers: { authorization: authHeader(), 'content-type': 'application/json' },
      body: JSON.stringify({ deviceName: 'phone-overflow' }),
    });
    assert.equal(overLimit.status, 409, 'the 11th active device is refused');
    const overBody = await overLimit.json();
    assert.equal(overBody.code, 'CONFLICT');
    assert.match(overBody.error, /limit|лимит/i);
    const pairing = await fetch(`${baseUrl}/api/auth/pairing`, {
      method: 'POST', headers: { authorization: authHeader(), 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(pairing.status, 200);
    const { code } = await pairing.json();
    const redeem = () => fetch(`${baseUrl}/api/auth/pairing/redeem`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, deviceName: 'another' }),
    });
    assert.equal((await redeem()).status, 409, 'the pairing code remains valid at the device limit');
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM meta WHERE value != '' AND substr(key, 1, 13) = 'device_token:'").get().n,
      10,
      'exactly 10 active device keys'
    );

    const revoked = minted[0];
    const revokeRes = await fetch(`${baseUrl}/api/auth/device/${revoked.tokenId}`, {
      method: 'DELETE',
      headers: { authorization: authHeader() },
    });
    assert.equal(revokeRes.status, 200);
    assert.equal(getMeta(`device_token:${USERNAME}:${revoked.tokenId}`), null, 'device_token key is gone');
    const revokedHash = crypto.createHash('sha256').update(revoked.token).digest('hex');
    assert.equal(getMeta(`device_token_hash:${revokedHash}`), null, 'device_token_hash key is gone');

    const staleProbe = await fetch(`${baseUrl}/api/auth/device`, {
      method: 'POST',
      headers: { authorization: `Bearer ${revoked.token}`, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(staleProbe.status, 401, 'a revoked token no longer authenticates');

    assert.equal((await redeem()).status, 200, 'the same QR works after freeing a slot');
    assert.equal((await redeem()).status, 400, 'a successful pairing still consumes the code');
    const liveProbe = await fetch(`${baseUrl}/api/auth/devices`, {
      headers: { authorization: `Bearer ${minted[1].token}` },
    });
    assert.equal(liveProbe.status, 200, 'other active tokens still work');
  });

  it('lists active devices and marks the token that called the API', async () => {
    db.prepare("DELETE FROM meta WHERE substr(key, 1, 13) = 'device_token:'").run();
    db.prepare("DELETE FROM meta WHERE substr(key, 1, 18) = 'device_token_hash:'").run();

    const minted = [];
    for (const deviceName of ['reader-a', 'reader-b']) {
      const res = await fetch(`${baseUrl}/api/auth/device`, {
        method: 'POST',
        headers: { authorization: authHeader(), 'content-type': 'application/json' },
        body: JSON.stringify({ deviceName }),
      });
      assert.equal(res.status, 200);
      minted.push(await res.json());
    }

    const listRes = await fetch(`${baseUrl}/api/auth/devices`, {
      headers: { authorization: `Bearer ${minted[1].token}` },
    });
    assert.equal(listRes.status, 200);
    const body = await listRes.json();
    assert.equal(body.ok, true);
    assert.equal(body.limit, 10);
    assert.equal(body.devices.length, 2);
    assert.deepEqual(
      body.devices.map((device) => device.deviceName).sort(),
      ['reader-a', 'reader-b']
    );
    assert.equal(body.devices.find((device) => device.current)?.tokenId, minted[1].tokenId);
    assert.equal(body.devices.filter((device) => device.current).length, 1);
  });
});
