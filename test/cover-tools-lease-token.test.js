import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { initDb, db, getMeta, setMeta, deleteMeta } from '../src/db.js';
import {
  renewInstallLeaseToken,
  releaseInstallLeaseToken
} from '../src/services/cover-tools-installer.js';

const LEASE_KEY = 'cover_tools_install_lock';
const leaseExists = () => Boolean(db.prepare('SELECT 1 FROM meta WHERE key = ?').get(LEASE_KEY));

before(() => { initDb(); });

test('a late lease heartbeat cannot overwrite a newer worker token', () => {
  try {
    setMeta(LEASE_KEY, JSON.stringify({ token: 'new-owner', expiresAt: 111, ownerPid: 2 }));
    assert.equal(renewInstallLeaseToken('stale-owner', 999), false);
    const lease = JSON.parse(getMeta(LEASE_KEY));
    assert.equal(lease.token, 'new-owner');
    assert.equal(lease.expiresAt, 111);
  } finally {
    deleteMeta(LEASE_KEY);
  }
});

test('lease renew and release only touch the matching token and keep the other fields', () => {
  try {
    setMeta(LEASE_KEY, JSON.stringify({ token: 'owner-a', expiresAt: 111, ownerPid: 7 }));
    assert.equal(renewInstallLeaseToken('owner-a', 999), true);
    const lease = JSON.parse(getMeta(LEASE_KEY));
    assert.deepEqual(lease, { token: 'owner-a', expiresAt: 999, ownerPid: 7 });

    releaseInstallLeaseToken('owner-b');
    assert.equal(leaseExists(), true, 'a stale release must not delete a newer lease');
    releaseInstallLeaseToken('owner-a');
    assert.equal(leaseExists(), false);
  } finally {
    deleteMeta(LEASE_KEY);
  }
});

test('malformed lease JSON does not break renew/release', () => {
  try {
    setMeta(LEASE_KEY, '{not-json');
    assert.equal(renewInstallLeaseToken('owner-a', 999), false);
    releaseInstallLeaseToken('owner-a');
    assert.equal(getMeta(LEASE_KEY), '{not-json');
  } finally {
    deleteMeta(LEASE_KEY);
  }
});
