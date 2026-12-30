/**
 * Дочерний процесс: пересчёт book_count в authors / series_catalog / genres_catalog.
 *
 * Зачем отдельный процесс: три GROUP BY по active_books на 700k+ книгах занимают
 * 20–50 с каждый. В основном потоке better-sqlite3 это блокирует event loop —
 * веб, OPDS и Android-клиент не получают ни одного ответа минуту и больше.
 *
 * Здесь тяжёлая часть (GROUP BY) — это чтение во временную таблицу; в WAL оно не
 * мешает ни читателям, ни писателю в основном потоке. Затем UPDATE идёт чанками по
 * id, чтобы write lock держался миллисекунды, а не десятки секунд.
 */
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { serveJob } from './background-process.js';
import Database from 'better-sqlite3';

/* kind — ключ строк catalog_lang_counts (CATALOG_LANG_KIND в db.js). */
const TARGETS = [
  { stage: 'catalog_authors', table: 'authors', link: 'book_authors', key: 'author_id', kind: 1 },
  { stage: 'catalog_series', table: 'series_catalog', link: 'book_series', key: 'series_id', kind: 2 },
  { stage: 'catalog_genres', table: 'genres_catalog', link: 'book_genres', key: 'genre_id', kind: 3 }
];
const CHUNK_IDS = 2500;
const CHUNK_YIELD_MS = 5;

async function recount(db, { table, link, key, kind }) {
  db.exec('DROP TABLE IF EXISTS temp.cnt');
  db.exec('DROP TABLE IF EXISTS temp.cnt_lang');
  db.exec('CREATE TEMP TABLE cnt (id INTEGER PRIMARY KEY, cnt INTEGER NOT NULL)');
  db.exec('CREATE TEMP TABLE cnt_lang (id INTEGER NOT NULL, lang TEXT NOT NULL, cnt INTEGER NOT NULL, PRIMARY KEY (id, lang)) WITHOUT ROWID');
  /* Чтение: не блокирует другие соединения в WAL. Один проход с разбивкой по языку —
     из него же и общий book_count, и счётчики для списков с языками профиля. */
  db.exec(`
    INSERT INTO temp.cnt_lang (id, lang, cnt)
    SELECT l.${key}, COALESCE(b.lang, ''), COUNT(*) FROM ${link} l
    JOIN active_books b ON b.id = l.book_id
    GROUP BY l.${key}, COALESCE(b.lang, '')
  `);
  db.exec('INSERT INTO temp.cnt (id, cnt) SELECT id, SUM(cnt) FROM temp.cnt_lang GROUP BY id');
  const range = db.prepare(`SELECT MIN(id) AS lo, MAX(id) AS hi FROM ${table}`).get();
  if (range?.lo == null) {
    db.transaction(() => {
      db.prepare('DELETE FROM catalog_lang_counts WHERE kind = ?').run(kind);
    }).immediate();
    db.exec('DROP TABLE temp.cnt');
    db.exec('DROP TABLE temp.cnt_lang');
    return;
  }
  const update = db.prepare(`
    UPDATE ${table}
    SET book_count = COALESCE((SELECT c.cnt FROM temp.cnt c WHERE c.id = ${table}.id), 0)
    WHERE id BETWEEN ? AND ?
      AND book_count IS NOT COALESCE((SELECT c.cnt FROM temp.cnt c WHERE c.id = ${table}.id), 0)
  `);
  const dropLang = db.prepare('DELETE FROM catalog_lang_counts WHERE kind = ? AND id BETWEEN ? AND ?');
  const fillLang = db.prepare(`
    INSERT INTO catalog_lang_counts (kind, id, lang, book_count)
    SELECT ?, id, lang, cnt FROM temp.cnt_lang WHERE id BETWEEN ? AND ?
  `);
  const replaceChunk = db.transaction((lo, hi) => {
    update.run(lo, hi);
    dropLang.run(kind, lo, hi);
    fillLang.run(kind, lo, hi);
  });
  for (let from = Number(range.lo); from <= Number(range.hi); from += CHUNK_IDS) {
    replaceChunk.immediate(from, from + CHUNK_IDS - 1);
    await delay(CHUNK_YIELD_MS);
  }
  /* Строки удалённых из каталога id (вне диапазона текущей таблицы). */
  db.transaction(() => {
    db.prepare('DELETE FROM catalog_lang_counts WHERE kind = ? AND (id < ? OR id > ?)').run(kind, Number(range.lo), Number(range.hi));
  }).immediate();
  db.exec('DROP TABLE temp.cnt');
  db.exec('DROP TABLE temp.cnt_lang');
}

