/**
 * Индексатор источников типа `metabib`: потоковый JSONL (.jsonl, .jsonl.gz,
 * .jsonl.zst, .zip с .jsonl внутри) → существующая схема books/book_genres/FTS.
 * Файл читается построчно через readline; в памяти держится только текущий батч.
 */
import fs from 'node:fs';
import Database from 'better-sqlite3';
import path from 'node:path';
import zlib from 'node:zlib';
import readline from 'node:readline';
import unzipper from 'unzipper';
import {
  db,
  getMeta,
  setMeta,
  updateSourceBookCount,
  updateSourceIndexedAt,
  reattachDetachedUserData,
  stashUserDataRefsForSource,
  runWithForeignKeysOff,
  beginExclusiveOperation,
  endExclusiveOperation,
  getSuppressedBookIds
} from './db.js';
import {
  buildScopedBookId,
  enrichBookRow,
  normalizeText,
  bumpIndexNewBooks
} from './inpx.js';
import { prepareBookCatalogWriter } from './index-book-writer.js';
import { invalidateCoverThumbCachesMany } from './services/cover.js';
import { resolvePendingFavorites } from './services/pending-favorites.js';
import { logSystemEvent } from './services/system-events.js';

const MAX_METABIB_LINE_CHARS = 1024 * 1024;
const METABIB_BATCH_SIZE = 500;
const MAX_INVALID_SAMPLES = 20;

export const METABIB_FORMATS = ['.jsonl', '.jsonl.gz', '.jsonl.zst', '.zip'];

/** Быстрая проверка пути для админского probe: расширение JSONL* или ZIP с .jsonl внутри. */
export async function isMetabibFilePath(filePath) {
  const lower = String(filePath || '').toLowerCase();
  if (lower.endsWith('.jsonl') || lower.endsWith('.jsonl.gz') || lower.endsWith('.jsonl.zst')
      || lower.endsWith('.gz') || lower.endsWith('.zst')) return true;
  if (!lower.endsWith('.zip')) return false;
  try {
    const directory = await unzipper.Open.file(filePath);
    return (directory.files || []).some((entry) => entry.type !== 'Directory'
      && /\.jsonl$/i.test(String(entry.path || ''))
      && !/(^|\/)(?:__MACOSX|\.)/i.test(String(entry.path || '').replace(/\\/g, '/')));
  } catch {
    return false;
  }
}

function metabibError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function listValue(value) {
  if (Array.isArray(value)) {
    return value.map((item) => {
      if (item && typeof item === 'object') return String(item.name ?? item.displayName ?? item.title ?? '');
      return String(item ?? '');
    }).map((item) => normalizeText(item)).filter(Boolean).join(':');
  }
  return normalizeText(value ?? '');
}

function boolInt(value) {
  if (value === true) return 1;
  if (value === false || value == null) return 0;
  const s = String(value).trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'yes' ? 1 : 0;
}

/**
 * Привести JSONL-запись к строке books (enrichBookRow применит сортировочные поля).
 * Возвращает `{ row }` или `{ error }`; никогда не бросает.
 */
export function mapMetabibRecord(record, { sourceId = null } = {}) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return { error: 'record is not a JSON object' };
  }
  const title = normalizeText(record.title ?? '');
  if (!title) return { error: 'missing title' };
  const libId = normalizeText(record.libid ?? record.lib_id ?? record.libId ?? '');
  let archiveName = normalizeText(record.archive ?? record.archive_name ?? record.archiveName ?? '')
    .replace(/\\/g, '/');
  let fileName = normalizeText(record.file ?? record.file_name ?? record.fileName ?? '')
    .replace(/\\/g, '/');
  let ext = normalizeText(record.ext ?? '').toLowerCase().replace(/^\.+/, '');
  if (!ext && fileName) ext = path.posix.extname(fileName).slice(1).toLowerCase();
  if (!ext) ext = 'fb2';
  const suffix = `.${ext}`;
  if (fileName.toLowerCase().endsWith(suffix)) fileName = fileName.slice(0, -suffix.length);
  if (!libId && !fileName) return { error: 'missing libid/file' };

  const authorsRaw = record.authors ?? record.author ?? '';
  const authors = Array.isArray(authorsRaw)
    ? authorsRaw.map((item) => (item && typeof item === 'object'
      ? String(item.name ?? item.displayName ?? item.title ?? '')
      : String(item ?? ''))).map(normalizeText).filter(Boolean).join(':')
    : normalizeText(authorsRaw);
  const genres = listValue(record.genres ?? record.genre ?? '');
  const series = normalizeText(record.series ?? '');
  const seriesNo = normalizeText(record.series_no ?? record.seriesNo ?? record.serno ?? '');
  const lang = normalizeText(record.lang ?? record.language ?? '').toLowerCase();
  const date = normalizeText(record.date ?? record.year ?? '');
  const sizeNum = Number(record.size ?? 0);
  const size = Number.isFinite(sizeNum) && sizeNum > 0 ? Math.trunc(sizeNum) : 0;
  const libRateNum = Number(record.lib_rate ?? record.libRate ?? 0);
  const keywords = listValue(record.keywords ?? '');
  const deleted = boolInt(record.deleted);
  const rawId = libId || fileName || archiveName;
  const id = buildScopedBookId({ rawId, sourceId, archiveName, fileName, ext });
  if (!id) return { error: 'empty book id' };
  return {
    row: {
      id,
      title,
      authors,
      genres,
      series,
      seriesNo,
      fileName,
      archiveName,
      size,
      libId,
      deleted,
      ext,
      date,
      lang,
      keywords,
      libRate: Number.isFinite(libRateNum) ? libRateNum : 0
    }
  };
}

