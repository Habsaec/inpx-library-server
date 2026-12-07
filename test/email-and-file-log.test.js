import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initDb, setSmtpSettings } from '../src/db.js';
import { createSmtpTransport } from '../src/services/email.js';
import {
  getIndexLogPathForAppend,
  appendIndexDiaryLine,
  mirrorIndexingLogsToDataFile
} from '../src/services/file-log.js';

test('createSmtpTransport throws when SMTP is not configured and builds transport when configured', () => {
  initDb();
  setSmtpSettings({ host: '', port: 587, secure: false, user: '', pass: '', from: '' });
  assert.throws(() => createSmtpTransport(), /SMTP не настроен/);

  setSmtpSettings({
    host: 'smtp.example.test',
    port: 587,
    secure: false,
    user: 'mailer',
    pass: 'ab cd ef',
    from: 'lib@example.test'
  });
  const { transporter, senderEmail } = createSmtpTransport();
  assert.equal(senderEmail, 'lib@example.test');
  assert.equal(typeof transporter.sendMail, 'function');
  transporter.close?.();

  // Fallback sender when `from` is omitted
  setSmtpSettings({
    host: 'smtp.example.test',
    port: 465,
    secure: true,
    user: '',
    pass: '',
    from: ''
  });
  const anon = createSmtpTransport();
  assert.equal(anon.senderEmail, 'library@localhost');
  anon.transporter.close?.();

  setSmtpSettings({ host: '', port: 587, secure: false, user: '', pass: '', from: '' });
});

test('file-log resolves INDEX_LOG_FILE overrides and mirrors indexing console lines', async () => {
  const prev = process.env.INDEX_LOG_FILE;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-log-test-'));
  const customLog = path.join(dir, 'custom-index.log');
  try {
    process.env.INDEX_LOG_FILE = '0';
    assert.equal(getIndexLogPathForAppend(), null);
    process.env.INDEX_LOG_FILE = 'false';
    assert.equal(getIndexLogPathForAppend(), null);
    process.env.INDEX_LOG_FILE = customLog;
    assert.equal(getIndexLogPathForAppend(), path.resolve(customLog));

    appendIndexDiaryLine('heartbeat 1');
    mirrorIndexingLogsToDataFile();
    // Second call is idempotent
    mirrorIndexingLogsToDataFile();

    console.log('[index] mirrored test message', { count: 2 });
    console.warn('[backfill] mirrored warning', new Error('sample'));
    console.error('[FTS] mirrored error');
    console.log('non-matching line should be ignored');

    // Give async append queue a brief tick to flush
    await new Promise((r) => setTimeout(r, 150));
    const text = fs.readFileSync(customLog, 'utf8');
    assert.match(text, /DIA heartbeat 1/);
    assert.match(text, /\[index\] mirrored test message/);
    assert.match(text, /\[backfill\] mirrored warning/);
    assert.match(text, /\[FTS\] mirrored error/);
    assert.doesNotMatch(text, /non-matching line should be ignored/);
  } finally {
    if (prev === undefined) delete process.env.INDEX_LOG_FILE;
    else process.env.INDEX_LOG_FILE = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
