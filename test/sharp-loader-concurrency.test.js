import test from 'node:test';
import assert from 'node:assert/strict';
import { getSharp } from '../src/services/sharp-loader.js';

test('concurrent cold getSharp callers all receive the loaded sharp function', async () => {
  const results = await Promise.all([getSharp(), getSharp(), getSharp()]);
  assert.deepEqual(results.map((value) => typeof value), ['function', 'function', 'function']);
  assert.equal(typeof await getSharp(), 'function');
});
