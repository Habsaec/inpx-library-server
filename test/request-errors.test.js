/**
 * Client body-parser errors (malformed JSON / body over the limit / unsupported charset) must be
 * answered 400/413/415 and must NOT reach the "unhandled request error" handler (which logs ERROR
 * and answers 500). Before the fix anyone could spam the ERROR journal anonymously with a broken body.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isClientRequestError,
  clientRequestBodyErrorMessage,
  sendClientRequestError
} from '../src/middleware/request-errors.js';

function makeRes() {
  const state = { statusCode: 200, contentType: '', body: null, ended: false, headersSent: false };
  const res = {
    status(code) { state.statusCode = code; return res; },
    json(body) { state.body = body; state.kind = 'json'; return res; },
    type(value) { state.contentType = value; state.kind = 'text'; return res; },
    send(body) { state.body = body; return res; },
    end() { state.ended = true; return res; }
  };
  state.res = res;
  return state;
}

const malformedJson = Object.assign(new SyntaxError('Unexpected end of JSON input'), { type: 'entity.parse.failed', status: 400 });
const tooLarge = Object.assign(new Error('request entity too large'), { type: 'entity.too.large', status: 413 });
const badCharset = Object.assign(new Error('unsupported charset "KOI8-R"'), { type: 'charset.unsupported', status: 415, charset: 'koi8-r' });

test('isClientRequestError recognises body-parser errors and ignores server faults', () => {
  assert.equal(isClientRequestError(malformedJson), true);
  assert.equal(isClientRequestError(tooLarge), true);
  assert.equal(isClientRequestError(badCharset), true);
  assert.equal(isClientRequestError(Object.assign(new Error('x'), { status: 400 })), true, 'raw-body errors without type');
  assert.equal(isClientRequestError(Object.assign(new Error('boom'), { status: 500 })), false);
  assert.equal(isClientRequestError(new Error('boom')), false);
});

test('clientRequestBodyErrorMessage picks a message per status', () => {
  assert.equal(clientRequestBodyErrorMessage(400), clientRequestBodyErrorMessage({ status: 400 }));
  assert.notEqual(clientRequestBodyErrorMessage(400), clientRequestBodyErrorMessage(413));
  assert.notEqual(clientRequestBodyErrorMessage(413), clientRequestBodyErrorMessage(415));
});

test('malformed JSON on /api/* answers 400 VALIDATION JSON (not 500)', () => {
  const res = makeRes();
  assert.equal(sendClientRequestError({ path: '/api/preferences' }, res.res, malformedJson), true);
  assert.equal(res.statusCode, 400);
  assert.equal(res.kind, 'json');
  assert.equal(res.body.ok, false);
  assert.equal(res.body.code, 'VALIDATION');
  assert.ok(res.body.error);
});

test('oversized body on /api/* answers 413 JSON', () => {
  const res = makeRes();
  assert.equal(sendClientRequestError({ path: '/api/import/reading' }, res.res, tooLarge), true);
  assert.equal(res.statusCode, 413);
  assert.equal(res.body.code, 'VALIDATION');
  assert.match(res.body.error, /large|больш/i);
});

test('unsupported charset answers 415 JSON', () => {
  const res = makeRes();
  assert.equal(sendClientRequestError({ path: '/api/preferences' }, res.res, badCharset), true);
  assert.equal(res.statusCode, 415);
  assert.equal(res.body.code, 'VALIDATION');
  assert.match(res.body.error, /charset|кодировк|content type/i);
});

test('HTML pages get a plain-text 4xx instead of the 500 page', () => {
  for (const error of [malformedJson, tooLarge, badCharset]) {
    const res = makeRes();
    assert.equal(sendClientRequestError({ path: '/profile/home-layout' }, res.res, error), true);
    assert.ok(res.statusCode >= 400 && res.statusCode < 500, `status ${res.statusCode}`);
    assert.equal(res.kind, 'text');
    assert.equal(res.contentType, 'text/plain');
    assert.equal(typeof res.body, 'string');
  }
});

test('a server error is passed through untouched', () => {
  const res = makeRes();
  assert.equal(sendClientRequestError({ path: '/api/preferences' }, res.res, Object.assign(new Error('boom'), { status: 500 })), false);
  assert.equal(res.body, null);
  assert.equal(res.ended, false);
});
