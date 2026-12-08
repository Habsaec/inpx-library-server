import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../src/config.js';
import { getSetting, setSetting } from '../src/db.js';
import {
  normalizeMonthDay,
  monthDayInRange,
  normalizeThemeSchedule,
  saveThemeSchedule,
  migrateLegacyHeaders,
  migrateAppearanceSettings,
  migrateThemeSets,
  setManualThemeLook,
  resolveThemeSetAt,
  upcomingThemeSetChanges,
  createThemeSet,
  resetThemeSetToMainLook,
  duplicateThemeSet,
  updateThemeSet,
  updateThemeSetSettings,
  deleteThemeSet,
  moveThemeSet,
  syncThemeSetFiles,
  listThemeSets,
  getThemeSet,
  runWithBaseAppearance,
  runWithThemeEdit,
  runWithThemeSetPreview,
  currentThemeEditDraft,
  currentThemeEditChanges,
  currentThemeSetPreview,
  themeSetSetting,
  uiSetSetting,
  themeSetAssetPath,
  themeSetWritePath,
  themeSetFileName,
  themeSetFilePath,
  THEME_SET_KEYS,
  THEME_SET_FILES,
  THEME_SETS_SCHEMA_SETTING,
  THEME_SETS_SETTING,
  THEME_SCHEDULE_SETTING,
} from '../src/services/theme-sets.js';
import {
  getUiCustomization,
  getPublicUiSettingsJson,
  invalidateUiCustomizationCache,
  removeUiAsset,
  saveUiAsset,
  saveUiFontFile,
  saveUiSettings,
  serveUiAsset,
} from '../src/services/ui-customization.js';

const uiDir = path.join(config.dataDir, 'ui');
const TINY_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

function resetAll() {
  for (const set of listThemeSets()) deleteThemeSet(set.id);
  setSetting(THEME_SCHEDULE_SETTING, '');
  setSetting(THEME_SETS_SETTING, '');
  setSetting(THEME_SETS_SCHEMA_SETTING, '2');
  for (const key of THEME_SET_KEYS) setSetting(key, '');
  for (const file of [...THEME_SET_FILES, 'header.webp', 'background.webp']) {
    fs.rmSync(path.join(uiDir, file), { force: true });
  }
  invalidateUiCustomizationCache();
}

before(() => { fs.mkdirSync(uiDir, { recursive: true }); resetAll(); });
after(() => resetAll());

/* A theme object for the pure resolver (no storage). */
const fakeSet = (id, from = '', to = '') => ({ id, name: id, from, to, settings: {}, files: [] });

test('month-day parsing accepts DD.MM and MM-DD, rejects impossible dates', () => {
  assert.equal(normalizeMonthDay('20.12'), '12-20');
  assert.equal(normalizeMonthDay('1.1'), '01-01');
  assert.equal(normalizeMonthDay('02-29'), '02-29');
  assert.equal(normalizeMonthDay('31.04'), '');
  assert.equal(normalizeMonthDay('nonsense'), '');
  assert.equal(monthDayInRange('12-31', '12-20', '01-10'), true, 'wraps over New Year');
  assert.equal(monthDayInRange('01-05', '12-20', '01-10'), true);
  assert.equal(monthDayInRange('06-01', '12-20', '01-10'), false);
  assert.equal(monthDayInRange('06-01', '', ''), false);
});

test('schedule is clamped and defaults to off', () => {
  assert.deepEqual({ ...normalizeThemeSchedule({}) }, { mode: 'off', every: 3, unit: 'days', includeBase: true, offset: 0 });
  assert.equal(normalizeThemeSchedule({ mode: 'rotate', every: 9999, unit: 'hours' }).every, 168);
  assert.equal(normalizeThemeSchedule({ mode: 'rotate', every: 0 }).every, 1);
  assert.equal(normalizeThemeSchedule({ mode: 'x' }).mode, 'off');
});

