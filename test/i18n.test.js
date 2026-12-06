import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { LOCALE_BUNDLES } from '../src/locale-bundles.js';
import {
  getDefaultLocale,
  getLocale,
  plural,
  resolveLocale,
  runWithLocaleLang,
  setDefaultLocale,
  t,
  tp
} from '../src/i18n.js';

test('RU and EN locale bundles have identical non-plural keys', () => {
  const ruKeys = Object.keys(LOCALE_BUNDLES.ru).filter((k) => !k.startsWith('plural.'));
  const enKeys = Object.keys(LOCALE_BUNDLES.en).filter((k) => !k.startsWith('plural.'));
  const ruSet = new Set(ruKeys);
  const enSet = new Set(enKeys);

  const missingInEn = ruKeys.filter((k) => !enSet.has(k));
  const missingInRu = enKeys.filter((k) => !ruSet.has(k));

  assert.deepEqual(missingInEn, [], `Keys missing in EN: ${missingInEn.join(', ')}`);
  assert.deepEqual(missingInRu, [], `Keys missing in RU: ${missingInRu.join(', ')}`);
});

test('src/locales/*.json snapshots stay in sync with LOCALE_BUNDLES', () => {
  for (const loc of ['ru', 'en']) {
    const json = JSON.parse(
      fs.readFileSync(new URL(`../src/locales/${loc}.json`, import.meta.url), 'utf8')
    );
    assert.deepEqual(json, LOCALE_BUNDLES[loc], `src/locales/${loc}.json drifted from LOCALE_BUNDLES.${loc}`);
  }
});

test('i18n resolveLocale, t, tp, and plural work for RU and EN', () => {
  const prevDefault = getDefaultLocale();
  try {
    setDefaultLocale('ru');
    assert.equal(resolveLocale({ cookies: {}, get: () => '' }), 'ru');
    assert.equal(resolveLocale({ cookies: { lang: 'en' }, get: () => 'ru' }), 'en');
    assert.equal(resolveLocale({ cookies: {}, get: () => 'en-US,en;q=0.9' }), 'en');

    runWithLocaleLang('ru', () => {
      assert.equal(getLocale(), 'ru');
      assert.equal(plural('book', 1), 'книга');
      assert.equal(plural('book', 2), 'книги');
      assert.equal(plural('book', 5), 'книг');
      assert.equal(t('nonexistent.key.xyz'), 'nonexistent.key.xyz');
    });

    runWithLocaleLang('en', () => {
      assert.equal(getLocale(), 'en');
      assert.equal(plural('book', 1), 'book');
      assert.equal(plural('book', 2), 'books');
      assert.ok(tp('admin.telegram.flashTestOk', { username: 'mybot' }).includes('@mybot'));
    });
  } finally {
    setDefaultLocale(prevDefault);
  }
});
