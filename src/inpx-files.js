import fs from 'node:fs';
import path from 'node:path';
import { resolveLibraryArchiveFile } from './flibusta-sidecar.js';

const ARCHIVE_STEM_LOOKUP_TTL_MS = 120_000;
const archiveStemLookupCache = new Map();

function readStemCache(key) {
  const entry = archiveStemLookupCache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    archiveStemLookupCache.delete(key);
    return undefined;
  }
  return entry.value;
}

function writeStemCache(key, value) {
  if (archiveStemLookupCache.size >= 32) {
    const oldestKey = archiveStemLookupCache.keys().next().value;
    if (oldestKey !== undefined) archiveStemLookupCache.delete(oldestKey);
  }
  archiveStemLookupCache.set(key, { value, expiresAt: Date.now() + ARCHIVE_STEM_LOOKUP_TTL_MS });
  return value;
}

export function clearArchiveStemLookupCache() {
  archiveStemLookupCache.clear();
}

/**
 * Ищет *.inpx (без учёта регистра) в папке и подпапках до maxDepth уровней.
 * Порядок: `*_local.inpx` первыми, затем более мелкие каталоги, затем по имени.
 * Нечитаемые каталоги пропускаются; результат ограничен `limit`.
 */
export function findInpxFiles(rootDir, { maxDepth = 2, limit = 50 } = {}) {
  const found = [];
  const walk = (dir, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (found.length >= limit) return;
      if (entry.isFile() && /\.inpx$/i.test(entry.name)) {
        found.push({ file: path.join(dir, entry.name), depth });
      }
    }
    if (depth >= maxDepth) return;
    for (const entry of entries) {
      if (entry.isDirectory()) walk(path.join(dir, entry.name), depth + 1);
    }
  };
  walk(rootDir, 0);
  const isLocal = (file) => (/_local\.inpx$/i.test(file) ? 0 : 1);
  return found
    .sort((a, b) => isLocal(a.file) - isLocal(b.file) || a.depth - b.depth || a.file.localeCompare(b.file))
    .map((item) => item.file);
}

/**
 * Горячий путь рендера/поиска не должен синхронно ходить по диску (особенно сетевому).
 * Поэтому здесь опираемся только на флаг источника из БД.
 */
export function effectiveSourceFlibustaForBook(row) {
  if (!row?.archiveName) return 0;
  return Number(row.sourceFlibusta) === 1 ? 1 : 0;
}

/**
 * Как FLibrary `Parser::Impl::ProcessInpx` (inpx.cpp): маска — только basename(.inp) + «.*» в папке коллекции,
 * не полный путь из архива INPX (`f/foo.inp` → ищем `foo.*` в корне). Так на диске оказывается реальный `foo.7z`.
 */
export function resolveArchiveNameForInp(libraryRoot, inpRelativePath) {
  const root = path.resolve(String(libraryRoot || '').trim());
  const inpPosix = String(inpRelativePath || '').replace(/\\/g, '/').trim();
  const fullStem = inpPosix.replace(/\.inp$/i, '');
  const stem = path.posix.basename(fullStem);
  const zipRel = `${fullStem}.zip`;
  const sevenRel = `${fullStem}.7z`;
  const pick = (z, s) => {
    const hz = fs.existsSync(path.join(root, z));
    const h7 = fs.existsSync(path.join(root, s));
    if (h7 && !hz) return s;
    return z;
  };

  if (stem && !stem.includes('..')) {
    const cacheKey = root.toLowerCase();
    let stemMap = readStemCache(cacheKey);
    if (!stemMap) {
      stemMap = new Map();
      try {
        for (const f of fs.readdirSync(root)) {
          if (!/\.(zip|7z)$/i.test(f)) continue;
          const abs = path.join(root, f);
          let isFile = false;
          try {
            isFile = fs.statSync(abs).isFile();
          } catch {
            isFile = false;
          }
          if (!isFile) continue;
          const base = f.replace(/\.(zip|7z)$/i, '').toLowerCase();
          if (!stemMap.has(base)) stemMap.set(base, []);
          stemMap.get(base).push(f);
        }
      } catch {
        /* нет доступа / не каталог */
      }
      writeStemCache(cacheKey, stemMap);
    }
    const matches = [...(stemMap.get(stem.toLowerCase()) || [])];
    if (matches.length) {
      matches.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
      return matches[0].replace(/\\/g, '/');
    }
  }

  if (fs.existsSync(path.join(root, zipRel)) || fs.existsSync(path.join(root, sevenRel))) {
    return pick(zipRel, sevenRel);
  }
  const zipB = path.posix.basename(zipRel);
  const sevenB = path.posix.basename(sevenRel);
  if (fs.existsSync(path.join(root, zipB)) || fs.existsSync(path.join(root, sevenB))) {
    return pick(zipB, sevenB);
  }
  const abs = resolveLibraryArchiveFile(root, sevenRel) || resolveLibraryArchiveFile(root, zipRel);
  if (abs) {
    const rel = path.relative(root, abs).replace(/\\/g, '/');
    if (rel && !rel.startsWith('..')) return rel;
  }
  return pick(zipRel, sevenRel);
}

/**
 * Выборочная проверка (до `sample` архивов, равномерно по списку .inp): лежат ли архивы на диске.
 * Ловит неверный путь / не смонтированный том сразу после индексации, а не при первом скачивании.
 */
export function checkInpxArchivesOnDisk(archiveRoot, inpEntries, { sample = 50 } = {}) {
  const total = inpEntries.length;
  if (!total) return { total: 0, checked: 0, missing: 0, missingNames: [] };
  const step = Math.max(1, Math.floor(total / sample));
  const missingNames = [];
  let checked = 0;
  for (let i = 0; i < total && checked < sample; i += step) {
    const archiveName = resolveArchiveNameForInp(archiveRoot, inpEntries[i].path);
    checked += 1;
    if (!resolveLibraryArchiveFile(archiveRoot, archiveName)) missingNames.push(archiveName);
  }
  return { total, checked, missing: missingNames.length, missingNames };
}

/** Fingerprint for incremental .inp change detection (size + zip metadata). */
export function inpEntryFingerprint(entry) {
  const u = Number(entry?.uncompressedSize) || 0;
  const c = Number(entry?.compressedSize) || 0;
  const crc = Number(entry?.crc32);
  return {
    u,
    c,
    crc: Number.isFinite(crc) ? crc : 0
  };
}

export function inpEntryChanged(entry, previous) {
  if (previous === undefined || previous === null) return true;
  if (typeof previous === 'number') {
    return previous !== (Number(entry?.uncompressedSize) || 0);
  }
  const fp = inpEntryFingerprint(entry);
  return previous.u !== fp.u || previous.c !== fp.c || previous.crc !== fp.crc;
}