test('calendar: a set shows inside its range, the main look outside; higher in the list wins', () => {
  const sets = [fakeSet('aaaaaaaa', '12-20', '01-10'), fakeSet('bbbbbbbb', '12-01', '12-31')];
  const cal = normalizeThemeSchedule({ mode: 'calendar' });
  assert.equal(resolveThemeSetAt(new Date(2026, 11, 25), cal, sets).id, 'aaaaaaaa');
  assert.equal(resolveThemeSetAt(new Date(2027, 0, 3), cal, sets).id, 'aaaaaaaa');
  assert.equal(resolveThemeSetAt(new Date(2026, 11, 5), cal, sets).id, 'bbbbbbbb');
  assert.equal(resolveThemeSetAt(new Date(2026, 6, 1), cal, sets), null);
  const next = upcomingThemeSetChanges(new Date(2026, 10, 21), 3, cal, sets);
  assert.deepEqual(next.map((c) => [c.at.getMonth() + 1, c.at.getDate(), c.set?.id || null]),
    [[12, 1, 'bbbbbbbb'], [12, 20, 'aaaaaaaa'], [1, 11, null]]);
});

test('rotation: deterministic slots, main look included or not', () => {
  const sets = [fakeSet('aaaaaaaa'), fakeSet('bbbbbbbb')];
  const withBase = normalizeThemeSchedule({ mode: 'rotate', every: 12, unit: 'hours' });
  const t0 = new Date(2026, 10, 21, 1, 0);
  const seen = [0, 12, 24, 36].map((h) => resolveThemeSetAt(new Date(t0.getTime() + h * 3600_000), withBase, sets)?.id || null);
  assert.equal(new Set(seen).size, 3, `base + 2 sets in turn: ${seen}`);
  assert.equal(seen[0], seen[3]);
  const noBase = normalizeThemeSchedule({ mode: 'rotate', every: 1, unit: 'days', includeBase: false });
  for (let d = 0; d < 6; d += 1) assert.ok(resolveThemeSetAt(new Date(2026, 10, 21 + d, 15), noBase, sets));
  const changes = upcomingThemeSetChanges(new Date(2026, 10, 21, 15), 2, noBase, sets);
  assert.equal(changes[0].at.getHours(), 0, 'day boundary at local midnight');
  assert.equal(changes[0].at.getDate(), 22);
  assert.equal(resolveThemeSetAt(new Date(2026, 10, 21), normalizeThemeSchedule({ mode: 'off' }), sets), null);
});

test('a scheduled theme overrides every appearance setting; the main look stays separate', () => {
  resetAll();
  setSetting('ui_glass_color_dark', '#223344');
  setSetting('ui_accent_dark', '#ff8800');
  setSetting('ui_font_family', 'georgia');
  setSetting('ui_radius_preset', 'pill');
  setSetting('ui_show_logo', '1');
  setSetting('ui_bg_blur', '9');
  setSetting('site_name', 'Library');
  fs.writeFileSync(path.join(uiDir, 'logo.png'), Buffer.from('main-logo'));

  const theme = createThemeSet({ name: 'Новый год' });
  assert.deepEqual(theme.files, ['logo.png'], 'a new theme copies every file of the look');
  assert.equal(fs.readFileSync(path.join(uiDir, themeSetFileName(theme.id, 'logo.png')), 'utf8'), 'main-logo');
  assert.equal(theme.settings.ui_font_family, 'georgia', 'fonts are part of the theme');
  assert.equal(theme.settings.ui_radius_preset, 'pill', 'shape is part of the theme');

  /* change the main set after the snapshot */
  setSetting('ui_glass_color_dark', '#101010');
  setSetting('ui_font_family', 'serif');
  setSetting('ui_radius_preset', 'sharp');
  setSetting('ui_show_logo', '0');
  invalidateUiCustomizationCache();

  saveThemeSchedule({ mode: 'calendar' });
  setManualThemeLook(theme.id);
  for (const [key, value] of Object.entries({
    ui_glass_color_dark: '#223344',
    ui_accent_dark: '#ff8800',
    ui_font_family: 'georgia',
    ui_radius_preset: 'pill',
    ui_show_logo: '1',
    ui_bg_blur: '9',
  })) {
    assert.equal(themeSetSetting(key), value, `${key} comes from the theme`);
  }
  assert.equal(themeSetSetting('site_name'), 'Library', 'site content is never themed');
  assert.equal(themeSetSetting('ui_page_transitions'), getSetting('ui_page_transitions'), 'effects are copied, not inherited');

  const asset = themeSetAssetPath('logo.png');
  assert.equal(asset.setId, theme.id);
  const ui = getUiCustomization();
  assert.equal(ui.glassColorDark, '#223344');
  assert.match(ui.logoUrl, new RegExp(`&s=${theme.id}$`));
  assert.equal(ui.fontFamily, 'georgia');
  assert.equal(getPublicUiSettingsJson().appPaletteDark.surface, '#223344', 'Android gets the theme palette');

  runWithBaseAppearance(() => {
    assert.equal(themeSetSetting('ui_glass_color_dark'), '#101010');
    assert.equal(getUiCustomization().fontFamily, 'serif');
    assert.match(getUiCustomization().logoUrl, /&s=main$/);
  });

  /* a file URL names the exact bytes, whatever is active */
  const sent = (setId) => {
    let file = '';
    const res = { type() {}, setHeader() {}, sendFile(f) { file = f; } };
    assert.ok(serveUiAsset('logo', res, setId));
    return fs.readFileSync(file, 'utf8');
  };
  assert.equal(sent('main'), 'main-logo');
  assert.equal(sent(theme.id), 'main-logo');
  resetAll();
});

