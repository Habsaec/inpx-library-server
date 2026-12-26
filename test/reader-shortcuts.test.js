import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MAX_KEYS_PER_ACTION,
  SHORTCUT_ACTIONS,
  AUTH_ONLY_SHORTCUT_ACTIONS,
  defaultShortcuts,
  eventToShortcut,
  resolvePageTurnDirection,
  tapZoneSpatialKey,
  formatShortcutLabel,
  normalizeShortcuts,
  findShortcutConflict,
  findActionForShortcut,
  isShortcutsCustomized,
  isEditableShortcutTarget,
} from '../public/reader-shortcuts.js';
import { ru } from '../src/locales/ru.js';
import { en } from '../src/locales/en.js';
import { renderReader } from '../src/templates/library/reader.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readSource = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

describe('reader-shortcuts helpers', () => {
  it('defaultShortcuts covers every action in SHORTCUT_ACTIONS with string arrays', () => {
    const def = defaultShortcuts();
    assert.deepEqual(Object.keys(def), [...SHORTCUT_ACTIONS]);
    assert.equal(MAX_KEYS_PER_ACTION, 4);
    assert.deepEqual(def.prevPage, ['ArrowLeft']);
    assert.deepEqual(def.nextPage, ['ArrowRight', ' ']);
    assert.deepEqual(def.toc, ['t']);
    assert.deepEqual(def.search, ['/']);
    assert.deepEqual(def.settings, ['s']);
    assert.deepEqual(def.bookmark, ['b']);
    assert.deepEqual(def.dayNight, ['d']);
    assert.deepEqual(def.fullscreen, ['f']);
    assert.deepEqual(def.ttsToggle, ['v']);
    assert.deepEqual(def.ttsPrev, ['[']);
    assert.deepEqual(def.ttsNext, [']']);
    assert.deepEqual(def.ttsPrevPara, ['{']);
    assert.deepEqual(def.ttsNextPara, ['}']);
    assert.equal(AUTH_ONLY_SHORTCUT_ACTIONS.includes('bookmarks'), true);
    assert.equal(AUTH_ONLY_SHORTCUT_ACTIONS.includes('notes'), true);
    assert.equal(AUTH_ONLY_SHORTCUT_ACTIONS.includes('bookmark'), true);
  });

  it('eventToShortcut ignores bare modifiers and reserved keys', () => {
    for (const key of ['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Tab', 'Escape', 'Dead', 'Unidentified']) {
      assert.equal(eventToShortcut({ key }), '');
    }
    assert.equal(eventToShortcut(null), '');
  });

  it('eventToShortcut normalizes letters, punctuation, named keys, and modifiers', () => {
    assert.equal(eventToShortcut({ key: 'T', code: 'KeyT', shiftKey: true }), 't');
    assert.equal(eventToShortcut({ key: 't', code: 'KeyT' }), 't');
    assert.equal(eventToShortcut({ key: 't' }), 't');
    assert.equal(eventToShortcut({ key: '/' }), '/');
    assert.equal(eventToShortcut({ key: '{', shiftKey: true }), '{');
    assert.equal(eventToShortcut({ key: ' ' }), ' ');
    assert.equal(eventToShortcut({ key: 'ArrowLeft' }), 'ArrowLeft');
    assert.equal(eventToShortcut({ key: 'PageDown' }), 'PageDown');
    assert.equal(eventToShortcut({ key: 'F2' }), 'F2');
    assert.equal(eventToShortcut({ key: 'k', code: 'KeyK', ctrlKey: true }), 'Ctrl+k');
    assert.equal(eventToShortcut({ key: 'k', code: 'KeyK', metaKey: true }), 'Ctrl+k');
    assert.equal(eventToShortcut({ key: 'k', code: 'KeyK', ctrlKey: true, shiftKey: true }), 'Ctrl+Shift+k');
    assert.equal(eventToShortcut({ key: 'ArrowRight', altKey: true }), 'Alt+ArrowRight');
    assert.equal(eventToShortcut({ key: 'ArrowRight', shiftKey: true }), 'Shift+ArrowRight');
  });

  it('eventToShortcut maps Russian/non-Latin physical keys via e.code', () => {
    assert.equal(eventToShortcut({ key: 'е', code: 'KeyT' }), 't');
    assert.equal(eventToShortcut({ key: 'М', code: 'KeyV', shiftKey: true }), 'v');
    assert.equal(eventToShortcut({ key: 'х', code: 'BracketLeft' }), '[');
    assert.equal(eventToShortcut({ key: 'Х', code: 'BracketLeft', shiftKey: true }), '{');
    assert.equal(eventToShortcut({ key: 'ъ', code: 'BracketRight' }), ']');
    assert.equal(eventToShortcut({ key: 'Ъ', code: 'BracketRight', shiftKey: true }), '}');
  });

  it('eventToShortcut prefers the active layout letter over e.code (Dvorak/Colemak/AZERTY)', () => {
    assert.equal(eventToShortcut({ key: 't', code: 'KeyY' }), 't');
    assert.equal(eventToShortcut({ key: 'a', code: 'KeyQ' }), 'a');
    assert.equal(eventToShortcut({ key: 'y', code: 'KeyT' }), 'y');
    assert.equal(eventToShortcut({ key: 'z', code: 'KeyW' }), 'z');
    assert.equal(eventToShortcut({ key: 'q', code: 'KeyA' }), 'q');
    assert.equal(eventToShortcut({ key: 'T', code: 'KeyY', shiftKey: true }), 't');
    assert.equal(eventToShortcut({ key: "'", code: 'KeyQ' }), "'");
    assert.equal(eventToShortcut({ key: 'y', code: 'KeyT', ctrlKey: true }), 'Ctrl+y');
  });

  it('resolvePageTurnDirection flips only physical arrows in RTL; custom keys and Space stay logical', () => {
    assert.equal(resolvePageTurnDirection('toc', 'ArrowLeft', true), '');
    assert.equal(resolvePageTurnDirection('prevPage', 'ArrowLeft', false), 'prev');
    assert.equal(resolvePageTurnDirection('nextPage', 'ArrowRight', false), 'next');
    assert.equal(resolvePageTurnDirection('prevPage', 'ArrowLeft', true), 'next');
    assert.equal(resolvePageTurnDirection('nextPage', 'ArrowRight', true), 'prev');
    for (const rtl of [false, true]) {
      assert.equal(resolvePageTurnDirection('nextPage', ' ', rtl), 'next');
      assert.equal(resolvePageTurnDirection('nextPage', 'k', rtl), 'next');
      assert.equal(resolvePageTurnDirection('prevPage', 'j', rtl), 'prev');
      assert.equal(resolvePageTurnDirection('nextPage', 'Ctrl+k', rtl), 'next');
    }
    // Default tap zones pass the physical arrow on the same side: left = prevPage/ArrowLeft,
    // right = nextPage/ArrowRight.
    assert.equal(resolvePageTurnDirection('prevPage', 'ArrowLeft', true), 'next');
    assert.equal(resolvePageTurnDirection('nextPage', 'ArrowRight', true), 'prev');
  });

  it('tap zones resolve by actual column, keeping remapped RTL zones and center logical semantics correct', () => {
    for (const zone of ['tl', 'ml', 'bl']) assert.equal(tapZoneSpatialKey(zone), 'ArrowLeft');
    for (const zone of ['tr', 'mr', 'br']) assert.equal(tapZoneSpatialKey(zone), 'ArrowRight');
    for (const zone of ['tm', 'mm', 'bm', '', undefined]) assert.equal(tapZoneSpatialKey(zone), '');

    // RTL page taps use the zone column, independent of the action assigned to it.
    assert.equal(resolvePageTurnDirection('prevPage', tapZoneSpatialKey('mr'), true), 'prev'); // right-middle Back goes back
    assert.equal(resolvePageTurnDirection('nextPage', tapZoneSpatialKey('ml'), true), 'next'); // left-middle Forward advances
    assert.equal(resolvePageTurnDirection('prevPage', tapZoneSpatialKey('tl'), true), 'next'); // default left zone advances
    assert.equal(resolvePageTurnDirection('nextPage', tapZoneSpatialKey('br'), true), 'prev'); // default right zone goes back

    // Center/unknown zones have no spatial side: RTL follows the logical action.
    for (const zone of ['tm', 'mm', 'bm', '', undefined]) {
      assert.equal(resolvePageTurnDirection('nextPage', tapZoneSpatialKey(zone), true), 'next');
      assert.equal(resolvePageTurnDirection('prevPage', tapZoneSpatialKey(zone), true), 'prev');
    }

    // LTR stays action-based for every zone.
    assert.equal(resolvePageTurnDirection('prevPage', tapZoneSpatialKey('mr'), false), 'prev');
    assert.equal(resolvePageTurnDirection('nextPage', tapZoneSpatialKey('ml'), false), 'next');
  });

  it('formatShortcutLabel produces readable badges', () => {
    assert.equal(formatShortcutLabel(''), '—');
    assert.equal(formatShortcutLabel(' '), 'Space');
    assert.equal(formatShortcutLabel('ArrowLeft'), '←');
    assert.equal(formatShortcutLabel('ArrowRight'), '→');
    assert.equal(formatShortcutLabel('ArrowUp'), '↑');
    assert.equal(formatShortcutLabel('ArrowDown'), '↓');
    assert.equal(formatShortcutLabel('t'), 'T');
    assert.equal(formatShortcutLabel('Ctrl+k'), 'Ctrl+K');
    assert.equal(formatShortcutLabel('Alt+ArrowLeft'), 'Alt+←');
    assert.equal(formatShortcutLabel('Ctrl+Shift+ '), 'Ctrl+Shift+Space');
  });

  it('normalizeShortcuts migrates legacy strings, caps array length, drops unknown, and deduplicates', () => {
    const res = normalizeShortcuts({
      toc: 'm',
      search: '',
      prevChapter: [' ', 'PageUp', 'PageUp', 'a', 'c', 'e'],
      nextPage: ['ArrowRight', 'PageDown'],
      unknownAction: ['z'],
      settings: 123,
      dayNight: ['a'.repeat(40), 'd'],
      // Duplicate with toc ('m'): later action should drop 'm'
      fullscreen: ['m', 'f'],
    });
    assert.deepEqual(res.toc, ['m']);
    assert.deepEqual(res.search, []);
    assert.deepEqual(res.prevChapter, [' ', 'PageUp', 'a', 'c']);
    assert.deepEqual(res.nextPage, ['ArrowRight', 'PageDown']);
    assert.equal(Object.prototype.hasOwnProperty.call(res, 'unknownAction'), false);
    assert.deepEqual(res.settings, ['s']);
    assert.deepEqual(res.dayNight, ['d']);
    assert.deepEqual(res.fullscreen, ['f']);
  });

  it('findShortcutConflict and findActionForShortcut work on multi-key arrays', () => {
    const map = defaultShortcuts();
    assert.equal(findShortcutConflict(map, 'bookmarks', 't'), 'toc');
    assert.equal(findShortcutConflict(map, 'bookmarks', ' '), 'nextPage');
    assert.equal(findShortcutConflict(map, 'toc', 't'), null);
    assert.equal(findShortcutConflict(map, 'bookmarks', ''), null);
    assert.equal(findShortcutConflict(map, 'bookmarks', 'Ctrl+b'), null);

    assert.equal(findActionForShortcut(map, ' '), 'nextPage');
    assert.equal(findActionForShortcut(map, 'ArrowRight'), 'nextPage');
    assert.equal(findActionForShortcut(map, 'b', { readerAuth: true }), 'bookmark');
    assert.equal(findActionForShortcut(map, 'b', { readerAuth: false }), null);
  });

  it('isShortcutsCustomized compares arrays against defaults', () => {
    const def = defaultShortcuts();
    assert.equal(isShortcutsCustomized(def), false);
    assert.equal(isShortcutsCustomized({ ...def, toc: ['g'] }), true);
    assert.equal(isShortcutsCustomized({ ...def, toc: [] }), true);
    assert.equal(isShortcutsCustomized({ ...def, nextPage: ['ArrowRight'] }), true);
  });

  it('isEditableShortcutTarget suppresses shortcuts in form controls and contenteditable', () => {
    assert.equal(isEditableShortcutTarget({ tagName: 'INPUT' }), true);
    assert.equal(isEditableShortcutTarget({ tagName: 'textarea' }), true);
    assert.equal(isEditableShortcutTarget({ tagName: 'SELECT' }), true);
    assert.equal(isEditableShortcutTarget({ tagName: 'DIV', isContentEditable: true }), true);
    assert.equal(isEditableShortcutTarget({ tagName: 'SPAN', closest: () => ({}) }), true);
    assert.equal(isEditableShortcutTarget({ tagName: 'DIV', closest: () => null }), false);
    assert.equal(isEditableShortcutTarget(null), false);
  });

  it('ru and en locales contain all shortcut keys and reader template renders controls section', () => {
    const requiredKeys = [
      'reader.shortcuts',
      'reader.shortcuts.hint',
      'reader.shortcuts.pressKey',
      'reader.shortcuts.add',
      'reader.shortcuts.clear',
      'reader.shortcuts.reset',
      'reader.shortcuts.resetDone',
      'reader.shortcuts.reassigned',
      ...SHORTCUT_ACTIONS.map((id) => `reader.shortcutAction.${id}`),
    ];
    for (const k of requiredKeys) {
      assert.equal(typeof ru[k], 'string', `missing ru key: ${k}`);
      assert.equal(typeof en[k], 'string', `missing en key: ${k}`);
    }

    const html = renderReader({
      book: { id: 'b1', title: 'Test Book', authors: ['Author'], ext: 'fb2', file: 'test.fb2' },
      details: null,
      user: { username: 'alice' },
      csrfToken: 'tok',
      lite: false,
    });
    assert.match(html, /id="rs-shortcuts-list"/);
    assert.match(html, /id="rs-shortcuts-reset"/);
    assert.match(html, /id="rs-shortcuts-hint"/);
    assert.doesNotMatch(html, /rs-shortcuts[^>]*onclick=/i);
  });
});

