import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { config } from '../src/config.js';

const uiDir = path.join(config.dataDir, 'ui');

const {
  getUiCustomization,
  getThemeCssVars,
  hasUiThemeConfigured,
  hasUiThemeColorsConfigured,
  hasUiThemeSlidersConfigured,
  hasUiBackgroundSlidersConfigured,
  hasUiPanelSlidersConfigured,
  hasUiThemeTypographyConfigured,
  usesPanelGlass,
  resetUiThemeColors,
  resetUiThemeSliders,
  saveUiSettings,
  saveCoverFallbackSettings,
  coverFallbackToCssVars,
  saveManuscriptSettings,
  resetManuscriptSettings,
  manuscriptToCssVars,
  DEFAULT_MANUSCRIPT_TEXT,
  saveUiTypographySettings,
  resetUiThemeTypography,
  saveUiFontFile,
  saveUiAsset,
  removeUiAsset,
  serveUiAsset,
  invalidateUiCustomizationCache,
  getPublicUiSettingsJson,
  refreshBgThemePaletteFromFile,
  refreshBgThemePaletteForAdmin,
  normalizeHexColor,
  deriveGlassTheme,
  getThemePreviewFromDraft,
  DEFAULT_GLASS_DARK,
  DEFAULT_GLASS_LIGHT,
  LEGACY_SURFACE_DARK,
  LEGACY_SURFACE_LIGHT,
} = await import('../src/services/ui-customization.js');

const { initDb, setSetting, getSetting } = await import('../src/db.js');
initDb();

function resetUiDir() {
  fs.mkdirSync(uiDir, { recursive: true });
  for (const name of fs.readdirSync(uiDir)) {
    fs.unlinkSync(path.join(uiDir, name));
  }
}

before(() => resetUiDir());
after(() => resetUiDir());

function tinyPngBuffer() {
  return sharp({
    create: { width: 64, height: 32, channels: 3, background: { r: 200, g: 120, b: 40 } },
  }).png().toBuffer();
}

test('saveUiAsset stores logo and exposes cache-busted URL', async () => {
  invalidateUiCustomizationCache();
  await saveUiAsset('logo', await tinyPngBuffer());
  const ui = getUiCustomization();
  assert.ok(ui.hasLogo);
  assert.match(ui.logoUrl, /^\/custom\/ui\/logo\?v=\d+&s=main$/);
  assert.ok(fs.existsSync(path.join(uiDir, 'logo.png')));
});

test('serveUiAsset rejects inherited object keys instead of throwing', () => {
  assert.equal(serveUiAsset('__proto__', {}), false);
  assert.equal(serveUiAsset('constructor', {}), false);
});

test('bundled header is on by default with current layout settings', () => {
  invalidateUiCustomizationCache();
  const ui = getUiCustomization();
  assert.equal(ui.hasCustomHeader, false);
  assert.equal(ui.hasHeader, true);
  assert.match(ui.headerUrl, /^\/header\.png\?v=[0-9a-f]+$/);
  assert.equal(ui.headerHeight, 180);
  assert.equal(ui.headerPosition, 'center');
  assert.equal(ui.headerSize, 'cover');
  const vars = getThemeCssVars();
  assert.ok(vars.some((v) => v.startsWith('--ui-header-image:url("/header.png?')));
  assert.ok(vars.some((v) => v === '--ui-header-height:180px'));
  assert.ok(vars.some((v) => v === '--ui-header-position:center'));
  assert.ok(vars.some((v) => v === '--ui-header-size:cover'));
  const pub = getPublicUiSettingsJson();
  assert.equal(pub.hasHeader, true);
  assert.equal(pub.hasCustomHeader, false);
  assert.equal(pub.showHeader, true);
  assert.equal(pub.showLogo, true);
  assert.match(pub.headerUrl, /^\/header\.png\?v=[0-9a-f]+$/);
});

test('showHeader and showLogo can be turned off', () => {
  invalidateUiCustomizationCache();
  saveUiSettings({ showHeader: false, showLogo: false });
  const ui = getUiCustomization();
  assert.equal(ui.showHeader, false);
  assert.equal(ui.showLogo, false);
  assert.equal(ui.hasHeader, false);
  const vars = getThemeCssVars();
  assert.ok(!vars.some((v) => v.startsWith('--ui-header-image:')));
  const pub = getPublicUiSettingsJson();
  assert.equal(pub.hasHeader, false);
  assert.equal(pub.showHeader, false);
  assert.equal(pub.showLogo, false);
  saveUiSettings({ showHeader: true, showLogo: true });
});

test('showAppDownload is on by default and follows the toggle', () => {
  invalidateUiCustomizationCache();
  setSetting('ui_show_app_download', '');
  invalidateUiCustomizationCache();
  assert.equal(getUiCustomization().showAppDownload, true, 'the widget is on by default');
  assert.equal(getPublicUiSettingsJson().showAppDownload, true);

  setSetting('ui_show_app_download', '0');
  invalidateUiCustomizationCache();
  assert.equal(getUiCustomization().showAppDownload, false);
  assert.equal(getPublicUiSettingsJson().showAppDownload, false);

  setSetting('ui_show_app_download', '1');
  invalidateUiCustomizationCache();
  assert.equal(getUiCustomization().showAppDownload, true);
  assert.equal(getPublicUiSettingsJson().showAppDownload, true);

  /* The admin write path round-trips the flag through saveUiSettings. */
  saveUiSettings({ showAppDownload: false });
  assert.equal(getUiCustomization().showAppDownload, false);
  assert.equal(getPublicUiSettingsJson().showAppDownload, false);
  saveUiSettings({ showAppDownload: true });
  assert.equal(getUiCustomization().showAppDownload, true);
  assert.equal(getPublicUiSettingsJson().showAppDownload, true);
});

