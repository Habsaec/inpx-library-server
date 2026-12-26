import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from '../config.js';
import { getSetting, setSetting } from '../db.js';
import { getSharp } from './sharp-loader.js';
import {
  themeSetSetting, themeSetAssetPath, themeSetWritePath, uiSetSetting, runWithBaseAppearance, getThemeSet,
  currentThemeEditId, isBaseAppearanceContext, currentThemeSetPreview, resolveThemeSetAt,
  THEME_SET_UPLOAD_ASSETS, MAIN_LOOK_ASSET_ID,
} from './theme-sets.js';

/* Every appearance read goes through the theme layer (src/services/theme-sets.js): the edited theme's
   draft, the admin-previewed / scheduled theme, or the main look in the base-appearance context.
   Every write goes through `uiSetSetting`, which lands in the edited theme's draft or in the plain
   main-look setting — never in the theme the schedule currently shows. */
const uiSetting = themeSetSetting;
import {
  DEFAULT_GLASS_DARK,
  DEFAULT_GLASS_LIGHT,
  LEGACY_SURFACE_DARK,
  LEGACY_SURFACE_LIGHT,
  buildThemePair,
  paletteInk,
  adjustLightTextForGlassOpacity,
  themePairToCssVars,
  deriveGlassTheme,
  normalizeHexColor,
  hexToRgb,
  relativeLuminance,
  isDarkSurface,
  radiusPresetToCssVars,
  customRadiusToCssVars,
  shadowPresetToCssVars,
  radiusTokensForPreset,
  shadowTokensForPreset,
  fontSizeToCssVars,
  backgroundLayoutToCssVars,
  panelBackdropCssVar,
  DEFAULT_FONT_SIZE_PX,
  MIN_FONT_SIZE_PX,
  MAX_FONT_SIZE_PX,
  DEFAULT_HEADING_SCALE,
  MIN_HEADING_SCALE,
  MAX_HEADING_SCALE,
  UI_RADIUS_PRESETS,
  MIN_RADIUS_SCALE,
  MAX_RADIUS_SCALE,
  DEFAULT_RADIUS_SCALE,
  BG_SIZE_PRESETS,
  BG_POSITION_PRESETS,
  densityToCssVars,
  fontFamilyToCssVars,
  resolveFontFamilyStack,
  UI_FONT_FAMILY_PRESETS,
  FONT_FAMILY_WEBFONT,
  DISPLAY_FONT_WEBFONT,
  DISPLAY_FONT_STACK,
  THEME_PRESETS,
  getThemePresetById,
  isBuiltinSurface,
  canonicalSurface,
  paletteContrast,
} from './theme-engine.js';
import { extractThemeFromImageFile } from './bg-theme-extractor.js';

export {
  DEFAULT_GLASS_DARK,
  DEFAULT_GLASS_LIGHT,
  LEGACY_SURFACE_DARK,
  LEGACY_SURFACE_LIGHT,
  deriveGlassTheme,
  normalizeHexColor,
  hexToRgb,
  relativeLuminance,
  isDarkSurface,
  radiusPresetToCssVars,
  customRadiusToCssVars,
  shadowPresetToCssVars,
  fontSizeToCssVars,
  backgroundLayoutToCssVars,
  DEFAULT_FONT_SIZE_PX,
  MIN_FONT_SIZE_PX,
  MAX_FONT_SIZE_PX,
  DEFAULT_HEADING_SCALE,
  MIN_HEADING_SCALE,
  MAX_HEADING_SCALE,
  UI_RADIUS_PRESETS,
  MIN_RADIUS_SCALE,
  MAX_RADIUS_SCALE,
  DEFAULT_RADIUS_SCALE,
  BG_SIZE_PRESETS,
  BG_POSITION_PRESETS,
  densityToCssVars,
  fontFamilyToCssVars,
  resolveFontFamilyStack,
  UI_FONT_FAMILY_PRESETS,
  FONT_FAMILY_WEBFONT,
  DISPLAY_FONT_WEBFONT,
  DISPLAY_FONT_STACK,
  THEME_PRESETS,
  getThemePresetById,
} from './theme-engine.js';

const UI_DIR = path.join(config.dataDir, 'ui');
const BG_OVERLAY_MAX = 80;
/* «Видимость фона» by default: the picture shows at ~40% under the theme tint (the content veil keeps text
   readable). It used to be 5, which hid a freshly uploaded picture almost completely (94% overlay). */
const DEFAULT_BG_CONTRAST = 32;
const BG_OVERLAY_DEFAULT_STRENGTH = BG_OVERLAY_MAX - DEFAULT_BG_CONTRAST;

function bgContrastFromOverlayStrength(strength) {
  return BG_OVERLAY_MAX - strength;
}

function overlayStrengthFromBgContrast(contrast) {
  const value = clampInt(contrast, 0, BG_OVERLAY_MAX, bgContrastFromOverlayStrength(BG_OVERLAY_DEFAULT_STRENGTH));
  return BG_OVERLAY_MAX - value;
}
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_FONT_BYTES = 2 * 1024 * 1024;
const HEADER_ASSETS = ['header', 'header-light', 'header-dark'];
const VALID_ASSETS = new Set(['logo', 'favicon', 'background', ...HEADER_ASSETS, 'cover', 'font']);
const WEBP_ANIMATED_ASSETS = new Set([...HEADER_ASSETS, 'background', 'cover']);
export const DEFAULT_HEADER_HEIGHT = 180;
export const MIN_HEADER_HEIGHT = 80;
export const MAX_HEADER_HEIGHT = 640;
const HEADER_POSITION_PRESETS = ['center', 'top', 'bottom'];
const HEADER_SIZE_PRESETS = ['cover', 'contain'];
export const DEFAULT_HEADER_SIZE = 'cover';
const CUSTOM_FONT_BASENAME = 'custom-font';

const FONT_EXTENSIONS = {
  '.woff2': { mime: 'font/woff2', format: 'woff2' },
  '.woff': { mime: 'font/woff', format: 'woff' },
  '.ttf': { mime: 'font/ttf', format: 'truetype' },
  '.otf': { mime: 'font/otf', format: 'opentype' },
};

const SERVE_MAP = {
  logo: { file: 'logo.png', type: 'image/png' },
  favicon: { file: 'favicon-32.png', type: 'image/png' },
  'favicon-192': { file: 'favicon-192.png', type: 'image/png' },
  background: { file: 'background.webp', type: 'image/webp' },
  ...Object.fromEntries(HEADER_ASSETS.map((asset) => [asset, {
    file: THEME_SET_UPLOAD_ASSETS[asset], type: 'image/webp',
  }])),
  cover: { file: 'cover.webp', type: 'image/webp' },
};

/** Title face on the placeholder cover. Keys are stored in settings. */
export const COVER_TITLE_FONTS = {
  serif: { stack: "'Source Serif 4', Georgia, 'Times New Roman', serif", webfont: 'source-serif-4' },
  garamond: { stack: "'EB Garamond', Georgia, 'Times New Roman', serif", webfont: 'eb-garamond' },
  literata: { stack: "'Literata', Georgia, serif", webfont: 'literata' },
  spectral: { stack: "'Spectral', Georgia, serif", webfont: 'spectral' },
  merriweather: { stack: "'Merriweather', Georgia, serif", webfont: 'merriweather' },
  ptSerif: { stack: "'PT Serif', Georgia, serif", webfont: 'pt-serif' },
  notoSerif: { stack: "'Noto Serif', Georgia, serif", webfont: 'noto-serif' },
  sans: { stack: "'Source Sans 3', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif", webfont: 'source-sans-3' },
  pochaevsk: { stack: "'Pochaevsk', 'Source Serif 4', serif", webfont: '' },
};
export const DEFAULT_COVER_TITLE_FONT = 'serif';
export const DEFAULT_COVER_TITLE_SIZE = 100;
export const MIN_COVER_TITLE_SIZE = 60;
export const MAX_COVER_TITLE_SIZE = 160;
export const MIN_COVER_TITLE_OFFSET = -24;
export const MAX_COVER_TITLE_OFFSET = 24;
export const DEFAULT_COVER_TITLE_COLOR = '#f6f1e6';
/** Dark ink used when the placeholder plate is light. */
export const COVER_TITLE_COLOR_ON_LIGHT = '#2a2014';
const COVER_TITLE_LUMINANCE_SPLIT = 0.45;
/** Where `.cover-fallback-copy` sits: inset 21% 11% 30% 19%. */
const COVER_TITLE_SAMPLE_BOX = { x0: 0.19, x1: 0.89, y0: 0.21, y1: 0.70 };
export const DEFAULT_COVER_TITLE_SHADOW = 0;
export const DEFAULT_MANUSCRIPT_FONT = 'pochaevsk';
export const DEFAULT_MANUSCRIPT_INK = 2;
export const MIN_MANUSCRIPT_INK = 1;
export const MAX_MANUSCRIPT_INK = 20;
export const DEFAULT_MANUSCRIPT_SIZE = 100;
export const MIN_MANUSCRIPT_SIZE = 60;
export const MAX_MANUSCRIPT_SIZE = 160;
export const MAX_MANUSCRIPT_TEXT = 4000;
/** Opening of the Tale of Igor's Campaign — the factory wash text. */
export const DEFAULT_MANUSCRIPT_TEXT = 'Не лѣпо ли ны бяшетъ, братіе, начати старыми словесы трудныхъ повѣстій о пълку Игоревѣ, Игоря Святъславлича? Начати же ся тъй пѣсни по былинамъ сего времени, а не по замышленію Бояню. Боянъ бо вѣщій, аще кому хотяше пѣснь творити, то растѣкашется мыслію по древу, сѣрымъ вълкомъ по земли, шизымъ орломъ подъ облакы. О Руская землѣ, уже за шеломянемъ еси! Длъго ночь мркнетъ. Заря свѣтъ запала, мгла поля покрыла. Щекотъ славій успе, говоръ галичь убуди. Русичи великая поля чрьлеными щиты прегородиша, ищучи себѣ чести, а князю славы. Съ заранія въ пятъкъ потопташа поганыя плъкы половецкыя. На рѣцѣ на Каялѣ тьма свѣтъ покрыла. Яръ туре Всеволодѣ! Стоиши на борони, прыщеши на вои стрѣлами, гремлеши о шеломы мечи харалужными. Не лѣпо ли ны бяшетъ, братіе, начати старыми словесы трудныхъ повѣстій о пълку Игоревѣ.';

const bundledCoverVersions = new Map();

/** Immutable public URL for a bundled asset; `?v=` is the content hash. */
export function bundledAssetUrl(file) {
  let version = bundledCoverVersions.get(file);
  if (!version) {
    try {
      const buf = fs.readFileSync(path.join(config.publicDir, file));
      version = crypto.createHash('md5').update(buf).digest('hex').slice(0, 8);
    } catch {
      version = '0';
    }
    bundledCoverVersions.set(file, version);
  }
  return `/${file}?v=${version}`;
}

/** Content hash so a replaced file with the same name is not stuck behind immutable cache. */
export function bundledCoverUrl(theme) {
  return bundledAssetUrl(theme === 'light' ? 'book-fallback-light.png' : 'book-fallback.png');
}

export function bundledHeaderUrl() {
  return bundledAssetUrl('header.png');
}

let _bundledHeaderSrcset = null;

/** Responsive WebP candidate list for the bundled banner (mobile downloads the 800px copy). */
export function bundledHeaderSrcset() {
  if (_bundledHeaderSrcset === null) {
    _bundledHeaderSrcset = [['header-800.webp', 800], ['header-1600.webp', 1600], ['header.webp', 2400]]
      .filter(([file]) => fs.existsSync(path.join(config.publicDir, file)))
      .map(([file, width]) => `${bundledAssetUrl(file)} ${width}w`)
      .join(', ');
  }
  return _bundledHeaderSrcset;
}

/* Default logo / favicons / manifest are served by express.static with `immutable, max-age=1y`, so their
   URLs must name the exact bytes: without `?v=` a replaced file sticks in clients for a year. Custom
   uploads already get an mtime URL (fileMtimeUrl). */
export function bundledLogoUrl() {
  return bundledAssetUrl('logo.png');
}

export function bundledFaviconUrl() {
  return bundledAssetUrl('favicon.png');
}

export function bundledFaviconAppleUrl() {
  return bundledAssetUrl('favicon-192.png');
}

export function bundledManifestUrl() {
  return bundledAssetUrl('manifest.webmanifest');
}

export const MIN_COVER_TITLE_SHADOW = 0;
export const MAX_COVER_TITLE_SHADOW = 100;

/** Cream on a dark plate, dark ink on a light one. */
export function pickCoverTitleColor(luminance) {
  const lum = Number(luminance);
  if (!Number.isFinite(lum)) return DEFAULT_COVER_TITLE_COLOR;
  return lum >= COVER_TITLE_LUMINANCE_SPLIT ? COVER_TITLE_COLOR_ON_LIGHT : DEFAULT_COVER_TITLE_COLOR;
}

