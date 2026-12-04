import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const CONFIG_URL = new URL('../src/config.js', import.meta.url).href;
const DB_URL = new URL('../src/db.js', import.meta.url).href;

/**
 * Дочерний процесс со своим DATA_DIR: конфиг/БД инициализируются от env, а не от текущего процесса.
 * Возвращает stdout; временный каталог удаляется.
 */
function runChild(code, extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-wal-cfg-'));
  try {
    const env = { ...process.env, DATA_DIR: dir, SESSION_SECRET: 'x'.repeat(40) };
    delete env.SQLITE_WAL_AUTOCHECKPOINT;
    if (extraEnv.SQLITE_WAL_AUTOCHECKPOINT !== undefined) {
      env.SQLITE_WAL_AUTOCHECKPOINT = extraEnv.SQLITE_WAL_AUTOCHECKPOINT;
    }
    const res = spawnSync(process.execPath, ['-e', code], { env, encoding: 'utf8', timeout: 60000 });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function configWal(rawEnvValue) {
  const code = `import(${JSON.stringify(CONFIG_URL)}).then((m) => {
  console.log('CFG ' + JSON.stringify({ wal: m.config.sqliteWalAutocheckpoint }));
});`;
  const env = rawEnvValue === undefined ? {} : { SQLITE_WAL_AUTOCHECKPOINT: rawEnvValue };
  const out = runChild(code, env);
  const line = out.split(/\r?\n/).find((l) => l.startsWith('CFG '));
  assert.ok(line, `no config marker in: ${out.slice(0, 500)}`);
  return JSON.parse(line.slice(4)).wal;
}

test('SQLITE_WAL_AUTOCHECKPOINT: default 1000, 0 disables, explicit value wins', () => {
  assert.equal(configWal(undefined), 1000);
  assert.equal(configWal('0'), 0);
  assert.equal(configWal('4000'), 4000);
});

test('SQLITE_WAL_AUTOCHECKPOINT: invalid value falls back to 1000', () => {
  assert.equal(configWal('not-a-number'), 1000);
});

test('the main connection applies SQLITE_WAL_AUTOCHECKPOINT (0 = off)', () => {
  const code = `import(${JSON.stringify(DB_URL)}).then((m) => {
  console.log('PRAGMA ' + m.db.pragma('wal_autocheckpoint', { simple: true }));
  m.db.close();
});`;
  const out = runChild(code, { SQLITE_WAL_AUTOCHECKPOINT: '0' });
  const line = out.split(/\r?\n/).find((l) => l.startsWith('PRAGMA '));
  assert.ok(line, `no pragma marker in: ${out.slice(0, 500)}`);
  assert.equal(line.trim(), 'PRAGMA 0');
});
