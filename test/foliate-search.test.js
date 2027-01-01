import test from 'node:test';
import assert from 'node:assert/strict';
import { search } from '../public/foliate/search.js';

test('reader search preserves exclusive offsets at the end of a node and document', () => {
  const hits = [...search(['Bo', 'ok', 'Book'], 'book')];
  assert.deepEqual(hits.map(hit => hit.range), [
    { startIndex: 0, startOffset: 0, endIndex: 1, endOffset: 2 },
    { startIndex: 2, startOffset: 0, endIndex: 2, endOffset: 4 }
  ]);
  assert.deepEqual(hits.map(hit => hit.excerpt.match), ['Book', 'Book']);
  assert.deepEqual([...search(['book'], '')], []);
});

test('overlapping matches can span identical nodes and intervening formatting', () => {
  const hits = [...search(['aa', 'a', 'aa'], 'aaaa')];
  assert.deepEqual(hits.map(hit => hit.range), [
    { startIndex: 0, startOffset: 0, endIndex: 2, endOffset: 1 },
    { startIndex: 0, startOffset: 1, endIndex: 2, endOffset: 2 }
  ]);
  assert.deepEqual(hits.map(hit => hit.excerpt.match), ['aaaa', 'aaaa']);
});

test('reader search respects case, words, whitespace, accents and non-English text', () => {
  assert.equal([...search(['Example'], 'example', { sensitivity: 'case' })].length, 0);
  assert.equal([...search(['Examples'], 'example', { granularity: 'word' })].length, 0);
  assert.equal([...search(['one  two'], 'one two')].length, 1);
  assert.equal([...search(['café'], 'cafe')].length, 1);
  assert.equal([...search(['Текст'], 'текст', { locales: 'ru' })].length, 1);
  const hit = [...search(['İ', 'A+', 'b'], 'a+b', { sensitivity: 'accent' })];
  assert.deepEqual(hit.map(x => x.excerpt.match), ['A+b']);
  assert.equal(hit[0].range.startIndex, 1);
});
