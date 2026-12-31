/**
 * `hasActiveRequests()` gates background SQLite maintenance (WAL checkpoint). A live-log SSE
 * response stays open for the whole admin session, so it must stop counting as an in-flight
 * request; otherwise the checkpoint is postponed forever.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  createPerfMetricsMiddleware, hadRecentCacheActivity, hadRecentClientTraffic, hasActiveRequests, markStreamingResponse,
} from '../src/services/perf-metrics.js';

function fakeRequest(path = '/api/admin/runtime-logs/stream') {
  return { method: 'GET', path, baseUrl: '', route: { path } };
}

function fakeResponse() {
  return Object.assign(new EventEmitter(), { statusCode: 200 });
}

test('position sync defers ANALYZE without retaining catalog memory, probes defer neither', () => {
  const middleware = createPerfMetricsMiddleware();
  for (const path of ['/health', '/ready', '/health/perf', '/api/index-status', '/monitoring/snapshot', '/api/operations']) {
    const res = fakeResponse();
    middleware(fakeRequest(path), res, () => {});
    res.emit('finish');
    assert.equal(hadRecentClientTraffic(3000), false);
  }
  for (const method of ['GET', 'POST']) {
    const res = fakeResponse();
    middleware({ ...fakeRequest('/api/books/book-id/position'), method }, res, () => {});
    assert.equal(hasActiveRequests(), true);
    res.emit('finish');
    assert.equal(hadRecentClientTraffic(3000), true);
    assert.equal(hadRecentCacheActivity(3000), false);
  }
  const res = fakeResponse();
  middleware(fakeRequest('/api/books/book-id/content'), res, () => {});
  res.emit('finish');
  assert.equal(hadRecentCacheActivity(3000), true);
  assert.equal(hadRecentClientTraffic(3000, Date.now() + 3000), false);
});

test('an SSE response stops counting as an in-flight request', () => {
  const middleware = createPerfMetricsMiddleware();
  const req = fakeRequest();
  const res = fakeResponse();
  let nextCalled = false;
  middleware(req, res, () => { nextCalled = true; });
  assert.equal(nextCalled, true);
  assert.equal(hasActiveRequests(), true, 'a fresh request counts while it is being handled');

  markStreamingResponse(res);
  assert.equal(hasActiveRequests(), false, 'the live-log stream no longer postpones maintenance');

  markStreamingResponse(res);
  res.emit('close');
  assert.equal(hasActiveRequests(), false, 'the stream does not release the slot twice');
});

test('a normal request releases its slot when it finishes', () => {
  const middleware = createPerfMetricsMiddleware();
  const req = fakeRequest('/api/books/b1');
  const res = fakeResponse();
  middleware(req, res, () => {});
  assert.equal(hasActiveRequests(), true);
  res.emit('finish');
  assert.equal(hasActiveRequests(), false);
  res.emit('close');
  assert.equal(hasActiveRequests(), false);
});
