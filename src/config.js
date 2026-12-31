import './load-env.js';
import path from 'node:path';
import fs from 'node:fs';
import { workerMemoryMB } from './services/cache-registry.js';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const libraryRoot = process.env.LIBRARY_ROOT || (process.platform === 'win32' ? '' : '/library');
const inpxFile = process.env.INPX_FILE || '';
const dataDir = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(rootDir, 'data');
const dbPath = path.join(dataDir, 'library.db');
const conversionCacheDir = path.join(dataDir, 'converted-books');
const conversionTempDir = path.join(dataDir, 'tmp');

const WEAK_SECRETS = new Set(['inpx-library-local-secret', 'change-me-please', 'change-me', 'secret', 'password']);

function resolveSessionSecret() {
  const envSecret = process.env.SESSION_SECRET;
  if (envSecret && !WEAK_SECRETS.has(envSecret) && envSecret.length >= 16) {
    return envSecret;
  }
  if (envSecret) {
    console.warn('[WARN] SESSION_SECRET слишком слабый или короткий — будет сгенерирован автоматически.');
  }
  const secretPath = path.join(dataDir, '.session-secret');
  try {
    const stored = fs.readFileSync(secretPath, 'utf8').trim();
    if (stored.length >= 32) return stored;
  } catch {}
  const generated = crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(secretPath, generated, { mode: 0o600 });
  return generated;
}

function resolveBundledFb2cngPath() {
  const candidates = process.platform === 'win32'
    ? [path.join(rootDir, 'converter', 'fbc.exe'), path.join(rootDir, 'converter', 'fbc')]
    : [path.join(rootDir, 'converter', 'fbc'), path.join(rootDir, 'converter', 'fbc.exe')];
  return candidates.find((candidate) => fs.existsSync(candidate)) || candidates[0];
}

const bundledFb2cngPath = resolveBundledFb2cngPath();

function resolveFb2cngConfigPath() {
  const envPath = process.env.FB2CNG_CONFIG_PATH;
  if (envPath) return envPath;
  const candidate = path.join(rootDir, 'converter', 'fb2cng.yaml');
  return fs.existsSync(candidate) ? candidate : '';
}

function parseBoolean(value, defaultValue = false) {
  if (value === undefined) {
    return defaultValue;
  }
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

/**
 * TRUST_PROXY → Express 'trust proxy'. true/yes/on = trust every hop (old behaviour; a client
 * reaching the server directly can then fake X-Forwarded-For). A number = how many proxies
 * stand in front ("1" for a single nginx/Caddy — the safe choice). Anything else is passed
 * through as an address list, e.g. "loopback" or "loopback, 10.0.0.0/8".
 */
export function parseTrustProxy(value) {
  const raw = String(value ?? '').trim();
  const lower = raw.toLowerCase();
  if (!raw || ['0', 'false', 'no', 'off'].includes(lower)) return false;
  if (['true', 'yes', 'on'].includes(lower)) return true;
  if (/^\d+$/.test(raw)) return Math.min(Number(raw), 10);
  return raw;
}

/** Целое из env: NaN, ±Infinity и вне диапазона → default с предупреждением в лог. */
function parseEnvInt(envName, raw, defaultValue, { min, max } = {}) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return defaultValue;
  }
  const n = Number(raw);
  const lo = min ?? Number.MIN_SAFE_INTEGER;
  const hi = max ?? Number.MAX_SAFE_INTEGER;
  if (!Number.isFinite(n) || n < lo || n > hi) {
    console.warn(`[WARN] ${envName}: некорректное числовое значение "${raw}", используется ${defaultValue}`);
    return defaultValue;
  }
  return Math.trunc(n);
}

const DEFAULT_TELEGRAM_API_BASE = 'https://api.telegram.org';

/** Normalized Telegram Bot API base URL, or '' when empty/invalid (must be http:// or https://). */
export function parseTelegramApiBase(raw) {
  const value = String(raw || '').trim().replace(/\/+$/, '');
  return /^https?:\/\/[^\s/]+\S*$/i.test(value) ? value : '';
}

function resolveTelegramApiBase(raw) {
  const parsed = parseTelegramApiBase(raw);
  if (parsed) return parsed;
  if (String(raw || '').trim()) {
    console.warn(`[config] TELEGRAM_API_URL must start with http:// or https:// (got "${String(raw).trim()}"), using ${DEFAULT_TELEGRAM_API_BASE}`);
  }
  return DEFAULT_TELEGRAM_API_BASE;
}

