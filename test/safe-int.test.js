import test from 'node:test';
import assert from 'node:assert';
import { safePage, safePositiveInt, MAX_PAGE, MAX_SAFE_POSITIVE_INT } from '../src/utils/safe-int.js';

test('safePage never returns NaN', () => {
  assert.strictEqual(safePage(undefined), 1);
  assert.strictEqual(safePage(''), 1);
  assert.strictEqual(safePage('3'), 3);
  assert.strictEqual(safePage('-1'), 1);
  assert.strictEqual(safePage('bogus'), 1);
});

test('safePositiveInt respects min', () => {
  assert.strictEqual(safePositiveInt(5, 1, 2), 5);
  assert.strictEqual(safePositiveInt(0, 10, 3), 10);
});

test('safePage clamps numbers that would overflow the SQLite OFFSET binding', () => {
  // Regression: ?page=1e21 used to reach searchCatalog as offset 2.4e22 and answer 500 "datatype mismatch".
  const huge = safePage('1e21');
  assert.strictEqual(huge, MAX_PAGE);
  assert.ok((huge - 1) * 200 <= 2 ** 63 - 1, 'offset for pageSize 200 stays inside signed 64-bit');
  assert.strictEqual(safePage(String(Number.MAX_SAFE_INTEGER)), MAX_PAGE);
  assert.strictEqual(safePage('1000000001'), MAX_PAGE);
  assert.strictEqual(safePage(String(MAX_PAGE)), MAX_PAGE);
  // Non-finite input keeps the old fallback.
  assert.strictEqual(safePage(Infinity), 1);
  assert.strictEqual(safePage('-Infinity'), 1);
});

test('safePositiveInt clamps huge finite values', () => {
  assert.strictEqual(safePositiveInt('1e21', 1), MAX_SAFE_POSITIVE_INT);
  assert.strictEqual(safePositiveInt(Number.MAX_SAFE_INTEGER, 1), MAX_SAFE_POSITIVE_INT);
  assert.strictEqual(safePositiveInt('9007199254740992', 1), MAX_SAFE_POSITIVE_INT);
  assert.strictEqual(safePositiveInt(7, 1, 2), 7);
});
