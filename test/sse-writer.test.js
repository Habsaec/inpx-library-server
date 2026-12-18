import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createSseWriter } from '../src/services/sse-writer.js';

function fakeRes({ allow = true } = {}) {
  const res = new EventEmitter();
  res.destroyed = false;
  res.writableEnded = false;
  res.writableLength = 0;
  res.allowWrite = allow;
  res.written = [];
  res.write = (chunk) => {
    res.written.push(chunk);
    return res.allowWrite;
  };
  res.destroy = () => { res.destroyed = true; };
  return res;
}

test('an SSE stream pauses live updates while the response is backpressured and resumes after drain', () => {
  const res = fakeRes({ allow: false });
  let closed = 0;
  const sse = createSseWriter(res, () => { closed += 1; });

  assert.equal(sse.write('first\n'), true, 'the first write is accepted even when it fills the buffer');
  assert.equal(sse.blocked, true);
  assert.equal(res.destroyed, false, 'backpressure alone must not drop a client that will drain');

  assert.equal(sse.write('second\n'), true);
  assert.deepEqual(res.written, ['first\n'], 'updates must not pile up in the ServerResponse buffer');

  res.allowWrite = true;
  res.emit('drain');
  assert.equal(sse.blocked, false);
  sse.write('third\n');
  assert.deepEqual(res.written, ['first\n', 'third\n']);
  assert.equal(closed, 0);
});

test('a permanently blocked SSE client is disconnected once its buffer exceeds the cap', () => {
  const res = fakeRes({ allow: false });
  let closed = 0;
  const sse = createSseWriter(res, () => { closed += 1; }, { maxBufferedBytes: 100 });

  sse.write('first\n');
  res.writableLength = 101;
  assert.equal(sse.write('second\n'), false);
  assert.equal(closed, 1, 'cleanup must run once when the slow client is dropped');
  assert.equal(res.destroyed, true);
  assert.deepEqual(res.written, ['first\n']);
  assert.equal(sse.write('third\n'), false);
  assert.equal(closed, 1, 'late writes after close must not run cleanup twice');
});

test('a throwing SSE write closes and destroys the stream instead of escaping the subscriber callback', () => {
  const res = fakeRes();
  let closed = 0;
  res.write = () => { throw new Error('socket closed'); };
  const sse = createSseWriter(res, () => { closed += 1; });
  assert.equal(sse.write('chunk\n'), false);
  assert.equal(closed, 1);
  assert.equal(res.destroyed, true);
});
