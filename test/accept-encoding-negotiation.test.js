import test from 'node:test';
import assert from 'node:assert/strict';
import { pickAcceptedEncoding } from '../src/services/static-precompress.js';

test('Accept-Encoding negotiation honors q-values and explicit refusals', () => {
  assert.equal(pickAcceptedEncoding('gzip, br;q=0'), 'gzip', 'br;q=0 refuses Brotli');
  assert.equal(pickAcceptedEncoding('br;q=0.5, gzip;q=1'), 'gzip', 'higher gzip quality wins');
  assert.equal(pickAcceptedEncoding('gzip;q=0.5, br;q=1'), 'br', 'higher Brotli quality wins');
  assert.equal(pickAcceptedEncoding('br;q=0, gzip;q=0'), '', 'every supported coding refused');
  assert.equal(pickAcceptedEncoding('identity;q=1, br;q=0'), '', 'identity alone is not a supported compression');
  assert.equal(pickAcceptedEncoding(''), '');
  assert.equal(pickAcceptedEncoding('*'), 'br', 'wildcard accepts the first supported coding');
  assert.equal(pickAcceptedEncoding('br;q=0, *;q=0.5'), 'gzip', 'wildcard still covers gzip when br is refused');
  assert.equal(pickAcceptedEncoding('GZIP'), 'gzip', 'coding names are case-insensitive');
});