test('editing a theme writes its draft; the main set is untouched until the draft is committed', () => {
  resetAll();
  setSetting('ui_accent_dark', '#112233');
  const theme = createThemeSet({ name: 'Edited' });

  const draft = runWithThemeEdit(theme, () => {
    uiSetSetting('ui_accent_dark', '#aa5500');
    uiSetSetting('ui_font_family', 'custom-not-a-preset');
    assert.equal(themeSetSetting('ui_accent_dark'), '#aa5500', 'the editor reads its own draft');
    assert.equal(themeSetWritePath('logo.png').setId, theme.id, 'writes go into the edited theme');
    return currentThemeEditDraft();
  });
  assert.equal(getSetting('ui_accent_dark'), '#112233', 'the main set is untouched');
  assert.equal(getThemeSet(theme.id).settings.ui_accent_dark, '#112233', 'nothing saved yet');

  updateThemeSetSettings(theme.id, draft);
  assert.equal(getThemeSet(theme.id).settings.ui_accent_dark, '#aa5500');
  assert.equal(getSetting('ui_accent_dark'), '#112233');
  assert.equal(themeSetWritePath('logo.png').setId, '', 'outside the editor writes go to the main look');
  resetAll();
});

test('theme pictures and the custom font are written into the theme and served by its id', async () => {
  resetAll();
  const theme = createThemeSet({ name: 'Pictures' });
  await runWithThemeEdit(theme, async () => {
    await saveUiAsset('logo', TINY_PNG);
    assert.ok(fs.existsSync(themeSetFilePath(theme.id, 'logo.png')));
    assert.equal(fs.existsSync(path.join(uiDir, 'logo.png')), false, 'the main logo file was not created');
    await saveUiAsset('background', TINY_PNG);
    await saveUiFontFile(Buffer.from('wOF2' + 'x'.repeat(64)), 'My Font.woff2');
    syncThemeSetFiles(theme.id, currentThemeEditDraft());
  });
  const updated = getThemeSet(theme.id);
  for (const file of ['logo.png', 'background.webp', 'custom-font.woff2']) {
    assert.ok(updated.files.includes(file), `${file} is recorded`);
    assert.ok(fs.existsSync(themeSetFilePath(theme.id, file)));
  }
  assert.equal(updated.settings.ui_custom_font_ext, '.woff2');
  assert.equal(updated.settings.ui_custom_font_name, 'My Font');
  assert.equal(updated.settings.ui_font_family, 'custom');

  setManualThemeLook(theme.id);
  invalidateUiCustomizationCache();
  const ui = getUiCustomization();
  assert.match(ui.logoUrl, new RegExp(`&s=${theme.id}$`));
  assert.match(ui.customFontUrl, new RegExp(`&s=${theme.id}$`));
  assert.equal(ui.hasCustomFont, true);

  await runWithThemeEdit(theme, async () => {
    removeUiAsset('logo');
    removeUiAsset('font');
    syncThemeSetFiles(theme.id, currentThemeEditDraft());
  });
  const cleaned = getThemeSet(theme.id);
  assert.ok(!cleaned.files.includes('logo.png'));
  assert.ok(!cleaned.files.includes('custom-font.woff2'));
  assert.equal(cleaned.settings.ui_font_family, '', 'the theme falls back to the default font');
  resetAll();
});