test('saveUiAsset stores header banner and public UI exposes it', async () => {
  invalidateUiCustomizationCache();
  await saveUiAsset('header', await tinyPngBuffer());
  saveUiSettings({ headerHeight: 280, headerPosition: 'top', headerSize: 'cover' });
  const ui = getUiCustomization();
  assert.ok(ui.hasHeader);
  assert.match(ui.headerUrl, /^\/custom\/ui\/header\?v=\d+&s=main$/);
  assert.equal(ui.headerHeight, 280);
  assert.equal(ui.headerPosition, 'top');
  assert.equal(ui.headerSize, 'cover');
  assert.ok(fs.existsSync(path.join(uiDir, 'header.webp')));
  const vars = getThemeCssVars();
  assert.ok(vars.some((v) => v.startsWith('--ui-header-image:')));
  assert.ok(vars.some((v) => v === '--ui-header-height:280px'));
  assert.ok(vars.some((v) => v === '--ui-header-position:top'));
  assert.ok(vars.some((v) => v === '--ui-header-size:cover'));
  const pub = getPublicUiSettingsJson();
  assert.equal(pub.hasHeader, true);
  assert.equal(pub.headerHeight, 280);
  assert.equal(pub.headerPosition, 'top');
  assert.equal(pub.headerSize, 'cover');
  assert.match(pub.headerUrl, /^\/custom\/ui\/header\?v=\d+&s=main$/);
  removeUiAsset('header');
  saveUiSettings({ headerHeight: 180, headerPosition: 'center', headerSize: 'cover' });
});

test('normalizeHexColor expands short hex and rejects invalid values', () => {
  assert.equal(normalizeHexColor('#abc', '#000000'), '#aabbcc');
  assert.equal(normalizeHexColor('#AABBCC', '#000000'), '#aabbcc');
  assert.equal(normalizeHexColor('nope', '#123456'), '#123456');
});

test('deriveGlassTheme picks light text on dark glass and dark text on light glass', () => {
  const darkGlass = deriveGlassTheme('#141210');
  assert.equal(darkGlass.text, '#ece6dc');
  const lightGlass = deriveGlassTheme('#f7f4ef');
  assert.equal(lightGlass.text, '#2a2218');
});

test('getThemeCssVars applies theme palette without custom background', () => {
  invalidateUiCustomizationCache();
  setSetting('ui_glass_color_dark', '');
  setSetting('ui_glass_color_light', '');
  setSetting('ui_bg_blur', '');
  setSetting('ui_bg_overlay', '');
  setSetting('ui_surface_opacity', '');
  setSetting('ui_surface_blur', '');
  saveUiSettings({ glassColorLight: '#ffcc99' });
  assert.equal(hasUiThemeColorsConfigured(), true);
  const vars = getThemeCssVars();
  assert.ok(vars.some((v) => v.startsWith('--ui-theme-light-surface:#ffcc99')));
  assert.ok(vars.some((v) => v.startsWith('--ui-surface-opacity:88')));
  assert.ok(!vars.some((v) => v.startsWith('--ui-bg-image:')));
});

test('getThemeCssVars injects background vars without custom theme colors', () => {
  invalidateUiCustomizationCache();
  resetUiThemeColors();
  resetUiThemeSliders();
  const uiDir = path.join(config.dataDir, 'ui');
  fs.mkdirSync(uiDir, { recursive: true });
  fs.writeFileSync(path.join(uiDir, 'background.webp'), Buffer.from('RIFF    WEBPVP8 '));
  assert.equal(hasUiThemeColorsConfigured(), false);
  assert.equal(hasUiPanelSlidersConfigured(), false);
  const vars = getThemeCssVars();
  assert.ok(vars.some((v) => v.startsWith('--ui-bg-image:')));
  assert.ok(vars.some((v) => v.startsWith('--ui-theme-dark-bg-overlay-color:')));
  assert.ok(!vars.some((v) => v.startsWith('--ui-theme-dark-text:')));
  assert.ok(vars.some((v) => v.startsWith('--ui-surface-opacity:88')));
  try { fs.unlinkSync(path.join(uiDir, 'background.webp')); } catch { /* ignore */ }
});

test('usesPanelGlass is true when a custom background image exists', () => {
  invalidateUiCustomizationCache();
  resetUiThemeColors();
  resetUiThemeSliders();
  const uiDir = path.join(config.dataDir, 'ui');
  fs.mkdirSync(uiDir, { recursive: true });
  fs.writeFileSync(path.join(uiDir, 'background.webp'), Buffer.from('RIFF    WEBPVP8 '));
  assert.equal(hasUiPanelSlidersConfigured(), false);
  assert.equal(hasUiThemeColorsConfigured(), false);
  assert.equal(usesPanelGlass(), true);
  try { fs.unlinkSync(path.join(uiDir, 'background.webp')); } catch { /* ignore */ }
});

