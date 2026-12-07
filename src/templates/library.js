/**
 * Library template functions: home, catalog, browse, book detail, favorites, shelves, reader, profile.
 * Thin re-export facade over thematic modules in ./library/.
 */
export { renderHome } from './library/home.js';
export { renderSearchOverview, renderCatalog, renderLibraryView } from './library/catalog.js';
export { renderBook, renderFavorites } from './library/book.js';
export {
  renderBrowsePage,
  renderFacetBooks,
  renderAuthorCoverFan,
  renderAuthorFacetPage,
  renderAuthorOutsideSeriesPage
} from './library/facets.js';
export {
  renderShelves,
  renderCollections,
  renderCollection,
  renderShelfDetail
} from './library/shelves.js';
export { renderReader } from './library/reader.js';
export {
  renderReaderBookmarksPage,
  renderReaderNotesPage,
  renderMyLibrary,
  renderYearReviewBody,
  renderProfile,
  renderProfileSettings
} from './library/profile.js';