async function recountAuthorAliases(db) {
  db.exec('DROP TABLE IF EXISTS temp.author_alias_stats');
  db.exec(`
    CREATE TEMP TABLE author_alias_stats (
      id INTEGER PRIMARY KEY,
      is_preferred INTEGER NOT NULL,
      alias_book_count INTEGER NOT NULL
    )
  `);
  /* Compute preferred alias row and summed alias book count per non-empty search_name group
     among active authors (book_count > 0), matching preferredAuthorRowSql / authorAliasBookCountSql. */
  db.exec(`
    INSERT INTO temp.author_alias_stats (id, is_preferred, alias_book_count)
    SELECT
      id,
      CASE
        WHEN search_name IS NULL OR TRIM(search_name) = '' THEN 1
        WHEN ROW_NUMBER() OVER (
          PARTITION BY search_name
          ORDER BY book_count DESC, LENGTH(name) DESC, id ASC
        ) = 1 THEN 1
        ELSE 0
      END AS is_preferred,
      CASE
        WHEN search_name IS NULL OR TRIM(search_name) = '' THEN book_count
        ELSE SUM(book_count) OVER (PARTITION BY search_name)
      END AS alias_book_count
    FROM authors
    WHERE book_count > 0
  `);
  const range = db.prepare('SELECT MIN(id) AS lo, MAX(id) AS hi FROM authors').get();
  if (range?.lo != null) {
    const update = db.prepare(`
      UPDATE authors
      SET
        is_preferred = COALESCE((SELECT s.is_preferred FROM temp.author_alias_stats s WHERE s.id = authors.id), 0),
        alias_book_count = COALESCE((SELECT s.alias_book_count FROM temp.author_alias_stats s WHERE s.id = authors.id), 0)
      WHERE id BETWEEN ? AND ?
        AND (
          is_preferred IS NOT COALESCE((SELECT s.is_preferred FROM temp.author_alias_stats s WHERE s.id = authors.id), 0)
          OR alias_book_count IS NOT COALESCE((SELECT s.alias_book_count FROM temp.author_alias_stats s WHERE s.id = authors.id), 0)
        )
    `);
    const updateChunk = db.transaction((lo, hi) => {
      update.run(lo, hi);
    });
    for (let from = Number(range.lo); from <= Number(range.hi); from += CHUNK_IDS) {
      updateChunk.immediate(from, from + CHUNK_IDS - 1);
      await delay(CHUNK_YIELD_MS);
    }
  }
  db.exec('DROP TABLE temp.author_alias_stats');
}

function hasTable(db, tableName) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?").get(tableName));
}

function tableColumns(db, tableName) {
  try {
    return new Set(db.prepare(`PRAGMA table_info(${tableName})`).all().map((col) => col.name));
  } catch {
    return new Set();
  }
}

async function recountSeriesCovers(db) {
  const seriesCols = tableColumns(db, 'series_catalog');
  if (!seriesCols.has('cover_book_id')) return false;
  const bsCols = tableColumns(db, 'book_series');
  const bookCols = tableColumns(db, 'active_books');
  const seriesNoExpr = bsCols.has('series_no')
    ? 'bs.series_no'
    : (bookCols.has('series_no') ? 'b.series_no' : "''");
  const titleTieExpr = bookCols.has('title') ? 'b.title, b.id' : 'b.id';

  db.exec('DROP TABLE IF EXISTS temp.series_cover_pick');
  db.exec(`
    CREATE TEMP TABLE series_cover_pick (
      id INTEGER PRIMARY KEY,
      cover_book_id TEXT
    )
  `);
  /* Lowest series_no first, unnumbered last, tie-break by title and id — matches opdsSeriesCoverBookId. */
  db.exec(`
    INSERT INTO temp.series_cover_pick (id, cover_book_id)
    SELECT series_id, book_id
    FROM (
      SELECT
        bs.series_id AS series_id,
        bs.book_id AS book_id,
        ROW_NUMBER() OVER (
          PARTITION BY bs.series_id
          ORDER BY (${seriesNoExpr} IS NULL OR ${seriesNoExpr} = ''), CAST(${seriesNoExpr} AS INTEGER), ${titleTieExpr}
        ) AS rn
      FROM book_series bs
      JOIN active_books b ON b.id = bs.book_id
    )
    WHERE rn = 1
  `);
  const range = db.prepare('SELECT MIN(id) AS lo, MAX(id) AS hi FROM series_catalog').get();
  if (range?.lo != null) {
    const update = db.prepare(`
      UPDATE series_catalog
      SET cover_book_id = (SELECT p.cover_book_id FROM temp.series_cover_pick p WHERE p.id = series_catalog.id)
      WHERE id BETWEEN ? AND ?
        AND cover_book_id IS NOT (SELECT p.cover_book_id FROM temp.series_cover_pick p WHERE p.id = series_catalog.id)
    `);
    const updateChunk = db.transaction((lo, hi) => {
      update.run(lo, hi);
    });
    for (let from = Number(range.lo); from <= Number(range.hi); from += CHUNK_IDS) {
      updateChunk.immediate(from, from + CHUNK_IDS - 1);
      await delay(CHUNK_YIELD_MS);
    }
  }
  db.exec('DROP TABLE temp.series_cover_pick');
  return true;
}