export const config = {
  rootDir,
  dataDir,
  dbPath,
  publicDir: path.join(rootDir, 'public'),
  libraryRoot,
  inpxFile,
  fb2cngPath: process.env.FB2CNG_PATH || bundledFb2cngPath,
  fb2cngConfigPath: resolveFb2cngConfigPath(),
  conversionCacheDir,
  conversionTempDir,
  port: parseEnvInt('PORT', process.env.PORT, 3000, { min: 0, max: 65535 }),
  sessionSecret: resolveSessionSecret(),
  sessionMaxAgeMs: parseEnvInt(
    'SESSION_MAX_AGE_MS',
    process.env.SESSION_MAX_AGE_MS,
    1000 * 60 * 60 * 24 * 14,
    { min: 0, max: Number.MAX_SAFE_INTEGER }
  ),
  sessionSecureCookie: parseBoolean(process.env.SESSION_SECURE_COOKIE, false),
  loginWindowMs: parseEnvInt('LOGIN_WINDOW_MS', process.env.LOGIN_WINDOW_MS, 1000 * 60 * 15, {
    min: 0,
    max: Number.MAX_SAFE_INTEGER
  }),
  loginMaxAttempts: parseEnvInt('LOGIN_MAX_ATTEMPTS', process.env.LOGIN_MAX_ATTEMPTS, 10, {
    min: 1,
    max: 1_000_000
  }),
  trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
  smtpHost: process.env.SMTP_HOST || '',
  smtpPort: parseEnvInt('SMTP_PORT', process.env.SMTP_PORT, 587, { min: 1, max: 65535 }),
  smtpSecure: parseBoolean(process.env.SMTP_SECURE, false),
  smtpUser: process.env.SMTP_USER || '',
  smtpPass: process.env.SMTP_PASS || '',
  smtpFrom: process.env.SMTP_FROM || '',
  /** Базовый URL сайта для ссылок в письмах (восстановление пароля). Перекрывается настройкой в админке. */
  publicBaseUrl: (process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, ''),
  /** Путь к 7za / 7z для .7z архивов; пусто — из npm `7zip-bin`. */
  sevenZipPath: (process.env.SEVEN_ZIP_PATH || '').trim(),
  /** Дублировать события (как в админке «События») в stdout/stderr для Docker. false / 0 — отключить. */
  eventsLogStdout: parseBoolean(process.env.EVENTS_STDOUT ?? process.env.EVENTS_LOG_STDOUT, true),
  /** Количество плиток «Недавно добавленные» на главной (дефолт: 12). */
  homeNewestCount: parseEnvInt('HOME_NEWEST_COUNT', process.env.HOME_NEWEST_COUNT, 12, { min: 1, max: 200 }),
  /** Задержка перед post-index wal_checkpoint + ANALYZE (мс), чтобы HTTP успел обработать очередь после снятия флага индексации. */
  postIndexMaintenanceDelayMs: parseEnvInt(
    'POST_INDEX_MAINTENANCE_DELAY_MS',
    process.env.POST_INDEX_MAINTENANCE_DELAY_MS,
    2000,
    { min: 0, max: 600_000 }
  ),
  /** Если true, `/health` не отдаёт порт и лишние поля (для публичного мониторинга за прокси). */
  healthMinimal: parseBoolean(process.env.HEALTH_MINIMAL, false),

  /** Включена ли обработка обложек через sharp/libvips (ресайз/конвертация в webp). */
  coverProcessingEnabled: resolveCoverProcessing(),

  // ── Cover thumbnails ─────────────────────────────
  coverMaxWidth: parseEnvInt('COVER_MAX_WIDTH', process.env.COVER_MAX_WIDTH, 220, { min: 32, max: 1200 }),
  coverMaxHeight: parseEnvInt('COVER_MAX_HEIGHT', process.env.COVER_MAX_HEIGHT, 320, { min: 32, max: 1600 }),
  coverQuality: parseEnvInt('COVER_QUALITY', process.env.COVER_QUALITY, 86, { min: 1, max: 100 }),
  coverThumbDiskTtlDays: parseEnvInt('COVER_THUMB_DISK_TTL_DAYS', process.env.COVER_THUMB_DISK_TTL_DAYS, 30, { min: 1, max: 3650 }),
  coverThumbDiskCacheMb: parseEnvInt('COVER_THUMB_DISK_CACHE_MB', process.env.COVER_THUMB_DISK_CACHE_MB, 2048, { min: 64, max: 102400 }),

  // ── Scan scheduler ───────────────────────────────
  scanIntervalHours: parseEnvInt('SCAN_INTERVAL_HOURS', process.env.SCAN_INTERVAL_HOURS, 0, { min: 0, max: 8760 }),
  // Слежение за папочными источниками: после тишины в N секунд запускается инкрементальная индексация источника
  folderWatch: parseBoolean(process.env.FOLDER_WATCH, true),
  folderWatchQuietSec: parseEnvInt('FOLDER_WATCH_QUIET_SEC', process.env.FOLDER_WATCH_QUIET_SEC, 120, { min: 10, max: 3600 }),

  // ── Performance profile ────────────────────────────
  ...resolvePerfProfile(),

  // ── Telegram Bot ───────────────────────────────────
  telegramBotToken: (process.env.TELEGRAM_BOT_TOKEN || '').trim(),
  /** Base URL of the Telegram Bot API (reverse proxy / local Bot API server); default https://api.telegram.org */
  telegramApiBase: resolveTelegramApiBase(process.env.TELEGRAM_API_URL),
  /** Массив Telegram user ID (строки); пустой = доступ у всех */
  telegramAllowedUsers: (process.env.TELEGRAM_ALLOWED_USERS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  /** Полный URL webhook (приоритет). Пусто — long polling. */
  telegramWebhookUrl: (process.env.TELEGRAM_WEBHOOK_URL || '').trim(),
  /** Базовый URL сервера; webhook = base + telegramWebhookPath */
  telegramWebhookBase: (process.env.TELEGRAM_WEBHOOK_BASE || '').trim().replace(/\/$/, ''),
  /** Путь webhook (по умолчанию /telegram/webhook) */
  telegramWebhookPath: (process.env.TELEGRAM_WEBHOOK_PATH || '/telegram/webhook').trim() || '/telegram/webhook',
  /** Secret token для заголовка X-Telegram-Bot-Api-Secret-Token */
  telegramWebhookSecret: (process.env.TELEGRAM_WEBHOOK_SECRET || '').trim(),
};

// Per HTTP process, after container and cluster limits. Each reader has its
// own cache and mapping, so leave spare RAM for the shared OS file cache.
export function automaticSqliteMemory(ramMb) {
  // Shared file pages cost less than multiplying private caches across readers.
  return { cacheMb: 16, mmapMb: ramMb <= 2048 ? 0 : ramMb < 4096 ? 64 : 256 };
}

function resolvePerfProfile() {
  const totalMemMb = workerMemoryMB;
  const envProfile = (process.env.PERF_PROFILE || '').trim().toLowerCase();
  const profileLabel = envProfile === 'embedded' || envProfile === 'default'
    ? envProfile : totalMemMb <= 2048 ? 'auto-embedded' : 'auto-default';
  const { cacheMb: defaultCache, mmapMb: defaultMmap } = envProfile === 'embedded'
    ? { cacheMb: 64, mmapMb: 0 }
    : envProfile === 'default' ? { cacheMb: 256, mmapMb: 256 } : automaticSqliteMemory(totalMemMb);

  const sqliteCacheSizeMb = parseEnvInt('SQLITE_CACHE_SIZE_MB', process.env.SQLITE_CACHE_SIZE_MB, defaultCache, { min: 8, max: 2048 });
  const sqliteMmapSizeMb = parseEnvInt('SQLITE_MMAP_SIZE_MB', process.env.SQLITE_MMAP_SIZE_MB, defaultMmap, { min: 0, max: 2048 });
  /* WAL auto-checkpoint: коммит, переваливший порог, сам запускает PASSIVE checkpoint на этом
     соединении (main thread). На медленном диске это секунды: в runtime.log ~3 с stall шли
     сразу после записи system_event, ровно как worker-checkpoint того же WAL. По умолчанию
     autocheckpoint выключен (0) — WAL убирает периодический PASSIVE checkpoint в worker
     (schedulePeriodicWalCheckpoint) и post-index maintenance; env SQLITE_WAL_AUTOCHECKPOINT
     задаёт порог, если он нужен. */
  const sqliteWalAutocheckpoint = parseEnvInt('SQLITE_WAL_AUTOCHECKPOINT', process.env.SQLITE_WAL_AUTOCHECKPOINT, 0, { min: 0, max: 1_000_000 });

  console.log(`[perf] profile: ${profileLabel} (RAM: ${totalMemMb} MB, cache: ${sqliteCacheSizeMb} MB, mmap: ${sqliteMmapSizeMb} MB)`);
  if (sqliteWalAutocheckpoint !== 0) {
    console.log(`[perf] WAL autocheckpoint = ${sqliteWalAutocheckpoint} (SQLITE_WAL_AUTOCHECKPOINT)`);
  }

  return { perfProfile: profileLabel, sqliteCacheSizeMb, sqliteMmapSizeMb, totalMemMb, sqliteWalAutocheckpoint };
}

/**
 * Определяет, можно ли использовать sharp/libvips для обработки обложек.
 * Нативный libvips собран с baseline SSE4.2; на старых x86 CPU без этих
 * инструкций (например Intel Atom Cedarview D2xxx) он падает с SIGILL прямо
 * при первом вызове, роняя весь процесс. Авто-détection отключает обработку,
 * чтобы сервер стабильно стартовал. Override: COVER_PROCESSING=1/0.
 */
function resolveCoverProcessing() {
  const raw = process.env.COVER_PROCESSING;
  if (raw !== undefined && String(raw).trim() !== '') {
    return parseBoolean(raw, true);
  }
  if (process.platform === 'linux' && (process.arch === 'x64' || process.arch === 'ia32')) {
    try {
      const cpuinfo = fs.readFileSync('/proc/cpuinfo', 'utf8');
      const flagsLine = cpuinfo.split('\n').find((l) => l.startsWith('flags'));
      if (flagsLine && !/\bsse4_2\b/.test(flagsLine)) {
        console.warn('[perf] CPU без SSE4.2 — обработка обложек (sharp/libvips) отключена во избежание SIGILL. Override: COVER_PROCESSING=1');
        return false;
      }
    } catch {
      /* /proc/cpuinfo недоступен — считаем, что инструкции поддерживаются */
    }
  }
  return true;
}