test('background sliders do not enable panel glass vars', () => {
  invalidateUiCustomizationCache();
  resetUiThemeSliders();
  saveUiSettings({ bgBlur: 8, bgOverlay: 20 });
  assert.equal(hasUiBackgroundSlidersConfigured(), true);
  assert.equal(hasUiPanelSlidersConfigured(), false);
  const vars = getThemeCssVars();
  assert.ok(!vars.some((v) => v.startsWith('--ui-surface-opacity:')));
  assert.ok(!vars.some((v) => v.startsWith('--ui-surface-blur:')));
});

test('panel sliders inject surface vars without background image', () => {
  invalidateUiCustomizationCache();
  resetUiThemeSliders();
  saveUiSettings({ surfaceOpacity: 100, surfaceBlur: 6 });
  assert.equal(hasUiPanelSlidersConfigured(), true);
  assert.equal(hasUiBackgroundSlidersConfigured(), false);
  const vars = getThemeCssVars();
  assert.ok(vars.some((v) => v.startsWith('--ui-surface-opacity:100')));
  assert.ok(vars.some((v) => v.startsWith('--ui-surface-blur:6px')));
  assert.ok(!vars.some((v) => v.startsWith('--ui-bg-image:')));
});

test('resetUiThemeColors clears saved palette settings', () => {
  invalidateUiCustomizationCache();
  saveUiSettings({
    glassColorDark: '#222222',
    glassColorLight: '#eeeeee',
    glassTextAutoDark: false,
    glassTextDark: '#ffffff',
  });
  assert.equal(hasUiThemeColorsConfigured(), true);
  resetUiThemeColors();
  assert.equal(hasUiThemeColorsConfigured(), false);
  const ui = getUiCustomization();
  assert.equal(ui.glassColorDark, DEFAULT_GLASS_DARK);
  assert.equal(ui.glassColorLight, DEFAULT_GLASS_LIGHT);
  assert.equal(ui.glassTextAutoDark, true);
});

test('saveUiSettings with legacy colors does not enable custom theme palette', () => {
  invalidateUiCustomizationCache();
  saveUiSettings({ glassColorDark: LEGACY_SURFACE_DARK, glassColorLight: LEGACY_SURFACE_LIGHT });
  assert.equal(hasUiThemeColorsConfigured(), false);
  assert.equal(getThemeCssVars().some((v) => v.startsWith('--ui-theme-dark-surface:')), false);
});

test('resetUiThemeSliders clears saved slider settings', () => {
  invalidateUiCustomizationCache();
  saveUiSettings({ bgBlur: 12, bgOverlay: 55, surfaceOpacity: 72, surfaceBlur: 10 });
  assert.equal(hasUiThemeSlidersConfigured(), true);
  resetUiThemeSliders();
  assert.equal(hasUiThemeSlidersConfigured(), false);
  const ui = getUiCustomization();
  assert.equal(ui.blur, 0);
  assert.equal(ui.overlay, 48);
  assert.equal(ui.bgContrast, 32);
  assert.equal(ui.surfaceOpacity, 88);
  assert.equal(ui.surfaceBlur, 0);
});

test('resetUiThemeSliders and resetUiThemeTypography preserve saved colors', () => {
  invalidateUiCustomizationCache();
  saveUiSettings({
    glassColorDark: '#222222',
    glassColorLight: '#eeeeee',
    accentAutoDark: false,
    accentDark: '#ff0000',
    glassMutedAutoDark: false,
    glassMutedDark: '#aaaaaa',
  });
  saveUiTypographySettings({ fontSize: 16, density: 'compact' });
  saveUiSettings({ surfaceOpacity: 72, bgBlur: 12 });
  assert.equal(hasUiThemeColorsConfigured(), true);

  resetUiThemeTypography();
  assert.equal(hasUiThemeColorsConfigured(), true);
  assert.equal(getSetting('ui_glass_color_dark'), '#222222');
  assert.equal(getSetting('ui_accent_dark'), '#ff0000');
  assert.equal(getSetting('ui_glass_muted_dark'), '#aaaaaa');
  assert.equal(hasUiThemeTypographyConfigured(), false);

  resetUiThemeSliders();
  assert.equal(hasUiThemeColorsConfigured(), true);
  assert.equal(getSetting('ui_glass_color_dark'), '#222222');
  assert.equal(getSetting('ui_accent_dark'), '#ff0000');
  assert.equal(hasUiThemeSlidersConfigured(), false);
});

test('usesPanelGlass keeps default panel opacity when theme colors saved but sliders reset', () => {
  invalidateUiCustomizationCache();
  saveUiSettings({ glassColorDark: '#222222', surfaceOpacity: 72 });
  resetUiThemeSliders();
  assert.equal(hasUiPanelSlidersConfigured(), false);
  assert.equal(hasUiThemeColorsConfigured(), true);
  assert.equal(usesPanelGlass(), true);
  const vars = getThemeCssVars();
  assert.ok(vars.some((v) => v.startsWith('--ui-surface-opacity:88')));
});