serveJob(async (workerData, report) => {
  let db;
  try {
    db = new Database(workerData.dbPath, { timeout: 30000 });
    db.pragma('busy_timeout = 30000');
    db.pragma('wal_autocheckpoint = 0');
    db.pragma(workerData.lowMemory ? 'temp_store = FILE' : 'temp_store = MEMORY');
    db.pragma(workerData.lowMemory ? 'cache_size = -16384' : 'cache_size = -65536');
    const upsertMeta = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    const build = randomUUID();
    /* Mark counts unready before mutating chunks so a mid-run crash never leaves
       half-updated catalog_lang_counts / author alias stats marked ready. */
    db.transaction(() => {
      upsertMeta.run('catalog_lang_counts_ready', '0');
      upsertMeta.run('authors_alias_counts_ready', '0');
      upsertMeta.run('series_cover_book_ids_ready', build);
      upsertMeta.run('opds_title_prefix_counts_ready', build);
    }).immediate();
    const timings = {};
    let seriesCoversComputed = false;
    for (const target of TARGETS) {
      report(target.stage);
      const t0 = Date.now();
      await recount(db, target);
      if (target.table === 'authors') {
        const ta = Date.now();
        await recountAuthorAliases(db);
        timings.author_aliases = Date.now() - ta;
      } else if (target.table === 'series_catalog') {
        const ts = Date.now();
        seriesCoversComputed = await recountSeriesCovers(db);
        timings.series_covers = Date.now() - ts;
      }
      timings[target.table] = Date.now() - t0;
    }
    /* kind 0 = books per language (id 0): the «Языки» list and the language facet totals read it instead of a
       GROUP BY over every visible book (1.3 s) */
    report('catalog_languages');
    const tl = Date.now();
    const canPrecomputeTitlePrefixes = hasTable(db, 'opds_title_prefix_counts') && tableColumns(db, 'active_books').has('title_search');
    db.exec(`CREATE TEMP TABLE temp.cnt_lang_totals AS
      SELECT COALESCE(lang, '') AS lang, COUNT(*) AS book_count
      FROM active_books GROUP BY COALESCE(lang, '')`);
    if (canPrecomputeTitlePrefixes) {
      db.exec(`CREATE TEMP TABLE temp.cnt_title_prefixes AS
        SELECT COALESCE(SUBSTR(title_search, 1, 1), '') AS prefix, COUNT(*) AS book_count
        FROM active_books GROUP BY COALESCE(SUBSTR(title_search, 1, 1), '')`);
    }
    db.transaction(() => {
      db.exec('DELETE FROM catalog_lang_counts WHERE kind = 0');
      db.exec(`INSERT INTO catalog_lang_counts (kind, id, lang, book_count)
        SELECT 0, 0, lang, book_count FROM temp.cnt_lang_totals`);
      if (canPrecomputeTitlePrefixes) {
        db.exec('DELETE FROM opds_title_prefix_counts');
        db.exec(`INSERT INTO opds_title_prefix_counts (prefix, book_count)
          SELECT prefix, book_count FROM temp.cnt_title_prefixes`);
      }
    }).immediate();
    db.exec('DROP TABLE temp.cnt_lang_totals');
    if (canPrecomputeTitlePrefixes) db.exec('DROP TABLE temp.cnt_title_prefixes');
    timings.languages = Date.now() - tl;
    const excludedLangs = db.prepare("SELECT value FROM settings WHERE key = 'excluded_languages'").get()?.value || '';
    db.transaction(() => {
      upsertMeta.run('catalog_lang_counts_ready', '1');
      upsertMeta.run('catalog_lang_counts_live', '1');
      upsertMeta.run('catalog_lang_counts_excluded', String(excludedLangs));
      upsertMeta.run('authors_alias_counts_ready', '1');
      const publish = db.prepare('UPDATE meta SET value = ? WHERE key = ? AND value = ?');
      publish.run(seriesCoversComputed ? '1' : '0', 'series_cover_book_ids_ready', build);
      publish.run(canPrecomputeTitlePrefixes ? '1' : '0', 'opds_title_prefix_counts_ready', build);
    }).immediate();
    /* Close before "done": the parent starts the stats snapshot immediately, and
       close() still holds the file. That wait has no timeout and never finishes. */
    return timings;
  } finally {
    db?.close();
  }
});