/** Average the title plate and pick a readable ink color. */
export async function coverTitleColorFromImageBuffer(buffer) {
  const sharp = await getSharp();
  if (!sharp || !buffer?.length) return DEFAULT_COVER_TITLE_COLOR;
  const width = 40;
  const height = 60;
  const { data, info } = await sharp(buffer, { failOn: 'error' })
    .rotate()
    .resize(width, height, { fit: 'fill' })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const x0 = Math.floor(width * COVER_TITLE_SAMPLE_BOX.x0);
  const x1 = Math.min(width, Math.ceil(width * COVER_TITLE_SAMPLE_BOX.x1));
  const y0 = Math.floor(height * COVER_TITLE_SAMPLE_BOX.y0);
  const y1 = Math.min(height, Math.ceil(height * COVER_TITLE_SAMPLE_BOX.y1));
  let sum = 0;
  let count = 0;
  const channels = info.channels || 3;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const i = (y * width + x) * channels;
      sum += relativeLuminance(data[i], data[i + 1], data[i + 2]);
      count += 1;
    }
  }
  return pickCoverTitleColor(count ? sum / count : 0);
}

function readCoverTitleFont() {
  const raw = uiSetting('ui_cover_title_font');
  return COVER_TITLE_FONTS[raw] ? raw : DEFAULT_COVER_TITLE_FONT;
}

function readCoverTitleSize() {
  const raw = uiSetting('ui_cover_title_size');
  if (raw === '') return DEFAULT_COVER_TITLE_SIZE;
  return clampInt(raw, MIN_COVER_TITLE_SIZE, MAX_COVER_TITLE_SIZE, DEFAULT_COVER_TITLE_SIZE);
}

function readCoverTitleOffset(key) {
  const raw = uiSetting(key);
  if (raw === '') return 0;
  return clampInt(raw, MIN_COVER_TITLE_OFFSET, MAX_COVER_TITLE_OFFSET, 0);
}

function readCoverTitleColor() {
  const raw = uiSetting('ui_cover_title_color');
  if (raw === '') return DEFAULT_COVER_TITLE_COLOR;
  return normalizeHexColor(raw, DEFAULT_COVER_TITLE_COLOR);
}

function readCoverTitleShadow() {
  const raw = uiSetting('ui_cover_title_shadow');
  if (raw === '') return DEFAULT_COVER_TITLE_SHADOW;
  return clampInt(raw, MIN_COVER_TITLE_SHADOW, MAX_COVER_TITLE_SHADOW, DEFAULT_COVER_TITLE_SHADOW);
}

function hasCoverTitleSettingsConfigured() {
  return [
    'ui_cover_title_font',
    'ui_cover_title_size',
    'ui_cover_title_x',
    'ui_cover_title_y',
    'ui_cover_title_color',
    'ui_cover_title_shadow',
  ].some((key) => uiSetting(key) !== '');
}

function readManuscriptFont() {
  const raw = uiSetting('ui_manuscript_font');
  return COVER_TITLE_FONTS[raw] ? raw : DEFAULT_MANUSCRIPT_FONT;
}

function readManuscriptInk() {
  return clampInt(uiSetting('ui_manuscript_ink'), MIN_MANUSCRIPT_INK, MAX_MANUSCRIPT_INK, DEFAULT_MANUSCRIPT_INK);
}

function readManuscriptSize() {
  return clampInt(uiSetting('ui_manuscript_size'), MIN_MANUSCRIPT_SIZE, MAX_MANUSCRIPT_SIZE, DEFAULT_MANUSCRIPT_SIZE);
}

function normalizeManuscriptText(raw) {
  const text = String(raw || '')
    .replace(/\r\n/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_MANUSCRIPT_TEXT);
  return text || DEFAULT_MANUSCRIPT_TEXT;
}

function readManuscriptText() {
  const raw = uiSetting('ui_manuscript_text');
  if (!raw) return '';
  const text = normalizeManuscriptText(raw);
  return text === DEFAULT_MANUSCRIPT_TEXT ? '' : text;
}

function cssQuotedString(value) {
  return `"${String(value)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, ' ')
    .replace(/\r/g, '')
    .replace(/[\u0000-\u001f]/g, '')}"`;
}

function hasManuscriptSettingsConfigured() {
  return [
    'ui_manuscript_font',
    'ui_manuscript_ink',
    'ui_manuscript_size',
    'ui_manuscript_text',
  ].some((key) => uiSetting(key) !== '');
}

/** CSS variables for the background wash. Always emitted so defaults stay explicit. */
export function manuscriptToCssVars(ui) {
  const font = COVER_TITLE_FONTS[ui.manuscriptFont] || COVER_TITLE_FONTS[DEFAULT_MANUSCRIPT_FONT];
  const size = clampInt(ui.manuscriptSize, MIN_MANUSCRIPT_SIZE, MAX_MANUSCRIPT_SIZE, DEFAULT_MANUSCRIPT_SIZE);
  const ink = clampInt(ui.manuscriptInk, MIN_MANUSCRIPT_INK, MAX_MANUSCRIPT_INK, DEFAULT_MANUSCRIPT_INK);
  const text = normalizeManuscriptText(ui.manuscriptText);
  const vars = [
    `--magic-manuscript-font:${font.stack}`,
    `--magic-manuscript-scale:${size / 100}`,
    `--magic-manuscript:${cssQuotedString(text)}`,
  ];
  if (ink !== DEFAULT_MANUSCRIPT_INK) vars.unshift(`--magic-ink-strength:${ink}`);
  return vars;
}

/** CSS variables for the placeholder cover. Always emitted so the defaults stay explicit. */
export function coverFallbackToCssVars(ui) {
  const font = COVER_TITLE_FONTS[ui.coverTitleFont] || COVER_TITLE_FONTS[DEFAULT_COVER_TITLE_FONT];
  const size = clampInt(ui.coverTitleSize, MIN_COVER_TITLE_SIZE, MAX_COVER_TITLE_SIZE, DEFAULT_COVER_TITLE_SIZE);
  const x = clampInt(ui.coverTitleX, MIN_COVER_TITLE_OFFSET, MAX_COVER_TITLE_OFFSET, 0);
  const y = clampInt(ui.coverTitleY, MIN_COVER_TITLE_OFFSET, MAX_COVER_TITLE_OFFSET, 0);
  const color = normalizeHexColor(ui.coverTitleColor, DEFAULT_COVER_TITLE_COLOR);
  const shadow = clampInt(ui.coverTitleShadow, MIN_COVER_TITLE_SHADOW, MAX_COVER_TITLE_SHADOW, DEFAULT_COVER_TITLE_SHADOW);
  const colorSet = ui.coverTitleColorSet === true || (ui.coverTitleColorSet !== false && color !== DEFAULT_COVER_TITLE_COLOR);
  const useThemeInk = !ui.coverFallbackUrl && !colorSet;
  const darkColor = useThemeInk ? DEFAULT_COVER_TITLE_COLOR : color;
  const lightColor = useThemeInk ? COVER_TITLE_COLOR_ON_LIGHT : color;
  const fallbackDark = ui.coverFallbackUrl || bundledCoverUrl('dark');
  const fallbackLight = ui.coverFallbackUrl || bundledCoverUrl('light');
  return [
    `--cover-title-font:${font.stack}`,
    `--cover-title-scale:${size / 100}`,
    `--cover-title-x:${x}`,
    `--cover-title-y:${y}`,
    `--cover-title-color:${darkColor}`,
    `--cover-title-color-light:${lightColor}`,
    `--cover-title-shadow:${shadow}`,
    `--cover-fallback-img-dark:url("${fallbackDark}")`,
    `--cover-fallback-img-light:url("${fallbackLight}")`,
  ];
}

function ensureUiDir() {
  fs.mkdirSync(UI_DIR, { recursive: true });
}

