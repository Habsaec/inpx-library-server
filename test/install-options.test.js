import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import dotenv from 'dotenv';
import { saveOptions, checkPort } from '../scripts/install-options.mjs';

test('new installation saves the port and data folder without replacing a config or database', () => {
  const root = fs.mkdtempSync(path.join(process.env.DATA_DIR, 'setup-'));
  const dir = path.join(root, 'Мои книги #1');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'library.db'), 'existing');
  assert.throws(() => saveOptions(root, 3020, dir), /already exists/);
  assert.throws(() => saveOptions(root, 65536, 'data'), RangeError);
  const next = dir + ' copy';
  saveOptions(root, 3020, next);
  assert.throws(() => saveOptions(root, 4000, next), /EEXIST/);
  const env = dotenv.parse(fs.readFileSync(path.join(root, '.env')));
  assert.equal(env.PORT, '3020');
  assert.equal(path.resolve(env.DATA_DIR), next);
  assert.equal(fs.readFileSync(path.join(dir, 'library.db'), 'utf8'), 'existing');
});

test('installer rejects invalid or occupied ports and releases the checked port', async () => {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, resolve));
  const port = server.address().port;
  try {
    await assert.rejects(checkPort(port), { code: 'EADDRINUSE' });
    await assert.rejects(checkPort('3000\nPORT=0'), RangeError);
  } finally { await new Promise(resolve => server.close(resolve)); }
  await checkPort(port);
  await checkPort(port);
});
