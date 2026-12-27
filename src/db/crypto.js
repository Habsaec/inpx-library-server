import crypto from 'node:crypto';
import { config } from '../config.js';

/* scrypt is deliberately slow (~25 ms); the secret is fixed per process, so derive once.
   Uncached, the Telegram token decrypt on every signed-in book page was ~40% of CPU. */
let _encKey = null;
let _encKeySecret = null;
function deriveEncKey() {
  if (!_encKey || _encKeySecret !== config.sessionSecret) {
    _encKeySecret = config.sessionSecret;
    _encKey = crypto.scryptSync(config.sessionSecret, 'smtp-enc-salt', 32);
  }
  return _encKey;
}

export function encryptValue(plaintext) {
  if (!plaintext) return '';
  const key = deriveEncKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return iv.toString('hex') + ':' + tag.toString('hex') + ':' + enc.toString('hex');
}

export function decryptValue(stored) {
  if (!stored || !stored.includes(':')) return stored;
  const parts = stored.split(':');
  if (parts.length !== 3) return stored;
  try {
    const [ivHex, tagHex, encHex] = parts;
    const key = deriveEncKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    return decipher.update(Buffer.from(encHex, 'hex'), undefined, 'utf8') + decipher.final('utf8');
  } catch {
    console.warn('[WARN] Failed to decrypt a stored value — session secret may have changed. Re-enter the value in admin panel.');
    return '';
  }
}
