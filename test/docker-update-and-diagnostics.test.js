import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { isRunningInDocker } from '../src/services/self-update.js';
import {
  isDebugLoggingEnabled,
  setDebugLoggingEnabled,
  debugLog,
  getRecentRuntimeLogs,
  getRuntimeLogFilePath,
  readRuntimeLogTail,
} from '../src/services/runtime-logs.js';
import { redactDiagnosticText, buildDiagnosticReport } from '../src/services/diagnostics.js';
import { renderAdminUpdate } from '../src/templates/admin/operations.js';
import { renderAdminEvents } from '../src/templates/admin/users-events.js';

describe('Docker self-update guard & admin diagnostics', () => {
  const prevDockerEnv = process.env.INPX_IN_DOCKER;

  it('diagnostics keep a full first line at the byte boundary and skip a cut line', () => {
    const file = getRuntimeLogFilePath();
    const line = 'я'.repeat(510) + 'ab\n';
    const tail = line + '\n';
    fs.writeFileSync(file, 'older\n' + tail, { flag: 'wx' });
    try {
      assert.equal(readRuntimeLogTail(1024), tail);
      fs.appendFileSync(file, 'last\n');
      assert.equal(readRuntimeLogTail(1024), '\nlast\n');
    } finally {
      fs.unlinkSync(file);
    }
  });

  afterEach(() => {
    if (prevDockerEnv === undefined) delete process.env.INPX_IN_DOCKER;
    else process.env.INPX_IN_DOCKER = prevDockerEnv;
    setDebugLoggingEnabled(false);
  });

  it('isRunningInDocker respects INPX_IN_DOCKER override', () => {
    process.env.INPX_IN_DOCKER = '0';
    assert.equal(isRunningInDocker(), false);

    process.env.INPX_IN_DOCKER = '1';
    assert.equal(isRunningInDocker(), true);
  });

  it('renderAdminUpdate keeps self-update controls and shows non-blocking Docker hint when inDocker=true', () => {
    const base = {
      user: { username: 'admin', role: 'admin' },
      stats: {},
      indexStatus: {},
      operations: { appVersion: '2.19.0' },
      csrfToken: 'csrf-tok',
    };
    const dockerHtml = renderAdminUpdate({ ...base, inDocker: true });
    assert.match(dockerHtml, /data-docker-update-notice/);
    assert.match(dockerHtml, /docker compose pull/);
    assert.match(dockerHtml, /id="update-zip-input"/);
    assert.match(dockerHtml, /id="update-apply-btn"/);

    const hostHtml = renderAdminUpdate({ ...base, inDocker: false });
    assert.doesNotMatch(hostHtml, /data-docker-update-notice/);
    assert.match(hostHtml, /id="update-zip-input"/);
    assert.match(hostHtml, /id="update-apply-btn"/);
  });

  it('debugLog emits entries only when debug logging is enabled', () => {
    setDebugLoggingEnabled(false);
    assert.equal(isDebugLoggingEnabled(), false);
    assert.equal(debugLog('diag-test', 'should-not-log-1'), false);

    setDebugLoggingEnabled(true);
    assert.equal(isDebugLoggingEnabled(), true);
    assert.equal(debugLog('diag-test', 'debug-entry-visible', { step: 1 }), true);

    const recent = getRecentRuntimeLogs(20);
    assert.equal(recent.some((e) => e.level === 'debug' && e.source === 'diag-test' && e.message === 'debug-entry-visible'), true);
    assert.equal(recent.some((e) => e.message === 'should-not-log-1'), false);
  });

  it('redactDiagnosticText and buildDiagnosticReport strip secrets', () => {
    const raw = [
      'password=supersecret123',
      '{"smtp_pass":"mail-pass-99","client_secret":"oidc-sec-42","bot_token":"123456789:ABCDEF_ghijklmno1234567890"}',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
      'Authorization: Basic dXNlcjpwYXNz',
    ].join('\n');

    const redacted = redactDiagnosticText(raw);
    assert.doesNotMatch(redacted, /supersecret123/);
    assert.doesNotMatch(redacted, /mail-pass-99/);
    assert.doesNotMatch(redacted, /oidc-sec-42/);
    assert.doesNotMatch(redacted, /ABCDEF_ghijklmno1234567890/);
    assert.doesNotMatch(redacted, /eyJhbGciOiJIUzI1NiJ9/);
    assert.doesNotMatch(redacted, /dXNlcjpwYXNz/);

    const report = buildDiagnosticReport({
      appVersion: '2.19.0',
      inDocker: true,
      debugLogging: true,
      stats: { totalBooks: 123, totalAuthors: 45 },
      recentEvents: [{ level: 'info', category: 'admin', message: 'token=my-secret-token', createdAt: '2026-12-13' }],
      runtimeLogTail: raw,
    });
    assert.match(report, /App version: 2\.19\.0/);
    assert.match(report, /Docker: yes/);
    assert.match(report, /Debug logging: enabled/);
    assert.match(report, /Books: 123/);
    assert.doesNotMatch(report, /my-secret-token/);
    assert.doesNotMatch(report, /supersecret123/);
  });

  it('renderAdminEvents includes debug logging toggle form and diagnostics download link', () => {
    const html = renderAdminEvents({
      user: { username: 'admin', role: 'admin' },
      stats: {},
      indexStatus: {},
      debugLogging: true,
      csrfToken: 'csrf-123',
    });
    assert.match(html, /action="\/admin\/diagnostics\/debug-logging"/);
    assert.match(html, /name="debug_logging" value="1" checked/);
    assert.match(html, /href="\/admin\/diagnostics\/download"/);
  });
});
