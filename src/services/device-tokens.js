/**
 * Device tokens of the Android reader (QR pairing / `POST /api/auth/device`).
 *
 * One `meta` row per issued token, plus a hash→user index for bearer auth. A QR login or a retry
 * must not mint unlimited rows, so a user has at most `DEVICE_TOKEN_LIMIT` devices; the profile
 * lists them and can revoke a lost one (otherwise the slot stayed occupied forever).
 */
import crypto from 'node:crypto';
import { db, getMeta, setMeta, deleteMeta, countMetaByPrefix, listMetaByPrefix } from '../db.js';

export const DEVICE_TOKEN_LIMIT = 10;

export function deviceTokenMetaKey(username, tokenId) {
  return `device_token:${username}:${tokenId}`;
}

function deviceTokenPrefix(username) {
  return `device_token:${username}:`;
}

function hashDeviceToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

export function countActiveDeviceTokens(username) {
  return countMetaByPrefix(deviceTokenPrefix(username));
}

/** @returns {{token:string, tokenId:string, deviceName:string}|null} null when the per-user limit is hit. */
const mintDeviceTokenTransaction = db.transaction((username, deviceNameRaw) => {
  if (countActiveDeviceTokens(username) >= DEVICE_TOKEN_LIMIT) return null;
  const token = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashDeviceToken(token);
  const tokenId = token.slice(0, 16);
  const deviceName = String(deviceNameRaw || 'INPX Reader').slice(0, 128);
  setMeta(deviceTokenMetaKey(username, tokenId), JSON.stringify({
    user: username,
    tokenHash,
    deviceName,
    createdAt: new Date().toISOString(),
  }));
  setMeta(`device_token_hash:${tokenHash}`, `${username}:${tokenId}`);
  return { token, tokenId, deviceName };
});

export function mintDeviceToken(username, deviceNameRaw) {
  return mintDeviceTokenTransaction.immediate(username, deviceNameRaw);
}

/** Active devices of one user, newest first (the current token is marked by the caller). */
export function listDeviceTokens(username) {
  const prefix = deviceTokenPrefix(String(username || ''));
  const devices = [];
  for (const row of listMetaByPrefix(prefix)) {
    let meta = {};
    try {
      meta = JSON.parse(row.value) || {};
    } catch {
      /* a broken row is still a device: show it so it can be revoked */
    }
    devices.push({
      tokenId: row.key.slice(prefix.length),
      deviceName: String(meta.deviceName || 'INPX Reader'),
      createdAt: String(meta.createdAt || ''),
    });
  }
  return devices.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Removes a token and its hash index; false when the user has no such device. */
export function revokeDeviceToken(username, tokenId) {
  const id = String(tokenId || '').slice(0, 32);
  if (!id) return false;
  const metaKey = deviceTokenMetaKey(username, id);
  const raw = getMeta(metaKey);
  if (!raw) return false;
  try {
    const meta = JSON.parse(raw);
    /* Hard delete both keys: setMeta(key, '') left tombstones and the meta table grew forever. */
    if (meta.tokenHash) deleteMeta(`device_token_hash:${meta.tokenHash}`);
  } catch {
    /* ignore a broken row, the main key is still removed */
  }
  deleteMeta(metaKey);
  return true;
}

/** The `tokenId` of the Bearer token that made this request, or '' for basic auth. */
export function currentDeviceTokenId(req) {
  const match = /^Bearer\s+(.+)$/i.exec(String(req?.headers?.authorization || ''));
  return match ? match[1].trim().slice(0, 16) : '';
}
