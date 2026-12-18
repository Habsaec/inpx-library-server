import test from 'node:test';
import assert from 'node:assert/strict';
import { renderCatalog } from '../src/templates/library.js';

test('catalog search summary escapes the query instead of injecting markup', () => {
  const payload = '<img src=x onerror=alert(1)>';
  const html = renderCatalog({
    items: [], total: 0, page: 1, pageSize: 24, query: payload, field: 'books', sort: 'title',
    genres: [], lang: '', stats: {}, indexStatus: {}
  });
  assert.equal(html.includes(payload), false, 'the raw query tag must not be rendered as markup');
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'), 'the query is shown escaped in the summary');
  assert.ok(html.includes('list-context-hint'), 'the search summary block is present');
});
