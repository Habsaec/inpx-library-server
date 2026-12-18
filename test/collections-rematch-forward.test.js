import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const fixture = fileURLToPath(new URL('./helpers/fake-follower-collections.mjs', import.meta.url));

test('a non-leader worker schedules a collections rematch request to the primary/leader', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collections-rematch-'));
  try {
    const child = fork(fixture, [], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        DATA_DIR: dataDir,
        NODE_UNIQUE_ID: '1',
        INPX_CLUSTER_LEADER: '0'
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc']
    });
    let message = null;
    let stderr = '';
    child.on('message', (msg) => {
      if (msg?.type === 'collections-rematch') message = msg;
    });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    const code = await new Promise((resolve) => child.on('exit', resolve));
    assert.equal(code, 0, stderr);
    assert.deepEqual(message, { type: 'collections-rematch', immediate: true },
      'follower must forward the rematch request instead of silently returning');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
