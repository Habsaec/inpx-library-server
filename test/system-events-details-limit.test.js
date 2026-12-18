import test from 'node:test';
import assert from 'node:assert/strict';
import { initDb, db } from '../src/db.js';
import { logSystemEvent } from '../src/services/system-events.js';

test('system event details from an attacker-controlled login name are bounded', () => {
  initDb();
  logSystemEvent('warn', 'auth', 'bounded details test', { client: '1.2.3.4', username: 'x'.repeat(100000) });
  const row = db.prepare("SELECT details, length(details) AS len FROM system_events WHERE message = 'bounded details test' ORDER BY id DESC LIMIT 1").get();
  assert.ok(row);
  assert.ok(row.len <= 4096, `details must be capped, got ${row.len} chars`);
  assert.ok(row.details.includes('"truncated":true'));
  assert.ok(JSON.parse(row.details).preview.includes('"client":"1.2.3.4"'));
  assert.ok(!row.details.includes('x'.repeat(10000)));

  logSystemEvent('info', 'test', 'small details untouched', { ok: true, n: 1 });
  const small = db.prepare("SELECT details FROM system_events WHERE message = 'small details untouched' ORDER BY id DESC LIMIT 1").get();
  assert.deepEqual(JSON.parse(small.details), { ok: true, n: 1 });
});
