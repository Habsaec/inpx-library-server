import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_KEYS_PER_ACTION,
  SHORTCUT_ACTIONS,
  AUTH_ONLY_SHORTCUT_ACTIONS,
  defaultShortcuts,
  eventToShortcut,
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
