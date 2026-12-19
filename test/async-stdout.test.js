import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { drainAsyncStdout, installAsyncStream, installAsyncStdout } from '../src/utils/async-stdout.js';

const MODULE_URL = new URL('../src/utils/async-stdout.js', import.meta.url).href;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'async-stdout-'));
}

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(10);
  }
  return predicate();
}

/** Дочерний процесс со stdout/stderr, перенаправленными в один файл (как server-control.js). */
function runWithFileRedirect(code, { file, marker }) {
  const fd = fs.openSync(file, 'a');
  try {
    return spawnSync(process.execPath, ['-e', code], {
      env: { ...process.env, OUT_FILE: file, MARKER_FILE: marker },
      stdio: ['ignore', fd, fd],
      encoding: 'utf8',
      timeout: 30000
    });
  } finally {
    fs.closeSync(fd);
  }
}

const CHILD_PRELUDE = `const fs = require('node:fs');
const marker = process.env.MARKER_FILE;
import(${JSON.stringify(MODULE_URL)}).then((m) => {`;

test('installAsyncStream: file-backed write is deferred, ordered and complete', async () => {
  const dir = makeTempDir();
  const file = path.join(dir, 'out.log');
  const fd = fs.openSync(file, 'a');
  try {
    const written = [];
    const fakeStream = {
      isTTY: false,
      write(chunk) {
        written.push(chunk);
        return true;
      }
    };
    assert.equal(installAsyncStream(fakeStream, fd), true);
    assert.equal(installAsyncStream(fakeStream, fd), false, 'same fd must not be wrapped twice');

    fakeStream.write('one\n');
    fakeStream.write('two\n', 'utf8');
    fakeStream.write(Buffer.from('three\n'));
    fakeStream.write(new Uint8Array(Buffer.from('four\n')));
    assert.equal(written.length, 0, 'no synchronous fallback for a small queue');
    assert.equal(fs.readFileSync(file, 'utf8'), '', 'nothing reaches the file on the calling tick');

    assert.equal(await waitFor(() => fs.readFileSync(file, 'utf8') === 'one\ntwo\nthree\nfour\n'), true);
    assert.equal(written.length, 0, 'asynchronous path used');
  } finally {
    await drainAsyncStdout();
    fs.closeSync(fd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('redirected stdout and stderr preserve bytes when callers reuse memory after callbacks', () => {
  const dir = makeTempDir();
  const file = path.join(dir, 'reuse.log');
  try {
    const result = runWithFileRedirect(`${CHILD_PRELUDE}
  m.installAsyncStdout();
  const bytes = Buffer.from('123456');
  process.stdout.write(bytes.subarray(0, 3), () => bytes.fill(65, 0, 3));
  process.stderr.write(new DataView(bytes.buffer, bytes.byteOffset + 3, 3), () => bytes.fill(66, 3));
});`, { file, marker: file });
    assert.equal(result.status, 0);
    assert.equal(fs.readFileSync(file, 'utf8'), '123456');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('installAsyncStream: keeps the order of many queued chunks', async () => {
  const dir = makeTempDir();
  const file = path.join(dir, 'many.log');
  const fd = fs.openSync(file, 'a');
  try {
    const fakeStream = { isTTY: false, write() { return true; } };
    assert.equal(installAsyncStream(fakeStream, fd), true);
    const expected = Array.from({ length: 500 }, (_, i) => `line ${i}\n`).join('');
    for (let i = 0; i < 500; i += 1) fakeStream.write(`line ${i}\n`);
    assert.equal(await waitFor(() => fs.readFileSync(file, 'utf8') === expected), true);
  } finally {
    await drainAsyncStdout();
    fs.closeSync(fd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('installAsyncStream degrades to the old synchronous write above the queue cap', async () => {
  const dir = makeTempDir();
  const file = path.join(dir, 'cap.log');
  const fd = fs.openSync(file, 'a');
  try {
    const syncWrites = [];
    const fakeStream = {
      isTTY: false,
      write(chunk) {
        syncWrites.push(Buffer.from(chunk));
        fs.writeSync(fd, chunk);
        return true;
      }
    };
    assert.equal(installAsyncStream(fakeStream, fd), true);
    const megabyte = 'x'.repeat(1024 * 1024);
    for (let i = 0; i < 5; i += 1) fakeStream.write(megabyte);
    /* 5 MB > 4 MB cap: накопленное и новый чанк уходят синхронно, память не растёт. */
    assert.ok(syncWrites.length >= 1, 'queue overflow must fall back to a synchronous write');
    assert.equal(syncWrites.reduce((sum, buf) => sum + buf.length, 0), 5 * 1024 * 1024);
    assert.equal(await waitFor(() => fs.statSync(file).size === 5 * 1024 * 1024), true);
  } finally {
    await drainAsyncStdout();
    fs.closeSync(fd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('installAsyncStream refuses non-files and TTY streams', () => {
  const dir = makeTempDir();
  const file = path.join(dir, 'x.log');
  fs.writeFileSync(file, '');
  const dirFd = fs.openSync(dir, 'r');
  const fileFd = fs.openSync(file, 'a');
  try {
    const stream = { isTTY: false, write() { return true; } };
    assert.equal(installAsyncStream(stream, dirFd), false, 'directory fd is not a file');
    assert.equal(installAsyncStream({ isTTY: true, write() { return true; } }, fileFd), false, 'TTY must not be wrapped');
    assert.equal(installAsyncStream(null, fileFd), false, 'no stream — nothing to wrap');
  } finally {
    fs.closeSync(dirFd);
    fs.closeSync(fileFd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('overflow during an active write keeps earlier records in order and reports the dropped write', async (t) => {
  const dir = makeTempDir();
  const file = path.join(dir, 'active.log');
  const fd = fs.openSync(file, 'a');
  const stream = () => ({ write(chunk) { fs.writeSync(fd, chunk); return true; } });
  let release;
  let released = false;
  let started;
  const entered = new Promise((resolve) => { started = resolve; });
  const originalWrite = fs.write;
  t.mock.method(fs, 'write', (...args) => {
    if (release) return originalWrite(...args);
    release = () => {
      if (released) return;
      released = true;
      return originalWrite(...args);
    };
    started();
  });
  try {
    const stdout = stream();
    const stderr = stream();
    installAsyncStream(stdout, fd);
    installAsyncStream(stderr, fd);
    stdout.write('out-1\n');
    await entered;
    stderr.write('err-2\n');
    stdout.write(Buffer.alloc(4 * 1024 * 1024, 120));
    const drained = drainAsyncStdout();
    release();
    await drained;
    assert.equal(fs.readFileSync(file, 'utf8'),
      'out-1\nerr-2\n[log] dropped 1 stdout/stderr writes (log backlog limit)\n');
  } finally {
    if (release && !released) release();
    await drainAsyncStdout();
    fs.closeSync(fd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('installAsyncStdout is idempotent and a no-op for the test runner stream', () => {
  /* Тест-раннер держит stdout тестового процесса трубой, а не файлом: обёртка не ставится. */
  assert.equal(installAsyncStdout(), false);
  assert.equal(installAsyncStdout(), false);
});

test('installAsyncStdout leaves a pipe (Docker/test runner) untouched', () => {
  const dir = makeTempDir();
  const marker = path.join(dir, 'marker.json');
  try {
    const code = `${CHILD_PRELUDE}
  const before = process.stdout.write;
  const wrapped = m.installAsyncStdout();
  const same = process.stdout.write === before;
  fs.writeFileSync(marker, JSON.stringify({ wrapped, same }));
  console.log('PIPE-OK');
  process.exit(0);
});`;
    const result = spawnSync(process.execPath, ['-e', code], {
      env: { ...process.env, MARKER_FILE: marker },
      encoding: 'utf8',
      timeout: 30000
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /PIPE-OK/);
    assert.deepEqual(JSON.parse(fs.readFileSync(marker, 'utf8')), { wrapped: false, same: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('installAsyncStdout keeps the interleaved stdout/stderr order in one shared file', () => {
  const dir = makeTempDir();
  const file = path.join(dir, 'order.log');
  const marker = path.join(dir, 'marker.json');
  try {
    /* One file behind two fds (server-control.js): the log must follow the call order, not the
       threadpool completion order of two independent queues. */
    const code = `${CHILD_PRELUDE}
  m.installAsyncStdout();
  fs.writeFileSync(marker, '1');
  process.stdout.write('out-1\\n');
  process.stderr.write('err-2\\n');
  process.stdout.write('out-3\\n');
  process.exit(0);
});`;
    const result = runWithFileRedirect(code, { file, marker });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.readFileSync(file, 'utf8'), 'out-1\nerr-2\nout-3\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('installAsyncStdout with a file redirect: all lines, order, stderr and exit flush', () => {
  const dir = makeTempDir();
  const file = path.join(dir, 'server.log');
  const marker = path.join(dir, 'marker.json');
  try {
    const code = `${CHILD_PRELUDE}
  const wrapped = m.installAsyncStdout();
  const wrappedAgain = m.installAsyncStdout();
  fs.writeFileSync(marker, JSON.stringify({ wrapped, wrappedAgain }));
  for (let i = 0; i < 3000; i += 1) console.log('line ' + i);
  console.error('stderr line');
  console.log('END');
  process.exit(0);
});`;
    const result = runWithFileRedirect(code, { file, marker });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(marker, 'utf8')), { wrapped: true, wrappedAgain: false });

    const lines = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line !== '');
    const stdoutLines = lines.filter((line) => line.startsWith('line '));
    assert.equal(stdoutLines.length, 3000, 'every queued line is flushed on exit');
    assert.deepEqual(stdoutLines, Array.from({ length: 3000 }, (_, i) => `line ${i}`));
    assert.ok(lines.indexOf('END') > lines.lastIndexOf('line 2999'), 'stdout tail keeps its order after the queued lines');
    assert.equal(lines.includes('stderr line'), true, 'stderr reaches the same redirected file');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('installAsyncStdout flushes a large single chunk completely', () => {
  const dir = makeTempDir();
  const file = path.join(dir, 'big.log');
  const marker = path.join(dir, 'marker.json');
  try {
    const code = `${CHILD_PRELUDE}
  m.installAsyncStdout();
  fs.writeFileSync(marker, '1');
  process.stdout.write('x'.repeat(1500000));
  process.exit(0);
});`;
    const result = runWithFileRedirect(code, { file, marker });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.statSync(file).size, 1500000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