function clampInt(value, min, max, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const raw = Array.isArray(value) ? value[value.length - 1] : value;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

/* getUiCustomization() runs several times per page; stat-ing 7 asset files each time was
   ~17% of page CPU. Writers call invalidateUiCustomizationCache(); the short TTL covers
   files replaced by hand (or by another cluster worker). */
const UI_FILE_URL_TTL_MS = 10_000;
const UI_CUSTOMIZATION_CACHE_TTL_MS = UI_FILE_URL_TTL_MS;
const UI_CUSTOMIZATION_CACHE_MAX = 32;
const _uiFileUrlCache = new Map(); // fileName -> { url, at }
const _uiCustomizationCache = new Map(); // contextKey -> { value, at }
const _themeCssVarsCache = new Map(); // contextKey -> { value, at }
/** `?s=` value of a main-look file URL (a theme id is 8 hex chars, so they never collide). */
let _uiDirReady = false;

function uiCustomizationCacheKey() {
  if (currentThemeEditId() || isBaseAppearanceContext()) return null;
  const preview = currentThemeSetPreview();
  if (preview) return `preview:${preview.id}:${preview.updatedAt || ''}`;
  const active = resolveThemeSetAt(new Date());
  return active ? `set:${active.id}:${active.updatedAt || ''}` : 'main';
}

function setBoundedUiCache(map, key, value, now) {
  if (map.size >= UI_CUSTOMIZATION_CACHE_MAX && !map.has(key)) {
    const firstKey = map.keys().next().value;
    if (firstKey !== undefined) map.delete(firstKey);
  }
  map.set(key, { value, at: now });
}

function fileMtimeUrl(basePath, fileName) {
  const now = Date.now();
  /* Every URL names the exact bytes: a theme set's file gets `&s=<set id>`, the main look's `&s=main`.
     Without the marker a main-look URL (admin appearance page, base context) was answered with the
     scheduled / previewed set's picture, so a newly uploaded main background never showed up there. */
  const { full, setId } = themeSetAssetPath(fileName);
  const cacheKey = `${setId}:${fileName}`;
  const cached = _uiFileUrlCache.get(cacheKey);
  if (cached && now - cached.at < UI_FILE_URL_TTL_MS) return cached.url;
  let url = null;
  try {
    if (full) {
      const st = fs.statSync(full);
      url = `${basePath}?v=${Math.trunc(st.mtimeMs)}&s=${setId || MAIN_LOOK_ASSET_ID}`;
    }
  } catch {
    url = null;
  }
  _uiFileUrlCache.set(cacheKey, { url, at: now });
  return url;
}

function sanitizeFontFamilyName(name) {
  return String(name || '')
    .replace(/\.[^.]+$/, '')
    .replace(/["\\]/g, '')
    .replace(/[^\w\s\-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64) || 'Custom Font';
}

function detectFontExtension(buffer, originalName = '') {
  const ext = path.extname(String(originalName || '')).toLowerCase();
  if (FONT_EXTENSIONS[ext]) return ext;
  if (buffer.length >= 4) {
    const sig = buffer.subarray(0, 4).toString('ascii');
    if (sig === 'wOF2') return '.woff2';
    if (sig === 'wOFF') return '.woff';
    if (sig === 'OTTO') return '.otf';
    if (sig === 'true' || sig === 'typ1') return '.ttf';
    if (buffer.readUInt32BE(0) === 0x00010000) return '.ttf';
  }
  return '';
}

function readCustomFontExt() {
  const ext = uiSetting('ui_custom_font_ext');
  return FONT_EXTENSIONS[ext] ? ext : '';
}

function customFontFileName(ext = readCustomFontExt()) {
  return ext ? `${CUSTOM_FONT_BASENAME}${ext}` : '';
}

function removeCustomFontFiles() {
  for (const ext of Object.keys(FONT_EXTENSIONS)) {
    try {
      fs.unlinkSync(themeSetWritePath(`${CUSTOM_FONT_BASENAME}${ext}`).full);
    } catch {
      /* ignore missing */
    }
  }
}

function readFontFamilySetting() {
  const raw = uiSetting('ui_font_family');
  return UI_FONT_FAMILY_PRESETS.includes(raw) ? raw : (raw === '' ? 'inter' : 'inter');
}

function legacyFontSizeFromScale() {
  const legacy = uiSetting('ui_font_scale');
  if (legacy === 'small') return 13;
  if (legacy === 'large') return 16;
  return DEFAULT_FONT_SIZE_PX;
}

function readFontSizeSetting() {
  const raw = uiSetting('ui_font_size');
  if (raw !== '') return clampInt(raw, MIN_FONT_SIZE_PX, MAX_FONT_SIZE_PX, DEFAULT_FONT_SIZE_PX);
  return legacyFontSizeFromScale();
}

function isFontSizeCustomized() {
  if (uiSetting('ui_font_size') !== '') return true;
  const legacy = uiSetting('ui_font_scale');
  return legacy === 'small' || legacy === 'large';
}

function readHeadingScale() {
  const raw = uiSetting('ui_heading_scale');
  if (raw === '') return DEFAULT_HEADING_SCALE;
  return clampInt(raw, MIN_HEADING_SCALE, MAX_HEADING_SCALE, DEFAULT_HEADING_SCALE);
}

function isHeadingScaleCustomized() {
  const raw = uiSetting('ui_heading_scale');
  return raw !== '' && clampInt(raw, MIN_HEADING_SCALE, MAX_HEADING_SCALE, DEFAULT_HEADING_SCALE) !== DEFAULT_HEADING_SCALE;
}

function readRadiusPreset() {
  const raw = uiSetting('ui_radius_preset');
  return UI_RADIUS_PRESETS.includes(raw) ? raw : 'rounded';
}

function readRadiusScale() {
  const raw = uiSetting('ui_radius_scale');
  if (raw === '') return DEFAULT_RADIUS_SCALE;
  return clampInt(raw, MIN_RADIUS_SCALE, MAX_RADIUS_SCALE, DEFAULT_RADIUS_SCALE);
}

function readBgSize() {
  const raw = uiSetting('ui_bg_size');
  return BG_SIZE_PRESETS.includes(raw) ? raw : 'cover';
}

function readBgPosition() {
  const raw = uiSetting('ui_bg_position');
  return BG_POSITION_PRESETS.includes(raw) ? raw : 'center';
}

function readHeaderHeight() {
  const raw = uiSetting('ui_header_height');
  if (raw === '') return DEFAULT_HEADER_HEIGHT;
  return clampInt(raw, MIN_HEADER_HEIGHT, MAX_HEADER_HEIGHT, DEFAULT_HEADER_HEIGHT);
}

function readHeaderPosition() {
  const raw = uiSetting('ui_header_position');
  return HEADER_POSITION_PRESETS.includes(raw) ? raw : 'center';
}

function readHeaderSize() {
  const raw = uiSetting('ui_header_size');
  return HEADER_SIZE_PRESETS.includes(raw) ? raw : DEFAULT_HEADER_SIZE;
}

function headerLayoutToCssVars(height, position, size) {
  const h = clampInt(height, MIN_HEADER_HEIGHT, MAX_HEADER_HEIGHT, DEFAULT_HEADER_HEIGHT);
  const pos = HEADER_POSITION_PRESETS.includes(position) ? position : 'center';
  const sz = HEADER_SIZE_PRESETS.includes(size) ? size : DEFAULT_HEADER_SIZE;
  return [
    `--ui-header-height:${h}px`,
    `--ui-header-position:${pos}`,
    `--ui-header-size:${sz}`,
  ];
}

function hasCustomFontFile() {
  const fileName = customFontFileName();
  if (!fileName) return false;
  return Boolean(fileMtimeUrl('/custom/ui/font', fileName));
}

/** Совместимость: раньше был in-process кэш, теперь читаем файлы с диска каждый раз. */
/**
 * Seasonal decoration: any combination of these effects, stored as a comma list in canonical order
 * ('' = none; old single values 'snow' / 'leaves' are valid lists; the retired 'drifts' is dropped).
 * Part of theme sets (THEME_SET_KEYS).
 */
export const UI_DECOR_PRESETS = ['snow', 'leaves', 'garland'];
function normalizeDecor(raw) {
  const values = new Set(String(raw || '').split(/[\s,]+/).map((v) => v.trim()).filter(Boolean));
  return UI_DECOR_PRESETS.filter((v) => values.has(v)).join(',');
}

/** Decoration list from the admin checkboxes (form / live preview draft fields decorSnow …). */
function decorFromFlags(flags) {
  return normalizeDecor(UI_DECOR_PRESETS.filter((v) => {
    const raw = flags[`decor${v[0].toUpperCase()}${v.slice(1)}`];
    return raw === true || raw === '1' || raw === 1;
  }).join(','));
}
export { decorFromFlags };

export function invalidateUiCustomizationCache() {
  _uiFileUrlCache.clear();
  _uiCustomizationCache.clear();
  _themeCssVarsCache.clear();
}

function readSurfaceOpacity() {
  const unifiedRaw = uiSetting('ui_surface_opacity');
  if (unifiedRaw !== '') return clampInt(unifiedRaw, 0, 100, 88);
  for (const key of ['ui_panel_opacity', 'ui_topbar_opacity', 'ui_sidebar_opacity']) {
    const raw = uiSetting(key);
    if (raw !== '') return clampInt(raw, 0, 100, 88);
  }
  return 88;
}

function resolveThemeSurface(mode, glassColorFromForm) {
  const isDark = mode === 'dark';
  const fallback = isDark ? LEGACY_SURFACE_DARK : LEGACY_SURFACE_LIGHT;
  if (hasUiDynamicThemeFromBg() && hasExtractedBgPalette()) {
    const key = isDark ? 'ui_bg_palette_dark' : 'ui_bg_palette_light';
    return normalizeHexColor(uiSetting(key), fallback);
  }
  if (glassColorFromForm !== undefined && glassColorFromForm !== '') {
    return normalizeHexColor(glassColorFromForm, fallback);
  }
  const raw = uiSetting(isDark ? 'ui_glass_color_dark' : 'ui_glass_color_light');
  return normalizeHexColor(raw || fallback, fallback);
}

function clearManualGlassSurfaceColors() {
  uiSetSetting('ui_glass_color_dark', '');
  uiSetSetting('ui_glass_color_light', '');
}

function clearExtractedBgPalette() {
  uiSetSetting('ui_bg_palette_dark', '');
  uiSetSetting('ui_bg_palette_light', '');
}

export function hasUiDynamicThemeFromBg() {
  return uiSetting('ui_dynamic_theme_from_bg') === '1';
}

export function hasExtractedBgPalette() {
  return uiSetting('ui_bg_palette_dark') !== '' && uiSetting('ui_bg_palette_light') !== '';
}

function clearManualGlassTypographyColors() {
  uiSetSetting('ui_glass_text_dark', '');
  uiSetSetting('ui_glass_text_light', '');
  uiSetSetting('ui_glass_muted_dark', '');
  uiSetSetting('ui_glass_muted_light', '');
  uiSetSetting('ui_glass_link_dark', '');
  uiSetSetting('ui_glass_link_light', '');
}

/** Surfaces sampled from a background file (a theme set's own picture): { dark, light } or null. */
export async function bgPaletteFromFile(filePath) {
  const palette = await extractThemeFromImageFile(filePath);
  return palette ? { dark: palette.darkSurface, light: palette.lightSurface } : null;
}

export async function refreshBgThemePaletteFromFile({ resetTypography = false } = {}) {
  ensureUiDir();
  const { full: filePath } = themeSetAssetPath('background.webp');
  if (!filePath || !fs.existsSync(filePath)) throw new Error('admin.ui.errorNoBackground');
  const palette = await extractThemeFromImageFile(filePath);
  if (!palette) throw new Error('admin.ui.errorSharpUnavailable');
  uiSetSetting('ui_bg_palette_dark', palette.darkSurface);
  uiSetSetting('ui_bg_palette_light', palette.lightSurface);
  if (resetTypography) clearManualGlassTypographyColors();
  invalidateUiCustomizationCache();
  return palette;
}

/** Re-sample palette from background file and enable dynamic theme (admin action). */
export async function refreshBgThemePaletteForAdmin() {
  if (!hasUiBackgroundImage()) throw new Error('admin.ui.errorNoBackground');
  uiSetSetting('ui_dynamic_theme_from_bg', '1');
  return refreshBgThemePaletteFromFile();
}

/** Saved appearance theme settings (independent of custom background image). */
export function hasUiThemeConfigured() {
  return hasUiThemeColorsConfigured() || hasUiThemeSlidersConfigured();
}

export function hasUiThemeColorsConfigured() {
  if (hasUiDynamicThemeFromBg() && hasExtractedBgPalette()) return true;
  const textDark = uiSetting('ui_glass_text_dark');
  const textLight = uiSetting('ui_glass_text_light');
  if (textDark !== '' || textLight !== '') return true;
  const mutedDark = uiSetting('ui_glass_muted_dark');
  const mutedLight = uiSetting('ui_glass_muted_light');
  if (mutedDark !== '' || mutedLight !== '') return true;
  const linkDark = uiSetting('ui_glass_link_dark');
  const linkLight = uiSetting('ui_glass_link_light');
  if (linkDark !== '' || linkLight !== '') return true;
  const accentDark = uiSetting('ui_accent_dark');
  const accentLight = uiSetting('ui_accent_light');
  if (accentDark !== '' || accentLight !== '') return true;
  const overlayDark = uiSetting('ui_bg_overlay_color_dark');
  const overlayLight = uiSetting('ui_bg_overlay_color_light');
  if (overlayDark !== '' || overlayLight !== '') return true;
  return hasCustomThemeSurface();
}

/** A non-built-in panel/surface color (manual or extracted from the background). */
export function hasCustomThemeSurface() {
  if (hasUiDynamicThemeFromBg() && hasExtractedBgPalette()) return true;
  const dark = uiSetting('ui_glass_color_dark');
  const light = uiSetting('ui_glass_color_light');
  if (dark !== '' && !isBuiltinSurface(dark, 'dark')) return true;
  if (light !== '' && !isBuiltinSurface(light, 'light')) return true;
  return false;
}

/**
 * Which preset the saved colors match: preset id, `'custom'` for hand-tuned colors,
 * `null` while the palette follows the background image.
 */
export function detectActiveThemePreset() {
  if (hasUiDynamicThemeFromBg() && hasExtractedBgPalette()) return null;
  const roleKeys = ['ui_glass_text_dark', 'ui_glass_text_light', 'ui_glass_muted_dark', 'ui_glass_muted_light', 'ui_glass_link_dark', 'ui_glass_link_light'];
  if (roleKeys.some((key) => uiSetting(key) !== '')) return 'custom';
  const surface = (mode) => canonicalSurface(
    uiSetting(mode === 'dark' ? 'ui_glass_color_dark' : 'ui_glass_color_light') || (mode === 'dark' ? LEGACY_SURFACE_DARK : LEGACY_SURFACE_LIGHT),
    mode,
    mode === 'dark' ? LEGACY_SURFACE_DARK : LEGACY_SURFACE_LIGHT,
  );
  const accent = (mode) => normalizeHexColor(uiSetting(mode === 'dark' ? 'ui_accent_dark' : 'ui_accent_light'), '');
  const match = THEME_PRESETS.find((preset) => ['dark', 'light'].every((mode) => (
    canonicalSurface(preset[mode].surface, mode, '') === surface(mode)
    && normalizeHexColor(preset[mode].accent, '') === accent(mode)
  )));
  return match ? match.id : 'custom';
}

const UI_BACKGROUND_SLIDER_KEYS = ['ui_bg_blur', 'ui_bg_overlay', 'ui_bg_size', 'ui_bg_position'];
const UI_PANEL_SLIDER_KEYS = [
  'ui_surface_opacity',
  'ui_surface_blur',
  'ui_panel_opacity',
  'ui_topbar_opacity',
  'ui_sidebar_opacity',
];

export function hasUiBackgroundSlidersConfigured() {
  return UI_BACKGROUND_SLIDER_KEYS.some((key) => uiSetting(key) !== '');
}

/* Saving the appearance form used to store the defaults (88 / 0) too, which switched glass panels on
   for good; a stored default does not count as configured. */
const UI_PANEL_SLIDER_DEFAULTS = { ui_surface_opacity: 88, ui_surface_blur: 0 };

export function hasUiPanelSlidersConfigured() {
  return UI_PANEL_SLIDER_KEYS.some((key) => {
    const raw = uiSetting(key);
    if (raw === '') return false;
    return !(key in UI_PANEL_SLIDER_DEFAULTS) || Number(raw) !== UI_PANEL_SLIDER_DEFAULTS[key];
  });
}

export function hasUiThemeSlidersConfigured() {
  return hasUiBackgroundSlidersConfigured() || hasUiPanelSlidersConfigured();
}

/** Panel glass (opacity/blur) — needed with custom colors, custom panel sliders, or a background image. */
export function hasUiBackgroundImage() {
  return Boolean(fileMtimeUrl('/custom/ui/background', 'background.webp'));
}

/* Only a custom surface turns panels into glass: changing just the accent or the text keeps the
   solid built-in sidebar/topbar. */
export function usesPanelGlass() {
  return hasUiPanelSlidersConfigured() || hasCustomThemeSurface() || hasUiBackgroundImage();
}

export function hasUiThemeShapeConfigured() {
  const keys = ['ui_radius_preset', 'ui_shadow_preset', 'ui_radius_scale'];
  return keys.some((key) => uiSetting(key) !== '');
}

export function hasUiThemeTypographyConfigured() {
  if (isFontSizeCustomized()) return true;
  if (isHeadingScaleCustomized()) return true;
  if (uiSetting('ui_density') !== '') return true;
  if (uiSetting('ui_font_family') !== '') return true;
  return hasCustomFontFile();
}

export function resetUiThemeColors() {
  uiSetSetting('ui_dynamic_theme_from_bg', '');
  clearExtractedBgPalette();
  uiSetSetting('ui_glass_color_dark', '');
  uiSetSetting('ui_glass_color_light', '');
  uiSetSetting('ui_accent_dark', '');
  uiSetSetting('ui_accent_light', '');
  uiSetSetting('ui_bg_overlay_color_dark', '');
  uiSetSetting('ui_bg_overlay_color_light', '');
  clearManualGlassTypographyColors();
  invalidateUiCustomizationCache();
}

function deriveLinkHover(linkHex, surfaceHex) {
  const isDark = isDarkSurface(surfaceHex);
  const [r, g, b] = hexToRgb(linkHex);
  const shift = isDark ? 18 : -14;
  const clamp = (v) => Math.min(255, Math.max(0, v + shift));
  return normalizeHexColor(
    `#${[clamp(r), clamp(g), clamp(b)].map((v) => v.toString(16).padStart(2, '0')).join('')}`,
    linkHex,
  );
}

function applyGlassPaletteOverrides(palette, { mutedRaw, linkRaw }) {
  if (mutedRaw) {
    palette.muted = normalizeHexColor(mutedRaw, palette.muted);
  }
  if (linkRaw) {
    palette.link = normalizeHexColor(linkRaw, palette.link);
    palette.linkHover = deriveLinkHover(palette.link, palette.surface);
  }
}

export function resetUiThemeSliders() {
  for (const key of [
    'ui_bg_blur',
    'ui_bg_overlay',
    'ui_bg_size',
    'ui_bg_position',
    'ui_surface_opacity',
    'ui_surface_blur',
    'ui_panel_opacity',
    'ui_topbar_opacity',
    'ui_sidebar_opacity',
  ]) {
    uiSetSetting(key, '');
  }
  invalidateUiCustomizationCache();
}

export function resetUiThemeShape() {
  uiSetSetting('ui_radius_preset', '');
  uiSetSetting('ui_shadow_preset', '');
  uiSetSetting('ui_radius_scale', '');
  invalidateUiCustomizationCache();
}

export function resetUiThemeTypography() {
  uiSetSetting('ui_font_size', '');
  uiSetSetting('ui_font_scale', '');
  uiSetSetting('ui_heading_scale', '');
  uiSetSetting('ui_density', '');
  uiSetSetting('ui_font_family', '');
  uiSetSetting('ui_custom_font_name', '');
  uiSetSetting('ui_custom_font_ext', '');
  ensureUiDir();
  removeCustomFontFiles();
  invalidateUiCustomizationCache();
}

export function getUiCustomization() {
  const cacheKey = uiCustomizationCacheKey();
  const now = Date.now();
  if (cacheKey) {
    const cached = _uiCustomizationCache.get(cacheKey);
    if (cached && now - cached.at < UI_CUSTOMIZATION_CACHE_TTL_MS) return cached.value;
  }
  if (!_uiDirReady) {
    ensureUiDir();
    _uiDirReady = true;
  }
  const blurRaw = uiSetting('ui_bg_blur');
  const overlayRaw = uiSetting('ui_bg_overlay');
  const blur = blurRaw === '' ? 0 : clampInt(blurRaw, 0, 24, 0);
  const overlay = overlayRaw === '' ? BG_OVERLAY_DEFAULT_STRENGTH : clampInt(overlayRaw, 0, BG_OVERLAY_MAX, BG_OVERLAY_DEFAULT_STRENGTH);
  const bgContrast = bgContrastFromOverlayStrength(overlay);
  const surfaceOpacity = readSurfaceOpacity();
  const surfaceBlurRaw = uiSetting('ui_surface_blur');
  const surfaceBlur = surfaceBlurRaw === '' ? 0 : clampInt(surfaceBlurRaw, 0, 24, 0);
  const showLogoOnLogin = uiSetting('ui_show_logo_login') !== '0';
  const showLogo = uiSetting('ui_show_logo') !== '0';
  const showHeader = uiSetting('ui_show_header') !== '0';
  const showAppDownload = getSetting('ui_show_app_download') !== '0';
  const manuscriptWash = uiSetting('ui_manuscript') !== '0';
  const book3d = uiSetting('ui_book_3d') !== '0';
  const pageTransitions = uiSetting('ui_page_transitions') !== '0';
  const decor = normalizeDecor(uiSetting('ui_decor'));
  const coverDim = uiSetting('ui_cover_dim') !== '0';
  const radiusPreset = uiSetting('ui_radius_preset') || 'rounded';
  const shadowPreset = uiSetting('ui_shadow_preset') || 'normal';
  const fontSize = readFontSizeSetting();
  const density = uiSetting('ui_density') || 'normal';
  let fontFamily = readFontFamilySetting();
  const customFontExt = readCustomFontExt();
  const customFontName = uiSetting('ui_custom_font_name') || 'Custom Font';
  const customFontFile = customFontFileName(customFontExt);
  const customFontUrl = customFontFile ? fileMtimeUrl('/custom/ui/font', customFontFile) : null;
  if (fontFamily === 'custom' && !customFontUrl) fontFamily = 'inter';
  const glassColorDarkRaw = uiSetting('ui_glass_color_dark');
  const glassColorLightRaw = uiSetting('ui_glass_color_light');
  const glassTextDarkRaw = uiSetting('ui_glass_text_dark');
  const glassTextLightRaw = uiSetting('ui_glass_text_light');
  const glassMutedDarkRaw = uiSetting('ui_glass_muted_dark');
  const glassMutedLightRaw = uiSetting('ui_glass_muted_light');
  const glassLinkDarkRaw = uiSetting('ui_glass_link_dark');
  const glassLinkLightRaw = uiSetting('ui_glass_link_light');
  const accentDarkRaw = uiSetting('ui_accent_dark');
  const accentLightRaw = uiSetting('ui_accent_light');
  const overlayColorDarkRaw = uiSetting('ui_bg_overlay_color_dark');
  const overlayColorLightRaw = uiSetting('ui_bg_overlay_color_light');
  const bgSize = readBgSize();
  const bgPosition = readBgPosition();
  const headingScale = readHeadingScale();
  const radiusScale = readRadiusScale();
  const dynamicThemeFromBg = hasUiDynamicThemeFromBg() && hasExtractedBgPalette();
  const paletteDarkRaw = uiSetting('ui_bg_palette_dark');
  const paletteLightRaw = uiSetting('ui_bg_palette_light');
  let displayDark;
  let displayLight;
  if (dynamicThemeFromBg) {
    displayDark = normalizeHexColor(paletteDarkRaw, LEGACY_SURFACE_DARK);
    displayLight = normalizeHexColor(paletteLightRaw, LEGACY_SURFACE_LIGHT);
  } else {
    displayDark = glassColorDarkRaw
      ? normalizeHexColor(glassColorDarkRaw, LEGACY_SURFACE_DARK)
      : LEGACY_SURFACE_DARK;
    displayLight = glassColorLightRaw
      ? canonicalSurface(glassColorLightRaw, 'light', LEGACY_SURFACE_LIGHT)
      : LEGACY_SURFACE_LIGHT;
  }
  const themePair = buildThemePair(
    displayDark,
    displayLight,
    glassTextDarkRaw,
    glassTextLightRaw,
    accentDarkRaw,
    accentLightRaw,
  );
  const hasCustomThemeColors = hasUiThemeColorsConfigured();
  if (hasCustomThemeColors && !glassTextLightRaw) {
    themePair.light = adjustLightTextForGlassOpacity(themePair.light, surfaceOpacity);
  }
  applyGlassPaletteOverrides(themePair.dark, { mutedRaw: glassMutedDarkRaw, linkRaw: glassLinkDarkRaw });
  applyGlassPaletteOverrides(themePair.light, { mutedRaw: glassMutedLightRaw, linkRaw: glassLinkLightRaw });
  if (overlayColorDarkRaw) themePair.dark.bgOverlayColor = normalizeHexColor(overlayColorDarkRaw, themePair.dark.bgOverlayColor);
  if (overlayColorLightRaw) themePair.light.bgOverlayColor = normalizeHexColor(overlayColorLightRaw, themePair.light.bgOverlayColor);
  const logoUrl = fileMtimeUrl('/custom/ui/logo', 'logo.png');
  const faviconUrl = fileMtimeUrl('/custom/ui/favicon', 'favicon-32.png');
  const faviconAppleUrl = fileMtimeUrl('/custom/ui/favicon-192', 'favicon-192.png');
  const backgroundUrl = fileMtimeUrl('/custom/ui/background', 'background.webp');
  const customHeaderUrl = fileMtimeUrl('/custom/ui/header', 'header.webp');
  const headerUrl = customHeaderUrl || bundledHeaderUrl();
  const headerVariants = Object.fromEntries(['light', 'dark'].map((mode) => [
    mode, fileMtimeUrl(`/custom/ui/header-${mode}`, THEME_SET_UPLOAD_ASSETS[`header-${mode}`]),
  ]));
  const headerHeight = readHeaderHeight();
  const headerPosition = readHeaderPosition();
  const headerSize = readHeaderSize();
  const coverFallbackUrl = fileMtimeUrl('/custom/ui/cover', 'cover.webp');
  const coverTitleFont = readCoverTitleFont();
  const coverTitleSize = readCoverTitleSize();
  const coverTitleX = readCoverTitleOffset('ui_cover_title_x');
  const coverTitleY = readCoverTitleOffset('ui_cover_title_y');
  const coverTitleColor = readCoverTitleColor();
  const coverTitleColorSet = uiSetting('ui_cover_title_color') !== '';
  const coverTitleShadow = readCoverTitleShadow();
  const manuscriptFont = readManuscriptFont();
  const manuscriptInk = readManuscriptInk();
  const manuscriptSize = readManuscriptSize();
  const manuscriptText = readManuscriptText();
  const hasCustomThemeSliders = hasUiThemeSlidersConfigured();
  const hasCustomThemeShape = hasUiThemeShapeConfigured();
  const hasCustomThemeTypography = hasUiThemeTypographyConfigured();
  const hasPanelGlass = hasUiPanelSlidersConfigured() || hasCustomThemeSurface() || Boolean(backgroundUrl);
  const hasManualRoleOverride = Boolean(
    glassTextDarkRaw || glassTextLightRaw
    || glassMutedDarkRaw || glassMutedLightRaw
    || glassLinkDarkRaw || glassLinkLightRaw
  );
  let _activePreset;
  let _activePresetComputed = false;
  let _contrastDark;
  let _contrastLight;
  const result = {
    blur,
    overlay,
    bgContrast,
    surfaceOpacity,
    surfaceBlur,
    showLogoOnLogin,
    showLogo,
    showHeader,
    showAppDownload,
    showProjectLogo: getSetting('ui_show_project_logo') === '1',
    manuscriptWash,
    book3d,
    pageTransitions,
    decor,
    coverDim,
    manuscriptFont,
    manuscriptInk,
    manuscriptSize,
    manuscriptText,
    glassColorDark: themePair.dark.surface,
    glassColorLight: themePair.light.surface,
    glassTextDark: themePair.dark.text,
    glassTextLight: themePair.light.text,
    glassMutedDark: themePair.dark.muted,
    glassMutedLight: themePair.light.muted,
    glassLinkDark: themePair.dark.link,
    glassLinkLight: themePair.light.link,
    glassAccentDark: themePair.dark.accent,
    glassAccentLight: themePair.light.accent,
    glassTextAutoDark: themePair.dark.textAuto,
    glassTextAutoLight: themePair.light.textAuto,
    glassMutedAutoDark: glassMutedDarkRaw === '',
    glassMutedAutoLight: glassMutedLightRaw === '',
    glassLinkAutoDark: glassLinkDarkRaw === '',
    glassLinkAutoLight: glassLinkLightRaw === '',
    glassAccentAutoDark: accentDarkRaw === '',
    glassAccentAutoLight: accentLightRaw === '',
    overlayColorDark: themePair.dark.bgOverlayColor,
    overlayColorLight: themePair.light.bgOverlayColor,
    overlayColorAutoDark: overlayColorDarkRaw === '',
    overlayColorAutoLight: overlayColorLightRaw === '',
    bgSize,
    bgPosition,
    headingScale,
    radiusScale,
    themePair,
    logoUrl,
    faviconUrl,
    faviconAppleUrl,
    backgroundUrl,
    headerUrl,
    headerBundledSrcset: customHeaderUrl ? '' : bundledHeaderSrcset(),
    headerVariants,
    headerHeight,
    headerPosition,
    headerSize,
    coverFallbackUrl,
    coverFallbackLightUrl: coverFallbackUrl || bundledCoverUrl('light'),
    hasCustomCover: Boolean(coverFallbackUrl),
    coverTitleFont,
    coverTitleSize,
    coverTitleX,
    coverTitleY,
    coverTitleColor,
    coverTitleColorSet,
    coverTitleShadow,
    hasCustomCoverFallback: Boolean(coverFallbackUrl) || hasCoverTitleSettingsConfigured(),
    hasCustomManuscript: hasManuscriptSettingsConfigured(),
    hasBackground: Boolean(backgroundUrl),
    hasCustomHeader: Boolean(customHeaderUrl || headerVariants.light || headerVariants.dark),
    hasHeader: showHeader && Boolean(headerUrl || headerVariants.light || headerVariants.dark),
    hasLogo: Boolean(logoUrl),
    radiusPreset,
    shadowPreset,
    fontSize,
    density,
    fontFamily,
    customFontName,
    customFontUrl,
    customFontFormat: FONT_EXTENSIONS[customFontExt]?.format || '',
    hasCustomFont: Boolean(customFontUrl),
    hasCustomThemeColors,
    hasCustomThemeSliders,
    hasCustomThemeShape,
    hasCustomThemeTypography,
    usesPanelGlass: hasPanelGlass,
    dynamicThemeFromBg,
    hasExtractedBgPalette: hasExtractedBgPalette(),
    get activePreset() {
      if (!_activePresetComputed) {
        _activePresetComputed = true;
        if (dynamicThemeFromBg) {
          _activePreset = null;
        } else if (hasManualRoleOverride) {
          _activePreset = 'custom';
        } else {
          const darkSurf = canonicalSurface(glassColorDarkRaw || LEGACY_SURFACE_DARK, 'dark', LEGACY_SURFACE_DARK);
          const lightSurf = canonicalSurface(glassColorLightRaw || LEGACY_SURFACE_LIGHT, 'light', LEGACY_SURFACE_LIGHT);
          const darkAcc = normalizeHexColor(accentDarkRaw, '');
          const lightAcc = normalizeHexColor(accentLightRaw, '');
          const match = THEME_PRESETS.find((preset) => (
            canonicalSurface(preset.dark.surface, 'dark', '') === darkSurf
            && normalizeHexColor(preset.dark.accent, '') === darkAcc
            && canonicalSurface(preset.light.surface, 'light', '') === lightSurf
            && normalizeHexColor(preset.light.accent, '') === lightAcc
          ));
          _activePreset = match ? match.id : 'custom';
        }
      }
      return _activePreset;
    },
    get contrastDark() {
      if (_contrastDark === undefined) _contrastDark = paletteContrast(themePair.dark);
      return _contrastDark;
    },
    get contrastLight() {
      if (_contrastLight === undefined) _contrastLight = paletteContrast(themePair.light);
      return _contrastLight;
    },
  };
  if (cacheKey) setBoundedUiCache(_uiCustomizationCache, cacheKey, result, now);
  return result;
}

/** Readable roles of one mode for the admin mini-preview (server is the single source of colors). */
function previewPaletteRoles(palette) {
  return {
    surface: palette.surface,
    bg: palette.bg || palette.shellBg,
    text: palette.text,
    muted: palette.muted,
    link: palette.link,
    accent: palette.accent,
    contrast: paletteContrast(palette),
  };
}

export function getThemeCssVars(uiOverride = null) {
  const cacheKey = uiOverride ? null : uiCustomizationCacheKey();
  const now = Date.now();
  if (cacheKey) {
    const cached = _themeCssVarsCache.get(cacheKey);
    if (cached && now - cached.at < UI_CUSTOMIZATION_CACHE_TTL_MS) return [...cached.value];
  }
  const ui = uiOverride || getUiCustomization();
  const colors = ui.hasCustomThemeColors;
  const panelGlass = ui.usesPanelGlass;
  const shape = ui.hasCustomThemeShape;
  const typography = ui.hasCustomThemeTypography;
  if (!colors && !panelGlass && !ui.hasBackground && !ui.hasHeader && !shape && !typography) {
    if (cacheKey) setBoundedUiCache(_themeCssVarsCache, cacheKey, [], now);
    return [];
  }
  const vars = [];
  if (colors) {
    vars.push(...themePairToCssVars(ui.themePair));
  } else if (ui.hasBackground) {
    vars.push(
      `--ui-theme-dark-bg-overlay-color:${ui.themePair.dark.bgOverlayColor}`,
      `--ui-theme-light-bg-overlay-color:${ui.themePair.light.bgOverlayColor}`,
    );
  }
  if (panelGlass) {
    vars.push(
      `--ui-surface-opacity:${ui.surfaceOpacity}`,
      `--ui-surface-blur:${ui.surfaceBlur}px`,
      panelBackdropCssVar(ui.surfaceBlur),
    );
  }
  if (ui.hasBackground) {
    vars.push(
      `--ui-bg-image:url("${ui.backgroundUrl}")`,
      `--ui-bg-blur:${ui.blur}px`,
      `--ui-bg-overlay:${ui.overlay}`,
      ...backgroundLayoutToCssVars(ui.bgSize, ui.bgPosition, ui.blur),
    );
  }
  if (ui.hasHeader) {
    vars.push(
      `--ui-header-image:url("${ui.headerUrl}")`,
      ...headerLayoutToCssVars(ui.headerHeight, ui.headerPosition, ui.headerSize),
    );
  }
  if (shape) {
    vars.push(...(ui.radiusPreset === 'custom'
      ? customRadiusToCssVars(ui.radiusScale)
      : radiusPresetToCssVars(ui.radiusPreset)));
    vars.push(...shadowPresetToCssVars(ui.shadowPreset));
  }
  if (typography) {
    vars.push(...fontSizeToCssVars(ui.fontSize, ui.headingScale));
    vars.push(...densityToCssVars(ui.density));
  }
  if (ui.fontFamily !== 'inter') {
    vars.push(...fontFamilyToCssVars(ui.fontFamily, ui.customFontName));
  }
  if (cacheKey) setBoundedUiCache(_themeCssVarsCache, cacheKey, vars, now);
  return [...vars];
}

// ── Live preview (admin appearance) ──
function draftStr(value, fallback = '') {
  if (value === undefined || value === null) return fallback;
  const v = Array.isArray(value) ? value[value.length - 1] : value;
  return String(v);
}

function draftFlag(value) {
  const s = draftStr(value, '').toLowerCase();
  return s === '1' || s === 'true' || s === 'on' || s === 'yes';
}

function draftAutoFlag(draft, key, savedAuto) {
  if (draft[key] !== undefined && draft[key] !== null) return draftFlag(draft[key]);
  return savedAuto;
}

/** Manual glass color from draft, or saved value when the field is omitted (e.g. disabled inputs). */
function draftManualColor(draft, colorKey, autoKey, savedAuto, savedColor) {
  if (draftAutoFlag(draft, autoKey, savedAuto)) return '';
  return draftStr(draft[colorKey], savedColor);
}

/**
 * Compute theme CSS variables + root attributes from an unsaved draft form payload.
 * Reused by POST /api/admin/ui/preview so the admin sees changes live before saving.
 * Never writes settings; falls back to saved state for background image / custom font.
 */
export function getThemePreviewFromDraft(draft = {}) {
  const saved = getUiCustomization();
  const hasBg = saved.hasBackground;

  const dyn = draft.dynamicThemeFromBg !== undefined
    ? draftFlag(draft.dynamicThemeFromBg)
    : saved.dynamicThemeFromBg;
  const useExtractedPalette = dyn && hasExtractedBgPalette();

  let darkSurface;
  let lightSurface;
  if (useExtractedPalette) {
    darkSurface = normalizeHexColor(uiSetting('ui_bg_palette_dark'), LEGACY_SURFACE_DARK);
    lightSurface = normalizeHexColor(uiSetting('ui_bg_palette_light'), LEGACY_SURFACE_LIGHT);
  } else {
    darkSurface = normalizeHexColor(draftStr(draft.glassColorDark, saved.glassColorDark), LEGACY_SURFACE_DARK);
    lightSurface = canonicalSurface(draftStr(draft.glassColorLight, saved.glassColorLight), 'light', LEGACY_SURFACE_LIGHT);
  }
  const customSurface = useExtractedPalette
    || !isBuiltinSurface(darkSurface, 'dark')
    || !isBuiltinSurface(lightSurface, 'light');

  const textDark = draftManualColor(
    draft, 'glassTextDark', 'glassTextAutoDark', saved.glassTextAutoDark, saved.glassTextDark,
  );
  const textLight = draftManualColor(
    draft, 'glassTextLight', 'glassTextAutoLight', saved.glassTextAutoLight, saved.glassTextLight,
  );
  const accentDark = draftManualColor(
    draft, 'accentDark', 'accentAutoDark', saved.glassAccentAutoDark, saved.glassAccentDark,
  );
  const accentLight = draftManualColor(
    draft, 'accentLight', 'accentAutoLight', saved.glassAccentAutoLight, saved.glassAccentLight,
  );

  const surfaceOpacity = clampInt(draftStr(draft.surfaceOpacity, String(saved.surfaceOpacity)), 0, 100, 88);

  const themePair = buildThemePair(darkSurface, lightSurface, textDark, textLight, accentDark, accentLight);
  if (!textLight) themePair.light = adjustLightTextForGlassOpacity(themePair.light, surfaceOpacity);

  const mutedDark = draftManualColor(
    draft, 'glassMutedDark', 'glassMutedAutoDark', saved.glassMutedAutoDark, saved.glassMutedDark,
  );
  const mutedLight = draftManualColor(
    draft, 'glassMutedLight', 'glassMutedAutoLight', saved.glassMutedAutoLight, saved.glassMutedLight,
  );
  const linkDark = draftManualColor(
    draft, 'glassLinkDark', 'glassLinkAutoDark', saved.glassLinkAutoDark, saved.glassLinkDark,
  );
  const linkLight = draftManualColor(
    draft, 'glassLinkLight', 'glassLinkAutoLight', saved.glassLinkAutoLight, saved.glassLinkLight,
  );
  applyGlassPaletteOverrides(themePair.dark, { mutedRaw: mutedDark, linkRaw: linkDark });
  applyGlassPaletteOverrides(themePair.light, { mutedRaw: mutedLight, linkRaw: linkLight });

  const overlayColorDark = draftManualColor(
    draft, 'overlayColorDark', 'overlayColorAutoDark', saved.overlayColorAutoDark, saved.overlayColorDark,
  );
  const overlayColorLight = draftManualColor(
    draft, 'overlayColorLight', 'overlayColorAutoLight', saved.overlayColorAutoLight, saved.overlayColorLight,
  );
  if (overlayColorDark) themePair.dark.bgOverlayColor = normalizeHexColor(overlayColorDark, themePair.dark.bgOverlayColor);
  if (overlayColorLight) themePair.light.bgOverlayColor = normalizeHexColor(overlayColorLight, themePair.light.bgOverlayColor);

  const vars = [...themePairToCssVars(themePair)];

  const surfaceBlur = clampInt(draftStr(draft.surfaceBlur, String(saved.surfaceBlur)), 0, 24, 0);
  vars.push(
    `--ui-surface-opacity:${surfaceOpacity}`,
    `--ui-surface-blur:${surfaceBlur}px`,
    panelBackdropCssVar(surfaceBlur),
  );
  const panelGlass = hasBg || customSurface || surfaceOpacity !== 88 || surfaceBlur !== 0;

  if (hasBg) {
    const blur = clampInt(draftStr(draft.bgBlur, String(saved.blur)), 0, 24, 0);
    const bgContrast = clampInt(draftStr(draft.bgOverlay, String(saved.bgContrast)), 0, BG_OVERLAY_MAX, DEFAULT_BG_CONTRAST);
    const overlay = BG_OVERLAY_MAX - bgContrast;
    const bgSize = draftStr(draft.bgSize, saved.bgSize);
    const bgPosition = draftStr(draft.bgPosition, saved.bgPosition);
    vars.push(
      `--ui-bg-image:url("${saved.backgroundUrl}")`,
      `--ui-bg-blur:${blur}px`,
      `--ui-bg-overlay:${overlay}`,
      ...backgroundLayoutToCssVars(bgSize, bgPosition, blur),
    );
  }

  const showHeader = draft.showHeader !== undefined
    ? draftStr(draft.showHeader) !== '0'
    : saved.showHeader !== false;
  const headerOn = showHeader && Boolean(saved.headerUrl || saved.headerVariants.light || saved.headerVariants.dark);
  if (headerOn) {
    vars.push(
      `--ui-header-image:url("${saved.headerUrl}")`,
      ...headerLayoutToCssVars(
        draftStr(draft.headerHeight, String(saved.headerHeight)),
        draftStr(draft.headerPosition, saved.headerPosition),
        draftStr(draft.headerSize, saved.headerSize),
      ),
    );
  }
  const showLogo = draft.showLogo !== undefined
    ? draftStr(draft.showLogo) !== '0'
    : saved.showLogo !== false;

  const radiusPreset = UI_RADIUS_PRESETS.includes(draftStr(draft.radiusPreset)) ? draftStr(draft.radiusPreset) : saved.radiusPreset;
  const radiusScale = clampInt(draftStr(draft.radiusScale, String(saved.radiusScale)), MIN_RADIUS_SCALE, MAX_RADIUS_SCALE, DEFAULT_RADIUS_SCALE);
  vars.push(...(radiusPreset === 'custom' ? customRadiusToCssVars(radiusScale) : radiusPresetToCssVars(radiusPreset)));
  const shadowPreset = draftStr(draft.shadowPreset, saved.shadowPreset);
  vars.push(...shadowPresetToCssVars(shadowPreset));

  const fontSize = clampInt(draftStr(draft.fontSize, String(saved.fontSize)), MIN_FONT_SIZE_PX, MAX_FONT_SIZE_PX, DEFAULT_FONT_SIZE_PX);
  const headingScale = clampInt(draftStr(draft.headingScale, String(saved.headingScale)), MIN_HEADING_SCALE, MAX_HEADING_SCALE, DEFAULT_HEADING_SCALE);
  vars.push(...fontSizeToCssVars(fontSize, headingScale));
  const density = draftStr(draft.density, saved.density);
  vars.push(...densityToCssVars(density));
  let fontFamily = draftStr(draft.fontFamily, saved.fontFamily);
  if (!UI_FONT_FAMILY_PRESETS.includes(fontFamily)) fontFamily = 'inter';
  if (fontFamily === 'custom' && !saved.hasCustomFont) fontFamily = 'inter';
  vars.push(...fontFamilyToCssVars(fontFamily, saved.customFontName));

  const webfont = FONT_FAMILY_WEBFONT[fontFamily] || '';
  const coverTitleFont = COVER_TITLE_FONTS[draftStr(draft.coverTitleFont, saved.coverTitleFont)]
    ? draftStr(draft.coverTitleFont, saved.coverTitleFont)
    : saved.coverTitleFont;
  const coverTitleSize = clampInt(draftStr(draft.coverTitleSize, String(saved.coverTitleSize)), MIN_COVER_TITLE_SIZE, MAX_COVER_TITLE_SIZE, DEFAULT_COVER_TITLE_SIZE);
  const coverTitleX = clampInt(draftStr(draft.coverTitleX, String(saved.coverTitleX)), MIN_COVER_TITLE_OFFSET, MAX_COVER_TITLE_OFFSET, 0);
  const coverTitleY = clampInt(draftStr(draft.coverTitleY, String(saved.coverTitleY)), MIN_COVER_TITLE_OFFSET, MAX_COVER_TITLE_OFFSET, 0);
  const coverTitleColor = normalizeHexColor(draftStr(draft.coverTitleColor, saved.coverTitleColor), DEFAULT_COVER_TITLE_COLOR);
  const coverTitleShadow = clampInt(draftStr(draft.coverTitleShadow, String(saved.coverTitleShadow)), MIN_COVER_TITLE_SHADOW, MAX_COVER_TITLE_SHADOW, DEFAULT_COVER_TITLE_SHADOW);
  const coverTitleColorSet = coverTitleColor !== DEFAULT_COVER_TITLE_COLOR
    || (saved.coverTitleColorSet && coverTitleColor === saved.coverTitleColor);
  vars.push(...coverFallbackToCssVars({
    coverTitleFont,
    coverTitleSize,
    coverTitleX,
    coverTitleY,
    coverTitleColor,
    coverTitleShadow,
    coverFallbackUrl: saved.coverFallbackUrl,
    coverTitleColorSet,
  }));
  const coverWebfont = COVER_TITLE_FONTS[coverTitleFont]?.webfont || '';

  const manuscriptWash = draft.manuscriptWash !== undefined
    ? draftStr(draft.manuscriptWash) !== '0'
    : saved.manuscriptWash !== false;
  const book3d = draft.book3d !== undefined
    ? draftStr(draft.book3d) !== '0'
    : saved.book3d !== false;
  const decor = draft.decorSnow !== undefined ? decorFromFlags(draft) : saved.decor;
  const coverDim = draft.coverDim !== undefined ? draftStr(draft.coverDim) !== '0' : saved.coverDim !== false;
  const manuscriptFont = COVER_TITLE_FONTS[draftStr(draft.manuscriptFont, saved.manuscriptFont)]
    ? draftStr(draft.manuscriptFont, saved.manuscriptFont)
    : saved.manuscriptFont;
  const manuscriptInk = clampInt(draftStr(draft.manuscriptInk, String(saved.manuscriptInk)), MIN_MANUSCRIPT_INK, MAX_MANUSCRIPT_INK, DEFAULT_MANUSCRIPT_INK);
  const manuscriptSize = clampInt(draftStr(draft.manuscriptSize, String(saved.manuscriptSize)), MIN_MANUSCRIPT_SIZE, MAX_MANUSCRIPT_SIZE, DEFAULT_MANUSCRIPT_SIZE);
  const manuscriptText = draft.manuscriptText !== undefined
    ? draftStr(draft.manuscriptText)
    : saved.manuscriptText;
  vars.push(...manuscriptToCssVars({
    manuscriptFont,
    manuscriptInk,
    manuscriptSize,
    manuscriptText,
  }));
  const manuscriptWebfont = COVER_TITLE_FONTS[manuscriptFont]?.webfont || '';

  // Live preview always injects full theme vars — enable matching root attrs so CSS mappings apply.
  return {
    vars,
    palettes: {
      dark: previewPaletteRoles(themePair.dark),
      light: previewPaletteRoles(themePair.light),
    },
    attrs: {
      theme: true,
      sliders: panelGlass,
      bg: hasBg,
      header: headerOn,
      headerFit: headerOn
        ? (HEADER_SIZE_PRESETS.includes(draftStr(draft.headerSize, saved.headerSize))
          ? draftStr(draft.headerSize, saved.headerSize)
          : DEFAULT_HEADER_SIZE)
        : '',
      logo: showLogo,
      manuscript: manuscriptWash,
      book3d,
      decor,
      coverDim,
      shape: true,
      typography: true,
    },
    webfont,
    coverWebfont,
    manuscriptWebfont,
    fontFamily,
  };
}

export function saveUiSettings({
  bgBlur,
  bgOverlay,
  surfaceOpacity,
  surfaceBlur,
  glassColorDark,
  glassColorLight,
  glassTextDark,
  glassTextLight,
  glassTextAutoDark,
  glassTextAutoLight,
  glassMutedDark,
  glassMutedLight,
  glassMutedAutoDark,
  glassMutedAutoLight,
  glassLinkDark,
  glassLinkLight,
  glassLinkAutoDark,
  glassLinkAutoLight,
  accentDark,
  accentLight,
  accentAutoDark,
  accentAutoLight,
  overlayColorDark,
  overlayColorLight,
  overlayColorAutoDark,
  overlayColorAutoLight,
  bgSize,
  bgPosition,
  headerHeight,
  headerPosition,
  headerSize,
  showHeader,
  showLogo,
  showLogoOnLogin,
  showAppDownload,
  manuscriptWash,
  book3d,
  pageTransitions,
  decor,
  coverDim,
  dynamicThemeFromBg,
} = {}) {
  if (dynamicThemeFromBg !== undefined) {
    const enabled = dynamicThemeFromBg === true || dynamicThemeFromBg === '1' || dynamicThemeFromBg === 1;
    uiSetSetting('ui_dynamic_theme_from_bg', enabled ? '1' : '0');
    if (enabled) clearManualGlassSurfaceColors();
  }
  const dynamicActive = uiSetting('ui_dynamic_theme_from_bg') === '1';
  if (bgBlur !== undefined) {
    uiSetSetting('ui_bg_blur', String(clampInt(bgBlur, 0, 24, 0)));
  }
  if (bgOverlay !== undefined) {
    uiSetSetting('ui_bg_overlay', String(overlayStrengthFromBgContrast(bgOverlay)));
  }
  if (surfaceOpacity !== undefined) {
    const opacity = clampInt(surfaceOpacity, 0, 100, 88);
    uiSetSetting('ui_surface_opacity', opacity === 88 ? '' : String(opacity));
    // The unified slider replaces the old per-panel values, which readSurfaceOpacity() would fall back to.
    for (const key of ['ui_panel_opacity', 'ui_topbar_opacity', 'ui_sidebar_opacity']) uiSetSetting(key, '');
  }
  if (surfaceBlur !== undefined) {
    const panelBlur = clampInt(surfaceBlur, 0, 24, 0);
    uiSetSetting('ui_surface_blur', panelBlur === 0 ? '' : String(panelBlur));
  }
  if (!dynamicActive && glassColorDark !== undefined) {
    const palette = buildThemePair(glassColorDark, DEFAULT_GLASS_LIGHT).dark;
    uiSetSetting('ui_glass_color_dark', palette.surface);
  }
  if (!dynamicActive && glassColorLight !== undefined) {
    const palette = buildThemePair(DEFAULT_GLASS_DARK, glassColorLight).light;
    uiSetSetting('ui_glass_color_light', palette.surface);
  }
  if (glassTextAutoDark !== undefined || glassTextDark !== undefined) {
    const auto = glassTextAutoDark === true || glassTextAutoDark === '1' || glassTextAutoDark === 1;
    if (auto) {
      uiSetSetting('ui_glass_text_dark', '');
    } else if (glassTextDark !== undefined) {
      const surface = resolveThemeSurface('dark', dynamicActive ? undefined : glassColorDark);
      const palette = buildThemePair(surface, DEFAULT_GLASS_LIGHT, glassTextDark, '');
      uiSetSetting('ui_glass_text_dark', palette.dark.text);
    }
  }
  if (glassTextAutoLight !== undefined || glassTextLight !== undefined) {
    const auto = glassTextAutoLight === true || glassTextAutoLight === '1' || glassTextAutoLight === 1;
    if (auto) {
      uiSetSetting('ui_glass_text_light', '');
    } else if (glassTextLight !== undefined) {
      const surface = resolveThemeSurface('light', dynamicActive ? undefined : glassColorLight);
      const palette = buildThemePair(DEFAULT_GLASS_DARK, surface, '', glassTextLight);
      uiSetSetting('ui_glass_text_light', palette.light.text);
    }
  }
  if (glassMutedAutoDark !== undefined || glassMutedDark !== undefined) {
    const auto = glassMutedAutoDark === true || glassMutedAutoDark === '1' || glassMutedAutoDark === 1;
    if (auto) uiSetSetting('ui_glass_muted_dark', '');
    else if (glassMutedDark !== undefined) {
      uiSetSetting('ui_glass_muted_dark', normalizeHexColor(glassMutedDark, ''));
    }
  }
  if (glassMutedAutoLight !== undefined || glassMutedLight !== undefined) {
    const auto = glassMutedAutoLight === true || glassMutedAutoLight === '1' || glassMutedAutoLight === 1;
    if (auto) uiSetSetting('ui_glass_muted_light', '');
    else if (glassMutedLight !== undefined) {
      uiSetSetting('ui_glass_muted_light', normalizeHexColor(glassMutedLight, ''));
    }
  }
  if (glassLinkAutoDark !== undefined || glassLinkDark !== undefined) {
    const auto = glassLinkAutoDark === true || glassLinkAutoDark === '1' || glassLinkAutoDark === 1;
    if (auto) uiSetSetting('ui_glass_link_dark', '');
    else if (glassLinkDark !== undefined) {
      uiSetSetting('ui_glass_link_dark', normalizeHexColor(glassLinkDark, ''));
    }
  }
  if (glassLinkAutoLight !== undefined || glassLinkLight !== undefined) {
    const auto = glassLinkAutoLight === true || glassLinkAutoLight === '1' || glassLinkAutoLight === 1;
    if (auto) uiSetSetting('ui_glass_link_light', '');
    else if (glassLinkLight !== undefined) {
      uiSetSetting('ui_glass_link_light', normalizeHexColor(glassLinkLight, ''));
    }
  }
  if (accentAutoDark !== undefined || accentDark !== undefined) {
    const auto = accentAutoDark === true || accentAutoDark === '1' || accentAutoDark === 1;
    if (auto) uiSetSetting('ui_accent_dark', '');
    else if (accentDark !== undefined) uiSetSetting('ui_accent_dark', normalizeHexColor(accentDark, ''));
  }
  if (accentAutoLight !== undefined || accentLight !== undefined) {
    const auto = accentAutoLight === true || accentAutoLight === '1' || accentAutoLight === 1;
    if (auto) uiSetSetting('ui_accent_light', '');
    else if (accentLight !== undefined) uiSetSetting('ui_accent_light', normalizeHexColor(accentLight, ''));
  }
  if (overlayColorAutoDark !== undefined || overlayColorDark !== undefined) {
    const auto = overlayColorAutoDark === true || overlayColorAutoDark === '1' || overlayColorAutoDark === 1;
    if (auto) uiSetSetting('ui_bg_overlay_color_dark', '');
    else if (overlayColorDark !== undefined) uiSetSetting('ui_bg_overlay_color_dark', normalizeHexColor(overlayColorDark, ''));
  }
  if (overlayColorAutoLight !== undefined || overlayColorLight !== undefined) {
    const auto = overlayColorAutoLight === true || overlayColorAutoLight === '1' || overlayColorAutoLight === 1;
    if (auto) uiSetSetting('ui_bg_overlay_color_light', '');
    else if (overlayColorLight !== undefined) uiSetSetting('ui_bg_overlay_color_light', normalizeHexColor(overlayColorLight, ''));
  }
  if (bgSize !== undefined) {
    uiSetSetting('ui_bg_size', BG_SIZE_PRESETS.includes(bgSize) && bgSize !== 'cover' ? bgSize : '');
  }
  if (bgPosition !== undefined) {
    uiSetSetting('ui_bg_position', BG_POSITION_PRESETS.includes(bgPosition) && bgPosition !== 'center' ? bgPosition : '');
  }
  if (headerHeight !== undefined) {
    const height = clampInt(headerHeight, MIN_HEADER_HEIGHT, MAX_HEADER_HEIGHT, DEFAULT_HEADER_HEIGHT);
    uiSetSetting('ui_header_height', height === DEFAULT_HEADER_HEIGHT ? '' : String(height));
  }
  if (headerPosition !== undefined) {
    uiSetSetting('ui_header_position', HEADER_POSITION_PRESETS.includes(headerPosition) && headerPosition !== 'center' ? headerPosition : '');
  }
  if (headerSize !== undefined) {
    uiSetSetting('ui_header_size', HEADER_SIZE_PRESETS.includes(headerSize) && headerSize !== DEFAULT_HEADER_SIZE ? headerSize : '');
  }
  if (showHeader !== undefined) {
    uiSetSetting('ui_show_header', showHeader ? '1' : '0');
  }
  if (showLogo !== undefined) {
    uiSetSetting('ui_show_logo', showLogo ? '1' : '0');
  }
  if (showLogoOnLogin !== undefined) {
    uiSetSetting('ui_show_logo_login', showLogoOnLogin ? '1' : '0');
  }
  if (showAppDownload !== undefined) {
    setSetting('ui_show_app_download', showAppDownload ? '1' : '0');
  }
  if (manuscriptWash !== undefined) {
    uiSetSetting('ui_manuscript', manuscriptWash ? '1' : '0');
  }
  if (book3d !== undefined) {
    uiSetSetting('ui_book_3d', book3d ? '1' : '0');
  }
  if (pageTransitions !== undefined) {
    uiSetSetting('ui_page_transitions', pageTransitions ? '1' : '0');
  }
  if (decor !== undefined) {
    uiSetSetting('ui_decor', normalizeDecor(decor));
  }
  if (coverDim !== undefined) {
    uiSetSetting('ui_cover_dim', coverDim ? '1' : '0');
  }
  invalidateUiCustomizationCache();
}

export function saveCoverFallbackSettings({
  coverTitleFont,
  coverTitleSize,
  coverTitleX,
  coverTitleY,
  coverTitleColor,
  coverTitleShadow,
} = {}) {
  if (coverTitleFont !== undefined) {
    const id = String(coverTitleFont || '').trim();
    uiSetSetting('ui_cover_title_font', COVER_TITLE_FONTS[id] && id !== DEFAULT_COVER_TITLE_FONT ? id : '');
  }
  if (coverTitleSize !== undefined) {
    const size = clampInt(coverTitleSize, MIN_COVER_TITLE_SIZE, MAX_COVER_TITLE_SIZE, DEFAULT_COVER_TITLE_SIZE);
    uiSetSetting('ui_cover_title_size', size === DEFAULT_COVER_TITLE_SIZE ? '' : String(size));
  }
  if (coverTitleX !== undefined) {
    const x = clampInt(coverTitleX, MIN_COVER_TITLE_OFFSET, MAX_COVER_TITLE_OFFSET, 0);
    uiSetSetting('ui_cover_title_x', x === 0 ? '' : String(x));
  }
  if (coverTitleY !== undefined) {
    const y = clampInt(coverTitleY, MIN_COVER_TITLE_OFFSET, MAX_COVER_TITLE_OFFSET, 0);
    uiSetSetting('ui_cover_title_y', y === 0 ? '' : String(y));
  }
  if (coverTitleColor !== undefined) {
    const color = normalizeHexColor(coverTitleColor, DEFAULT_COVER_TITLE_COLOR);
    uiSetSetting('ui_cover_title_color', color === DEFAULT_COVER_TITLE_COLOR ? '' : color);
  }
  if (coverTitleShadow !== undefined) {
    const shadow = clampInt(coverTitleShadow, MIN_COVER_TITLE_SHADOW, MAX_COVER_TITLE_SHADOW, DEFAULT_COVER_TITLE_SHADOW);
    uiSetSetting('ui_cover_title_shadow', shadow === DEFAULT_COVER_TITLE_SHADOW ? '' : String(shadow));
  }
  invalidateUiCustomizationCache();
}

/** Clears the placeholder image and every title setting in that appearance card. */
export function resetCoverFallbackSettings() {
  uiSetSetting('ui_cover_title_font', '');
  uiSetSetting('ui_cover_title_size', '');
  uiSetSetting('ui_cover_title_x', '');
  uiSetSetting('ui_cover_title_y', '');
  uiSetSetting('ui_cover_title_color', '');
  uiSetSetting('ui_cover_title_shadow', '');
  removeUiAsset('cover');
}

export function saveManuscriptSettings({
  manuscriptFont,
  manuscriptInk,
  manuscriptSize,
  manuscriptText,
} = {}) {
  if (manuscriptFont !== undefined) {
    const id = String(manuscriptFont || '').trim();
    uiSetSetting('ui_manuscript_font', COVER_TITLE_FONTS[id] && id !== DEFAULT_MANUSCRIPT_FONT ? id : '');
  }
  if (manuscriptInk !== undefined) {
    const ink = clampInt(manuscriptInk, MIN_MANUSCRIPT_INK, MAX_MANUSCRIPT_INK, DEFAULT_MANUSCRIPT_INK);
    uiSetSetting('ui_manuscript_ink', ink === DEFAULT_MANUSCRIPT_INK ? '' : String(ink));
  }
  if (manuscriptSize !== undefined) {
    const size = clampInt(manuscriptSize, MIN_MANUSCRIPT_SIZE, MAX_MANUSCRIPT_SIZE, DEFAULT_MANUSCRIPT_SIZE);
    uiSetSetting('ui_manuscript_size', size === DEFAULT_MANUSCRIPT_SIZE ? '' : String(size));
  }
  if (manuscriptText !== undefined) {
    const text = String(manuscriptText || '')
      .replace(/\r\n/g, '\n')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, MAX_MANUSCRIPT_TEXT);
    uiSetSetting('ui_manuscript_text', !text || text === DEFAULT_MANUSCRIPT_TEXT ? '' : text);
  }
  invalidateUiCustomizationCache();
}

export function resetManuscriptSettings() {
  uiSetSetting('ui_manuscript_font', '');
  uiSetSetting('ui_manuscript_ink', '');
  uiSetSetting('ui_manuscript_size', '');
  uiSetSetting('ui_manuscript_text', '');
  invalidateUiCustomizationCache();
}

export function saveUiShapeSettings({
  radiusPreset,
  radiusScale,
  shadowPreset,
} = {}) {
  if (radiusPreset !== undefined) {
    const valid = UI_RADIUS_PRESETS.includes(radiusPreset) ? radiusPreset : '';
    uiSetSetting('ui_radius_preset', valid);
  }
  if (radiusScale !== undefined) {
    const scale = clampInt(radiusScale, MIN_RADIUS_SCALE, MAX_RADIUS_SCALE, DEFAULT_RADIUS_SCALE);
    uiSetSetting('ui_radius_scale', String(scale));
  }
  if (shadowPreset !== undefined) {
    const valid = ['none', 'subtle', 'normal', 'pronounced'].includes(shadowPreset) ? shadowPreset : '';
    uiSetSetting('ui_shadow_preset', valid);
  }
  invalidateUiCustomizationCache();
}

export function saveUiTypographySettings({
  fontSize,
  headingScale,
  density,
  fontFamily,
} = {}) {
  if (fontSize !== undefined) {
    const size = clampInt(fontSize, MIN_FONT_SIZE_PX, MAX_FONT_SIZE_PX, DEFAULT_FONT_SIZE_PX);
    uiSetSetting('ui_font_size', size === DEFAULT_FONT_SIZE_PX ? '' : String(size));
    uiSetSetting('ui_font_scale', '');
  }
  if (headingScale !== undefined) {
    const scale = clampInt(headingScale, MIN_HEADING_SCALE, MAX_HEADING_SCALE, DEFAULT_HEADING_SCALE);
    uiSetSetting('ui_heading_scale', scale === DEFAULT_HEADING_SCALE ? '' : String(scale));
  }
  if (density !== undefined) {
    const valid = ['compact', 'normal', 'comfortable'].includes(density) ? density : '';
    uiSetSetting('ui_density', valid);
  }
  if (fontFamily !== undefined) {
    const normalized = String(fontFamily || '').trim();
    if (!UI_FONT_FAMILY_PRESETS.includes(normalized) || normalized === 'inter') {
      uiSetSetting('ui_font_family', '');
    } else if (normalized === 'custom') {
      if (!hasCustomFontFile()) throw new Error('admin.ui.errorFontRequired');
      uiSetSetting('ui_font_family', 'custom');
    } else {
      uiSetSetting('ui_font_family', normalized);
    }
  }
  invalidateUiCustomizationCache();
}

/**
 * Writes an appearance file into the look the admin editor is editing: the main look, or the
 * `?theme=<id>` theme's own file (`themeSetWritePath`). Derived settings (background palette, cover
 * title ink, custom font extension) are written through `uiSetSetting` — so a theme editor keeps them
 * in its draft. Returns `{ files }` — the file names written.
 */
export async function saveUiAsset(asset, buffer, options = {}) {
  if (!VALID_ASSETS.has(asset)) throw new Error('admin.ui.errorUnknownAsset');
  const target = typeof options.target === 'function'
    ? options.target
    : (fileName) => themeSetWritePath(fileName).full;
  if (!buffer || !buffer.length) throw new Error('admin.ui.errorEmptyFile');
  if (asset === 'font') {
    await saveUiFontFile(buffer, options.originalName || '');
    return { files: [customFontFileName()].filter(Boolean) };
  }
  if (buffer.length > MAX_BYTES) throw new Error('admin.ui.errorTooLarge');

  ensureUiDir();
  const sharp = await getSharp();
  if (!sharp) throw new Error('admin.ui.errorSharpUnavailable');
  let image;
  let meta;
  if (WEBP_ANIMATED_ASSETS.has(asset)) {
    try {
      image = sharp(buffer, { animated: true, failOn: 'error' }).rotate();
      meta = await image.metadata();
    } catch (err) {
      if (!/pixel limit|exceeds/i.test(String(err?.message || ''))) throw err;
      image = sharp(buffer, { failOn: 'error' }).rotate();
      meta = await image.metadata();
    }
  } else {
    image = sharp(buffer, { failOn: 'error' }).rotate();
    meta = await image.metadata();
  }
  if (!meta.width || !meta.height) throw new Error('admin.ui.errorInvalidImage');

  let files = [];
  if (asset === 'logo') {
    const out = await image
      .clone()
      .resize(512, 512, { fit: 'inside', withoutEnlargement: true })
      .png({ compressionLevel: 9 })
      .toBuffer();
    fs.writeFileSync(target('logo.png'), out);
    files = ['logo.png'];
  } else if (asset === 'favicon') {
    const png32 = await image.clone().resize(32, 32, { fit: 'cover' }).png().toBuffer();
    const png192 = await image.clone().resize(192, 192, { fit: 'cover' }).png().toBuffer();
    fs.writeFileSync(target('favicon-32.png'), png32);
    fs.writeFileSync(target('favicon-192.png'), png192);
    files = ['favicon-32.png', 'favicon-192.png'];
  } else if (asset === 'background') {
    const out = await image
      .clone()
      .resize(2560, 2560, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 82 })
      .toBuffer();
    fs.writeFileSync(target('background.webp'), out);
    files = ['background.webp'];
    if (hasUiDynamicThemeFromBg()) {
      await refreshBgThemePaletteFromFile();
    }
  } else if (HEADER_ASSETS.includes(asset)) {
    const out = await image
      .clone()
      .resize(2560, 1400, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 84 })
      .toBuffer();
    const fileName = THEME_SET_UPLOAD_ASSETS[asset];
    fs.writeFileSync(target(fileName), out);
    files = [fileName];
  } else if (asset === 'cover') {
    const out = await image
      .clone()
      .resize(800, 1200, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 82 })
      .toBuffer();
    fs.writeFileSync(target('cover.webp'), out);
    files = ['cover.webp'];
    let titleColor = DEFAULT_COVER_TITLE_COLOR;
    try {
      titleColor = await coverTitleColorFromImageBuffer(out);
    } catch {
      titleColor = DEFAULT_COVER_TITLE_COLOR;
    }
    saveCoverFallbackSettings({ coverTitleColor: titleColor });
  }

  invalidateUiCustomizationCache();
  return { files };
}

