/**
 * Theme sets («Наборы оформления»): full site looks. A theme owns every appearance setting and
 * every appearance file, so nothing leaks from the main look into a theme:
 *   - theme colors (glass surfaces / text / muted / links, accents, overlay colors, bg palette),
 *   - background picture + its sliders + panel glass,
 *   - two headers (light / dark) + header layout / `ui_show_header`,
 *   - logo / favicons + `ui_show_logo` / `ui_show_logo_login`, the sidebar app-download QR widget (`ui_show_app_download`),
 *   - fonts and typography, radius / shadows, placeholder cover + title, manuscript,
 *   - effects (dim covers, 3D covers, page transitions) and the seasonal decoration.
 *
 * The main look is the theme with no id (its values stay in the plain `ui_*` settings and its files
 * in `data/ui/<file>`). Themes are edited in place: Admin → Appearance picks one theme, all tabs edit
 * it, «Сохранить» writes into it (`runWithThemeEdit` + `uiSetSetting` draft). Settings stay in JSON
 * `ui_theme_sets` (≤ MAX_THEME_SETS, order = rotation order and calendar priority) and files in
 * `data/ui/theme-set-<8 hex>-<file>`, so the portable backup carries themes with no change.
 *
 * The active theme is a pure function of the clock (`resolveThemeSetAt`) — no timers, no writes,
 * every cluster worker agrees. A manual choice (`schedule.manual`) wins over the schedule; an admin
 * preview (`cookie inpx_ui_preview`) wins over both for that admin's own requests.
 *
 * Schema: `ui_theme_sets_schema` = '2'. `migrateThemeSets()` upgrades former partial snapshots once
 * (fills the keys they did not own from the main look and copies the files they inherited), so the
 * site keeps its look at the moment of the upgrade and every theme is independent afterwards.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { config } from '../config.js';
import { getSetting, setSetting } from '../db.js';

const UI_DIR = path.join(config.dataDir, 'ui');

export const THEME_SETS_SETTING = 'ui_theme_sets';
export const THEME_SCHEDULE_SETTING = 'ui_theme_schedule';
export const THEME_SETS_SCHEMA_SETTING = 'ui_theme_sets_schema';
export const THEME_SETS_SCHEMA_VERSION = '2';
export const MAX_THEME_SETS = 24;
export const MAX_THEME_SET_NAME = 60;
export const MAX_ROTATE_HOURS = 24 * 7;
export const MAX_ROTATE_DAYS = 365;

/** Every appearance setting a theme owns («Основная тема» keeps them in the plain `ui_*` settings). */
export const THEME_SET_KEYS = Object.freeze([
  /* colors and glass */
  'ui_glass_color_dark', 'ui_glass_color_light',
  'ui_glass_text_dark', 'ui_glass_text_light',
  'ui_glass_muted_dark', 'ui_glass_muted_light',
  'ui_glass_link_dark', 'ui_glass_link_light',
  'ui_accent_dark', 'ui_accent_light',
  'ui_bg_overlay_color_dark', 'ui_bg_overlay_color_light',
  'ui_dynamic_theme_from_bg', 'ui_bg_palette_dark', 'ui_bg_palette_light',
  /* background + panel glass */
  'ui_bg_blur', 'ui_bg_overlay', 'ui_bg_size', 'ui_bg_position',
  'ui_surface_opacity', 'ui_surface_blur', 'ui_panel_opacity', 'ui_topbar_opacity', 'ui_sidebar_opacity',
  /* headers */
  'ui_header_height', 'ui_header_position', 'ui_header_size', 'ui_show_header',
  /* logo and app download widget */
  'ui_show_logo', 'ui_show_logo_login', 'ui_show_app_download',
  /* fonts, scale and density */
  'ui_font_family', 'ui_font_size', 'ui_font_scale', 'ui_heading_scale', 'ui_density',
  'ui_custom_font_name', 'ui_custom_font_ext',
  /* shape */
  'ui_radius_preset', 'ui_radius_scale', 'ui_shadow_preset',
  /* placeholder cover */
  'ui_cover_title_font', 'ui_cover_title_size', 'ui_cover_title_x', 'ui_cover_title_y',
  'ui_cover_title_color', 'ui_cover_title_shadow',
  /* manuscript wash */
  'ui_manuscript', 'ui_manuscript_font', 'ui_manuscript_ink', 'ui_manuscript_size', 'ui_manuscript_text',
  /* effects and decoration */
  'ui_cover_dim', 'ui_book_3d', 'ui_page_transitions', 'ui_decor',
]);
export const THEME_SET_ALL_KEYS = THEME_SET_KEYS;

