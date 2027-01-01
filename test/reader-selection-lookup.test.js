import test from 'node:test';
import assert from 'node:assert/strict';
import { findEarlierMentions } from '../public/reader-shared/selection-lookup.js';

test('reader cancels a lookup even without AbortSignal.throwIfAborted on Android 11', async () => {
  const doc = {};
  const range = { startContainer: { ownerDocument: doc }, cloneRange: () => ({ collapse() {} }) };
  const input = {
    view: { book: { sections: [{}] } },
    selection: { doc, range, index: 0, text: 'Текст' },
  };
  await assert.rejects(findEarlierMentions({ ...input, signal: { aborted: true } }), { name: 'AbortError' });
  const reason = new Error('Reader closed');
  await assert.rejects(findEarlierMentions({ ...input, signal: { aborted: true, reason } }), e => e === reason);
});