export async function saveUiFontFile(buffer, originalName = '') {
  if (!buffer || !buffer.length) throw new Error('admin.ui.errorEmptyFile');
  if (buffer.length > MAX_FONT_BYTES) throw new Error('admin.ui.errorFontTooLarge');
  const ext = detectFontExtension(buffer, originalName);
  if (!ext) throw new Error('admin.ui.errorInvalidFont');
  ensureUiDir();
  removeCustomFontFiles();
  fs.writeFileSync(themeSetWritePath(`${CUSTOM_FONT_BASENAME}${ext}`).full, buffer);
  uiSetSetting('ui_custom_font_ext', ext);
  uiSetSetting('ui_custom_font_name', sanitizeFontFamilyName(originalName));
  uiSetSetting('ui_font_family', 'custom');
  invalidateUiCustomizationCache();
}

export function removeUiAsset(asset) {
  if (!VALID_ASSETS.has(asset)) throw new Error('admin.ui.errorUnknownAsset');
  ensureUiDir();
  if (asset === 'font') {
    removeCustomFontFiles();
    uiSetSetting('ui_custom_font_ext', '');
    uiSetSetting('ui_custom_font_name', '');
    if (uiSetting('ui_font_family') === 'custom') uiSetSetting('ui_font_family', '');
    invalidateUiCustomizationCache();
    return { files: [] };
  }
  const files = {
    logo: ['logo.png'],
    favicon: ['favicon-32.png', 'favicon-192.png'],
    background: ['background.webp'],
    ...Object.fromEntries(HEADER_ASSETS.map((name) => [name, [THEME_SET_UPLOAD_ASSETS[name]]])),
    cover: ['cover.webp'],
  }[asset];
  for (const fileName of files) {
    try {
      fs.unlinkSync(themeSetWritePath(fileName).full);
    } catch {
      /* ignore missing */
    }
  }
  if (asset === 'background') {
    clearExtractedBgPalette();
    if (hasUiDynamicThemeFromBg()) uiSetSetting('ui_dynamic_theme_from_bg', '0');
  }
  if (asset === 'cover') {
    uiSetSetting('ui_cover_title_color', '');
  }
  invalidateUiCustomizationCache();
  return { files };
}