/** Pictures and the custom font a theme owns (kept as flat files next to the main look's ones). */
export const THEME_SET_FILES = Object.freeze([
  'logo.png', 'favicon-32.png', 'favicon-192.png',
  'background.webp', 'header.webp', 'header-light.webp', 'header-dark.webp', 'cover.webp',
  'custom-font.woff2', 'custom-font.woff', 'custom-font.ttf', 'custom-font.otf',
]);
/** Pictures that can be uploaded through the appearance asset form (names match `/custom/ui/:asset`). */
export const THEME_SET_UPLOAD_ASSETS = Object.freeze({
  background: 'background.webp',
  header: 'header.webp',
  'header-light': 'header-light.webp',
  'header-dark': 'header-dark.webp',
});

const SET_ID_RE = /^[a-f0-9]{8}$/;
/** `?s=` value of a main-look file URL (a theme id is 8 hex chars, so they never collide). */
export const MAIN_LOOK_ASSET_ID = 'main';
const MONTH_DAY_RE = /^(\d{2})-(\d{2})$/;
const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/* ── Base-appearance context (admin appearance pages edit the main look) ── */

const baseStore = new AsyncLocalStorage();

/** Runs `fn` (and everything it awaits) with the main look, ignoring the active theme. */
export function runWithBaseAppearance(fn) {
  return baseStore.run(true, fn);
}

/** Express middleware: the rest of the request sees the main look (admin appearance pages). */
export function baseAppearanceMiddleware(req, res, next) {
  baseStore.run(true, next);
}

export function isBaseAppearanceContext() {
  return baseStore.getStore() === true;
}

/* ── Editing one theme (Admin → Appearance with ?theme=<id>) ── */

const editStore = new AsyncLocalStorage();

/**
 * Runs `fn` with `set` as the look the appearance page shows and writes into. Writes that go through
 * `uiSetSetting` land in an in-memory draft (never in the main look); the caller commits it with
 * `updateThemeSetSettings` / `syncThemeSetFiles`.
 */
export function runWithThemeEdit(set, fn) {
  if (!set) return fn();
  return editStore.run({ setId: set.id, draft: { ...set.settings } }, fn);
}

/** Id of the theme being edited in this request, or '' (main look). */
export function currentThemeEditId() {
  return editStore.getStore()?.setId || '';
}

/** The draft settings of the edited theme (a copy; commit it with `updateThemeSetSettings`). */
export function currentThemeEditDraft() {
  const store = editStore.getStore();
  return store ? { ...store.draft } : null;
}

/**
 * Only the keys the current edit changed relative to `baseSettings` (null outside an edit).
 * The draft is a snapshot from the start of the request: committing all of it after an awaited
 * upload would write old values back over a setting saved meanwhile (e.g. the header height).
 */
export function currentThemeEditChanges(baseSettings = {}) {
  const store = editStore.getStore();
  if (!store) return null;
  const changed = {};
  for (const [key, value] of Object.entries(store.draft)) {
    if (value !== baseSettings[key]) changed[key] = value;
  }
  return changed;
}

/* ── Admin preview of one theme on the real site ── */

export const THEME_SET_PREVIEW_COOKIE = 'inpx_ui_preview';
const previewStore = new AsyncLocalStorage();

/** Runs `fn` with `set` shown instead of the scheduled look (outside the base-appearance context). */
export function runWithThemeSetPreview(set, fn) {
  return previewStore.run(set, fn);
}

/** The theme an admin is previewing in this request, or null. */
export function currentThemeSetPreview() {
  return previewStore.getStore() || null;
}

/**
 * Express middleware (after the session user is attached): an admin with the preview cookie of an
 * existing theme sees that theme for the rest of the request. Anyone else, or a stale id, is untouched.
 */
export function themeSetPreviewMiddleware(req, res, next) {
  const id = req.user?.role === 'admin' ? String(req.cookies?.[THEME_SET_PREVIEW_COOKIE] || '') : '';
  const set = id ? getThemeSet(id) : null;
  if (!set) return next();
  return previewStore.run(set, next);
}

/* ── Parsing ── */

