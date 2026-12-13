/** Android sign-in sessions for password and QR login. */
import crypto from 'node:crypto';
import { db, getMeta, setMeta, deleteMeta } from '../db.js';

export function deviceTokenMetaKey(username, tokenId) {
  return `device_token:${username}:${tokenId}`;
}

function hashDeviceToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

const mintDeviceTokenTransaction = db.transaction((username, deviceNameRaw) => {
  const token = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashDeviceToken(token);
  const tokenId = token.slice(0, 16);
  const deviceName = String(deviceNameRaw || 'INPX Reader').slice(0, 128);
  setMeta(deviceTokenMetaKey(username, tokenId), JSON.stringify({ tokenHash }));
  setMeta(`device_token_hash:${tokenHash}`, `${username}:${tokenId}`);
  return { token, tokenId, deviceName };
});

export function mintDeviceToken(username, deviceNameRaw) {
  return mintDeviceTokenTransaction.immediate(username, deviceNameRaw);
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