function sniffImageMime(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const head = Buffer.alloc(12);
    const read = fs.readSync(fd, head, 0, 12, 0);
    if (read >= 6 && (head.subarray(0, 6).equals(Buffer.from('GIF87a')) || head.subarray(0, 6).equals(Buffer.from('GIF89a')))) {
      return 'image/gif';
    }
    if (read >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) {
      return 'image/png';
    }
    if (read >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
      return 'image/jpeg';
    }
    if (read >= 12 && head.subarray(0, 4).equals(Buffer.from('RIFF')) && head.subarray(8, 12).equals(Buffer.from('WEBP'))) {
      return 'image/webp';
    }
  } catch {
    /* fall back to declared asset MIME */
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
  return '';
}

/**
 * `setId` = the `?s=` of the URL: a theme id → that theme's own file, `main` → the main look's file
 * (whatever theme is active), empty (old URLs) → whatever the site shows now.
 */
export function serveUiAsset(asset, res, setId = '') {
  const explicit = String(setId || '');
  const explicitSet = /^[a-f0-9]{8}$/.test(explicit) ? getThemeSet(explicit) : null;
  if (asset === 'font') {
    let ext = '';
    if (explicit === MAIN_LOOK_ASSET_ID) {
      ext = runWithBaseAppearance(() => readCustomFontExt());
    } else if (explicitSet) {
      ext = explicitSet.settings.ui_custom_font_ext || '';
    } else {
      ext = readCustomFontExt();
    }
    const fileName = customFontFileName(ext);
    if (!fileName) return false;
    const { full } = explicitSet
      ? themeSetAssetPath(fileName, explicit)
      : themeSetAssetPath(fileName, explicit === MAIN_LOOK_ASSET_ID ? MAIN_LOOK_ASSET_ID : '');
    if (!full || !fs.existsSync(full)) return false;
    res.type(FONT_EXTENSIONS[ext]?.mime || 'application/octet-stream');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.sendFile(full);
    return true;
  }
  /* `asset` comes from the URL: `__proto__` / `constructor` must not reach an inherited object. */
  const spec = Object.hasOwn(SERVE_MAP, asset) ? SERVE_MAP[asset] : null;
  if (!spec || typeof spec.file !== 'string') return false;
  const { full } = themeSetAssetPath(spec.file, explicitSet ? explicit : (explicit === MAIN_LOOK_ASSET_ID ? MAIN_LOOK_ASSET_ID : ''));
  if (!full || !fs.existsSync(full)) return false;
  res.type(sniffImageMime(full) || spec.type);
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.sendFile(full);
  return true;
}

