/** Pure helpers for customizable web reader keyboard shortcuts. */

export const MAX_KEYS_PER_ACTION = 4;

export const SHORTCUT_ACTIONS = Object.freeze([
  'prevPage',
  'nextPage',
  'prevChapter',
  'nextChapter',
  'toc',
  'search',
  'bookmarks',
  'notes',
  'settings',
  'bookmark',
  'dayNight',
  'fullscreen',
  'toggleChrome',
  'ttsToggle',
  'ttsPrev',
  'ttsNext',
  'ttsPrevPara',
  'ttsNextPara',
]);

export const AUTH_ONLY_SHORTCUT_ACTIONS = Object.freeze([
  'bookmarks',
  'notes',
  'bookmark',
]);

const IGNORED_KEYS = new Set([
  'Shift',
  'Control',
  'Alt',
  'Meta',
  'CapsLock',
  'Tab',
  'Escape',
  'Dead',
  'Unidentified',
  'Process',
  'AltGraph',
  'NumLock',
  'ScrollLock',
]);

const NAMED_KEYS = new Set([
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'PageUp',
  'PageDown',
  'Home',
  'End',
  'Enter',
  'Insert',
  'F1', 'F2', 'F3', 'F4', 'F5', 'F6',
  'F7', 'F8', 'F9', 'F10', 'F11', 'F12',
]);

/** Physical punctuation key fallbacks when a non-Latin keyboard layout is active. */
const NON_LATIN_CODE_MAP = Object.freeze({
  BracketLeft: ['[', '{'],
  BracketRight: [']', '}'],
  Slash: ['/', '?'],
  Backslash: ['\\', '|'],
  Semicolon: [';', ':'],
  Quote: ["'", '"'],
  Comma: [',', '<'],
  Period: ['.', '>'],
  Backquote: ['`', '~'],
  Minus: ['-', '_'],
  Equal: ['=', '+'],
});

export function defaultShortcuts() {
  return {
    prevPage: ['ArrowLeft'],
    nextPage: ['ArrowRight', ' '],
    prevChapter: [],
    nextChapter: [],
    toc: ['t'],
    search: ['/'],
    bookmarks: [],
    notes: [],
    settings: ['s'],
    bookmark: ['b'],
    dayNight: ['d'],
    fullscreen: ['f'],
    toggleChrome: [],
    ttsToggle: ['v'],
    ttsPrev: ['['],
    ttsNext: [']'],
    ttsPrevPara: ['{'],
    ttsNextPara: ['}'],
  };
}

/**
 * Convert a KeyboardEvent (or plain event-like object) into a canonical shortcut string,
 * or '' if the key cannot be bound (e.g. bare modifier, Escape, Tab).
 * Prefers the character produced by the active layout (`e.key`) for ASCII Latin letters and
 * punctuation, so Dvorak/Colemak/AZERTY bindings match what the user actually types. Falls
 * back to physical `e.code` only for non-Latin/non-ASCII layouts (e.g. Russian), where
 * `e.key` is not an ASCII Latin character.
 */
export function eventToShortcut(e) {
  if (!e || typeof e.key !== 'string') return '';
  const rawKey = e.key;
  if (IGNORED_KEYS.has(rawKey)) return '';

  const code = typeof e.code === 'string' ? e.code : '';
  const hasCtrl = Boolean(e.ctrlKey || e.metaKey);
  const hasAlt = Boolean(e.altKey);
  const hasShift = Boolean(e.shiftKey);

  let base = '';
  let isNamed = false;

  if (NAMED_KEYS.has(rawKey)) {
    base = rawKey;
    isNamed = true;
  } else if (rawKey.length === 1) {
    if (/^[A-Za-z]$/.test(rawKey)) {
      // Respect the active layout: the printable letter wins over the physical key.
      base = rawKey.toLowerCase();
    } else if (rawKey.charCodeAt(0) > 127) {
      // Non-Latin layout (e.g. Russian): derive the binding from the physical key.
      if (Object.prototype.hasOwnProperty.call(NON_LATIN_CODE_MAP, code)) {
        base = NON_LATIN_CODE_MAP[code][hasShift ? 1 : 0];
      } else if (/^Key([A-Z])$/.test(code)) {
        base = code.slice(3).toLowerCase();
      } else {
        base = rawKey;
      }
    } else {
      base = rawKey;
    }
  } else {
    return '';
  }

  const mods = [];
  if (hasCtrl) mods.push('Ctrl');
  if (hasAlt) mods.push('Alt');
  if (hasShift && (isNamed || hasCtrl || hasAlt)) mods.push('Shift');

  return mods.length ? `${mods.join('+')}+${base}` : base;
}

/**
 * Resolve a page-turn action to a logical reading-order direction ('prev' | 'next', or '' for
 * any other action).
 *
 * `prevPage`/`nextPage` are logical actions for arbitrary keys and Space. Physical arrow keys
 * are spatial: ArrowLeft is previous in LTR but next in RTL; ArrowRight is the opposite.
 * Tap zones are spatial too: `tapZoneSpatialKey(zone)` returns the arrow matching the zone's
 * actual column (left column → ArrowLeft, right column → ArrowRight), independent of the
 * action assigned to that zone. Center/unknown zones pass '' so the action stays logical.
 * Legacy h/l bindings are mapped to ArrowLeft/ArrowRight by the caller.
 */