test('getThemePreviewFromDraft keeps saved accent when draft only changes typography', () => {
  invalidateUiCustomizationCache();
  saveUiSettings({
    glassColorDark: '#222222',
    accentAutoDark: false,
    accentDark: '#ff0000',
  });
  saveUiTypographySettings({ fontSize: 16 });
  const saved = getUiCustomization();
  const preview = getThemePreviewFromDraft({ fontSize: '14', density: 'normal' });
  assert.ok(preview.vars.some((v) => v.includes('#ff0000') || v.includes('ff0000')));
  assert.equal(preview.attrs.theme, true);
  assert.equal(preview.attrs.typography, true);
  assert.ok(saved.glassAccentDark);
});

test('getThemePreviewFromDraft applies unsaved preset colors and enables theme attrs', () => {
  invalidateUiCustomizationCache();
  resetUiThemeColors();
  assert.equal(hasUiThemeColorsConfigured(), false);
  const preview = getThemePreviewFromDraft({
    glassColorDark: '#1a2744',
    glassColorLight: '#f4efe4',
    accentAutoDark: '1',
    accentAutoLight: '1',
  });
  assert.equal(preview.attrs.theme, true);
  assert.ok(preview.vars.some((v) => v.startsWith('--ui-theme-dark-surface:#1a2744')));
  assert.ok(preview.vars.some((v) => v.startsWith('--ui-theme-light-surface:#f4efe4')));
});

test('getThemePreviewFromDraft prefers draft accent over saved manual accent', () => {
  invalidateUiCustomizationCache();
  saveUiSettings({
    glassColorDark: '#222222',
    accentAutoDark: false,
    accentDark: '#ff0000',
  });
  const preview = getThemePreviewFromDraft({
    glassColorDark: '#222222',
    accentAutoDark: '0',
    accentDark: '#00ff00',
  });
  assert.ok(preview.vars.some((v) => v.includes('#00ff00') || v.includes('00ff00')));
  assert.ok(!preview.vars.some((v) => v.includes('#ff0000') || v.includes('ff0000')));
});

test('getThemePreviewFromDraft uses saved glass colors when dynamic is checked but palette not extracted yet', () => {
  invalidateUiCustomizationCache();
  saveUiSettings({
    glassColorDark: '#334455',
    glassColorLight: '#ccddee',
    dynamicThemeFromBg: false,
  });
  const preview = getThemePreviewFromDraft({
    dynamicThemeFromBg: true,
    glassColorDark: '#334455',
    glassColorLight: '#ccddee',
  });
  assert.ok(preview.vars.some((v) => v.startsWith('--ui-theme-dark-surface:#334455')));
  assert.ok(preview.vars.some((v) => v.startsWith('--ui-theme-light-surface:#ccddee')));
});

test('saveUiSettings persists glass colors and text overrides', () => {
  invalidateUiCustomizationCache();
  saveUiSettings({
    glassColorDark: '#222222',
    glassColorLight: '#eeeeee',
    glassTextAutoDark: false,
    glassTextDark: '#ffffff',
    glassTextAutoLight: true,
    glassMutedAutoDark: false,
    glassMutedDark: '#aaaaaa',
    glassLinkAutoLight: false,
    glassLinkLight: '#336699',
  });
  const ui = getUiCustomization();
  assert.equal(ui.glassColorDark, '#222222');
  assert.equal(ui.glassColorLight, '#eeeeee');
  assert.equal(ui.glassTextDark, '#ffffff');
  assert.equal(ui.glassTextAutoDark, false);
  assert.equal(ui.glassTextAutoLight, true);
  assert.equal(ui.glassMutedDark, '#aaaaaa');
  assert.equal(ui.glassMutedAutoDark, false);
  assert.equal(ui.glassLinkLight, '#336699');
  assert.equal(ui.glassLinkAutoLight, false);
});

test('getUiCustomization uses defaults for glass colors', () => {
  invalidateUiCustomizationCache();
  setSetting('ui_glass_color_dark', '');
  setSetting('ui_glass_color_light', '');
  setSetting('ui_glass_text_dark', '');
  setSetting('ui_glass_text_light', '');
  invalidateUiCustomizationCache();
  const ui = getUiCustomization();
  assert.equal(ui.glassColorDark, DEFAULT_GLASS_DARK);
  assert.equal(ui.glassColorLight, DEFAULT_GLASS_LIGHT);
  assert.equal(ui.glassTextAutoDark, true);
  assert.equal(ui.glassTextAutoLight, true);
});