describe('reader page-turn wiring', () => {
  it('tap zones use the direction-aware page turn instead of calling goPrevPage/goNextPage directly', () => {
    const source = readSource('src/reader/02-settings-and-chrome.js');
    const start = source.indexOf('function runTapAction(');
    const end = source.indexOf('function shortActionLabel(');
    assert.ok(start >= 0 && end > start, 'runTapAction not found');
    const body = source.slice(start, end);
    assert.match(body, /function runTapAction\(action, zone = ''\)/);
    assert.match(body, /case 'prevPage':\s*case 'nextPage':/);
    assert.match(body, /resolvePageTurnDirection\(action, tapZoneSpatialKey\(zone\), view\?\.book\?\.dir === 'rtl'\)/);
    assert.match(body, /goPageDirection\(/);
    assert.doesNotMatch(body, /goPrevPage\(\)|goNextPage\(\)/, 'runTapAction must not bypass direction resolution');
    assert.doesNotMatch(body, /action === 'prevPage' \? 'ArrowLeft'/, 'the spatial arrow must come from the zone, not the action name');
  });

  it('every tap handler passes the actual zone id, including both long-press paths', () => {
    const source = readSource('src/reader/06-iframe-footnotes-and-boot.js');
    const calls = [...source.matchAll(/runTapAction\(([^;\n]*)\)/g)].map((m) => m[1]);
    assert.equal(calls.length, 5, 'expected 5 runTapAction call sites in the iframe tap wiring');
    for (const args of calls) {
      assert.match(args, /,\s*zone\b/, `runTapAction call must pass zone: ${args}`);
    }
    assert.equal((source.match(/runTapAction\(action, zone\)/g) || []).length, 3,
      'touch short tap and both long-press paths must pass zone');
    assert.equal((source.match(/runTapAction\(S\.tapZonesShort\?\.\[zone\] \|\| 'toggleChrome', zone\)/g) || []).length, 2,
      'pointer-up and view-click handlers must pass zone');
    const longTouch = source.slice(source.indexOf('function armScreenTapLongPress('), source.indexOf('function slopOk('));
    assert.match(longTouch, /runTapAction\(action, zone\)/);
    const longPointer = source.slice(source.indexOf('function armPointerLongPress('), source.indexOf("doc.addEventListener('pointerdown'"));
    assert.match(longPointer, /runTapAction\(action, zone\)/);
  });

  it('shortcut dispatch compensates only physical arrows and keeps custom keys/Space logical', () => {
    const source = readSource('src/reader/05-panels-settings-ui-and-tts.js');
    const start = source.indexOf('function dispatchShortcutAction(');
    const end = source.indexOf('function handleKeydown(');
    assert.ok(start >= 0 && end > start, 'dispatchShortcutAction not found');
    const body = source.slice(start, end);
    assert.match(body, /action === 'prevPage' \|\| action === 'nextPage'/);
    assert.match(body, /resolvePageTurnDirection\(action, key, view\?\.book\?\.dir === 'rtl'\)/);
    assert.match(body, /goPageDirection\(/);
    assert.doesNotMatch(body, /key !== ' '/, 'RTL compensation must not be keyed on Space vs any other key');
    const keydown = source.slice(end);
    assert.match(keydown, /key === 'h'[\s\S]*?resolvePageTurnDirection\('prevPage', 'ArrowLeft'/);
    assert.match(keydown, /key === 'l'[\s\S]*?resolvePageTurnDirection\('nextPage', 'ArrowRight'/);
  });

  it('swipe and page direction share the reading-order dispatcher', () => {
    const source = readSource('src/reader/03-progress-and-sync.js');
    assert.match(source, /function goPageDirection\(direction\)/);
    const start = source.indexOf('function goSwipePage(');
    const end = source.indexOf('function wireFinishDialogOnce(', start);
    const body = source.slice(start, end);
    assert.match(body, /goPageDirection\(rtl \? 'prev' : 'next'\)/);
    assert.match(body, /goPageDirection\(rtl \? 'next' : 'prev'\)/);
  });
});

describe('reader-shortcuts cache hashes and precache', () => {
  it('service worker precaches the /reader-shortcuts.js module imported by the reader', () => {
    const sw = readSource('public/sw.js');
    const block = sw.slice(sw.indexOf('const STATIC_ASSETS = ['), sw.indexOf('];', sw.indexOf('const STATIC_ASSETS = [')));
    const assets = [...block.matchAll(/'(\/[^']+)'/g)].map((m) => m[1]);
    assert.ok(assets.includes('/reader-shortcuts.js'));
    assert.ok(assets.includes('/reader.min.js'));
    const imports = readSource('src/reader/01-imports-and-constants.js');
    assert.match(imports, /from '\/reader-shortcuts\.js';/);
  });

  it('build-assets mixes reader-shortcuts.js into the SW cache name and freshness check', () => {
    const source = readSource('scripts/build-assets.js');
    const freshStart = source.indexOf('function isSwFresh()');
    const freshEnd = source.indexOf('async function main()', freshStart);
    assert.ok(freshStart >= 0 && freshEnd > freshStart);
    assert.match(source.slice(freshStart, freshEnd), /path\.join\(publicDir, 'reader-shortcuts\.js'\)/);
    const hashStart = source.indexOf('const hashInputs = [');
    const hashEnd = source.indexOf('].join(', hashStart);
    assert.ok(hashStart >= 0 && hashEnd > hashStart);
    assert.match(source.slice(hashStart, hashEnd), /readFileSync\(path\.join\(publicDir, 'reader-shortcuts\.js'\), 'utf8'\)/);
  });

  it('STATIC_ASSET_VERSION includes reader-shortcuts.js in both source and minified modes', () => {
    const source = readSource('src/templates/shared/helpers.js');
    assert.match(source, /const READER_SHORTCUTS_PATH = path\.join\(config\.publicDir, 'reader-shortcuts\.js'\);/);
    const start = source.indexOf('function computeStaticAssetVersion()');
    const end = source.indexOf('export const STATIC_ASSET_VERSION', start);
    assert.ok(start >= 0 && end > start);
    const body = source.slice(start, end);
    assert.equal((body.match(/READER_SHORTCUTS_PATH/g) || []).length, 2, 'both USE_MINIFIED_ASSETS hash input lists must include reader-shortcuts.js');
  });
});