/** Snapshot for admin appearance form sync after partial section reset (no page reload). */
export function getUiAppearanceFormState() {
  const ui = getUiCustomization();
  return {
    hasCustomThemeSliders: ui.hasCustomThemeSliders,
    hasCustomThemeColors: ui.hasCustomThemeColors,
    hasCustomThemeShape: ui.hasCustomThemeShape,
    hasCustomThemeTypography: ui.hasCustomThemeTypography,
    blur: ui.blur,
    bgContrast: ui.bgContrast,
    surfaceOpacity: ui.surfaceOpacity,
    surfaceBlur: ui.surfaceBlur,
    bgSize: ui.bgSize,
    bgPosition: ui.bgPosition,
    headerHeight: ui.headerHeight,
    headerPosition: ui.headerPosition,
    headerSize: ui.headerSize,
    hasHeader: ui.hasHeader,
    hasCustomHeader: ui.hasCustomHeader,
    headerUrl: ui.headerUrl,
    headerVariants: ui.headerVariants,
    showHeader: ui.showHeader,
    showLogo: ui.showLogo,
    showLogoOnLogin: ui.showLogoOnLogin,
    glassColorDark: ui.glassColorDark,
    glassColorLight: ui.glassColorLight,
    glassTextDark: ui.glassTextDark,
    glassTextLight: ui.glassTextLight,
    glassTextAutoDark: ui.glassTextAutoDark,
    glassTextAutoLight: ui.glassTextAutoLight,
    glassMutedDark: ui.glassMutedDark,
    glassMutedLight: ui.glassMutedLight,
    glassMutedAutoDark: ui.glassMutedAutoDark,
    glassMutedAutoLight: ui.glassMutedAutoLight,
    glassLinkDark: ui.glassLinkDark,
    glassLinkLight: ui.glassLinkLight,
    glassLinkAutoDark: ui.glassLinkAutoDark,
    glassLinkAutoLight: ui.glassLinkAutoLight,
    glassAccentDark: ui.glassAccentDark,
    glassAccentLight: ui.glassAccentLight,
    glassAccentAutoDark: ui.glassAccentAutoDark,
    glassAccentAutoLight: ui.glassAccentAutoLight,
    overlayColorDark: ui.overlayColorDark,
    overlayColorLight: ui.overlayColorLight,
    overlayColorAutoDark: ui.overlayColorAutoDark,
    overlayColorAutoLight: ui.overlayColorAutoLight,
    dynamicThemeFromBg: ui.dynamicThemeFromBg,
    activePreset: ui.activePreset,
    radiusPreset: ui.radiusPreset,
    radiusScale: ui.radiusScale,
    shadowPreset: ui.shadowPreset,
    fontSize: ui.fontSize,
    headingScale: ui.headingScale,
    density: ui.density,
    fontFamily: ui.fontFamily,
    hasCustomFont: ui.hasCustomFont,
    hasCustomCoverFallback: ui.hasCustomCoverFallback,
    hasCustomCover: ui.hasCustomCover,
    coverFallbackUrl: ui.coverFallbackUrl || bundledCoverUrl('dark'),
    coverFallbackLightUrl: ui.coverFallbackLightUrl || bundledCoverUrl('light'),
    coverTitleFont: ui.coverTitleFont,
    coverTitleSize: ui.coverTitleSize,
    coverTitleX: ui.coverTitleX,
    coverTitleY: ui.coverTitleY,
    coverTitleColor: ui.coverTitleColor,
    coverTitleShadow: ui.coverTitleShadow,
    hasCustomManuscript: ui.hasCustomManuscript,
    manuscriptWash: ui.manuscriptWash,
    manuscriptFont: ui.manuscriptFont,
    manuscriptInk: ui.manuscriptInk,
    manuscriptSize: ui.manuscriptSize,
    manuscriptText: ui.manuscriptText,
  };
}