/** Потоковое чтение строк из поддерживаемых форматов metabib. */
export async function* iterateMetabibLines(filePath) {
  const lower = String(filePath || '').toLowerCase();
  if (lower.endsWith('.zip')) {
    const directory = await unzipper.Open.file(filePath);
    const entries = (directory.files || [])
      .filter((entry) => entry.type !== 'Directory' && /\.jsonl$/i.test(String(entry.path || ''))
        && !/(^|\/)(?:__MACOSX|\.)/i.test(String(entry.path || '').replace(/\\/g, '/')))
      .sort((a, b) => String(a.path).localeCompare(String(b.path)));
    if (!entries.length) {
      throw metabibError('METABIB_NO_JSONL', 'Metabib ZIP archive contains no .jsonl entry');
    }
    for (const entry of entries) {
      const stream = entry.stream();
      const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
      try {
        for await (const line of rl) yield line;
      } finally {
        rl.close();
        try { stream.destroy(); } catch { /* ignore */ }
      }
    }
    return;
  }
  if (!lower.endsWith('.jsonl') && !lower.endsWith('.jsonl.gz') && !lower.endsWith('.jsonl.zst')
      && !lower.endsWith('.gz') && !lower.endsWith('.zst')) {
    throw metabibError(
      'METABIB_UNSUPPORTED_FORMAT',
      'Unsupported metabib source format; expected .jsonl, .jsonl.gz, .jsonl.zst or .zip with .jsonl inside'
    );
  }
  const input = fs.createReadStream(filePath);
  let stream = input;
  if (lower.endsWith('.gz')) {
    stream = stream.pipe(zlib.createGunzip());
  } else if (lower.endsWith('.zst')) {
    if (typeof zlib.createZstdDecompress !== 'function') {
      stream.destroy();
      throw metabibError(
        'METABIB_ZSTD_UNSUPPORTED',
        'Metabib .jsonl.zst requires zlib.createZstdDecompress (Node.js 24+)'
      );
    }
    stream = stream.pipe(zlib.createZstdDecompress());
  }
  if (stream !== input) input.on('error', (err) => stream.destroy(err));
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) yield line;
  } finally {
    rl.close();
    input.destroy();
    try { stream.destroy(); } catch { /* ignore */ }
  }
}

function deleteBooksByIds(sourceId, ids) {
  if (!ids.length) return;
  const stmts = ['book_details_cache', 'book_reviews', 'book_authors', 'book_series', 'book_genres', 'book_files']
    .map((table) => {
      try { return db.prepare(`DELETE FROM ${table} WHERE book_id = ?`); } catch { return null; }
    });
  const delBook = db.prepare('DELETE FROM books WHERE id = ? AND source_id = ?');
  const CHUNK = 500;
  for (let i = 0; i < ids.length; i += CHUNK) {
    const slice = ids.slice(i, i + CHUNK);
    runWithForeignKeysOff(() => db.transaction(() => {
      for (const id of slice) {
        for (const stmt of stmts) if (stmt) stmt.run(id);
        delBook.run(id, sourceId);
      }
    })());
  }
}

/**
 * @param {{ id: number, path: string }} source
 * @param {{ incremental?: boolean, onProgress?: Function, control?: {waitIfPaused?: Function, throwIfCancelled?: Function} }} options
 */