export function resolvePageTurnDirection(action, key = '', rtl = false) {
  if (action !== 'prevPage' && action !== 'nextPage') return '';
  const logical = action === 'nextPage' ? 'next' : 'prev';
  if (!rtl) return logical;
  if (key === 'ArrowLeft') return 'next';
  if (key === 'ArrowRight') return 'prev';
  return logical;
}

/** Physical arrow mirrored by a 3×3 tap zone column; center/unknown zones are non-spatial. */
export function tapZoneSpatialKey(zone) {
  if (zone === 'tl' || zone === 'ml' || zone === 'bl') return 'ArrowLeft';
  if (zone === 'tr' || zone === 'mr' || zone === 'br') return 'ArrowRight';
  return '';
}

/** Format a canonical shortcut string into a human-readable badge label. */
export function formatShortcutLabel(keyStr) {
  if (!keyStr || typeof keyStr !== 'string') return '—';
  let rest = keyStr;
  const mods = [];
  for (const mod of ['Ctrl', 'Alt', 'Shift']) {
    if (rest.startsWith(`${mod}+`) && rest.length > mod.length + 1) {
      mods.push(mod);
      rest = rest.slice(mod.length + 1);
    }
  }
  let baseLabel = rest;
  if (rest === ' ') baseLabel = 'Space';
  else if (rest === 'ArrowLeft') baseLabel = '←';
  else if (rest === 'ArrowRight') baseLabel = '→';
  else if (rest === 'ArrowUp') baseLabel = '↑';
  else if (rest === 'ArrowDown') baseLabel = '↓';
  else if (/^[a-z]$/.test(rest)) baseLabel = rest.toUpperCase();

  return mods.length ? `${mods.join('+')}+${baseLabel}` : baseLabel;
}

function isValidShortcutKey(v) {
  return typeof v === 'string' && v.length > 0 && v.length <= 32 && (v === ' ' || v.trim().length > 0);
}

/**
 * Normalize a stored shortcuts map: merge valid arrays (or legacy single-string values) over defaults,
 * drop unknown action keys, cap each action to MAX_KEYS_PER_ACTION,
 * and deduplicate non-empty bindings across actions (earlier action wins).
 */
export function normalizeShortcuts(raw) {
  const out = defaultShortcuts();
  if (raw && typeof raw === 'object') {
    for (const id of SHORTCUT_ACTIONS) {
      if (!Object.prototype.hasOwnProperty.call(raw, id)) continue;
      const v = raw[id];
      if (typeof v === 'string') {
        if (v === '') out[id] = [];
        else if (isValidShortcutKey(v)) out[id] = [v];
      } else if (Array.isArray(v)) {
        const cleaned = [];
        for (const item of v) {
          if (!isValidShortcutKey(item)) continue;
          if (cleaned.includes(item)) continue;
          cleaned.push(item);
          if (cleaned.length >= MAX_KEYS_PER_ACTION) break;
        }
        out[id] = cleaned;
      }
    }
  }
  const seen = new Set();
  for (const id of SHORTCUT_ACTIONS) {
    const filtered = [];
    for (const k of out[id]) {
      if (seen.has(k)) continue;
      seen.add(k);
      filtered.push(k);
    }
    out[id] = filtered;
  }
  return out;
}

/** Return the conflicting actionId if `keyStr` is already bound to another action, or null. */
export function findShortcutConflict(map, actionId, keyStr) {
  if (!keyStr || !map || typeof map !== 'object') return null;
  for (const id of SHORTCUT_ACTIONS) {
    if (id !== actionId && Array.isArray(map[id]) && map[id].includes(keyStr)) return id;
  }
  return null;
}

/** Find the action bound to `keyStr`, skipping auth-only actions when `readerAuth` is false. */
export function findActionForShortcut(map, keyStr, { readerAuth = true } = {}) {
  if (!keyStr || !map || typeof map !== 'object') return null;
  for (const id of SHORTCUT_ACTIONS) {
    if (!readerAuth && AUTH_ONLY_SHORTCUT_ACTIONS.includes(id)) continue;
    if (Array.isArray(map[id]) && map[id].includes(keyStr)) return id;
  }
  return null;
}

/** Return true if any binding differs from `defaultShortcuts()`. */
export function isShortcutsCustomized(map) {
  const def = defaultShortcuts();
  if (!map || typeof map !== 'object') return false;
  for (const id of SHORTCUT_ACTIONS) {
    const cur = Array.isArray(map[id]) ? map[id] : [];
    const exp = def[id];
    if (cur.length !== exp.length) return true;
    for (let i = 0; i < exp.length; i++) {
      if (cur[i] !== exp[i]) return true;
    }
  }
  return false;
}

/** Return true when keyboard shortcuts should be suppressed because an editable control has focus. */
export function isEditableShortcutTarget(target) {
  if (!target || typeof target !== 'object') return false;
  const tag = typeof target.tagName === 'string' ? target.tagName.toUpperCase() : '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  if (typeof target.closest === 'function' && target.closest('[contenteditable="true"], [contenteditable=""]')) {
    return true;
  }
  return false;
}