test('an upload commits only its own draft changes, not the stale snapshot', async () => {
  resetAll();
  setSetting('ui_header_height', '70');
  const theme = createThemeSet({ name: 'Race' });
  await runWithThemeEdit(theme, async () => {
    /* This request changes the accent; meanwhile another save changes the header height. */
    uiSetSetting('ui_accent_dark', '#123456');
    updateThemeSetSettings(theme.id, { ui_header_height: '120' });
    syncThemeSetFiles(theme.id, currentThemeEditChanges(theme.settings));
  });
  const saved = getThemeSet(theme.id);
  assert.equal(saved.settings.ui_header_height, '120', 'the concurrent save is not rolled back');
  assert.equal(saved.settings.ui_accent_dark, '#123456', 'the upload change is applied');
  resetAll();
});

test('create, duplicate, rename, move and delete', () => {
  resetAll();
  setSetting('ui_accent_dark', '#00aa55');
  fs.writeFileSync(path.join(uiDir, 'favicon-32.png'), Buffer.from('fav'));
  const a = createThemeSet({ name: 'A' });
  assert.ok(a.files.includes('favicon-32.png'), 'a new theme takes the current files');
  const b = duplicateThemeSet(a.id, { name: 'B' });
  assert.notEqual(b.id, a.id);
  assert.deepEqual(b.settings, a.settings, 'duplicates are full copies');
  assert.ok(b.files.includes('favicon-32.png'));

  updateThemeSet(a.id, { name: 'A2', from: '1.3', to: '30.4' });
  const a2 = getThemeSet(a.id);
  assert.equal(a2.name, 'A2');
  assert.equal(a2.from, '03-01');
  assert.equal(a2.to, '04-30');
  assert.throws(() => updateThemeSet(a.id, { from: '1.3', to: 'bad' }), /errorDates/);

  setSetting('ui_accent_dark', '#aa0055');
  updateThemeSetSettings(b.id, { ui_accent_dark: '#123456' });
  assert.equal(getThemeSet(b.id).settings.ui_accent_dark, '#123456');
  assert.equal(getThemeSet(a.id).settings.ui_accent_dark, '#00aa55', 'themes are independent');

  moveThemeSet(b.id, 'up');
  assert.deepEqual(listThemeSets().map((s) => s.name), ['B', 'A2']);
  deleteThemeSet(a.id);
  assert.equal(fs.existsSync(themeSetFilePath(a.id, 'favicon-32.png')), false, 'theme files are removed');
  assert.deepEqual(listThemeSets().map((s) => s.name), ['B']);
  assert.throws(() => deleteThemeSet(a.id), /errorNotFound/);
  resetAll();
});

test('a theme can be reset to the current main look, keeping its name and dates', () => {
  resetAll();
  setSetting('ui_accent_dark', '#112233');
  fs.writeFileSync(path.join(uiDir, 'logo.png'), 'main-logo');
  const theme = createThemeSet({ name: 'Дрейф', from: '12-01', to: '01-31' });
  updateThemeSetSettings(theme.id, { ui_accent_dark: '#ff0000' });
  fs.writeFileSync(themeSetFilePath(theme.id, 'logo.png'), 'theme-logo');
  fs.writeFileSync(path.join(uiDir, 'logo.png'), 'new-main-logo');
  setSetting('ui_accent_dark', '#445566');

  const reset = resetThemeSetToMainLook(theme.id);
  assert.equal(reset.settings.ui_accent_dark, '#445566', 'settings come from the main look');
  assert.equal(fs.readFileSync(themeSetFilePath(theme.id, 'logo.png'), 'utf8'), 'new-main-logo', 'files come from the main look');
  assert.equal(reset.name, 'Дрейф', 'the name is kept');
  assert.equal(reset.from, '12-01');
  assert.equal(reset.to, '01-31');

  /* a file the main look does not have is removed from the theme */
  fs.writeFileSync(themeSetFilePath(theme.id, 'cover.webp'), 'theme-cover');
  resetThemeSetToMainLook(theme.id);
  assert.ok(!getThemeSet(theme.id).files.includes('cover.webp'));
  assert.equal(fs.existsSync(themeSetFilePath(theme.id, 'cover.webp')), false);
  resetAll();
});