/** 'MM-DD' or '' (invalid → ''). Accepts 'DD.MM' from the form as well. */
export function normalizeMonthDay(raw) {
  const s = String(raw ?? '').trim();
  let m = MONTH_DAY_RE.exec(s);
  let month;
  let day;
  if (m) {
    month = Number(m[1]);
    day = Number(m[2]);
  } else {
    m = /^(\d{1,2})\.(\d{1,2})$/.exec(s);
    if (!m) return '';
    day = Number(m[1]);
    month = Number(m[2]);
  }
  if (month < 1 || month > 12 || day < 1 || day > DAYS_IN_MONTH[month - 1]) return '';
  return `${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** 'MM-DD' → 'DD.MM' for display; '' stays ''. */
export function formatMonthDay(md) {
  const m = MONTH_DAY_RE.exec(String(md || ''));
  return m ? `${m[2]}.${m[1]}` : '';
}

function validateThemeSetDates(from, to) {
  const start = normalizeMonthDay(from);
  const end = normalizeMonthDay(to);
  if ((!start && String(from ?? '').trim()) || (!end && String(to ?? '').trim()) || Boolean(start) !== Boolean(end)) {
    throw new Error('admin.ui.sets.errorDates');
  }
  return { from: start, to: end };
}

function sanitizeSet(raw) {
  if (!raw || typeof raw !== 'object' || !SET_ID_RE.test(String(raw.id || ''))) return null;
  const settings = {};
  const src = raw.settings && typeof raw.settings === 'object' ? raw.settings : {};
  for (const key of THEME_SET_KEYS) settings[key] = typeof src[key] === 'string' ? src[key].slice(0, 4000) : '';
  const files = Array.isArray(raw.files) ? raw.files.filter((f) => THEME_SET_FILES.includes(f)) : [];
  return {
    id: raw.id,
    name: String(raw.name || '').trim().slice(0, MAX_THEME_SET_NAME) || raw.id,
    from: normalizeMonthDay(raw.from),
    to: normalizeMonthDay(raw.to),
    settings,
    files: [...new Set(files)],
    createdAt: String(raw.createdAt || ''),
    updatedAt: String(raw.updatedAt || ''),
  };
}

let _setsMemo = { raw: null, list: [] };
/** All themes in admin order (sanitized; memoized by the raw setting string). */
export function listThemeSets() {
  const raw = getSetting(THEME_SETS_SETTING);
  if (raw === _setsMemo.raw) return _setsMemo.list;
  let list = [];
  try {
    const parsed = raw ? JSON.parse(raw) : [];
    if (Array.isArray(parsed)) list = parsed.map(sanitizeSet).filter(Boolean).slice(0, MAX_THEME_SETS);
  } catch { list = []; }
  _setsMemo = { raw, list };
  return list;
}

export function getThemeSet(id) {
  const key = String(id || '');
  if (!SET_ID_RE.test(key)) return null;
  return listThemeSets().find((s) => s.id === key) || null;
}

function saveThemeSets(list) {
  setSetting(THEME_SETS_SETTING, list.length ? JSON.stringify(list) : '');
}

/* ── Migration ── */

function copyBaseFileIntoSet(setId, fileName) {
  if (!THEME_SET_FILES.includes(fileName)) return false;
  const source = path.join(UI_DIR, fileName);
  if (!fs.existsSync(source)) return false;
  try {
    fs.copyFileSync(source, themeSetFilePath(setId, fileName));
    return true;
  } catch {
    return false;
  }
}

/**
 * Convert the former single header into two independently editable pictures (main look and themes).
 * Idempotent. Convert partial theme records first so their inheritance metadata is preserved.
 */
export function migrateLegacyHeaders() {
  const copyHeader = (filePath) => {
    const source = filePath('header.webp');
    if (!fs.existsSync(source)) return false;
    for (const mode of ['light', 'dark']) {
      const target = filePath(`header-${mode}.webp`);
      if (fs.existsSync(target)) continue;
      try {
        fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    }
    return true;
  };
  const mainPath = (file) => path.join(UI_DIR, file);
  if (copyHeader(mainPath)) fs.rmSync(mainPath('header.webp'), { force: true });
  const sets = listThemeSets();
  for (const set of sets) {
    if (!set.files.includes('header.webp')) continue;
    const filePath = (file) => themeSetFilePath(set.id, file);
    if (!copyHeader(filePath)) continue;
    set.files = [...new Set([...set.files.filter((file) => file !== 'header.webp'), 'header-light.webp', 'header-dark.webp'])];
    saveThemeSets(sets);
    fs.rmSync(filePath('header.webp'), { force: true });
  }
}

/**
 * One-time upgrade of the former partial snapshots to full themes: a snapshot only carried colors,
 * background, panels, header and decoration; fonts, shape, typography, cover, manuscript, effects,
 * logo and favicon came from the main look. Fill those keys from the current main look and copy the
 * files the snapshot inherited, so the look of every theme is unchanged at the moment of the upgrade.
 */
export function migrateThemeSets() {
  if (getSetting(THEME_SETS_SCHEMA_SETTING) === THEME_SETS_SCHEMA_VERSION) return;
  let parsed = [];
  try {
    const raw = getSetting(THEME_SETS_SETTING);
    if (raw) {
      const value = JSON.parse(raw);
      if (Array.isArray(value)) parsed = value;
    }
  } catch { parsed = []; }

  if (parsed.length) {
    const baseSettings = Object.fromEntries(THEME_SET_KEYS.map((key) => [key, getSetting(key)]));
    const upgraded = [];
    for (const raw of parsed) {
      if (!raw || typeof raw !== 'object' || !SET_ID_RE.test(String(raw.id || ''))) continue;
      const includeLogo = raw.includeLogo === true;
      const settings = { ...baseSettings };
      const src = raw.settings && typeof raw.settings === 'object' ? raw.settings : {};
      for (const key of THEME_SET_KEYS) {
        if (typeof src[key] === 'string') settings[key] = src[key];
      }
      const files = new Set(Array.isArray(raw.files) ? raw.files.filter((f) => THEME_SET_FILES.includes(f)) : []);
      /* A former snapshot with «включая логотип и иконку» owned the logo files itself (none = no logo);
         without the option it inherited the main logo / favicon, so the theme gets a copy. The cover
         placeholder and the custom font were always inherited by every snapshot. */
      if (!includeLogo) {
        for (const fileName of ['logo.png', 'favicon-32.png', 'favicon-192.png']) {
          if (copyBaseFileIntoSet(raw.id, fileName)) files.add(fileName);
        }
      }
      for (const fileName of ['cover.webp', customFontFileName(settings.ui_custom_font_ext)]) {
        if (!fileName) continue;
        if (copyBaseFileIntoSet(raw.id, fileName)) files.add(fileName);
      }
      const clean = sanitizeSet({
        ...raw,
        settings,
        files: [...files],
        updatedAt: new Date().toISOString(),
      });
      if (clean) upgraded.push(clean);
    }
    saveThemeSets(upgraded);
  }
  setSetting(THEME_SETS_SCHEMA_SETTING, THEME_SETS_SCHEMA_VERSION);
}

/** Runs the same appearance upgrades at startup and after restoring an older backup. */
export function migrateAppearanceSettings() {
  migrateThemeSets();
  migrateLegacyHeaders();
}

/* ── Schedule ── */

/* `offset` shifts the rotation so that adding / deleting / moving a theme (which changes the cycle
   length) or changing the period never switches the look on the spot — see keepShownSet(). */
export const DEFAULT_THEME_SCHEDULE = Object.freeze({ mode: 'off', every: 3, unit: 'days', includeBase: true, offset: 0 });

let _scheduleMemo = { raw: null, value: DEFAULT_THEME_SCHEDULE };
export function getThemeSchedule() {
  const raw = getSetting(THEME_SCHEDULE_SETTING);
  if (raw === _scheduleMemo.raw) return _scheduleMemo.value;
  let value = DEFAULT_THEME_SCHEDULE;
  try {
    if (raw) value = normalizeThemeSchedule(JSON.parse(raw));
  } catch { value = DEFAULT_THEME_SCHEDULE; }
  _scheduleMemo = { raw, value };
  return value;
}

export function normalizeThemeSchedule(input = {}) {
  const mode = ['off', 'rotate', 'calendar'].includes(input.mode) ? input.mode : 'off';
  const unit = input.unit === 'hours' ? 'hours' : 'days';
  const max = unit === 'hours' ? MAX_ROTATE_HOURS : MAX_ROTATE_DAYS;
  const n = Math.trunc(Number(input.every));
  const every = Number.isFinite(n) ? Math.min(max, Math.max(1, n)) : DEFAULT_THEME_SCHEDULE.every;
  const includeBase = input.includeBase !== false && input.includeBase !== '0' && input.includeBase !== 0;
  const o = Math.trunc(Number(input.offset));
  const offset = Number.isFinite(o) && o > 0 ? Math.min(o, 100_000) : 0;
  const manual = typeof input.manual === 'string' && (input.manual === 'main' || SET_ID_RE.test(input.manual))
    ? input.manual : '';
  return Object.freeze({ mode, every, unit, includeBase, offset, ...(manual ? { manual } : {}) });
}

function storeThemeSchedule(value) {
  setSetting(THEME_SCHEDULE_SETTING, value.mode === 'off' && value.every === DEFAULT_THEME_SCHEDULE.every
    && value.unit === DEFAULT_THEME_SCHEDULE.unit && value.includeBase && !value.offset && !value.manual ? '' : JSON.stringify(value));
  return value;
}

/** An explicit site-wide look until the admin returns to the saved schedule. */
export function setManualThemeLook(id = '') {
  if (id && id !== 'main' && !getThemeSet(id)) throw new Error('admin.ui.sets.errorNotFound');
  return storeThemeSchedule(normalizeThemeSchedule({ ...getThemeSchedule(), manual: id }));
}

/**
 * Saves the schedule form. In rotation the look shown right now stays (the offset is re-anchored), so
 * switching to «По кругу» or changing the period never jumps to another theme; the next change comes
 * at the next period boundary.
 */
export function saveThemeSchedule(input) {
  const now = new Date();
  const previous = getThemeSchedule();
  const shown = resolveThemeSetAt(now, { ...previous, manual: undefined });
  const value = normalizeThemeSchedule({ ...input, offset: 0, manual: previous.manual });
  return storeThemeSchedule(anchoredSchedule(value, shown, now, listThemeSets()));
}

/** `schedule` with the offset that makes `shown` (theme or null = main look) the one at `date`, if it is in the cycle. */
function anchoredSchedule(schedule, shown, date, sets) {
  if (schedule.mode !== 'rotate' || !sets.length) return schedule;
  const cycle = rotationCycle(schedule, sets);
  const idx = cycle.findIndex((s) => (s?.id || null) === (shown?.id || null));
  if (idx < 0) return schedule;
  const len = cycle.length;
  const offset = (((idx - rotationSlot(schedule, date)) % len) + len) % len;
  return offset === schedule.offset ? schedule : Object.freeze({ ...schedule, offset });
}

/**
 * Runs a change of the theme list (create / delete / move / duplicate) so that the look shown right
 * now stays: the rotation cycle length changes with the list, and without re-anchoring a new theme
 * could take over the site the moment it was saved.
 */
function keepShownSet(mutate) {
  const now = new Date();
  const schedule = getThemeSchedule();
  const shown = resolveThemeSetAt(now, { ...schedule, manual: undefined });
  const result = mutate();
  const current = schedule.manual && schedule.manual !== 'main' && !getThemeSet(schedule.manual)
    ? normalizeThemeSchedule({ ...schedule, manual: '' }) : schedule;
  const next = anchoredSchedule(current, shown, now, listThemeSets());
  if (next !== schedule) storeThemeSchedule(next);
  return result;
}

/* ── Resolution (pure: schedule + themes + time) ── */

const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;

/** Server-local wall clock as a UTC-based ms count (so day boundaries fall at local midnight). */
function localMs(date) {
  return date.getTime() - date.getTimezoneOffset() * 60_000;
}

function monthDayOf(date) {
  return `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

/** True when `md` lies in from…to (inclusive; from > to wraps over the year end). */
export function monthDayInRange(md, from, to) {
  if (!from || !to) return false;
  return from <= to ? (md >= from && md <= to) : (md >= from || md <= to);
}

function rotationCycle(schedule, sets) {
  const cycle = schedule.includeBase ? [null, ...sets] : [...sets];
  return cycle.length ? cycle : [null];
}

function rotationSlot(schedule, date) {
  const period = schedule.every * (schedule.unit === 'hours' ? HOUR_MS : DAY_MS);
  return Math.floor(localMs(date) / period);
}

/**
 * The theme shown at `date` (null = main look). Pure function of the arguments; `sets` default to the
 * stored list, `schedule` to the stored schedule.
 */
export function resolveThemeSetAt(date = new Date(), schedule = getThemeSchedule(), sets = listThemeSets()) {
  if (schedule.manual === 'main') return null;
  if (schedule.manual) {
    const selected = sets.find((set) => set.id === schedule.manual);
    if (selected) return selected;
  }
  if (!sets.length || schedule.mode === 'off') return null;
  if (schedule.mode === 'calendar') {
    const md = monthDayOf(date);
    return sets.find((s) => monthDayInRange(md, s.from, s.to)) || null;
  }
  const cycle = rotationCycle(schedule, sets);
  const slot = rotationSlot(schedule, date) + (schedule.offset || 0);
  return cycle[((slot % cycle.length) + cycle.length) % cycle.length];
}

/**
 * The next `count` changes after `date`: [{ at: Date, set: object|null }]. Rotation steps whole
 * periods; the calendar scans day by day (≤ 2 years).
 */
export function upcomingThemeSetChanges(date = new Date(), count = 3, schedule = getThemeSchedule(), sets = listThemeSets()) {
  const out = [];
  if (schedule.manual === 'main' || sets.some((set) => set.id === schedule.manual)) return out;
  if (!sets.length || schedule.mode === 'off') return out;
  if (schedule.mode === 'rotate') {
    const cycle = rotationCycle(schedule, sets);
    if (cycle.length < 2) return out;
    const periodMs = schedule.every * (schedule.unit === 'hours' ? HOUR_MS : DAY_MS);
    let slot = rotationSlot(schedule, date);
    while (out.length < count) {
      slot += 1;
      const localStart = slot * periodMs;
      /* back from local wall-clock ms to a real instant (DST: offset of that instant) */
      const guess = new Date(localStart);
      const at = new Date(localStart + guess.getTimezoneOffset() * 60_000);
      const idx = slot + (schedule.offset || 0);
      out.push({ at, set: cycle[((idx % cycle.length) + cycle.length) % cycle.length] });
    }
    return out;
  }
  let current = resolveThemeSetAt(date, schedule, sets);
  const day = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  for (let i = 1; i <= 730 && out.length < count; i += 1) {
    const next = new Date(day.getFullYear(), day.getMonth(), day.getDate() + i);
    const set = resolveThemeSetAt(next, schedule, sets);
    if ((set?.id || null) !== (current?.id || null)) {
      out.push({ at: next, set });
      current = set;
    }
  }
  return out;
}

/* ── Lookups used by ui-customization and the appearance editor ── */

const KEY_SET = new Set(THEME_SET_KEYS);

/** Appearance setting as the site shows it: edited draft → main look → admin preview → active theme. */
export function themeSetSetting(key) {
  const edit = editStore.getStore();
  if (edit && KEY_SET.has(key)) return edit.draft[key] ?? getSetting(key);
  if (isBaseAppearanceContext()) return getSetting(key);
  const preview = previewStore.getStore();
  if (preview && KEY_SET.has(key)) return preview.settings[key] ?? getSetting(key);
  if (KEY_SET.has(key)) {
    const active = resolveThemeSetAt(new Date());
    if (active) return active.settings[key] ?? getSetting(key);
  }
  return getSetting(key);
}

/**
 * Appearance write as the admin editor means it: the edited theme's draft (`runWithThemeEdit`) or the
 * main look's plain setting. Never writes into the active scheduled / previewed theme.
 */
export function uiSetSetting(key, value) {
  const edit = editStore.getStore();
  if (edit && KEY_SET.has(key)) {
    edit.draft[key] = value === undefined || value === null ? '' : String(value);
    return;
  }
  setSetting(key, value);
}

export function themeSetFileName(id, fileName) {
  return `theme-set-${id}-${fileName}`;
}

/** Full path of a theme's own copy of `fileName`. */
export function themeSetFilePath(id, fileName) {
  return path.join(UI_DIR, themeSetFileName(id, fileName));
}

function baseAssetPath(fileName) {
  return { full: path.join(UI_DIR, fileName), setId: '' };
}

function themeAssetPath(id, fileName) {
  const set = getThemeSet(id);
  if (!set) return baseAssetPath(fileName);
  return {
    full: set.files.includes(fileName) ? path.join(UI_DIR, themeSetFileName(id, fileName)) : null,
    setId: id,
  };
}

/**
 * Path of an appearance file as the site shows it: `{ full, setId }`. `setId` = explicit theme (the
 * `?s=` of a served URL, so a picture cached under one theme's URL never gets another theme's bytes),
 * `main` / empty = the main look, empty without an explicit id = whatever the site shows now.
 * `full` is null when the theme owns the file but has none (e.g. no own header).
 */
export function themeSetAssetPath(fileName, explicitSetId = '') {
  const id = String(explicitSetId || '');
  if (id) {
    if (id === 'main') return baseAssetPath(fileName);
    if (SET_ID_RE.test(id)) return themeAssetPath(id, fileName);
    return baseAssetPath(fileName);
  }
  const edit = editStore.getStore();
  if (edit) return themeAssetPath(edit.setId, fileName);
  if (isBaseAppearanceContext()) return baseAssetPath(fileName);
  const preview = previewStore.getStore();
  if (preview) return themeAssetPath(preview.id, fileName);
  const active = resolveThemeSetAt(new Date());
  if (active) return themeAssetPath(active.id, fileName);
  return baseAssetPath(fileName);
}

/**
 * Where an appearance upload / removal / reset writes: the edited theme's own file (Admin → Appearance
 * with `?theme=<id>`), else the main look. Never the scheduled / previewed theme.
 */
export function themeSetWritePath(fileName) {
  const edit = editStore.getStore();
  if (edit) return { full: path.join(UI_DIR, themeSetFileName(edit.setId, fileName)), setId: edit.setId };
  return baseAssetPath(fileName);
}

/* ── Admin actions ── */

function newSetId(existing) {
  for (;;) {
    const id = crypto.randomBytes(4).toString('hex');
    if (!existing.some((s) => s.id === id)) return id;
  }
}

function customFontFileName(ext) {
  return ext ? `custom-font${ext}` : '';
}

function copyThemeFiles(id, sourceSet) {
  const files = [];
  if (sourceSet) {
    for (const fileName of sourceSet.files) {
      if (!THEME_SET_FILES.includes(fileName)) continue;
      const source = themeSetFilePath(sourceSet.id, fileName);
      if (!fs.existsSync(source)) continue;
      try {
        fs.copyFileSync(source, themeSetFilePath(id, fileName));
        files.push(fileName);
      } catch { /* ignore unreadable source */ }
    }
    return files;
  }
  for (const fileName of THEME_SET_FILES) {
    if (fileName === 'header.webp') continue; /* retired: the two mode headers carry it */
    if (copyBaseFileIntoSet(id, fileName)) files.push(fileName);
  }
  return files;
}

/**
 * Creates a theme as a full copy of the main look (`sourceId` = '') or of another theme. The copy has
 * every setting and every file, so it is independent from the source from this moment on.
 */
export function createThemeSet({ name = '', sourceId = '', from = '', to = '' } = {}) {
  return keepShownSet(() => createThemeSetNow({ name, sourceId, from, to }));
}

function createThemeSetNow({ name, sourceId, from, to }) {
  const list = listThemeSets();
  if (list.length >= MAX_THEME_SETS) throw new Error('admin.ui.sets.errorLimit');
  const source = sourceId ? getThemeSet(sourceId) : null;
  if (sourceId && !source) throw new Error('admin.ui.sets.errorNotFound');
  const now = new Date().toISOString();
  const dates = validateThemeSetDates(from, to);
  const id = newSetId(list);
  fs.mkdirSync(UI_DIR, { recursive: true });
  const settings = source
    ? { ...source.settings }
    : Object.fromEntries(THEME_SET_KEYS.map((key) => [key, getSetting(key)]));
  const clean = sanitizeSet({
    id,
    name: String(name || '').trim().slice(0, MAX_THEME_SET_NAME) || (source ? source.name : id),
    ...dates,
    settings,
    files: copyThemeFiles(id, source),
    createdAt: now,
    updatedAt: now,
  });
  saveThemeSets([...list, clean]);
  return clean;
}

/** A full copy of an existing theme (settings + files). */
export function duplicateThemeSet(id, { name = '' } = {}) {
  const source = getThemeSet(id);
  if (!source) throw new Error('admin.ui.sets.errorNotFound');
  return createThemeSet({ sourceId: id, name: name || `${source.name} 2` });
}

/** Renames a theme / changes its calendar day range. */
export function updateThemeSet(id, { name, from, to } = {}) {
  const list = listThemeSets();
  const idx = list.findIndex((s) => s.id === id);
  if (idx < 0) throw new Error('admin.ui.sets.errorNotFound');
  const next = { ...list[idx], updatedAt: new Date().toISOString() };
  if (name !== undefined) next.name = String(name || '').trim().slice(0, MAX_THEME_SET_NAME) || list[idx].name;
  if (from !== undefined || to !== undefined) {
    Object.assign(next, validateThemeSetDates(from ?? next.from, to ?? next.to));
  }
  const updated = [...list];
  updated[idx] = sanitizeSet(next);
  saveThemeSets(updated);
  return updated[idx];
}

/** Merges appearance values into a theme (the «Сохранить» of the theme editor) and returns it. */
export function updateThemeSetSettings(id, settings = {}) {
  const list = listThemeSets();
  const idx = list.findIndex((s) => s.id === id);
  if (idx < 0) throw new Error('admin.ui.sets.errorNotFound');
  const merged = { ...list[idx].settings };
  for (const key of THEME_SET_KEYS) {
    if (typeof settings[key] === 'string') merged[key] = settings[key].slice(0, 4000);
  }
  const updated = [...list];
  updated[idx] = sanitizeSet({
    ...list[idx],
    settings: merged,
    updatedAt: new Date().toISOString(),
  });
  saveThemeSets(updated);
  return updated[idx];
}

/**
 * After a picture / font was written to or removed from a theme: records which owned files really
 * exist on disk (the file list is derived, not hand-maintained) and merges derived settings
 * (e.g. the palette of the new background, the custom font extension).
 */
export function syncThemeSetFiles(id, settings = null) {
  const list = listThemeSets();
  const idx = list.findIndex((s) => s.id === id);
  if (idx < 0) throw new Error('admin.ui.sets.errorNotFound');
  const files = THEME_SET_FILES.filter((fileName) => fs.existsSync(themeSetFilePath(id, fileName)));
  const merged = settings ? { ...list[idx].settings, ...settings } : list[idx].settings;
  const updated = [...list];
  updated[idx] = sanitizeSet({
    ...list[idx],
    settings: merged,
    files,
    updatedAt: new Date().toISOString(),
  });
  saveThemeSets(updated);
  return updated[idx];
}

/**
 * Replaces a theme's settings and files with the current main look, keeping its name and calendar
 * dates. The escape hatch for a theme that drifted too far from the base design.
 */
export function resetThemeSetToMainLook(id) {
  const list = listThemeSets();
  const idx = list.findIndex((s) => s.id === id);
  if (idx < 0) throw new Error('admin.ui.sets.errorNotFound');
  fs.mkdirSync(UI_DIR, { recursive: true });
  const settings = Object.fromEntries(THEME_SET_KEYS.map((key) => [key, getSetting(key)]));
  const files = [];
  for (const fileName of THEME_SET_FILES) {
    if (fileName === 'header.webp') {
      /* the retired shared header never comes back */
      fs.rmSync(themeSetFilePath(id, fileName), { force: true });
      continue;
    }
    const source = path.join(UI_DIR, fileName);
    const dest = themeSetFilePath(id, fileName);
    if (fs.existsSync(source)) {
      fs.copyFileSync(source, dest);
      files.push(fileName);
    } else {
      fs.rmSync(dest, { force: true });
    }
  }
  const updated = [...list];
  updated[idx] = sanitizeSet({
    ...list[idx],
    settings,
    files,
    updatedAt: new Date().toISOString(),
  });
  saveThemeSets(updated);
  return updated[idx];
}

/** Moves a theme one step up / down in the list (rotation order, calendar priority). */
export function moveThemeSet(id, direction) {  keepShownSet(() => moveThemeSetNow(id, direction));
}

function moveThemeSetNow(id, direction) {
  const list = [...listThemeSets()];
  const idx = list.findIndex((s) => s.id === id);
  const to = direction === 'up' ? idx - 1 : idx + 1;
  if (idx < 0 || to < 0 || to >= list.length) return;
  [list[idx], list[to]] = [list[to], list[idx]];
  saveThemeSets(list);
}

export function deleteThemeSet(id) {
  keepShownSet(() => deleteThemeSetNow(id));
}

function deleteThemeSetNow(id) {
  const list = listThemeSets();
  const set = list.find((s) => s.id === id);
  if (!set) throw new Error('admin.ui.sets.errorNotFound');
  for (const fileName of THEME_SET_FILES) {
    fs.rmSync(themeSetFilePath(id, fileName), { force: true });
  }
  saveThemeSets(list.filter((s) => s.id !== id));
  /* the manually activated theme is gone → back to the saved schedule */
  const schedule = getThemeSchedule();
  if (schedule.manual === id) setManualThemeLook();
}