export function getPublicUiSettingsJson() {
  const ui = getUiCustomization();
  const siteName = String(uiSetting('site_name') || '').trim();
  const pair = ui.themePair;
  const mapAppPalette = (p) => ({
    /* Additive: accent as text (AA), text on an accent / link fill. Older apps ignore them. */
    ...paletteInk(p),
    bg: p.bg || p.shellBg,
    surface: p.surface,
    surfaceHover: p.surfaceHover,
    text: p.text,
    muted: p.muted,
    accent: p.accent,
    link: p.link,
    linkHover: p.linkHover,
    accentHover: p.accentHover,
    border: p.border,
    fieldBg: p.fieldBg,
    cardBg: p.cardBg,
    cardBgHover: p.cardBgHover,
    panelSoft: p.panelSoftBg,
    topbarBg: p.topbarBg,
    topbarBorder: p.topbarBorder,
    coverBorder: p.cardCoverBorder,
  });
  const json = {
    siteName,
    logoUrl: ui.logoUrl,
    faviconUrl: ui.faviconUrl,
    faviconAppleUrl: ui.faviconAppleUrl,
    backgroundUrl: ui.backgroundUrl,
    headerUrl: ui.headerVariants.dark || ui.headerVariants.light || ui.headerUrl,
    headerVariants: ui.headerVariants,
    headerHeight: ui.headerHeight,
    headerPosition: ui.headerPosition,
    headerSize: ui.headerSize,
    hasHeader: ui.hasHeader,
    hasCustomHeader: ui.hasCustomHeader,
    showHeader: ui.showHeader,
    showLogo: ui.showLogo,
    /* additive: whether the sidebar shows the app-download QR widget (Admin → Appearance → Site, site-wide) */
    showAppDownload: ui.showAppDownload,
    /* additive: dim covers a little in the dark theme (Admin → Appearance → Effects); the app follows it */
    coverDim: ui.coverDim !== false,
    coverFallbackUrl: ui.coverFallbackUrl || bundledCoverUrl('dark'),
    coverFallbackLightUrl: ui.hasCustomCover ? (ui.coverFallbackUrl || bundledCoverUrl('dark')) : bundledCoverUrl('light'),
    hasCustomCover: ui.hasCustomCover,
    hasLogo: ui.hasLogo,
    hasBackground: ui.hasBackground,
    hasCustomFont: ui.hasCustomFont,
    bgBlur: ui.blur,
    bgOverlay: ui.bgContrast,
    bgOverlayStrength: ui.overlay,
    bgSize: ui.bgSize,
    bgPosition: ui.bgPosition,
    overlayColorDark: ui.overlayColorDark,
    overlayColorLight: ui.overlayColorLight,
    surfaceOpacity: ui.surfaceOpacity,
    surfaceBlur: ui.surfaceBlur,
    glassColorDark: ui.glassColorDark,
    glassColorLight: ui.glassColorLight,
    glassTextDark: ui.glassTextDark,
    glassTextLight: ui.glassTextLight,
    glassTextAutoDark: ui.glassTextAutoDark,
    glassTextAutoLight: ui.glassTextAutoLight,
    showLogoOnLogin: ui.showLogoOnLogin,
    radiusPreset: ui.radiusPreset,
    radiusScale: ui.radiusScale,
    radius: radiusTokensForPreset(ui.radiusPreset, ui.radiusScale),
    shadowPreset: ui.shadowPreset,
    shadows: shadowTokensForPreset(ui.shadowPreset),
    fontSize: ui.fontSize,
    density: ui.density,
    fontFamily: ui.fontFamily,
    customFontUrl: ui.customFontUrl,
    dynamicThemeFromBg: ui.dynamicThemeFromBg,
    themeVersion: '',
    appPaletteDark: mapAppPalette(pair.dark),
    appPaletteLight: mapAppPalette(pair.light),
  };
  /* Opaque change marker for clients that cache the theme (Android): every field above counts. */
  json.themeVersion = crypto.createHash('sha1').update(JSON.stringify(json)).digest('hex').slice(0, 16);
  return json;
}