test('one-time migration turns former partial snapshots into full themes without changing the look', () => {
  resetAll();
  setSetting(THEME_SETS_SCHEMA_SETTING, '');
  setSetting('ui_accent_dark', '#ff8800');
  setSetting('ui_font_family', 'georgia');
  setSetting('ui_radius_preset', 'pill');
  setSetting('ui_show_logo', '1');
  setSetting('ui_custom_font_ext', '.woff2');
  setSetting('ui_custom_font_name', 'Main Font');
  for (const file of ['logo.png', 'favicon-32.png', 'favicon-192.png', 'cover.webp', 'custom-font.woff2', 'header-light.webp', 'header-dark.webp']) {
    fs.writeFileSync(path.join(uiDir, file), `main-${file}`);
  }
  fs.writeFileSync(path.join(uiDir, 'background.webp'), 'main-background');
  const legacy = {
    id: 'abcd1234',
    name: 'Old snapshot',
    includeLogo: false,
    from: '12-20',
    to: '01-10',
    settings: { ui_glass_color_dark: '#223344', ui_accent_dark: '#00ff00', ui_decor: 'snow', ui_show_logo: '0' },
    files: ['header.webp'],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  const logoSet = { ...legacy, id: 'abcd5678', name: 'Own logo', includeLogo: true, files: ['logo.png'] };
  fs.writeFileSync(themeSetFilePath(legacy.id, 'header.webp'), 'old shared header');
  fs.writeFileSync(themeSetFilePath(logoSet.id, 'logo.png'), 'own logo');
  setSetting(THEME_SETS_SETTING, JSON.stringify([legacy, logoSet]));

  migrateAppearanceSettings();
  const [migrated, ownLogo] = listThemeSets();
  assert.equal(migrated.settings.ui_glass_color_dark, '#223344', 'former own values stay');
  assert.equal(migrated.settings.ui_accent_dark, '#00ff00');
  assert.equal(migrated.settings.ui_font_family, 'georgia', 'fonts were inherited → copied');
  assert.equal(migrated.settings.ui_radius_preset, 'pill');
  assert.equal(migrated.settings.ui_show_logo, '0', 'the set’s own logo switch wins');
  assert.equal(migrated.settings.ui_custom_font_name, 'Main Font');
  for (const file of ['logo.png', 'favicon-32.png', 'favicon-192.png', 'cover.webp', 'custom-font.woff2']) {
    assert.ok(migrated.files.includes(file), `${file} inherited from the main look → copied`);
    assert.ok(fs.existsSync(themeSetFilePath(migrated.id, file)));
  }
  assert.ok(!migrated.files.includes('background.webp'), 'the snapshot had no background → it keeps none');
  assert.ok(ownLogo.files.includes('logo.png'));
  assert.equal(fs.readFileSync(themeSetFilePath(ownLogo.id, 'logo.png'), 'utf8'), 'own logo');
  assert.ok(!ownLogo.files.includes('favicon-32.png'), 'an own-logo snapshot never showed the main favicon');
  for (const mode of ['light', 'dark']) {
    assert.ok(migrated.files.includes(`header-${mode}.webp`));
    assert.equal(fs.readFileSync(themeSetFilePath(migrated.id, `header-${mode}.webp`), 'utf8'), 'old shared header');
  }
  assert.equal(getSetting(THEME_SETS_SCHEMA_SETTING), '2');

  /* the look does not change at the moment of the upgrade */
  setManualThemeLook(migrated.id);
  assert.equal(themeSetSetting('ui_glass_color_dark'), '#223344');
  assert.equal(themeSetSetting('ui_font_family'), 'georgia');
  /* …and later changes of the main set no longer leak into the theme */
  setSetting('ui_font_family', 'serif');
  assert.equal(themeSetSetting('ui_font_family'), 'georgia');

  const before = getSetting(THEME_SETS_SETTING);
  migrateThemeSets();
  assert.equal(getSetting(THEME_SETS_SETTING), before, 'the migration runs once');
  resetAll();
});

test('manual activation and deactivation pause the calendar without changing saved dates or the main look', () => {
  resetAll();
  assert.throws(() => createThemeSet({ name: 'Incomplete', from: '20.12' }), /errorDates/);
  const winter = createThemeSet({ name: 'Winter', from: '20.12', to: '10.01' });
  const spring = createThemeSet({ name: 'Spring', from: '01.03', to: '31.05' });
  updateThemeSetSettings(spring.id, { ui_accent_dark: '#223344' });
  const at = new Date(2026, 11, 25);
  saveThemeSchedule({ mode: 'calendar' });
  assert.equal(resolveThemeSetAt(at)?.id, winter.id);
  setManualThemeLook(spring.id);
  assert.equal(resolveThemeSetAt(at)?.id, spring.id);
  assert.deepEqual(upcomingThemeSetChanges(at), []);
  setManualThemeLook('main');
  assert.equal(resolveThemeSetAt(at), null);
  setManualThemeLook();
  assert.equal(resolveThemeSetAt(at)?.id, winter.id);
  assert.equal(getSetting('ui_accent_dark'), '', 'the main look was untouched');
  setManualThemeLook(spring.id);
  deleteThemeSet(spring.id);
  assert.equal(resolveThemeSetAt(at)?.id, winter.id, 'deleting the manually shown theme returns to the schedule');
  assert.equal(getSetting(THEME_SCHEDULE_SETTING).includes('"manual"'), false);
  resetAll();
});

test('saving the schedule preserves a manual look until the admin resumes it', () => {
  resetAll();
  const chosen = createThemeSet({ name: 'Manual' });
  const scheduled = createThemeSet({ name: 'Scheduled', from: '01-01', to: '12-31' });
  setManualThemeLook(chosen.id);
  saveThemeSchedule({ mode: 'calendar' });
  assert.equal(resolveThemeSetAt(new Date())?.id, chosen.id);
  setManualThemeLook('main');
  saveThemeSchedule({ mode: 'calendar', every: 2 });
  assert.equal(resolveThemeSetAt(new Date()), null);
  setManualThemeLook();
  assert.equal(resolveThemeSetAt(new Date())?.id, scheduled.id);
  resetAll();
});

test('light and dark header files are captured, served and migrated independently', () => {
  resetAll();
  for (const mode of ['light', 'dark']) fs.writeFileSync(path.join(uiDir, `header-${mode}.webp`), `set-${mode}`);
  const theme = createThemeSet({ name: 'Two headers' });
  assert.ok(theme.files.includes('header-light.webp'));
  assert.ok(theme.files.includes('header-dark.webp'));
  removeUiAsset('header-light');
  assert.equal(getUiCustomization().headerVariants.light, null);
  assert.match(getUiCustomization().headerVariants.dark, /\/header-dark\?.*&s=main$/);
  setManualThemeLook(theme.id);
  for (const mode of ['light', 'dark']) {
    assert.ok(getUiCustomization().headerVariants[mode].endsWith(`&s=${theme.id}`));
    const res = {
      type() {}, setHeader() {},
      sendFile(file) { assert.equal(fs.readFileSync(file, 'utf8'), `set-${mode}`); },
    };
    assert.equal(serveUiAsset(`header-${mode}`, res, theme.id), true);
  }
  const publicUi = getPublicUiSettingsJson();
  assert.equal(publicUi.hasCustomHeader, true);
  assert.deepEqual(publicUi.headerVariants, getUiCustomization().headerVariants);
  assert.equal(publicUi.headerUrl, publicUi.headerVariants.dark);
  resetAll();
});

test('former shared headers become two independent pictures without replacing existing mode uploads', () => {
  resetAll();
  fs.writeFileSync(path.join(uiDir, 'header.webp'), 'old shared');
  fs.writeFileSync(path.join(uiDir, 'header-dark.webp'), 'own dark');
  migrateLegacyHeaders();
  assert.equal(fs.readFileSync(path.join(uiDir, 'header-light.webp'), 'utf8'), 'old shared');
  assert.equal(fs.readFileSync(path.join(uiDir, 'header-dark.webp'), 'utf8'), 'own dark');
  assert.equal(fs.existsSync(path.join(uiDir, 'header.webp')), false);
  fs.writeFileSync(path.join(uiDir, 'header.webp'), 'left over after a partial migration');
  migrateLegacyHeaders();
  assert.equal(fs.readFileSync(path.join(uiDir, 'header-light.webp'), 'utf8'), 'old shared');
  assert.equal(fs.readFileSync(path.join(uiDir, 'header-dark.webp'), 'utf8'), 'own dark');
  assert.equal(fs.existsSync(path.join(uiDir, 'header.webp')), false);
  resetAll();
});

test('rotation: saving, deleting or moving a theme never switches the look on the spot', () => {
  resetAll();
  const shownId = () => (resolveThemeSetAt(new Date())?.id || null);
  createThemeSet({ name: 'A' });
  saveThemeSchedule({ mode: 'rotate', every: 1, unit: 'hours', includeBase: true });
  for (let i = 0; i < 6; i += 1) {
    const before = shownId();
    createThemeSet({ name: `N${i}` });
    assert.equal(shownId(), before, `adding theme #${i + 2} keeps what the site shows`);
  }
  const before = shownId();
  const sets = listThemeSets();
  moveThemeSet(sets[sets.length - 1].id, 'up');
  assert.equal(shownId(), before, 'moving keeps it');
  const other = listThemeSets().find((s) => s.id !== before);
  deleteThemeSet(other.id);
  assert.equal(shownId(), before, 'deleting another theme keeps it');
  saveThemeSchedule({ mode: 'rotate', every: 3, unit: 'days', includeBase: true });
  assert.equal(shownId(), before, 'changing the period keeps it too');
  resetAll();
});

test('an admin preview of a theme wins over the schedule, but not in the admin (base) context', () => {
  resetAll();
  setSetting('ui_accent_dark', '#112233');
  const theme = createThemeSet({ name: 'P' });
  updateThemeSetSettings(theme.id, { ui_accent_dark: '#445566' });
  assert.equal(themeSetSetting('ui_accent_dark'), '#112233', 'schedule off: main look');
  runWithThemeSetPreview(getThemeSet(theme.id), () => {
    assert.equal(currentThemeSetPreview()?.id, theme.id);
    assert.equal(themeSetSetting('ui_accent_dark'), '#445566');
    runWithBaseAppearance(() => assert.equal(themeSetSetting('ui_accent_dark'), '#112233'));
  });
  assert.equal(currentThemeSetPreview(), null);
  resetAll();
});

test('seasonal decoration is an appearance setting carried by themes', () => {
  assert.ok(THEME_SET_KEYS.includes('ui_decor'));
  saveUiSettings({ decor: 'snow' });
  invalidateUiCustomizationCache();
  assert.equal(getUiCustomization().decor, 'snow');
  saveUiSettings({ decor: 'drifts, snow,garland,bogus' });
  invalidateUiCustomizationCache();
  assert.equal(getUiCustomization().decor, 'snow,garland', 'any combination, canonical order, unknown and retired (drifts) names dropped');
  saveUiSettings({ decor: '<script>' });
  invalidateUiCustomizationCache();
  assert.equal(getUiCustomization().decor, '', 'unknown values are dropped');
  setSetting('ui_decor', '');
});

test('the app-download QR toggle is carried by themes', () => {
  assert.ok(THEME_SET_KEYS.includes('ui_show_app_download'));
  saveUiSettings({ showAppDownload: true });
  const theme = createThemeSet({ name: 'QR' });
  try {
    assert.equal(theme.settings.ui_show_app_download, '1', 'a new set copies the main value');
    updateThemeSetSettings(theme.id, { ui_show_app_download: '0' });
    const edited = getThemeSet(theme.id);
    assert.equal(edited.settings.ui_show_app_download, '0');
    runWithThemeSetPreview(edited, () => {
      assert.equal(themeSetSetting('ui_show_app_download'), '0', 'the set value wins over the main look');
      runWithBaseAppearance(() => assert.equal(themeSetSetting('ui_show_app_download'), '1', 'the main look is untouched'));
    });
  } finally {
    deleteThemeSet(theme.id);
    resetAll();
  }
});

test('theme file names pass the portable-backup file filter (flat data/ui files)', () => {
  const UI_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
  for (const file of THEME_SET_FILES) {
    assert.ok(UI_FILE_RE.test(themeSetFileName('0a1b2c3d', file)), file);
  }
});
