import test from 'node:test';
import assert from 'node:assert/strict';
import { renderBook } from '../src/templates/library.js';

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
  assert.match(guestHtml, /data-fantlab-root/);
  assert.match(guestHtml, /data-fantlab-can-link="0"/);

  const userHtml = render(true, { username: 'reader', role: 'user' });
  assert.match(userHtml, /data-fantlab-can-link="1"/);

  // The reviews block is absent when both providers are disabled.
  assert.ok(!render(false, null).includes('data-fantlab-root'));
});
