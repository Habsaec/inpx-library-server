import test from 'node:test';
import assert from 'node:assert/strict';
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

test('locale bundles have no single-brace {var} typos and matching {{var}} sets across RU and EN', () => {
  const singleBraceRe = /(?<!\{)\{[a-zA-Z0-9_]+\}(?!\})/g;
  const extractVars = (str) => [...new Set((String(str).match(/\{\{[a-zA-Z0-9_]+\}\}/g) || []))].sort().join(',');

  for (const [lang, bundle] of Object.entries(LOCALE_BUNDLES)) {
    for (const [key, val] of Object.entries(bundle)) {
      if (typeof val !== 'string') continue;
      const bad = val.match(singleBraceRe);
      assert.equal(bad, null, `${lang}:${key} uses single-brace placeholder ${bad?.join(', ')} instead of {{...}}`);
    }
  }

  for (const key of Object.keys(LOCALE_BUNDLES.ru)) {
    if (key.startsWith('plural.')) continue;
    assert.equal(
      extractVars(LOCALE_BUNDLES.ru[key]),
      extractVars(LOCALE_BUNDLES.en[key]),
      `Placeholder mismatch between RU and EN for ${key}`
    );
  }

  for (const lang of ['ru', 'en']) {
    runWithLocaleLang(lang, () => {
      const subj = tp('passwordReset.emailSubject', { site: 'Моя библиотека' });
      const greet = tp('passwordReset.emailGreeting', { site: 'Моя библиотека' });
      const exp = tp('passwordReset.emailExpiry', { hours: '1' });
      assert.ok(subj.includes('Моя библиотека') && !subj.includes('{site}'));
      assert.ok(greet.includes('Моя библиотека') && !greet.includes('{site}'));
      assert.ok(exp.includes('1') && !exp.includes('{hours}'));
    });
  }
});
