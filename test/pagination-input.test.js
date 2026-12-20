import test from 'node:test';
import assert from 'node:assert/strict';
import { renderPagination } from '../src/templates/shared/controls.js';
import { runWithLocaleLang } from '../src/i18n.js';

test('pagination puts jump controls inside the page count and preserves filters', () => {
  for (const [locale, label] of [['ru', '431 страница'], ['en', '431 pages']]) {
    const html = runWithLocaleLang(locale, () => renderPagination('/catalog?lang=ru', 6, 24, 431 * 24, 'A & B'));
    assert.ok(html.includes(`>${label}</summary>`));
    assert.match(html, /<details class="page-picker">[\s\S]*name="page" value="6"[\s\S]*>OK<\/button>[\s\S]*<\/details>/);
    assert.match(html, /aria-current="page">6<\/span>/);
    for (const [target, symbol] of [[1,'«'],[5,'‹'],[7,'›'],[431,'»']]) {
      assert.ok(html.includes(`page=${target}&amp;q=A%20%26%20B">${symbol}</a>`));
    }
    assert.match(html, /name="lang" value="ru"/);
    assert.match(html, /name="q" value="A &amp; B"/);
    assert.equal(html.match(/name="page"/g).length, 1);
    assert.match(html, /data-max="431"/);
  }
  assert.equal(renderPagination('/catalog', 1, 24, 24), '');
});
