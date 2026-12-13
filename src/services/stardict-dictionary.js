/**
 * Self-hosted offline StarDict dictionary lookup (`data/dictionaries/`).
 *
 * Supports `.ifo` + `.idx` + `.dict` / `.dict.dz` (RFC 1952 dictzip random-access
 * chunks via Node's built-in `node:zlib` — zero external dependencies, low RAM).
 *
 * Each dictionary keeps only a sparse stride index (1 headword per 128 entries)
 * in memory and binary-searches the sorted `.idx` file on disk, then reads only
 * the 1–2 dictzip chunks containing the matched definition.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { config } from '../config.js';
import { decodeXmlEntities } from '../folder-sidecar-meta.js';

const STRIDE = 128;
const MAX_WORD_LENGTH = 100;
const MAX_RESULTS_PER_DICT = 3;
const MAX_TOTAL_ENTRIES = 12;
const MAX_PLAIN_DICT_FALLBACK_BYTES = 16 * 1024 * 1024;
const MAX_DEFINITION_CHARS = 1600;
const SCAN_TTL_MS = 15_000;
const MAX_INDEX_WORD_BYTES = 4096;
const MAX_INDEX_BLOCK_BYTES = 2 * 1024 * 1024;
const MAX_IFO_BYTES = 64 * 1024;
const MAX_DICTZIP_CHUNKS = 32;
const gunzip = promisify(zlib.gunzip);
let plainGzipCache;

let _cachedDir = null;
let _cachedAt = 0;
let _cachedDicts = [];
let _scanPromise;
let _scanGeneration = 0;
let _dictionaryFiles = new Map();

export function getDictionariesDir() {
  return path.join(config.dataDir, 'dictionaries');
}

export function invalidateDictionaryCache() {
  _cachedAt = 0;
  _cachedDir = null;
  _cachedDicts = [];
  _scanGeneration++;
  _scanPromise = undefined;
  _dictionaryFiles = new Map();
  plainGzipCache = undefined;
}

/**
 * Validate and normalize a lookup word. Returns normalized string or null.
 */