export async function indexMetabib(source, { incremental = true, onProgress = null, control = null } = {}) {
  const filePath = path.resolve(String(source?.path || ''));
  let stat;
  try {
    stat = await fs.promises.stat(filePath);
  } catch (error) {
    throw new Error(`Metabib file not found: ${filePath}`);
  }
  if (!stat.isFile()) throw new Error(`Metabib source is not a file: ${filePath}`);
  const fingerprint = `${Math.trunc(stat.mtimeMs)}:${stat.size}`;
  const fingerprintKey = `metabib_fp_${source.id}`;
  const previousFingerprint = getMeta(fingerprintKey) || '';
  if (incremental && source.lastIndexedAt && previousFingerprint === fingerprint) {
    return {
      imported: 0,
      skipped: 0,
      unchanged: true,
      diagnostics: { totalLines: 0, parsedRows: 0, importedRows: 0, invalidLines: 0, deletedRows: 0 }
    };
  }
  const waitIfPaused = async () => {
    if (typeof control?.waitIfPaused === 'function') await control.waitIfPaused();
  };
  const throwIfCancelled = () => {
    if (typeof control?.throwIfCancelled === 'function') control.throwIfCancelled();
  };

  const diagnostics = {
    totalLines: 0,
    parsedRows: 0,
    importedRows: 0,
    invalidLines: 0,
    deletedRows: 0,
    suppressedRows: 0,
    invalidSamples: []
  };
  const fullReplace = !incremental || !previousFingerprint || !source.lastIndexedAt;
  const sourceLabel = source.name || `metabib #${source.id}`;
  const label = path.basename(filePath);
  beginExclusiveOperation('indexing');
  let staging;
  const seenTable = `_metabib_seen_${Number(source.id)}`;
  try {
    logSystemEvent('info', 'index', 'metabib index started', {
      sourceId: source.id, name: sourceLabel, path: filePath, incremental: !fullReplace, fingerprint
    });
    // Validate the entire input (including compressed stream trailers) before touching live rows.
    // The main connection uses temp_store=MEMORY. Keep bulky payloads in a disposable disk database.
    staging = new Database('');
    staging.exec('CREATE TABLE staged (id TEXT PRIMARY KEY, payload TEXT); BEGIN');
    const stage = staging.prepare('INSERT OR REPLACE INTO staged(id, payload) VALUES (?, ?)');
    db.exec(`CREATE TEMP TABLE ${seenTable} (id TEXT PRIMARY KEY)`);
    const seen = db.prepare(`INSERT OR IGNORE INTO ${seenTable}(id) VALUES (?)`);
    const writer = prepareBookCatalogWriter();
    const existingStmt = db.prepare('SELECT 1 FROM books WHERE id = ? LIMIT 1');
    const deleteDetailsStmt = db.prepare('DELETE FROM book_details_cache WHERE book_id = ?');
    const suppressedIds = getSuppressedBookIds();
    let batch = [];
    let lineNumber = 0;
    let lastProgress = Date.now();

    const changedIds = [];
    const flush = () => {
      if (!batch.length) return;
      const rows = batch;
      batch = [];
      db.transaction(() => {
        for (const row of rows) {
          row.sourceId = source.id;
          const existed = Boolean(existingStmt.get(row.id));
          if (existed) {
            changedIds.push(row.id);
            deleteDetailsStmt.run(row.id);
          }
          writer.upsertBook(row);
          writer.unlinkAuthors(row.id);
          writer.unlinkSeries(row.id);
          writer.unlinkGenres(row.id);
          writer.linkFacets(row);
          if (!fullReplace && !existed && !row.deleted) bumpIndexNewBooks();
          diagnostics.importedRows += 1;
        }
      }).immediate();
    };

    for await (const rawLine of iterateMetabibLines(filePath)) {
      throwIfCancelled();
      await waitIfPaused();
      lineNumber += 1;
      diagnostics.totalLines += 1;
      if (lineNumber % 2000 === 0) {
        await new Promise((resolve) => setImmediate(resolve));
        onProgress?.({
          processed: lineNumber,
          total: 0,
          imported: diagnostics.parsedRows,
          currentArchive: `${sourceLabel}: ${label} — строк ${lineNumber}`
        });
      }
      const line = String(rawLine || '').replace(/^\uFEFF/, '').trim();
      if (!line) continue;
      if (line.length > MAX_METABIB_LINE_CHARS) {
        diagnostics.invalidLines += 1;
        if (diagnostics.invalidSamples.length < MAX_INVALID_SAMPLES) {
          diagnostics.invalidSamples.push({ line: lineNumber, reason: `line exceeds ${MAX_METABIB_LINE_CHARS} chars` });
        }
        console.warn(`[metabib] ${label}:${lineNumber}: skipped line longer than ${MAX_METABIB_LINE_CHARS} chars`);
        continue;
      }
      let record;
      try {
        record = JSON.parse(line);
      } catch (error) {
        diagnostics.invalidLines += 1;
        if (diagnostics.invalidSamples.length < MAX_INVALID_SAMPLES) {
          diagnostics.invalidSamples.push({ line: lineNumber, reason: 'invalid JSON' });
        }
        console.warn(`[metabib] ${label}:${lineNumber}: invalid JSON skipped (${String(error.message || error).slice(0, 120)})`);
        continue;
      }
      const mapped = mapMetabibRecord(record, { sourceId: source.id });
      if (!mapped.row) {
        diagnostics.invalidLines += 1;
        if (diagnostics.invalidSamples.length < MAX_INVALID_SAMPLES) {
          diagnostics.invalidSamples.push({ line: lineNumber, reason: mapped.error });
        }
        console.warn(`[metabib] ${label}:${lineNumber}: ${mapped.error} skipped`);
        continue;
      }
      diagnostics.parsedRows += 1;
      const row = mapped.row;
      if (row.deleted) diagnostics.deletedRows += 1;
      seen.run(row.id);
      if (suppressedIds.has(row.id)) {
        diagnostics.suppressedRows += 1;
        continue;
      }
      stage.run(row.id, JSON.stringify(row));
      if (Date.now() - lastProgress > 500) {
        lastProgress = Date.now();
        onProgress?.({
          processed: lineNumber,
          total: 0,
          imported: diagnostics.parsedRows,
          currentArchive: `${sourceLabel}: ${label} — проверено ${diagnostics.parsedRows}`
        });
      }
    }
    throwIfCancelled();
    if (!diagnostics.parsedRows && (diagnostics.invalidLines ||
        db.prepare('SELECT 1 FROM books WHERE source_id = ? LIMIT 1').get(source.id))) {
      throw metabibError('METABIB_EMPTY', 'Metabib source contains no valid records');
    }
    staging.exec('COMMIT');
    setMeta(fingerprintKey, '');
    const staged = staging.prepare('SELECT rowid, payload FROM staged WHERE rowid > ? ORDER BY rowid LIMIT ?');
    let cursor = 0;
    for (;;) {
      throwIfCancelled();
      await waitIfPaused();
      const rows = staged.all(cursor, METABIB_BATCH_SIZE);
      if (!rows.length) break;
      batch = rows.map(({ payload }) => enrichBookRow(JSON.parse(payload)));
      flush();
      cursor = rows.at(-1).rowid;
      await new Promise((resolve) => setImmediate(resolve));
    }

    if (changedIds.length) await invalidateCoverThumbCachesMany(changedIds);
    // A malformed line could be the only reference to an existing book.
    if (!diagnostics.invalidLines) {
      const staleIds = db.prepare(
        `SELECT id FROM books WHERE source_id = ? AND id NOT IN (SELECT id FROM ${seenTable})`
      ).all(source.id).map((row) => row.id);
      if (staleIds.length) {
        stashUserDataRefsForSource(source.id);
        deleteBooksByIds(source.id, staleIds);
        await invalidateCoverThumbCachesMany(staleIds, { clearGlobalDiskDir: false });
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
    updateSourceBookCount(source.id);
    updateSourceIndexedAt(source.id);
    reattachDetachedUserData(source.id);
    resolvePendingFavorites();
    setMeta(fingerprintKey, fingerprint);
    logSystemEvent('info', 'index', 'metabib index completed', {
      sourceId: source.id,
      name: sourceLabel,
      imported: diagnostics.importedRows,
      parsed: diagnostics.parsedRows,
      invalid: diagnostics.invalidLines,
      fullReplace
    });
    return {
      imported: diagnostics.importedRows,
      skipped: diagnostics.invalidLines,
      unchanged: false,
      diagnostics
    };
  } finally {
    staging?.close();
    try { db.exec(`DROP TABLE IF EXISTS temp.${seenTable}`); } catch { /* ignore */ }
    endExclusiveOperation('indexing');
  }
}
