import test from 'node:test';
import assert from 'node:assert/strict';

import * as inpx from '../src/inpx.js';
import * as inpxSearch from '../src/inpx-search.js';
import * as searchFilters from '../src/inpx-search-filters.js';
import * as searchShort from '../src/inpx-search-short.js';
import * as searchFts from '../src/inpx-search-fts.js';
import * as searchDidYouMean from '../src/inpx-search-didyoumean.js';
import * as indexControl from '../src/inpx-index-control.js';
import * as bookHydration from '../src/inpx-book-hydration.js';
import { stopQueryWorker } from '../src/services/query-pool.js';

test.after(async () => {
  await stopQueryWorker();
});

test('extracted inpx-search and inpx submodules expose expected exports', () => {
  for (const name of [
    'SELECTIVE_BROWSE_FILTER_RE',
    'GENRE_DRIVEN_BROWSE_MAX',
    'GENRE_DRIVEN_DEEP_MAX',
    'GENRE_DRIVEN_DEEP_OFFSET',
    'GENRE_DRIVEN_NARROWING_RE',
    'appendBookFilterSql',
    'browseWhere',
    'genreDrivenBrowse',
    'reverseOrderSql',
    'resolveTailFlip'
  ]) {
    assert.ok(name in searchFilters, `inpx-search-filters missing ${name}`);
  }

  for (const name of ['isShortPrefixQuery', 'buildShortPrefixSearchPlan']) {
    assert.equal(typeof searchShort[name], 'function', `inpx-search-short missing ${name}`);
  }

  for (const name of [
    'FTS_RANK_WINDOW',
    'ONLY_IDS_FAST_LIMIT',
    'FTS_BOOK_PAGE_COLUMNS',
    'FTS_COLUMN_PROP_MAP',
    'escapeFts5Token',
    'prepareSearchQueryInput',
    'buildBooksFtsMatchQuery',
    'buildTitleBoostExpr',
    'buildFtsDirectSql',
    'finalizeSearchBookPage',
    'tokenizeUnicode61',
    'phraseMatchesTokens',
    'buildJsFtsMatcher',
    'matchesJsFts',
    'titleHasOrderedTokens',
    'titleBoostRank',
    'compareSearchTie',
    'stripSearchRankFields',
    'sliceRankedFtsHits'
  ]) {
    assert.ok(name in searchFts, `inpx-search-fts missing ${name}`);
  }

  for (const name of [
    'TITLE_TOKEN_DICT_LIMIT',
    'TITLE_TOKEN_META_KEY',
    'levenshteinDistance',
    'rebuildTitleTokenDictionary',
    'ensureTitleTokenDictionaryLazy',
    'findDidYouMeanSuggestions'
  ]) {
    assert.ok(name in searchDidYouMean, `inpx-search-didyoumean missing ${name}`);
  }

  for (const name of [
    'INDEX_HEARTBEAT_INTERVAL_MS',
    'INDEX_HEARTBEAT_STALE_MS',
    'INDEX_HEARTBEAT_DEAD_OWNER_MS',
    'isProcessAlive',
    'isIndexLockStale',
    'isIndexCancelledError',
    'createInpxIndexControl'
  ]) {
    assert.ok(name in indexControl, `inpx-index-control missing ${name}`);
  }

  for (const name of [
    'SORT_NATURAL_DIR',
    'applyOrder',
    'resolveSort',
    'resolveBookAliasSort',
    'normalizeSeriesNo',
    'mapBookListRow',
    'attachSeriesListsToBooks',
    'normalizeBookId',
    'createInpxBookHydrationStore'
  ]) {
    assert.ok(name in bookHydration, `inpx-book-hydration missing ${name}`);
  }
});

test('inpx.js and inpx-search.js retain backward-compatible public exports', () => {
  assert.equal(typeof inpxSearch.createInpxSearchStore, 'function');
  assert.equal(typeof inpxSearch.BROWSE_FROM_PROJECTION, 'string');

  const requiredInpxExports = [
    'getBookById',
    'getBooksByIds',
    'normalizeBookId',
    'updateBookMetadata',
    'searchBooks',
    'searchBooksAsync',
    'searchCatalog',
    'searchCatalogAsync',
    'searchOverview',
    'buildSearchRecoveryHints',
    'findDidYouMeanSuggestions',
    'rebuildTitleTokenDictionary',
    'listSearchGenres',
    'listSearchGenresAsync',
    'warmBrowsePage',
    'warmBrowseTotal',
    'prewarmBrowseTotals',
    'invalidateBrowseTotalMemoForUser',
    'getDistinctLanguages',
    'getDistinctFormats',
    'bumpIndexNewBooks',
    'onIndexComplete',
    'requestIndexPause',
    'requestIndexResume',
    'requestIndexStop',
    'getIndexStatus',
    'parseLine',
    'enrichBookRow'
  ];
  for (const name of requiredInpxExports) {
    assert.equal(typeof inpx[name], 'function', `inpx.js missing export ${name}`);
  }
});

test('extracted pure helpers preserve core behavior', () => {
  assert.equal(searchShort.isShortPrefixQuery({ operator: 'prefix', value: 'ab' }, 'ab', 'all'), true);
  assert.equal(searchShort.isShortPrefixQuery({ operator: 'prefix', value: 'abc' }, 'abc', 'all'), false);
  assert.equal(searchShort.isShortPrefixQuery({ operator: '=', value: 'ab' }, 'ab', 'all'), false);

  const fts = searchFts.buildBooksFtsMatchQuery('title', 'Dune');
  assert.equal(fts?.mode, 'fts');
  assert.match(fts.match, /title_search:"dune"\*/);

  assert.deepEqual(searchFts.tokenizeUnicode61('Café-Hội_123'), ['cafe', 'hội', '123']);
  assert.equal(searchFts.titleBoostRank('dune messiah', 'dune', ['dune']), -2000);
  assert.equal(searchFts.titleBoostRank('dunes', 'dune', ['dune']), -1000);

  assert.equal(searchFilters.reverseOrderSql('b.title_sort ASC, b.id DESC'), 'b.title_sort DESC, b.id ASC');
  assert.deepEqual(searchFilters.resolveTailFlip(80, 20, 100, true), {
    empty: false,
    reversed: true,
    limit: 20,
    offset: 0
  });

  assert.equal(searchDidYouMean.levenshteinDistance('kitten', 'sitting'), 3);
  assert.equal(bookHydration.normalizeSeriesNo('0'), '');
  assert.equal(bookHydration.normalizeSeriesNo('3'), '3');
  assert.equal(bookHydration.normalizeBookId('a\uFFFDb'), 'a\0b');
  assert.equal(bookHydration.applyOrder('title_sort ASC, id DESC', 'desc'), 'title_sort DESC, id ASC');
  assert.equal(indexControl.isIndexCancelledError(new Error('Indexing cancelled by user')), true);
  assert.equal(indexControl.isIndexLockStale('', 123), true);
});