test('getPublicUiSettingsJson app palette matches the resolved site theme', () => {
  invalidateUiCustomizationCache();
  resetUiThemeColors();
  setSetting('ui_glass_color_dark', '#101010');
  setSetting('ui_accent_dark', '#1122ff');
  setSetting('ui_glass_link_dark', '#22cc66');
  invalidateUiCustomizationCache();
  const ui = getUiCustomization();
  const json = getPublicUiSettingsJson();
  assert.equal(json.appPaletteDark.surface, ui.themePair.dark.surface);
  assert.equal(json.appPaletteDark.accent, '#1122ff');
  assert.equal(json.appPaletteDark.link, '#22cc66');
  assert.equal(json.appPaletteDark.text, ui.themePair.dark.text);
  assert.equal(json.appPaletteDark.bg, ui.themePair.dark.bg);
  /* Additive ink for Android: text on its link-filled buttons. */
  assert.match(json.appPaletteDark.linkOn, /^#[0-9a-f]{6}$/);
  assert.match(json.appPaletteDark.accentText, /^#[0-9a-f]{6}$/);
});

test('getPublicUiSettingsJson returns glass theme fields', () => {
  invalidateUiCustomizationCache();
  saveUiSettings({ glassColorDark: '#101010', glassTextAutoDark: true });
  const json = getPublicUiSettingsJson();
  assert.equal(json.glassColorDark, '#101010');
  assert.equal(typeof json.glassTextDark, 'string');
  assert.equal(json.glassTextAutoDark, true);
});

test('getThemeCssVars injects typography vars when font size or density is customized', () => {
  invalidateUiCustomizationCache();
  saveUiTypographySettings({ fontSize: 16, density: 'compact' });
  assert.equal(hasUiThemeTypographyConfigured(), true);
  const vars = getThemeCssVars();
  assert.ok(vars.some((v) => v.startsWith('--font-size-base:1rem')));
  assert.ok(vars.some((v) => v.startsWith('--ui-font-scale:1.143')));
  assert.ok(vars.some((v) => v.startsWith('--ui-heading-scale:1')));
  assert.ok(vars.some((v) => v.startsWith('--space-md:8px')));
});

test('saveUiTypographySettings clears font size at default', () => {
  invalidateUiCustomizationCache();
  resetUiThemeTypography();
  saveUiTypographySettings({ fontSize: 14 });
  assert.equal(getSetting('ui_font_size'), '');
  assert.equal(hasUiThemeTypographyConfigured(), false);
});

test('legacy ui_font_scale maps to font size on read', () => {
  invalidateUiCustomizationCache();
  resetUiThemeTypography();
  setSetting('ui_font_scale', 'large');
  invalidateUiCustomizationCache();
  assert.equal(getUiCustomization().fontSize, 16);
  assert.equal(hasUiThemeTypographyConfigured(), true);
});

test('saveUiTypographySettings persists font family preset', () => {
  invalidateUiCustomizationCache();
  resetUiThemeTypography();
  saveUiTypographySettings({ fontFamily: 'georgia' });
  assert.equal(getUiCustomization().fontFamily, 'georgia');
  const vars = getThemeCssVars();
  assert.ok(vars.some((v) => v.startsWith('--ui-font-family:') && v.includes('Georgia')));
  assert.ok(vars.some((v) => v.startsWith('--display-font:') && v.includes('Georgia')));
});

test('saveUiTypographySettings custom requires uploaded font', () => {
  invalidateUiCustomizationCache();
  resetUiThemeTypography();
  assert.throws(() => saveUiTypographySettings({ fontFamily: 'custom' }), /errorFontRequired/);
});

test('saveUiFontFile stores font and selects custom preset', async () => {
  invalidateUiCustomizationCache();
  resetUiThemeTypography();
  await saveUiFontFile(Buffer.from('wOF2test-font-data'), 'My Font.woff2');
  const ui = getUiCustomization();
  assert.equal(ui.fontFamily, 'custom');
  assert.equal(ui.hasCustomFont, true);
  assert.ok(ui.customFontUrl);
  assert.equal(ui.customFontName, 'My Font');
});

test('removeUiAsset font clears custom font', async () => {
  invalidateUiCustomizationCache();
  resetUiThemeTypography();
  await saveUiFontFile(Buffer.from('wOF2x'), 'Test.woff2');
  removeUiAsset('font');
  const ui = getUiCustomization();
  assert.equal(ui.hasCustomFont, false);
  assert.equal(ui.fontFamily, 'inter');
});

test('saveUiSettings persists blur, bg contrast and login logo flag', () => {
  invalidateUiCustomizationCache();
  saveUiSettings({ bgBlur: 12, bgOverlay: 55, showLogoOnLogin: false });
  const ui = getUiCustomization();
  assert.equal(ui.blur, 12);
  assert.equal(ui.bgContrast, 55);
  assert.equal(ui.overlay, 25);
  assert.equal(ui.showLogoOnLogin, false);
});

test('manuscript wash is on until the admin turns it off', () => {
  invalidateUiCustomizationCache();
  assert.equal(getUiCustomization().manuscriptWash, true);
  saveUiSettings({ manuscriptWash: false });
  assert.equal(getUiCustomization().manuscriptWash, false);
  saveUiSettings({ manuscriptWash: true });
  assert.equal(getUiCustomization().manuscriptWash, true);
});

test('3D book covers are on until the admin turns them off', () => {
  invalidateUiCustomizationCache();
  assert.equal(getUiCustomization().book3d, true);
  assert.equal(getThemePreviewFromDraft({}).attrs.book3d, true);
  assert.equal(getThemePreviewFromDraft({ book3d: '0' }).attrs.book3d, false);
  saveUiSettings({ book3d: false });
  assert.equal(getUiCustomization().book3d, false);
  assert.equal(getThemePreviewFromDraft({}).attrs.book3d, false);
  saveUiSettings({ book3d: true });
  assert.equal(getUiCustomization().book3d, true);
});

test('manuscript appearance settings clamp, persist and reset', () => {
  invalidateUiCustomizationCache();
  resetManuscriptSettings();
  const defaults = getUiCustomization();
  assert.equal(defaults.manuscriptFont, 'pochaevsk');
  assert.equal(defaults.manuscriptInk, 2);
  assert.equal(defaults.manuscriptSize, 100);
  assert.equal(defaults.manuscriptText, '');
  assert.equal(defaults.hasCustomManuscript, false);

  saveManuscriptSettings({ manuscriptFont: 'nope', manuscriptInk: 999, manuscriptSize: 10, manuscriptText: '  hello  ' });
  let ui = getUiCustomization();
  assert.equal(ui.manuscriptFont, 'pochaevsk');
  assert.equal(ui.manuscriptInk, 20);
  assert.equal(ui.manuscriptSize, 60);
  assert.equal(ui.manuscriptText, 'hello');
  assert.equal(ui.hasCustomManuscript, true);
  const vars = manuscriptToCssVars(ui);
  assert.ok(vars.includes('--magic-ink-strength:20'));
  assert.ok(vars.includes('--magic-manuscript-scale:0.6'));
  assert.ok(vars.some((line) => line.includes('hello')));

  saveManuscriptSettings({ manuscriptFont: 'garamond', manuscriptInk: 2, manuscriptSize: 100, manuscriptText: DEFAULT_MANUSCRIPT_TEXT });
  ui = getUiCustomization();
  assert.equal(ui.manuscriptFont, 'garamond');
  assert.equal(ui.manuscriptInk, 2);
  assert.equal(ui.manuscriptText, '');
  assert.equal(ui.hasCustomManuscript, true);
  assert.ok(!manuscriptToCssVars(ui).some((line) => line.startsWith('--magic-ink-strength:')));

  const preview = getThemePreviewFromDraft({
    manuscriptFont: 'sans',
    manuscriptInk: '8',
    manuscriptSize: '120',
    manuscriptText: 'abc',
    manuscriptWash: '1',
  });
  assert.equal(preview.manuscriptWebfont, 'source-sans-3');
  assert.equal(preview.attrs.manuscript, true);
  assert.ok(preview.vars.includes('--magic-ink-strength:8'));
  assert.ok(preview.vars.some((line) => line.startsWith('--magic-manuscript-scale:1.2')));
  assert.ok(preview.vars.some((line) => line.includes('abc')));

  const previewOff = getThemePreviewFromDraft({ manuscriptWash: '0' });
  assert.equal(previewOff.attrs.manuscript, false);

  resetManuscriptSettings();
  ui = getUiCustomization();
  assert.equal(ui.manuscriptFont, 'pochaevsk');
  assert.equal(ui.manuscriptInk, 2);
  assert.equal(ui.manuscriptSize, 100);
  assert.equal(ui.manuscriptText, '');
  assert.equal(ui.hasCustomManuscript, false);
});

test('cover fallback title settings clamp and round-trip', () => {
  invalidateUiCustomizationCache();
  const before = getUiCustomization();
  try {
    saveCoverFallbackSettings({ coverTitleFont: 'nope', coverTitleSize: 999, coverTitleX: -100, coverTitleY: 3 });
    let ui = getUiCustomization();
    assert.equal(ui.coverTitleFont, 'serif');
    assert.equal(ui.coverTitleSize, 160);
    assert.equal(ui.coverTitleX, -24);
    assert.equal(ui.coverTitleY, 3);
    saveCoverFallbackSettings({ coverTitleFont: 'garamond', coverTitleSize: 130, coverTitleX: 6, coverTitleY: -4, coverTitleColor: '#112233', coverTitleShadow: 40 });
    ui = getUiCustomization();
    const vars = coverFallbackToCssVars(ui);
    assert.equal(ui.coverTitleFont, 'garamond');
    assert.equal(ui.coverTitleColor, '#112233');
    assert.equal(ui.coverTitleShadow, 40);
    assert.equal(ui.hasCustomCoverFallback, true);
    assert.ok(vars.includes("--cover-title-font:'EB Garamond', Georgia, 'Times New Roman', serif"));
    assert.ok(vars.includes('--cover-title-scale:1.3'));
    assert.ok(vars.includes('--cover-title-x:6'));
    assert.ok(vars.includes('--cover-title-y:-4'));
    assert.ok(vars.includes('--cover-title-color:#112233'));
    assert.ok(vars.includes('--cover-title-shadow:40'));
    saveCoverFallbackSettings({ coverTitleShadow: 999 });
    assert.equal(getUiCustomization().coverTitleShadow, 100);
    const preview = getThemePreviewFromDraft({ coverTitleFont: 'sans', coverTitleSize: '80', coverTitleX: '2', coverTitleY: '-2', coverTitleColor: '#abcdef', coverTitleShadow: '0' });
    assert.equal(preview.coverWebfont, 'source-sans-3');
    assert.ok(preview.vars.some((line) => line.startsWith('--cover-title-scale:0.8')));
    assert.ok(preview.vars.some((line) => line === '--cover-title-color:#abcdef'));
    assert.ok(preview.vars.some((line) => line === '--cover-title-shadow:0'));
  } finally {
    saveCoverFallbackSettings({
      coverTitleFont: before.coverTitleFont,
      coverTitleSize: before.coverTitleSize,
      coverTitleX: before.coverTitleX,
      coverTitleY: before.coverTitleY,
      coverTitleColor: before.coverTitleColor,
      coverTitleShadow: before.coverTitleShadow,
    });
  }
});

test('saveUiSettings persists surface opacity', () => {
  invalidateUiCustomizationCache();
  saveUiSettings({ surfaceOpacity: 72 });
  const ui = getUiCustomization();
  assert.equal(ui.surfaceOpacity, 72);
});

test('saveUiSettings persists surface blur', () => {
  invalidateUiCustomizationCache();
  saveUiSettings({ surfaceBlur: 10 });
  const ui = getUiCustomization();
  assert.equal(ui.surfaceBlur, 10);
});

test('saveUiSettings keeps surface opacity at zero', () => {
  saveUiSettings({ surfaceOpacity: 0 });
  const ui = getUiCustomization();
  assert.equal(ui.surfaceOpacity, 0);
});

test('saveUiSettings keeps minimum bg contrast (max overlay tint)', () => {
  saveUiSettings({ bgOverlay: 0 });
  const ui = getUiCustomization();
  assert.equal(ui.bgContrast, 0);
  assert.equal(ui.overlay, 80);
});

test('removeUiAsset deletes custom logo', async () => {
  invalidateUiCustomizationCache();
  await saveUiAsset('logo', await tinyPngBuffer());
  removeUiAsset('logo');
  const ui = getUiCustomization();
  assert.equal(ui.hasLogo, false);
  assert.equal(ui.logoUrl, null);
});

test('getPublicUiSettingsJson returns serializable settings', () => {
  invalidateUiCustomizationCache();
  setSetting('ui_bg_blur', '4');
  invalidateUiCustomizationCache();
  const json = getPublicUiSettingsJson();
  assert.equal(typeof json.bgBlur, 'number');
  assert.equal(json.bgBlur, 4);
});

test('getPublicUiSettingsJson includes resolved chrome tokens', () => {
  invalidateUiCustomizationCache();
  setSetting('ui_radius_preset', 'pill');
  setSetting('ui_shadow_preset', 'subtle');
  setSetting('ui_bg_overlay', '40');
  setSetting('ui_bg_size', 'contain');
  invalidateUiCustomizationCache();
  const json = getPublicUiSettingsJson();
  assert.equal(json.radiusPreset, 'pill');
  assert.equal(json.radius.lg, '22px');
  assert.equal(json.shadowPreset, 'subtle');
  assert.equal(typeof json.shadows.dark.sm, 'string');
  assert.equal(typeof json.shadows.light.sm, 'string');
  assert.equal(json.bgOverlayStrength, 40);
  assert.equal(json.bgSize, 'contain');
});

test('dynamic theme from background applies extracted palette', async () => {
  invalidateUiCustomizationCache();
  resetUiThemeColors();
  resetUiDir();
  fs.mkdirSync(uiDir, { recursive: true });
  const buffer = await sharp({
    create: { width: 96, height: 64, channels: 3, background: { r: 180, g: 60, b: 24 } },
  }).webp().toBuffer();
  fs.writeFileSync(path.join(uiDir, 'background.webp'), buffer);
  const palette = await refreshBgThemePaletteFromFile();
  saveUiSettings({ dynamicThemeFromBg: true });
  assert.equal(hasUiThemeColorsConfigured(), true);
  const ui = getUiCustomization();
  assert.equal(ui.dynamicThemeFromBg, true);
  assert.equal(ui.glassColorDark, palette.darkSurface);
  assert.equal(ui.glassColorLight, palette.lightSurface);
  assert.ok(getThemeCssVars().some((v) => v.startsWith(`--ui-theme-dark-surface:${palette.darkSurface}`)));
});

test('refreshBgThemePaletteForAdmin enables dynamic theme without clearing manual text colors', async () => {
  invalidateUiCustomizationCache();
  resetUiThemeColors();
  resetUiDir();
  fs.mkdirSync(uiDir, { recursive: true });
  fs.writeFileSync(path.join(uiDir, 'background.webp'), await sharp({
    create: { width: 32, height: 32, channels: 3, background: '#445566' },
  }).webp().toBuffer());
  saveUiSettings({
    glassTextAutoDark: false,
    glassTextDark: '#ccddee',
  });
  const palette = await refreshBgThemePaletteForAdmin();
  const ui = getUiCustomization();
  assert.equal(ui.dynamicThemeFromBg, true);
  assert.equal(ui.glassColorDark, palette.darkSurface);
  assert.equal(ui.glassTextDark, '#ccddee');
});

test('dynamic theme preserves manual text color overrides', async () => {
  invalidateUiCustomizationCache();
  resetUiThemeColors();
  resetUiDir();
  fs.mkdirSync(uiDir, { recursive: true });
  fs.writeFileSync(path.join(uiDir, 'background.webp'), await sharp({
    create: { width: 32, height: 32, channels: 3, background: '#224466' },
  }).webp().toBuffer());
  await refreshBgThemePaletteFromFile();
  saveUiSettings({ dynamicThemeFromBg: true });
  saveUiSettings({
    glassTextAutoDark: false,
    glassTextDark: '#aabbcc',
    glassTextAutoLight: false,
    glassTextLight: '#112233',
  });
  const ui = getUiCustomization();
  assert.equal(ui.glassTextDark, '#aabbcc');
  assert.equal(ui.glassTextLight, '#112233');
  assert.equal(ui.glassTextAutoDark, false);
});

test('refresh from background resets manual text colors to auto', async () => {
  invalidateUiCustomizationCache();
  resetUiThemeColors();
  resetUiDir();
  fs.mkdirSync(uiDir, { recursive: true });
  fs.writeFileSync(path.join(uiDir, 'background.webp'), await sharp({
    create: { width: 32, height: 32, channels: 3, background: '#663322' },
  }).webp().toBuffer());
  saveUiSettings({
    dynamicThemeFromBg: true,
    glassTextAutoDark: false,
    glassTextDark: '#ddeeff',
    glassMutedAutoDark: false,
    glassMutedDark: '#aabbcc',
  });
  await refreshBgThemePaletteFromFile({ resetTypography: true });
  const ui = getUiCustomization();
  assert.equal(getSetting('ui_glass_text_dark'), '');
  assert.equal(getSetting('ui_glass_muted_dark'), '');
  assert.equal(ui.glassTextAutoDark, true);
  assert.notEqual(ui.glassTextDark, '#ddeeff');
});

test('background palette refresh without reset keeps manual text overrides', async () => {
  invalidateUiCustomizationCache();
  resetUiThemeColors();
  resetUiDir();
  fs.mkdirSync(uiDir, { recursive: true });
  fs.writeFileSync(path.join(uiDir, 'background.webp'), await sharp({
    create: { width: 32, height: 32, channels: 3, background: '#663322' },
  }).webp().toBuffer());
  saveUiSettings({
    dynamicThemeFromBg: true,
    glassTextAutoDark: false,
    glassTextDark: '#ddeeff',
  });
  await refreshBgThemePaletteFromFile();
  const ui = getUiCustomization();
  assert.equal(ui.glassTextDark, '#ddeeff');
  assert.equal(ui.dynamicThemeFromBg, true);
});

test('resetUiThemeColors clears dynamic palette mode', async () => {
  invalidateUiCustomizationCache();
  resetUiDir();
  fs.mkdirSync(uiDir, { recursive: true });
  fs.writeFileSync(path.join(uiDir, 'background.webp'), await sharp({
    create: { width: 32, height: 32, channels: 3, background: '#224466' },
  }).webp().toBuffer());
  await refreshBgThemePaletteFromFile();
  saveUiSettings({ dynamicThemeFromBg: true });
  resetUiThemeColors();
  assert.equal(hasUiThemeColorsConfigured(), false);
  assert.equal(getSetting('ui_dynamic_theme_from_bg'), '');
});

test('saveUiAsset preserves animated GIF frames and dark banner margins on header upload', async () => {
  invalidateUiCustomizationCache();
  resetUiDir();
  fs.mkdirSync(uiDir, { recursive: true });

  const width = 240;
  const pageHeight = 60;
  const frames = 3;
  const raw = Buffer.alloc(width * pageHeight * frames * 3, 18);
  for (let f = 0; f < frames; f += 1) {
    for (let y = 20; y < 40; y += 1) {
      for (let x = 90 + f * 10; x < 130 + f * 10; x += 1) {
        const idx = ((f * pageHeight + y) * width + x) * 3;
        raw[idx] = 220;
        raw[idx + 1] = 150;
        raw[idx + 2] = 60;
      }
    }
  }
  const gif = await sharp(raw, {
    raw: { width, height: pageHeight * frames, channels: 3, pageHeight },
  }).gif({ loop: 0, delay: [80, 100, 120] }).toBuffer();

  await saveUiAsset('header-dark', gif);
  const savedPath = path.join(uiDir, 'header-dark.webp');
  assert.ok(fs.existsSync(savedPath));

  const outMeta = await sharp(fs.readFileSync(savedPath), { animated: true }).metadata();
  assert.equal(outMeta.format, 'webp');
  assert.equal(outMeta.pages, 3, 'animated frames must be preserved');
  assert.equal(outMeta.width, width, 'dark side margins must not be trimmed');
  assert.equal(outMeta.pageHeight, pageHeight, 'dark top/bottom margins must not be trimmed');
  assert.deepEqual(outMeta.delay, [80, 100, 120]);
});

test('serveUiAsset sniffs GIF Content-Type when raw GIF is copied to header-dark.webp', () => {
  invalidateUiCustomizationCache();
  resetUiDir();
  fs.mkdirSync(uiDir, { recursive: true });
  const fakeGif = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'binary');
  fs.writeFileSync(path.join(uiDir, 'header-dark.webp'), fakeGif);

  let sentType = '';
  let sentFile = '';
  const ok = serveUiAsset('header-dark', {
    type(v) { sentType = v; },
    setHeader() {},
    sendFile(p) { sentFile = p; },
  }, 'main');
  assert.equal(ok, true);
  assert.equal(sentType, 'image/gif');
  assert.equal(sentFile, path.join(uiDir, 'header-dark.webp'));
  resetUiDir();
});
