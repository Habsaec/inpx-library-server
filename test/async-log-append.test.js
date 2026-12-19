import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { appendLineAsync, drainAsyncLogs } from '../src/utils/async-log-append.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('log backlog counts UTF-8 bytes and rejects entire lines over the per-file limit', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'async-log-'));
  const file = path.join(dir, 'limit.log');
  const other = path.join(dir, 'other.log');
  const limit = 8 * 1024 * 1024;
  try {
    const line = 'я'.repeat(4095) + 'a\n';
    for (let i = 0; i < 1023; i++) appendLineAsync(file, line);
    appendLineAsync(file, line + 'x');
    appendLineAsync(file, line);
    appendLineAsync(file, 'x');
    appendLineAsync(other, 'x'.repeat(limit + 1));
    appendLineAsync(other, 'ok');
    await drainAsyncLogs();
    assert.equal(fs.statSync(file).size, limit);
    assert.equal(fs.readFileSync(other, 'utf8'), 'ok');
    appendLineAsync(file, 'end');
    await drainAsyncLogs();
    assert.equal(fs.statSync(file).size, limit + 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('graceful exit waits for an active file append and the batch behind it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'async-log-'));
  const file = path.join(dir, 'shutdown.log');
  try {
    const logs = new URL('../src/utils/async-log-append.js', import.meta.url).href;
    const stdout = new URL('../src/utils/async-stdout.js', import.meta.url).href;
    const code = `
      import fs from 'node:fs';
      import * as logs from ${JSON.stringify(logs)};
      import { drainAsyncStdout } from ${JSON.stringify(stdout)};
      const file = ${JSON.stringify(file)};
      const append = fs.promises.appendFile;
      fs.promises.appendFile = async (...args) => {
        await new Promise(resolve => setTimeout(resolve, 30));
        return append(...args);
      };
      logs.appendLineAsync(file, 'first');
      await new Promise(resolve => setImmediate(resolve));
      logs.appendLineAsync(file, 'second');
      await Promise.all([drainAsyncStdout(), logs.drainAsyncLogs()]);
      process.exit(0);
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.readFileSync(file, 'utf8'), 'firstsecond');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('appendLineAsync does not write synchronously and keeps line order', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'async-log-'));
  const file = path.join(dir, 'a.log');
  try {
    for (let i = 0; i < 200; i++) appendLineAsync(file, `line ${i}\n`);
    assert.equal(fs.existsSync(file), false, 'nothing written on the calling tick');
    for (let i = 0; i < 50 && !(fs.existsSync(file) && fs.readFileSync(file, 'utf8').split('\n').length > 200); i++) {
      await sleep(20);
    }
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    assert.equal(lines.length, 200);
    assert.deepEqual(lines, Array.from({ length: 200 }, (_, i) => `line ${i}`));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('appendLineAsync flushes pending lines when the process exits', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'async-log-'));
  const file = path.join(dir, 'exit.log');
  try {
    const modUrl = new URL('../src/utils/async-log-append.js', import.meta.url).href;
    const code = `import(${JSON.stringify(modUrl)}).then((m) => { m.appendLineAsync(${JSON.stringify(file)}, 'last words\\n'); process.exit(0); });`;
    const res = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(fs.readFileSync(file, 'utf8'), 'last words\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
