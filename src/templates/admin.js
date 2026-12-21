/**
 * Admin template functions (facade re-exporting thematic submodules).
 */
export { renderOperations, renderAdminUpdate } from './admin/operations.js';
export { renderAdminUsers, renderAdminEvents } from './admin/users-events.js';
export { renderAdminContent, renderAdminDuplicates, renderAdminCollectionsCard } from './admin/content.js';
export { renderAdminSources } from './admin/sources.js';
export { renderAdminSmtp, renderAdminTelegram, renderAdminConversionCard, renderAdminConversion, renderAdminDeliveryCard } from './admin/integrations.js';
export { renderAdminAppearance, renderAdminAppearanceTheme } from './admin/appearance.js';
export { renderAdminHelp } from './admin/help.js';
