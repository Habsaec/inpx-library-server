import crypto from 'node:crypto';

export function makeFolderBookId(sourceId, relativePath) {
  return crypto.createHash('sha256').update(`${sourceId}:${relativePath}`).digest('hex').slice(0, 32);
}