export function normalizeDictionaryWord(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .trim()
    .replace(/^[\s"'«»„“”()[\]{}.,;:!?—–-]+|[\s"'«»„“”()[\]{}.,;:!?—–-]+$/gu, '')
    .normalize('NFC');
  if (!cleaned || cleaned.length > MAX_WORD_LENGTH) return null;
  if (!/\p{L}/u.test(cleaned)) return null;
  return cleaned;
}

/**
 * StarDict `.idx` sorting comparison: ASCII case-insensitive first, then raw byte
 * order (matches `stardict_strcmp` in the StarDict specification).
 */
function asciiFold(word) {
  return word.replace(/[A-Z]/g, letter => letter.toLowerCase());
}

export function stardictCompare(a, b) {
  const la = Buffer.from(asciiFold(a), 'utf8');
  const lb = Buffer.from(asciiFold(b), 'utf8');
  const ci = Buffer.compare(la, lb);
  if (ci !== 0) return ci;
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function parseIfo(filePath) {
  const fd = fs.openSync(filePath, 'r');
  let text;
  try {
    const buffer = Buffer.alloc(MAX_IFO_BYTES + 1);
    const length = fs.readSync(fd, buffer, 0, buffer.length, 0);
    if (length > MAX_IFO_BYTES) return null;
    text = buffer.toString('utf8', 0, length);
  } finally {
    fs.closeSync(fd);
  }
  if (!text.startsWith("StarDict's dict ifo file")) return null;
  const meta = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const eq = rawLine.indexOf('=');
    if (eq <= 0) continue;
    const key = rawLine.slice(0, eq).trim();
    const val = rawLine.slice(eq + 1).trim();
    meta[key] = val;
  }
  const wordCount = Number.parseInt(meta.wordcount || '0', 10);
  if (!Number.isFinite(wordCount) || wordCount <= 0) return null;
  const idxOffsetBits = Number.parseInt(meta.idxoffsetbits || '32', 10) === 64 ? 64 : 32;
  return {
    bookName: meta.bookname || path.basename(filePath, '.ifo'),
    wordCount,
    idxOffsetBits,
    sameTypeSequence: meta.sametypesequence || '',
  };
}

/**
 * Parse RFC 1952 dictzip (`RA`) header from a `.dict.dz` file so we can
 * inflate individual chunks without loading the whole file into memory.
 */
function parseDictzipHeader(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const head = Buffer.alloc(10);
    if (fs.readSync(fd, head, 0, 10, 0) < 10) return null;
    if (head[0] !== 0x1f || head[1] !== 0x8b || head[2] !== 8) return null;
    const flg = head[3];
    let pos = 10;
    let chlen = 0;
    let chunkSizes = null;

    if (flg & 0x04) { // FEXTRA
      const xlenBuf = Buffer.alloc(2);
      if (fs.readSync(fd, xlenBuf, 0, 2, pos) < 2) return null;
      const xlen = xlenBuf.readUInt16LE(0);
      pos += 2;
      const extra = Buffer.alloc(xlen);
      if (fs.readSync(fd, extra, 0, xlen, pos) < xlen) return null;
      pos += xlen;

      let e = 0;
      while (e + 4 <= extra.length) {
        const si1 = extra[e];
        const si2 = extra[e + 1];
        const slen = extra.readUInt16LE(e + 2);
        e += 4;
        if (si1 === 0x52 && si2 === 0x41 && slen >= 6 && e + slen <= extra.length) { // 'RA'
          const ver = extra.readUInt16LE(e);
          if (ver === 1) {
            chlen = extra.readUInt16LE(e + 2);
            const chcnt = extra.readUInt16LE(e + 4);
            if (chlen > 0 && chcnt > 0 && 6 + chcnt * 2 <= slen) {
              chunkSizes = new Uint16Array(chcnt);
              for (let i = 0; i < chcnt; i += 1) {
                chunkSizes[i] = extra.readUInt16LE(e + 6 + i * 2);
              }
            }
          }
        }
        e += slen;
      }
    }

    const skipCString = () => {
      const b = Buffer.alloc(256);
      const limit = pos + 4096;
      while (pos < limit) {
        const n = fs.readSync(fd, b, 0, b.length, pos);
        if (n <= 0) return false;
        const z = b.subarray(0, n).indexOf(0);
        if (z >= 0) {
          pos += z + 1;
          return true;
        }
        pos += n;
      }
      return false;
    };
    if (flg & 0x08) { if (!skipCString()) return null; } // FNAME
    if (flg & 0x10) { if (!skipCString()) return null; } // FCOMMENT
    if (flg & 0x02) pos += 2; // FHCRC

    if (!chunkSizes || !chlen) return null;
    const chunkOffsets = new Float64Array(chunkSizes.length);
    let cur = pos;
    for (let i = 0; i < chunkSizes.length; i += 1) {
      chunkOffsets[i] = cur;
      cur += chunkSizes[i];
    }
    return { chlen, chunkSizes, chunkOffsets };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Build a sparse stride index over a `.idx` file without loading the entire index into memory.
 */
async function buildSparseIdx(idxPath, offsetBits, size) {
  const entryMetaBytes = (offsetBits === 64 ? 8 : 4) + 4;
  const file = await fs.promises.open(idxPath, 'r');
  const chunkBuf = Buffer.alloc(64 * 1024);
  const anchors = [];
  let filePos = 0;
  let leftover = Buffer.alloc(0);
  let leftoverOffset = 0;
  let entryCount = 0;

  try {
    while (filePos < size) {
      const { bytesRead: n } = await file.read(chunkBuf, 0, chunkBuf.length, filePos);
      if (n <= 0) break;
      const buf = leftover.length ? Buffer.concat([leftover, chunkBuf.subarray(0, n)]) : chunkBuf.subarray(0, n);
      const baseOffset = leftover.length ? leftoverOffset : filePos;
      filePos += n;

      let pos = 0;
      while (pos < buf.length) {
        const zero = buf.indexOf(0, pos);
        if (zero < 0 || zero + 1 + entryMetaBytes > buf.length) break;
        if (zero - pos > MAX_INDEX_WORD_BYTES) return null;
        if (entryCount % STRIDE === 0) {
          const word = buf.subarray(pos, zero).toString('utf8');
          anchors.push({ word, byteOffset: baseOffset + pos });
        }
        entryCount += 1;
        pos = zero + 1 + entryMetaBytes;
      }

      if (pos < buf.length) {
        if (buf.length - pos > MAX_INDEX_WORD_BYTES + entryMetaBytes) return null;
        leftover = Buffer.from(buf.subarray(pos));
        leftoverOffset = baseOffset + pos;
      } else {
        leftover = Buffer.alloc(0);
      }
    }
  } finally {
    await file.close();
  }

  return filePos === size && !leftover.length && anchors.length ? { size, anchors, entryMetaBytes } : null;
}

function readIdxBlockEntries(dict, startOffset, endOffset) {
  const length = Math.max(0, endOffset - startOffset);
  if (!length || length > MAX_INDEX_BLOCK_BYTES) return [];
  const buf = Buffer.alloc(length);
  const fd = fs.openSync(dict.idxPath, 'r');
  try {
    const n = fs.readSync(fd, buf, 0, length, startOffset);
    const slice = buf.subarray(0, n);
    const entries = [];
    let pos = 0;
    const is64 = dict.idxOffsetBits === 64;
    while (pos < slice.length) {
      const zero = slice.indexOf(0, pos);
      if (zero < 0 || zero + 1 + dict.idx.entryMetaBytes > slice.length) break;
      const word = slice.subarray(pos, zero).toString('utf8');
      const dataOffset = is64
        ? Number(slice.readBigUInt64BE(zero + 1))
        : slice.readUInt32BE(zero + 1);
      const dataSize = slice.readUInt32BE(zero + 1 + (is64 ? 8 : 4));
      entries.push({ word, dataOffset, dataSize });
      pos = zero + 1 + dict.idx.entryMetaBytes;
    }
    return entries;
  } finally {
    fs.closeSync(fd);
  }
}

function findIdxMatches(dict, targetWord) {
  const { anchors, size } = dict.idx;
  if (!anchors.length) return [];
  const targetLower = asciiFold(targetWord);
  const targetBytes = Buffer.from(targetLower, 'utf8');

  // Binary search sparse anchors using case-insensitive comparison.
  let lo = 0;
  let hi = anchors.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const cmp = Buffer.compare(
      Buffer.from(asciiFold(anchors[mid].word), 'utf8'),
      targetBytes,
    );
    if (cmp < 0) lo = mid + 1;
    else hi = mid - 1;
  }

  // Matches may start in block `Math.max(0, lo - 1)` and span into `lo` (for duplicate case variants).
  const startBlock = Math.max(0, lo - 1);
  const endBlock = Math.min(anchors.length, lo + 2);
  const startByte = anchors[startBlock].byteOffset;
  const endByte = endBlock < anchors.length ? anchors[endBlock].byteOffset : size;

  const entries = readIdxBlockEntries(dict, startByte, endByte);
  const exact = [];
  const ci = [];
  for (const e of entries) {
    if (e.word === targetWord) exact.push(e);
    else if (asciiFold(e.word) === targetLower) ci.push(e);
  }
  return [...exact, ...ci].slice(0, MAX_RESULTS_PER_DICT);
}

async function readDictBytes(dict, offset, size) {
  if (!Number.isSafeInteger(offset) || offset < 0 || size <= 0 || size > 512 * 1024) return Buffer.alloc(0);
  if (!dict.isDz) {
    const fd = fs.openSync(dict.dictPath, 'r');
    try {
      const buf = Buffer.alloc(size);
      const n = fs.readSync(fd, buf, 0, size, offset);
      return buf.subarray(0, n);
    } finally {
      fs.closeSync(fd);
    }
  }

  if (dict.dz) {
    const { chlen, chunkSizes, chunkOffsets } = dict.dz;
    const firstChunk = Math.floor(offset / chlen);
    const lastChunk = Math.floor((offset + size - 1) / chlen);
    if (firstChunk < 0 || lastChunk >= chunkSizes.length || lastChunk - firstChunk >= MAX_DICTZIP_CHUNKS) return Buffer.alloc(0);
    const fd = fs.openSync(dict.dictPath, 'r');
    try {
      const parts = [];
      for (let i = firstChunk; i <= lastChunk; i += 1) {
        const compSize = chunkSizes[i];
        const compBuf = Buffer.alloc(compSize);
        const n = fs.readSync(fd, compBuf, 0, compSize, chunkOffsets[i]);
        parts.push(zlib.inflateRawSync(compBuf.subarray(0, n), { finishFlush: zlib.constants.Z_SYNC_FLUSH, maxOutputLength: chlen }));
      }
      const joined = parts.length === 1 ? parts[0] : Buffer.concat(parts);
      const relStart = offset - firstChunk * chlen;
      return joined.subarray(relStart, relStart + size);
    } finally {
      fs.closeSync(fd);
    }
  }

  // Fallback for plain gzipped `.dict.dz` without dictzip RA extra header (only small files).
  if (dict.dictSize > MAX_PLAIN_DICT_FALLBACK_BYTES) return Buffer.alloc(0);
  if (plainGzipCache?.dict !== dict) {
    const full = fs.promises.readFile(dict.dictPath)
      .then(data => gunzip(data, { maxOutputLength: MAX_PLAIN_DICT_FALLBACK_BYTES }));
    plainGzipCache = { dict, full };
  }
  const full = await plainGzipCache.full;
  return full.subarray(offset, offset + size);
}

function cleanDefinitionText(raw, typeCode) {
  let s = String(raw || '');
  if (typeCode === 'h' || typeCode === 'x' || typeCode === 'g' || typeCode === 'k') {
    s = s
      .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(?:p|div|li|tr|dtrn|def|ex)>/gi, '\n')
      .replace(/<(?:[^<>"']|"[^"]*"|'[^']*')*>/g, '');
    s = decodeXmlEntities(s);
  }
  s = s
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (s.length > MAX_DEFINITION_CHARS) s = s.slice(0, MAX_DEFINITION_CHARS - 1) + '…';
  return s;
}

function parseDictPayload(buf, sameTypeSequence) {
  let transcription = '';
  const definitions = [];

  if (sameTypeSequence) {
    let pos = 0;
    for (let i = 0; i < sameTypeSequence.length && pos < buf.length; i += 1) {
      const code = sameTypeSequence[i];
      const isLast = i === sameTypeSequence.length - 1;
      let chunk;
      if (isLast) {
        chunk = buf.subarray(pos);
        pos = buf.length;
      } else if (code === code.toLowerCase()) {
        const zero = buf.indexOf(0, pos);
        if (zero < 0) {
          chunk = buf.subarray(pos);
          pos = buf.length;
        } else {
          chunk = buf.subarray(pos, zero);
          pos = zero + 1;
        }
      } else {
        if (pos + 4 > buf.length) break;
        const len = buf.readUInt32BE(pos);
        pos += 4;
        chunk = buf.subarray(pos, pos + len);
        pos += len;
      }
      if (code === 't') {
        transcription = chunk.toString('utf8').trim();
      } else if ('mlgxhk'.includes(code)) {
        const cleaned = cleanDefinitionText(chunk.toString('utf8'), code);
        if (cleaned) definitions.push(cleaned);
      }
    }
  } else {
    let pos = 0;
    while (pos < buf.length) {
      const code = String.fromCharCode(buf[pos]);
      pos += 1;
      let chunk;
      if (code === code.toLowerCase()) {
        const zero = buf.indexOf(0, pos);
        if (zero < 0) {
          chunk = buf.subarray(pos);
          pos = buf.length;
        } else {
          chunk = buf.subarray(pos, zero);
          pos = zero + 1;
        }
      } else {
        if (pos + 4 > buf.length) break;
        const len = buf.readUInt32BE(pos);
        pos += 4;
        chunk = buf.subarray(pos, pos + len);
        pos += len;
      }
      if (code === 't') {
        transcription = chunk.toString('utf8').trim();
      } else if ('mlgxhk'.includes(code)) {
        const cleaned = cleanDefinitionText(chunk.toString('utf8'), code);
        if (cleaned) definitions.push(cleaned);
      }
    }
  }

  return { transcription, definitions };
}

function walkIfoFiles(dir, out = [], depth = 0) {
  if (depth > 3 || !fs.existsSync(dir)) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkIfoFiles(full, out, depth + 1);
    else if (entry.isFile() && entry.name.toLowerCase().endsWith('.ifo')) out.push(full);
  }
  return out;
}

async function scanDictionaries(dir, previous) {
  const files = new Map();
  for (const ifoPath of walkIfoFiles(dir)) {
    try {
      const base = ifoPath.slice(0, -4);
      const idxPath = base + '.idx';
      const dzPath = base + '.dict.dz';
      const isDz = fs.existsSync(dzPath);
      const dictPath = isDz ? dzPath : base + '.dict';
      const stats = [ifoPath, idxPath, dictPath].map(file => fs.statSync(file, { throwIfNoEntry: false }));
      if (!stats.every(info => info?.isFile())) continue;
      const signature = JSON.stringify([dictPath, ...stats.flatMap(info => [info.size, info.mtimeMs])]);
      const cached = previous.get(ifoPath);
      if (cached?.signature === signature) {
        files.set(ifoPath, cached);
        continue;
      }
      const meta = parseIfo(ifoPath);
      const idx = meta && await buildSparseIdx(idxPath, meta.idxOffsetBits, stats[1].size);
      const dictionary = idx ? {
        id: path.relative(dir, base).replace(/\\/g, '/'),
        name: meta.bookName,
        wordCount: meta.wordCount,
        idxOffsetBits: meta.idxOffsetBits,
        sameTypeSequence: meta.sameTypeSequence,
        idxPath, dictPath, isDz, idx,
        dictSize: stats[2].size,
        dz: isDz ? parseDictzipHeader(dictPath) : null,
      } : null;
      files.set(ifoPath, { signature, dictionary });
    } catch {
      // Files can disappear during a dictionary update.
    }
  }
  return files;
}

function loadDictionaries() {
  const dir = getDictionariesDir();
  if (_cachedDir === dir && Date.now() - _cachedAt < SCAN_TTL_MS) return _cachedDicts;
  if (_scanPromise) return _scanPromise;
  const generation = _scanGeneration;
  _scanPromise = scanDictionaries(dir, _dictionaryFiles).then(files => {
    const loaded = [...files.values()].flatMap(({ dictionary }) => dictionary ? [dictionary] : []);
    loaded.sort((a, b) => a.name.localeCompare(b.name));
    if (generation === _scanGeneration) {
      _dictionaryFiles = files;
      _cachedDir = dir;
      _cachedAt = Date.now();
      _cachedDicts = loaded;
      if (!loaded.includes(plainGzipCache?.dict)) plainGzipCache = undefined;
    }
    return loaded;
  }).finally(() => {
    if (generation === _scanGeneration) _scanPromise = undefined;
  });
  return _scanPromise;
}

export async function getDictionaryStatus() {
  const dicts = await loadDictionaries();
  return {
    available: dicts.length > 0,
    count: dicts.length,
    dictionaries: dicts.map((d) => ({ id: d.id, name: d.name, wordCount: d.wordCount })),
  };
}

/**
 * Simple zero-dependency stem candidates when the exact inflected word is not a headword.
 */
function candidateWords(word) {
  const list = [word];
  const lower = word.toLowerCase();
  if (lower !== word) list.push(lower);
  if (/[^\x00-\x7f]/u.test(word)) list.push(lower.replace(/^./u, letter => letter.toUpperCase()), word.toUpperCase());
  if (/^[a-z]+$/.test(lower) && lower.length >= 4) {
    if (lower.endsWith('ies') && lower.length >= 5) list.push(lower.slice(0, -3) + 'y');
    if (lower.endsWith('es') && lower.length >= 4) list.push(lower.slice(0, -2));
    if (lower.endsWith('s') && !lower.endsWith('ss')) list.push(lower.slice(0, -1));
    if (lower.endsWith('ed') && lower.length >= 5) {
      list.push(lower.slice(0, -2));
      list.push(lower.slice(0, -1));
    }
    if (lower.endsWith('ing') && lower.length >= 6) {
      list.push(lower.slice(0, -3));
      list.push(lower.slice(0, -3) + 'e');
    }
  }
  return [...new Set(list)];
}

export async function lookupLocalDictionary(rawWord) {
  const word = normalizeDictionaryWord(rawWord);
  if (!word) return null;
  const dicts = await loadDictionaries();
  const entries = [];
  const candidates = candidateWords(word);

  for (const dict of dicts) {
    if (entries.length >= MAX_TOTAL_ENTRIES) break;
    let matches = [];
    for (const candidate of candidates) {
      try {
        matches = findIdxMatches(dict, candidate);
        if (matches.length) break;
      } catch {
        break;
      }
    }
    for (const match of matches) {
      if (entries.length >= MAX_TOTAL_ENTRIES) break;
      try {
        const bytes = await readDictBytes(dict, match.dataOffset, match.dataSize);
        const { transcription, definitions } = parseDictPayload(bytes, dict.sameTypeSequence);
        if (!definitions.length) continue;
        entries.push({
          dictionary: dict.name,
          headword: match.word,
          ...(transcription ? { transcription } : {}),
          definitions,
        });
      } catch {
        /* skip unreadable entry */
      }
    }
  }

  return { word, available: dicts.length > 0, entries };
}
