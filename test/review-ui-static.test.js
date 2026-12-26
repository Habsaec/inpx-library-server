import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { renderBook } from '../src/templates/library.js';

const coreSource = fs.readFileSync(new URL('../src/client/01-core-and-hero.js', import.meta.url), 'utf8');

function render(enabled, user) {
  return renderBook({
    book: { id: 'review-ui-book', title: 'Review UI Book', authors: 'Author', ext: 'fb2', lang: 'ru' },
    details: {},
    user,
    stats: { totalBooks: 1, totalAuthors: 1, totalSeries: 0, totalGenres: 0, totalLanguages: 1 },
    indexStatus: {},
    fantlabEnabled: enabled,
    litresEnabled: false
  });
}

test('book template tells the review client whether the viewer may change work bindings', () => {
  const guestHtml = render(true, null);
  assert.doesNotMatch(guestHtml, /data-fantlab-root|data-fantlab-tab/);
  assert.match(guestHtml, /data-book-review-mount/);

  const userHtml = render(true, { username: 'reader', role: 'user' });
  assert.match(userHtml, /data-fantlab-can-link="1"/);

  // The reviews block is absent when both providers are disabled.
  assert.ok(!render(false, null).includes('data-fantlab-root'));
});

test('review client sends the page CSRF token on GET and retries the requested sort', () => {
  const fetchSourceStart = coreSource.indexOf('async function fetchSource(src');
  assert.ok(fetchSourceStart > 0, 'fetchSource exists in the source partial');
  const fetchSourceEnd = coreSource.indexOf('async function linkWork(', fetchSourceStart);
  assert.ok(fetchSourceEnd > fetchSourceStart);
  const fetchSourceBlock = coreSource.slice(fetchSourceStart, fetchSourceEnd);

  assert.match(fetchSourceBlock, /headers:\s*csrfHeaders\(false\)/);
  assert.match(fetchSourceBlock, /st\.requestedSort\s*=\s*requestedSort/);
  assert.match(coreSource, /sort:\s*st\.requestedSort\s*\|\|\s*st\.sort/);
});

test('linked review load-more errors render inline while keeping the list and more button', () => {
  assert.match(coreSource, /data-fantlab-more-error/);
  assert.match(coreSource, /role="alert"[^`]*data-fantlab-more-error/);
  // The inline error is rendered inside the linked panel before the load-more button.
  const errorIndex = coreSource.indexOf('data-fantlab-more-error');
  assert.ok(errorIndex > 0);
  const linkedBranch = coreSource.lastIndexOf("st.status === 'linked'", errorIndex);
  assert.ok(linkedBranch > 0, 'error markup sits in the linked branch');
  // A successful append removes a stale error element without recreating the list.
  assert.match(coreSource, /body\.querySelector\('\[data-fantlab-more-error\]'\)/);
  assert.doesNotMatch(
    coreSource.slice(linkedBranch, errorIndex + 200),
    /st\.items\s*=\s*\[\]/,
    'rendering a load-more error does not discard loaded items'
  );
});
