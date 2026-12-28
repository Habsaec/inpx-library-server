import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareBookCatalogWriter } from '../src/index-book-writer.js';
import { initDb, db } from '../src/db.js';
import {
  parseLine, enrichBookRow, getBookWorkTitles, updateBookMetadata, searchBooks, searchCatalog
} from '../src/inpx.js';

const SEP = String.fromCharCode(4);

test('admin book metadata edit keeps canonical stemmed/genre search fields searchable', () => {
  initDb();
  db.exec('DELETE FROM books');
  const line = [
    'Садовников,Вадим,', 'sf:detective', 'Пешком над облаками', '', '', 'book-edit-search',
    '100', 'edit-search-1', '0', 'fb2', '2020-01-01', 'ru', '4', ''
  ].join(SEP);
  const row = enrichBookRow(parseLine(line, 'audit.zip'));
  db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort,
      series_sort, series_index, title_search, authors_search, series_search,
      genres_search, keywords_search, file_name, archive_name, size, lib_id, deleted,
      ext, date, lang, keywords, lib_rate, source_id
    ) VALUES (
      @id, @title, @authors, @genres, @series, @seriesNo, @titleSort, @authorSort,
      @seriesSort, @seriesIndex, @titleSearch, @authorsSearch, @seriesSearch,
      @genresSearch, @keywordsSearch, @fileName, @archiveName, @size, @libId, @deleted,
      @ext, @date, @lang, @keywords, @libRate, @sourceId
    )
  `).run({ ...row, sourceId: null });

  assert.equal(searchCatalog({ query: 'фантастика' }).total, 1, 'genre label finds enriched book before edit');
  assert.ok(searchBooks({ query: '=облак', field: 'all' }).items.some((b) => b.id === row.id), 'stem search works before edit');
  assert.ok(searchBooks({ query: '=садовник', field: 'all' }).items.some((b) => b.id === row.id), 'author stem search works before edit');

  assert.equal(updateBookMetadata(row.id, {
    title: row.title, authors: row.authors, series: row.series, seriesNo: row.seriesNo,
    genres: row.genres, lang: row.lang, date: row.date, keywords: row.keywords, libRate: '4'
  }), true);

  const saved = db.prepare('SELECT title_search, authors_search, genres_search FROM books WHERE id = ?').get(row.id);
  assert.equal(saved.title_search, row.titleSearch, 'edit keeps stemmed title tokens');
  assert.equal(saved.authors_search, row.authorsSearch, 'edit keeps per-author stemmed tokens');
  assert.equal(saved.genres_search, row.genresSearch, 'edit keeps raw + localized genre label tokens');
  assert.equal(searchCatalog({ query: 'фантастика' }).total, 1, 'edited book is still found by genre label');
  assert.ok(searchBooks({ query: '=облак', field: 'all' }).items.some((b) => b.id === row.id), 'edited book is still found by title stem');
  assert.ok(searchBooks({ query: '=садовник', field: 'all' }).items.some((b) => b.id === row.id), 'edited book is still found by author stem');
  assert.equal(searchBooks({ query: 'фантастика', field: 'genres' }).total, 1);

  const workTitles = ['Марсианские хроники', 'Солярис: эпилог', '  ', ' Марсианские хроники '];
  updateBookMetadata(row.id, { ...row, workTitles, series: ['Первая серия', 'Космическая библиотека'], seriesNo: ['2', '8'] });
  assert.equal(searchBooks({ query: 'Космическая библиотека', field: 'series' }).total, 1);
  const check = () => {
    assert.deepEqual(getBookWorkTitles(row.id), workTitles.slice(0, 2));
    for (const field of ['title', 'all']) {
      const found = searchBooks({ query: 'Марсианские хроники', field });
      assert.equal(found.total, 1, field);
      assert.equal(found.items[0].title, row.title);
    }
    assert.equal(searchCatalog({ query: 'Солярис' }).total, 1);
    assert.equal(searchBooks({ query: 'Солярис', field: 'authors' }).total, 0);
  };
  check();
  db.prepare('DELETE FROM books WHERE id = ?').run(row.id);
  prepareBookCatalogWriter().upsertBook({ ...row, sourceId: null, title: 'Source', authors: 'Other', series: 'Original' });
  check();
  assert.equal(searchBooks({ query: 'Космическая библиотека', field: 'series' }).total, 1);
  assert.equal(db.prepare('SELECT authors FROM books WHERE id=?').pluck().get(row.id), row.authors);
  updateBookMetadata(row.id, row);
  check();
  db.prepare('DELETE FROM books WHERE id = ?').run(row.id);
  prepareBookCatalogWriter().upsertBook({ ...row, sourceId: null });
  check();
  updateBookMetadata(row.id, { ...row, workTitles: [] });
  assert.equal(searchBooks({ query: 'Солярис', field: 'title' }).total, 0);
  assert.equal(searchCatalog({ query: 'Марсианские хроники' }).total, 0);
});
