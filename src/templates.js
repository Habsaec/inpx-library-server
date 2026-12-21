/**
 * Barrel re-export: all template functions from sub-modules.
 * Consumers import from this file to keep existing paths unchanged.
 */

// Shared state & helpers (public API)
export { setSiteName, getSiteName, setAllowAnonymousDownload, renderMaintenance } from './templates/shared.js';

// Auth templates
export { renderLogin, renderAdminLogin, renderRegister, renderForgotPassword, renderResetPassword } from './templates/auth.js';

// Library / browse templates
export {
  renderHome,
  renderCatalog,
  renderSearchOverview,
  renderLibraryView,
  renderBook,
  renderFavorites,
  renderBrowsePage,
  renderFacetBooks,
  renderAuthorFacetPage,
  renderAuthorOutsideSeriesPage,
  renderShelves,
  renderShelfDetail,
  renderReader,
  renderProfile,
  renderProfileSettings,
  renderMyLibrary,
  renderReaderBookmarksPage,
  renderReaderNotesPage
} from './templates/library.js';

// Admin templates
export {
  renderOperations,
  renderAdminUpdate,
  renderAdminUsers,
  renderAdminEvents,
  renderAdminContent,
  renderAdminDuplicates,
  renderAdminSources,
  renderAdminSmtp,
  renderAdminTelegram,
  renderAdminAppearance,
  renderAdminAppearanceTheme,
  renderAdminHelp
} from './templates/admin.js';

// OPDS templates
export {
  renderOpdsRoot,
  renderOpdsOpenSearch,
  renderOpdsSectionFeed,
  renderOpdsBooksFeed,
  renderOpdsBookDetail
} from './templates/opds.js';

// OPDS 2.0 templates
export {
  renderOpds2Root,
  renderOpds2NavigationFeed,
  renderOpds2PublicationsFeed,
  renderOpds2BookDetail
} from './templates/opds-v2.js';
